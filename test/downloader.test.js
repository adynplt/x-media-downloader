const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

const script = readFileSync(join(__dirname, '..', 'x-media-downloader.user.js'), 'utf8');
const id = '1866000000000000000';
const photo = n => ({ type: 'photo', media_url_https: `https://pbs.twimg.com/media/P${n}.jpeg` });
const mp4 = (size, bitrate) => ({ content_type: 'video/mp4', url: `https://video.twimg.com/vid/${size}/v.mp4`, bitrate });
const tile = (i, post = id) => `<a href="/author/status/${post}/photo/${i}?s=20"><img src="${photo(i).media_url_https}"></a>`;
const bar = '<div role="group"><button data-engagement-action="like"></button></div>';
const article = (media, post = id) => `<article><a href="/author/status/${post}"><time></time></a>${media}${bar}</article>`;
const settle = () => new Promise(resolve => setImmediate(resolve));

function relay(element, media, post = id) {
  const tw = { rest_id: post };
  const records = new Map([[btoa('Tweet:' + post), tw]]);
  if (media) tw.media_entities2 = { __refs: media.map((m, i) => {
    if (m) {
      const item = { ...m };
      for (const field of ['video_info', 'ext_media_availability']) {
        if (!item[field]) continue;
        const key = field + i;
        const value = { ...item[field] };
        if (value.variants) value.variants = { __refs: value.variants.map((v, j) => {
          const variantKey = `${key}:${j}`;
          records.set(variantKey, v);
          return variantKey;
        }) };
        records.set(key, value);
        item[field] = { __ref: key };
      }
      records.set('m' + i, item);
    }
    return 'm' + i;
  }) };
  element.__reactFiber$test = { memoizedProps: {
    tweet: { permalink: { restId: post } },
    environment: { getStore: () => ({ getSource: () => records }) },
  } };
}

function page(t, html, options = {}) {
  const { window } = new JSDOM(html, { url: 'https://x.com/parent/status/111', runScripts: 'outside-only' });
  const { document } = window;
  const app = { window, document, downloads: [], requests: [], saved: [], warnings: [] };
  t.after(() => window.close());
  window.HTMLAnchorElement.prototype.getBoundingClientRect = () => ({ width: 200, height: 120 });
  // jsdom has no native modal implementation or layout engine.
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  Object.assign(window, {
    console: { warn: (...args) => app.warnings.push(args), debug() {}, info() {} },
    GM_info: { script: { version: 'test' } },
    GM_addStyle: css => { app.css = css; },
    GM_registerMenuCommand: (_, open) => { app.settings = open; },
    GM_getValue: (_, fallback) => options.template || fallback,
    GM_setValue: (key, value) => app.saved.push([key, value]),
    GM_download: request => {
      app.downloads.push(request);
      if (!options.defer) request.onload();
    },
    GM_xmlhttpRequest: request => {
      app.requests.push(request);
      const data = { id_str: options.responseId || id, mediaDetails: options.fallback };
      request.onload({ status: options.status || 200, responseText: JSON.stringify(data) });
    },
  });
  if ('media' in options) relay(document.querySelector('article'), options.media);
  window.eval(script);
  app.bar = () => document.querySelector('.xmd-wrap button');
  app.tiles = () => Array.from(document.querySelectorAll('.xmd-btn--tile'));
  return app;
}

const three = article(tile(1) + tile(2) + tile(3));
const all = [photo(1), photo(2), photo(3)];
for (const [name, media] of [['missing record', [photo(1), null, photo(3)]], ['short list', [photo(1), photo(3)]], ['missing field', undefined]]) {
  test(`only the requested item is downloaded: ${name}`, async t => {
    const app = page(t, three, { media, fallback: all });
    assert.ok(app.bar());
    assert.equal(app.requests.length, 0);
    app.tiles()[1].click();
    await settle();
    assert.equal(app.requests.length, 1);
    assert.deepEqual(app.downloads.map(x => x.url), ['https://pbs.twimg.com/media/P2?format=jpg&name=orig']);
  });
}

test('a missing tile never expands into a batch, even if the fallback has other items', async t => {
  const media = [photo(1), null, photo(3)];
  const app = page(t, three, { media, fallback: media });
  const button = app.tiles()[1];
  button.click();
  await settle();
  assert.equal(button.dataset.state, 'err');
  assert.equal(app.downloads.length, 0);
});

test('batch fills holes and numbers identical names in post order', async t => {
  const app = page(t, three, { media: [photo(1), null, photo(3)], fallback: all });
  app.bar().click();
  await settle();
  assert.deepEqual(app.downloads.map(x => x.name), ['', ' (1)', ' (2)'].map(s => `twitter_media_harvest/${id}${s}.jpg`));
  assert.equal(app.bar().dataset.state, 'ok');
});

