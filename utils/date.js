// ================================================================
// DATE UTILITIES
// ================================================================

/**
 * Format a date string to locale date
 * @param {string} dateStr - ISO date string
 * @returns {string} Formatted date (e.g., "Jan 15, 2024")
 */
export function formatDate(dateStr) {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return 'Invalid date';
    return d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    });
}

/**
 * Format a date for history display
 * @param {string} dateStr - ISO date string
 * @returns {string} Formatted date and time
 */
export function formatDateTime(dateStr) {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return 'Unknown';
    return d.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
}

/**
 * Get time ago string
 * @param {string} dateStr - ISO date string
 * @returns {string} Time ago (e.g., "2 hours ago")
 */
export function timeAgo(dateStr) {
    const now = Date.now();
    const then = new Date(dateStr).getTime();
    if (isNaN(then)) return 'Never';
    
    const diff = now - then;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    
    if (minutes < 1) return 'Just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days < 7) return `${days}d ago`;
    return formatDate(dateStr);
}