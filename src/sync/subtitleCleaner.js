'use strict';

const { parseSubtitleBlocks, rebuildSubtitleBlocks } = require('./aiTranslator');

const SPAM_AD_PATTERNS = [
    /\bosdb\.link\b/i,
    /\bopensubtitles\.(?:org|com)\b/i,
    /\bsubscene\.com\b/i,
    /\byify[- ]?subtitles?\b/i,
    /\bpodnapisi\.net\b/i,
    /\baddic7ed\.com\b/i,
    /\badvertise your product\b/i,
    /\bsupport us and become vip\b/i,
    /\bwatch online movies\b/i,
    /\bdownload subtitles from\b/i,
    /\bsynced and corrected by\b.*\b(?:opensubtitles|addic7ed|subscene)\b/i,
    /[أا]دعمنا\s+و[أا]صبح\s+عضو(?:اً)?\s+مميز/i,
    /ل(?:ل)?إزالة\s+جميع\s+الإعلانات/i,
    /%?url%.*الإعلانات/i,
    /\btryray\.app\b/i,
    /\b(?:subdl|subsource|subf2m|yts-subs)\.(?:com|net|org|co)\b/i,
    /\bpress\s+play\.\s*subtitles?\s+appear/i,
    /اضغط\s+تشغيل\.\s*تظهر\s+الترجمات/i,
    /أكثر\s+من\s+200\s+لغة.*تطبيق\s+واحد/i,
    /تقييم\s+الترجمة\s+في/i
];

function isSpamCue(text) {
    if (!text) return false;
    const plain = String(text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain || plain.length > 260) return false;
    return SPAM_AD_PATTERNS.some((re) => re.test(plain));
}

/**
 * Remove promotional/spam watermark cues (osdb.link, opensubtitles.org banners, etc.)
 * from SRT/VTT subtitles while preserving cue numbering cleanly.
 */
function cleanSubtitleAds(content, format = 'srt') {
    if (!content || typeof content !== 'string') return content;
    const parsed = parseSubtitleBlocks(content, format);
    if (!parsed.cues || parsed.cues.length <= 10) return content;

    const filtered = parsed.cues.filter((c) => !isSpamCue(c.text));
    if (filtered.length === parsed.cues.length || filtered.length < 5) {
        return content;
    }

    const reindexed = filtered.map((c, idx) => ({
        ...c,
        id: idx + 1,
        prefix: format === 'vtt' ? c.prefix : [String(idx + 1)]
    }));

    return rebuildSubtitleBlocks({ headerBlocks: parsed.headerBlocks, cues: reindexed }, new Map(), format);
}

// Standalone SDH/HI sound-effect & actor-action keywords (Arabic + English)
// NOTE: Intentionally NEVER strips inline Arabic character/place names like "لـ(دانيال)" or "(نيويورك)".
const STANDALONE_SDH_PARENS_RE = /^\s*(?:<i>)?\s*\([^()]{1,90}\)\s*(?:<\/i>)?\s*$/i;
const SDH_SOUND_KEYWORDS_RE = /(?:موسيقى|أغنية|غناء|ضحك|يضحك|تضحك|يضحكون|تنهد|يتنهد|تتنهد|صراخ|يصرخ|تصرخ|بكاء|يبكي|تبكي|سعال|يسعل|طرق|قرع|جرس|رنين|هاتف|تمتمة|همس|يهمس|تهمس|صفير|تصفيق|مؤثر|صوت\s|هدير|أنين|شهقة|نباح|زئير|انفجار|إطلاق\s*نار|خطوات|باب\s|محرك|سكون|صمت|music|song|singing|playing|laugh|chuckle|giggle|sigh|groan|scream|crying|sob|cough|sneeze|knock|bell|ringing|phone|murmur|whisper|whistle|applause|cheer|clapping|footsteps|door\s|engine|bark|pant|gasp|snicker|scoff|thunder|siren)/i;

function stripStrayAssCodes(str) {
    if (!str || !str.includes('{\\')) return str;
    return str
        .replace(/\{\\i1\}/gi, '<i>')
        .replace(/\{\\i0\}/gi, '</i>')
        .replace(/\{\\[^}\n]{1,80}\}/g, '');
}

