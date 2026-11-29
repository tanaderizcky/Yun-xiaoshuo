// ================================================================
// STORAGE MANAGER – unified multi-cloud storage
//
// Responsibilities
//  - lazy-load provider adapters (Google Drive / Dropbox / OneDrive)
//  - track connection state and tell the UI about it (eventBus)
//  - run ONE sync per provider at a time, and skip automatic syncs
//    when the last one is recent (CONFIG.syncIntervalMs)
//  - merge provider results into a single in-memory view
//
// Events emitted on `eventBus`
//  provider:state          { providerName }            connection / sync state changed
//  provider:data           { providerName }            new library data is available
//  provider:sync:start     { providerName }
//  provider:sync:error     { providerName, error }
//  provider:disconnected   { providerName }
//
// Events adapters emit
//  provider:token:received { provider, token, auto? }  adapter now holds a valid token
//  provider:auth:failed    { provider, message? }      user cancelled / popup blocked
// ================================================================

import { CONFIG } from '../config.js';
import { showToast } from '../utils/dom.js';

// ─── Event Bus ──────────────────────────────────────────────────────

class EventBus {
    constructor() { this.listeners = new Map(); }

    on(event, callback) {
        if (!this.listeners.has(event)) this.listeners.set(event, []);
        this.listeners.get(event).push(callback);
        return () => this.off(event, callback);
    }

    off(event, callback) {
        const list = this.listeners.get(event);
        if (!list) return;
        const i = list.indexOf(callback);
        if (i > -1) list.splice(i, 1);
    }

    emit(event, data) {
        const list = this.listeners.get(event);
        if (!list) return;
        for (const cb of [...list]) {
            try { cb(data); } catch (e) { console.error(`Event handler error for ${event}:`, e); }
        }
    }
}

export const eventBus = new EventBus();

// ─── State ──────────────────────────────────────────────────────────

const newState = () => ({
    connected: false,
    connecting: false,
    syncing: false,
    error: null,
    instance: null,
    loadPromise: null,
    syncPromise: null,
    loadAttempts: 0
});

const providerStates = {
    google: newState(),
    dropbox: newState(),
    onedrive: newState()
};

let allNovelData = [];
let allCoverMappings = {};   // provider -> csv mapping
let allCoverFileMaps = {};   // provider -> { fileName: fileId }
let initPromise = null;

const labelOf = (name) => CONFIG.providers[name]?.label || name;
const emitState = (providerName) => eventBus.emit('provider:state', { providerName });

// ─── Sync throttle ──────────────────────────────────────────────────

const syncKey = (name) => `last_sync_${name}`;

export function markSynced(name) {
    try { localStorage.setItem(syncKey(name), String(Date.now())); } catch {}
}

/** Automatic (page-load) syncs only run when the last one is older than the interval. */
export function shouldAutoSync(name) {
    const last = parseInt(localStorage.getItem(syncKey(name)) || '0', 10);
    return Date.now() - last > (CONFIG.syncIntervalMs ?? 600000);
}

// ─── Adapter events ─────────────────────────────────────────────────

eventBus.on('provider:token:received', ({ provider, auto }) => {
    const state = providerStates[provider];
    if (!state) return;
    state.connected = true;
    state.error = null;
    emitState(provider);
    // Fire-and-forget; syncProvider() dedupes with an in-flight manual connect
    syncProvider(provider, { auto: !!auto });
});

eventBus.on('provider:token:expired', ({ provider }) => {
    const state = providerStates[provider];
    if (!state) return;
    state.connected = false;
    state.error = 'Session expired - reconnect';
    emitState(provider);
    showToast(`${labelOf(provider)} session expired. Please reconnect.`, 'error');
});

// Backward compatibility with adapters that still use window callbacks (OneDrive)
window.onSyncComplete = window.onProviderSyncComplete = function (providerName, result) {
    if (result) processProviderResult(providerName, result);
};

// ─── Result processing ──────────────────────────────────────────────

