import { getActiveTab, isSupportedUrl, takeSnapshot, toJSON, cookieHeader, exportFilename } from './src/snapshot.js';

// All page-derived text is untrusted: it is only ever written with textContent.

const $ = (sel) => document.querySelector(sel);
const els = {
  favicon: $('#favicon'),
  host: $('#host'),
  url: $('#url'),
  refresh: $('#refresh'),
  tabs: $('#tabs'),
  search: $('#search'),
  copyHeader: $('#copy-header'),
  copyView: $('#copy-view'),
  copyViewLabel: $('#copy-view-label'),
  list: $('#list'),
  copyAll: $('#copy-all'),
  exportBtn: $('#export'),
  toast: $('#toast'),
};

const state = {
  tab: null,
  snapshot: null,
  active: 'all',
  query: '',
  expanded: new Set(),
  cache: new Map(), // view key -> { rows, error }, rebuilt per snapshot
  rendered: new Map(), // row id -> row, for the current list
};

/* ---------- formatting ---------- */

const encoder = new TextEncoder();
const MAX_PREVIEW = 160;
const MAX_BODY = 10_000;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const fmtDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const fmtBytes = (n) => {
  if (n == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
};
const SAME_SITE = { no_restriction: 'None', lax: 'Lax', strict: 'Strict', unspecified: 'Unspecified' };
const fmtKeyPath = (kp) => (kp == null ? 'Out-of-line keys' : Array.isArray(kp) ? `[${kp.join(', ')}]` : kp);
const prettyMaybe = (s) => {
  const t = s.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {}
  }
  return s;
};

/* ---------- row models ---------- */
// Item:    { id, title, preview, badges, copy, copyLabel, raw, hay(), detail() }
// Heading: { heading, aside, level }  (level 1 = data type in the All view, 2 = group inside a type)
// Note:    { note, error }

const heading = (text, aside = '', level = 2) => ({ heading: text, aside, level });
const note = (text, error = false) => ({ note: text, error });
const isItem = (row) => row.id !== undefined;

function cookieRows(cookies) {
  return cookies.map((c) => ({
    id: `c|${c.domain}|${c.path}|${c.name}|${c.partitionKey?.topLevelSite ?? ''}`,
    title: c.name,
    preview: c.value,
    badges: [c.httpOnly && 'HttpOnly', c.secure && 'Secure', c.partitionKey && 'Partitioned'].filter(Boolean),
    copy: c.value,
    copyLabel: 'value',
    raw: c,
    hay: () => `${c.name}\n${c.value}\n${c.domain}`,
    detail: () => ({
      fields: [
        ['Domain', c.hostOnly ? `${c.domain} (host-only)` : c.domain],
        ['Path', c.path],
        ['Expires', c.expires ? fmtDate(c.expires) : 'Session'],
        ['SameSite', SAME_SITE[c.sameSite] ?? c.sameSite],
        ['Size', fmtBytes(encoder.encode(c.name + c.value).length)],
        c.partitionKey && ['Partition', c.partitionKey.topLevelSite],
      ].filter(Boolean),
      body: c.value,
    }),
  }));
}

function webStorageRows(kind, data) {
  return Object.entries(data)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({
      id: `${kind}|${key}`,
      title: key,
      preview: value,
      badges: [],
      copy: value,
      copyLabel: 'value',
      raw: [key, value],
      hay: () => `${key}\n${value}`,
      detail: () => ({ fields: [['Size', fmtBytes(encoder.encode(key + value).length)]], body: prettyMaybe(value) }),
    }));
}

function indexedDBRows(dbs) {
  return dbs.flatMap((db) => {
    const rows = [heading(db.name, `v${db.version}`)];
    if (db.error) return [...rows, note(db.error, true)];
    if (!db.stores.length) return [...rows, note('No object stores')];
    for (const st of db.stores) {
      const raw = { database: db.name, version: db.version, ...st };
      rows.push({
        id: `idb|${db.name}|${st.name}`,
        title: st.name,
        preview: `${plural(st.count, 'record')}${st.truncated ? ` · first ${st.records.length} exported` : ''}`,
        badges: [],
        copy: toJSON(raw),
        copyLabel: 'store',
        raw,
        hay: () => `${db.name}\n${st.name}\n${JSON.stringify(st.records)}`,
        detail: () => ({
          fields: [
            ['Key path', `${fmtKeyPath(st.keyPath)}${st.autoIncrement ? ' · auto-increment' : ''}`],
            ['Indexes', st.indexes.map((i) => i.name).join(', ') || 'None'],
            ['Exported', `${st.records.length} of ${st.count}`],
          ],
          body: toJSON(st.records),
        }),
      });
    }
    return rows;
  });
}

