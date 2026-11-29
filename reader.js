// ================================================================
// READER – modal viewer for PDF / text volumes
//
// Compared with the old inline reader:
//  - pages are laid out as placeholders immediately and only rendered
//    when they are near the viewport (and released when far away), so a
//    500-page volume opens in about a second and doesn't exhaust memory
//  - the first page is visible as soon as it is ready (the old reader
//    kept everything hidden until the LAST page had rendered)
//  - opening another volume (or closing) cancels the previous load; the
//    old code could interleave pages of two volumes
//  - an error no longer destroys the progress bar markup (after one error
//    the reader never showed progress again until reload)
//  - pdf.js worker is configured explicitly, CJK cMaps are available,
//    pages are rendered at the real container width / device pixel ratio
//  - remembers the last page per volume
// ================================================================

const PDFJS_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.16.105/';
const POSITIONS_KEY = 'reader_positions';
const MAX_POSITIONS = 150;
const RENDER_CONCURRENCY = 2;

let token = 0;               // incremented on every open/close → cancels stale work
let pdfDoc = null;
let observer = null;
let pages = [];              // { el, near, rendered, rendering, task }
let queue = [];
let active = 0;
let currentPage = 0;
let lastRequest = null;
let scrollHandler = null;
let saveTimer = null;
let currentFileId = null;
let workerConfigured = false;

const $ = (id) => document.getElementById(id);

// ─── Saved reading position ─────────────────────────────────────────

function readPositions() {
    try { return JSON.parse(localStorage.getItem(POSITIONS_KEY) || '{}'); } catch { return {}; }
}

function savePosition(fileId, page) {
    if (!fileId) return;
    try {
        const all = readPositions();
        all[fileId] = { page, ts: Date.now() };
        const keys = Object.keys(all);
        if (keys.length > MAX_POSITIONS) {
            keys.sort((a, b) => all[a].ts - all[b].ts).slice(0, keys.length - MAX_POSITIONS).forEach(k => delete all[k]);
        }
        localStorage.setItem(POSITIONS_KEY, JSON.stringify(all));
    } catch {}
}

// ─── UI helpers ─────────────────────────────────────────────────────

function ensureExtras() {
    const header = document.querySelector('#readerModal .modal-header');
    if (header && !$('readerPageInfo')) {
        const info = document.createElement('span');
        info.id = 'readerPageInfo';
        info.className = 'reader-page-info';
        header.insertBefore(info, $('readerClose'));
    }
    const body = $('readerBody');
    if (body && !$('readerError')) {
        const err = document.createElement('div');
        err.id = 'readerError';
        err.className = 'reader-error';
        err.style.display = 'none';
        body.insertBefore(err, $('readerContent'));
    }
}

function setProgress(percent, message) {
    const bar = $('readerProgressBar');
    const text = $('readerProgressText');
    if (bar && percent !== null && percent !== undefined) bar.style.width = percent + '%';
    if (text && message) text.textContent = message;
}

function showLoading() {
    $('readerLoading').style.display = 'flex';
    $('readerError').style.display = 'none';
    const content = $('readerContent');
    content.style.display = 'none';
    content.replaceChildren();
    $('readerPageInfo').textContent = '';
}

function showContent() {
    $('readerLoading').style.display = 'none';
    $('readerError').style.display = 'none';
    $('readerContent').style.display = 'block';
}

function showError(err) {
    console.error('Reader error:', err);
    $('readerLoading').style.display = 'none';
    $('readerContent').style.display = 'none';

    const box = $('readerError');
    box.replaceChildren();
    const msg = document.createElement('div');
    msg.textContent = (err && err.message) ? err.message : String(err);
    const retry = document.createElement('button');
    retry.className = 'btn-action btn-primary';
    retry.type = 'button';
    retry.innerHTML = '<i class="fas fa-rotate-right"></i> Try again';
    retry.addEventListener('click', () => lastRequest && openReader(lastRequest));
    box.append(msg, retry);
    box.style.display = 'block';
}

// ─── pdf.js ─────────────────────────────────────────────────────────

function getPdfLib() {
    const lib = window.pdfjsLib;
    if (!lib) throw new Error('The PDF viewer library failed to load. Refresh the page or check your connection.');
    if (!workerConfigured) {
        // Without an explicit worker pdf.js falls back to the main thread (UI freezes)
        if (lib.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) {
            lib.GlobalWorkerOptions.workerSrc = PDFJS_BASE + 'pdf.worker.min.js';
        }
        workerConfigured = true;
    }
    return lib;
}

function releasePage(i) {
    const st = pages[i];
    if (!st) return;
    if (st.task) { try { st.task.cancel(); } catch {} st.task = null; }
    if (st.rendered) {
        const canvas = st.el.querySelector('canvas');
        if (canvas) { canvas.width = 0; canvas.height = 0; }      // frees the bitmap memory
        st.el.replaceChildren();
        st.rendered = false;
    }
}

async function renderPage(i, myToken) {
    const st = pages[i];
    if (!st || st.rendered || st.rendering || !pdfDoc) return;
    st.rendering = true;
    try {
        const page = await pdfDoc.getPage(i + 1);
        if (myToken !== token || !st.near) return;

        const base = page.getViewport({ scale: 1 });
        const cssWidth = st.el.clientWidth || base.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: (cssWidth / base.width) * dpr });

        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        st.task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
        await st.task.promise;
        st.task = null;

        if (myToken !== token || !st.near) { canvas.width = 0; return; }
        st.el.style.aspectRatio = `${base.width} / ${base.height}`;
        st.el.replaceChildren(canvas);
        st.rendered = true;
        page.cleanup();
    } catch (err) {
        if (err && err.name === 'RenderingCancelledException') return;
        console.warn(`Page ${i + 1} failed to render:`, err);
    } finally {
        st.rendering = false;
    }
}

