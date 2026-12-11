// ==UserScript==
// @name         X Media Downloader
// @namespace    x-media-downloader
// @version      3.3.2
// @description  One-click download of original-quality photos, videos and GIFs on x.com.
// @author       adynplt
// @license      MIT
// @homepageURL  https://github.com/adynplt/x-media-downloader
// @supportURL   https://github.com/adynplt/x-media-downloader/issues
// @updateURL    https://raw.githubusercontent.com/adynplt/x-media-downloader/main/x-media-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/adynplt/x-media-downloader/main/x-media-downloader.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-end
// @noframes
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      cdn.syndication.twimg.com
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// ==/UserScript==

/*
 * Media sources, in order:
 *   1. X's Relay store (every tweet on screen is in it): record "Tweet:<id>" ->
 *      media_entities2[] -> { type, media_url_https, video_info.variants[] }.
 *   2. Public syndication endpoint (public tweets only).
 * Only the post's own media is downloaded, never a quoted post's.
 *
 * Filename format: Tampermonkey menu > "Settings…" (tokens {handle} {tweetId} {tweetId64} {index} {ext} {kind} {date} {time}).
 * Subfolders ("/") need Tampermonkey > Settings > Downloads > Download Mode: "Browser API".
 */
(() => {
  'use strict';

  const VERSION = '3.3.2';
  // Same as the old Firefox extension's saved setting. Several files per post: Firefox appends (1), (2), …
  const DEFAULT_TEMPLATE = 'twitter_media_harvest/{tweetId}.{ext}';
  const ID = /^\d{1,25}$/;
  const MEDIA_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com']);
  const TWITTER_EPOCH = 1288834974657n;

  // Firefox runs userscripts in a sandbox; page-set properties (React fibers) need the waiver.
  const raw = (obj) => (obj && obj.wrappedJSObject) || obj;

  // ==== media parsing ======================================================

  const PHOTO_EXT = /\.(jpe?g|png|webp|gif)$/i;

  /** pbs.twimg.com/media/ID.jpg -> pbs.twimg.com/media/ID?format=jpg&name=orig */
  function photo(src) {
    try {
      const u = new URL(String(src));
      const m = u.pathname.match(PHOTO_EXT);
      let ext = (u.searchParams.get('format') || (m && m[1]) || 'jpg').toLowerCase();
      if (ext === 'jpeg') ext = 'jpg';
      if (m) u.pathname = u.pathname.slice(0, -m[0].length);
      u.search = '';
      u.searchParams.set('format', ext);
      u.searchParams.set('name', 'orig');
      return { url: u.href, ext };
    } catch {
      return null;
    }
  }

  function bestMp4(variants) {
    let best = null;
    for (const v of variants || []) {
      if (!v || v.content_type !== 'video/mp4' || !v.url) continue;
      if (!best || (v.bitrate || 0) > (best.bitrate || 0)) best = v;
    }
    return best;
  }

  /** X media entities -> download items. `list`: [{type, media_url_https, video_info:{variants}, ext_media_availability}] */
  function fromMedia(list, tweetId, handle) {
    const out = [];
    list.forEach((m, i) => {
      if (!m) return;
      const status = m.ext_media_availability && m.ext_media_availability.status;
      if (status && status !== 'Available') return;
      const index = i + 1; // matches x.com's /photo/N
      if (m.type === 'photo') {
        const p = photo(m.media_url_https);
        if (p) out.push({ kind: 'image', url: p.url, ext: p.ext, index, tweetId, handle });
      } else if (m.type === 'video' || m.type === 'animated_gif') {
        const v = bestMp4(m.video_info && m.video_info.variants);
        if (v) {
          out.push({
            kind: m.type === 'animated_gif' ? 'gif' : 'video',
            url: String(v.url),
            ext: 'mp4',
            index,
            tweetId,
            handle,
          });
        }
      }
    });
    return out;
  }

  // ==== source 1: Relay store =============================================

  let relayEnv = null;

  // React's "__reactFiber$<random>" key is the same on every node of the page: look it up once
  // instead of Object.keys() on each call (slow through Firefox's Xray wrapper).
  let fiberKey = '';
  function fiberOf(el) {
    const node = raw(el);
    if (!node) return null;
    if (!fiberKey || !(fiberKey in node)) {
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      if (!key) return null;
      fiberKey = key;
    }
    return node[fiberKey];
  }

  function findRelayEnv(el) {
    if (relayEnv) return relayEnv;
    let fiber = fiberOf(el);
    for (let i = 0; fiber && i < 1500; i++, fiber = fiber.return) {
      const p = fiber.memoizedProps;
      const env = p && ((p.value && p.value.environment) || p.environment);
      if (env && typeof env.getStore === 'function') return (relayEnv = env);
    }
    return null;
  }

  /** @returns the tweet's own items (never its quoted tweet's), or null when the tweet isn't in the store. */
  function fromRelay(tweetId, el) {
    const env = findRelayEnv(el);
    if (!env) return null;
    const src = env.getStore().getSource();
    const get = (r) => (r && r.__ref ? src.get(r.__ref) : null);
    const list = (r) => (r && r.__refs ? Array.from(r.__refs, (id) => src.get(id)) : []);

    const tw = src.get(btoa('Tweet:' + tweetId));
    if (!tw) return null;
    const media = list(tw.media_entities2).map(
      (m) =>
        m && {
          type: m.type,
          media_url_https: m.media_url_https,
          ext_media_availability: get(m.ext_media_availability),
          video_info: m.video_info ? { variants: list((get(m.video_info) || {}).variants) } : null,
        }
    );
    const core = get(tw.core);
    const user = get(get(core && core.user_results) && get(core.user_results).result);
    const ucore = user && get(user.core);
    return fromMedia(media, String(tw.rest_id || tweetId), String((ucore && ucore.screen_name) || ''));
  }

  // ==== source 2: syndication =============================================

  function syndication(tweetId) {
    const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&lang=en&token=${token}`,
        anonymous: true,
        timeout: 10000,
        onload: (r) => {
          try {
            const data = JSON.parse(r.responseText);
            const id = String((data && data.id_str) || '');
            if (ID.test(id) && Array.isArray(data.mediaDetails)) {
              return resolve(fromMedia(data.mediaDetails, id, (data.user && data.user.screen_name) || ''));
            }
          } catch {}
          resolve([]);
        },
        onerror: () => resolve([]),
        ontimeout: () => resolve([]),
      });
    });
  }

  // ==== downloading =======================================================

  function getTemplate() {
    return GM_getValue('filenameTemplate', DEFAULT_TEMPLATE) || DEFAULT_TEMPLATE;
  }

  /** Strip characters Windows/Firefox reject in a path segment. */
  function cleanSegment(s) {
    return String(s)
      .replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .slice(0, 120);
  }

  function buildPath(template, item) {
    const created = new Date(Number((BigInt(item.tweetId) >> 22n) + TWITTER_EPOCH));
    const pad = (n) => String(n).padStart(2, '0');
    const tokens = {
      handle: item.handle || 'unknown',
      tweetId: item.tweetId,
      tweetId64: btoa(item.tweetId).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
      index: String(item.index - 1), // 0-based in filenames, like the old extension
      ext: item.ext,
      kind: item.kind,
      date: `${created.getFullYear()}-${pad(created.getMonth() + 1)}-${pad(created.getDate())}`,
      time: `${pad(created.getHours())}${pad(created.getMinutes())}${pad(created.getSeconds())}`,
    };
    const filled = template.replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? cleanSegment(tokens[k]) : m));
    const segments = filled
      .split(/[\\/]+/)
      .map(cleanSegment)
      .filter((s) => s && s !== '.' && s !== '..');
    if (!segments.length) segments.push(`${item.tweetId}_${item.index}`);
    const last = segments[segments.length - 1];
    if (!last.toLowerCase().endsWith('.' + item.ext)) segments[segments.length - 1] = last + '.' + item.ext;
    return segments.join('/');
  }

  // Tampermonkey "native" mode fetches the whole file first and only then hands it to the browser,
  // so the download shows up when it is already finished. "browser" mode starts it right away.
  const DOWNLOAD_MODE = (typeof GM_info !== 'undefined' && GM_info && GM_info.downloadMode) || '';
  let modeHintShown = false;

  function gmDownload(url, name, onprogress) {
    return new Promise((resolve, reject) => {
      GM_download({
        url,
        name,
        saveAs: false,
        conflictAction: 'uniquify',
        onprogress,
        onload: resolve,
        onerror: (e) => reject(new Error((e && (e.error || e.details)) || 'Download failed')),
        ontimeout: () => reject(new Error('Timed out')),
      });
    });
  }

  /** `onPercent(0..100)` fires while Tampermonkey reports progress (native mode only). */
  async function downloadItems(items, onPercent) {
    const template = getTemplate();
    const loaded = new Array(items.length).fill(0);
    const total = new Array(items.length).fill(0);
    let last = -1;
    const progress = (i) => (e) => {
      if (!e || !(e.total > 0)) return;
      loaded[i] = e.loaded;
      total[i] = e.total;
      // Percent only once every file reported a size, otherwise the first small file reads as 100%.
      if (total.includes(0)) return;
      const pct = Math.floor((100 * loaded.reduce((a, b) => a + b, 0)) / total.reduce((a, b) => a + b, 0));
      if (pct !== last) onPercent((last = pct));
    };
    const results = await Promise.allSettled(
      items.map((it, i) => {
        if (!MEDIA_HOSTS.has(new URL(it.url).hostname)) return Promise.reject(new Error('Refusing non-X media URL'));
        return gmDownload(it.url, buildPath(template, it), progress(i));
      })
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    if (!ok) throw results.find((r) => r.status === 'rejected').reason;
    return ok;
  }

  async function resolveItems(ref) {
    const t0 = performance.now();
    let items = null;
    let source = 'relay';
    try {
      items = fromRelay(ref.tweetId, ref.el);
    } catch (e) {
      console.warn('[XMD] Relay lookup failed', e);
    }
    if (!items || !items.length) {
      source = 'syndication';
      items = await syndication(ref.tweetId);
    }
    console.debug(`[XMD] ${ref.tweetId}: ${items.length} item(s) via ${source} in ${Math.round(performance.now() - t0)} ms`);
    if (ref.index) {
      const one = items.filter((it) => it.index === ref.index);
      if (one.length) items = one;
    }
    return items.map((it) => Object.assign({}, it, { handle: it.handle || ref.handle }));
  }

  async function onButton(btn, ref) {
    if (btn.dataset.state === 'busy') return;
    setState(btn, 'busy', 'Looking up media…');
    try {
      const items = await resolveItems(ref);
      if (!items.length) throw new Error('No downloadable media found');
      // On first use Tampermonkey may show a one-time downloads permission prompt; this waits for it.
      const label = `Downloading ${items.length} file${items.length === 1 ? '' : 's'}…`;
      setState(btn, 'busy', label);
      const n = await downloadItems(items, (pct) => setState(btn, 'busy', `${label} ${pct}%`));
      setState(btn, 'ok', `Downloading ${n} file${n === 1 ? '' : 's'}`);
      if (DOWNLOAD_MODE === 'native' && !modeHintShown) {
        modeHintShown = true;
        console.info(
          '[XMD] Tampermonkey Download Mode is "Native": each file is fetched completely before the browser shows it. ' +
            'Set Tampermonkey > Settings (Advanced) > Downloads BETA > Download Mode to "Browser API" for instant start.'
        );
      }
    } catch (err) {
      console.warn('[XMD]', err);
      setState(btn, 'err', (err && err.message) || String(err));
    }
  }

  function setState(btn, state, title) {
    clearTimeout(Number(btn.dataset.timer));
    btn.dataset.state = state;
    btn.title = title;
    if (state !== 'busy') {
      btn.dataset.timer = String(
        setTimeout(() => {
          delete btn.dataset.state;
          btn.title = btn.getAttribute('aria-label');
        }, 2500)
      );
    }
  }

  // ==== UI ================================================================

  const STATUS_HREF = /^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)(?:\/(photo|video)\/(\d+))?\/?$/;
  const MEDIA_SEL = 'img[src*="//pbs.twimg.com/media/"], img[src*="_video_thumb/"], video';
  const TILE_SEL = 'a[href*="/status/"][href*="/photo/"], a[href*="/status/"][href*="/video/"]';
  const BAR_SEL = '[role="group"]';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // X's own "icon-share-ios" tray with the arrow flipped to point down: same stroke weight as the other actions.
  const ICON_PATHS = [
    'M5 16c0 .72 0 1.2.03 1.56s.08.52.13.62q.23.43.66.66c.1.05.26.1.62.13.37.03.84.03 1.56.03h8c.72 0 1.2 0 1.56-.03s.52-.08.62-.13q.43-.23.66-.66c.05-.1.1-.26.13-.62.03-.37.03-.84.03-1.56v-2h2v2q.01 1.02-.04 1.72a4 4 0 0 1-.34 1.37 3.5 3.5 0 0 1-1.53 1.53c-.43.22-.89.3-1.37.34q-.7.05-1.72.04H8q-1.03.01-1.72-.04a4 4 0 0 1-1.37-.34 3.5 3.5 0 0 1-1.53-1.53 4 4 0 0 1-.34-1.37Q2.99 17.02 3 16v-2h2z',
    'M17.7 10.3l-1.4-1.42-3.3 3.3V2.34h-2v9.84l-3.3-3.3-1.4 1.42 5.7 5.7z',
  ];
  // Same classes X puts on its reply/repost/like/bookmark buttons, so the look follows X's theme.
  const BAR_BTN_CLASS = 'group x-engagement-button transition-colors hover:text-brand text-secondary';
  const BAR_PILL_CLASS = 'x-engagement-pill h-10 px-3 [&>:first-child]:size-5 before:bg-brand/10';

  GM_addStyle(`
    .xmd-btn[data-state='busy'] { cursor: progress; opacity: 0.5; }
    .xmd-btn[data-state='ok'] { color: rgb(0, 186, 124) !important; }
    .xmd-btn[data-state='err'] { color: rgb(244, 33, 46) !important; }
    .xmd-tile-host { position: relative; }
    .xmd-btn--tile {
      all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
      position: absolute; top: 8px; right: 8px; z-index: 5; width: 32px; height: 32px; border-radius: 9999px;
      cursor: pointer; color: #fff; background-color: rgba(0, 0, 0, 0.6); backdrop-filter: blur(4px);
      opacity: 0; transition: opacity 150ms, background-color 150ms;
    }
    .xmd-btn--tile svg { width: 18px; height: 18px; }
    .xmd-btn--tile:hover, .xmd-btn--tile:focus-visible { background-color: rgba(0, 0, 0, 0.8); }
    a:hover > .xmd-btn--tile, .xmd-btn--tile:focus-visible, .xmd-btn--tile[data-state] { opacity: 1; }
  `);

  function parseHref(a) {
    const m = a && (a.getAttribute('href') || '').match(STATUS_HREF);
    return m ? { handle: m[1], tweetId: m[2], index: m[4] ? Number(m[4]) : 0 } : null;
  }

  /** The article's own tweet id from React props (`tweet.permalink.restId`, a few fibers above <article>). */
  function fiberTweetId(article) {
    try {
      let fiber = fiberOf(article);
      for (let i = 0; fiber && i < 12; i++, fiber = fiber.return) {
        const p = fiber.memoizedProps;
        const id = p && p.tweet && p.tweet.permalink && p.tweet.permalink.restId;
        if (id && ID.test(String(id))) return String(id);
      }
    } catch {}
    return null;
  }

  /**
   * The article's own tweet (never the quoted one). Link order is unreliable: on a post's own
   * page the main timestamp sits below the quoted post. Order: React props -> page URL -> first permalink.
   */
  function articleRef(article) {
    const refs = [];
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (a.closest('article') !== article) continue;
      const ref = parseHref(a);
      if (ref && !ref.index) refs.push(ref);
    }
    const pageId = (location.pathname.match(STATUS_HREF) || [])[2];
    const wanted = fiberTweetId(article) || (refs.some((r) => r.tweetId === pageId) ? pageId : null);
    const ref = (wanted && refs.find((r) => r.tweetId === wanted)) || (wanted ? { handle: '', tweetId: wanted } : refs[0]);
    return ref ? { handle: ref.handle, tweetId: ref.tweetId, index: 0, el: article } : null;
  }

  function makeIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('width', '1em');
    svg.setAttribute('height', '1em');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ICON_PATHS) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  /** variant 'bar': X engagement-button markup; 'tile': overlay on a photo. */
  function makeButton(label, variant, resolveRef) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    if (variant === 'bar') {
      btn.className = 'xmd-btn ' + BAR_BTN_CLASS;
      const pill = document.createElement('span');
      pill.className = BAR_PILL_CLASS;
      pill.appendChild(makeIcon());
      btn.appendChild(pill);
    } else {
      btn.className = 'xmd-btn xmd-btn--tile';
      btn.appendChild(makeIcon());
    }
    // Keep X's handlers (open tweet / photo viewer) from seeing the press.
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) {
      btn.addEventListener(type, (e) => e.stopPropagation());
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ref = resolveRef(btn);
      if (ref) onButton(btn, ref);
      else setState(btn, 'err', 'Could not determine tweet');
    });
    return btn;
  }

  function mountArticle(article, refOf) {
    // Cheap checks first: most articles on a scan are already mounted or have no media.
    for (const w of article.querySelectorAll('.xmd-wrap')) if (w.closest('article') === article) return;
    if (!article.querySelector(MEDIA_SEL)) return;
    // Action bar of this article (not of a nested/quoted one).
    let bar = null;
    for (const g of article.querySelectorAll(BAR_SEL)) {
      if (g.closest('article') === article && g.querySelector('[data-engagement-action]')) bar = g;
    }
    if (!bar) return;
    // Media on screen may belong only to a quoted tweet: skip when the store says this tweet has none.
    const ref = refOf(article);
    if (ref) {
      let own = null;
      try {
        own = fromRelay(ref.tweetId, article);
      } catch {}
      if (own && !own.length) return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'xmd-wrap';
    wrap.appendChild(
      makeButton('Download media', 'bar', (btn) => {
        const a = btn.closest('article');
        return a && articleRef(a);
      })
    );
    // Sit next to Bookmark in X's right-hand cluster when present, like Share used to.
    const last = bar.lastElementChild;
    const cluster = last && !last.hasAttribute('data-engagement-action') && last.classList.contains('shrink-0') ? last : bar;
    cluster.appendChild(wrap);
  }

  /** DOM/logic checks only, no layout reads. */
  function isTileCandidate(a, refOf) {
    if (a.querySelector(':scope > .xmd-btn--tile')) return false;
    const tile = parseHref(a);
    if (!tile) return false;
    // Inside a post, only its own photos: quoted posts render as a nested <article>,
    // and their media links carry the quoted id.
    const article = a.closest('article');
    if (article && article.parentElement && article.parentElement.closest('article')) return false;
    const own = article && refOf(article);
    return !(own && own.tweetId !== tile.tweetId);
  }

  function mountTiles(refOf) {
    const todo = [];
    for (const a of document.querySelectorAll(TILE_SEL)) if (isTileCandidate(a, refOf)) todo.push(a);
    // All layout reads first, then all writes: one reflow per scan instead of one per tile.
    const fit = [];
    for (const a of todo) {
      const r = a.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) continue; // text links, not media
      fit.push([a, getComputedStyle(a).position === 'static']);
    }
    for (const [a, isStatic] of fit) {
      if (isStatic) a.classList.add('xmd-tile-host');
      a.appendChild(
        makeButton('Download this item', 'tile', (btn) => {
          const host = btn.closest('a');
          const ref = parseHref(host);
          return ref && Object.assign(ref, { el: host });
        })
      );
    }
  }

  function scan() {
    // articleRef per article once per scan (bar + every tile of the post share it).
    const refs = new Map();
    const refOf = (article) => {
      if (!refs.has(article)) refs.set(article, articleRef(article));
      return refs.get(article);
    };
    for (const article of document.querySelectorAll('article')) mountArticle(article, refOf);
    mountTiles(refOf);
  }

  let scanTimer = 0;
  new MutationObserver(() => {
    if (!scanTimer) scanTimer = setTimeout(() => ((scanTimer = 0), scan()), 200);
  }).observe(document.body || document.documentElement, { childList: true, subtree: true });
  scan();
  console.info(`[XMD] X Media Downloader ${VERSION} loaded`);

  // ==== settings ==========================================================

  const TOKENS = [
    ['handle', 'author handle'],
    ['tweetId', 'post id'],
    ['tweetId64', 'post id, Base64URL'],
    ['index', 'media number (0, 1, …)'],
    ['ext', 'jpg / png / mp4'],
    ['kind', 'image / video / gif'],
    ['date', 'post date YYYY-MM-DD'],
    ['time', 'post time HHMMSS'],
  ];
  const SAMPLE = { handle: 'XDevelopers', tweetId: '1866000000000000000', index: 1, ext: 'jpg', kind: 'image' };

  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    for (const c of children) node.append(c);
    return node;
  }

  function openSettings() {
    if (document.getElementById('xmd-settings')) return;
    const host = el('div', { id: 'xmd-settings' });
    const root = host.attachShadow({ mode: 'open' });
    // Follow X's theme: light page -> light panel.
    const m = getComputedStyle(document.body).backgroundColor.match(/\d+/g) || [0, 0, 0];
    const light = (Number(m[0]) + Number(m[1]) + Number(m[2])) / 3 > 128;
    const border = light ? '#cfd9de' : '#333639';

    root.append(
      el('style', {
        textContent: `
        :host { all: initial; }
        .backdrop { position: fixed; inset: 0; z-index: 2147483647; display: flex; align-items: center; justify-content: center;
          background: ${light ? 'rgba(0,0,0,.4)' : 'rgba(91,112,131,.4)'}; font: 15px -apple-system, "Segoe UI", system-ui, sans-serif; }
        .panel { width: min(480px, calc(100vw - 32px)); box-sizing: border-box; padding: 24px; border-radius: 16px;
          background: ${light ? '#fff' : '#000'}; color: ${light ? '#0f1419' : '#e7e9ea'};
          box-shadow: 0 0 15px ${light ? 'rgba(101,119,134,.2)' : 'rgba(255,255,255,.2)'}; }
        h2 { margin: 0 0 4px; font-size: 20px; font-weight: 800; }
        .sub { margin: 0 0 18px; color: #71767b; font-size: 14px; }
        label { display: block; font-size: 13px; color: #71767b; margin-bottom: 6px; }
        input { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 6px; font: 14px ui-monospace, Consolas, monospace;
          color: inherit; background: transparent; border: 1px solid ${border}; outline: none; }
        input:focus { border-color: #1d9bf0; box-shadow: 0 0 0 1px #1d9bf0; }
        .preview { margin-top: 8px; font: 13px ui-monospace, Consolas, monospace; color: #71767b; word-break: break-all; }
        .tokens { display: flex; flex-wrap: wrap; gap: 6px; margin: 16px 0 6px; }
        .token { all: unset; cursor: pointer; padding: 4px 10px; border-radius: 9999px; font: 13px ui-monospace, Consolas, monospace;
          border: 1px solid ${border}; }
        .token:hover { background: rgba(29,155,240,.1); border-color: #1d9bf0; color: #1d9bf0; }
        .hint { font-size: 13px; color: #71767b; margin: 8px 0 0; line-height: 1.5; }
        .row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 22px; }
        .btn { all: unset; cursor: pointer; padding: 0 16px; height: 36px; line-height: 36px; border-radius: 9999px; font-weight: 700; font-size: 14px; }
        .primary { background: ${light ? '#0f1419' : '#eff3f4'}; color: ${light ? '#fff' : '#0f1419'}; }
        .primary:hover { opacity: .9; }
        .ghost { border: 1px solid ${light ? '#cfd9de' : '#536471'}; }
        .ghost:hover { background: ${light ? 'rgba(15,20,25,.1)' : 'rgba(239,243,244,.1)'}; }
      `,
      })
    );

    const input = el('input', { value: getTemplate(), spellcheck: false });
    const preview = el('div', { className: 'preview' });
    const hint = el('p', { className: 'hint', textContent: 'Click a token to insert it. Use / for subfolders.' });
    const render = () => {
      let path;
      try {
        path = buildPath(input.value || DEFAULT_TEMPLATE, SAMPLE);
      } catch {
        path = '—';
      }
      preview.textContent = 'Downloads/' + path;
    };
    const close = () => host.remove();
    const save = () => {
      GM_setValue('filenameTemplate', input.value.trim() || DEFAULT_TEMPLATE);
      close();
    };

    const tokens = el('div', { className: 'tokens' });
    for (const [name, desc] of TOKENS) {
      const chip = el('button', { className: 'token', type: 'button', textContent: `{${name}}`, title: desc });
      chip.addEventListener('mouseenter', () => (hint.textContent = `{${name}}: ${desc}`));
      chip.addEventListener('click', () => {
        const s = input.selectionStart ?? input.value.length;
        input.setRangeText(`{${name}}`, s, input.selectionEnd ?? s, 'end');
        input.focus();
        render();
      });
      tokens.append(chip);
    }

    const btnDefault = el('button', { className: 'btn ghost', type: 'button', textContent: 'Default' });
    const btnCancel = el('button', { className: 'btn ghost', type: 'button', textContent: 'Cancel' });
    const btnSave = el('button', { className: 'btn primary', type: 'button', textContent: 'Save' });
    btnDefault.addEventListener('click', () => {
      input.value = DEFAULT_TEMPLATE;
      render();
      input.focus();
    });
    btnCancel.addEventListener('click', close);
    btnSave.addEventListener('click', save);
    input.addEventListener('input', render);

    const backdrop = el(
      'div',
      { className: 'backdrop' },
      el(
        'div',
        { className: 'panel' },
        el('h2', { textContent: 'X Media Downloader' }),
        el('p', { className: 'sub', textContent: 'Filename format, relative to your Downloads folder.' }),
        el('label', { textContent: 'Filename template' }),
        input,
        preview,
        tokens,
        hint,
        el('div', { className: 'row' }, btnDefault, btnCancel, btnSave)
      )
    );
    backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
    // Keep X's keyboard shortcuts (j/k/l, …) away from the text field.
    root.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter') save();
    });
    root.append(backdrop);
    render();
    document.body.append(host);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  GM_registerMenuCommand('Settings…', openSettings);
})();
