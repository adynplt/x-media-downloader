// ==UserScript==
// @name         X Media Downloader
// @namespace    x-media-downloader
// @version      3.4.2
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
// @connect      cdn.syndication.twimg.com
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @connect      video-cf.twimg.com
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

  const INFO = typeof GM_info === 'undefined' ? null : GM_info;
  const DEFAULT_TEMPLATE = 'twitter_media_harvest/{tweetId}.{ext}';
  const ID = /^\d{1,25}$/;
  const MEDIA_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com', 'video-cf.twimg.com']);
  const TWITTER_EPOCH = 1288834974657n;

  // Firefox runs userscripts in a sandbox; page-set properties (React fibers) need the waiver.
  const raw = (obj) => (obj && obj.wrappedJSObject) || obj;

  // ==== media parsing ======================================================

  const PHOTO_EXT = /\.(jpe?g|png|webp|gif|avif)$/i;

  function mediaUrl(src) {
    if (!src) return null;
    try {
      const url = new URL(src);
      return url.protocol === 'https:' && MEDIA_HOSTS.has(url.hostname) ? url : null;
    } catch {
      return null;
    }
  }

  /** pbs.twimg.com/media/ID.jpg -> pbs.twimg.com/media/ID?format=jpg&name=orig */
  function photo(src) {
    const u = mediaUrl(src);
    if (!u) return null;
    const m = u.pathname.match(PHOTO_EXT);
    let ext = (u.searchParams.get('format') || m?.[1] || 'jpg').toLowerCase();
    if (!/^(?:jpe?g|png|webp|gif|avif)$/.test(ext)) return null;
    if (ext === 'jpeg') ext = 'jpg';
    if (m) u.pathname = u.pathname.slice(0, -m[0].length);
    u.search = `?format=${ext}&name=orig`;
    return { url: u.href, ext };
  }

  function pixels(v) {
    const match = String(v.url).match(/\/(\d+)x(\d+)\//);
    return (Number(v.width) * Number(v.height)) || (match ? Number(match[1]) * Number(match[2]) : 0);
  }

  function bestMp4(variants) {
    let best = null;
    let rate = -1;
    for (const v of variants || []) {
      if (v?.content_type !== 'video/mp4' || !mediaUrl(v.url)) continue;
      const bitrate = Number(v.bitrate) || 0;
      if (!best || bitrate > rate || (bitrate === rate && pixels(v) > pixels(best))) {
        best = v;
        rate = bitrate;
      }
    }
    return best;
  }

  // Keep positions intact: undefined = incomplete (try fallback), null = explicitly unavailable.
  function mediaSlot(m, index, tweetId, handle) {
    if (!m) return undefined;
    const status = m.ext_media_availability?.status;
    if (status && status !== 'Available') return null;
    if (m.type === 'photo') {
      const p = photo(m.media_url_https);
      if (p) return { kind: 'image', ...p, index, tweetId, handle };
    } else if (m.type === 'video' || m.type === 'animated_gif') {
      const v = bestMp4(m.video_info?.variants);
      if (v) return { kind: m.type === 'video' ? 'video' : 'gif', url: String(v.url), ext: 'mp4', index, tweetId, handle };
    }
    return undefined;
  }

  // ==== source 1: Relay store =============================================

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

  // Resolve against the current tree, not an environment left over from an earlier SPA route.
  function relayRecord(ref) {
    try {
      let fiber = fiberOf(ref.el);
      for (let i = 0; fiber && i < 2048; i++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        const env =
          props?.value?.environment ||
          props?.environment ||
          props?.queryRef?.environment ||
          props?.firstQueryRef?.environment;
        if (typeof env?.getStore !== 'function') continue;
        const src = env.getStore().getSource();
        const tw = src.get(btoa('Tweet:' + ref.tweetId));
        if (!tw || (tw.rest_id && String(tw.rest_id) !== ref.tweetId)) return null;
        return { src, tw };
      }
    } catch (err) {
      console.warn('[XMD] Relay lookup failed', err);
    }
    return null;
  }

  function fromRelay(ref) {
    const record = relayRecord(ref);
    if (!record) return [];
    const { src, tw } = record;
    const ids = tw.media_entities2?.__refs;
    if (!ids?.length) return [];
    const get = (r) => r?.__ref ? src.get(r.__ref) : null;
    const core = get(tw.core);
    const results = get(core?.user_results);
    const user = get(results?.result);
    const handle = String(get(user?.core)?.screen_name || ref.handle);
    return Array.from(ids, (id, i) => {
      if (!id || (ref.index && i + 1 !== ref.index)) return undefined;
      const m = src.get(id);
      if (!m) return undefined;
      const variants = get(m.video_info)?.variants?.__refs;
      return mediaSlot({
        type: m.type,
        media_url_https: m.media_url_https,
        ext_media_availability: get(m.ext_media_availability),
        video_info: variants && { variants: Array.from(variants, (key) => key && src.get(key)) },
      }, i + 1, ref.tweetId, handle);
    });
  }

  // ==== source 2: syndication =============================================

  function syndication({ tweetId, handle }) {
    const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&lang=en&token=${token}`,
        anonymous: true,
        timeout: 10000,
        onload: (r) => {
          try {
            if (r.status !== 200) throw new Error(`Media lookup failed (HTTP ${r.status})`);
            const data = JSON.parse(r.responseText);
            if (data?.id_str !== tweetId || !Array.isArray(data.mediaDetails)) {
              throw new Error('No matching public media found');
            }
            const author = data.user?.screen_name || handle;
            resolve(data.mediaDetails.map((m, i) => mediaSlot(m, i + 1, tweetId, author)));
          } catch (err) {
            reject(err);
          }
        },
        onerror: () => reject(new Error('Media lookup failed')),
        onabort: () => reject(new Error('Media lookup cancelled')),
        ontimeout: () => reject(new Error('Media lookup timed out')),
      });
    });
  }

  // ==== downloading =======================================================

  function getTemplate() {
    return GM_getValue('filenameTemplate', DEFAULT_TEMPLATE) || DEFAULT_TEMPLATE;
  }

  /** Strip characters Windows/Firefox reject in a path segment. */
  function cleanSegment(s) {
    const part = String(s)
      .replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_')
      .replace(/^[\s.]+/, '')
      .slice(0, 120)
      .replace(/[\s.]+$/, '');
    return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part) ? '_' + part : part;
  }

  function buildPath(template, item) {
    const created = /\{(?:date|time)\}/.test(template)
      ? new Date(Number((BigInt(item.tweetId) >> 22n) + TWITTER_EPOCH))
      : null;
    const pad = (n) => String(n).padStart(2, '0');
    const tokens = {
      handle: item.handle || 'unknown',
      tweetId: item.tweetId,
      get tweetId64() { return btoa(item.tweetId).replace(/=+$/, ''); }, // decimal digits never encode to + or /
      index: String(item.index - 1), // 0-based in filenames, like the old extension
      ext: item.ext,
      kind: item.kind,
      get date() { return `${created.getFullYear()}-${pad(created.getMonth() + 1)}-${pad(created.getDate())}`; },
      get time() { return `${pad(created.getHours())}${pad(created.getMinutes())}${pad(created.getSeconds())}`; },
    };
    const filled = template.replace(/\{(\w+)\}/g, (m, k) => Object.hasOwn(tokens, k) ? cleanSegment(tokens[k]) : m);
    const segments = filled
      .split(/[\\/]+/)
      .map(cleanSegment)
      .filter(Boolean);
    if (!segments.length) segments.push(`${item.tweetId}_${item.index}`);
    const last = segments[segments.length - 1];
    if (!last.toLowerCase().endsWith('.' + item.ext)) segments[segments.length - 1] = last + '.' + item.ext;
    return segments.join('/');
  }

  // Tampermonkey "native" mode fetches the whole file first and only then hands it to the browser,
  // so the download shows up when it is already finished. "browser" mode starts it right away.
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
        onabort: () => reject(new Error('Download cancelled')),
        ontimeout: () => reject(new Error('Timed out')),
      });
    });
  }

  // Bar and tile clicks can overlap. Share the transfer, not just the initial lookup.
  const transfers = new Map();
  function downloadOnce(item, name, progress) {
    const key = `${item.tweetId}:${item.index}`;
    if (!transfers.has(key)) {
      const task = gmDownload(item.url, name, progress).finally(() => transfers.delete(key));
      transfers.set(key, task);
    }
    return transfers.get(key);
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
    const names = new Map();
    const results = await Promise.allSettled(items.map((item, i) => {
      const path = buildPath(template, item);
      // Number collisions in media order, not in network completion order.
      const n = names.get(path) || 0;
      names.set(path, n + 1);
      const name = n ? path.replace(/\.[^.]+$/, ` (${n}).${item.ext}`) : path;
      return downloadOnce(item, name, progress(i));
    }));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length === items.length) throw failures[0].reason;
    for (const failure of failures) console.warn('[XMD] Download failed', failure.reason);
    return items.length - failures.length;
  }

  async function resolveItems(ref) {
    let slots = [];
    try {
      slots = fromRelay(ref);
    } catch (err) {
      console.warn('[XMD] Incomplete Relay data', err);
    }
    // A shorter list may have lost a middle entry. Its positions cannot identify a tile.
    const short = slots.length < ref.expected;
    const missing = ref.index
      ? slots[ref.index - 1] !== null && (short || !slots[ref.index - 1])
      : !slots.length || short || slots.includes(undefined);
    if (missing) {
      try {
        const fallback = await syndication(ref);
        // Do not splice a compacted public list into a longer one: [A, C] would turn
        // [A, missing, C] into [A, C, C] and falsely report a complete download.
        if (fallback.length < slots.length || (ref.index && fallback.length < ref.expected)) {
          throw new Error('Could not confirm the requested media position');
        }
        const replace = fallback.length > slots.length;
        for (let i = 0; i < fallback.length; i++) {
          if (slots[i] === undefined || (replace && slots[i] !== null)) slots[i] = fallback[i];
        }
      } catch (err) {
        if (ref.index || !slots.some(Boolean)) throw err;
        console.warn('[XMD] Could not complete media list', err);
      }
    }
    const items = ref.index ? [slots[ref.index - 1]].filter(Boolean) : slots.filter(Boolean);
    const total = ref.index ? 1 : Math.max(ref.expected, slots.length);
    if (!items.length) throw new Error('Requested media unavailable or no downloadable MP4 found');
    console.debug(`[XMD] ${ref.tweetId}: ${items.length}/${total} via ${missing ? 'syndication fallback' : 'Relay'}`);
    return { items, total };
  }

  async function onButton(btn, ref) {
    if (btn.dataset.state === 'busy') return;
    setState(btn, 'busy', 'Looking up media…');
    try {
      const { items, total } = await resolveItems(ref);
      // On first use Tampermonkey may show a one-time downloads permission prompt; this waits for it.
      const label = `Downloading ${items.length} file${items.length === 1 ? '' : 's'}…`;
      setState(btn, 'busy', label);
      const n = await downloadItems(items, (pct) => setState(btn, 'busy', `${label} ${pct}%`));
      if (n < total) setState(btn, 'partial', `Downloaded ${n} of ${total}. ${total - n} failed or unavailable.`);
      else setState(btn, 'ok', `Downloaded ${n} file${n === 1 ? '' : 's'}`);
      if (INFO?.downloadMode === 'native' && !modeHintShown) {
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
    if (btn.dataset.timer) clearTimeout(Number(btn.dataset.timer));
    btn.dataset.state = state;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    if (state === 'busy') return;
    btn.dataset.timer = String(setTimeout(() => {
      delete btn.dataset.state;
      delete btn.dataset.timer;
      btn.title = btn.dataset.label;
      btn.setAttribute('aria-label', btn.title);
    }, state === 'ok' ? 2500 : 10000));
  }

  // ==== UI ================================================================

  const STATUS_HREF = /^(?:https:\/\/(?:x|twitter)\.com)?\/([A-Za-z0-9_]{1,30})\/status\/(\d{1,25})(?:\/(?:photo|video)\/([1-9]\d?))?\/?(?:[?#].*)?$/i;
  const MEDIA_SEL = 'img[src*="//pbs.twimg.com/media/"], img[src*="_video_thumb/"], video';
  const TILE_SEL = 'a[href*="/status/"][href*="/photo/"], a[href*="/status/"][href*="/video/"]';
  const TILE_HOSTS = `${TILE_SEL}, a[data-xmd-tile]`;
  const QUOTE_SEL = '[data-testid="quoteTweet"], [data-testid="quote"]';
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
    .xmd-btn[data-state='partial'] { color: #e68a00 !important; }
    .xmd-btn:focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }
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
    @media (hover: none), (pointer: coarse) {
      .xmd-btn--tile { opacity: 1; width: 40px; height: 40px; }
    }
  `);

  function parseHref(a) {
    const m = a && (a.getAttribute('href') || '').match(STATUS_HREF);
    return m ? { handle: m[1], tweetId: m[2], index: Number(m[3] || 0) } : null;
  }

  /** The article's own tweet id from React props (`tweet.permalink.restId`, a few fibers above <article>). */
  function fiberTweetId(article) {
    try {
      let fiber = fiberOf(article);
      for (let i = 0; fiber && i < 12; i++, fiber = fiber.return) {
        const p = fiber.memoizedProps;
        const id = p?.tweet?.permalink?.restId;
        if (id && ID.test(String(id))) return String(id);
      }
    } catch (err) {
      console.debug('[XMD] Could not read post props', err);
    }
    return null;
  }

  function belongsTo(node, article) {
    if (node.closest('article') !== article) return false;
    const quote = node.parentElement?.closest(`${QUOTE_SEL}, div[role="link"]`);
    if (!quote || !article.contains(quote)) return true;
    // A media player can itself be a clickable div. Inline quotes contain a permalink.
    return !quote.matches(QUOTE_SEL) && !quote.querySelector('a[href*="/status/"] time');
  }

  // A page's URL can identify a parent, not its replies. Never use link order to break a tie.
  function articleRef(article) {
    if (!article || article.parentElement?.closest(`article, ${QUOTE_SEL}`)) return null;
    const fiberId = fiberTweetId(article);
    const links = new Map();
    const times = new Set();
    const counts = new Map();
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (!belongsTo(a, article)) continue;
      const ref = parseHref(a);
      if (!ref || (fiberId && ref.tweetId !== fiberId)) continue;
      if (ref.index) {
        counts.set(ref.tweetId, Math.max(counts.get(ref.tweetId) || 0, ref.index));
      } else {
        links.set(ref.tweetId, ref.handle);
        if (!fiberId && a.querySelector('time')) times.add(ref.tweetId);
      }
    }
    const ids = times.size ? times : links;
    const tweetId = fiberId || (ids.size === 1 && ids.keys().next().value);
    if (!tweetId) return null;
    return { tweetId, handle: links.get(tweetId) || '', index: 0, expected: counts.get(tweetId) || 0, el: article };
  }

  function tileRef(a, refOf = articleRef) {
    const tile = parseHref(a);
    if (!tile?.index) return null;
    const article = a.closest('article');
    if (!article) return a.closest(QUOTE_SEL) ? null : { ...tile, el: a, expected: tile.index };
    if (!belongsTo(a, article)) return null;
    const own = refOf(article);
    return own?.tweetId === tile.tweetId ? { ...tile, el: article, expected: own.expected } : null;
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
    btn.dataset.label = label;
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

  function hasOwnMedia(article, ref) {
    for (const media of article.querySelectorAll(MEDIA_SEL)) {
      if (!belongsTo(media, article)) continue;
      const link = parseHref(media.closest('a[href*="/status/"]'));
      if (link && link.tweetId !== ref.tweetId) continue;
      // Only an explicit empty list is authoritative. A missing field may still be loading.
      return ref.expected > 0 || relayRecord(ref)?.tw.media_entities2?.__refs?.length !== 0;
    }
    return false;
  }

  function mountArticle(article, refOf) {
    const existing = Array.from(article.querySelectorAll('.xmd-wrap')).find((w) => w.closest('article') === article);
    if (!existing && !article.querySelector(MEDIA_SEL)) return;
    const ref = refOf(article);
    let bar = null;
    if (ref && hasOwnMedia(article, ref)) {
      for (const g of article.querySelectorAll(BAR_SEL)) {
        if (belongsTo(g, article) && g.querySelector('[data-engagement-action]')) bar = g;
      }
    }
    if (existing) {
      if (bar?.contains(existing) && existing.dataset.tweetId === ref.tweetId && existing.firstElementChild) return;
      existing.remove();
    }
    if (!bar) return;
    const wrap = document.createElement('div');
    wrap.className = 'xmd-wrap';
    wrap.dataset.tweetId = ref.tweetId;
    wrap.appendChild(makeButton('Download media', 'bar', (btn) => articleRef(btn.closest('article'))));
    // Sit next to Bookmark in X's right-hand cluster when present, like Share used to.
    const last = bar.lastElementChild;
    const cluster = last && !last.hasAttribute('data-engagement-action') && last.classList.contains('shrink-0') ? last : bar;
    cluster.appendChild(wrap);
  }

  function mountTiles(anchors, refOf) {
    // Clean up recycled anchors before reading layout for new buttons.
    const candidates = [];
    const fit = [];
    for (const a of anchors) {
      const ref = tileRef(a, refOf);
      const key = ref && `${ref.tweetId}:${ref.index}`;
      if (a.dataset.xmdTile) {
        const old = a.querySelector(':scope > .xmd-btn--tile');
        if (old && key === a.dataset.xmdTile) continue;
        old?.remove();
        a.classList.remove('xmd-tile-host');
        delete a.dataset.xmdTile;
      }
      if (ref) candidates.push([a, key]);
    }
    for (const [a, key] of candidates) {
      const r = a.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) {
        if (!r.width || !r.height) pendingSize?.observe(a);
        continue;
      }
      pendingSize?.unobserve(a);
      fit.push([a, key, getComputedStyle(a).position === 'static']);
    }
    for (const [a, key, isStatic] of fit) {
      a.dataset.xmdTile = key;
      if (isStatic) a.classList.add('xmd-tile-host');
      a.appendChild(makeButton('Download this item', 'tile', (btn) => tileRef(btn.closest('a'))));
    }
  }

  // Only the initial discovery walks the document. Batch subsequent work by containing post.
  const dirty = new Set();
  let scanTimer = 0;
  function scheduleScan() {
    if (dirty.size && !scanTimer) scanTimer = setTimeout(scan, 100);
  }

  const pendingSize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      if (target.isConnected && (!contentRect.width || !contentRect.height)) continue;
      pendingSize.unobserve(target);
      if (target.isConnected) dirty.add(target);
    }
    scheduleScan();
  });

  function scan() {
    scanTimer = 0;
    const anchors = new Set();
    const refs = new Map();
    const refOf = (article) => {
      if (!refs.has(article)) refs.set(article, articleRef(article));
      return refs.get(article);
    };
    for (const node of dirty) {
      if (!node.isConnected) continue;
      if (node.matches('article')) {
        mountArticle(node, refOf);
        for (const a of node.querySelectorAll(TILE_HOSTS)) anchors.add(a);
      } else {
        anchors.add(node);
      }
    }
    dirty.clear();
    mountTiles(anchors, refOf);
  }

  const CANDIDATES = `article, ${TILE_HOSTS}`;
  function discover(root) {
    if (root.matches(CANDIDATES)) dirty.add(root);
    for (const node of root.querySelectorAll(CANDIDATES)) dirty.add(node);
  }

  new MutationObserver((changes) => {
    for (const { target, type, addedNodes, removedNodes } of changes) {
      if (type === 'childList' && !removedNodes.length && addedNodes.length === 1 &&
          addedNodes[0].matches?.('.xmd-wrap, .xmd-btn')) continue;
      const article = target.closest('article');
      if (article) {
        dirty.add(article);
        continue;
      }
      const host = target.closest(TILE_HOSTS);
      if (host) dirty.add(host);
      for (const node of addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) discover(node);
      }
    }
    scheduleScan();
  }).observe(document.body || document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['href', 'src', 'poster', 'role', 'data-testid', 'data-engagement-action'],
  });
  discover(document.documentElement);
  scan();
  console.info(`[XMD] X Media Downloader ${INFO?.script?.version || ''} loaded`);

  // ==== settings ==========================================================

  const TOKENS = [
    ['handle', 'author handle'],
    ['tweetId', 'post id'],
    ['tweetId64', 'post id, Base64URL'],
    ['index', 'media number (0, 1, …)'],
    ['ext', 'jpg / png / mp4'],
    ['kind', 'image / video / gif'],
    ['date', 'post date YYYY-MM-DD (local time)'],
    ['time', 'post time HHMMSS (local time)'],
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
        dialog[open] { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
          width: 100%; height: 100%; max-width: none; max-height: none; padding: 0; margin: 0; border: 0;
          background: transparent; font: 15px -apple-system, "Segoe UI", system-ui, sans-serif; }
        dialog::backdrop { background: ${light ? 'rgba(0,0,0,.4)' : 'rgba(91,112,131,.4)'}; }
        .panel { width: min(480px, calc(100% - 32px)); max-height: calc(100% - 32px); overflow: auto;
          overscroll-behavior: contain; box-sizing: border-box; padding: 24px; border-radius: 16px;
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
        .row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 22px; }
        button:focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }
        .btn { all: unset; cursor: pointer; padding: 0 16px; height: 36px; line-height: 36px; border-radius: 9999px; font-weight: 700; font-size: 14px; }
        .primary { background: ${light ? '#0f1419' : '#eff3f4'}; color: ${light ? '#fff' : '#0f1419'}; }
        .primary:hover { opacity: .9; }
        .ghost { border: 1px solid ${light ? '#cfd9de' : '#536471'}; }
        .ghost:hover { background: ${light ? 'rgba(15,20,25,.1)' : 'rgba(239,243,244,.1)'}; }
      `,
      })
    );

    const input = el('input', { id: 'template', value: getTemplate(), spellcheck: false, autofocus: true });
    const preview = el('div', { className: 'preview' });
    const hint = el('p', { className: 'hint', textContent: 'Click a token to insert it. Use / for subfolders.' });
    const template = () => input.value.trim() || DEFAULT_TEMPLATE;
    const render = () => {
      preview.textContent = 'Downloads/' + buildPath(template(), SAMPLE);
    };
    const close = () => {
      dialog.close();
      host.remove();
    };
    const save = () => {
      GM_setValue('filenameTemplate', template());
      close();
    };

    const tokens = el('div', { className: 'tokens' });
    for (const [name, desc] of TOKENS) {
      const chip = el('button', { className: 'token', type: 'button', textContent: `{${name}}`, title: desc });
      const describe = () => (hint.textContent = `{${name}}: ${desc}`);
      chip.addEventListener('mouseenter', describe);
      chip.addEventListener('focus', describe);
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

    const dialog = el(
      'dialog',
      { ariaLabel: 'X Media Downloader settings' },
      el(
        'div',
        { className: 'panel' },
        el('h2', { textContent: 'X Media Downloader' }),
        el('p', { className: 'sub', textContent: 'Filename format, relative to your Downloads folder.' }),
        el('label', { htmlFor: 'template', textContent: 'Filename template' }),
        input,
        preview,
        tokens,
        hint,
        el('div', { className: 'row' }, btnDefault, btnCancel, btnSave)
      )
    );
    dialog.addEventListener('click', (e) => e.target === dialog && close());
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      close();
    });
    // Keep X's keyboard shortcuts (j/k/l, …) away from the text field.
    root.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Escape' || (e.key === 'Enter' && e.target === input)) {
        e.preventDefault();
        if (e.key === 'Escape') close();
        else save();
      }
    });
    root.append(dialog);
    render();
    document.body.append(host);
    dialog.showModal();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  GM_registerMenuCommand('Settings…', openSettings);
})();
