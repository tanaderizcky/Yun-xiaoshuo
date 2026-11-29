// ================================================================
// CONFIG – API keys & scopes (DO NOT COMMIT)
// ================================================================

export const CONFIG = {
    // ─── Cloud Providers ────────────────────────────────────────────
    providers: {
        google: {
            enabled: true,
            clientId: '855351743150-catri9qskphur736modkajoo76h93kbb.apps.googleusercontent.com',
            discoveryDoc: 'https://www.googleapis.com/discovery/v1/apis/drive/v3/rest',
            scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
            rootPath: 'File/PDF/Novel',
            coverPath: 'File/PDF/Novel_Cover',
            icon: 'fa-google',
            color: '#4285f4',
            label: 'Google Drive'
        },
        dropbox: {
            enabled: true,
            appKey: 'hran745inzzfm3h',
            // Optional. Must exactly match a Redirect URI registered in the Dropbox
            // app console. Leave empty to use the current page's URL (old behaviour),
            // but then you must register index.html, detail.html AND history.html.
            redirectUri: '',
            rootPath: '/File/PDF/Novel',
            coverPath: '/File/PDF/Novel_Cover',
            icon: 'fa-dropbox',
            color: '#0061ff',
            label: 'Dropbox'
        },
        onedrive: {
            enabled: false,          // set to true after adding your clientId
            clientId: '',            // Azure "Application (client) ID" – see top of storage/providers/onedrive.js
            // Optional. Must exactly match a Redirect URI registered as "Single-page application".
            redirectUri: '',
            rootPath: '/Novels',
            coverPath: '/Novel_Covers',
            icon: 'fa-microsoft',
            color: '#00a4ef',
            label: 'OneDrive'
        }
    },

    // ─── CSV source ────────────────────────────────────────────────
    // 'auto'    - Try: provider → URL → embedded → fallback
    // 'same'    - Use the same provider as novels
    // 'google'  - Always use Google Drive for CSV
    // 'dropbox' - Always use Dropbox for CSV
    // 'url'     - Load from a URL (set csvUrl below)
    // 'embedded' - CSV is hardcoded in config (set csvEmbedded below)
    csvSource: 'auto',
    csvUrl: 'https://drive.google.com/uc?export=download&id=1z68FFZ0lTfkvZ7sXA1kwZKdz0LgNOllO',
    csvEmbedded: '',
    
    // ─── Performance & caching ────────────────────────────────────
    loadCsv: true,
    csvCacheTtl: 3600000,
    // Automatic background sync on page load is skipped if the last sync is
    // newer than this (Sync All / Refresh always sync). 10 minutes.
    syncIntervalMs: 600000,
    csvFileName: 'cover_mapping.csv',
    appVersion: '2.6.0',
};

export const CONSTANTS = {
    DEFAULT_COVER: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='280' viewBox='0 0 200 280'%3E%3Crect width='200' height='280' fill='%23232937'/%3E%3Ctext x='100' y='140' font-family='Arial' font-size='80' fill='%239aa3b8' text-anchor='middle' dy='.3em'%3E📖%3C/text%3E%3C/svg%3E",
    MAX_VOLUMES_TO_SHOW: 3,
    SEARCH_DEBOUNCE_MS: 300,
    MAX_READING_CARDS: 7,
    DESCRIPTION_MAX_CHARS: 200,
};