function otherRows(s) {
  const errors = s.meta.errors;
  const rows = [heading('Service workers')];
  if (!s.serviceWorkers) rows.push(note(errors.serviceWorkers ?? 'Unavailable', true));
  else if (!s.serviceWorkers.length) rows.push(note('None registered'));
  else
    for (const r of s.serviceWorkers) {
      const w = r.active ?? r.waiting ?? r.installing;
      rows.push({
        id: `sw|${r.scope}`,
        title: new URL(r.scope).pathname,
        preview: w?.scriptURL ?? '',
        badges: w ? [w.state] : [],
        copy: w?.scriptURL ?? r.scope,
        copyLabel: 'script URL',
        raw: { type: 'serviceWorker', ...r },
        hay: () => `${r.scope}\n${w?.scriptURL ?? ''}`,
        detail: () => ({
          fields: [
            ['Scope', r.scope],
            ['Script', w?.scriptURL ?? '—'],
            ['State', w?.state ?? '—'],
            ['Update via cache', r.updateViaCache],
          ],
        }),
      });
    }

  rows.push(heading('Cache Storage'));
  if (!s.cacheStorage) rows.push(note(errors.cacheStorage ?? 'Unavailable', true));
  else if (!s.cacheStorage.length) rows.push(note('No caches'));
  else
    for (const c of s.cacheStorage) {
      rows.push({
        id: `cache|${c.name}`,
        title: c.name,
        preview: plural(c.count, 'entry', 'entries'),
        badges: [],
        copy: toJSON(c),
        copyLabel: 'cache',
        raw: { type: 'cache', ...c },
        hay: () => `${c.name}\n${c.entries.map((e) => e.url).join('\n')}`,
        detail: () => ({
          fields: [['Exported', `${c.entries.length} of ${c.count}`]],
          body: c.entries.map((e) => `${e.method} ${e.url}`).join('\n'),
        }),
      });
    }

  rows.push(heading('Storage usage'));
  if (!s.storageEstimate) rows.push(note(errors.storageEstimate ?? 'Unavailable', true));
  else {
    const { usage, quota } = s.storageEstimate;
    rows.push({
      id: 'estimate',
      title: 'This origin',
      preview: `${fmtBytes(usage)} used of ${fmtBytes(quota)}`,
      badges: [],
      copy: toJSON(s.storageEstimate),
      copyLabel: 'usage',
      raw: { type: 'storageEstimate', ...s.storageEstimate },
      uncounted: true,
      hay: () => 'storage usage quota',
      detail: () => ({
        fields: [
          ['Used', `${fmtBytes(usage)} (${usage.toLocaleString()} bytes)`],
          ['Quota', `${fmtBytes(quota)} (${quota.toLocaleString()} bytes)`],
          ['Share', quota ? `${((usage / quota) * 100).toFixed(3)}%` : '—'],
        ],
      }),
    });
  }
  return rows;
}

/* ---------- views ---------- */

const SECTIONS = {
  cookies: {
    label: 'Cookies',
    title: 'Cookies',
    noun: 'cookie',
    empty: 'No cookies are sent to this page.',
    data: (s) => s.cookies,
    rows: (s) => cookieRows(s.cookies),
    pack: (raws) => raws,
  },
  localStorage: {
    label: 'Local',
    title: 'Local storage',
    noun: 'key',
    empty: 'Local storage is empty.',
    data: (s) => s.localStorage,
    rows: (s) => webStorageRows('local', s.localStorage),
    pack: (raws) => Object.fromEntries(raws),
  },
  sessionStorage: {
    label: 'Session',
    title: 'Session storage',
    noun: 'key',
    empty: 'Session storage is empty.',
    data: (s) => s.sessionStorage,
    rows: (s) => webStorageRows('session', s.sessionStorage),
    pack: (raws) => Object.fromEntries(raws),
  },
  indexedDB: {
    label: 'IndexedDB',
    title: 'IndexedDB',
    noun: 'store',
    empty: 'No IndexedDB databases.',
    data: (s) => s.indexedDB,
    rows: (s) => indexedDBRows(s.indexedDB),
    pack: (raws) => raws,
  },
  other: {
    label: 'Other',
    title: 'Other',
    noun: 'item',
    alwaysReadable: true,
    data: (s) => ({ serviceWorkers: s.serviceWorkers, cacheStorage: s.cacheStorage, storageEstimate: s.storageEstimate }),
    rows: (s) => otherRows(s),
    pack: (raws) => raws,
  },
};

