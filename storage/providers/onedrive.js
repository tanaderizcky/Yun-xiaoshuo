// ================================================================
// ONEDRIVE STORAGE – Microsoft Graph adapter
//
// Setup (Azure portal → App registrations → New registration)
//  - Supported account types: "Accounts in any organizational directory and
//    personal Microsoft accounts"
//  - Authentication → Add a platform → **Single-page application**
//    and add the exact Redirect URI(s) you open the app from
//    (e.g. http://localhost:5500/index.html)
//  - API permissions (delegated): Files.Read, offline_access
//  - Put the "Application (client) ID" into CONFIG.providers.onedrive.clientId
//
// Notes
//  - Authorization-code flow with PKCE (required for browser apps)
//  - Microsoft limits refresh tokens of SPA apps to 24 hours, so you will
//    have to sign in again about once a day.
//  - Folder listing uses Graph JSON batching (20 folders per request)
// ================================================================

import { CONFIG } from '../../config.js';
import { showToast } from '../../utils/dom.js';
import { flattenSections } from '../../utils/volume-parser.js';
import { parseCSVToMapping, detectDelimiter } from '../../utils/csv-reader.js';
import { sleep, mapLimit, chunk } from '../../utils/async.js';
import { eventBus } from '../storage-manager.js';

const {
    clientId = '',
    rootPath = '/Novels',
    coverPath = '/Novel_Covers',
    redirectUri: configuredRedirectUri = ''
} = CONFIG?.providers?.onedrive || {};
const { csvCacheTtl, loadCsv, csvFileName } = CONFIG;

const GRAPH = 'https://graph.microsoft.com/v1.0/';
const AUTH_BASE = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const SCOPES = 'Files.Read offline_access';
const TOKEN_KEY = 'onedrive_token';
const PKCE_KEY = 'onedrive_pkce';
const CSV_KEYS = { TEXT: 'onedrive_csv_cache_text', MAPPING: 'onedrive_csv_cache_mapping', TIME: 'onedrive_csv_cache_time' };
const SELECT = 'id,name,file,folder,lastModifiedDateTime';

let accessToken = null;
let refreshPromise = null;

const isReadable = (f) => /\.(pdf|txt)$/i.test(f.name);
const mimeFor = (name) => /\.pdf$/i.test(name) ? 'application/pdf'
    : /\.txt$/i.test(name) ? 'text/plain' : 'application/octet-stream';

const getRedirectUri = () => configuredRedirectUri || (window.location.origin + window.location.pathname);

// ─── Token management ──────────────────────────────────────────────

export function saveToken(token) {
    if (token) {
        localStorage.setItem(TOKEN_KEY, JSON.stringify(token));
    } else {
        localStorage.removeItem(TOKEN_KEY);
        accessToken = null;
    }
}

/** @returns {boolean} true if a valid token is available right now (else tries a background refresh) */
export function restoreToken() {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (!raw) return false;
    try {
        const token = JSON.parse(raw);
        const expired = token.expires_at && Date.now() > token.expires_at - 60000;
        if (!expired) { accessToken = token; return true; }

        if (token.refresh_token) {
            accessToken = token;
            refreshAccessToken().then(ok => {
                if (ok) eventBus.emit('provider:token:received', { provider: 'onedrive', token: accessToken, auto: true });
            });
            return false;
        }
        localStorage.removeItem(TOKEN_KEY);
        return false;
    } catch (e) {
        console.error('❌ Failed to restore OneDrive token:', e);
        localStorage.removeItem(TOKEN_KEY);
        return false;
    }
}

function storeTokenResponse(data, fallbackRefresh) {
    const token = {
        access_token: data.access_token,
        token_type: data.token_type || 'Bearer',
        expires_in: data.expires_in || 3600,
        expires_at: Date.now() + (data.expires_in || 3600) * 1000,
        refresh_token: data.refresh_token || fallbackRefresh || null
    };
    saveToken(token);
    accessToken = token;
    return token;
}