function processProviderResult(providerName, result) {
    const state = providerStates[providerName];
    if (!state || !result) return;

    if (result.error) {
        state.error = String(result.error);
        emitState(providerName);
        return;
    }

    state.connected = true;
    state.error = null;

    if (Array.isArray(result.novelData)) {
        const providerLabel = labelOf(providerName);
        const providerIcon = CONFIG.providers[providerName]?.icon || 'fa-cloud';
        const tag = (v) => ({ ...v, provider: providerName });

        const tagged = result.novelData.map(novel => ({
            ...novel,
            provider: providerName,
            providerLabel: novel.providerLabel || providerLabel,
            providerIcon: novel.providerIcon || providerIcon,
            volumes: (novel.volumes || []).map(tag),
            sections: (novel.sections || []).map(s => ({ ...s, volumes: (s.volumes || []).map(tag) }))
        }));

        allNovelData = allNovelData.filter(n => n.provider !== providerName).concat(tagged);
    }

    if (result.csvMapping && Object.keys(result.csvMapping).length > 0) {
        allCoverMappings[providerName] = result.csvMapping;
    }
    if (result.coverFileMap && Object.keys(result.coverFileMap).length > 0) {
        allCoverFileMaps[providerName] = result.coverFileMap;
    }

    markSynced(providerName);
    emitState(providerName);
    eventBus.emit('provider:data', { providerName });
}

// ─── Provider loading ───────────────────────────────────────────────

const PROVIDER_MODULES = {
    google: () => import('./providers/gdrive.js'),
    dropbox: () => import('./providers/dropbox.js'),
    onedrive: () => import('./providers/onedrive.js')
};

export function loadProvider(providerName) {
    const state = providerStates[providerName];
    if (!state) return Promise.resolve(null);
    if (state.loadPromise) return state.loadPromise;

    if (state.loadAttempts >= 3) {
        state.error = 'Could not load provider';
        return Promise.resolve(null);
    }
    state.loadAttempts++;

    state.loadPromise = (async () => {
        try {
            const module = await PROVIDER_MODULES[providerName]();
            state.instance = module;
            // Adapters restore a saved token inside this call (and announce it
            // with provider:token:received) – nothing else is started here.
            if (module.loadGoogleApis) {
                try { await module.loadGoogleApis(); }
                catch (e) { console.warn(`${providerName} init warning:`, e); }
            }
            return module;
        } catch (err) {
            console.error(`Failed to load ${providerName}:`, err);
            state.error = err.message || 'Failed to load';
            state.loadPromise = null;      // allow a retry
            emitState(providerName);
            return null;
        }
    })();

    return state.loadPromise;
}

/**
 * Load all enabled providers IN PARALLEL. Safe to call more than once.
 * The UI must not wait for this before rendering the cached library.
 */
export function initStorageManager() {
    if (initPromise) return initPromise;

    if (navigator.onLine === false) {
        // Offline: don't wait for Google/Dropbox scripts that can't load (and don't
        // spam errors). Downloaded volumes still open; start for real once we're back.
        window.addEventListener('online', () => { initPromise = null; initStorageManager(); }, { once: true });
        initPromise = Promise.resolve({ providers: [], initialized: false, offline: true });
        return initPromise;
    }
    const enabled = Object.keys(CONFIG.providers).filter(n => CONFIG.providers[n].enabled && providerStates[n]);
    initPromise = Promise.all(enabled.map(loadProvider)).then(() => ({
        providers: getConnectedProviders(),
        initialized: true
    }));
    return initPromise;
}

// ─── Accessors ──────────────────────────────────────────────────────

export function getProvider(name) { return providerStates[name]?.instance || null; }

/** true | 'syncing' | 'connecting' | 'error' | false */
export function getProviderStatus(name) {
    const s = providerStates[name];
    if (!s) return false;
    if (s.connecting) return 'connecting';
    if (s.connected) return s.syncing ? 'syncing' : true;
    if (s.error) return 'error';
    return false;
}

/** Last error message of a provider (or null) */
export function getProviderError(name) { return providerStates[name]?.error || null; }