test('a compacted fallback cannot duplicate the next photo or silently change a tile', async t => {
  const app = page(t, three, { media: [photo(1), null, photo(3)], fallback: [photo(1), photo(3)] });
  app.tiles()[1].click();
  await settle();
  assert.equal(app.tiles()[1].dataset.state, 'err');
  assert.equal(app.downloads.length, 0);
  app.bar().click();
  await settle();
  assert.deepEqual(app.downloads.map(x => new URL(x.url).pathname), ['/media/P1', '/media/P3']);
  assert.equal(app.bar().dataset.state, 'partial');
});

test('failed public lookup preserves available Relay items and reports partial success', async t => {
  const app = page(t, three, { media: [photo(1), null, photo(3)], status: 503 });
  app.bar().click();
  await settle();
  assert.equal(app.downloads.length, 2);
  assert.equal(app.bar().dataset.state, 'partial');
  assert.match(app.bar().title, /2 of 3/);
});

test('explicitly unavailable items are not replaced by the fallback', async t => {
  const blocked = { ...photo(1), ext_media_availability: { status: 'Unavailable' } };
  const app = page(t, three, { media: [blocked, null, photo(3)], fallback: all });
  app.bar().click();
  await settle();
  assert.equal(app.bar().dataset.state, 'partial');
  assert.deepEqual(app.downloads.map(x => new URL(x.url).pathname), ['/media/P2', '/media/P3']);
});

test('rejects a public response for a different post', async t => {
  const app = page(t, article(tile(1)), { responseId: '111', fallback: all });
  app.bar().click();
  await settle();
  assert.equal(app.bar().dataset.state, 'err');
  assert.equal(app.downloads.length, 0);
});

test('a clickable video player is not treated as a quotation', t => {
  const app = page(t, article('<div role="link"><video></video></div>'));
  assert.ok(app.bar());
});

test('nested and inline quotes get no buttons, and a reply uses its own ID', async t => {
  const quote = article(tile(1, '111'), '111');
  const inline = `<div role="link"><a href="/parent/status/111"><time></time></a>${tile(1, '111')}</div>`;
  const app = page(t, article(quote + inline, '222') + article(inline + tile(1)), { fallback: [photo(1)] });
  assert.equal(app.document.querySelectorAll('.xmd-wrap').length, 1);
  assert.equal(app.tiles().length, 1);
  app.bar().click();
  await settle();
  assert.equal(new URL(app.requests[0].url).searchParams.get('id'), id);
  assert.equal(app.downloads.length, 1);
});

test('ambiguous permalinks do not guess the first post or the page ID', t => {
  const app = page(t, `<article><a href="/other/status/111"></a><a href="/author/status/${id}"></a>${tile(1)}${bar}</article>`);
  assert.equal(app.document.querySelector('.xmd-btn'), null);
});

test('bar and tile share an active transfer, handle partial failure and allow retry', async t => {
  const app = page(t, three, { media: all, defer: true });
  app.bar().click();
  app.tiles()[0].click();
  await settle();
  assert.equal(app.downloads.length, 3);
  assert.equal(app.requests.length, 0);
  for (const file of app.downloads) file.onprogress({ total: 100, loaded: 50 });
  assert.match(app.bar().title, /50%/);
  app.downloads[0].onerror({ error: 'failed' });
  app.downloads[1].onload();
  app.downloads[2].onload();
  await settle();
  assert.equal(app.bar().dataset.state, 'partial');
  assert.equal(app.tiles()[0].dataset.state, 'err');
  app.tiles()[0].click();
  await settle();
  assert.equal(app.downloads.length, 4);
  app.downloads[3].onload();
  await settle();
  assert.equal(app.tiles()[0].dataset.state, 'ok');
});

test('bitrate wins, then resolution; GIFs without bitrate still choose the largest MP4', async t => {
  const media = [
    { type: 'video', video_info: { variants: [mp4('640x360', 50), mp4('1920x1080', 30), mp4('1280x720', 50)] } },
    { type: 'animated_gif', video_info: { variants: [mp4('200x100'), mp4('400x200')] } },
  ];
  const app = page(t, article('<video></video>'), { media, template: '{kind}_{index}' });
  app.bar().click();
  await settle();
  assert.deepEqual(app.downloads.map(x => x.name), ['video_0.mp4', 'gif_1.mp4']);
  assert.match(app.downloads[0].url, /1280x720/);
  assert.match(app.downloads[1].url, /400x200/);
  assert.equal(app.requests.length, 0);
});

test('accepts video-cf.twimg.com MP4 variants from Relay without fallback', async t => {
  const media = [{
    type: 'video',
    ext_media_availability: { status: 'Available' },
    video_info: { variants: [
      { content_type: 'application/x-mpegURL', url: 'https://video-cf.twimg.com/amplify_video/1/pl/a.m3u8' },
      { content_type: 'video/mp4', url: 'https://video-cf.twimg.com/amplify_video/1/vid/avc1/480x270/a.mp4', bitrate: 256000 },
      { content_type: 'video/mp4', url: 'https://video-cf.twimg.com/amplify_video/1/vid/avc1/1280x720/b.mp4', bitrate: 832000 },
    ] },
  }];
  const app = page(t, article('<video></video>'), { media, status: 403 });
  app.bar().click();
  await settle();
  assert.equal(app.downloads.length, 1);
  assert.match(app.downloads[0].url, /^https:\/\/video-cf\.twimg\.com\/.*1280x720/);
  assert.equal(app.requests.length, 0);
});