function refreshAccessToken() {
    if (refreshPromise) return refreshPromise;
    const refreshToken = accessToken?.refresh_token;
    if (!refreshToken) return Promise.resolve(false);

    refreshPromise = (async () => {
        try {
            const response = await fetch(`${AUTH_BASE}/token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: clientId,
                    refresh_token: refreshToken,
                    grant_type: 'refresh_token',
                    scope: SCOPES
                })
            });
            if (!response.ok) throw new Error(`Token refresh failed: ${await response.text()}`);
            storeTokenResponse(await response.json(), refreshToken);
            return true;
        } catch (err) {
            console.error('❌ OneDrive token refresh error:', err);
            saveToken(null);
            eventBus.emit('provider:token:expired', { provider: 'onedrive' });
            return false;
        } finally {
            refreshPromise = null;
        }
    })();
    return refreshPromise;
}

// ─── Auth (code flow + PKCE) ───────────────────────────────────────

function base64Url(bytes) {
    let s = '';
    bytes.forEach(b => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkce() {
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)));
    if (!crypto.subtle) throw new Error('PKCE needs a secure context (https or localhost)');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

export async function handleAuthClick() {
    if (!clientId) {
        showToast('OneDrive is not configured. Add clientId in config.js.', 'error');
        eventBus.emit('provider:auth:failed', { provider: 'onedrive', message: 'no clientId' });
        return;
    }
    try {
        const { verifier, challenge } = await createPkce();
        const state = base64Url(crypto.getRandomValues(new Uint8Array(16)));
        const redirectUri = getRedirectUri();
        sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, redirectUri }));

        const params = new URLSearchParams({
            client_id: clientId,
            response_type: 'code',
            redirect_uri: redirectUri,
            scope: SCOPES,
            response_mode: 'query',
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state
        });
        window.location.href = `${AUTH_BASE}/authorize?${params}`;
    } catch (err) {
        console.error('❌ OneDrive auth start failed:', err);
        showToast('Could not start OneDrive sign-in: ' + err.message, 'error');
        eventBus.emit('provider:auth:failed', { provider: 'onedrive', message: err.message });
    }
}

/** Finish sign-in if the page was opened by Microsoft's redirect. @returns {Promise<boolean>} handled */
async function handleRedirect() {
    // Only touch the URL if THIS adapter started the sign-in (other adapters use ?code= too)
    let stored = null;
    try { stored = JSON.parse(sessionStorage.getItem(PKCE_KEY) || 'null'); } catch {}
    if (!stored) return false;

    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const oauthError = params.get('error');
    if (!code && !oauthError) return false;

    const returnedState = params.get('state');
    const errorText = params.get('error_description') || oauthError;
    ['code', 'state', 'error', 'error_description', 'session_state', 'client_info'].forEach(k => params.delete(k));
    const qs = params.toString();
    window.history.replaceState({}, document.title, window.location.pathname + (qs ? '?' + qs : ''));
    sessionStorage.removeItem(PKCE_KEY);

    if (oauthError) {
        showToast('OneDrive sign-in failed: ' + errorText, 'error');
        eventBus.emit('provider:auth:failed', { provider: 'onedrive', message: oauthError });
        return true;
    }
    if (stored.state !== returnedState) {
        showToast('OneDrive sign-in failed (state mismatch). Please try again.', 'error');
        return true;
    }

    try {
        const response = await fetch(`${AUTH_BASE}/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: clientId,
                code,
                grant_type: 'authorization_code',
                redirect_uri: stored.redirectUri,
                scope: SCOPES,
                code_verifier: stored.verifier
            })
        });
        if (!response.ok) throw new Error(await response.text());
        const token = storeTokenResponse(await response.json());
        showToast('Connected to OneDrive!', 'success');
        eventBus.emit('provider:token:received', { provider: 'onedrive', token });
    } catch (err) {
        console.error('❌ OneDrive token exchange error:', err);
        showToast('Failed to connect to OneDrive: ' + err.message, 'error');
        eventBus.emit('provider:auth:failed', { provider: 'onedrive', message: err.message });
    }
    return true;
}

