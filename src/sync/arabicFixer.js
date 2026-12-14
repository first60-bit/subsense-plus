'use strict';

/**
 * Arabic RTL subtitle fixer.
 *
 * Fixes common display issues with Arabic subtitles in media players:
 *   - Reversed brackets/parentheses: )مرحبا( → (مرحبا)
 *   - Question marks at wrong position
 *   - Person name tags like <i>أحمد:</i> breaking layout
 *   - Mixed LTR/RTL text (English words inside Arabic sentences)
 *
 * Uses Unicode BiDi control characters:
 *   RLE (U+202B) - Right-to-Left Embedding
 *   PDF (U+202C) - Pop Directional Format  
 *   RLM (U+200F) - Right-to-Left Mark
 */

const RLE = '\u202b';  // Right-to-Left Embedding
const PDF = '\u202c';  // Pop Directional Format
const RLM = '\u200f';  // Right-to-Left Mark
const LRM = '\u200e';  // Left-to-Right Mark

// Arabic Unicode ranges
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const BIDI_MARKS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// Alef-maqsura stems & dangling prepositions adapted from 0-nj/SubSyncer (MIT License)
const MAQSURA_STEMS = new Set((
    'على إلى حتى متى لدى سوى مستوى معنى مستشفى أعلى أدنى أقصى أقوى أولى أخرى كبرى صغرى فتى موسيقى ' +
    'ليلى منى هدى سلمى بقى مضى أتى رأى مشى جرى لقى سعى ألقى أبقى أنثى ذكرى شكوى فوضى مبنى منتهى أذى هوى عسى أمسى أضحى'
).split(' ').map(w => w.slice(0, -1)));

const DANGLING_BREAK_WORDS = new Set((
    'في على من الى عن مع حتى منذ عند بين لدى نحو ضد بعد قبل فوق تحت امام خلف دون بلا حول عبر لا لم لن ان قد لقد سوف لكن ' +
    'لكي كي او ثم و ف بل هل اذا لو لان كان عندما حين بينما كما مثل يا الذي التي الذين هذا هذه ذلك تلك هؤلاء كل بعض غير ليس ما'
).split(' '));

/**
 * Normalize Persian/Urdu keyboard variants (ک -> ك, ی -> ي/ى, ۰-۹ -> 0-9)
 * that occasionally appear in Arabic subtitles or LLM outputs.
 */
function fixPersianLetters(text) {
    if (!text || !/[کی۰-۹]/.test(text)) return text;
    return String(text)
        .replace(/ک/g, 'ك')
        .replace(/([\u0621-\u064Aی]*)ی(?![\u0621-\u064Aی\u064B-\u065F])/g, (_all, stem) => {
            const normStem = String(stem || '').replace(/ی/g, 'ي');
            return stem + (MAQSURA_STEMS.has(normStem) ? 'ى' : 'ي');
        })
        .replace(/ی/g, 'ي')
        .replace(/[۰-۹]/g, d => String.fromCharCode(d.charCodeAt(0) - 0x06f0 + 0x0660));
}

function foldForBreakCheck(word) {
    return String(word || '')
        .replace(/[\u064B-\u065F\u0670]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/[^ء-ي0-9٠-٩]/g, '');
}

/**
 * Split an overly long single-line Arabic cue (> 42 visible chars) into two balanced lines,
 * preferring the bottom line slightly longer and avoiding breaks after prepositions/numbers.
 */
