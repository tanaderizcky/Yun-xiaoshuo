// ================================================================
// DROPBOX STORAGE – Dropbox adapter
//
// Changes vs. the previous version
//  - OAuth code flow now uses PKCE (a public browser app has no client
//    secret, so the token exchange needs a code_verifier) and a `state`
//    check. The redirect back is handled automatically on page load - no
//    second click on "Connect".
//  - One shared, de-duplicated token refresh
//  - The whole library is listed with ONE recursive list_folder call
//    instead of two requests per folder
//  - Covers are fetched as authenticated thumbnails (they used to be
//    requested from Google Drive's thumbnail URL, which cannot work)
//  - Sync is driven by storage-manager (no duplicate sync / callbacks)
// ================================================================

import { CONFIG } from '../../config.js';
import { parseCSVToMapping, detectDelimiter } from '../../utils/csv-reader.js';
import { flattenSections } from '../../utils/volume-parser.js';
import { showToast } from '../../utils/dom.js';
import { sleep } from '../../utils/async.js';
import { eventBus } from '../storage-manager.js';

// ─── Config ────────────────────────────────────────────────────────

const {
    appKey = '',
    rootPath = '/File/PDF/Novel',
    coverPath = '/File/PDF/Novel_Cover',
    redirectUri: configuredRedirectUri = ''
} = CONFIG?.providers?.dropbox ?? {};
const { csvCacheTtl, loadCsv, csvFileName } = CONFIG;

let dropboxToken = null;
let refreshPromise = null;

const CACHE_KEYS = {
    CSV_TEXT: 'dropbox_csv_cache_text',
    CSV_MAPPING: 'dropbox_csv_cache_mapping',
    CSV_TIME: 'dropbox_csv_cache_time',
    COVER_MAP: 'dropbox_cover_file_map_cache',
    COVER_MAP_TIME: 'dropbox_cover_file_map_time',
    TOKEN: 'dropbox_token',
};
const PKCE_KEY = 'dropbox_pkce';

const isReadable = (f) => /\.(pdf|txt)$/i.test(f.name);
const mimeFor = (name) => /\.pdf$/i.test(name) ? 'application/pdf'
    : /\.txt$/i.test(name) ? 'text/plain' : 'application/octet-stream';

function getRedirectUri() {
    return configuredRedirectUri || (window.location.origin + window.location.pathname);
}

// ─── Token management ──────────────────────────────────────────────

export function saveToken(token) {
    if (token) {
        localStorage.setItem(CACHE_KEYS.TOKEN, JSON.stringify(token));
    } else {
        localStorage.removeItem(CACHE_KEYS.TOKEN);
        dropboxToken = null;
    }
}

/**
 * Synchronously restore a still-valid token.
 * If it expired but a refresh token exists, a refresh is started in the
 * background and 'provider:token:received' is emitted when it succeeds.
 * @returns {boolean} true if a valid token is available right now
 */
export function restoreToken() {
    const raw = localStorage.getItem(CACHE_KEYS.TOKEN);
    if (!raw) return false;

    try {
        const token = JSON.parse(raw);
        const expired = token.expires_at && Date.now() > token.expires_at - 60000;

        if (!expired) {
            dropboxToken = token;
            return true;
        }
        if (token.refresh_token) {
            dropboxToken = token;                         // keep refresh_token available
            refreshAccessToken().then(ok => {
                if (ok) eventBus.emit('provider:token:received', { provider: 'dropbox', token: dropboxToken, auto: true });
            });
            return false;
        }
        localStorage.removeItem(CACHE_KEYS.TOKEN);
        return false;
    } catch (e) {
        console.error('❌ Failed to restore Dropbox token:', e);
        localStorage.removeItem(CACHE_KEYS.TOKEN);
        return false;
    }
}

