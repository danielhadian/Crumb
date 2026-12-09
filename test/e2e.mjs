// End-to-end test: loads Crumb into a disposable headless Chrome profile, opens the popup
// against a local fixture page and checks what it reads, shows, copies and exports.
//
//   npm test                       (CHROME_PATH overrides the Chrome binary)
//   CRUMB_SHOTS=dir npm test       (also saves popup screenshots to dir)
//
// Needs Chrome 126+ (Extensions.loadUnpacked over --remote-debugging-pipe). No dependencies.

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'test', 'fixture');
const shots = process.env.CRUMB_SHOTS;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crumb-e2e-'));
const downloads = path.join(work, 'downloads');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- fixture server ---------- */

const server = http.createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : req.url.slice(1);
  const full = path.join(fixture, path.basename(file));
  if (!fs.existsSync(full)) return res.writeHead(404).end();
  const headers = { 'Cache-Control': 'no-store', 'Content-Type': file.endsWith('.js') ? 'text/javascript' : 'text/html' };
  if (file === 'index.html')
    headers['Set-Cookie'] = [
      'sid=s3cr3t-session; Path=/; HttpOnly; SameSite=Lax',
      'prefs=dark; Path=/; Max-Age=86400',
      'other_path=x; Path=/admin',
      '__Host-chips=part1; Secure; Path=/; SameSite=None; Partitioned',
    ];
  res.writeHead(200, headers).end(fs.readFileSync(full));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const siteUrl = `http://localhost:${server.address().port}/`;

/* ---------- Chrome over the DevTools pipe ---------- */

fs.mkdirSync(path.join(work, 'profile', 'Default'), { recursive: true });
fs.mkdirSync(downloads);
fs.writeFileSync(
  path.join(work, 'profile', 'Default', 'Preferences'),
  JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }),
);

const chrome = spawn(
  process.env.CHROME_PATH || 'google-chrome',
  [
    '--headless=new',
    `--user-data-dir=${path.join(work, 'profile')}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
);

let seq = 0;
let buffer = '';
const pending = new Map();
chrome.stdio[4].on('data', (chunk) => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf('\0')) >= 0; ) {
    const msg = JSON.parse(buffer.slice(0, i));
    buffer = buffer.slice(i + 1);
    const p = pending.get(msg.id);
    if (!p) continue;
    pending.delete(msg.id);
    msg.error ? p.reject(new Error(`${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
  }
});

const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, method });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0');
  });

const evaluate = async (sessionId, expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};

const open = async (url, opts = {}) => {
  const { targetId } = await send('Target.createTarget', { url, ...opts });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  return { targetId, sessionId };
};

/* ---------- test steps ---------- */

let failures = 0;
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.log(`  ✗ ${name}\n    ${e.message.split('\n').join('\n    ')}`);
  }
};

