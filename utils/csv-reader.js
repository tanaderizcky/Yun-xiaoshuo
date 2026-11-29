// ================================================================
// CSV READER – All CSV parsing logic
// ================================================================
import { normalizeForMatching } from './string.js';

function detectDelimiter(firstLine) {
    const counts = { ',': 0, ';': 0, '\t': 0 };
    for (const ch of firstLine) {
        if (ch in counts) counts[ch]++;
    }
    let best = ';';
    let max = 0;
    for (const [delim, count] of Object.entries(counts)) {
        if (count > max) { max = count; best = delim; }
    }
    return best;
}

function parseCSV(csvText, delimiter = ';') {
    const rows = [];
    let currentRow = [], currentField = '', insideQuotes = false, i = 0;
    const len = csvText.length;

    csvText = csvText.replace(/^\uFEFF+/, '');

    while (i < len) {
        const char = csvText[i], nextChar = i + 1 < len ? csvText[i + 1] : '';

        if (insideQuotes) {
            if (char === '"' && nextChar === '"') {
                currentField += '"';
                i += 2;
            } else if (char === '"') {
                insideQuotes = false;
                i++;
            } else {
                currentField += char;
                i++;
            }
        } else {
            if (char === '"') {
                if (nextChar === '"') {
                    currentField += '"';
                    i += 2;
                    continue;
                }
                insideQuotes = true;
                i++;
            } else if (char === delimiter) {
                currentRow.push(currentField.trim());
                currentField = '';
                i++;
            } else if (char === '\r' || char === '\n') {
                if (currentField || currentRow.length > 0) {
                    currentRow.push(currentField.trim());
                    if (currentRow.some(f => f.length > 0)) rows.push(currentRow);
                    currentRow = [];
                    currentField = '';
                }
                if (char === '\r' && nextChar === '\n') i += 2;
                else i++;
            } else {
                currentField += char;
                i++;
            }
        }
    }
    if (currentField || currentRow.length > 0) {
        currentRow.push(currentField.trim());
        if (currentRow.some(f => f.length > 0)) rows.push(currentRow);
    }

    if (rows.length > 1) {
        const firstRow = rows[0];
        const firstCell = firstRow[0] || '';
        if (firstCell.toLowerCase().includes('column1') ||
            (firstRow.length === 6 && firstCell === 'Column1')) {
            console.log('📄 Detected placeholder headers, using second row as headers');
            const headers = rows[1];
            const dataRows = rows.slice(2);
            return { headers, rows: dataRows };
        }
    }

    if (rows.length === 0) {
        return { headers: [], rows: [] };
    }

    const headers = rows[0];
    const dataRows = rows.slice(1);
    return { headers, rows: dataRows };
}

function findHeaderIndex(headers, possibleNames) {
    const lowerHeaders = headers.map(h => h.toLowerCase().trim());
    for (const name of possibleNames) {
        const idx = lowerHeaders.indexOf(name.toLowerCase().trim());
        if (idx !== -1) return idx;
    }
    return -1;
}

function parseCSVToMapping(csvText, delimiter) {
    const { headers, rows } = parseCSV(csvText, delimiter);

    if (headers.length === 0 || rows.length === 0) {
        console.warn('⚠️ No headers or rows found in CSV');
        return {};
    }

    const titleIdx = findHeaderIndex(headers, [
        'name ( eng )', 'name eng', 'english', 'title',
        'novel name', 'book name', '书名', '作品名'
    ]);
    const authorIdx = findHeaderIndex(headers, ['author', '著者', '作者']);
    const descIdx = findHeaderIndex(headers, ['description', 'summary', 'synopsis', '简介']);
    const latinIdx = findHeaderIndex(headers, ['latin', 'romaji']);
    const nonLatinIdx = findHeaderIndex(headers, ['non-latin', 'japanese', 'kanji', '非拉丁']);
    const coverIdx = findHeaderIndex(headers, ['cover (image file)', 'cover', 'image', 'cover_url', '封面']);

    console.log(`📌 Header indices: Title=${titleIdx}, Author=${authorIdx}, Desc=${descIdx}, Latin=${latinIdx}, NonLatin=${nonLatinIdx}, Cover=${coverIdx}`);

    if (titleIdx === -1) {
        console.warn('⚠️ No title column found! Available headers:', headers);
        return {};
    }

    const map = {};
    const seenTitles = new Set();

    for (let i = 0; i < rows.length; i++) {
        const cols = rows[i];
        const englishName = cols[titleIdx]?.trim() || '';
        if (!englishName) continue;

        const normalizedKey = englishName.toLowerCase().trim();
        if (seenTitles.has(normalizedKey)) {
            console.warn(`⚠️ Duplicate entry for "${englishName}" at row ${i + 2}, skipping...`);
            continue;
        }
        seenTitles.add(normalizedKey);

        const entry = {
            englishName,
            author: cols[authorIdx]?.trim() || 'Unknown',
            description: cols[descIdx]?.trim() || '',
            latin: cols[latinIdx]?.trim() || '',
            nonLatin: cols[nonLatinIdx]?.trim() || '',
            image: cols[coverIdx]?.trim() || ''
        };

        const variants = [
            englishName,
            englishName.toLowerCase(),
            normalizeForMatching(englishName),
            englishName.replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(),
            englishName.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
        ];

        for (const key of [...new Set(variants)]) {
            if (key && typeof key === 'string' && key.length > 0) {
                map[key] = entry;
            }
        }
        if (entry.latin && entry.latin !== 'N/A') {
            const norm = normalizeForMatching(entry.latin);
            if (norm) map[norm] = entry;
        }
        if (entry.nonLatin && entry.nonLatin !== 'N/A') {
            // normalizeForMatching() strips CJK completely, so also keep the raw text
            const norm = normalizeForMatching(entry.nonLatin) || entry.nonLatin.toLowerCase().trim();
            if (norm) map[norm] = entry;
        }
    }

    console.log(`📄 Built mapping with ${Object.keys(map).length} entries (${seenTitles.size} unique titles)`);
    return map;
}

// ─── Exports ────────────────────────────────────────────────────────

if (typeof window !== 'undefined') {
    window.CSVReader = {
        parseCSV,
        parseCSVToMapping,
        detectDelimiter,
        findHeaderIndex,
        normalizeForMatching
    };
}

export {
    parseCSV,
    parseCSVToMapping,
    detectDelimiter,
    findHeaderIndex,
    normalizeForMatching
};

export default {
    parseCSV,
    parseCSVToMapping,
    detectDelimiter,
    findHeaderIndex,
    normalizeForMatching
};