function balanceArabicLines(text, maxLine = 42) {
    if (!text || typeof text !== 'string') return text;
    const lines = text.split('\n');
    const visibleLen = (s) => s.replace(/<[^<>]*>|\{[^{}]*\}/g, '').length;
    if (lines.every(line => visibleLen(line) <= maxLine) || lines.length > 2 || /[<{]/.test(text)) return text;
    if (lines.length === 2 && lines.every(line => /^\s*[-–—]/.test(line))) return text;

    const words = lines.join(' ').split(/\s+/).filter(Boolean);
    if (words.length < 2) return text;
    const total = words.join(' ').length;
    if (total <= maxLine) return text;

    let best = -1;
    let bestScore = Infinity;
    for (let i = 1; i < words.length; i++) {
        const top = words.slice(0, i).join(' ');
        const bottom = words.slice(i).join(' ');
        const last = foldForBreakCheck(words[i - 1]);
        let score = Math.abs(bottom.length - top.length) + (top.length > bottom.length ? 4 : 0);
        if (DANGLING_BREAK_WORDS.has(last)) score += 100;
        if (/^[0-9٠-٩]+$/.test(last)) score += 100;
        if (Math.max(top.length, bottom.length) > maxLine) {
            score += 50 + Math.max(top.length, bottom.length) - maxLine;
        }
        if (score < bestScore) {
            bestScore = score;
            best = i;
        }
    }
    if (best < 0) return text;
    return words.slice(0, best).join(' ') + '\n' + words.slice(best).join(' ');
}

/**
 * Check if a line contains Arabic characters
 */
function hasArabic(text) {
    return ARABIC_RE.test(text);
}

/**
 * Check if line is purely LTR (English/numbers/symbols only)
 */
function isPurelyLTR(text) {
    return /^[A-Za-z0-9\s\[\](){}<>\/\-:;,.'""!?@#$%^&*+=~`|\\_ ♪♫•…—–\u200e\u200f\u202a-\u202e]*$/.test(text);
}

/**
 * Fix a single subtitle text line for Arabic RTL display
 */
function cleanCorruptedBidiQmarks(text, hasBidiCorruption = false, fileUsesArabicQmark = false) {
    if (!text || !text.includes('?') || !ARABIC_RE.test(text)) return text;
    // When a file has confirmed ANSI-corrupted BiDi '?' marks AND uses real Arabic '؟' for questions,
    // every ASCII '?' inside Arabic lines is a corrupted U+200E/U+200F/U+202B/U+202C control char.
    if (hasBidiCorruption && fileUsesArabicQmark) {
        return text.replace(/\?/g, '').replace(/ {2,}/g, ' ').trim();
    }
    let s = text;
    // 1. Classic Windows-1256 ANSI corruption of RLE/PDF/RLM markers: "جميعاً? ?متوترون" -> "جميعاً متوترون"
    s = s.replace(/([\u0600-\u06FF\u064B-\u065F])\?\s+\?([\u0600-\u06FF])/g, '$1 $2');
    // 2. Leading or pre-word corrupted RLE: "?انظر" or "لكي ?اصبح" -> "انظر" / "لكي اصبح"
    s = s.replace(/(^|[\s(\["«—–-])\?+(?=[\u0600-\u06FF])/g, '$1');
    // 3. Repeated ASCII "??" sandwiched between Arabic words
    s = s.replace(/([\u0600-\u06FF\u064B-\u065F])\?{2,}(?=\s*[\u0600-\u06FF])/g, '$1 ');
    // 4. When the subtitle file has confirmed BiDi '?' corruption (or uses genuine Arabic '؟'),
    //    remove single stray ASCII '?' immediately followed by more Arabic words
    if (hasBidiCorruption) {
        s = s.replace(/([\u0600-\u06FF\u064B-\u065F])\?(?=\s+[\u0600-\u06FF])/g, '$1');
        s = s.replace(/([\u0600-\u06FF\u064B-\u065F])\?(?=[،.!؟:])/g, '$1');
    }
    return s.replace(/ {2,}/g, ' ').trim();
}

function fixArabicLine(line, hasBidiCorruption = false, fileUsesArabicQmark = false) {
    if (!line || !line.trim()) return line;

    let cleaned = fixPersianLetters(line
        .replace(/\{\\i1\}/gi, '<i>')
        .replace(/\{\\i0\}/gi, '</i>')
        .replace(/\{\\[^}\n]{1,80}\}/g, '')
        .replace(BIDI_MARKS_RE, '')
        .replace(/[\uFB50-\uFDFF\uFE70-\uFEFF]/g, (ch) => ch.normalize('NFKC'))
        .trim());
    if (!cleaned) return '';

    if (cleaned.includes('?') && hasArabic(cleaned)) {
        cleaned = cleanCorruptedBidiQmarks(cleaned, hasBidiCorruption, fileUsesArabicQmark);
    }

    // Skip lines that are purely LTR (English, music tags, etc.)
    if (isPurelyLTR(cleaned)) return cleaned;

    // Skip if no Arabic characters at all
    if (!hasArabic(cleaned)) return cleaned;

    // Handle HTML italic tags: preserve <i> and </i> wrapping
    let prefix = '';
    let suffix = '';
    const italicMatch = cleaned.match(/^(<i>)(.*?)(<\/i>)$/i);
    if (italicMatch) {
        prefix = italicMatch[1];
        cleaned = italicMatch[2];
        suffix = italicMatch[3];
    } else {
        // Check for opening/closing tags separately
        if (cleaned.startsWith('<i>')) { prefix = '<i>'; cleaned = cleaned.slice(3); }
        if (cleaned.endsWith('</i>')) { suffix = '</i>'; cleaned = cleaned.slice(0, -4); }
    }

    // Strip font/color tags but preserve them
    const fontMatch = cleaned.match(/^(<font[^>]*>)(.*?)(<\/font>)$/i);
    if (fontMatch) {
        prefix += fontMatch[1];
        cleaned = fontMatch[2];
        suffix = fontMatch[3] + suffix;
    }

    cleaned = cleaned.trim();
    if (!cleaned) return prefix + suffix;

    // Handle person name prefix: "أحمد:" or "- أحمد:"
    let namePrefix = '';
    const nameMatch = cleaned.match(/^(-\s*)?([^:]{1,25}:)\s*/);
    if (nameMatch && hasArabic(nameMatch[2])) {
        namePrefix = RLE + (nameMatch[1] || '') + nameMatch[2] + PDF + ' ';
        cleaned = cleaned.slice(nameMatch[0].length);
        if (!cleaned) return prefix + namePrefix.trim() + suffix;
    }

    // Handle leading dash/hyphen for dialogue
    let dialogDash = '';
    const dashMatch = cleaned.match(/^(-\s+)/);
    if (dashMatch && !namePrefix) {
        dialogDash = dashMatch[1];
        cleaned = cleaned.slice(dashMatch[0].length);
    }

    // Wrap the Arabic text in RLE...PDF with trailing RLM
    // RLM after PDF ensures brackets and punctuation anchor correctly
    const fixed = prefix + dialogDash + namePrefix + RLE + cleaned + PDF + RLM + suffix;

    return fixed;
}

/**
 * Fix Arabic RTL issues in an entire SRT/VTT subtitle content string.
 * Only processes lines that contain Arabic text; leaves timestamps and
 * pure-English lines untouched.
 */
function fixArabicSubtitle(content) {
    if (!content || !hasArabic(content)) return content;

    const fileUsesArabicQmark = content.includes('؟');
    const hasBidiCorruption = /[\u0600-\u06FF\u064B-\u065F]\?\s+\?[\u0600-\u06FF]|(?:^|\s)\?[\u0600-\u06FF]/.test(content)
        || (fileUsesArabicQmark && /[\u0600-\u06FF]\?\s+[\u0600-\u06FF]/.test(content));

    const lines = content.split('\n');
    const result = [];
    // Timestamp patterns for SRT and VTT
    const tsRe = /^\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/;
    const indexRe = /^\d+\s*$/;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, '');

        // Preserve: empty lines, sequence numbers, timestamps, WEBVTT header, NOTE, STYLE
        if (!line.trim() ||
            indexRe.test(line.trim()) ||
            tsRe.test(line.trim()) ||
            line.startsWith('WEBVTT') ||
            line.startsWith('NOTE') ||
            line.startsWith('STYLE') ||
            line.startsWith('::cue')) {
            result.push(line);
            continue;
        }

        // Fix Arabic text line
        result.push(fixArabicLine(line, hasBidiCorruption, fileUsesArabicQmark));
    }

    return result.join('\n');
}

module.exports = { fixArabicSubtitle, fixArabicLine, hasArabic, fixPersianLetters, balanceArabicLines };
