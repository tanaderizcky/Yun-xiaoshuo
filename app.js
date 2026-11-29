// ================================================================
// YÚN XIĀOSHUŌ – MAIN APPLICATION
//
// Flow
//  1. Paint the library from localStorage immediately (no waiting for
//     Google/Dropbox scripts or network).
//  2. Providers load in the background, restore their saved sign-in and
//     (at most every CONFIG.syncIntervalMs) sync.
//  3. Every sync result arrives as ONE 'provider:data' event; the library
//     is merged, saved and re-rendered once.
// ================================================================

import { CONFIG, CONSTANTS } from './config.js';
import { escapeHtml, matchKey, extractFileId, stripParenthetical, stableNovelId } from './utils/string.js';
import { formatDateTime, timeAgo } from './utils/date.js';
import {
    getCachedPdf, savePdfToCache, clearPdfCache, loadAppData, saveAppData, getCachedCover, saveCover,
    saveDownload, getDownload, removeDownloads, isDownloaded, getDownloadStats
} from './utils/cache.js';
import { showToast, getElement, getCurrentPage } from './utils/dom.js';
import { sortVolumes } from './utils/volume-parser.js';
import { mapLimit } from './utils/async.js';
import {
    initStorageManager, connectProvider, disconnectProvider, getProviderStatus,
    getConnectedProviders, getProviderError, syncAllProviders, getCombinedNovelData, getCombinedCoverMappings,
    getCoverFileMapsByProvider, clearAllData, fetchFile, fetchCoverBlob, eventBus
} from './storage/storage-manager.js';
import { initReader, openReader } from './reader.js';

const { DEFAULT_COVER, MAX_VOLUMES_TO_SHOW, SEARCH_DEBOUNCE_MS, MAX_READING_CARDS, DESCRIPTION_MAX_CHARS } = CONSTANTS;
const MAX_HISTORY = 500;

// ─── State ─────────────────────────────────────────────────────────
let appData = loadAppData();
let coverMapping = {};
let detailSortAscending = true;
let currentDetailNovelId = null;
let currentDetailSectionName = null;
let searchQuery = '';
let currentSort = 'az';
let searchTimeout = null;
let currentDetailVolumes = [];                 // volumes shown in the current section (for "Download all")
const downloading = new Set();                 // fileIds being downloaded right now
let downloadAll = { running: false, cancel: false, done: 0, total: 0 };

const persist = () => saveAppData(appData);
const findNovel = (id) => appData.novels.find(n => n.id === id);

// ================================================================
// Rendering scheduler (many events → one render per frame)
// ================================================================
let renderQueued = false;
function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderAll(); });
}

// ================================================================
// Covers
// ================================================================
// Providers whose covers can't be loaded with a plain <img src> (need an auth header)
const AUTHED_COVER = /^(dropbox|onedrive):/;
const driveThumb = (id) => `https://drive.google.com/thumbnail?id=${id}&sz=w300`;

/**
 * Turn a CSV "cover" value into something an <img> can use.
 *  - http(s) URL            → as is (Drive share links → thumbnail URL)
 *  - file name in the cover folder of the novel's provider
 *        Google  → Drive thumbnail URL
 *        Dropbox → "dropbox:<id>" (downloaded with auth later, see hydrateCovers)
 * File name maps are kept PER PROVIDER – Google and Dropbox IDs are not
 * interchangeable, and identical names used to overwrite each other.
 */
function resolveCover(imageVal, providerName) {
    const value = (imageVal || '').trim();
    if (!value) return DEFAULT_COVER;

    if (/^https?:\/\//i.test(value)) {
        if (value.includes('drive.google.com')) {
            const id = extractFileId(value);
            return id ? driveThumb(id) : DEFAULT_COVER;
        }
        return value;
    }

    const base = value.replace(/\.[^.]+$/, '');
    const names = [value, ...['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'].map(e => value + e), base];
    const maps = getCoverFileMapsByProvider();
    const order = [providerName, ...Object.keys(maps).filter(p => p !== providerName)];

    for (const p of order) {
        const map = maps[p];
        if (!map) continue;
        for (const name of names) {
            const id = map[name] || map[name.toLowerCase()];
            if (!id) continue;
            if (p === 'google') return driveThumb(id);
            if (p === 'dropbox' || p === 'onedrive') return `${p}:${id}`;
        }
    }
    return DEFAULT_COVER;
}

function coverImg(cover, alt, extraClass = '') {
    const src = cover || DEFAULT_COVER;
    const cls = `cover-img ${extraClass}`.trim();
    if (AUTHED_COVER.test(src)) {
        return `<img class="${cls}" src="${escapeHtml(DEFAULT_COVER)}" data-cover="${escapeHtml(src)}" alt="${escapeHtml(alt)}" decoding="async">`;
    }
    return `<img class="${cls}" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async">`;
}

// A failed image falls back to the placeholder (the old inline onerror broke
// because the placeholder data-URI contains single quotes).
document.addEventListener('error', (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.classList.contains('cover-img') && !img.dataset.fallback) {
        img.dataset.fallback = '1';
        img.src = DEFAULT_COVER;
    }
}, true);

// --- authenticated covers (Dropbox / OneDrive) --------------------------------
const coverBlobUrls = new Map();          // "dropbox:<id>" → object URL
let coverObserver = null;

async function loadAuthedCover(key) {
    if (coverBlobUrls.has(key)) return coverBlobUrls.get(key);

    let blob = await getCachedCover(key);
    if (!blob) {
        const [provider, ...rest] = key.split(':');
        blob = await fetchCoverBlob(provider, rest.join(':'));
        if (blob) saveCover(key, blob);
    }
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    coverBlobUrls.set(key, url);
    return url;
}

const coverQueue = [];
let coverActive = 0;
function pumpCovers() {
    while (coverActive < 3 && coverQueue.length) {
        const img = coverQueue.shift();
        if (!img.isConnected || !img.dataset.cover) continue;
        coverActive++;
        loadAuthedCover(img.dataset.cover)
            .then(url => { if (url && img.isConnected) { img.src = url; delete img.dataset.cover; } })
            .catch(() => { img.dataset.cover = img.dataset.cover; /* provider not ready yet – retried on next state change */ })
            .finally(() => { coverActive--; pumpCovers(); });
    }
}