/** Adapter entry point called by storage-manager. */
export async function loadGoogleApis() {
    if (await handleRedirect()) return;
    if (restoreToken()) {
        eventBus.emit('provider:token:received', { provider: 'onedrive', token: accessToken, auto: true });
    }
}

export function handleSignoutClick() {
    saveToken(null);
}

// ─── Graph requests ────────────────────────────────────────────────

/**
 * fetch() against Graph with auth, one shared token refresh on 401,
 * Retry-After on 429, backoff on 5xx / network errors.
 * `target` is an endpoint ("me/drive/root") or a full URL (@odata.nextLink).
 */
async function graphFetch(target, init = {}) {
    const url = target.startsWith('http') ? target : GRAPH + target;

    for (let attempt = 0; attempt < 4; attempt++) {
        if (!accessToken) throw new Error('OneDrive is not connected');

        let res;
        try {
            res = await fetch(url, {
                ...init,
                headers: { 'Authorization': 'Bearer ' + accessToken.access_token, ...(init.headers || {}) }
            });
        } catch (err) {
            if (attempt === 3) throw err;
            await sleep(800 * (attempt + 1));
            continue;
        }

        if (res.status === 401) {
            if (await refreshAccessToken()) continue;
            if (accessToken) { saveToken(null); eventBus.emit('provider:token:expired', { provider: 'onedrive' }); }
            throw new Error('OneDrive session expired');
        }
        if (res.status === 429 || res.status === 503) {
            await sleep((Number(res.headers.get('Retry-After')) || 2) * 1000);
            continue;
        }
        if (res.status >= 500 && attempt < 3) { await sleep(800 * (attempt + 1)); continue; }
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
        return res;
    }
    throw new Error('OneDrive request failed after retries');
}

const graphJson = async (target, init) => (await graphFetch(target, init)).json();

/** "/File/PDF/Novel/" → "File/PDF/Novel" with each segment URL-encoded */
const encodePath = (p) => p.split('/').filter(Boolean).map(encodeURIComponent).join('/');

// ─── Drive operations ──────────────────────────────────────────────

async function findFolder(path) {
    const clean = encodePath(path);
    if (!clean) return null;
    try {
        const item = await graphJson(`me/drive/root:/${clean}?$select=id,name,folder`);
        return item.folder ? item : null;
    } catch {
        return null;
    }
}

async function findFirstFolder(paths) {
    const unique = [...new Set(paths.map(p => p.replace(/\/+$/, '')))];
    const found = await Promise.all(unique.map(findFolder));
    return found.find(Boolean) || null;
}

/** Follow @odata.nextLink pages */
async function collectPages(firstPage) {
    let items = firstPage.value || [];
    let next = firstPage['@odata.nextLink'];
    while (next) {
        const page = await graphJson(next);
        items = items.concat(page.value || []);
        next = page['@odata.nextLink'];
    }
    return items;
}

const listChildren = async (itemId) =>
    collectPages(await graphJson(`me/drive/items/${itemId}/children?$top=999&$select=${SELECT}`));