const VIEWS = ['all', ...Object.keys(SECTIONS)];
const viewLabel = (key) => (key === 'all' ? 'All' : SECTIONS[key].label);

/** Rows of one data type, built once per snapshot. */
function sectionView(key) {
  if (!state.cache.has(key)) {
    const s = state.snapshot;
    const section = SECTIONS[key];
    const unreadable = !section.alwaysReadable && section.data(s) == null;
    state.cache.set(key, unreadable ? { rows: [], error: s.meta.errors[key] ?? 'Unavailable' } : { rows: section.rows(s) });
  }
  return state.cache.get(key);
}

/** Every data type in one list, each under its own sticky heading. */
function allView() {
  if (!state.cache.has('all')) {
    const rows = [];
    for (const [key, section] of Object.entries(SECTIONS)) {
      const { rows: items, error } = sectionView(key);
      rows.push(heading(section.title, error ? 'error' : String(countItems(items)), 1));
      if (error) rows.push(note(error, true));
      else if (!items.length) rows.push(note(section.empty));
      else rows.push(...items);
    }
    state.cache.set('all', { rows });
  }
  return state.cache.get('all');
}

const view = (key) => (key === 'all' ? allView() : sectionView(key));
const countItems = (rows) => rows.filter((r) => isItem(r) && !r.uncounted).length;

function matches(row, q) {
  if (!q) return true;
  row._hay ??= row.hay().toLowerCase();
  return row._hay.includes(q);
}

/**
 * While filtering, show matching items under their headings; hide notes and empty groups.
 * Data-type headings then count matches instead of totals.
 */
function visibleRows(rows) {
  const q = state.query;
  if (!q) return rows;
  const out = [];
  const pending = [];
  let typeHeading = null;
  for (const row of rows) {
    if (row.heading) {
      while (pending.length && pending.at(-1).level >= row.level) pending.pop();
      pending.push(row.level === 1 ? { ...row, aside: '0' } : row);
    } else if (isItem(row) && matches(row, q)) {
      for (const h of pending.splice(0)) {
        if (h.level === 1) typeHeading = h;
        out.push(h);
      }
      if (!row.uncounted) typeHeading && (typeHeading.aside = String(Number(typeHeading.aside) + 1));
      out.push(row);
    }
  }
  return out;
}

const filteredItems = (key) => view(key).rows.filter((r) => isItem(r) && matches(r, state.query));

/* ---------- rendering ---------- */

const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};

function renderTabs() {
  const frag = document.createDocumentFragment();
  for (const key of VIEWS) {
    const btn = el('button', 'tab');
    btn.type = 'button';
    btn.role = 'tab';
    btn.dataset.tab = key;
    btn.setAttribute('aria-selected', String(key === state.active));
    btn.tabIndex = key === state.active ? 0 : -1;
    btn.append(el('span', null, viewLabel(key)));
    if (state.snapshot) {
      const { rows, error } = view(key);
      btn.append(el('span', `count${error ? ' warn' : ''}`, error ? '!' : String(countItems(rows))));
    }
    frag.append(btn);
  }
  els.tabs.replaceChildren(frag);
}

function renderDetail(row) {
  const { fields = [], body } = row.detail?.() ?? {};
  const box = el('div', 'detail');
  if (fields.length) {
    const dl = el('dl', 'fields');
    for (const [k, v] of fields) dl.append(el('dt', null, k), el('dd', null, v));
    box.append(dl);
  }
  if (body != null) {
    box.append(el('pre', 'value', body === '' ? '(empty)' : clip(body, MAX_BODY)));
    if (body.length > MAX_BODY) box.append(el('p', 'hint', 'Preview shortened. Copy or export for the full value.'));
  }
  return box;
}

