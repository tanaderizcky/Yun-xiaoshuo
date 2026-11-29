// ================================================================
// CACHE UTILITIES – IndexedDB (PDFs + covers) and localStorage (library)
// ================================================================
import { stableNovelId } from './string.js';

const DB_NAME = 'NovelPdfCache';
const DB_VERSION = 3;
const PDF_STORE = 'pdfs';
const COVER_STORE = 'covers';
const DOWNLOAD_STORE = 'downloads';   // volumes the user chose to keep offline – never evicted
const INDEX_KEY = 'offline_index';    // { fileId: {size, savedAt} } – sync lookup for the UI
const STORAGE_KEY = 'novelLibraryData';
const DATA_SCHEMA = 2;

/** How many downloaded volumes are kept for offline reading. */
const MAX_CACHED_PDFS = 25;

let dbPromise = null;

/**
 * Open IndexedDB connection (shared promise, so concurrent callers
 * don't open the database several times).
 * @returns {Promise<IDBDatabase>}
 */
export function openCache() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = (e) => {
            const db = e.target.result;
            const tx = e.target.transaction;

            const pdfs = db.objectStoreNames.contains(PDF_STORE)
                ? tx.objectStore(PDF_STORE)
                : db.createObjectStore(PDF_STORE, { keyPath: 'fileId' });
            if (!pdfs.indexNames.contains('savedAt')) pdfs.createIndex('savedAt', 'savedAt');

            if (!db.objectStoreNames.contains(COVER_STORE)) {
                db.createObjectStore(COVER_STORE, { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(DOWNLOAD_STORE)) {
                db.createObjectStore(DOWNLOAD_STORE, { keyPath: 'fileId' });
            }
        };

        request.onsuccess = (e) => {
            const db = e.target.result;
            // If another tab upgrades the DB, drop our handle and reopen next time
            db.onversionchange = () => { db.close(); dbPromise = null; };
            resolve(db);
        };
        request.onerror = (e) => { dbPromise = null; reject(e.target.error); };
        request.onblocked = () => console.warn('IndexedDB upgrade blocked by another tab');
    });

    return dbPromise;
}

function reqToPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

// ─── PDF cache ──────────────────────────────────────────────────────

/**
 * Get cached volume data
 * @param {string} fileId
 * @returns {Promise<ArrayBuffer|string|null>}
 */
export async function getCachedPdf(fileId) {
    try {
        const db = await openCache();
        const row = await reqToPromise(db.transaction(PDF_STORE, 'readonly').objectStore(PDF_STORE).get(fileId));
        return row ? row.data : null;
    } catch (e) {
        console.warn('Cache read error:', e);
        return null;
    }
}

/**
 * Save volume data to cache and evict the oldest entries beyond the limit.
 * NOTE: pass a copy (buffer.slice(0)) if the original buffer is going to be
 * handed to pdf.js - pdf.js transfers (detaches) the buffer it receives.
 * @param {string} fileId
 * @param {ArrayBuffer|string} data
 */
export async function savePdfToCache(fileId, data) {
    try {
        const db = await openCache();
        const tx = db.transaction(PDF_STORE, 'readwrite');
        tx.objectStore(PDF_STORE).put({ fileId, data, savedAt: Date.now() });
        await txDone(tx);
        await evictOldPdfs(db);
    } catch (e) {
        // QuotaExceededError etc. – reading still works, it just isn't cached
        console.warn('Cache write error:', e);
    }
}

async function evictOldPdfs(db) {
    try {
        const tx = db.transaction(PDF_STORE, 'readwrite');
        const index = tx.objectStore(PDF_STORE).index('savedAt');
        const total = await reqToPromise(index.count());
        let toDelete = total - MAX_CACHED_PDFS;
        if (toDelete <= 0) return;

        // Key cursor: walks the oldest entries without loading the (huge) values
        await new Promise((resolve) => {
            const cursorReq = index.openKeyCursor();
            cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor || toDelete <= 0) return resolve();
                tx.objectStore(PDF_STORE).delete(cursor.primaryKey);
                toDelete--;
                cursor.continue();
            };
            cursorReq.onerror = () => resolve();
        });
        await txDone(tx);
    } catch (e) {
        console.warn('Cache eviction error:', e);
    }
}


// ─── Offline downloads (kept until the user removes them) ────────────

function readIndex() {
    try { return JSON.parse(localStorage.getItem(INDEX_KEY) || '{}'); } catch { return {}; }
}
function writeIndex(index) {
    try { localStorage.setItem(INDEX_KEY, JSON.stringify(index)); } catch {}
}

export const isDownloaded = (fileId) => !!readIndex()[fileId];

export function getDownloadStats() {
    const index = readIndex();
    const ids = Object.keys(index);
    return { count: ids.length, bytes: ids.reduce((sum, id) => sum + (index[id].size || 0), 0) };
}

/**
 * Keep a volume for offline reading. Throws if the browser refuses
 * (storage full) so the caller can tell the user.
 * @param {string} fileId
 * @param {ArrayBuffer|string} data
 */
export async function saveDownload(fileId, data) {
    const size = typeof data === 'string' ? data.length * 2 : data.byteLength;
    const db = await openCache();
    const tx = db.transaction(DOWNLOAD_STORE, 'readwrite');
    tx.objectStore(DOWNLOAD_STORE).put({ fileId, data, size, savedAt: Date.now() });
    await txDone(tx);

    const index = readIndex();
    index[fileId] = { size, savedAt: Date.now() };
    writeIndex(index);

    // Ask the browser not to evict our storage under disk pressure
    try { navigator.storage?.persist?.(); } catch {}
}