function cleanHumanSdhLine(rawText) {
    if (!rawText) return '';
    let s = stripStrayAssCodes(String(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
    // Strip bracketed [...] sound effects (e.g. [موسيقى], [sighs]), while unwrapping Arabic names like [بيتي]
    s = s.replace(/\[([^\]]{1,90})\]/g, (full, inner) => {
        const trimmed = String(inner || '').trim();
        if (!trimmed || !/[\u0600-\u06FF]/.test(trimmed) || SDH_SOUND_KEYWORDS_RE.test(trimmed)) {
            return '';
        }
        return trimmed;
    });
    const lines = s.split('\n').map((line) => {
        let l = line.trim();
        if (!l) return '';
        // Drop pure music-note lines
        if (/[♪♫♬♩]/.test(l)) return '';
        // Drop standalone parenthetical SDH descriptions matching sound/action keywords
        if (STANDALONE_SDH_PARENS_RE.test(l) && SDH_SOUND_KEYWORDS_RE.test(l)) return '';
        // Strip ALL-CAPS English SDH speaker prefixes at line start (e.g. "MAN 1:", "SARAH:", "NARRATOR:")
        l = l.replace(/^(-\s*)?(?:<i>)?\s*[A-Z][A-Z0-9 .'-]{1,22}:\s*/g, (_, dash) => (dash || ''));
        // Clean empty italic tags or dangling hyphens left behind
        l = l.replace(/<\/?i>\s*<\/?i>/gi, '').replace(/^<i>\s*<\/i>$/i, '');
        l = l.replace(/^[-–—\s]+$/, '').replace(/\s{2,}/g, ' ').trim();
        return l;
    }).filter(Boolean);
    return lines.join('\n').trim();
}

/**
 * Safely strip SDH/HI sound-effect and music cues from human Arabic/English subtitles
 * while preserving Arabic proper names inside parentheses such as "لـ(دانيال)".
 */
function cleanHumanSdh(content, format = 'srt') {
    if (!content || typeof content !== 'string') return content;
    if (format !== 'srt' && format !== 'vtt') return content;
    const parsed = parseSubtitleBlocks(content, format);
    if (!parsed.cues || parsed.cues.length <= 10) return content;

    const cleaned = [];
    let changed = false;
    for (const c of parsed.cues) {
        const nextText = cleanHumanSdhLine(c.text);
        if (nextText !== c.text) changed = true;
        if (!nextText) {
            changed = true;
            continue;
        }
        cleaned.push({
            ...c,
            id: cleaned.length + 1,
            prefix: format === 'vtt' ? c.prefix : [String(cleaned.length + 1)],
            text: nextText
        });
    }

    if (!changed || cleaned.length < Math.max(5, Math.floor(parsed.cues.length * 0.5))) {
        return content;
    }
    return rebuildSubtitleBlocks({ headerBlocks: parsed.headerBlocks, cues: cleaned }, new Map(), format);
}

const EASTERN_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

function convertDigitsInArabicLine(line) {
    if (!line || !/[\u0600-\u06FF]/.test(line) || !/[0-9]/.test(line)) return line;
    // Split out HTML/ASS tags so tag attributes like color="#FFD54F" or {\an8} are never altered
    return line.split(/(<[^>]+>|\{[^}]+\})/g).map((part) => {
        if (!part || part.startsWith('<') || part.startsWith('{')) return part;
        return part.replace(/[0-9]/g, (d) => EASTERN_DIGITS[d.charCodeAt(0) - 48]);
    }).join('');
}

/**
 * Convert ASCII numerals (0-9) inside Arabic dialogue lines to Eastern Arabic numerals (٠-٩)
 * without touching timestamps, cue numbers, HTML/ASS tags, or pure English lines.
 */
function convertArabicDigits(content, format = 'srt') {
    if (!content || typeof content !== 'string') return content;
    if (format !== 'srt' && format !== 'vtt') return content;
    const parsed = parseSubtitleBlocks(content, format);
    if (!parsed.cues || parsed.cues.length === 0) return content;

    const map = new Map();
    let changed = false;
    for (const c of parsed.cues) {
        const nextText = c.text.split('\n').map(convertDigitsInArabicLine).join('\n');
        if (nextText !== c.text) {
            changed = true;
            map.set(c.id, nextText);
        }
    }
    if (!changed) return content;
    return rebuildSubtitleBlocks(parsed, map, format);
}

module.exports = {
    isSpamCue,
    cleanSubtitleAds,
    cleanHumanSdh,
    convertArabicDigits
};
