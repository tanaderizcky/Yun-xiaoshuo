// ================================================================
// VOLUME PARSER – Shared between providers
// ================================================================

/**
 * Format volume number for display
 * @param {number|string} num - Volume number
 * @returns {string} Formatted number
 */
export function formatVolNumber(num) {
    if (num === undefined || num === null) return '?';
    if (Number.isInteger(num)) return num.toString();
    return num.toString();
}

/**
 * Clean volume main name (remove brackets, dashes)
 * @param {string} name - Input name
 * @returns {string} Cleaned name
 */
export function cleanVolumeMainName(name) {
    if (!name) return '';
    let cleaned = name.replace(/\[[^\]]*\]\s*/g, '');
    cleaned = cleaned.replace(/[-–—]\s*$/, '');
    cleaned = cleaned.replace(/^\s*[-–—]\s*/, '');
    return cleaned.trim();
}

/**
 * Parse volume name from filename
 * @param {string} fullTitle - Full filename without extension
 * @returns {Object} Parsed volume data
 */
export function parseVolumeName(fullTitle) {
    const title = fullTitle.replace(/\.[^.]+$/, '');
    // \b stops "Rev 2" / "Devil 3" from being read as volume numbers
    const match = title.match(/\b(Vol(?:ume)?|V)\.?\s*(\d+(?:\.\d+)?)/i);
    
    if (!match) {
        const cleaned = cleanVolumeMainName(title);
        return {
            number: 0,
            mainName: cleaned,
            fileTitle: null,
            special: null,
            displayName: cleaned
        };
    }
    
    const num = parseFloat(match[2]);
    const index = match.index;
    const before = title.substring(0, index).trim();
    let after = title.substring(index + match[0].length).trim();

    const mainName = cleanVolumeMainName(before);

    after = after.replace(/^\s*[-–—]\s*/, '');
    const parts = after.split(/\s+[-–—]\s+/).filter(p => p.length > 0);
    let fileTitle = null;
    let special = null;

    if (parts.length > 1) {
        special = parts.pop().trim();
        fileTitle = parts.join(' - ').trim();
    } else if (parts.length === 1) {
        fileTitle = parts[0].trim();
    }

    if (fileTitle === '') fileTitle = null;

    let displayName;
    if (fileTitle) {
        displayName = `Vol.${formatVolNumber(num)} | ${fileTitle}`;
    } else if (mainName) {
        displayName = `Vol.${formatVolNumber(num)} | ${mainName}`;
    } else {
        displayName = `Vol.${formatVolNumber(num)}`;
    }
    if (special) displayName += ` | ${special}`;

    return {
        number: num,
        mainName: mainName || fileTitle || `Volume ${num}`,
        fileTitle,
        special,
        displayName
    };
}

/**
 * Flatten folder tree into volumes and sections
 * @param {Object} tree - Folder tree
 * @param {Function} isValidFile - Function to check if file is valid
 * @param {Function} getFileId - Function to get file ID
 * @param {Function} getMimeType - Function to get MIME type
 * @param {Function} getModifiedTime - Function to get modified time
 * @returns {Object} { rootVolumes, sections }
 */
export function flattenSections(tree, isValidFile, getFileId, getMimeType, getModifiedTime) {
    function processNode(node) {
        const result = { rootVolumes: [], sections: [] };
        
        const validFiles = node.files.filter(isValidFile);
        validFiles.forEach(f => {
            const parsed = parseVolumeName(f.name);
            result.rootVolumes.push({
                title: parsed.mainName,
                displayName: parsed.displayName,
                number: parsed.number,
                special: parsed.special,
                fileTitle: parsed.fileTitle,
                fileId: getFileId(f),
                mimeType: getMimeType(f),
                modifiedTime: getModifiedTime(f) || null,
            });
        });
        
        for (const child of node.subfolders) {
            const childResult = processNode(child);
            if (childResult.rootVolumes.length > 0) {
                result.sections.push({
                    name: child.name,
                    volumes: childResult.rootVolumes
                });
            }
            if (childResult.sections.length > 0) {
                result.sections.push(...childResult.sections);
            }
        }
        return result;
    }
    return processNode(tree);
}

/**
 * Sort volumes by number
 * @param {Array} volumes - Volume array
 * @param {boolean} ascending - Sort order
 * @returns {Array} Sorted volumes
 */
export function sortVolumes(volumes, ascending = true) {
    return [...volumes].sort((a, b) => {
        const aHasSpecial = a.special ? 1 : 0;
        const bHasSpecial = b.special ? 1 : 0;
        if (aHasSpecial !== bHasSpecial) {
            return ascending ? aHasSpecial - bHasSpecial : bHasSpecial - aHasSpecial;
        }
        const numA = a.number || 0;
        const numB = b.number || 0;
        return ascending ? numA - numB : numB - numA;
    });
}