function hydrateCovers(root = document) {
    const imgs = root.querySelectorAll('img[data-cover]');
    if (imgs.length === 0) return;
    if (!coverObserver) {
        coverObserver = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                coverObserver.unobserve(entry.target);
                coverQueue.push(entry.target);
            }
            pumpCovers();
        }, { rootMargin: '400px' });
    }
    imgs.forEach(img => coverObserver.observe(img));
}

// ================================================================
// Library sync
// ================================================================
let applyTimer = null;
eventBus.on('provider:data', () => {
    clearTimeout(applyTimer);
    applyTimer = setTimeout(applyProviderData, 80);      // coalesce bursts
});

function applyProviderData() {
    const novelData = getCombinedNovelData();
    const mapping = getCombinedCoverMappings();
    if (Object.keys(mapping).length > 0) coverMapping = mapping;

    const { added, changed } = syncNovels(novelData);
    const coversChanged = applyCoverMapping();
    const removed = cleanupOrphanNovels();
    updateStatuses();

    if (added || changed || coversChanged || removed) {
        persist();
        if (added) showToast(`Library updated: ${added} new novel${added > 1 ? 's' : ''}`, 'success');
    }
    renderAll();
    if (novelData.length === 0 && appData.novels.length === 0) {
        showToast('No novels found. Check the folder path in config.js.', 'error');
    }
}

function createNovel(data) {
    return {
        id: stableNovelId(data.title),
        title: data.title,
        author: 'Unknown',
        description: `Auto-imported from ${data.providerLabel || data.provider || 'Cloud'}`,
        cover: DEFAULT_COVER,
        status: 'not-read',
        volumes: data.volumes || [],
        sections: data.sections || [],
        totalVolumes: data.totalVolumes || 0,
        addedAt: new Date().toISOString(),
        fromDrive: true,
        provider: data.provider || 'unknown',
        providerLabel: data.providerLabel || data.provider || 'Cloud',
        providerIcon: data.providerIcon || 'fa-cloud'
    };
}

function syncNovels(novelData) {
    let added = 0, changed = 0;
    const byId = new Map(appData.novels.map(n => [n.id, n]));

    for (const data of novelData) {
        try {
            const id = stableNovelId(data.title);
            const existing = byId.get(id);

            if (!existing) {
                const novel = createNovel(data);
                appData.novels.push(novel);
                byId.set(id, novel);
                added++;
                continue;
            }

            // Same title in two clouds: the first one imported wins
            // (unless it has nothing readable at all)
            const sameSource = existing.provider === data.provider;
            const existingEmpty = (existing.sections || []).length === 0 && (existing.volumes || []).length === 0;
            if (!sameSource && !existingEmpty) continue;

            const volumes = data.volumes || [];
            const sections = data.sections || [];
            if (
                JSON.stringify(existing.sections) !== JSON.stringify(sections) ||
                JSON.stringify(existing.volumes) !== JSON.stringify(volumes) ||
                existing.totalVolumes !== data.totalVolumes
            ) {
                existing.sections = sections;
                existing.volumes = volumes;
                existing.totalVolumes = data.totalVolumes || 0;
                if (!sameSource) {
                    existing.provider = data.provider;
                    existing.providerLabel = data.providerLabel;
                    existing.providerIcon = data.providerIcon;
                }
                changed++;
            }
        } catch (err) {
            console.error(`Error processing novel "${data.title}":`, err);
        }
    }
    return { added, changed };
}

function cleanupOrphanNovels() {
    const before = appData.novels.length;
    appData.novels = appData.novels.filter(n =>
        !(n.fromDrive && (n.sections || []).length === 0 && (n.volumes || []).length === 0));
    const removed = before - appData.novels.length;
    if (removed > 0) {
        const ids = new Set(appData.novels.map(n => n.id));
        appData.history = appData.history.filter(h => ids.has(h.novelId));
    }
    return removed;
}

function updateStatuses() {
    const read = new Set(appData.history.map(h => h.novelId));
    let changed = false;
    for (const n of appData.novels) {
        const status = read.has(n.id) ? 'reading' : 'not-read';
        if (n.status !== status) { n.status = status; changed = true; }
    }
    if (changed) persist();
}

// ─── CSV metadata matching ──────────────────────────────────────────

function buildMatcher() {
    const exact = new Map();
    const entries = [];
    for (const [key, data] of Object.entries(coverMapping)) {
        const nk = matchKey(key);
        if (!nk) continue;
        const prev = exact.get(nk);
        if (!prev || (data.englishName || '').length > (prev.englishName || '').length) exact.set(nk, data);
        entries.push({ nk, data });
    }
    return { exact, entries };
}

const hasWord = (haystack, needle) => (' ' + haystack + ' ').includes(' ' + needle + ' ');

function findMatchingData(novel, matcher) {
    const titleKey = matchKey(novel.title);
    if (!titleKey) return null;

    const candidates = [
        titleKey,
        matchKey(stripParenthetical(novel.title)),
        titleKey.replace(/^(the |a |an )/, ''),
        novel.title.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
    ];
    for (const c of candidates) {
        if (c && matcher.exact.has(c)) return matcher.exact.get(c);
    }

    // Partial match – whole words only, and never for very short titles.
    // (Before: plain substring matching, and CJK titles normalised to ''
    //  which "matched" the first CSV row for every such novel.)
    if (titleKey.length >= 5) {
        for (const { nk, data } of matcher.entries) {
            if (nk.length >= 5 && (hasWord(nk, titleKey) || hasWord(titleKey, nk))) return data;
        }
    }

    for (const field of ['latin', 'nonLatin']) {
        const key = novel[field] && matchKey(novel[field]);
        if (key && matcher.exact.has(key)) return matcher.exact.get(key);
    }
    return null;
}

function applyNovelData(novel, data) {
    let changed = false;
    for (const key of ['author', 'description', 'latin', 'nonLatin', 'englishName']) {
        if (data[key] && data[key] !== 'N/A' && novel[key] !== data[key]) {
            novel[key] = data[key];
            changed = true;
        }
    }

    const cover = data.image ? resolveCover(data.image, novel.provider) : DEFAULT_COVER;
    // If the cover file map isn't loaded (sync skipped) keep the cover we already have
    const keepExisting = cover === DEFAULT_COVER && data.image && novel.cover && novel.cover !== DEFAULT_COVER;
    if (!keepExisting && novel.cover !== cover) {
        novel.cover = cover;
        changed = true;
    }
    return changed;
}