/** Children of many folders using JSON batching (20 per request). Returns Map(folderId → items). */
async function childrenOfMany(ids) {
    const out = new Map();
    const groups = chunk(ids, 20);

    await mapLimit(groups, 3, async (group) => {
        let responses = [];
        try {
            const data = await graphJson('$batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    requests: group.map((id, i) => ({
                        id: String(i),
                        method: 'GET',
                        url: `/me/drive/items/${id}/children?$top=999&$select=${SELECT}`
                    }))
                })
            });
            responses = data.responses || [];
        } catch (err) {
            console.warn('Batch request failed, falling back to single requests:', err);
        }

        const done = new Set();
        for (const r of responses) {
            const id = group[Number(r.id)];
            if (r.status === 200) {
                out.set(id, await collectPages(r.body));
                done.add(id);
            }
        }
        // throttled / failed entries: fetch individually (graphFetch handles 429 + retries)
        for (const id of group) {
            if (done.has(id)) continue;
            try { out.set(id, await listChildren(id)); }
            catch (err) { console.warn(`Could not list folder ${id}:`, err); out.set(id, []); }
        }
    });
    return out;
}

/** Build the folder tree for every novel folder with a handful of batched requests. */
async function buildLibraryTrees(rootId) {
    const rootChildren = await listChildren(rootId);
    const nodes = new Map();
    const mk = (item) => ({ name: item.name, id: item.id, files: [], subfolders: [] });

    const roots = rootChildren.filter(i => i.folder).map(i => { const n = mk(i); nodes.set(i.id, n); return n; });

    let level = roots.map(r => r.id);
    for (let depth = 0; level.length > 0 && depth < 10; depth++) {
        const children = await childrenOfMany(level);
        const next = [];
        for (const [parentId, items] of children) {
            const parent = nodes.get(parentId);
            for (const item of items) {
                if (item.folder) {
                    const node = mk(item);
                    nodes.set(item.id, node);
                    parent.subfolders.push(node);
                    next.push(item.id);
                } else if (item.file) {
                    parent.files.push({
                        id: item.id,
                        name: item.name,
                        mimeType: item.file.mimeType || mimeFor(item.name),
                        modifiedTime: item.lastModifiedDateTime || null
                    });
                }
            }
        }
        level = next;
    }
    return roots;
}

// ─── CSV (cover_mapping.csv) ───────────────────────────────────────

function getCachedCsv() {
    try {
        const time = parseInt(localStorage.getItem(CSV_KEYS.TIME) || '0', 10);
        if (Date.now() - time > csvCacheTtl) return null;
        const text = localStorage.getItem(CSV_KEYS.TEXT);
        const mapping = JSON.parse(localStorage.getItem(CSV_KEYS.MAPPING) || 'null');
        return text && mapping ? { text, mapping } : null;
    } catch { return null; }
}

function setCachedCsv(text, mapping) {
    try {
        localStorage.setItem(CSV_KEYS.TEXT, text);
        localStorage.setItem(CSV_KEYS.MAPPING, JSON.stringify(mapping));
        localStorage.setItem(CSV_KEYS.TIME, String(Date.now()));
    } catch (e) { console.warn('Could not cache OneDrive CSV:', e); }
}

async function downloadText(itemId) {
    const res = await graphFetch(`me/drive/items/${itemId}/content`);
    let text = new TextDecoder('utf-8').decode(await res.arrayBuffer());
    if (text.charCodeAt(0) === 0xFEFF) text = text.substring(1);
    return text;
}

function pickCsv(items) {
    const csvs = (items || []).filter(i => i.file && /\.csv$/i.test(i.name));
    if (csvs.length === 0) return null;
    return (csvFileName && csvs.find(f => f.name.toLowerCase() === csvFileName.toLowerCase())) || csvs[0];
}

export function cacheCsvMapping(text, mapping) {
    if (text && mapping) setCachedCsv(text, mapping);
}

// ─── Sync ──────────────────────────────────────────────────────────

