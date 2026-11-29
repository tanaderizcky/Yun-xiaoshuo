// ================================================================
// GOOGLE DRIVE STORAGE – Google Drive adapter (FIXED OAuth)
// ================================================================

import { CONFIG } from '../../config.js';
import { parseCSVToMapping, detectDelimiter } from '../../utils/csv-reader.js';
import { flattenSections, parseVolumeName } from '../../utils/volume-parser.js';
import { showToast } from '../../utils/dom.js';
import { eventBus } from '../storage-manager.js';
import { sleep, mapLimit, chunk } from '../../utils/async.js';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
/** Escape a value for use inside a single-quoted Drive query string. */
const qEsc = (v) => String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const isReadable = (f) => f.mimeType === 'application/pdf' || f.mimeType === 'text/plain' || /\.(pdf|txt)$/i.test(f.name);

const {
    clientId = '',
    discoveryDoc = 'https://www.googleapis.com/discovery/v1/apis/drive/v3/rest',
    scopes = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
    rootPath = 'File/PDF/Novel',
    coverPath = 'File/PDF/Novel_Cover'
} = CONFIG?.providers?.google || {};
const { csvCacheTtl, loadCsv, csvFileName } = CONFIG;

let gapiInited = false;
let gisInited = false;
let tokenClient = null;
export let driveToken = null;
let apiInitPromise = null;
let isInitializing = false;
let isRefreshing = false;
let refreshPromise = null;

const CACHE_KEYS = {
    CSV_TEXT: 'csv_cache_text_google',
    CSV_MAPPING: 'csv_cache_mapping_google',
    CSV_TIME: 'csv_cache_time_google',
    COVER_MAP: 'cover_file_map_cache_google',
    COVER_MAP_TIME: 'cover_file_map_time_google',
};

let isSyncing = false;
let initAttempts = 0;
const MAX_INIT_ATTEMPTS = 5;

// ─── Token Management ──────────────────────────────────────────────

export function saveToken(token) {
    if (token) {
        console.log('💾 Saving Google token');
        localStorage.setItem('drive_token_google', JSON.stringify(token));
    } else {
        console.log('🗑️ Removing Google token');
        localStorage.removeItem('drive_token_google');
        driveToken = null;
    }
}