function applyCoverMapping() {
    if (Object.keys(coverMapping).length === 0) return false;
    const matcher = buildMatcher();
    let changed = false;
    for (const novel of appData.novels) {
        const data = findMatchingData(novel, matcher);
        if (data && applyNovelData(novel, data)) changed = true;
    }
    return changed;
}

// ================================================================
// History
// ================================================================
function recordHistory(novelId, fileId) {
    appData.history = appData.history.filter(h => h.novelId !== novelId);
    appData.history.push({ novelId, fileId, date: new Date().toISOString() });
    if (appData.history.length > MAX_HISTORY) appData.history = appData.history.slice(-MAX_HISTORY);
    updateStatuses();
    persist();
}

const getLastReadInfo = (novelId) => appData.history.find(h => h.novelId === novelId) || null;

// ================================================================
// Volumes
// ================================================================
function allVolumes(novel) {
    const out = [];
    const seen = new Set();
    for (const v of novel.volumes || []) if (!seen.has(v.fileId)) { seen.add(v.fileId); out.push(v); }
    for (const s of novel.sections || []) {
        for (const v of s.volumes || []) if (!seen.has(v.fileId)) { seen.add(v.fileId); out.push(v); }
    }
    return out;
}

const findVolumeById = (novel, fileId) => allVolumes(novel).find(v => v.fileId === fileId) || null;

function volumeLabel(vol) {
    if (!vol) return 'Volume';
    if (vol.displayName) return vol.displayName;
    return `Vol.${vol.number || '?'}${vol.title ? ' | ' + vol.title : ''}`;
}

async function loadVolumeFile(fileId, provider, onProgress) {
    onProgress(10, 'Checking saved copy…');
    // 1. offline downloads, 2. automatic cache of recently opened volumes
    const saved = (await getDownload(fileId)) ?? (await getCachedPdf(fileId));
    if (saved) {
        onProgress(50, 'Loading from device…');
        return typeof saved === 'string' ? { type: 'text', content: saved } : { type: 'pdf', content: saved };
    }

    if (navigator.onLine === false) {
        throw new Error("You're offline and this volume isn't saved on this device. " +
            'Use the download button on the novel page while online to read it offline.');
    }

    onProgress(25, 'Downloading…');
    const result = await fetchFile(fileId, provider);

    onProgress(60, 'Preparing…');
    // pdf.js transfers (detaches) the buffer it is given – cache a copy.
    // Not awaited: saving a large file must not delay opening it.
    savePdfToCache(fileId, result.type === 'pdf' ? result.content.slice(0) : result.content);
    return result;
}

// ─── Offline downloads ──────────────────────────────────────────────

const formatBytes = (b) => b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB'
    : b >= 1048576 ? Math.round(b / 1048576) + ' MB'
    : Math.max(1, Math.round(b / 1024)) + ' KB';

async function getVolumeData(fileId, provider) {
    const have = (await getDownload(fileId)) ?? (await getCachedPdf(fileId));
    if (have) return have;                              // already opened before: no second download
    if (navigator.onLine === false) throw new Error("You're offline");
    return (await fetchFile(fileId, provider)).content;
}

async function downloadVolume(novelId, fileId, { quiet = false } = {}) {
    const novel = findNovel(novelId);
    const vol = novel && findVolumeById(novel, fileId);
    if (!vol) return false;
    if (isDownloaded(fileId)) return true;
    if (downloading.has(fileId)) return false;

    downloading.add(fileId);
    if (!quiet) scheduleRender();
    try {
        const data = await getVolumeData(fileId, vol.provider || novel.provider);
        await saveDownload(fileId, data);
        return true;
    } catch (err) {
        console.error('Download failed:', err);
        if (!quiet) {
            const full = err && err.name === 'QuotaExceededError';
            showToast(full ? 'Not enough storage on this device' : `Download failed: ${err.message}`, 'error');
        }
        return false;
    } finally {
        downloading.delete(fileId);
        scheduleRender();
    }
}

async function removeVolumeDownload(fileId) {
    if (!confirm('Remove this volume from offline storage? You can download it again later.')) return;
    await removeDownloads([fileId]);
    scheduleRender();
}