export function getConnectedProviders() {
    return Object.entries(providerStates).filter(([, s]) => s.connected).map(([n]) => n);
}

export function getCombinedNovelData() { return allNovelData; }

export function getCombinedCoverMappings() {
    return Object.assign({}, ...Object.values(allCoverMappings));
}

/** provider -> { fileName: fileId } (kept per provider: Google and Dropbox file IDs are not interchangeable) */
export function getCoverFileMapsByProvider() { return allCoverFileMaps; }

// ─── Making sure a provider can serve requests ──────────────────────

/**
 * Wait until a provider is loaded and has a token (the token is restored
 * silently by the adapter). Throws a readable error if the user has to
 * reconnect.
 */
export async function ensureProviderReady(name, waitMs = 6000) {
    const state = providerStates[name];
    if (!state) throw new Error(`Unknown provider: ${name}`);
    if (!CONFIG.providers[name]?.enabled) throw new Error(`${labelOf(name)} is disabled in config.js`);

    await loadProvider(name);
    if (state.connected) return state.instance;

    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(notConnected()); }, waitMs);
        const off = eventBus.on('provider:state', (d) => {
            if (d.providerName === name && state.connected) { clearTimeout(timer); off(); resolve(); }
        });
    });
    return state.instance;

    function notConnected() {
        return new Error(`${labelOf(name)} is not connected. Use "Connect ${labelOf(name)}" in the sidebar.`);
    }
}

function guessProvider(fileId) {
    if (fileId.startsWith('/') || fileId.startsWith('id:')) return 'dropbox';
    const connected = getConnectedProviders();
    if (connected.length === 1) return connected[0];
    return 'google';
}

/** Download a volume from the provider that owns it. */
export async function fetchFile(fileId, providerHint) {
    if (navigator.onLine === false) throw new Error("You're offline");
    const name = providerStates[providerHint] ? providerHint : guessProvider(fileId);
    const module = await ensureProviderReady(name);
    if (!module.fetchDriveFile) throw new Error(`${labelOf(name)} cannot download files`);
    return module.fetchDriveFile(fileId);
}

/** Authenticated cover download (Dropbox). Returns a Blob or null. */
export async function fetchCoverBlob(providerName, fileId) {
    const module = await ensureProviderReady(providerName);
    return module.fetchCoverBlob ? module.fetchCoverBlob(fileId) : null;
}

// ─── Connect / disconnect ───────────────────────────────────────────

function waitForAuth(name, timeoutMs) {
    return new Promise((resolve) => {
        const done = (v) => { clearTimeout(timer); offOk(); offFail(); resolve(v); };
        const timer = setTimeout(() => done(false), timeoutMs);
        const offOk = eventBus.on('provider:token:received', d => { if (d.provider === name) done(true); });
        const offFail = eventBus.on('provider:auth:failed', d => { if (d.provider === name) done(false); });
    });
}

export async function connectProvider(providerName) {
    const state = providerStates[providerName];
    if (!state) { showToast(`Provider ${providerName} not found`, 'error'); return false; }

    state.connecting = true;
    state.error = null;
    emitState(providerName);

    try {
        const module = await loadProvider(providerName);
        if (!module) throw new Error(`Failed to load ${labelOf(providerName)}`);

        if (state.connected) {
            await syncProvider(providerName, { force: true });
            return true;
        }

        // Saved token? (Google restores inside its own init/auth flow)
        if (providerName !== 'google' && module.restoreToken && module.restoreToken()) {
            state.connected = true;
            emitState(providerName);
            await syncProvider(providerName, { force: true });
            return true;
        }

        if (!module.handleAuthClick) throw new Error(`${labelOf(providerName)} sign-in is not available`);

        const authResult = waitForAuth(providerName, 120000);   // listen BEFORE starting the flow
        module.handleAuthClick();
        const ok = await authResult;
        if (!ok) throw new Error('Sign-in was cancelled or timed out');

        await syncProvider(providerName, { force: true });
        return true;
    } catch (err) {
        console.error(`Connect failed for ${providerName}:`, err);
        state.error = err.message;
        return false;
    } finally {
        state.connecting = false;
        emitState(providerName);
    }
}

