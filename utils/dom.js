// ================================================================
// DOM UTILITIES
// ================================================================

let toastTimer = null;

/**
 * Show toast notification
 * @param {string} msg - Message to display
 * @param {string} type - 'info', 'success', 'error'
 */
export function showToast(msg, type = 'info') {
    const el = document.getElementById('toast');
    if (!el) {
        console.warn('Toast element not found:', msg);
        return;
    }
    el.textContent = msg;
    el.className = 'toast ' + type;
    void el.offsetWidth;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}

/**
 * Get DOM element with error handling
 * @param {string} id - Element ID
 * @returns {HTMLElement|null}
 */
export function getElement(id) {
    const el = document.getElementById(id);
    if (!el) console.warn(`Element "#${id}" not found`);
    return el;
}

/**
 * Set innerHTML with escape
 * @param {HTMLElement|string} el - Element or ID
 * @param {string} html - HTML content
 */
export function setSafeHTML(el, html) {
    const element = typeof el === 'string' ? getElement(el) : el;
    if (element) element.innerHTML = html;
}

/**
 * Update drive UI status
 * @param {boolean} connected - Connection status
 * @param {string} providerName - Provider name
 */
export function updateDriveUI(connected, providerName = 'Drive') {
    const statusEl = getElement('driveStatus');
    const btn = getElement('driveConnectBtn');
    
    if (statusEl) {
        statusEl.textContent = connected ? 'Connected ✅' : `Connect ${providerName}`;
    }
    if (btn) {
        btn.style.borderColor = connected ? '#4ade80' : '';
        btn.disabled = false;
    }
}

/**
 * Get current page name
 * @returns {string} Page filename
 */
export function getCurrentPage() {
    return window.location.pathname.split('/').pop() || 'index.html';
}

/**
 * Check if we're on a specific page
 * @param {string} page - Page filename
 * @returns {boolean}
 */
export function isPage(page) {
    return getCurrentPage() === page;
}