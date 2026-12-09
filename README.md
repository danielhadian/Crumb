# Crumb

A small Manifest V3 Chrome extension that reads the current site's cookies and
browser storage and lets you inspect, filter, copy or export all of it as JSON.

## Install

1. Download `crumb-v1.0.0.zip` from the release and unzip it, or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode** and click **Load unpacked**.
3. Select the unzipped folder (or the repository root).

Open Crumb from the toolbar icon or with **Alt+Shift+K** on any http(s) page.

## Use

Crumb opens on **All**, one list with every data type under its own heading.
The other tabs show one type at a time.

| Control | What it does |
| --- | --- |
| **Copy all** | Copies the complete snapshot (every data type plus metadata) as one JSON document. |
| **Export JSON** | Saves the same snapshot to Downloads as `crumb-<host>-<timestamp>.json`. |
| **Filter** | Searches names and values across all types (including IndexedDB record contents). |
| **Copy** (toolbar) | Copies what the current view shows: the whole tab, or with a filter only the matches (**Copy N**). |
| **Cookie header** | Copies the cookies (or the matching ones) as a ready-to-paste `Cookie:` header value. |
| Row | Click to expand details and the full value. The copy icon copies just that value. |

Only the data list scrolls. The header, tabs, toolbar and actions stay in place, including
when the browser is zoomed. Keyboard: `/` focuses the filter, `Esc` clears it, and `←`/`→`
switch tabs when the tab bar has focus.

## What it reads

| Type | Source | Notes |
| --- | --- | --- |
| Cookies | `chrome.cookies` | Every cookie the page's URL receives, **including HttpOnly** and the site's own partitioned (CHIPS) cookies. Cookies scoped to other paths are not included. |
| Local / Session storage | `localStorage`, `sessionStorage` | Raw string values. JSON is pretty-printed in the preview only. |
| IndexedDB | `indexedDB` | Every database and object store: key path, indexes, record count and the first 500 records per store. |
| Other | Service workers, Cache Storage, `navigator.storage.estimate()` | Registrations and states, cached request URLs (first 500 per cache), usage and quota. |

Page storage is read from the top-level frame only. Cross-origin iframes have their own storage.

## JSON format

```jsonc
{
  "meta": {
    "generator": "Crumb 1.0.0",
    "capturedAt": "2026-12-09T15:47:23.831Z",
    "url": "...", "origin": "...", "title": "...",
    "incognito": false, "cookieStoreId": "0",
    "limits": { "idbRecordsPerStore": 500, "cacheEntriesPerCache": 500, "maxBinaryBytes": 65536, "timeoutMs": 8000 },
    "errors": { "cacheStorage": "Cache Storage is unavailable (requires a secure context)" }
  },
  "cookies": [{ "name", "value", "domain", "path", "hostOnly", "secure", "httpOnly",
                "sameSite", "session", "expirationDate", "expires", "partitionKey?" }],
  "localStorage":   { "key": "value" },
  "sessionStorage": { "key": "value" },
  "indexedDB": [{ "name", "version", "stores": [{ "name", "keyPath", "autoIncrement",
                  "indexes", "count", "truncated", "records": [{ "key", "value" }] }] }],
  "cacheStorage":   [{ "name", "count", "truncated", "entries": [{ "method", "url" }] }],
  "serviceWorkers": [{ "scope", "updateViaCache", "active", "waiting", "installing" }],
  "storageEstimate": { "usage", "quota" }
}
```

- A type that could not be read is `null`, and `meta.errors` gives the reason. An empty type really is empty.
- `truncated: true` marks a store or cache with more items than were exported. `count` is the real total.
- Cookie fields use `chrome.cookies` naming (`sameSite: "no_restriction"` means `None`), so entries can be
  passed straight back to `chrome.cookies.set`.
- IndexedDB values that JSON can't represent carry a `$type` field: `Date`, `Map`, `Set`, `BigInt`, `RegExp`,
  `Number` (NaN/Infinity), `undefined`, typed arrays/`ArrayBuffer` (base64, capped at 64 KB, `truncated` when
  capped), `Blob`/`File` (metadata only), `Circular`. Object keys keep their original order.
- A filtered **Copy** on the All tab produces
  `{ "filter", "cookies": [], "localStorage": {}, "sessionStorage": {}, "indexedDB": [], "other": [] }`
  containing only the matches.

## Permissions

| Permission | Why |
| --- | --- |
| `cookies` + host access `<all_urls>` | Read cookies, including HttpOnly and parent-domain cookies, for whichever site you open Crumb on. |
| `scripting` | Run the read-only collector in the active tab when you open the popup. |
| `downloads` | Save the export directly, so a Save As dialog can't close the popup mid-export. |
| `favicon` | Show the site's icon from Chrome's local favicon cache (no network request). |

There is no background worker, network access, persistence or telemetry. Nothing runs until you open the popup.

## Behavior and safety

- Read-only. IndexedDB databases are opened at their current version. If a database disappears between
  listing and opening, the open is aborted rather than creating an empty one.
- Page values are untrusted. The popup writes them as text only, never as HTML.
- **Exports contain live session material** (session cookies, tokens). Treat them as secrets and keep
  them out of repositories, shared notes and reports.

## Development

No build step and no dependencies. The source folder is the extension.

```
manifest.json          MV3 manifest
popup.html/.css/.js    UI
src/snapshot.js        orchestration: cookies, page injection, JSON helpers
src/page-collector.js  self-contained function injected into the page
icons/                 16/32/48/128 px PNGs (scripts/make-icons.py regenerates them)
test/e2e.mjs           end-to-end test in headless Chrome against test/fixture/
scripts/package.sh     builds dist/crumb-v<version>.zip with the runtime files only
```

```sh
npm test               # end-to-end test (Node 20+, Chrome 126+; CHROME_PATH to override)
CRUMB_SHOTS=out npm test   # also save popup screenshots
npm run package        # dist/crumb-v1.0.0.zip
```

The test loads the extension into a disposable headless Chrome profile and serves a local fixture.
It checks cookies (HttpOnly, partitioned, path scoping), Web Storage, IndexedDB encoding and limits,
the other storage types, the All view, filtering and copying, the Cookie header, export, layout at
a reduced popup height, that the real action popup settles at a stable size without resizing
itself, the dark theme, unsupported pages, and that page markup is never executed.
