// Where froglet.games visitors come from (Shombith, 2026-12-15): LinkedIn, TikTok, Google, ... counted on Froglet's
// own analytics server and shown in its console's Traffic page and the Froglet Atlas. The events and every field are
// in _analytics/EVENT_SCHEMA.json; the server's rules for turning them into a channel and source are
// Tools/Analytics/server/analytics_traffic.py in the Cosmic Shore repository.
//
// Honest by design:
// - Nothing is sent from a browser that asks not to be tracked (Global Privacy Control, Do Not Track), from one that
//   rejected cookies (fg_consent = denied), from one that says it is automated or a crawler, or from a prerendered
//   page that was never shown.
// - Until the visitor accepts cookies, the id lives only for this visit (sessionStorage): no visit is linked to
//   another. After Accept, a random id is kept (localStorage fg_anon) so a returning visitor counts once.
// - No IP address, no full referrer URL (its host only), no ad click id value (only which one was present), no text
//   the visitor typed.
(function () {
  'use strict';
  const cfg = window.FG_ANALYTICS || {};
  const SCHEMA_VERSION = 1;
  const VISIT_IDLE_MS = 30 * 60 * 1000;
  const ENGAGED_MS = 10000;
  const SEND_EVERY_MS = 10000;
  const QUEUE_MAX = 200;
  const host = location.hostname;
  const RELEASE_HOSTS = ['www.froglet.games', 'froglet.games'];
  const BOT_UA = /bot|crawl|spider|slurp|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|preview|prerender|facebookexternalhit|embedly|quora link|whatsapp|telegrambot|discordbot|slackbot|vkshare|w3c_validator|python|curl|wget|httpclient|java\//i;

  function store(kind) {
    try { const s = window[kind]; const k = '__fg_t'; s.setItem(k, '1'); s.removeItem(k); return s; } catch (e) { return null; }
  }
  const local = store('localStorage');
  const session = store('sessionStorage');
  const consent = () => { try { return local && local.getItem('fg_consent'); } catch (e) { return null; } };

  function allowed() {
    if (!cfg.url || !cfg.key || typeof fetch !== 'function') return false;
    if (location.protocol !== 'https:' && !/[?&]analytics=1\b/.test(location.search)) return false;
    if (navigator.globalPrivacyControl === true) return false;
    if (navigator.doNotTrack === '1' || window.doNotTrack === '1') return false;
    if (navigator.webdriver) return false;
    if (BOT_UA.test(navigator.userAgent || '')) return false;
    if (consent() === 'denied') return false;
    return true;
  }
  if (!allowed()) return;

  const rand = (n) => {
    const b = new Uint8Array(n);
    (window.crypto || window.msCrypto).getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  };

  // The visitor: kept between visits only after Accept; otherwise one per visit.
  function visitorId() {
    if (consent() === 'granted' && local) {
      let id = local.getItem('fg_anon');
      const returning = !!id;
      if (!id) { id = 'w_' + rand(12); local.setItem('fg_anon', id); }
      return { id, returning };
    }
    return { id: null, returning: null };
  }

  // The visit: one tab's stay, ended by 30 minutes away. A new visit starts with the page that brought the visitor.
  function visit() {
    const now = Date.now();
    let v = null;
    try { v = session && JSON.parse(session.getItem('fg_visit') || 'null'); } catch (e) { v = null; }
    const fresh = !v || !v.id || now - (v.last || 0) > VISIT_IDLE_MS || hasCampaign();
    if (fresh) v = { id: 's_' + rand(8) + '_' + now.toString(36), anon: 'v_' + rand(12), started: now };
    v.last = now;
    try { session && session.setItem('fg_visit', JSON.stringify(v)); } catch (e) { /* this page only */ }
    return { v, fresh };
  }

  const params = new URLSearchParams(location.search);
  function hasCampaign() { return params.has('utm_source') || CLICK_IDS.some((k) => params.has(k)); }
  const CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'dclid', 'msclkid', 'ttclid', 'li_fat_id', 'twclid', 'fbclid', 'rdt_cid', 'sccid', 'epik'];
  const tag = (k) => (params.get(k) || '').trim().slice(0, 100);

  function referrerHost() {
    let r = document.referrer || '';
    try {                       // a redirect page of ours (play.html) keeps the referrer it was opened with
      const kept = session && session.getItem('fg_ref');
      if (kept) { session.removeItem('fg_ref'); if (!r || new URL(r).hostname === host) r = kept; }
    } catch (e) { /* the referrer as it is */ }
    if (!r) return '';
    if (r.startsWith('android-app://')) return r.slice(0, 80);
    try {
      const u = new URL(r);
      return u.hostname === host ? '' : u.hostname.slice(0, 100);
    } catch (e) { return ''; }
  }

  // Which app's built-in browser this is: LinkedIn and TikTok's apps often send no referrer at all.
  function inApp() {
    const ua = navigator.userAgent || '';
    if (/LinkedInApp/i.test(ua)) return 'linkedin';
    if (/musical_ly|BytedanceWebview|TikTok|trill_/i.test(ua)) return 'tiktok';
    if (/Instagram/i.test(ua)) return 'instagram';
    if (/FBAN|FBAV|FB_IAB/i.test(ua)) return 'facebook';
    if (/Twitter/i.test(ua)) return 'x';
    if (/Snapchat/i.test(ua)) return 'snapchat';
    if (/Pinterest/i.test(ua)) return 'pinterest';
    if (/Reddit/i.test(ua)) return 'reddit';
    if (/Discord/i.test(ua)) return 'discord';
    if (/Line\//i.test(ua)) return 'line';
    return '';
  }

  function device() {
    const ua = navigator.userAgent || '';
    const touch = (navigator.maxTouchPoints || 0) > 0;
    const w = Math.min(screen.width || 0, screen.height || 0);
    const os = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch) ? 'iOS' : /Android/.test(ua) ? 'Android'
      : /CrOS/.test(ua) ? 'ChromeOS' : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'macOS'
      : /Linux/.test(ua) ? 'Linux' : 'other';
    const form = !touch ? 'desktop' : w && w < 600 ? 'phone' : 'tablet';
    return { device: form === 'desktop' ? 'web_desktop' : 'web_mobile', os, form_factor: form, touch };
  }

  const path = () => location.pathname.replace(/\.html$/, '').slice(0, 120) || '/';
  const who = visitorId();
  const state = visit();
  const pageId = 'p_' + rand(6);

  function envelope() {
    const d = device();
    return Object.assign({
      distinct_id: who.id || state.v.anon,
      session_id: state.v.id,
      app_version: cfg.version || '',
      platform: 'web',
      build_kind: RELEASE_HOSTS.includes(host) ? 'release' : 'development',
      host,
      schema_version: SCHEMA_VERSION,
      timestamp_utc_ms: Date.now(),
      path: path(),
    }, d);
  }

  let queue = [];
  let sending = false;
  function track(event, props) {
    if (!allowed()) { queue = []; return; }
    const properties = Object.assign(envelope(), props || {});
    queue.push({ event, properties, timestamp: new Date(properties.timestamp_utc_ms).toISOString() });
    if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
  }
  const body = (batch) => JSON.stringify({ api_key: cfg.key, batch });
  function flush(leaving) {
    if (!queue.length || sending || !allowed()) return;
    const url = cfg.url.replace(/\/+$/, '') + '/batch/';
    const batch = queue.splice(0, queue.length);
    if (leaving && navigator.sendBeacon && navigator.sendBeacon(url, new Blob([body(batch)], { type: 'text/plain' }))) return;
    sending = true;
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: body(batch), keepalive: true, credentials: 'omit' })
      .then((r) => { if (!r.ok && (r.status === 429 || r.status >= 500)) queue.unshift(...batch); })
      .catch(() => queue.unshift(...batch))
      .then(() => { sending = false; });
  }

  // For the store page (js/store.js): count one of its events, and name this visit to the store Worker so a sale can be
  // matched to where the visitor came from. Both give nothing when this browser may not be counted.
  window.FG_TRACK = (event, props) => { track(event, props); flush(true); };
  window.FG_VISIT = () => (allowed() ? state.v.id : '');

  // ── The page view, sent once the page is really shown (never for a prerender nobody opened) ──
  let started = false;
  function start() {
    if (started || document.visibilityState !== 'visible') return;
    started = true;
    if (state.fresh) {
      const click = CLICK_IDS.find((k) => params.has(k)) || '';
      track('site_visit_started', {
        landing_path: path(),
        referrer_host: referrerHost(),
        utm_source: tag('utm_source'), utm_medium: tag('utm_medium'), utm_campaign: tag('utm_campaign'),
        utm_content: tag('utm_content'), utm_term: tag('utm_term'),
        click_id: click, in_app: inApp(),
        returning: who.returning,
        lang: (navigator.language || '').slice(0, 12),
      });
    }
    track('page_viewed', { page_id: pageId });
    flush(false);
    watchEngagement();
  }

  // ── Engaged: 10 s with the page in view, a real scroll, or a click (a person, not a bounce or a bot) ──
  function watchEngagement() {
    let shown = 0;
    let since = Date.now();
    let done = false;
    const engaged = (reason) => {
      if (done) return;
      done = true;
      track('page_engaged', { page_id: pageId, reason, seconds: Math.round((shown + (document.visibilityState === 'visible' ? Date.now() - since : 0)) / 1000) });
      flush(false);
    };
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible' && shown + Date.now() - since >= ENGAGED_MS) { clearInterval(tick); engaged('time'); }
    }, 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { shown += Date.now() - since; flush(true); } else since = Date.now();
    });
    window.addEventListener('scroll', function onScroll() {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (max > 0 && window.scrollY / max > 0.25) { window.removeEventListener('scroll', onScroll); engaged('scroll'); }
    }, { passive: true });
    document.addEventListener('pointerdown', () => engaged('click'), { once: true, capture: true });
  }

  // ── Where visitors go next: stores, the game, Discord, other sites ──
  const SOCIAL = /(^|\.)(linkedin\.com|tiktok\.com|x\.com|twitter\.com|instagram\.com|facebook\.com|bsky\.app|reddit\.com|threads\.net)$/;
  function linkKind(a) {
    if (a.hasAttribute('data-track')) return a.getAttribute('data-track').slice(0, 40);
    if (a.hasAttribute('data-tester-platform')) return 'signup';
    const href = a.getAttribute('href') || '';
    if (href.startsWith('mailto:')) return 'email';
    let u;
    try { u = new URL(href, location.href); } catch (e) { return ''; }
    const h = u.hostname;
    if (h === 'apps.apple.com' || h === 'testflight.apple.com') return 'store_ios';
    if (h === 'play.google.com') return 'store_android';
    if (h === 'store.steampowered.com') return 'store_steam';
    if (/(^|\.)discord\.(gg|com)$/.test(h)) return 'discord';
    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(h)) return 'youtube';
    if (SOCIAL.test(h)) return 'social';
    if (h === host || RELEASE_HOSTS.includes(h)) {
      if (/^\/tumult\/play/.test(u.pathname)) return 'tumult_play';
      if (/^\/play(\/|$|\.html)/.test(u.pathname)) return 'play_toybox';
      return '';
    }
    if (/^https?:$/.test(u.protocol)) return 'outbound';
    return '';
  }
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href], [data-track], [data-tester-platform]');
    if (!a) return;
    const kind = linkKind(a);
    if (!kind) return;
    let target = '';
    try { target = a.href ? new URL(a.href, location.href).hostname.slice(0, 100) : ''; } catch (err) { target = ''; }
    track('link_clicked', { kind, target_host: target, page_id: pageId });
    flush(true);
  }, { capture: true });

  // A choice made in the cookie banner applies at once: Reject stops sending, Accept keeps the id from the next visit.
  document.addEventListener('fg-consent', (e) => {
    if (e.detail === 'denied') {
      queue = [];
      try { local && local.removeItem('fg_anon'); } catch (err) { /* nothing kept */ }
    }
  });

  setInterval(() => flush(false), SEND_EVERY_MS);
  window.addEventListener('pagehide', () => flush(true));
  if (document.prerendering) document.addEventListener('prerenderingchange', start, { once: true });
  else if (document.visibilityState === 'visible') start();
  document.addEventListener('visibilitychange', start);
})();