/** Save a real file into the user's Downloads folder. */
async function saveCopy(novelId, fileId) {
    const novel = findNovel(novelId);
    const vol = novel && findVolumeById(novel, fileId);
    const data = (await getDownload(fileId)) ?? (await getCachedPdf(fileId));
    if (!vol || !data) { showToast('Download the volume first', 'error'); return; }

    const isText = typeof data === 'string';
    const name = `${displayTitle(novel)} - ${volumeLabel(vol)}`
        .replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() + (isText ? '.txt' : '.pdf');
    const url = URL.createObjectURL(new Blob([data], { type: isText ? 'text/plain' : 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function handleDownloadAll() {
    if (downloadAll.running) { downloadAll.cancel = true; return; }

    const volumes = currentDetailVolumes.filter(v => v.fileId);
    const missing = volumes.filter(v => !isDownloaded(v.fileId));

    if (missing.length === 0) {
        if (volumes.length && confirm(`Remove all ${volumes.length} offline volumes in this list?`)) {
            await removeDownloads(volumes.map(v => v.fileId));
            scheduleRender();
        }
        return;
    }
    if (navigator.onLine === false) { showToast("You're offline", 'error'); return; }

    downloadAll = { running: true, cancel: false, done: 0, total: missing.length };
    updateDownloadAllButton();
    let failed = 0;
    const novelId = currentDetailNovelId;

    await mapLimit(missing, 2, async (v) => {
        if (downloadAll.cancel) return;
        const ok = await downloadVolume(novelId, v.fileId, { quiet: true });
        if (ok) downloadAll.done++; else failed++;
        updateDownloadAllButton();
    });

    const { done, total, cancel } = downloadAll;
    downloadAll = { running: false, cancel: false, done: 0, total: 0 };
    showToast(cancel ? `Stopped: ${done} of ${total} downloaded`
        : failed ? `${done} downloaded, ${failed} failed` : `${done} volume${done !== 1 ? 's' : ''} saved for offline`,
        failed ? 'error' : 'success');
    scheduleRender();
}

function updateDownloadAllButton() {
    const btn = document.getElementById('downloadAllBtn');
    if (!btn) return;
    const volumes = currentDetailVolumes.filter(v => v.fileId);
    if (volumes.length === 0) { btn.style.display = 'none'; return; }
    btn.style.display = '';

    if (downloadAll.running) {
        btn.innerHTML = `<i class="fas fa-xmark"></i> Cancel (${downloadAll.done}/${downloadAll.total})`;
        return;
    }
    const missing = volumes.filter(v => !isDownloaded(v.fileId)).length;
    btn.innerHTML = missing === 0
        ? '<i class="fas fa-circle-check"></i> All offline – remove'
        : `<i class="fas fa-download"></i> Download all (${missing})`;
}

function renderOfflineStats() {
    const el = document.getElementById('offlineStats');
    if (!el) return;
    const { count, bytes } = getDownloadStats();
    el.textContent = count > 0 ? `⬇️ ${count} offline · ${formatBytes(bytes)}` : '';
}

function openVolume(novelId, fileId) {
    const novel = findNovel(novelId);
    if (!novel) { showToast('Novel not found', 'error'); return; }
    const vol = findVolumeById(novel, fileId);
    if (!vol) { showToast('Volume not found', 'error'); return; }

    recordHistory(novel.id, fileId);
    scheduleRender();

    const novelTitle = novel.nonLatin?.trim() ? novel.nonLatin : (novel.englishName || novel.title);
    openReader({
        title: `${novelTitle} – ${volumeLabel(vol)}`,
        fileId,
        load: ({ onProgress }) => loadVolumeFile(fileId, vol.provider || novel.provider, onProgress)
    });
}

// ================================================================
// Render – index page
// ================================================================
function renderAll() {
    renderStats();
    renderCurrentlyReading();
    renderNovelGrid();
    renderFullHistory();
    updateProviderConnectionStatus();
    renderOfflineStats();
    if (currentDetailNovelId) renderNovelDetail(currentDetailNovelId, currentDetailSectionName);
}

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

function renderStats() {
    let volumes = 0, reading = 0;
    for (const n of appData.novels) {
        volumes += n.totalVolumes || (n.volumes || []).length;
        if (n.status === 'reading') reading++;
    }
    setText('statNovels', appData.novels.length);
    setText('statVolumes', volumes);
    setText('statReading', reading);
}

const displayTitle = (n) => n.nonLatin?.trim() ? n.nonLatin : (n.englishName || n.title);

function renderCurrentlyReading() {
    const section = document.getElementById('currentlyReadingSection');
    const container = document.getElementById('currentlyReadingContainer');
    if (!section || !container) return;

    const latest = appData.history
        .map(h => ({ h, novel: findNovel(h.novelId) }))
        .filter(x => x.novel)
        .sort((a, b) => new Date(b.h.date) - new Date(a.h.date))
        .slice(0, MAX_READING_CARDS);

    if (latest.length === 0) {
        section.style.display = 'none';
        container.replaceChildren();
        return;
    }

    section.style.display = 'block';
    setText('readingBadge', `Latest ${latest.length}`);

    container.innerHTML = latest.map(({ h, novel: n }) => {
        const volCount = n.totalVolumes || (n.volumes || []).length;
        return `
            <div class="reading-card" data-action="open-novel" data-id="${escapeHtml(n.id)}" role="link" tabindex="0">
                ${coverImg(n.cover, n.title)}
                <h4>${escapeHtml(displayTitle(n))}</h4>
                <div class="author">${escapeHtml(n.author)}</div>
                <div class="volume-count">${volCount} volume${volCount !== 1 ? 's' : ''}</div>
                <div class="read-date"><i class="fas fa-clock"></i> ${escapeHtml(timeAgo(h.date))}</div>
            </div>`;
    }).join('');
    hydrateCovers(container);
}

function sortNovels(novels, sortType) {
    const sorted = [...novels];
    const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
    switch (sortType) {
        case 'az': return sorted.sort(byTitle);
        case 'za': return sorted.sort((a, b) => byTitle(b, a));
        case 'newest': return sorted.sort((a, b) => new Date(b.addedAt) - new Date(a.addedAt));
        case 'oldest': return sorted.sort((a, b) => new Date(a.addedAt) - new Date(b.addedAt));
        default: return sorted;
    }
}

function filterNovels(novels) {
    if (!searchQuery) return novels;
    const q = searchQuery.toLowerCase();
    return novels.filter(n =>
        [n.title, n.englishName, n.author, n.latin, n.nonLatin].some(f => f && f.toLowerCase().includes(q)));
}

function renderNovelGrid() {
    const container = document.getElementById('novelGridContainer');
    if (!container) return;

    const novels = sortNovels(filterNovels(appData.novels), currentSort);
    if (novels.length === 0) {
        container.innerHTML = appData.novels.length === 0
            ? '<div class="empty-state">No novels found. Connect a cloud provider to automatically import your library.</div>'
            : '<div class="empty-state">No novels match your search. Try adjusting your filters.</div>';
        return;
    }
    container.innerHTML = novels.map(createNovelCard).join('');
    hydrateCovers(container);
}

function createNovelCard(n) {
    const allSection = (n.sections || []).find(s => s.name === 'All Volumes');
    const mainVolumes = allSection ? allSection.volumes : (n.volumes || []);
    const totalVolCount = n.totalVolumes || (n.volumes || []).length;
    const shown = sortVolumes(mainVolumes, true).slice(0, MAX_VOLUMES_TO_SHOW);
    const remaining = totalVolCount - MAX_VOLUMES_TO_SHOW;

    const volList = shown.map(v => {
        const hasFile = !!(v.fileId && v.fileId.length > 0);
        return hasFile
            ? `<div class="volume-row clickable" data-action="open-volume" data-novel="${escapeHtml(n.id)}" data-file="${escapeHtml(v.fileId)}">
                   <span class="volume-name" style="color:var(--text-primary);">${escapeHtml(volumeLabel(v))}</span></div>`
            : `<div class="volume-row"><span class="volume-name" style="color:var(--text-secondary);">${escapeHtml(volumeLabel(v))}</span></div>`;
    }).join('');

    const english = n.englishName || n.title;
    const main = n.nonLatin?.trim() ? n.nonLatin : english;
    const latinLine = n.latin?.trim() ? n.latin : '';
    const englishLine = n.nonLatin?.trim() ? english : '';
    const reading = n.status === 'reading';
    const badge = n.provider
        ? `<span class="provider-badge"><i class="fab ${escapeHtml(n.providerIcon || 'fa-cloud')}"></i> ${escapeHtml(n.providerLabel || n.provider)}</span>` : '';

    return `
        <div class="novel-card" data-action="open-novel" data-id="${escapeHtml(n.id)}" role="link" tabindex="0">
            <div class="novel-card-inner">
                <div class="novel-cover">${coverImg(n.cover, n.title)}</div>
                <div class="novel-info">
                    <div class="novel-title-block">
                        <div class="novel-title">${escapeHtml(main)}</div>
                        ${latinLine ? `<div class="novel-latin">${escapeHtml(latinLine)}</div>` : ''}
                        ${englishLine ? `<div class="novel-english">${escapeHtml(englishLine)}</div>` : ''}
                    </div>
                    <div class="novel-author">${escapeHtml(n.author)}</div>
                    <div class="novel-meta">
                        <span class="novel-status" style="color:${reading ? '#4ade80' : '#9aa3b8'}">${reading ? 'Reading' : 'Not read'}</span>
                        <span class="novel-vol-count">${totalVolCount} volume${totalVolCount !== 1 ? 's' : ''}</span>
                        ${badge}
                    </div>
                </div>
            </div>
            <div class="novel-volumes"><div>${volList}${remaining > 0 ? `<div class="more-link">+ ${remaining} more volume${remaining > 1 ? 's' : ''}</div>` : ''}</div></div>
        </div>`;
}

// ================================================================
// Render – detail page
// ================================================================
function loadDetailPage() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id');
    if (!id) { window.location.href = 'index.html'; return; }

    currentDetailNovelId = id;
    currentDetailSectionName = params.get('section') || null;
    detailSortAscending = true;

    if (renderNovelDetail(id, currentDetailSectionName)) return;

    // Not in the cached library (fresh browser / cache cleared): wait for the
    // first sync instead of bouncing the user straight back to the index.
    setText('detailTitle', 'Loading…');
    const off = eventBus.on('provider:data', () => {
        setTimeout(() => { if (renderNovelDetail(id, currentDetailSectionName)) off(); }, 150);
    });
    setTimeout(() => {
        if (!findNovel(id)) {
            off();
            showToast('Novel not found', 'error');
            window.location.href = 'index.html';
        }
    }, 12000);
}

/** @returns {boolean} false if the novel isn't known (yet) */
function renderNovelDetail(novelId, sectionName) {
    const novel = findNovel(novelId);
    if (!novel) return false;

    renderDetailHeader(novel);
    renderDetailDescription(novel);
    renderDetailStatus(novel);

    const { volumesToShow, sectionDisplayName } = getVolumesForSection(novel, sectionName);
    currentDetailVolumes = volumesToShow || [];
    renderBreadcrumb(novel, sectionName, sectionDisplayName);
    renderNovelSections(novel, sectionName);
    renderDetailVolumes(novel, volumesToShow, sectionDisplayName);
    updateSortButton();
    updateDownloadAllButton();
    return true;
}

function renderDetailHeader(novel) {
    const cover = document.getElementById('detailCover');
    if (cover) {
        cover.classList.add('cover-img');
        const value = novel.cover || DEFAULT_COVER;
        if (AUTHED_COVER.test(value)) {
            if (cover.dataset.cover !== value && cover.dataset.loaded !== value) {
                cover.dataset.cover = value;
                cover.dataset.loaded = value;
                cover.src = DEFAULT_COVER;
                hydrateCovers(cover.parentElement);
            }
        } else if (cover.getAttribute('src') !== value) {
            cover.src = value;
        }
    }

    const english = novel.englishName || novel.title;
    const hasNonLatin = !!novel.nonLatin?.trim();
    const mainEl = document.getElementById('detailTitle');
    const latinEl = document.getElementById('detailLatinTitle');
    const englishEl = document.getElementById('detailEnglishTitle');

    if (mainEl) mainEl.textContent = hasNonLatin ? novel.nonLatin : english;
    if (latinEl) latinEl.textContent = novel.latin || (hasNonLatin ? '' : 'N/A');
    if (englishEl) {
        englishEl.textContent = hasNonLatin ? english : '';
        englishEl.style.display = hasNonLatin ? 'block' : 'none';
    }
    setText('detailAuthor', 'by ' + (novel.author || 'Unknown'));
}

let descriptionNovelId = null;
function renderDetailDescription(novel) {
    const descEl = document.getElementById('detailDescription');
    const btn = document.getElementById('readMoreBtn');
    if (!descEl || !btn) return;

    const full = novel.description || 'No description available.';
    const long = full.length > DESCRIPTION_MAX_CHARS;
    const short = long ? full.substring(0, DESCRIPTION_MAX_CHARS) + '…' : full;

    // Re-renders (sync events) must not collapse a description the reader expanded
    if (descriptionNovelId !== novel.id) {
        descriptionNovelId = novel.id;
        btn.dataset.expanded = '0';
    }
    const expanded = btn.dataset.expanded === '1';

    descEl.textContent = expanded ? full : short;
    btn.textContent = expanded ? 'Show less' : 'Read more';
    btn.style.display = long ? 'inline-block' : 'none';
    btn.onclick = () => {
        btn.dataset.expanded = btn.dataset.expanded === '1' ? '0' : '1';
        renderDetailDescription(novel);
    };
}

function renderDetailStatus(novel) {
    const total = novel.totalVolumes || (novel.volumes || []).length;
    const plural = `${total} volume${total !== 1 ? 's' : ''}`;
    const statusEl = document.getElementById('detailStatus');
    if (statusEl) {
        statusEl.textContent = `${plural} – ${novel.status === 'reading' ? 'Reading' : 'Not read'}`;
        statusEl.className = 'status-badge ' + (novel.status || 'not-read');
    }
    setText('detailVolCount', plural);
}

function getVolumesForSection(novel, sectionName) {
    const sections = novel.sections || [];
    if (sectionName) {
        const exact = sections.find(s => s.name === sectionName);
        if (exact) return { volumesToShow: exact.volumes || [], sectionDisplayName: sectionName };
        const partial = sections.find(s => s.name.toLowerCase().includes(sectionName.toLowerCase()));
        if (partial) return { volumesToShow: partial.volumes || [], sectionDisplayName: partial.name };
        return { volumesToShow: novel.volumes || [], sectionDisplayName: 'All Volumes' };
    }
    const all = sections.find(s => s.name === 'All Volumes');
    return { volumesToShow: all ? all.volumes || [] : novel.volumes || [], sectionDisplayName: 'All Volumes' };
}

function renderBreadcrumb(novel, sectionName, sectionDisplayName) {
    const el = document.getElementById('detailBreadcrumb');
    if (!el) return;
    el.innerHTML = sectionName
        ? `<a href="detail.html?id=${encodeURIComponent(novel.id)}">${escapeHtml(novel.title)}</a><span> / </span><span>${escapeHtml(sectionDisplayName)}</span>`
        : `<span>${escapeHtml(novel.title)}</span>`;
}

function renderNovelSections(novel, activeSection) {
    const container = document.getElementById('detailSectionsContainer');
    if (!container) return;

    const sections = [...(novel.sections || [])];
    if (sections.length === 0) { container.replaceChildren(); return; }

    sections.sort((a, b) => {
        if (a.name === 'All Volumes') return -1;
        if (b.name === 'All Volumes') return 1;
        return a.name.localeCompare(b.name, undefined, { numeric: true });
    });

    container.innerHTML = sections.map(s => {
        const isAll = s.name === 'All Volumes';
        const active = (!activeSection && isAll) || s.name === activeSection;
        const url = isAll
            ? `detail.html?id=${encodeURIComponent(novel.id)}`
            : `detail.html?id=${encodeURIComponent(novel.id)}&section=${encodeURIComponent(s.name)}`;
        return `<a href="${url}"><div class="section-tab ${active ? 'active' : ''}">${escapeHtml(s.name)}</div></a>`;
    }).join('');
}

function renderDetailVolumes(novel, volumes, sectionName) {
    const container = document.getElementById('detailVolumesContainer');
    if (!container) return;

    if (!volumes || volumes.length === 0) {
        container.innerHTML = `<div class="empty-state">No volumes in "${escapeHtml(sectionName)}".</div>`;
        return;
    }

    const lastRead = getLastReadInfo(novel.id)?.fileId;
    const offline = navigator.onLine === false;
    container.innerHTML = sortVolumes(volumes, detailSortAscending).map(v => {
        const valid = !!(v.fileId && v.fileId.length > 0);
        const name = v.displayName || v.title || `Volume ${v.number || '?'}`;
        const saved = valid && isDownloaded(v.fileId);
        const attrs = `data-novel="${escapeHtml(novel.id)}" data-file="${escapeHtml(v.fileId || '')}"`;

        let actions = '';
        if (valid) {
            if (downloading.has(v.fileId)) {
                actions = '<i class="fas fa-spinner fa-spin vol-busy" title="Downloading…"></i>';
            } else if (saved) {
                actions = `<button type="button" class="vol-btn done" title="Saved offline – click to remove" data-action="remove-offline" ${attrs}><i class="fas fa-circle-check"></i></button>
                           <button type="button" class="vol-btn" title="Save a copy to your device" data-action="save-copy" ${attrs}><i class="fas fa-file-arrow-down"></i></button>`;
            } else {
                actions = `<button type="button" class="vol-btn" title="Download for offline reading" data-action="download" ${attrs}><i class="fas fa-download"></i></button>`;
            }
        }

        return `
            <div class="history-item${v.fileId === lastRead ? ' last-read' : ''}${offline && !saved ? ' offline-unavailable' : ''}" style="cursor:${valid ? 'pointer' : 'default'};"
                 ${valid ? `data-action="open-volume" ${attrs}` : ''}>
                <div style="flex:1; min-width:0;">
                    <strong style="display:block; overflow-wrap:break-word; word-break:break-word; line-height:1.4;">${escapeHtml(name)}</strong>
                    ${valid ? '' : '<span style="font-size:0.7rem; color:#f87171;">⚠️ No valid file</span>'}
                </div>
                ${v.fileId === lastRead ? '<span class="last-read-tag">Last read</span>' : ''}
                <span class="vol-actions">${actions}</span>
            </div>`;
    }).join('');
}

function updateSortButton() {
    const btn = document.getElementById('sortVolumesToggle');
    if (btn) btn.innerHTML = detailSortAscending
        ? '<i class="fas fa-arrow-up"></i> Ascending'
        : '<i class="fas fa-arrow-down"></i> Descending';
}

// ================================================================
// Render – history page
// ================================================================
function renderFullHistory() {
    const container = document.getElementById('fullHistoryContainer');
    if (!container) return;

    const items = [...appData.history].sort((a, b) => new Date(b.date) - new Date(a.date));
    setText('historyCount', `${items.length} entr${items.length === 1 ? 'y' : 'ies'}`);

    if (items.length === 0) {
        container.innerHTML = '<div class="empty-state">No reading history yet.</div>';
        return;
    }

    container.innerHTML = items.map(h => {
        const novel = findNovel(h.novelId);
        const vol = novel && h.fileId ? findVolumeById(novel, h.fileId) : null;
        const title = novel ? displayTitle(novel) : 'Unknown novel';
        const clickable = novel && vol;
        return `
            <div class="history-item" style="cursor:${clickable ? 'pointer' : 'default'};"
                 ${clickable ? `data-action="open-volume" data-novel="${escapeHtml(novel.id)}" data-file="${escapeHtml(h.fileId)}"` : ''}>
                <div class="left">
                    <span class="novel-title">${escapeHtml(title)}</span>
                    <span class="volume-label">${escapeHtml(vol ? volumeLabel(vol) : 'Volume unavailable')}</span>
                </div>
                <span class="date">${escapeHtml(h.date ? formatDateTime(h.date) : '')}</span>
            </div>`;
    }).join('');
}

// ================================================================
// Provider buttons
// ================================================================
/** Providers shown in the popup – built from config.js, so a new drive needs no UI change. */
function providerList() {
    return Object.entries(CONFIG.providers)
        .filter(([, c]) => c.enabled)
        .map(([name, c]) => ({ name, label: c.label || name, icon: c.icon || 'fa-cloud', color: c.color || '#9aa3b8' }));
}

function ensureCloudModal() {
    let overlay = document.getElementById('cloudModal');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'cloudModal';
    overlay.innerHTML = `
        <div class="modal modal-small" role="dialog" aria-labelledby="cloudTitle">
            <div class="modal-header">
                <h2 id="cloudTitle"><i class="fas fa-cloud"></i> Cloud storage</h2>
                <button class="modal-close" data-action="cloud-close" aria-label="Close">&times;</button>
            </div>
            <div class="modal-body">
                <div id="cloudList" class="cloud-list"></div>
                <p class="cloud-hint">Connect the drive that holds your novels. You can connect more than one.</p>
            </div>
        </div>`;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCloudModal(); });
    document.body.appendChild(overlay);
    return overlay;
}

function openCloudModal() {
    const overlay = ensureCloudModal();
    renderCloudModal();
    overlay.classList.add('active');
    // on phones the sidebar overlays the screen – get it out of the way
    document.getElementById('sidebar')?.classList.remove('open');
    document.getElementById('sidebarBackdrop')?.classList.remove('active');
}

function closeCloudModal() {
    document.getElementById('cloudModal')?.classList.remove('active');
}

function renderCloudModal() {
    const list = document.getElementById('cloudList');
    if (!list) return;

    list.innerHTML = providerList().map(ui => {
        const status = getProviderStatus(ui.name);
        let text, cls, button;
        if (status === 'connecting') {
            text = 'Connecting…'; cls = 'busy';
            button = '<button class="cloud-action" disabled><i class="fas fa-spinner fa-spin"></i></button>';
        } else if (status === true || status === 'syncing') {
            text = status === 'syncing' ? 'Connected · syncing…' : 'Connected'; cls = 'ok';
            button = `<button class="cloud-action danger" data-action="cloud-toggle" data-provider="${escapeHtml(ui.name)}">Disconnect</button>`;
        } else if (status === 'error') {
            text = getProviderError(ui.name) || 'Connection problem'; cls = 'bad';
            button = `<button class="cloud-action primary" data-action="cloud-toggle" data-provider="${escapeHtml(ui.name)}">Retry</button>`;
        } else {
            text = 'Not connected'; cls = '';
            button = `<button class="cloud-action primary" data-action="cloud-toggle" data-provider="${escapeHtml(ui.name)}">Connect</button>`;
        }
        return `
            <div class="cloud-row">
                <span class="cloud-icon" style="color:${escapeHtml(ui.color)}"><i class="fab ${escapeHtml(ui.icon)}"></i></span>
                <div class="cloud-info">
                    <strong>${escapeHtml(ui.label)}</strong>
                    <small class="cloud-status ${cls}">${escapeHtml(text)}</small>
                </div>
                ${button}
            </div>`;
    }).join('') || '<div class="empty-state">No cloud providers are enabled in config.js.</div>';
}

/** Sidebar button summarises all providers; the popup (if open) shows the details. */
function updateCloudButton() {
    const btn = document.getElementById('cloudBtn');
    if (!btn) return;
    const list = providerList();
    if (list.length === 0) { btn.style.display = 'none'; return; }
    btn.style.display = '';

    const statuses = list.map(ui => getProviderStatus(ui.name));
    const connected = statuses.filter(s => s === true || s === 'syncing').length;
    const connecting = statuses.includes('connecting');
    const syncing = statuses.includes('syncing');
    const error = statuses.includes('error');

    btn.className = 'btn-provider btn-cloud' + (connecting ? ' connecting' : connected ? ' connected' : error ? ' error' : '');
    btn.disabled = false;

    if (connecting) btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Connecting…';
    else if (syncing) btn.innerHTML = '<i class="fas fa-sync-alt fa-spin"></i> Syncing…';
    else if (connected) btn.innerHTML = `<i class="fas fa-cloud"></i> Cloud · ${connected} connected`;
    else if (error) btn.innerHTML = '<i class="fas fa-triangle-exclamation"></i> Cloud problem – open';
    else btn.innerHTML = '<i class="fas fa-cloud"></i> Connect to cloud';
}

let buttonsQueued = false;
function updateProviderConnectionStatus() {
    if (buttonsQueued) return;
    buttonsQueued = true;
    queueMicrotask(() => {
        buttonsQueued = false;
        updateCloudButton();
        if (document.getElementById('cloudModal')?.classList.contains('active')) renderCloudModal();
    });
}
eventBus.on('provider:state', updateProviderConnectionStatus);
eventBus.on('provider:state', ({ providerName }) => {
    if (providerName === 'dropbox' || providerName === 'onedrive') hydrateCovers();   // retry covers once the provider is ready
});

async function handleProviderClick(name) {
    const ui = providerList().find(p => p.name === name);
    if (!ui) return;
    const status = getProviderStatus(name);
    if (status === 'connecting') return;

    if (status === true || status === 'syncing') {
        if (!confirm(`Disconnect from ${ui.label}?`)) return;
        disconnectProvider(name);
        showToast(`Disconnected from ${ui.label}`, 'info');
        return;
    }

    const ok = await connectProvider(name);
    if (ok) showToast(`Connected to ${ui.label}!`, 'success');
    else showToast(getProviderError(name) || `Could not connect to ${ui.label}`, 'error');
}

async function handleSyncAll(e) {
    e?.preventDefault?.();
    if (getConnectedProviders().length === 0) {
        showToast('No cloud providers connected', 'error');
        return;
    }

    const buttons = ['driveRefreshBtn', 'forceReimportBtn'].map(id => document.getElementById(id)).filter(Boolean);
    const originals = buttons.map(b => b.innerHTML);
    buttons.forEach(b => { b.disabled = true; b.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Syncing...'; });

    try {
        const result = await syncAllProviders();
        showToast(`Synced ${result.novelData.length} novels from ${result.providers.length} provider${result.providers.length !== 1 ? 's' : ''}`, 'success');
    } catch (err) {
        console.error('Sync all error:', err);
        showToast('Sync failed: ' + err.message, 'error');
    } finally {
        buttons.forEach((b, i) => { b.innerHTML = originals[i]; b.disabled = false; });
    }
}

async function handleClearCache(e) {
    e?.preventDefault?.();
    if (!confirm('Clear everything: downloaded (offline) volumes, cached files, the novel library, reading history and sign-ins?')) return;

    const btn = document.getElementById('clearCacheBtn');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Clearing...'; }
    try {
        await clearPdfCache();
        clearAllData();
        appData = { schema: 2, novels: [], history: [] };
        coverMapping = {};
        coverBlobUrls.forEach(url => URL.revokeObjectURL(url));
        coverBlobUrls.clear();
        renderAll();
        showToast('All data cleared!', 'success');
        setTimeout(() => window.location.reload(), 1000);
    } catch (err) {
        console.error('Clear cache error:', err);
        showToast('Error clearing cache: ' + err.message, 'error');
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-trash"></i> Clear Cache'; }
    }
}

// ================================================================
// Setup
// ================================================================
function handleCacheVersion() {
    const version = CONFIG.appVersion;
    if (localStorage.getItem('app_cache_version') === version) return;

    // Only disposable caches are dropped. Sign-ins, the library and the reading
    // history are kept (the old version wiped them all and reloaded the page).
    ['csv_cache_text_google', 'csv_cache_mapping_google', 'csv_cache_time_google',
     'cover_file_map_cache_google', 'cover_file_map_time_google',
     'dropbox_csv_cache_text', 'dropbox_csv_cache_mapping', 'dropbox_csv_cache_time',
     'dropbox_cover_file_map_cache', 'dropbox_cover_file_map_time',
     'csv_cache_text', 'csv_cache_mapping', 'csv_cache_time', 'cover_file_map_cache', 'cover_file_map_time',
     'last_sync_google', 'last_sync_dropbox', 'last_sync_onedrive'
    ].forEach(k => localStorage.removeItem(k));
    localStorage.setItem('app_cache_version', version);
}

function setupSidebar() {
    const toggle = document.getElementById('menuToggle');
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');

    const close = () => { sidebar?.classList.remove('open'); backdrop?.classList.remove('active'); };
    toggle?.addEventListener('click', (e) => {
        e.stopPropagation();
        sidebar?.classList.toggle('open');
        backdrop?.classList.toggle('active');
    });
    backdrop?.addEventListener('click', close);
    document.querySelectorAll('.sidebar-nav .nav-link').forEach(link =>
        link.addEventListener('click', () => { if (window.innerWidth <= 820) close(); }));
}

function setupDelegatedClicks() {
    document.addEventListener('click', (e) => {
        const el = e.target.closest('[data-action]');
        if (!el) return;
        switch (el.dataset.action) {
            case 'open-novel':
                window.location.href = `detail.html?id=${encodeURIComponent(el.dataset.id)}`;
                break;
            case 'open-volume':
                openVolume(el.dataset.novel, el.dataset.file);
                break;
            case 'cloud-toggle':
                handleProviderClick(el.dataset.provider);
                break;
            case 'cloud-close':
                closeCloudModal();
                break;
            case 'download':
                downloadVolume(el.dataset.novel, el.dataset.file);
                break;
            case 'remove-offline':
                removeVolumeDownload(el.dataset.file);
                break;
            case 'save-copy':
                saveCopy(el.dataset.novel, el.dataset.file);
                break;
        }
    });
    // keyboard access for the card links
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeCloudModal();
        if (e.key !== 'Enter') return;
        const el = e.target.closest?.('[data-action][tabindex]');
        if (el) { e.preventDefault(); el.click(); }
    });
}

function setupProviderButtons() {
    document.getElementById('cloudBtn')?.addEventListener('click', openCloudModal);
    document.getElementById('driveRefreshBtn')?.addEventListener('click', handleSyncAll);
    document.getElementById('clearCacheBtn')?.addEventListener('click', handleClearCache);
}

function setupPageHandlers() {
    const page = getCurrentPage();

    if (page === 'index.html' || page === '') {
        getElement('sortSelect')?.addEventListener('change', function () {
            currentSort = this.value;
            renderNovelGrid();
        });
        getElement('forceReimportBtn')?.addEventListener('click', handleSyncAll);
        getElement('searchInput')?.addEventListener('input', function () {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => { searchQuery = this.value.trim(); renderNovelGrid(); }, SEARCH_DEBOUNCE_MS);
        });
    }

    if (page === 'detail.html') {
        loadDetailPage();
        document.getElementById('downloadAllBtn')?.addEventListener('click', handleDownloadAll);
        document.getElementById('sortVolumesToggle')?.addEventListener('click', () => {
            detailSortAscending = !detailSortAscending;
            if (currentDetailNovelId) renderNovelDetail(currentDetailNovelId, currentDetailSectionName);
        });
    }
}

function setupOffline() {
    const apply = () => document.body?.classList.toggle('is-offline', navigator.onLine === false);
    apply();
    window.addEventListener('offline', () => {
        apply();
        showToast("You're offline. Downloaded volumes still open.", 'info');
        scheduleRender();
    });
    window.addEventListener('online', () => {
        apply();
        showToast('Back online', 'success');
        scheduleRender();
    });

    // The service worker lets the app itself open without internet (needs https or localhost)
    const secure = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
    if ('serviceWorker' in navigator && secure) {
        navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker not registered:', err));
    }
}

function init() {
    handleCacheVersion();
    setupOffline();
    setupSidebar();
    initReader();
    setupDelegatedClicks();
    setupProviderButtons();
    setupPageHandlers();

    // 1. Show the cached library right away…
    renderAll();

    // 2. …and bring the cloud providers up in the background. Nothing waits for this.
    initStorageManager()
        .then(updateProviderConnectionStatus)
        .catch(err => {
            console.error('Storage manager init error:', err);
            showToast('Error initializing cloud storage: ' + err.message, 'error');
        });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