function pump(myToken) {
    while (active < RENDER_CONCURRENCY && queue.length > 0) {
        queue.sort((a, b) => Math.abs(a - currentPage) - Math.abs(b - currentPage));
        const i = queue.shift();
        if (!pages[i] || !pages[i].near || pages[i].rendered) continue;
        active++;
        renderPage(i, myToken).finally(() => {
            active--;
            if (myToken === token) pump(myToken);
        });
    }
}

function updateCurrentPage() {
    const body = $('readerBody');
    if (!body || pages.length === 0) return;
    const top = body.getBoundingClientRect().top + 8;

    // binary search: last page whose top edge is above the viewport top
    let lo = 0, hi = pages.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (pages[mid].el.getBoundingClientRect().top <= top) lo = mid; else hi = mid - 1;
    }
    currentPage = lo;
    $('readerPageInfo').textContent = `${lo + 1} / ${pages.length}`;

    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => savePosition(currentFileId, lo), 400);
}

async function renderPdf(data, myToken, fileId) {
    const lib = getPdfLib();
    setProgress(70, 'Opening document…');

    const doc = await lib.getDocument({
        data,
        cMapUrl: PDFJS_BASE + 'cmaps/',      // needed for non-embedded CJK fonts
        cMapPacked: true
    }).promise;

    if (myToken !== token) { doc.destroy(); return; }
    pdfDoc = doc;

    const first = await doc.getPage(1);
    const base = first.getViewport({ scale: 1 });
    first.cleanup();

    // Lay out placeholders for every page – cheap, and gives a correct scrollbar
    showContent();
    const content = $('readerContent');
    const frag = document.createDocumentFragment();
    pages = [];
    for (let i = 0; i < doc.numPages; i++) {
        const el = document.createElement('div');
        el.className = 'pdf-page';
        el.dataset.i = String(i);
        el.style.aspectRatio = `${base.width} / ${base.height}`;
        frag.appendChild(el);
        pages.push({ el, near: false, rendered: false, rendering: false, task: null });
    }
    content.appendChild(frag);

    observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const i = Number(entry.target.dataset.i);
            const st = pages[i];
            if (!st) continue;
            st.near = entry.isIntersecting;
            if (entry.isIntersecting) { if (!st.rendered) queue.push(i); }
            else releasePage(i);
        }
        pump(myToken);
    }, { root: $('readerBody'), rootMargin: '1500px 0px' });
    pages.forEach(p => observer.observe(p.el));

    scrollHandler = () => requestAnimationFrame(updateCurrentPage);
    $('readerBody').addEventListener('scroll', scrollHandler, { passive: true });

    // Resume where the reader left off
    const saved = readPositions()[fileId];
    if (saved && saved.page > 0 && saved.page < pages.length) {
        currentPage = saved.page;
        pages[saved.page].el.scrollIntoView({ block: 'start' });
    }
    updateCurrentPage();
}

// ─── Public API ─────────────────────────────────────────────────────

function teardown() {
    token++;                                   // cancels any load / render in flight
    clearTimeout(saveTimer);
    if (currentFileId && pages.length) savePosition(currentFileId, currentPage);
    if (observer) { observer.disconnect(); observer = null; }
    const body = $('readerBody');
    if (body && scrollHandler) body.removeEventListener('scroll', scrollHandler);
    scrollHandler = null;
    pages.forEach((_, i) => releasePage(i));
    pages = [];
    queue = [];
    active = 0;
    currentPage = 0;
    if (pdfDoc) { try { pdfDoc.destroy(); } catch {} pdfDoc = null; }
}

/**
 * @param {{title:string, fileId:string, load:(ctx:{onProgress:Function})=>Promise<{type:'pdf'|'text', content:ArrayBuffer|string}>}} req
 */
export async function openReader(req) {
    ensureExtras();
    teardown();
    const myToken = token;                     // teardown() bumped it
    lastRequest = req;
    currentFileId = req.fileId;

    $('readerTitle').textContent = req.title;
    $('readerModal').classList.add('active');
    $('readerBody').scrollTop = 0;
    showLoading();
    setProgress(5, 'Initialising…');

    try {
        const result = await req.load({
            onProgress: (percent, message) => { if (myToken === token) setProgress(percent, message); }
        });
        if (myToken !== token) return;

        if (result.type === 'text') {
            showContent();
            const pre = document.createElement('pre');
            pre.textContent = result.content;
            $('readerContent').appendChild(pre);
        } else {
            await renderPdf(result.content, myToken, req.fileId);
        }
    } catch (err) {
        if (myToken === token) showError(err);
    }
}

export function closeReader() {
    teardown();
    currentFileId = null;
    const modal = $('readerModal');
    if (modal) modal.classList.remove('active');
    const content = $('readerContent');
    if (content) content.replaceChildren();
}

/** Wire close button, backdrop click and Escape. Call once. */
export function initReader() {
    ensureExtras();
    $('readerClose')?.addEventListener('click', closeReader);
    $('readerModal')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeReader(); });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && $('readerModal')?.classList.contains('active')) closeReader();
    });
}
