import { collectPageStorage } from './page-collector.js';

export const LIMITS = Object.freeze({
  idbRecordsPerStore: 500,
  cacheEntriesPerCache: 500,
  maxBinaryBytes: 64 * 1024,
  timeoutMs: 8000,
});

const PAGE_SECTIONS = ['localStorage', 'sessionStorage', 'indexedDB', 'cacheStorage', 'serviceWorkers', 'storageEstimate'];

export async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

export function isSupportedUrl(url) {
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

const errorText = (e) => (e && e.message) || String(e);

async function cookieStoreId(tabId) {
  const stores = await chrome.cookies.getAllCookieStores();
  return stores.find((s) => s.tabIds.includes(tabId))?.id;
}

function normalizeCookie(c) {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    hostOnly: c.hostOnly,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite,
    session: c.session,
    expirationDate: c.expirationDate ?? null,
    expires: c.session ? null : new Date(c.expirationDate * 1000).toISOString(),
    ...(c.partitionKey && { partitionKey: c.partitionKey }),
  };
}

/** Cookies this page's top-level document receives, including HttpOnly and its own partitioned (CHIPS) cookies. */
async function readCookies(tab) {
  const storeId = await cookieStoreId(tab.id);
  const query = { url: tab.url, ...(storeId && { storeId }) };

  let cookies;
  try {
    cookies = await chrome.cookies.getAll({ ...query, partitionKey: {} }); // all partitions
  } catch {
    cookies = await chrome.cookies.getAll(query); // unpartitioned only
  }

  const host = new URL(tab.url).hostname;
  const visibleToTopFrame = ({ partitionKey: pk }) => {
    if (!pk) return true;
    if (pk.hasCrossSiteAncestor) return false;
    try {
      const site = new URL(pk.topLevelSite).hostname;
      return host === site || host.endsWith(`.${site}`);
    } catch {
      return false;
    }
  };

  return {
    storeId,
    cookies: cookies
      .filter(visibleToTopFrame)
      .map(normalizeCookie)
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
  };
}

async function readPage(tab) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: collectPageStorage,
    args: [LIMITS],
  });
  if (typeof injection?.result !== 'string') throw new Error('The page returned no result');
  return JSON.parse(injection.result);
}

/** Collects everything for one tab. Failed sections are null and explained in meta.errors. */
export async function takeSnapshot(tab) {
  const [cookieRes, pageRes] = await Promise.allSettled([readCookies(tab), readPage(tab)]);
  const page = pageRes.status === 'fulfilled' ? pageRes.value : null;
  const errors = {};

  if (cookieRes.status === 'rejected') errors.cookies = errorText(cookieRes.reason);
  if (page) Object.assign(errors, page.errors);
  else {
    const reason = `Page access failed: ${errorText(pageRes.reason)}`;
    for (const key of PAGE_SECTIONS) errors[key] = reason;
  }

  return {
    meta: {
      generator: `Crumb ${chrome.runtime.getManifest().version}`,
      capturedAt: new Date().toISOString(),
      url: tab.url,
      origin: page?.origin ?? new URL(tab.url).origin,
      title: page?.title ?? tab.title ?? '',
      incognito: tab.incognito,
      cookieStoreId: cookieRes.value?.storeId ?? null,
      limits: LIMITS,
      errors,
    },
    cookies: cookieRes.value?.cookies ?? null,
    ...Object.fromEntries(PAGE_SECTIONS.map((key) => [key, page?.[key] ?? null])),
  };
}

export const toJSON = (value) => JSON.stringify(value, null, 2);

export const cookieHeader = (cookies) => cookies.map((c) => `${c.name}=${c.value}`).join('; ');

export function exportFilename(snapshot) {
  const host = new URL(snapshot.meta.url).hostname.replace(/[^\w.-]/g, '_');
  const d = new Date(snapshot.meta.capturedAt);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `crumb-${host}-${stamp}.json`;
}
