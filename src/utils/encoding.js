/**
 * Encoding utilities for subtitle files
 * Detect and convert encodings to UTF-8, including Windows-1256 Arabic & double-encoded UTF-8 mojibake repair.
 */

const chardet = require('chardet');
const iconv = require('iconv-lite');

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/g;
const MOJIBAKE_AR_RE = /(?:[ØÙ][\u0080-\u00FF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013-\u2026\u2030\u2039\u203A\u20AC\u2122]){4,}/;

// Core Windows-1256 Arabic letter byte positions (ء..ي)
const WIN1256_AR_LETTERS = new Set([
    0xC1, 0xC2, 0xC3, 0xC4, 0xC5, 0xC6, 0xC7, 0xC8, 0xC9, 0xCA,
    0xCB, 0xCC, 0xCD, 0xCE, 0xCF, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4,
    0xD5, 0xD6, 0xD8, 0xD9, 0xDA, 0xDD, 0xDE, 0xDF, 0xE1, 0xE3,
    0xE4, 0xE5, 0xE6, 0xEC, 0xED
]);

/**
 * Check if buffer is 100% valid UTF-8 with real multi-byte sequences (so chardet never corrupts UTF-8 into Latin-1).
 */
function checkValidMultibyteUtf8(buf) {
    let i = 0;
    let multibyteCount = 0;
    const len = buf.length;
    while (i < len) {
        const b = buf[i];
        if (b < 0x80) { i++; continue; }
        let extra = 0;
        if ((b & 0xE0) === 0xC0) {
            if (b < 0xC2) return { valid: false, multibyteCount: 0 };
            extra = 1;
        } else if ((b & 0xF0) === 0xE0) {
            extra = 2;
        } else if ((b & 0xF8) === 0xF0) {
            if (b > 0xF4) return { valid: false, multibyteCount: 0 };
            extra = 3;
        } else {
            return { valid: false, multibyteCount: 0 };
        }
        if (i + extra >= len) return { valid: false, multibyteCount: 0 };
        for (let k = 1; k <= extra; k++) {
            if ((buf[i + k] & 0xC0) !== 0x80) return { valid: false, multibyteCount: 0 };
        }
        multibyteCount++;
        i += extra + 1;
    }
    return { valid: true, multibyteCount };
}

/**
 * Detect Windows-1256 Arabic bytes when chardet misidentifies them as windows-1252 / ISO-8859-1 / windows-1250.
 * Checks the unmistakable Arabic "ال" (0xC7 0xE1) & "لا" (0xE1 0xC7) bigrams plus Arabic letter density.
 */
function looksLikeWindows1256Arabic(buf) {
    let highBytes = 0;
    let arLetters = 0;
    let alBigrams = 0;

    for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (b < 0x80) continue;
        highBytes++;
        if (WIN1256_AR_LETTERS.has(b)) arLetters++;
        if (i + 1 < buf.length) {
            const n = buf[i + 1];
            if ((b === 0xC7 && n === 0xE1) || (b === 0xE1 && n === 0xC7)) {
                alBigrams++;
            }
        }
    }
    if (highBytes < 10) return false;
    const ratio = arLetters / highBytes;
    return (alBigrams >= 3 && ratio >= 0.60) || (alBigrams >= 1 && ratio >= 0.78);
}

/**
 * Repair UTF-8 Arabic text that was previously saved/served after being misread as Windows-1252/Latin-1 ("Ø§Ù„..."),
 * or Windows-1256 Arabic bytes misdecoded as Latin-1/Windows-1252 into UTF-8 ("ÊãøÊ ÇáÊÑÌãÉ...").
 */
function repairArabicMojibake(text) {
    if (!text || ARABIC_CHAR_RE.test(text)) {
        ARABIC_CHAR_RE.lastIndex = 0;
        return text;
    }
    if (MOJIBAKE_AR_RE.test(text)) {
        try {
            const rawBytes = iconv.encode(text, 'windows-1252');
            const candidate = rawBytes.toString('utf-8');
            const arMatches = candidate.match(ARABIC_CHAR_RE);
            const badCount = (candidate.match(/\uFFFD/g) || []).length;
            if (arMatches && arMatches.length >= 6 && badCount <= Math.max(2, Math.floor(arMatches.length * 0.05))) {
                return candidate;
            }
        } catch (_) {}
    }
    // Windows-1256 Arabic misread as ISO-8859-1/Windows-1252 (e.g. "ÇáÊÑÌãÉ")
    const latinHigh = text.match(/[\u00C0-\u00FF]/g);
    if (latinHigh && latinHigh.length >= 12) {
        try {
            const rawBytes = iconv.encode(text, 'windows-1252');
            if (looksLikeWindows1256Arabic(rawBytes)) {
                const candidate = iconv.decode(rawBytes, 'windows-1256');
                const arMatches = candidate.match(ARABIC_CHAR_RE);
                const badCount = (candidate.match(/\uFFFD/g) || []).length;
                if (arMatches && arMatches.length >= 12 && badCount <= 2) {
                    return candidate;
                }
            }
        } catch (_) {}
    }
    return text;
}