test('no MP4 triggers fallback, then a visible error instead of a silent skip', async t => {
  const media = [{ type: 'video', video_info: { variants: [{ content_type: 'application/x-mpegURL' }] } }];
  const app = page(t, article('<video></video>'), { media, fallback: media });
  app.bar().click();
  await settle();
  assert.equal(app.requests.length, 1);
  assert.match(app.bar().title, /MP4/);
  assert.equal(app.downloads.length, 0);
});

test('a replaced Relay environment is used on the next click', async t => {
  const app = page(t, article(tile(1)), { media: [photo(1)] });
  app.bar().click();
  await settle();
  relay(app.document.querySelector('article'), [photo(9)]);
  app.bar().click();
  await settle();
  assert.match(app.downloads[1].url, /P9/);
});

test('finds Relay environment past 256 fiber hops and on queryRef/firstQueryRef', async t => {
  for (const [depth, prop] of [[327, 'value'], [106, 'queryRef'], [112, 'firstQueryRef']]) {
    const app = page(t, article(tile(1)), { media: [photo(1)], status: 403 });
    const el = app.document.querySelector('article');
    const env = el.__reactFiber$test.memoizedProps.environment;
    let node = { memoizedProps: { [prop]: { environment: env } } };
    for (let i = 0; i < depth; i++) node = { memoizedProps: {}, return: node };
    el.__reactFiber$test = node;
    app.bar().click();
    await settle();
    assert.equal(app.downloads.length, 1, `${prop} at depth ${depth}`);
    assert.equal(app.requests.length, 0, `${prop} should not fall back`);
  }
});

test('late src, href changes and inserted posts update only affected DOM', async t => {
  const app = page(t, article('<a><img></a>') + article(tile(1, '222'), '222'));
  const [first, other] = app.document.querySelectorAll('article');
  const untouched = t.mock.method(other, 'querySelectorAll');
  const img = first.querySelector('img');
  img.src = photo(1).media_url_https;
  img.parentNode.href = `/author/status/${id}/photo/1`;
  const scan = () => new Promise(resolve => app.window.setTimeout(resolve, 150));
  await scan();
  assert.equal(first.querySelectorAll('.xmd-btn').length, 2);
  img.parentNode.href = '/other/status/333/photo/1';
  app.document.body.insertAdjacentHTML('beforeend', article(tile(1, '444'), '444'));
  await scan();
  assert.equal(first.querySelectorAll('.xmd-btn').length, 0);
  assert.equal(app.document.querySelectorAll('.xmd-wrap').length, 2);
  assert.equal(untouched.mock.callCount(), 0);
});

test('filename tokens, local date and Windows segment rules', async t => {
  const long = 'a'.repeat(119);
  const template = `CON/aux.txt/${long}.xyz/COM1/{handle}/{tweetId64}/{date}/{time}/{index}.{ext}`;
  const app = page(t, article(tile(1)), { media: [photo(1)], template });
  app.bar().click();
  await settle();
  const d = new Date(Number((BigInt(id) >> 22n) + 1288834974657n));
  const pad = n => String(n).padStart(2, '0');
  const date = [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
  const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join('');
  assert.equal(app.downloads[0].name, `_CON/_aux.txt/${long}/_COM1/author/${Buffer.from(id).toString('base64url')}/${date}/${time}/0.jpg`);
});

test('settings: Enter on Cancel does not save; Escape cancels; input Enter saves the preview', t => {
  const app = page(t, '');
  const key = (element, key) => element.dispatchEvent(new app.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const open = () => {
    app.settings();
    return app.document.querySelector('#xmd-settings').shadowRoot;
  };
  let root = open();
  const cancel = root.querySelectorAll('.btn')[1];
  cancel.focus();
  assert.equal(key(cancel, 'Enter'), true);
  cancel.click();
  root = open();
  key(root.querySelector('input'), 'Escape');
  assert.equal(app.document.querySelector('#xmd-settings'), null);
  assert.equal(app.saved.length, 0);
  root = open();
  const input = root.querySelector('input');
  assert.equal(root.activeElement, input);
  input.value = '  {handle}/{index}  ';
  input.dispatchEvent(new app.window.Event('input'));
  assert.equal(root.querySelector('.preview').textContent, 'Downloads/XDevelopers/0.jpg');
  key(input, 'Enter');
  assert.deepEqual(app.saved, [['filenameTemplate', '{handle}/{index}']]);
});