export function restoreToken() {
    const tokenData = localStorage.getItem('drive_token_google');
    if (!tokenData) {
        console.log('ℹ️ No Google token found');
        return null;
    }
    
    try {
        const token = JSON.parse(tokenData);
        if (token.expires_at && Date.now() > token.expires_at - 60000) {
            console.log('⏰ Google token expired');
            localStorage.removeItem('drive_token_google');
            return null;
        }
        console.log('📂 Restored Google token');
        driveToken = token;
        return token;
    } catch (e) {
        console.error('❌ Failed to restore token:', e);
        return null;
    }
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

// ─── API Initialization ──────────────────────────────────────────

export function loadGoogleApis() {
    if (apiInitPromise) return apiInitPromise;
    if (isInitializing) return apiInitPromise;
    
    if (initAttempts > MAX_INIT_ATTEMPTS) {
        console.warn('⚠️ Max init attempts reached, resetting...');
        initAttempts = 0;
        apiInitPromise = null;
        isInitializing = false;
    }

    isInitializing = true;
    initAttempts++;

    apiInitPromise = new Promise((resolve) => {
        console.log(`☁️ Loading Google APIs (attempt ${initAttempts})...`);

        // Check if APIs are already available
        const gapiExists = typeof gapi !== 'undefined';
        const gapiClientReady = gapiExists && gapi.client && typeof gapi.client.init === 'function';
        const gisReady = typeof google !== 'undefined' && google.accounts && google.accounts.oauth2;

        if (gapiClientReady && gisReady) {
            console.log('✅ APIs already fully loaded');
            initializeApis().then(resolve);
            return;
        }

        // If gapi exists but client isn't initialized, load it
        if (gapiExists && gapi.load) {
            console.log('📦 gapi exists, loading client...');
            gapi.load('client', () => {
                console.log('📦 GAPI client loaded via gapi.load');
                // Check for google accounts
                const checkGoogle = setInterval(() => {
                    if (typeof google !== 'undefined' && google.accounts && google.accounts.oauth2) {
                        clearInterval(checkGoogle);
                        console.log('✅ Google accounts API loaded');
                        initializeApis().then(resolve);
                    }
                }, 200);
                
                setTimeout(() => {
                    clearInterval(checkGoogle);
                    console.warn('⚠️ Google accounts API timeout, trying to initialize anyway');
                    // Try initializing with what we have
                    initializeApis().then(resolve);
                }, 10000);
            });
            return;
        }

        // Check if scripts are still loading
        console.log('⏳ Waiting for scripts to load...');
        let scriptCheckCount = 0;
        const checkInterval = setInterval(() => {
            scriptCheckCount++;
            const gapiNow = typeof gapi !== 'undefined';
            const gapiClientNow = gapiNow && gapi.client && typeof gapi.client.init === 'function';
            const gisNow = typeof google !== 'undefined' && google.accounts && google.accounts.oauth2;
            
            console.log(`⏳ Check ${scriptCheckCount}: gapi=${!!gapiNow}, gapi.client=${!!gapiClientNow}, gis=${!!gisNow}`);
            
            if (gapiClientNow && gisNow) {
                clearInterval(checkInterval);
                console.log('✅ Both APIs loaded');
                initializeApis().then(resolve);
                return;
            }
            
            // If gapi exists but client isn't loaded yet
            if (gapiNow && !gapiClientNow && gapi.load) {
                clearInterval(checkInterval);
                console.log('📦 gapi available, loading client...');
                gapi.load('client', () => {
                    console.log('📦 GAPI client loaded');
                    // Check for google accounts
                    const checkGoogle = setInterval(() => {
                        if (typeof google !== 'undefined' && google.accounts && google.accounts.oauth2) {
                            clearInterval(checkGoogle);
                            console.log('✅ Google accounts API loaded');
                            initializeApis().then(resolve);
                        }
                    }, 200);
                    
                    setTimeout(() => {
                        clearInterval(checkGoogle);
                        console.warn('⚠️ Google accounts API timeout');
                        initializeApis().then(resolve);
                    }, 10000);
                });
                return;
            }

            // If we've been checking too long, try a different approach
            if (scriptCheckCount > 40) { // ~20 seconds
                clearInterval(checkInterval);
                console.warn('⚠️ Scripts not loading, trying to load dynamically...');
                loadGapiScripts().then(() => {
                    initializeApis().then(resolve);
                }).catch(() => {
                    console.error('❌ Failed to load scripts dynamically');
                    if (initAttempts < MAX_INIT_ATTEMPTS) {
                        console.log('🔄 Retrying...');
                        setTimeout(() => {
                            apiInitPromise = null;
                            isInitializing = false;
                            loadGoogleApis().then(resolve);
                        }, 2000);
                    } else {
                        showToast('Failed to load Google APIs. Please refresh.', 'error');
                        resolve();
                    }
                });
            }
        }, 500);

        // Overall timeout
        setTimeout(() => {
            clearInterval(checkInterval);
            console.warn('⚠️ API loading overall timeout');
            isInitializing = false;
            
            // Last resort: try to initialize with what we have
            if (typeof gapi !== 'undefined') {
                console.log('🔄 Last resort: trying to initialize with available gapi');
                initializeApis().then(resolve);
                return;
            }
            
            if (initAttempts < MAX_INIT_ATTEMPTS) {
                console.log('🔄 Retrying API load in 2 seconds...');
                setTimeout(() => {
                    apiInitPromise = null;
                    isInitializing = false;
                    loadGoogleApis().then(resolve);
                }, 2000);
            } else {
                console.error('❌ Max API load attempts exceeded');
                showToast('Failed to load Google APIs. Please refresh and try again.', 'error');
                resolve();
            }
        }, 30000);
    });

    return apiInitPromise;
}

// Helper function to load scripts dynamically
function loadGapiScripts() {
    return new Promise((resolve, reject) => {
        // Check if already loaded
        if (typeof gapi !== 'undefined' && typeof google !== 'undefined') {
            resolve();
            return;
        }

        let loadedCount = 0;
        const totalScripts = 2;

        function checkLoaded() {
            loadedCount++;
            if (loadedCount === totalScripts) {
                // Wait a moment for initialization
                setTimeout(() => {
                    // Check if gapi.client is available, if not load it
                    if (typeof gapi !== 'undefined' && !gapi.client) {
                        gapi.load('client', () => {
                            console.log('📦 GAPI client loaded dynamically');
                            resolve();
                        });
                    } else {
                        resolve();
                    }
                }, 500);
            }
        }

        // Load gapi
        if (typeof gapi === 'undefined') {
            const script1 = document.createElement('script');
            script1.src = 'https://apis.google.com/js/api.js';
            script1.onload = checkLoaded;
            script1.onerror = () => reject(new Error('Failed to load Google API'));
            document.head.appendChild(script1);
        } else {
            checkLoaded();
        }

        // Load Google Identity Services
        if (typeof google === 'undefined') {
            const script2 = document.createElement('script');
            script2.src = 'https://accounts.google.com/gsi/client';
            script2.onload = checkLoaded;
            script2.onerror = () => reject(new Error('Failed to load Google Identity Services'));
            document.head.appendChild(script2);
        } else {
            checkLoaded();
        }

        // Timeout
        setTimeout(() => {
            reject(new Error('Script loading timeout'));
        }, 15000);
    });
}

let initializingPromise = null;
/** Single-flight wrapper: concurrent callers share one init. */
function initializeApis() {
    if (!initializingPromise) {
        initializingPromise = initializeApisImpl().finally(() => { initializingPromise = null; });
    }
    return initializingPromise;
}

async function initializeApisImpl() {
    return new Promise((resolve) => {
        if (gapiInited && gisInited && tokenClient) {
            console.log('✅ Already initialized');
            resolve();
            return;
        }

        // Check if gapi is available
        if (typeof gapi === 'undefined') {
            console.error('❌ gapi is undefined');
            isInitializing = false;
            // Try loading dynamically
            loadGapiScripts().then(() => {
                initializeApisImpl().then(resolve);
            }).catch(() => {
                showToast('Failed to load Google APIs. Please refresh.', 'error');
                resolve();
            });
            return;
        }

        // If gapi.client is not available, load it
        if (!gapi.client) {
            console.log('📦 Loading gapi client...');
            gapi.load('client', () => {
                console.log('📦 GAPI client loaded');
                continueInit();
            });
            return;
        }

        continueInit();

        function continueInit() {
            // Check if google accounts is available
            if (typeof google === 'undefined' || !google.accounts || !google.accounts.oauth2) {
                console.warn('⚠️ Google accounts API not available, waiting...');
                // Wait for it
                let waitCount = 0;
                const waitInterval = setInterval(() => {
                    waitCount++;
                    if (typeof google !== 'undefined' && google.accounts && google.accounts.oauth2) {
                        clearInterval(waitInterval);
                        console.log('✅ Google accounts API became available');
                        doInit();
                    } else if (waitCount > 20) {
                        clearInterval(waitInterval);
                        console.warn('⚠️ Google accounts API timeout, continuing anyway');
                        doInit();
                    }
                }, 500);
                return;
            }
            doInit();
        }

        function doInit() {
            // Only load the Drive API definition. Passing clientId/scope here makes
            // gapi start the legacy auth2 library (retired by Google in 2023), which
            // fails with "idpiframe_initialization_failed". Sign-in is handled by
            // Google Identity Services (google.accounts.oauth2) below.
            gapi.client.init({
                discoveryDocs: [discoveryDoc]
            })
            .then(() => {
                gapiInited = true;
                console.log('✅ GAPI client initialized');

                try {
                    if (typeof google === 'undefined' || !google.accounts || !google.accounts.oauth2) {
                        console.error('❌ Google accounts API not available');
                        isInitializing = false;
                        setTimeout(() => {
                            initializeApisImpl().then(resolve);
                        }, 2000);
                        return;
                    }

                    tokenClient = google.accounts.oauth2.initTokenClient({
                        client_id: clientId,
                        scope: scopes,
                        callback: (resp) => {
                            console.log('🔄 Token callback received');

                            if (resp.error) {
                                console.error('❌ Token error:', resp);
                                showToast('Auth failed: ' + (resp.error_description || resp.error), 'error');
                                eventBus.emit('provider:auth:failed', { provider: 'google', message: resp.error });
                                resolve();
                                return;
                            }

                            if (resp.access_token) {
                                console.log('✅ Token received successfully');
                                const token = {
                                    access_token: resp.access_token,
                                    token_type: resp.token_type || 'Bearer',
                                    scope: resp.scope || scopes,
                                    expires_in: resp.expires_in || 3600,
                                    expires_at: Date.now() + (resp.expires_in || 3600) * 1000
                                };

                                gapi.client.setToken(token);
                                driveToken = token;
                                saveToken(token);

                                console.log('📡 Emitting provider:token:received event for google');
                                eventBus.emit('provider:token:received', { 
                                    provider: 'google',
                                    token: token 
                                });

                                // storage-manager starts the sync (single, de-duplicated)
                                resolve();
                            } else {
                                console.warn('⚠️ No access token in response');
                                resolve();
                            }
                        },
                        // popup closed / blocked by the browser
                        error_callback: (err) => {
                            console.warn('GIS error_callback:', err);
                            if (err && err.type === 'popup_failed_to_open') {
                                showToast('Please allow popups for this site', 'error');
                            }
                            eventBus.emit('provider:auth:failed', { provider: 'google', message: err?.type });
                        }
                    });
                    gisInited = true;
                    console.log('✅ GIS token client initialized');

                } catch (e) {
                    console.error('❌ Token client init error:', e);
                    isInitializing = false;
                    setTimeout(() => {
                        initializeApisImpl().then(resolve);
                    }, 2000);
                    return;
                }

                // Check for saved token
                const savedToken = restoreToken();
                if (savedToken && savedToken.access_token) {
                    try {
                        if (!gapi.client.getToken()) {
                            gapi.client.setToken(savedToken);
                            driveToken = savedToken;
                            console.log('✅ Restored saved token after init');
                            eventBus.emit('provider:token:received', { provider: 'google', token: savedToken, auto: true });
                        }
                    } catch (e) {
                        console.warn('⚠️ Failed to restore token after init:', e);
                    }
                }

                isInitializing = false;
                resolve();
            })
            .catch(e => {
                const detail = e?.details || e?.error?.message || e?.message || e?.error || '';
                console.error('❌ GAPI init error:', e, detail);
                isInitializing = false;
                showToast('Failed to initialize Drive API' + (detail ? ': ' + detail : '. Please refresh.'), 'error');
                resolve();
            });
        }
    });
}

// ─── Auth Handlers ─────────────────────────────────────────────────

export function handleAuthClick() {
    console.log('🔑 Google Auth clicked');

    // Check for saved token first
    const savedToken = restoreToken();
    if (savedToken && savedToken.access_token) {
        try {
            if (gapi.client) {
                gapi.client.setToken(savedToken);
                driveToken = savedToken;
                eventBus.emit('provider:token:received', { provider: 'google', token: savedToken });
                return;
            }
        } catch (e) {
            console.warn('Failed to restore token:', e);
        }
    }

    // If not initialized, initialize first
    if (!gapiInited || !gisInited || !tokenClient) {
        console.log('⏳ Initializing Google Drive...');
        showToast('Initializing Google Drive...', 'info');
        loadGoogleApis().then(() => {
            if (tokenClient) {
                console.log('✅ Token client ready, requesting access...');
                setTimeout(() => {
                    try {
                        tokenClient.requestAccessToken({
                            prompt: ''
                        });
                    } catch (err) {
                        console.error('❌ Token request error:', err);
                        showToast('Please allow popups for this site', 'error');
                    }
                }, 500);
            } else {
                showToast('Failed to initialize. Please refresh.', 'error');
            }
        });
        return;
    }

    // Request access token with popup
    try {
        console.log('🔄 Requesting access token with popup...');
        tokenClient.requestAccessToken({
            prompt: ''
        });
    } catch (err) {
        console.error('❌ Token request error:', err);
        showToast('Authentication error: ' + err.message, 'error');
    }
}

export function handleSignoutClick() {
    try {
        const token = gapi.client?.getToken?.();
        if (token) {
            google.accounts.oauth2.revoke(token.access_token, () => {
                gapi.client.setToken(null);
                saveToken(null);
                driveToken = null;
                showToast('Disconnected from Google Drive', 'info');
            });
        } else {
            saveToken(null);
            driveToken = null;
            showToast('Disconnected from Google Drive', 'info');
        }
    } catch (e) {
        console.warn('Signout error:', e);
        saveToken(null);
        driveToken = null;
    }
}

// ─── API Calls ─────────────────────────────────────────────────────

async function driveApiCall(fn, maxAttempts = 4) {
    let lastError;
    let refreshed = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastError = err;
            const status = err.status || err.result?.error?.code;

            if (status === 401 && tokenClient && !refreshed) {
                refreshed = true;
                console.warn('🔄 Token expired, refreshing...');
                try {
                    await refreshToken();
                    continue;
                } catch (refreshErr) {
                    console.error('❌ Token refresh failed:', refreshErr);
                    handleSignoutClick();
                    eventBus.emit('provider:token:expired', { provider: 'google' });
                    throw new Error('Please reconnect to Google Drive');
                }
            }

            const reason = err.result?.error?.errors?.[0]?.reason || '';
            const retryable = status === 429 || status >= 500 || (status === 403 && /rateLimit|quota/i.test(reason));
            if (retryable && attempt < maxAttempts - 1) {
                await sleep(400 * 2 ** attempt + Math.random() * 200);
                continue;
            }
            throw err;
        }
    }
    throw lastError;
}