function renderRow(row) {
  if (row.heading) {
    const h = el('div', row.level === 1 ? 'section-head' : 'group');
    h.append(el('span', null, row.heading));
    if (row.aside) h.append(el('span', 'aside', row.aside));
    return h;
  }
  if (!isItem(row)) return el('div', `note${row.error ? ' error' : ''}`, row.note);

  const expanded = state.expanded.has(row.id);
  const wrap = el('div', `row${expanded ? ' open' : ''}`);
  wrap.dataset.id = row.id;

  const main = el('button', 'row-main');
  main.type = 'button';
  main.setAttribute('aria-expanded', String(expanded));
  const head = el('span', 'row-head');
  const chev = icon('chevron');
  chev.classList.add('chev');
  head.append(chev, el('span', 'row-title', row.title || '(unnamed)'));
  for (const b of row.badges) head.append(el('span', 'badge', b));
  main.append(head, el('span', 'row-preview', row.preview === '' ? '(empty)' : clip(row.preview, MAX_PREVIEW)));

  const copy = el('button', 'icon-btn row-copy');
  copy.type = 'button';
  copy.title = `Copy ${row.copyLabel}`;
  copy.setAttribute('aria-label', copy.title);
  copy.append(icon('copy'));

  wrap.append(main, copy);
  if (expanded) wrap.append(renderDetail(row));
  return wrap;
}

function stateBox(title, detail, error = false) {
  const box = el('div', `state${error ? ' error' : ''}`);
  box.append(el('strong', null, title));
  if (detail) box.append(el('span', null, detail));
  return box;
}

function renderList() {
  state.rendered.clear();
  if (!state.snapshot) return;

  const key = state.active;
  const { rows, error } = view(key);
  if (error) return els.list.replaceChildren(stateBox(`Couldn't read ${SECTIONS[key].title.toLowerCase()}`, error, true));
  if (!rows.length) return els.list.replaceChildren(stateBox(SECTIONS[key].empty));

  const visible = visibleRows(rows);
  if (!visible.length) return els.list.replaceChildren(stateBox('No matches', `Nothing contains “${clip(state.query, 40)}”.`));

  const frag = document.createDocumentFragment();
  for (const row of visible) {
    if (isItem(row)) state.rendered.set(row.id, row);
    frag.append(renderRow(row));
  }
  els.list.replaceChildren(frag);
}

function renderToolbar() {
  const ready = Boolean(state.snapshot);
  const key = state.active;
  const showHeader = key === 'all' || key === 'cookies';
  els.copyHeader.hidden = !showHeader;
  els.copyHeader.disabled = !ready || !(state.snapshot.cookies?.length && (!state.query || filteredItems('cookies').length));

  els.copyView.disabled = !ready;
  if (!ready) return;
  if (state.query) {
    const n = filteredItems(key).length;
    els.copyViewLabel.textContent = `Copy ${n}`;
    els.copyView.title = `Copy the ${plural(n, 'match', 'matches')} as JSON`;
    els.copyView.disabled = n === 0;
  } else {
    els.copyViewLabel.textContent = 'Copy';
    els.copyView.title = key === 'all' ? 'Copy everything as JSON' : `Copy ${SECTIONS[key].title} as JSON`;
  }
}

function render() {
  renderTabs();
  renderList();
  renderToolbar();
  const ready = Boolean(state.snapshot);
  els.copyAll.disabled = !ready;
  els.exportBtn.disabled = !ready;
}

/* ---------- actions ---------- */

let toastTimer;
function toast(message, isError = false) {
  els.toast.textContent = message;
  els.toast.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.className = 'toast'), 1800);
}

async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch (e) {
    toast(`Copy failed: ${e.message}`, true);
  }
}

const copyAll = () => copy(toJSON(state.snapshot), 'Copied everything as JSON');

/** Copies what the current view shows: a whole data type, everything, or only the filter matches. */
function copyView() {
  const key = state.active;

  if (!state.query) {
    if (key === 'all') return copyAll();
    const data = SECTIONS[key].data(state.snapshot);
    if (data == null) return toast("Nothing to copy: this data couldn't be read", true);
    return copy(toJSON(data), `Copied ${SECTIONS[key].title} as JSON`);
  }

  const keys = key === 'all' ? Object.keys(SECTIONS) : [key];
  const out = { filter: state.query };
  let total = 0;
  for (const k of keys) {
    if (view(k).error) {
      out[k] = null;
      continue;
    }
    const raws = filteredItems(k).map((r) => r.raw);
    total += raws.length;
    out[k] = SECTIONS[k].pack(raws);
  }
  copy(toJSON(key === 'all' ? out : out[key]), `Copied ${plural(total, 'match', 'matches')} as JSON`);
}