export async function listDriveFiles() {
    const pathDisplay = document.getElementById('drivePathDisplay');
    if (pathDisplay) pathDisplay.textContent = '📁 Searching OneDrive...';

    try {
        if (!accessToken && !restoreToken()) throw new Error('OneDrive is not connected');

        const [rootFolder, coverFolder] = await Promise.all([
            findFirstFolder([rootPath]),
            findFirstFolder([coverPath, coverPath.replace(/ /g, '_'), coverPath.replace(/ /g, '')])
        ]);

        if (!rootFolder) {
            if (pathDisplay) pathDisplay.textContent = '📁 ' + rootPath + ' (not found)';
            showToast('Folder "' + rootPath + '" not found in OneDrive.', 'error');
            return { novelData: [], csvData: null, csvMapping: {}, coverFileMap: {}, rootId: null, coverFolderId: null };
        }
        if (pathDisplay) pathDisplay.textContent = `📁 ${rootPath}`;

        const treesPromise = buildLibraryTrees(rootFolder.id);
        treesPromise.catch(() => {});

        let coverFileMap = {};
        let coverItems = [];
        if (coverFolder) {
            coverItems = await listChildren(coverFolder.id);
            for (const item of coverItems) {
                if (!item.file) continue;
                coverFileMap[item.name] = item.id;
                coverFileMap[item.name.toLowerCase()] = item.id;
            }
        }

        let csvData = null, csvMapping = null;
        const cached = getCachedCsv();
        if (cached) {
            csvData = cached.text; csvMapping = cached.mapping;
        } else if (loadCsv) {
            let csvItem = pickCsv(coverItems);
            if (!csvItem) csvItem = pickCsv(await listChildren(rootFolder.id));
            if (csvItem) {
                try {
                    csvData = await downloadText(csvItem.id);
                    csvMapping = parseCSVToMapping(csvData, detectDelimiter(csvData.split('\n')[0] || ''));
                    setCachedCsv(csvData, csvMapping);
                } catch (err) {
                    console.warn('Could not load OneDrive CSV:', err);
                }
            }
        }

        const trees = await treesPromise;
        const novelData = [];
        for (const tree of trees) {
            try {
                const { rootVolumes, sections } = flattenSections(
                    tree, isReadable, (f) => f.id, (f) => f.mimeType, (f) => f.modifiedTime
                );
                const finalSections = [{ name: 'All Volumes', volumes: rootVolumes }];
                for (const sec of sections) {
                    const existing = finalSections.find(fs => fs.name === sec.name);
                    if (existing) existing.volumes.push(...sec.volumes);
                    else finalSections.push(sec);
                }
                const totalVols = rootVolumes.length + sections.reduce((sum, s) => sum + s.volumes.length, 0);
                novelData.push({ title: tree.name, id: tree.id, sections: finalSections, volumes: rootVolumes, totalVolumes: totalVols });
            } catch (err) {
                console.error(`Failed to process folder "${tree.name}":`, err);
            }
        }

        return { novelData, csvData, csvMapping, coverFileMap, rootId: rootFolder.id, coverFolderId: coverFolder?.id || null };
    } catch (err) {
        console.error('OneDrive list error:', err);
        if (pathDisplay) pathDisplay.textContent = '📁 ' + rootPath + ' (error)';
        return { error: err.message || 'OneDrive sync failed' };
    }
}

// ─── Files & covers ────────────────────────────────────────────────

export async function fetchDriveFile(fileId) {
    const meta = await graphJson(`me/drive/items/${fileId}?$select=name,file`);
    const isText = /\.txt$/i.test(meta.name) || meta.file?.mimeType === 'text/plain';
    const isPdf = /\.pdf$/i.test(meta.name) || meta.file?.mimeType === 'application/pdf';
    if (!isText && !isPdf) throw new Error('Unsupported file type');

    const res = await graphFetch(`me/drive/items/${fileId}/content`);
    const buffer = await res.arrayBuffer();
    return isText
        ? { type: 'text', content: new TextDecoder('utf-8').decode(buffer) }
        : { type: 'pdf', content: buffer };
}

/** Authenticated cover download (plain <img src> can't send the token). */
export async function fetchCoverBlob(fileId) {
    const res = await graphFetch(`me/drive/items/${fileId}/content`);
    return res.blob();
}