async function refreshToken() {
    if (isRefreshing) {
        return refreshPromise;
    }
    
    isRefreshing = true;
    refreshPromise = new Promise((resolve, reject) => {
        const originalCallback = tokenClient.callback;

        tokenClient.callback = (resp) => {
            tokenClient.callback = originalCallback;

            if (resp.error) {
                console.error('❌ Token refresh failed:', resp.error);
                isRefreshing = false;
                reject(resp.error);
            } else if (resp.access_token) {
                console.log('✅ Token refreshed');
                const token = {
                    access_token: resp.access_token,
                    token_type: resp.token_type || 'Bearer',
                    scope: resp.scope || scopes,
                    expires_in: resp.expires_in || 3600,
                    expires_at: Date.now() + (resp.expires_in || 3600) * 1000
                };
                gapi.client.setToken(token);
                driveToken = token;
                saveToken(token);
                isRefreshing = false;
                resolve();
            } else {
                isRefreshing = false;
                reject(new Error('No token in response'));
            }
        };

        try {
            tokenClient.requestAccessToken({ prompt: '' });
        } catch (e) {
            isRefreshing = false;
            reject(e);
        }
    });
    
    // A silent refresh can be blocked by the browser and never answer
    return Promise.race([
        refreshPromise,
        new Promise((_, reject) => setTimeout(() => {
            isRefreshing = false;
            reject(new Error('Token refresh timed out'));
        }, 20000))
    ]);
}