export function disconnectProvider(providerName) {
    const state = providerStates[providerName];
    if (!state) return false;

    try { state.instance?.handleSignoutClick?.(); }
    catch (err) { console.warn(`Signout error for ${providerName}:`, err); }
    try { state.instance?.saveToken?.(null); } catch {}

    state.connected = false;
    state.connecting = false;
    state.error = null;

    allNovelData = allNovelData.filter(n => n.provider !== providerName);
    delete allCoverMappings[providerName];
    delete allCoverFileMaps[providerName];
    try { localStorage.removeItem(syncKey(providerName)); } catch {}

    emitState(providerName);
    eventBus.emit('provider:disconnected', { providerName });
    return true;
}

// ─── Sync ───────────────────────────────────────────────────────────

/**
 * Sync one provider. Concurrent callers share the same in-flight promise.
 * @param {string} providerName
 * @param {{auto?: boolean, force?: boolean}} [opts] auto: skip if synced recently
 */
export function syncProvider(providerName, opts = {}) {
    const state = providerStates[providerName];
    if (!state || !state.connected) return Promise.resolve(null);
    if (state.syncPromise) return state.syncPromise;

    if (opts.auto && !opts.force && !shouldAutoSync(providerName)) {
        return Promise.resolve(null);              // library is fresh enough
    }

    const module = state.instance;
    if (!module?.listDriveFiles) return Promise.resolve(null);

    state.syncing = true;
    emitState(providerName);
    eventBus.emit('provider:sync:start', { providerName });

    state.syncPromise = (async () => {
        try {
            const result = await module.listDriveFiles();
            if (!result) throw new Error('No data received');
            processProviderResult(providerName, result);
            if (result.error) throw new Error(result.error);
            return result;
        } catch (err) {
            console.error(`Sync failed for ${providerName}:`, err);
            state.error = err.message || 'Sync failed';
            eventBus.emit('provider:sync:error', { providerName, error: err });
            showToast(`Sync failed for ${labelOf(providerName)}: ${err.message}`, 'error');
            return null;
        } finally {
            state.syncing = false;
            state.syncPromise = null;
            emitState(providerName);
        }
    })();

    return state.syncPromise;
}

export async function syncAllProviders() {
    const connected = getConnectedProviders();
    if (connected.length === 0) {
        showToast('No providers connected', 'info');
        return { novelData: [], providers: [], results: [] };
    }
    const results = await Promise.all(connected.map(async name => ({
        name,
        result: await syncProvider(name, { force: true })
    })));
    return { novelData: allNovelData, providers: connected, results: results.filter(r => r.result) };
}

// ─── Reset ──────────────────────────────────────────────────────────

export function clearAllData() {
    allNovelData = [];
    allCoverMappings = {};
    allCoverFileMaps = {};
    for (const [name, state] of Object.entries(providerStates)) {
        try { state.instance?.saveToken?.(null); } catch {}
        state.connected = false;
        state.connecting = false;
        state.syncing = false;
        state.error = null;
        emitState(name);
    }
}

// ─── Debug ──────────────────────────────────────────────────────────

export function debugProviderState() {
    const out = {};
    for (const [name, s] of Object.entries(providerStates)) {
        out[name] = { connected: s.connected, syncing: s.syncing, error: s.error, loaded: !!s.instance };
    }
    console.table(out);
    return out;
}
window.debugProviderState = debugProviderState;

export default {
    initStorageManager, connectProvider, disconnectProvider, getProviderStatus,
    getConnectedProviders, getProviderError, syncAllProviders, syncProvider, getCombinedNovelData,
    getCombinedCoverMappings, getCoverFileMapsByProvider, clearAllData, getProvider,
    ensureProviderReady, fetchFile, fetchCoverBlob, eventBus, debugProviderState
};