/** Refresh the access token. Concurrent callers share one request. @returns {Promise<boolean>} */
function refreshAccessToken() {
    if (refreshPromise) return refreshPromise;
    const refreshToken = dropboxToken?.refresh_token;
    if (!refreshToken) return Promise.resolve(false);

    refreshPromise = (async () => {
        try {
            const response = await fetch('https://api.dropboxapi.com/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    refresh_token: refreshToken,
                    grant_type: 'refresh_token',
                    client_id: appKey
                })
            });
            if (!response.ok) throw new Error(`Token refresh failed: ${await response.text()}`);

            const data = await response.json();
            const token = {
                access_token: data.access_token,
                token_type: data.token_type || 'bearer',
                expires_in: data.expires_in || 14400,
                expires_at: Date.now() + (data.expires_in || 14400) * 1000,
                refresh_token: refreshToken
            };
            saveToken(token);
            dropboxToken = token;
            return true;
        } catch (err) {
            console.error('❌ Dropbox token refresh error:', err);
            saveToken(null);
            eventBus.emit('provider:token:expired', { provider: 'dropbox' });
            return false;
        } finally {
            refreshPromise = null;
        }
    })();
    return refreshPromise;
}

// ─── CSV Caching ──────────────────────────────────────────────────

function getCachedCsv() {
    if (!loadCsv) return null;
    const time = localStorage.getItem(CACHE_KEYS.CSV_TIME);
    if (!time) return null;
    if (Date.now() - parseInt(time) > csvCacheTtl) {
        localStorage.removeItem(CACHE_KEYS.CSV_TEXT);
        localStorage.removeItem(CACHE_KEYS.CSV_MAPPING);
        localStorage.removeItem(CACHE_KEYS.CSV_TIME);
        return null;
    }
    const text = localStorage.getItem(CACHE_KEYS.CSV_TEXT);
    const mapping = localStorage.getItem(CACHE_KEYS.CSV_MAPPING);
    if (!text || !mapping) return null;
    try {
        return { text, mapping: JSON.parse(mapping) };
    } catch {
        return null;
    }
}

function setCachedCsv(text, mapping) {
    if (!loadCsv) return;
    try {
        localStorage.setItem(CACHE_KEYS.CSV_TEXT, text);
        localStorage.setItem(CACHE_KEYS.CSV_MAPPING, JSON.stringify(mapping));
        localStorage.setItem(CACHE_KEYS.CSV_TIME, Date.now().toString());
    } catch (e) {
        console.warn('Failed to cache CSV:', e);
    }
}

function getCachedCoverMap() {
    const time = localStorage.getItem(CACHE_KEYS.COVER_MAP_TIME);
    if (!time) return null;
    if (Date.now() - parseInt(time) > csvCacheTtl) {
        localStorage.removeItem(CACHE_KEYS.COVER_MAP);
        localStorage.removeItem(CACHE_KEYS.COVER_MAP_TIME);
        return null;
    }
    const data = localStorage.getItem(CACHE_KEYS.COVER_MAP);
    if (!data) return null;
    try {
        return JSON.parse(data);
    } catch {
        return null;
    }
}

function setCachedCoverMap(map) {
    try {
        localStorage.setItem(CACHE_KEYS.COVER_MAP, JSON.stringify(map));
        localStorage.setItem(CACHE_KEYS.COVER_MAP_TIME, Date.now().toString());
    } catch (e) {
        console.warn('Failed to cache cover map:', e);
    }
}

// ─── Auth (OAuth code flow + PKCE) ──────────────────────────────────

function base64Url(bytes) {
    let s = '';
    bytes.forEach(b => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkce() {
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)));
    if (crypto.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
        return { verifier, challenge: base64Url(new Uint8Array(digest)), method: 'S256' };
    }
    return { verifier, challenge: verifier, method: 'plain' };   // non-secure context fallback
}

/** Starts the sign-in: leaves the page and comes back with ?code=... (handled in loadGoogleApis). */
export async function handleAuthClick() {
    try {
        const { verifier, challenge, method } = await createPkce();
        const state = base64Url(crypto.getRandomValues(new Uint8Array(16)));
        const redirectUri = getRedirectUri();
        sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, redirectUri }));

        const params = new URLSearchParams({
            client_id: appKey,
            response_type: 'code',
            redirect_uri: redirectUri,
            token_access_type: 'offline',
            code_challenge: challenge,
            code_challenge_method: method,
            state
        });
        window.location.href = `https://www.dropbox.com/oauth2/authorize?${params}`;
    } catch (err) {
        console.error('❌ Dropbox auth start failed:', err);
        showToast('Could not start Dropbox sign-in: ' + err.message, 'error');
        eventBus.emit('provider:auth:failed', { provider: 'dropbox', message: err.message });
    }
}