// ─── Drive Operations ─────────────────────────────────────────────

export async function findFolderId(folderPath) {
    const parts = folderPath.split('/').filter(p => p.length > 0);
    let parent = 'root';
    for (const part of parts) {
        const q = `name='${qEsc(part)}' and '${parent}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`;
        try {
            const res = await driveApiCall(() =>
                gapi.client.drive.files.list({ q, fields: 'files(id)', pageSize: 1 })
            );
            const files = res.result.files;
            if (files && files.length > 0) parent = files[0].id;
            else return null;
        } catch (e) {
            console.warn(`Failed to find folder part "${part}":`, e);
            return null;
        }
    }
    return parent;
}

async function listSubfolders(parentId) {
    let allFolders = [], pageToken = null;
    do {
        const q = `'${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
        const params = { q, fields: 'files(id, name), nextPageToken', pageSize: 1000 };
        if (pageToken) params.pageToken = pageToken;
        const res = await driveApiCall(() => gapi.client.drive.files.list(params));
        const files = res.result.files || [];
        allFolders = allFolders.concat(files);
        pageToken = res.result.nextPageToken || null;
    } while (pageToken);
    return allFolders;
}

async function listFilesInFolder(folderId) {
    let allFiles = [], pageToken = null;
    do {
        const q = `'${folderId}' in parents and trashed=false`;
        const params = { q, fields: 'files(id, name, mimeType, modifiedTime), nextPageToken', pageSize: 1000 };
        if (pageToken) params.pageToken = pageToken;
        const res = await driveApiCall(() => gapi.client.drive.files.list(params));
        const files = res.result.files || [];
        allFiles = allFiles.concat(files);
        pageToken = res.result.nextPageToken || null;
    } while (pageToken);
    return allFiles;
}

/** List the direct children (files AND folders) of many parents in as few requests as possible. */
async function listChildrenOf(parentIds) {
    const cond = parentIds.map(id => `'${id}' in parents`).join(' or ');
    const q = `(${cond}) and trashed=false`;
    let all = [], pageToken = null;
    do {
        const params = { q, fields: 'files(id, name, mimeType, modifiedTime, parents), nextPageToken', pageSize: 1000 };
        if (pageToken) params.pageToken = pageToken;
        const res = await driveApiCall(() => gapi.client.drive.files.list(params));
        all = all.concat(res.result.files || []);
        pageToken = res.result.nextPageToken || null;
    } while (pageToken);
    return all;
}

/**
 * Build the folder tree of every novel under rootId.
 * Old behaviour: 2 requests per folder, one after another (hundreds of
 * sequential requests). Now: one request per ~25 folders per tree level.
 */
async function buildLibraryTrees(rootId) {
    const novelFolders = await listSubfolders(rootId);
    const nodes = new Map();
    const mk = (f) => ({ name: f.name, id: f.id, files: [], subfolders: [] });
    const roots = novelFolders.map(f => { const n = mk(f); nodes.set(f.id, n); return n; });

    let level = roots.map(r => r.id);
    for (let depth = 0; level.length > 0 && depth < 10; depth++) {
        const lists = await mapLimit(chunk(level, 25), 3, listChildrenOf);
        const next = [];
        for (const f of lists.flat()) {
            const parentId = (f.parents || []).find(id => nodes.has(id));
            const parent = parentId && nodes.get(parentId);
            if (!parent) continue;
            if (f.mimeType === FOLDER_MIME) {
                const node = mk(f);
                nodes.set(f.id, node);
                parent.subfolders.push(node);
                next.push(f.id);
            } else {
                parent.files.push(f);
            }
        }
        level = next;
    }
    return roots;
}

export async function loadCsvFromDrive(folderId) {
    if (!folderId) {
        console.warn('⚠️ loadCsvFromDrive: folderId is null/undefined');
        return { success: false, error: 'Invalid folder ID' };
    }
    folderId = folderId.trim();
    console.log('🔍 loadCsvFromDrive: folderId =', folderId);

    try {
        const patterns = [];
        if (csvFileName && csvFileName.trim() !== '') {
            const base = csvFileName.trim();
            patterns.push(base);
            patterns.push(base.toLowerCase());
            patterns.push(base.toUpperCase());
            const nameWithoutExt = base.replace(/\.[^.]+$/, '');
            patterns.push(nameWithoutExt);
            patterns.push(nameWithoutExt + '.CSV');
        }

        let q;
        if (patterns.length > 0) {
            const nameConditions = patterns.map(p => `name = '${qEsc(p)}'`).join(' or ');
            q = `'${folderId}' in parents and (${nameConditions}) and trashed=false`;
        } else {
            q = `'${folderId}' in parents and name endsWith '.csv' and trashed=false`;
        }

        console.log('🔍 Searching with query:', q);

        const res = await driveApiCall(() =>
            gapi.client.drive.files.list({ q, fields: 'files(id, name)', pageSize: 10 })
        );

        const files = res.result.files || [];
        console.log('📄 Found files matching query:', files.map(f => f.name));

        const csvFile = files[0];
        if (!csvFile) {
            console.warn('⚠️ No CSV file found in folder', folderId);
            return { success: false };
        }

        console.log('📄 Selected CSV:', csvFile.name, csvFile.id);

        const response = await driveApiCall(() =>
            gapi.client.drive.files.get({ fileId: csvFile.id, alt: 'media' })
        );
        let csvText = response.body;
        if (csvText.charCodeAt(0) === 0xFEFF) csvText = csvText.substring(1);
        console.log('📄 CSV content length:', csvText.length);
        return { success: true, text: csvText };
    } catch (err) {
        console.warn('❌ Failed to load CSV from Drive:', err);
        return { success: false, error: err };
    }
}

export async function listDriveFiles(onComplete) {
    const pathDisplay = document.getElementById('drivePathDisplay');
    if (pathDisplay) pathDisplay.textContent = '📁 Searching Google Drive...';

    try {
        const rootPaths = [rootPath, rootPath.toLowerCase(), rootPath + '/', rootPath.toLowerCase() + '/'];
        const coverPaths = [
            coverPath, coverPath.toLowerCase(),
            coverPath.replace(/ /g, '_'), coverPath.replace(/ /g, '_').toLowerCase(),
            coverPath.replace(/ /g, ''), coverPath.replace(/ /g, '').toLowerCase()
        ];

        console.log('🔎 Looking for root folder using paths:', rootPaths);

        // Try all path spellings at once instead of one after another
        const firstFolder = async (paths) => {
            const unique = [...new Set(paths.map(p => p.replace(/\/+$/, '')))];
            const ids = await Promise.all(unique.map(p => findFolderId(p)));
            const i = ids.findIndex(Boolean);
            return i === -1 ? null : { id: ids[i], path: unique[i] };
        };
        const [rootHit, coverHit] = await Promise.all([firstFolder(rootPaths), firstFolder(coverPaths)]);
        const rootId = rootHit?.id || null, rootPathFound = rootHit?.path || null;
        const coverFolderId = coverHit?.id || null, coverPathFound = coverHit?.path || null;

        console.log('📁 Root folder ID:', rootId, 'path:', rootPathFound);
        console.log('📁 Cover folder ID:', coverFolderId, 'path:', coverPathFound);

        if (!rootId) {
            if (pathDisplay) pathDisplay.textContent = '📁 ' + rootPath + ' (not found)';
            showToast('Folder "' + rootPath + '" not found. Make sure it exists in your Google Drive.', 'error');
            const result = { novelData: [], csvData: null, csvMapping: {}, coverFileMap: {} };
            if (onComplete && typeof onComplete === 'function') {
                onComplete(result);
            }
            return result;
        }
        if (pathDisplay) pathDisplay.textContent = `📁 ${rootPathFound}`;

        // Start crawling the novel folders now; covers + CSV load while it runs
        const treesPromise = buildLibraryTrees(rootId);
        treesPromise.catch(() => {});

        let coverFileMap = getCachedCoverMap();
        let csvMapping = null;
        let csvData = null;
        const cachedCsv = getCachedCsv();
        if (cachedCsv) {
            csvMapping = cachedCsv.mapping;
            csvData = cachedCsv.text;
            console.log('📄 Using cached CSV mapping');
        }
        if (coverFileMap) console.log('📸 Using cached cover map');

        if (coverFolderId && !coverFileMap) {
            const coverFiles = await listFilesInFolder(coverFolderId);
            coverFileMap = {};
            coverFiles.forEach(file => {
                coverFileMap[file.name] = file.id;
                coverFileMap[file.name.toLowerCase()] = file.id;
            });
            setCachedCoverMap(coverFileMap);
            console.log(`📸 Fetched ${coverFiles.length} cover images`);
        }

        if (loadCsv && !cachedCsv) {
            let freshCsv = null;
            if (coverFolderId) {
                console.log('📄 Attempting to load CSV from cover folder...');
                const result = await loadCsvFromDrive(coverFolderId);
                if (result.success) freshCsv = result.text;
            }
            if (!freshCsv && rootId) {
                console.log('📄 Attempting to load CSV from root folder (fallback)...');
                const result = await loadCsvFromDrive(rootId);
                if (result.success) freshCsv = result.text;
            }
            if (freshCsv) {
                const firstLine = freshCsv.split('\n')[0] || '';
                const delimiter = detectDelimiter(firstLine);
                csvData = freshCsv;
                csvMapping = parseCSVToMapping(freshCsv, delimiter);
                setCachedCsv(freshCsv, csvMapping);
                console.log('📄 Parsed and cached CSV with delimiter:', delimiter);
            } else {
                console.log('ℹ️ No CSV file found in either cover or root folders.');
            }
        }

        const trees = await treesPromise;
        console.log(`📂 Found ${trees.length} novel folders`);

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

        const result = { novelData, csvData, csvMapping, coverFileMap, rootId, coverFolderId };

        if (onComplete && typeof onComplete === 'function') {
            onComplete(result);
        }

        return result;

    } catch (err) {
        console.error('Drive list error:', err);
        if (pathDisplay) pathDisplay.textContent = '📁 ' + rootPath + ' (error)';
        return { error: err.message || 'Google Drive sync failed' };
    }
}

export function cacheCsvMapping(text, mapping) {
    if (text && mapping) setCachedCsv(text, mapping);
}

export async function fetchDriveFile(fileId) {
    const token = typeof gapi !== 'undefined' && gapi.client?.getToken?.();
    if (!token) throw new Error('Google Drive is not connected');

    const meta = await gapi.client.drive.files.get({ fileId, fields: 'mimeType, name' });
    const mimeType = meta.result.mimeType, name = meta.result.name;

    if (mimeType === 'application/vnd.google-apps.folder') {
        throw new Error('This is a folder');
    }
    if (mimeType === 'text/plain' || /\.txt$/i.test(name)) {
        const response = await gapi.client.drive.files.get({ fileId, alt: 'media' });
        return { type: 'text', content: response.body };
    }
    if (mimeType === 'application/pdf') {
        const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
        const response = await fetch(url, { headers: { 'Authorization': 'Bearer ' + token.access_token } });
        if (!response.ok) {
            if (response.status === 401) {
                await refreshToken();
                const newToken = gapi.client.getToken();
                const retry = await fetch(url, { headers: { 'Authorization': 'Bearer ' + newToken.access_token } });
                if (retry.ok) {
                    return { type: 'pdf', content: await retry.arrayBuffer() };
                }
            }
            const errorText = await response.text();
            throw new Error(`HTTP ${response.status}: ${errorText}`);
        }
        return { type: 'pdf', content: await response.arrayBuffer() };
    }
    throw new Error('Unsupported file type');
}