# Changes (v2.6.0)

## Bugs fixed
- Dropbox: sync never finished (`while (res.cursor)` – Dropbox always returns a cursor; now uses `has_more`)
- Dropbox: sign-in had no PKCE verifier (token exchange rejected); redirect is now handled automatically
- Dropbox: non-ASCII (CJK) titles broke the Dropbox-API-Arg header
- Dropbox: covers were requested from Google's thumbnail URL; now fetched as authenticated thumbnails (cached)
- Clicking a volume on a novel card opened the wrong volume (index into a different list)
- Titles with an apostrophe (Kino's Journey) broke inline onclick handlers -> event delegation
- Default-cover onerror was broken by quotes inside the data-URI
- Every sync was processed 2-3x (duplicate novels with provider "unknown", repeated toasts)
- CSV cover matching: CJK titles matched the first CSV row; short titles matched by substring
- Reading history used random novel IDs + volume index: orphaned after cache reset / wrong volume. Now stable IDs + fileId (old data migrated automatically)
- Reader: an error destroyed the progress bar markup; two quick opens could interleave pages
- Cache-version bump wiped sign-ins and library and reloaded the page
- Clear Cache asked for confirmation twice
- Drive queries broke on folder names containing '
- `.PDF` / `.TXT` (uppercase) files were ignored
- Volume parser read "Rev 2" as volume 2

## Smoother
- Library renders instantly from cache; providers load in the background
- Auto-sync on page load skipped if last sync < 10 min (config.syncIntervalMs)
- Drive/Dropbox library crawl: hundreds of sequential requests -> a handful
- Rate-limit backoff (429/5xx), shared token refresh
- PDF reader: lazy page rendering, first page shown immediately, remembers last page, pdf.js worker + CJK cMaps configured
- Downloaded volumes: max 25 kept (oldest evicted)
- Detail page waits for first sync instead of bouncing to index
- Disabled providers (OneDrive) no longer show a button

## Notes
- OneDrive adapter is unchanged (disabled in config).
- Dropbox: register your Redirect URI(s) in the Dropbox console, or set providers.dropbox.redirectUri in config.js.

## OneDrive (rewritten)
- PKCE sign-in, shared token refresh, auto-handled redirect
- Fixed folder paths (`root://Novels` -> `root:/Novels`, encoded per segment)
- Library listing via Graph JSON batching (20 folders per request)
- Authenticated covers, cover_mapping.csv support
- To enable: set `enabled: true` + `clientId` for onedrive in config.js (setup steps at top of storage/providers/onedrive.js)

## Offline reading
- Per-volume download button (kept until you remove it; never evicted) + "Download all" for the current section
- "Save a copy" exports the volume as a real PDF/TXT file into your Downloads folder
- Sidebar shows how many volumes / how much space is used offline
- sw.js (service worker) caches the app itself so pages open with no internet (needs https or localhost)
- Offline: providers aren't loaded, non-downloaded volumes are dimmed, clear message if you open one
- Clear Cache also removes downloads

## One "Connect to cloud" button
- The three provider buttons are replaced by one sidebar button that opens a popup listing every enabled provider (status + Connect / Disconnect / Retry)
- The popup is built from CONFIG.providers: enabling a provider in config.js adds it to the list (no HTML change)
- Sidebar button shows a summary: "Connect to cloud" / "Cloud · 1 connected" / "Syncing…"
