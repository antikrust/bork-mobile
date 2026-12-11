"use strict";
/**
 * The half that stops a page loading at all.
 *
 * This is why the extension is MV2: blocking webRequest was removed in MV3, so
 * a Chrome extension can only hide links after the fact. Here, typing the URL,
 * clicking a link, or following a redirect all land on the reasons page
 * instead of on their site.
 */
(function () {
  const api = globalThis.browser ?? globalThis.chrome;
  const { store, match, outlets } = globalThis.FKOF;

  let config = store.DEFAULTS;
  let index = new Map();

  /** Domains let through on purpose, host -> expiry timestamp. */
  const passes = new Map();

  function rebuild() {
    index = match.buildIndex(config, outlets);
    buildMenu();
  }

  function hasPass(host) {
    const until = passes.get(host);
    if (!until) return false;
    if (Date.now() > until) {
      passes.delete(host);
      return false;
    }
    return true;
  }

  /* ------------------------------------------------------------- navigation */

  function onBeforeRequest(details) {
    if (!config.enabled || !config.blockNav) return {};
    // The reasons page links back out to the thing it is describing; a block
    // applied to our own page would be a loop.
    if (details.url.startsWith(api.runtime.getURL(""))) return {};

    const host = match.hostOf(details.url);
    if (!host || hasPass(host)) return {};

    // Their apps' store pages too (App Store, Google Play): match.lookupApp.
    const outlet = match.lookup(host, index) || match.lookupApp(details.url, null, index);
    if (!outlet) return {};

    countBlock();

    const target = new URL(api.runtime.getURL("blocked/blocked.html"));
    target.searchParams.set("u", details.url);
    target.searchParams.set("host", host);
    target.searchParams.set("key", outlet.key);
    return { redirectUrl: target.href };
  }

  api.webRequest.onBeforeRequest.addListener(
    onBeforeRequest,
    { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
    ["blocking"],
  );

  let pending = 0;
  let flushTimer = 0;

  /** Batched: a blocked page can fire several requests, and each write wakes every listener. */
  function countBlock() {
    pending += 1;
    if (flushTimer) return;
    flushTimer = setTimeout(async () => {
      const n = pending;
      pending = 0;
      flushTimer = 0;
      await store.update((c) => {
        c.stats.blocked += n;
        return c;
      });
    }, 2000);
  }

  /* -------------------------------------------------------------- X's links */

  /**
   * X sends every outside link through t.co, so the page never says where a
   * link goes. The post data X's own page loads does: each post lists its
   * links as {url: "https://t.co/…", expanded_url: "https://…"}, and each
   * preview card names its site. That data is read here as it streams past —
   * every byte is handed on to the page at once and unchanged — and the
   * answers go to the tab and into a small database.
   *
   * The database is there because X keeps posts it has seen in its own
   * browser storage and shows them again, after a reload or a restart,
   * without downloading them again: a link learnt once has to stay known.
   * It is IndexedDB in this page, not storage.local, because every
   * storage.local write is announced to every tab.
   *
   * No extra request, so no delay and nothing for t.co to count as a click.
   * Without filterResponseData (Safari) the content script falls back to the
   * address X prints on the link.
   */
  const X_API = [
    "https://api.x.com/graphql/*",
    "https://x.com/i/api/*",
    "https://api.twitter.com/graphql/*",
    "https://twitter.com/i/api/*",
  ];
  const X_TABS = ["*://x.com/*", "*://*.x.com/*", "*://twitter.com/*", "*://*.twitter.com/*"];
  /** The latest answers, in memory: most lookups are for what just loaded. */
  const xRecent = new Map();
  const X_RECENT_MAX = 5000;
  /** What the database keeps before the oldest go. */
  const X_STORED_MAX = 100000;

  function shortKey(href) {
    try {
      const url = new URL(href);
      return match.isShortener(url.hostname) ? `https://t.co${url.pathname}` : "";
    } catch {
      return "";
    }
  }

  const xDb = new Promise((resolve) => {
    try {
      const open = indexedDB.open("fkof-x-links", 1);
      open.onupgradeneeded = () => {
        const links = open.result.createObjectStore("links");
        links.createIndex("at", "at");
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => resolve(null);
    } catch {
      resolve(null); // no IndexedDB (private browsing on some builds): memory only
    }
  });

  let xWrites = 0;

  async function rememberXLinks(pairs) {
    for (const [key, full] of pairs) {
      xRecent.delete(key); // re-inserting keeps the newest at the end
      xRecent.set(key, full);
    }
    while (xRecent.size > X_RECENT_MAX) xRecent.delete(xRecent.keys().next().value);

    const db = await xDb;
    if (!db) return;
    const at = Date.now();
    const tx = db.transaction("links", "readwrite");
    const links = tx.objectStore("links");
    for (const [key, full] of pairs) links.put({ full, at }, key);
    // Trim now and then, not on every response: counting is a full scan.
    if (++xWrites % 50 === 0) {
      const count = links.count();
      count.onsuccess = () => {
        let extra = count.result - X_STORED_MAX;
        if (extra <= 0) return;
        links.index("at").openCursor().onsuccess = (event) => {
          const cursor = event.target.result;
          if (!cursor || extra-- <= 0) return;
          cursor.delete();
          cursor.continue();
        };
      };
    }
  }

  /** Answers for these short links, from memory or the database. */
  async function lookupXLinks(keys) {
    const found = [];
    const missing = [];
    for (const key of keys) {
      const full = xRecent.get(key);
      if (full) found.push([key, full]);
      else missing.push(key);
    }
    const db = await xDb;
    if (!db || !missing.length) return found;
    const links = db.transaction("links").objectStore("links");
    await Promise.all(missing.map((key) => new Promise((resolve) => {
      const got = links.get(key);
      got.onsuccess = () => {
        if (got.result && got.result.full) found.push([key, got.result.full]);
        resolve();
      };
      got.onerror = () => resolve();
    })));
    return found;
  }

  /** A card's fields as key -> string ("binding_values", either shape). */
  function cardFields(values) {
    const out = {};
    const entries = Array.isArray(values)
      ? values.map((v) => [v && v.key, v && v.value])
      : Object.entries(values);
    for (const [key, value] of entries) {
      if (typeof key === "string" && value && typeof value.string_value === "string") {
        out[key] = value.string_value;
      }
    }
    return out;
  }

  /**
   * Where a preview card's own t.co link goes. Cards get a short link of
   * their own that the post's link list does not always carry; the card says
   * which site it shows ("domain": "www.foxnews.com"). An app card says only
   * the app's name — matched against the exact App Store names in
   * src/apps.js, and turned into that app's App Store address so
   * match.lookupApp can judge it.
   */
  function cardTarget(card) {
    const fields = cardFields(card.binding_values);
    // The card's link can be either of its two short links (card.url and its
    // card_url field are not always the same one).
    const keys = [...new Set([card.url, fields.card_url].map((u) => shortKey(String(u || ""))))]
      .filter(Boolean);
    if (!keys.length) return [];
    let full = "";
    const appNames = globalThis.FKOF.appNames || {};
    const appId = fields.app_name && appNames[fields.app_name.trim().toLowerCase()];
    if (card.name === "app" && appId) full = `https://apps.apple.com/app/id${appId}`;
    const site = String(fields.domain || fields.vanity_url || "").trim();
    if (!full && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(site)) full = `https://${site}/`;
    return full ? keys.map((key) => [key, full]) : [];
  }

  /**
   * Every short link an X API response explains: the posts' link lists
   * ({url: t.co, expanded_url}), then the cards. A post's own list wins over
   * a card's site-only answer for the same link.
   */
  function xLinkPairs(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return [];
    }
    const pairs = new Map();
    const cards = [];
    const stack = [data];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (typeof node.url === "string" && typeof node.expanded_url === "string") {
        const key = shortKey(node.url);
        if (key && /^https?:\/\//i.test(node.expanded_url)) pairs.set(key, node.expanded_url);
      }
      if (node.binding_values && typeof node.binding_values === "object") cards.push(node);
      for (const value of Array.isArray(node) ? node : Object.values(node)) {
        if (value && typeof value === "object") stack.push(value);
      }
    }
    for (const card of cards) {
      for (const [key, full] of cardTarget(card)) {
        if (!pairs.has(key)) pairs.set(key, full);
      }
    }
    return [...pairs];
  }

  if (api.webRequest.filterResponseData) {
    api.webRequest.onBeforeRequest.addListener(
      (details) => {
        if (!config.enabled) return {};
        let filter;
        try {
          filter = api.webRequest.filterResponseData(details.requestId);
        } catch {
          return {};
        }
        const decoder = new TextDecoder();
        let text = "";
        filter.ondata = (event) => {
          filter.write(event.data); // the page first, untouched
          text += decoder.decode(event.data, { stream: true });
        };
        filter.onstop = () => {
          filter.close();
          text += decoder.decode();
          const pairs = xLinkPairs(text);
          if (!pairs.length) return;
          rememberXLinks(pairs).catch(() => {});
          // A request from X's service worker belongs to no tab: tell them all.
          const tabs = details.tabId >= 0
            ? Promise.resolve([{ id: details.tabId }])
            : api.tabs.query({ url: X_TABS });
          tabs.then((list) => {
            for (const tab of list) {
              api.tabs.sendMessage(tab.id, { type: "fkof-xlinks", pairs }).catch(() => {
                // No content script there yet; it looks links up when it is.
              });
            }
          }, () => {});
        };
        filter.onerror = () => {};
        return {};
      },
      // No type filter: a service worker's fetches are typed "other".
      { urls: X_API },
      ["blocking"],
    );
  }

  /* ----------------------------------------------------------- context menu */

  /**
   * The universal way in. A hover button only exists on surfaces we recognise;
   * right-clicking a link works on every site there will ever be.
   */
  function buildMenu() {
    api.contextMenus.removeAll(() => {
      api.contextMenus.create({
        id: "fkof-block-link",
        title: "Cyberswine — block this site",
        contexts: ["link"],
      });
      api.contextMenus.create({
        id: "fkof-block-page",
        title: "Cyberswine — block the site I am on",
        contexts: ["page"],
      });
    });
  }

  api.contextMenus.onClicked.addListener(async (info, tab) => {
    const href =
      info.menuItemId === "fkof-block-link" ? info.linkUrl : info.pageUrl;
    const host = match.hostOf(href);
    if (!host) return;
    await blockHost(host);
    if (tab && tab.id != null) {
      api.tabs.sendMessage(tab.id, { type: "fkof-blocked", host }).catch(() => {
        // No content script on this page (a PDF, a view-source tab); the block
        // still landed, there is just nobody to show a toast.
      });
    }
  });

  async function blockHost(host) {
    const domain = match.normalizeHost(host);
    if (!domain) return;
    await store.update((c) => {
      const already = (c.custom || []).some(
        (e) => match.normalizeHost(e.domain) === domain,
      );
      if (!already) c.custom.push({ domain, name: domain, at: Date.now() });
      // Blocking something the bundle already covers means the user had let it
      // back in; take that permission away again.
      const outlet = match.lookup(domain, match.buildIndex({ allowed: [] }, outlets));
      if (outlet) c.allowed = (c.allowed || []).filter((k) => k !== outlet.key);
      return c;
    });
  }

  /* -------------------------------------------------------------- messages */

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") return false;

    if (message.type === "fkof-block") {
      blockHost(message.host).then(() => sendResponse({ ok: true }));
      return true;
    }

    if (message.type === "fkof-pass") {
      // Fifteen minutes: long enough to read the thing you decided you needed,
      // short enough that it does not quietly become an unblock.
      passes.set(match.normalizeHost(message.host), Date.now() + 15 * 60 * 1000);
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === "fkof-xlinks-lookup") {
      const keys = Array.isArray(message.keys) ? message.keys.slice(0, 500) : [];
      lookupXLinks(keys).then(
        (pairs) => sendResponse({ pairs }),
        () => sendResponse({ pairs: [] }),
      );
      return true;
    }

    if (message.type === "fkof-unblock") {
      unblockHost(message.host).then(() => sendResponse({ ok: true }));
      return true;
    }

    return false;
  });

  async function unblockHost(host) {
    const domain = match.normalizeHost(host);
    await store.update((c) => {
      c.custom = (c.custom || []).filter(
        (e) => match.normalizeHost(e.domain) !== domain,
      );
      const outlet = match.lookup(domain, match.buildIndex({ allowed: [] }, outlets));
      if (outlet && !(c.allowed || []).includes(outlet.key)) {
        c.allowed = [...(c.allowed || []), outlet.key];
      }
      return c;
    });
    passes.set(domain, Date.now() + 15 * 60 * 1000);
  }

  store.load().then((loaded) => {
    config = loaded;
    rebuild();
    store.onChange((next) => {
      config = next;
      rebuild();
    });
  });
})();