/**
 * If the page was opened by Dropbox's redirect (?code=...&state=...),
 * finish the sign-in automatically. @returns {Promise<boolean>} true if handled
 */
async function handleRedirect() {
    // Only touch the URL if THIS adapter started the sign-in (OneDrive uses ?code= too)
    let stored = null;
    try { stored = JSON.parse(sessionStorage.getItem(PKCE_KEY) || 'null'); } catch {}
    if (!stored) return false;

    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const oauthError = params.get('error');
    if (!code && !oauthError) return false;

    const returnedState = params.get('state');
    // Remove only the OAuth parameters (detail.html needs its ?id=...)
    ['code', 'state', 'error', 'error_description'].forEach(k => params.delete(k));
    const qs = params.toString();
    window.history.replaceState({}, document.title, window.location.pathname + (qs ? '?' + qs : ''));
    sessionStorage.removeItem(PKCE_KEY);

    if (oauthError) {
        showToast('Dropbox sign-in was cancelled', 'error');
        eventBus.emit('provider:auth:failed', { provider: 'dropbox', message: oauthError });
        return true;
    }
    if (stored.state !== returnedState) {
        showToast('Dropbox sign-in failed (state mismatch). Please try again.', 'error');
        return true;
    }

    try {
        const response = await fetch('https://api.dropboxapi.com/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                grant_type: 'authorization_code',
                redirect_uri: stored.redirectUri,
                client_id: appKey,
                code_verifier: stored.verifier
            })
        });
        if (!response.ok) throw new Error(await response.text());

        const data = await response.json();
        const token = {
            access_token: data.access_token,
            token_type: data.token_type || 'bearer',
            expires_in: data.expires_in || 14400,
            expires_at: Date.now() + (data.expires_in || 14400) * 1000,
            refresh_token: data.refresh_token || null
        };
        saveToken(token);
        dropboxToken = token;
        showToast('Connected to Dropbox!', 'success');
        eventBus.emit('provider:token:received', { provider: 'dropbox', token });
    } catch (err) {
        console.error('❌ Dropbox token exchange error:', err);
        showToast('Failed to connect to Dropbox: ' + err.message, 'error');
        eventBus.emit('provider:auth:failed', { provider: 'dropbox', message: err.message });
    }
    return true;
}

/** Adapter entry point called by storage-manager (name kept for compatibility). */
export async function loadGoogleApis() {
    if (await handleRedirect()) return;
    if (restoreToken()) {
        eventBus.emit('provider:token:received', { provider: 'dropbox', token: dropboxToken, auto: true });
    }
}

export function handleSignoutClick() {
    if (dropboxToken) {
        const accessToken = dropboxToken.access_token;
        fetch('https://api.dropboxapi.com/2/auth/token/revoke', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + accessToken }
        }).catch(() => {});
    }
    saveToken(null);
}

// ─── API calls ──────────────────────────────────────────────────────

/** Dropbox requires non-ASCII characters in the API-Arg header to be \uXXXX-escaped. */
function headerArg(obj) {
    return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, c => '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4));
}

/**
 * fetch() with auth, one shared token refresh on 401, backoff on 429/5xx
 * and retry on network errors. `makeInit(accessToken)` builds the request.
 */