try {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const { id: extId } = await send('Extensions.loadUnpacked', { path: root });
  const site = await open(siteUrl);
  for (let i = 0; i < 50 && (await evaluate(site.sessionId, 'window.__ready')) !== true; i++) await sleep(200);
  assert.equal(await evaluate(site.sessionId, 'window.__ready'), true, 'fixture page failed to initialise');

  const pop = await open(`chrome-extension://${extId}/popup.html`, { background: true });
  const P = (expr) => evaluate(pop.sessionId, expr);
  const setViewport = (height) =>
    send('Emulation.setDeviceMetricsOverride', { width: 440, height, deviceScaleFactor: 2, mobile: false }, pop.sessionId);
  const clipboard = () => P('navigator.clipboard.readText()');
  const click = (selector) => P(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const filter = (q) => P(`{ const s = document.querySelector('#search'); s.value = ${JSON.stringify(q)}; s.dispatchEvent(new Event('input')); }`);
  const shot = async (name) => {
    if (!shots) return;
    const { data } = await Promise.race([
      send('Page.captureScreenshot', { format: 'png' }, pop.sessionId),
      sleep(8000).then(() => ({ data: null })),
    ]);
    if (data) fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  // The popup reads the active tab when it loads, so load it behind the site tab, then bring it forward.
  const reloadPopup = async () => {
    await send('Target.activateTarget', { targetId: site.targetId });
    await send('Page.reload', {}, pop.sessionId);
    for (let i = 0; i < 40 && !(await P(`!!document.querySelector('.row, .state strong')?.textContent && !document.querySelector('.state')?.textContent.startsWith('Reading')`)); i++) await sleep(100);
    await send('Target.activateTarget', { targetId: pop.targetId });
    await sleep(150);
  };

  if (shots) fs.mkdirSync(shots, { recursive: true });
  await setViewport(580);
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }, pop.sessionId);
  await send('Browser.grantPermissions', { origin: `chrome-extension://${extId}`, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await reloadPopup();

  console.log(`Crumb ${manifest.version} on Chrome, fixture ${siteUrl}`);

  await step('name is exactly "Crumb"', async () => {
    assert.equal(manifest.name, 'Crumb');
    assert.equal(manifest.action.default_title, 'Crumb');
  });

  await step('opens on the All view with every data type counted', async () => {
    const tabs = await P(`[...document.querySelectorAll('.tab')].map(t => [t.dataset.tab, t.getAttribute('aria-selected'), t.querySelector('.count')?.textContent])`);
    assert.deepEqual(tabs, [
      ['all', 'true', '15'],
      ['cookies', 'false', '4'],
      ['localStorage', 'false', '5'],
      ['sessionStorage', 'false', '1'],
      ['indexedDB', 'false', '3'],
      ['other', 'false', '2'],
    ]);
    const heads = await P(`[...document.querySelectorAll('.section-head')].map(h => h.textContent)`);
    assert.deepEqual(heads, ['Cookies4', 'Local storage5', 'Session storage1', 'IndexedDB3', 'Other2']);
    await shot('1-all');
  });

  await step('page-supplied markup is shown as text, never executed', async () => {
    assert.equal(await P(`document.querySelectorAll('#list img, #list script').length`), 0);
    assert.ok(await P(`[...document.querySelectorAll('.row-title')].some(t => t.textContent === '<img src=x onerror=alert(1)>')`));
  });

  await step('only the data list scrolls, also when the popup is short (browser zoom)', async () => {
    for (const height of [580, 420]) {
      await setViewport(height);
      await P(`dispatchEvent(new Event('resize'))`);
      await sleep(100);
      const m = await P(`({
        frame: document.scrollingElement.scrollHeight - innerHeight,
        footerBottom: document.querySelector('.actions').getBoundingClientRect().bottom,
        listScrolls: document.querySelector('#list').scrollHeight > document.querySelector('#list').clientHeight,
        innerHeight })`);
      assert.ok(m.frame <= 0, `popup frame scrolls by ${m.frame}px at height ${height}`);
      assert.ok(m.footerBottom <= m.innerHeight + 0.5, `footer cut off at height ${height}`);
      assert.ok(m.listScrolls, `list should scroll at height ${height}`);
      if (height === 420) await shot('2-short-popup');
    }
    await setViewport(580);
    await P(`dispatchEvent(new Event('resize'))`);
  });

  let snapshot;
  await step('Copy all copies every data type as one JSON document', async () => {
    await click('#copy-all');
    await sleep(200);
    snapshot = JSON.parse(await clipboard());
    assert.deepEqual(Object.keys(snapshot), ['meta', 'cookies', 'localStorage', 'sessionStorage', 'indexedDB', 'cacheStorage', 'serviceWorkers', 'storageEstimate']);
    assert.equal(snapshot.meta.generator, `Crumb ${manifest.version}`);
    assert.deepEqual(snapshot.meta.errors, {});
  });

  await step('cookies include HttpOnly and own-partition cookies, not other paths', async () => {
    const byName = Object.fromEntries(snapshot.cookies.map((c) => [c.name, c]));
    assert.deepEqual(Object.keys(byName).sort(), ['__Host-chips', 'js_cookie', 'prefs', 'sid']);
    assert.equal(byName.sid.httpOnly, true);
    assert.equal(byName.sid.value, 's3cr3t-session');
    assert.ok(byName['__Host-chips'].partitionKey);
  });

  await step('web storage is complete and unmodified', async () => {
    assert.equal(snapshot.localStorage.long.length, 150000);
    assert.equal(snapshot.localStorage.empty, '');
    assert.deepEqual(snapshot.sessionStorage, { csrf: 'abc123' });
  });

  await step('IndexedDB: limits, counts and non-JSON types are explicit', async () => {
    const [db] = snapshot.indexedDB;
    const stores = Object.fromEntries(db.stores.map((s) => [s.name, s]));
    assert.equal(db.version, 3);
    assert.deepEqual([stores.bulk.count, stores.bulk.records.length, stores.bulk.truncated], [600, 500, true]);
    const user = stores.users.records[0].value;
    assert.deepEqual(Object.keys(user), ['id', 'email', 'created', 'tags', 'map', 'buf', 'big', 'nan', 'blob', 're', 'undef', 'self']);
    assert.deepEqual(user.created, { $type: 'Date', value: '1970-01-01T00:00:00.000Z' });
    assert.deepEqual(user.buf, { $type: 'Uint8Array', byteLength: 3, base64: 'AQID' });
    assert.deepEqual(user.self, { $type: 'Circular' });
    assert.equal(user.blob.$type, 'Blob');
  });

  await step('service workers, Cache Storage and usage are captured', async () => {
    assert.equal(snapshot.serviceWorkers[0].active.state, 'activated');
    assert.equal(snapshot.cacheStorage[0].entries[0].url, `${siteUrl}asset.js`);
    assert.ok(snapshot.storageEstimate.quota > 0);
  });

  await step('filter searches every data type; Copy takes only the matches', async () => {
    await filter('s3cr3t');
    assert.equal(await P(`document.querySelector('#copy-view-label').textContent`), 'Copy 1');
    await filter('abc');
    const titles = await P(`[...document.querySelectorAll('.section-head, .row-title')].map(e => e.textContent)`);
    assert.deepEqual(titles, ['Local storage1', 'token', 'Session storage1', 'csrf']);
    const toolbar = await P(`(() => { const t = document.querySelector('.toolbar').getBoundingClientRect(); return [...document.querySelectorAll('.toolbar > *')].every(e => e.hidden || e.getBoundingClientRect().right <= t.right); })()`);
    assert.ok(toolbar, 'toolbar controls overflow the popup');
    await shot('3-filtered');
    await click('#copy-view');
    await sleep(150);
    const copied = JSON.parse(await clipboard());
    assert.deepEqual(copied, { filter: 'abc', cookies: [], localStorage: { token: 'eyJhbGciOi.abc.def' }, sessionStorage: { csrf: 'abc123' }, indexedDB: [], other: [] });
  });

  await step('Cookie header honours the filter', async () => {
    await filter('sid');
    await click('#copy-header');
    await sleep(150);
    assert.equal(await clipboard(), 'sid=s3cr3t-session');
    await filter('');
    await click('#copy-header');
    await sleep(150);
    const header = await clipboard();
    assert.equal(header.split('; ').length, 4);
  });

  await step('single-type tab copies that type', async () => {
    await click('[data-tab=sessionStorage]');
    await click('#copy-view');
    await sleep(150);
    assert.deepEqual(JSON.parse(await clipboard()), { csrf: 'abc123' });
  });

  await step('rows expand in place and long values do not nest scroll areas', async () => {
    await click('[data-tab=localStorage]');
    await P(`[...document.querySelectorAll('.row')].find(r => r.querySelector('.row-title').textContent === 'long').querySelector('.row-main').click()`);
    const m = await P(`(() => { const v = document.querySelector('.row.open .value'); return { scrolls: v.scrollHeight > v.clientHeight + 1, hint: !!document.querySelector('.row.open .hint') }; })()`);
    assert.equal(m.scrolls, false);
    assert.equal(m.hint, true);
    await P(`[...document.querySelectorAll('.row')].find(r => r.querySelector('.row-title').textContent === 'settings').querySelector('.row-main').click()`);
    await shot('4-expanded');
  });

  await step('Export JSON saves a complete snapshot file', async () => {
    await click('#export');
    let files = [];
    for (let i = 0; i < 30 && !(files = fs.readdirSync(downloads).filter((f) => f.endsWith('.json'))).length; i++) await sleep(100);
    assert.equal(files.length, 1);
    assert.match(files[0], /^crumb-localhost-\d{8}-\d{6}\.json$/);
    const saved = JSON.parse(fs.readFileSync(path.join(downloads, files[0]), 'utf8'));
    assert.equal(saved.cookies.length, 4);
    assert.equal(saved.indexedDB[0].stores.length, 3);
  });

  await step('reading never creates or changes databases', async () => {
    assert.deepEqual(await evaluate(site.sessionId, `indexedDB.databases().then(d => d.map(x => [x.name, x.version]))`), [['appdb', 3]]);
  });

  await step('dark theme renders', async () => {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, pop.sessionId);
    await click('[data-tab=all]');
    await sleep(300);
    assert.equal(await P(`getComputedStyle(document.body).backgroundColor`), 'rgb(23, 22, 21)');
    await shot('5-dark');
    await send('Emulation.setEmulatedMedia', { features: [] }, pop.sessionId);
  });

  // The steps above load popup.html in a tab; only the real action popup is sized by Chrome from its content.
  await step('the real popup settles at once and fills its window (no resize loop)', async () => {
    await send('Target.activateTarget', { targetId: site.targetId });
    assert.equal(await P(`chrome.action.openPopup().then(() => 'ok', (e) => e.message)`), 'ok');
    let target;
    for (let i = 0; i < 30 && !target; i++) {
      await sleep(100);
      target = (await send('Target.getTargets')).targetInfos.find((t) => t.url.endsWith('/popup.html') && t.targetId !== pop.targetId);
    }
    assert.ok(target, 'the action popup did not open');
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      await sleep(1000);
      const m = await evaluate(sessionId, `new Promise((done) => {
        let resizes = 0;
        addEventListener('resize', () => resizes++);
        setTimeout(() => done({ resizes, innerHeight, body: document.body.offsetHeight,
          footerBottom: document.querySelector('.actions').getBoundingClientRect().bottom }), 700);
      })`);
      assert.equal(m.resizes, 0, `popup still resizing ${m.resizes} times in 0.7s`);
      assert.ok(m.innerHeight >= 100, `popup collapsed to ${m.innerHeight}px`);
      assert.equal(m.body, m.innerHeight, 'body and popup window disagree on height');
      assert.ok(m.footerBottom <= m.innerHeight + 0.5, 'footer cut off in the real popup');
    } finally {
      await send('Target.closeTarget', { targetId: target.targetId });
    }
  });

  await step('browser pages get a clear message instead of an error', async () => {
    await send('Page.navigate', { url: 'about:blank' }, site.sessionId);
    await sleep(300);
    await reloadPopup();
    assert.equal(await P(`document.querySelector('.state strong').textContent`), 'Open a website to use Crumb');
    assert.equal(await P(`getComputedStyle(document.querySelector('.actions')).display`), 'none');
    await shot('6-unsupported');
  });
} catch (e) {
  failures++;
  console.log(`  ✗ setup: ${e.message}`);
} finally {
  chrome.kill();
  server.close();
  await sleep(300);
  fs.rmSync(work, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
