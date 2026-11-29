// ================================================================
// STRING UTILITIES
// ================================================================

/**
 * Normalize a string for matching (lowercase, remove special chars)
 * @param {string} str - Input string
 * @returns {string} Normalized string
 */
export function normalizeForMatching(str) {
    if (!str) return '';
    return str.toLowerCase()
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Escape HTML special characters
 * @param {string} text - Input text
 * @returns {string} Escaped HTML
 */
export function escapeHtml(text) {
    if (!text) return '';
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return String(text).replace(/[&<>"']/g, m => map[m]);
}

/**
 * Extract a Google Drive file ID from a share URL.
 * Anything that is not a Drive URL (Dropbox paths, "id:xxx", raw Drive IDs)
 * is returned untouched - it used to be mangled ("id:abc" -> "abc",
 * and "/d/" inside a Dropbox path was treated as a Drive URL).
 * @param {string} input - URL or ID
 * @returns {string} Extracted ID
 */
export function extractFileId(input) {
    if (!input) return '';
    const value = String(input).trim();
    if (/^https?:\/\//i.test(value)) {
        const m = value.match(/\/d\/([a-zA-Z0-9_-]+)/) || value.match(/[?&]id=([a-zA-Z0-9_-]+)/);
        if (m) return m[1];
    }
    return value;
}

/**
 * Strip parenthetical content from title
 * @param {string} title - Input title
 * @returns {string} Cleaned title
 */
export function stripParenthetical(title) {
    if (!title) return title;
    return title.replace(/\s*[\(\[].*[\)\]]\s*$/, '').trim();
}

/**
 * Generate a unique ID
 * @returns {string} Unique ID
 */
export function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 6);
}

/**
 * Matching key that also works for CJK titles
 * (normalizeForMatching() strips everything that is not a-z0-9).
 * @param {string} str
 * @returns {string}
 */
export function matchKey(str) {
    if (!str) return '';
    return normalizeForMatching(str) || String(str).toLowerCase().trim();
}

/**
 * 53-bit string hash (cyrb53) - tiny, fast and collision-safe for a library.
 */
function hash53(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Deterministic novel ID derived from the title.
 * Random IDs used to change after every cache reset, which orphaned the
 * whole reading history. A title-derived ID survives re-imports.
 * @param {string} title
 * @returns {string}
 */
export function stableNovelId(title) {
    return 'n_' + hash53(String(title || '').toLowerCase().trim()).toString(36);
}