async function dropboxFetch(url, makeInit) {
    for (let attempt = 0; attempt < 4; attempt++) {
        if (!dropboxToken) throw new Error('Dropbox is not connected');

        let res;
        try {
            res = await fetch(url, makeInit(dropboxToken.access_token));
        } catch (err) {
            if (attempt === 3) throw err;
            await sleep(800 * (attempt + 1));
            continue;
        }

        if (res.status === 401) {
            if (await refreshAccessToken()) continue;
            if (dropboxToken) {                       // no refresh token available
                saveToken(null);
                eventBus.emit('provider:token:expired', { provider: 'dropbox' });
            }
            throw new Error('Dropbox session expired');
        }
        if (res.status === 429) {
            await sleep((Number(res.headers.get('Retry-After')) || 2) * 1000);
            continue;
        }
        if (res.status >= 500 && attempt < 3) {
            await sleep(800 * (attempt + 1));
            continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
        return res;
    }
    throw new Error('Dropbox request failed after retries');
}

async function rpc(endpoint, body) {
    const res = await dropboxFetch(`https://api.dropboxapi.com/2/${endpoint}`, (token) => ({
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    }));
    return res.json();
}

async function contentCall(endpoint, arg) {
    return dropboxFetch(`https://content.dropboxapi.com/2/${endpoint}`, (token) => ({
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Dropbox-API-Arg': headerArg(arg) }
    }));
}

// ─── Drive operations ───────────────────────────────────────────────

/**
 * List a folder completely.
 * NOTE: the old code looped `while (res.cursor)` - but Dropbox returns a
 * cursor on EVERY page, even the last one, so that loop never ended.
 * The correct end condition is `has_more`.
 */
async function listFolderAll(path, recursive) {
    let res = await rpc('files/list_folder', { path, recursive, include_deleted: false, limit: 2000 });
    let entries = res.entries || [];
    while (res.has_more) {
        res = await rpc('files/list_folder/continue', { cursor: res.cursor });
        entries = entries.concat(res.entries || []);
    }
    return entries;
}

/** @returns folder metadata (with path_lower) or null */
async function findFolder(path) {
    try {
        const meta = await rpc('files/get_metadata', { path });
        return meta['.tag'] === 'folder' ? meta : null;
    } catch {
        return null;
    }
}

async function findFirstFolder(paths) {
    const unique = [...new Set(paths.map(p => p.replace(/\/+$/, '')))];
    const metas = await Promise.all(unique.map(findFolder));
    return metas.find(Boolean) || null;
}

const parentOf = (pathLower) => pathLower.slice(0, pathLower.lastIndexOf('/'));

/**
 * Build the folder tree of every novel with ONE recursive listing
 * (was: two requests per folder, sequentially).
 */
async function buildLibraryTrees(rootMeta) {
    const entries = await listFolderAll(rootMeta.path_lower, true);
    const rootLower = rootMeta.path_lower;

    const nodes = new Map();
    for (const e of entries) {
        if (e['.tag'] === 'folder') {
            nodes.set(e.path_lower, { name: e.name, id: e.path_display, files: [], subfolders: [] });
        }
    }

    const roots = [];
    for (const e of entries) {
        if (e['.tag'] !== 'folder') continue;
        const node = nodes.get(e.path_lower);
        const parentLower = parentOf(e.path_lower);
        if (parentLower === rootLower) roots.push(node);
        else nodes.get(parentLower)?.subfolders.push(node);
    }

    for (const e of entries) {
        if (e['.tag'] !== 'file') continue;
        nodes.get(parentOf(e.path_lower))?.files.push({
            id: e.id,
            name: e.name,
            path_display: e.path_display,
            mimeType: mimeFor(e.name),
            modifiedTime: e.client_modified || e.server_modified || null
        });
    }
    return roots;
}

export async function loadCsvFromDrive(folderPath) {
    if (!folderPath) return { success: false, error: 'Invalid folder path' };

    try {
        const entries = await listFolderAll(folderPath, false);
        const csvFiles = entries.filter(e => e['.tag'] === 'file' && /\.csv$/i.test(e.name));
        if (csvFiles.length === 0) return { success: false };

        const csvFile = (csvFileName && csvFiles.find(f => f.name.toLowerCase() === csvFileName.toLowerCase())) || csvFiles[0];
        const res = await contentCall('files/download', { path: csvFile.path_display });
        let csvText = new TextDecoder('utf-8').decode(await res.arrayBuffer());
        if (csvText.charCodeAt(0) === 0xFEFF) csvText = csvText.substring(1);
        return { success: true, text: csvText };
    } catch (err) {
        console.warn('❌ Failed to load CSV from Dropbox:', err);
        return { success: false, error: err };
    }
}

export async function listDriveFiles() {
    const pathDisplay = document.getElementById('drivePathDisplay');
    if (pathDisplay) pathDisplay.textContent = '📁 Searching Dropbox...';

    try {
        if (!dropboxToken && !restoreToken()) throw new Error('Dropbox is not connected');

        const [rootMeta, coverMeta] = await Promise.all([
            findFirstFolder([rootPath]),
            findFirstFolder([coverPath, coverPath.replace(/ /g, '_'), coverPath.replace(/ /g, '')])
        ]);

        if (!rootMeta) {
            if (pathDisplay) pathDisplay.textContent = '📁 ' + rootPath + ' (not found)';
            showToast('Folder "' + rootPath + '" not found in Dropbox.', 'error');
            return { novelData: [], csvData: null, csvMapping: {}, coverFileMap: {}, rootId: null, coverFolderId: null };
        }
        if (pathDisplay) pathDisplay.textContent = `📁 ${rootMeta.path_display}`;

        // Start the library crawl now; covers + CSV load while it runs
        const treesPromise = buildLibraryTrees(rootMeta);
        treesPromise.catch(() => {});

        let coverFileMap = getCachedCoverMap();
        let csvMapping = null, csvData = null;
        const cachedCsv = getCachedCsv();
        if (cachedCsv) { csvMapping = cachedCsv.mapping; csvData = cachedCsv.text; }

        if (coverMeta && !coverFileMap) {
            const coverEntries = await listFolderAll(coverMeta.path_lower, false);
            coverFileMap = {};
            for (const e of coverEntries) {
                if (e['.tag'] !== 'file') continue;
                coverFileMap[e.name] = e.id;
                coverFileMap[e.name.toLowerCase()] = e.id;
            }
            setCachedCoverMap(coverFileMap);
        }

        if (loadCsv && !cachedCsv) {
            let freshCsv = null;
            if (coverMeta) {
                const r = await loadCsvFromDrive(coverMeta.path_lower);
                if (r.success) freshCsv = r.text;
            }
            if (!freshCsv) {
                const r = await loadCsvFromDrive(rootMeta.path_lower);
                if (r.success) freshCsv = r.text;
            }
            if (freshCsv) {
                const delimiter = detectDelimiter(freshCsv.split('\n')[0] || '');
                csvData = freshCsv;
                csvMapping = parseCSVToMapping(freshCsv, delimiter);
                setCachedCsv(freshCsv, csvMapping);
            }
        }

        const trees = await treesPromise;
        const novelData = [];
        for (const tree of trees) {
            try {
                const { rootVolumes, sections } = flattenSections(
                    tree, isReadable, (f) => f.path_display || f.id, (f) => f.mimeType, (f) => f.modifiedTime
                );
                const finalSections = [{ name: 'All Volumes', volumes: rootVolumes }];
                for (const sec of sections) {
                    const existing = finalSections.find(fs => fs.name === sec.name);
                    if (existing) existing.volumes.push(...sec.volumes);
                    else finalSections.push(sec);
                }
                const totalVols = rootVolumes.length + sections.reduce((sum, sec) => sum + sec.volumes.length, 0);
                novelData.push({
                    title: tree.name,
                    id: tree.id,
                    sections: finalSections,
                    volumes: rootVolumes,
                    totalVolumes: totalVols
                });
            } catch (err) {
                console.error(`Failed to process folder "${tree.name}":`, err);
            }
        }

        return {
            novelData, csvData, csvMapping, coverFileMap,
            rootId: rootMeta.path_display,
            coverFolderId: coverMeta ? coverMeta.path_display : null
        };
    } catch (err) {
        console.error('Dropbox list error:', err);
        if (pathDisplay) pathDisplay.textContent = '📁 ' + rootPath + ' (error)';
        return { error: err.message || 'Dropbox sync failed' };   // never reported as an empty library
    }
}

export function cacheCsvMapping(text, mapping) {
    if (text && mapping) setCachedCsv(text, mapping);
}

export async function fetchDriveFile(filePath) {
    const isText = /\.txt$/i.test(filePath);
    const isPdf = /\.pdf$/i.test(filePath);
    if (!isText && !isPdf) throw new Error('Unsupported file type');

    const res = await contentCall('files/download', { path: filePath });
    const buffer = await res.arrayBuffer();
    return isText
        ? { type: 'text', content: new TextDecoder('utf-8').decode(buffer) }
        : { type: 'pdf', content: buffer };
}

/** Authenticated cover thumbnail (Dropbox files cannot be loaded through a plain <img src>). */
export async function fetchCoverBlob(fileIdOrPath) {
    const res = await contentCall('files/get_thumbnail_v2', {
        resource: { '.tag': 'path', path: fileIdOrPath },
        format: 'jpeg',
        size: 'w480h320',
        mode: 'fitone_bestfit'
    });
    return res.blob();
}