/**
 * Detect encoding of a buffer and convert to UTF-8 string
 */
function bufferToUtf8(buffer) {
    if (!buffer || buffer.length === 0) return '';

    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return repairArabicMojibake(buffer.toString('utf-8').slice(1));
    }
    if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
        return repairArabicMojibake(iconv.decode(buffer, 'utf-16le'));
    }
    if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
        return repairArabicMojibake(iconv.decode(buffer, 'utf-16be'));
    }

    // Never corrupt an already strictly-valid UTF-8 file!
    const utf8Check = checkValidMultibyteUtf8(buffer);
    if (utf8Check.valid) {
        return repairArabicMojibake(buffer.toString('utf-8'));
    }

    // Check unmistakable Windows-1256 Arabic byte patterns before falling back to Latin/Slavic guesses
    if (looksLikeWindows1256Arabic(buffer)) {
        return iconv.decode(buffer, 'windows-1256');
    }

    const detected = chardet.detect(buffer);
    if (!detected) {
        return iconv.decode(buffer, 'windows-1252');
    }
    const resolvedEncoding = resolveAmbiguousEncoding(buffer, detected);

    const encodingMap = {
        'ISO-8859-1': 'iso-8859-1',
        'ISO-8859-2': 'iso-8859-2',
        'ISO-8859-6': 'iso-8859-6',
        'ISO-8859-9': 'iso-8859-9',
        'ISO-8859-15': 'iso-8859-15',
        'ISO-8859-16': 'iso-8859-16',
        'windows-1250': 'windows-1250',
        'windows-1251': 'windows-1251',
        'windows-1252': 'windows-1252',
        'windows-1253': 'windows-1253',
        'windows-1254': 'windows-1254',
        'windows-1255': 'windows-1255',
        'windows-1256': 'windows-1256',
        'UTF-8': 'utf-8',
        'ascii': 'utf-8',
        'Big5': 'big5',
        'GB2312': 'gb2312',
        'GBK': 'gbk',
        'GB18030': 'gb18030',
        'EUC-KR': 'euc-kr',
        'Shift_JIS': 'shift-jis',
        'EUC-JP': 'euc-jp',
        'ISO-2022-JP': 'iso-2022-jp',
        'KOI8-R': 'koi8-r',
        'KOI8-U': 'koi8-u',
        'TIS-620': 'tis-620'
    };

    const normalizedEncoding = encodingMap[resolvedEncoding] || resolvedEncoding.toLowerCase();
    if (!iconv.encodingExists(normalizedEncoding)) {
        return iconv.decode(buffer, 'windows-1252');
    }
    return repairArabicMojibake(iconv.decode(buffer, normalizedEncoding));
}

function resolveAmbiguousEncoding(buffer, detected) {
    if (detected !== 'windows-1252') return detected;
    let hasSlavicMarkers = false;
    let hasDifferentiatingBytes = false;
    for (let i = 0; i < buffer.length; i++) {
        const b = buffer[i];
        if (b === 0x8A || b === 0x9A || b === 0x8E || b === 0x9E) hasSlavicMarkers = true;
        if (b === 0xC8 || b === 0xE8 || b === 0xC6 || b === 0xE6 || b === 0xD0 || b === 0xF0 || b === 0xD8 || b === 0xF8) {
            hasDifferentiatingBytes = true;
        }
        if (hasSlavicMarkers && hasDifferentiatingBytes) return 'windows-1250';
    }
    return detected;
}

function bufferToUtf8WithInfo(buffer) {
    const detected = chardet.detect(buffer) || 'unknown';
    const content = bufferToUtf8(buffer);
    return { content, detectedEncoding: detected };
}

module.exports = {
    bufferToUtf8,
    bufferToUtf8WithInfo,
    repairArabicMojibake,
    looksLikeWindows1256Arabic
};