/** @returns {Promise<ArrayBuffer|string|null>} */
export async function getDownload(fileId) {
    if (!isDownloaded(fileId)) return null;
    try {
        const db = await openCache();
        const row = await reqToPromise(db.transaction(DOWNLOAD_STORE, 'readonly').objectStore(DOWNLOAD_STORE).get(fileId));
        if (row) return row.data;
    } catch (e) {
        console.warn('Download read error:', e);
        return null;
    }
    // The browser dropped it behind our back – fix the index so the UI stays honest
    const index = readIndex();
    delete index[fileId];
    writeIndex(index);
    return null;
}

export async function removeDownloads(fileIds) {
    try {
        const db = await openCache();
        const tx = db.transaction(DOWNLOAD_STORE, 'readwrite');
        fileIds.forEach(id => tx.objectStore(DOWNLOAD_STORE).delete(id));
        await txDone(tx);
    } catch (e) {
        console.warn('Download delete error:', e);
    }
    const index = readIndex();
    fileIds.forEach(id => delete index[id]);
    writeIndex(index);
}

// ─── Cover cache (blobs for providers that need authenticated downloads) ─

export async function getCachedCover(key) {
    try {
        const db = await openCache();
        const row = await reqToPromise(db.transaction(COVER_STORE, 'readonly').objectStore(COVER_STORE).get(key));
        return row ? row.blob : null;
    } catch {
        return null;
    }
}

export async function saveCover(key, blob) {
    try {
        const db = await openCache();
        const tx = db.transaction(COVER_STORE, 'readwrite');
        tx.objectStore(COVER_STORE).put({ key, blob, savedAt: Date.now() });
        await txDone(tx);
    } catch (e) {
        console.warn('Cover cache write error:', e);
    }
}

/**
 * Clear all cached files + covers, and (unless keepData) the library itself.
 * The confirmation dialog is the caller's job (it used to ask twice).
 * @param {{keepData?: boolean}} [opts]
 */
export async function clearPdfCache(opts = {}) {
    try {
        const db = await openCache();
        const tx = db.transaction([PDF_STORE, COVER_STORE, DOWNLOAD_STORE], 'readwrite');
        tx.objectStore(PDF_STORE).clear();
        tx.objectStore(COVER_STORE).clear();
        tx.objectStore(DOWNLOAD_STORE).clear();
        await txDone(tx);
    } catch (e) {
        console.error('Error clearing IndexedDB:', e);
    }

    const keys = [
        'csv_cache_text_google', 'csv_cache_mapping_google', 'csv_cache_time_google',
        'cover_file_map_cache_google', 'cover_file_map_time_google',
        'dropbox_csv_cache_text', 'dropbox_csv_cache_mapping', 'dropbox_csv_cache_time',
        'dropbox_cover_file_map_cache', 'dropbox_cover_file_map_time',
        'onedrive_csv_cache_text', 'onedrive_csv_cache_mapping', 'onedrive_csv_cache_time',
        'last_sync_google', 'last_sync_dropbox', 'last_sync_onedrive',
        'reader_positions', INDEX_KEY
    ];
    if (!opts.keepData) {
        keys.push(STORAGE_KEY, 'drive_token_google', 'dropbox_token', 'onedrive_token', 'app_cache_version');
    }
    keys.forEach(k => localStorage.removeItem(k));
}

// ─── Library data (localStorage) ─────────────────────────────────────

/**
 * Upgrade data written by older versions:
 *  - novel IDs were random -> now derived from the title (history survives re-imports)
 *  - history stored a volume *index* (wrong for novels whose volumes live in
 *    sections) -> now stores the volume's fileId
 */
function migrate(data) {
    if (data.schema === DATA_SCHEMA) return data;

    const idMap = {};
    const seen = new Set();
    const novels = [];
    for (const n of data.novels) {
        const oldId = n.id;
        n.id = stableNovelId(n.title);
        idMap[oldId] = n.id;
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        novels.push(n);
    }
    const byId = new Map(novels.map(n => [n.id, n]));

    const history = [];
    for (const h of data.history) {
        const novelId = idMap[h.novelId] || h.novelId;
        const novel = byId.get(novelId);
        if (!novel) continue;
        let fileId = h.fileId;
        if (!fileId && h.volumeIndex !== undefined) {
            fileId = novel.volumes?.[h.volumeIndex]?.fileId || null;
        }
        history.push({ novelId, fileId: fileId || null, date: h.date });
    }

    return { schema: DATA_SCHEMA, novels, history };
}

/**
 * Load app data from localStorage
 * @returns {{schema:number, novels:Array, history:Array}}
 */
export function loadAppData() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return { schema: DATA_SCHEMA, novels: [], history: [] };
        const data = JSON.parse(raw);
        if (!Array.isArray(data.novels)) data.novels = [];
        if (!Array.isArray(data.history)) data.history = [];
        return migrate(data);
    } catch {
        return { schema: DATA_SCHEMA, novels: [], history: [] };
    }
}

/**
 * Save app data to localStorage (never throws – a full storage quota
 * used to crash the whole sync).
 * @param {Object} data
 * @returns {boolean} success
 */
export function saveAppData(data) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...data, schema: DATA_SCHEMA }));
        return true;
    } catch (e) {
        console.warn('Could not save library data:', e);
        return false;
    }
}
