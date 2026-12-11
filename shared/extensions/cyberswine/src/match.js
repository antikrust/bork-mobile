"use strict";
/**
 * Domain matching. No DOM, no storage — the part that decides whether a link
 * is one of theirs, kept separate from everything that touches a page.
 */
globalThis.FKOF = globalThis.FKOF || {};
(function (FKOF) {
  /** Lowercase, drop a trailing dot and a leading www. — nothing more clever. */
  function normalizeHost(host) {
    return String(host ?? "")
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^www\./, "");
  }

  /**
   * Query parameters that carry a real destination. Aggregators and social
   * sites wrap outbound links, so the visible href is theirs and the article
   * underneath is the one worth judging — Google News is the obvious case.
   */
  const WRAPPED = ["url", "u", "q", "target", "redirect", "to"];

  /**
   * AMP addresses carry the publisher in the PATH, not a parameter, and they
   * are what Google hands phones: its own cache (google.com/amp/s/host/...)
   * and the AMP project's (host-with-dashes.cdn.ampproject.org/c/s/host/...).
   * A desktop sees the publisher's own link; a phone sees one of these, so
   * without this a blocked outlet read as Google on mobile and stayed up.
   */
  const GOOGLE_AMP = /^\/amp\/(s\/)?([^/?#]+)(\/[^?#]*)?/i;
  const AMP_CACHE = /^\/[a-z]\/(s\/)?([^/?#]+)(\/[^?#]*)?/i;

  function unwrapAmp(url) {
    const host = url.hostname.toLowerCase();
    let m = null;
    if (/(^|\.)google\.[a-z.]+$/.test(host)) m = GOOGLE_AMP.exec(url.pathname);
    else if (host.endsWith(".cdn.ampproject.org")) m = AMP_CACHE.exec(url.pathname);
    if (!m || !m[2].includes(".")) return null;
    return `${m[1] ? "https" : "http"}://${m[2]}${m[3] || "/"}`;
  }

  function unwrap(href, base) {
    try {
      // The page's own address as the base: Google's AMP links are often
      // relative ("/amp/s/host/..."), and only the base says they are Google's.
      const url = new URL(href, base || "https://x.invalid/");
      for (const key of WRAPPED) {
        const value = url.searchParams.get(key);
        if (value && /^https?:\/\//i.test(value)) return value;
      }
      const amp = unwrapAmp(url);
      if (amp) return amp;
    } catch {
      // A malformed href is simply not a wrapper.
    }
    return href;
  }

  /** Hostname of a link, or "" for anything that is not an ordinary web link. */
  function hostOf(href, base) {
    if (!href) return "";
    const raw = String(href);
    if (/^(javascript|mailto|tel|data|blob|about|chrome|moz-extension):/i.test(raw)) {
      return "";
    }
    try {
      const url = new URL(unwrap(raw, base), base || "https://x.invalid/");
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      return normalizeHost(url.hostname);
    } catch {
      return "";
    }
  }

  /**
   * Build the lookup once per config change: a Map from domain to entry, which
   * the walk below probes for the host and each of its parent domains. A page
   * can carry a few thousand links, so this stays a hash lookup rather than a
   * scan of the blocklist per link.
   */
  function buildIndex(config, outlets) {
    const index = new Map();
    const allowed = new Set(config.allowed || []);

    for (const outlet of outlets || []) {
      if (allowed.has(outlet.key)) continue;
      for (const domain of outlet.domains) {
        index.set(normalizeHost(domain), outlet);
      }
      // Their App Store apps (src/apps.js), under keys no hostname can take.
      for (const id of (FKOF.apps && FKOF.apps[outlet.key]) || []) {
        index.set(`apple:${id}`, outlet);
      }
    }

    for (const entry of config.custom || []) {
      const domain = normalizeHost(entry && entry.domain);
      if (!domain) continue;
      index.set(domain, {
        key: `custom:${domain}`,
        name: entry.name || domain,
        domains: [domain],
        custom: true,
        note: entry.note || entry.why || "",
        at: entry.at || 0,
      });
    }

    return index;
  }

  /**
   * Match the host or any parent domain of it: news.dailymail.co.uk is theirs
   * too. Walks label by label rather than doing suffix string comparisons, so
   * "notthedailymail.co.uk" cannot match "dailymail.co.uk".
   */
  function lookup(host, index) {
    const clean = normalizeHost(host);
    if (!clean || !index || index.size === 0) return null;

    let candidate = clean;
    for (;;) {
      const hit = index.get(candidate);
      if (hit) return hit;
      const dot = candidate.indexOf(".");
      if (dot === -1) return null;
      candidate = candidate.slice(dot + 1);
      // A bare public suffix cannot be a match worth making.
      if (candidate.indexOf(".") === -1) return null;
    }
  }

  /**
   * An app-store listing a link points at: "play:<package>" for Google Play,
   * "apple:<id>" for the App Store, or "". Both stores keep the app in the
   * address, never the publisher's domain, so a host lookup cannot see them.
   */
  function appKey(href, base) {
    let url;
    try {
      url = new URL(unwrap(String(href ?? ""), base), base || "https://x.invalid/");
    } catch {
      return "";
    }
    const host = normalizeHost(url.hostname);
    if (host === "play.google.com" && url.pathname.startsWith("/store/apps/details")) {
      const id = url.searchParams.get("id") || "";
      if (/^[a-z0-9_]+(\.[a-z0-9_]+)+$/i.test(id)) return `play:${id.toLowerCase()}`;
    }
    if (host === "apps.apple.com" || host === "itunes.apple.com") {
      const m = /\/id(\d{5,})(?:[/?#]|$)/.exec(url.pathname);
      if (m) return `apple:${m[1]}`;
    }
    return "";
  }

  /**
   * Entry for an app-store link, or null.
   *
   * A Play package is its maker's domain written backwards
   * (com.foxnews.android is foxnews.com's), so it goes through the ordinary
   * domain walk and needs no list. App Store links carry only a number, so
   * those come from the per-outlet list in src/apps.js.
   */
  function lookupApp(href, base, index) {
    const key = appKey(href, base);
    if (!key || !index) return null;
    if (key.startsWith("apple:")) return index.get(key) || null;
    return lookup(key.slice(5).split(".").reverse().join("."), index);
  }

  /** Entry for a link's href, or null. */
  function lookupHref(href, base, index) {
    return lookup(hostOf(href, base), index);
  }

  /**
   * Shorteners that say nothing about where they go. X sends every outside
   * link through t.co, so the href is X's own and only the text it prints
   * ("apnews.com/article/…" in a post, "From apnews.com" under a preview
   * card) names the site. Measured on x.com, 2026-12-11.
   */
  const SHORTENERS = new Set(["t.co"]);

  function isShortener(host) {
    return SHORTENERS.has(normalizeHost(host));
  }

  /**
   * The host a link's printed text names, or "". Only text that IS an
   * address counts — "apnews.com/article/x…", "https://www.bbc.co.uk",
   * "From washingtonpost.com" — never a headline that merely mentions one.
   */
  function hostFromText(text) {
    let t = String(text ?? "").replace(/\s+/g, " ").trim();
    t = t.replace(/^from /i, "").replace(/^https?:\/\//i, "").replace(/[…]+$/, "");
    const m = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[/?#:]\S*)?$/i.exec(t);
    if (!m || !/\.[a-z]{2,}$/i.test(m[1])) return "";
    return normalizeHost(m[1]);
  }

  FKOF.match = {
    normalizeHost, unwrap, hostOf, buildIndex, lookup, lookupHref, isShortener, hostFromText,
    appKey, lookupApp,
  };
})(globalThis.FKOF);