function copyCookieHeader() {
  const cookies = state.query ? filteredItems('cookies').map((r) => r.raw) : state.snapshot.cookies;
  copy(cookieHeader(cookies), `Copied Cookie header (${plural(cookies.length, 'cookie')})`);
}

async function exportJSON() {
  const blob = new Blob([toJSON(state.snapshot)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({ url, filename: exportFilename(state.snapshot), saveAs: false, conflictAction: 'uniquify' });
    toast('Saved to Downloads');
  } catch (e) {
    toast(`Export failed: ${e.message}`, true);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

async function refresh() {
  if (!state.tab) return;
  els.refresh.classList.add('spinning');
  try {
    state.snapshot = await takeSnapshot(state.tab);
    state.cache.clear();
    render();
  } catch (e) {
    state.snapshot = null;
    state.cache.clear();
    render();
    els.list.replaceChildren(stateBox('Capture failed', e.message, true));
  } finally {
    els.refresh.classList.remove('spinning');
  }
}

function selectView(key) {
  if (key === state.active) return;
  state.active = key;
  els.list.scrollTop = 0;
  render();
}

/* ---------- layout ---------- */

// The popup frame itself never scrolls: if Chrome gives the popup less height than the
// layout wants (it caps popups at 600 screen px, so at 125% zoom 580 CSS px won't fit),
// cap the body at the window height so only the list scrolls.
//
// Chrome sizes the popup window from the body, so this must never make the body taller
// than the window it was given: removing the cap to re-measure made Chrome grow the
// window, then shrink it again, so the popup shook on every open. With max-height the
// window and body agree after one adjustment. Heights below MIN_FIT_HEIGHT are
// Chrome's tiny starting size while it auto-sizes the popup, not a real limit (even
// 500% zoom leaves 120 CSS px), so they're ignored instead of becoming the cap.
const MIN_FIT_HEIGHT = 100;
function fitToPopup() {
  const available = window.innerHeight;
  if (available >= MIN_FIT_HEIGHT) document.body.style.maxHeight = `${available}px`;
}

/* ---------- wiring ---------- */

els.tabs.addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (btn) selectView(btn.dataset.tab);
});

els.tabs.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const step = e.key === 'ArrowRight' ? 1 : VIEWS.length - 1;
  selectView(VIEWS[(VIEWS.indexOf(state.active) + step) % VIEWS.length]);
  els.tabs.querySelector(`[data-tab="${state.active}"]`).focus();
});

els.list.addEventListener('click', (e) => {
  const rowEl = e.target.closest('.row');
  const row = rowEl && state.rendered.get(rowEl.dataset.id);
  if (!row) return;
  if (e.target.closest('.row-copy')) return copy(row.copy, `Copied ${row.copyLabel} of “${clip(row.title, 40)}”`);
  if (e.target.closest('.row-main')) {
    if (state.expanded.has(row.id)) state.expanded.delete(row.id);
    else state.expanded.add(row.id);
    rowEl.replaceWith(renderRow(row));
  }
});

function setQuery(value) {
  state.query = value.trim().toLowerCase();
  els.list.scrollTop = 0;
  renderList();
  renderToolbar();
}

els.search.addEventListener('input', () => setQuery(els.search.value));

document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== els.search) {
    e.preventDefault();
    els.search.focus();
  } else if (e.key === 'Escape' && els.search.value) {
    e.preventDefault(); // clear the filter instead of closing the popup
    els.search.value = '';
    setQuery('');
  }
});

els.refresh.addEventListener('click', refresh);
els.copyView.addEventListener('click', copyView);
els.copyHeader.addEventListener('click', copyCookieHeader);
els.copyAll.addEventListener('click', copyAll);
els.exportBtn.addEventListener('click', exportJSON);
window.addEventListener('resize', fitToPopup);

async function init() {
  render();
  els.list.replaceChildren(stateBox('Reading storage…'));
  fitToPopup();
  state.tab = await getActiveTab();
  const url = state.tab?.url ?? '';

  if (!isSupportedUrl(url)) {
    document.body.classList.add('unsupported');
    els.host.textContent = 'Nothing to read here';
    els.url.textContent = url ? clip(url, 60) : '';
    els.list.replaceChildren(stateBox('Open a website to use Crumb', 'Browser pages, the Web Store and local files have no site storage to read.'));
    return;
  }

  els.host.textContent = new URL(url).hostname;
  els.url.textContent = url;
  els.url.title = url;
  els.favicon.src = `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(url)}&size=32`;
  await refresh();
}

init();
