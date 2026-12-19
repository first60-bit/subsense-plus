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
    /تقييم\s+الترجمة\s+في/i,
    /\b(?:store|www)\.wyzie\.io\b/i,
    /you['’]re\s+on\s+the\s+free\s+plan\..{0,160}unlock\s+every\s+source/i,
    /^ادعمنا\s+وكن\s+عضو[اي]?\s*vip\b/i,
    /\byts\.(?:mx|bz|am|lt|ag|rs|do|pm|ms)\b/i,
    /(?:الموقع\s+الرسمي\s+لافلام|موقع\s+افلام)\s+yify/i,
    /\bdigi\s*movies\b/i,
    /\btvsubtitles\.net\b/i,
    /\bpodnapisi\.net\b/i,
    /\b(?:https?:\/\/)?(?:t\.me|telegram\.me)\/[A-Za-z0-9_]{3,}/i,
    /\b(?:www\.)?(?:fb|facebook|instagram|twitter|x)\.com\/[A-Za-z0-9_.-]{2,}/i
];

const ARABIC_STOP = '(?:هذه|هذا|هذي|ذلك|تلك|هؤلاء|كل|بعض|غير|من|في|فى|على|عن|الى|ما|لا|لم|لن|هي|هو|انا|انت|نحن|هم|الرسال\\S*|الكلام|النص\\S*|الكتاب|الجمل\\S*|الكلم\\S*|اللغ\\S*|لاحقا|غدا|الان|اليوم|قريبا)(?:\\s|$)';
const LATIN_STOP = '(?:the|a|an|this|that|these|those|my|your|his|her|our|their|me|you|him|us|them|someone|somebody|anyone|nobody|people|experts|hand|default|force|accident|mistake|god|nature|machine|tomorrow|tonight|today)\\b';

const EDGE_CREDIT_LINE_RE = [
    new RegExp('^(?:تمت\\s+)?(?:ال)?ترجم[ةه](?:\\s+و(?:تعديل|تدقيق|مزامن[ةه]|اعداد))?\\s*(?:بواسط[ةه]|من\\s+قبل)?\\s*[:：]'),
    new RegExp('^(?:تمت\\s+)?(?:ال)?ترجم[ةه]\\s+(?:بواسط[ةه]|من\\s+قبل)\\s+(?!' + ARABIC_STOP + ')'),
    new RegExp('^(?:تعديل|تدقيق|مزامن[ةه]|ضبط\\s+التوقيت|اعداد|توقيت)\\s*(?:و(?:تعديل|تدقيق|مزامن[ةه]|ترجم[ةه]))?\\s*(?:بواسط[ةه])?\\s*[:：]'),
    /^(?:تابعونا|للمزيد\s+من\s+الترجمات|صفحتنا\s+على|قناتنا\s+على|حسابنا\s+على|مشاهدة\s+ممتع[ةه])(?=$|[\s:：.!؟،,])/,
    /^@[A-Za-z0-9_.]{3,30}$/,
    new RegExp('^(?:subtitles?|translated|synced?|resync(?:ed)?|ripped|corrected|timing|captioned|encoded?)\\s+(?:(?:and|&)\\s+\\w+\\s+)?by\\s*[:：]?\\s*(?!' + LATIN_STOP + ')', 'i'),
    /^(?:sync|timing|captions?)\s*(?:and|&)\s*(?:corrections?|subtitles?)\s*by\b/i,
    // Reversed RTL Arabic credit ("hash137 هاشم :ترجمة", "بيوري - CAPA :ترجمة")
    /^(?=.{0,60}$)[^:：.?!؟\n]{2,40}?\s*[:：]\s*(?:ال)?ترجم[ةه](?:\s*و\s*(?:ال)?(?:تدقيق|تعديل|مراجع[ةه]|توقيت))?$/,
    // Language-prefixed credit ("::. Persian translation: Morteza Raki .::", "Arabic subtitles by: X")
    /^[\s:：.=~*|-]*\p{L}+\s+(?:translation|subtitles?|subtitled|translated)(?:\s+by)?\s*[:：]\s*[^\s.:：][^.?!؟]{0,40}?[\s:：.=~*|-]*$/iu,
    // Edge presenter/card line
    /^(?:proudly\s+)?presents?$|^brings\s+you$|^in\s+association\s+with$|^يقدم(?:ون)?(?:\s+لكم)?$/i
];

function plainText(line) {
    return String(line || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\{[^{}]*\}/g, ' ')
        .replace(/^(?:[ \t]*\\[Nn])+/gm, '')
        .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
        .replace(/[\u064B-\u065F\u0670]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseStartSec(timeLine) {
    const m = String(timeLine || '').match(/(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{3})/);
    if (!m) return NaN;
    return (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2], 10) * 60) + parseInt(m[3], 10) + (parseInt(m[4], 10) / 1000);
}

function isSpamLine(line) {
    const plain = plainText(line);
    if (!plain || plain.length > 260) return false;
    return SPAM_AD_PATTERNS.some((re) => re.test(plain));
}

function isSpamCue(text) {
    return isSpamLine(text);
}

function isEdgeCreditLine(plain) {
    if (!plain || plain.length > 160) return false;
    return EDGE_CREDIT_LINE_RE.some((re) => re.test(plain));
}

function isProtectedCaption(plain) {
    if (!plain) return false;
    if (/^[♪♫🎵🎶]|[♪♫🎵🎶]$/u.test(plain)) return true;
    if (/^[\[(][^\]()]{1,90}[\])]$/.test(plain)) {
        return !/(?:ترجمة|تعديل|توقيت|مزامن|subtitles?|translated|synced?|\bby\b|@|https?:|\.com|\.org|\.net)/i.test(plain);
    }
    return false;
}

const QUOTED_SPEECH_PARTICLE_RE = /(?:^|\s)(?:ان|إن|انه|أنه|انها|أنها|هذا|هذه|ذلك|تلك|هنا|هناك|لا|لم|لن|ما|هل|كيف|لماذا|ماذا|من|في|على|الى|إلى|is|are|was|were|the|this|that|it|he|she|we|they|you|not|don't|can't)(?:\s|$)/i;

function isSafeHeadingFollowerName(plain) {
    if (!plain || plain.length > 45) return false;
    const quoted = /^["“«]([^"“”«»]{2,45})["”»]$/.exec(plain);
    if (quoted) {
        const inner = quoted[1].trim();
        if (inner.split(/\s+/).length > 3) return false;
        if (/[.?!؟…،,]/.test(inner) || QUOTED_SPEECH_PARTICLE_RE.test(inner)) return false;
        return true;
    }
    return plain.split(/\s+/).length <= 4 && !/[.?!؟…،,]/.test(plain);
}

function isCreditHeading(plain) {
    return /[:：]$|^[:：]/.test(plain)
        || /^(?:تمت\s+)?(?:ال)?ترجم[ةه](?:\s*و\s*\S+)*$/.test(plain)
        || /^(?:ripped|synced?|translated|subtitles?)\s+(?:(?:and|&)\s+\w+\s+)?by\s*[:：]?$/i.test(plain);
}

function cleanCueLines(cue, isEdgeWindow) {
    const rawLines = String(cue.text || '').split('\n');
    const kept = [];
    let expectHeadingName = false;
    let changed = false;

    for (const rawLine of rawLines) {
        const plain = plainText(rawLine);
        if (!plain) {
            kept.push(rawLine);
            continue;
        }
        if (isSpamLine(rawLine)) {
            changed = true;
            expectHeadingName = false;
            continue;
        }
        if (isProtectedCaption(plain)) {
            expectHeadingName = false;
            kept.push(rawLine);
            continue;
        }
        if (isEdgeWindow) {
            if (expectHeadingName) {
                expectHeadingName = false;
                if (isSafeHeadingFollowerName(plain)) {
                    changed = true;
                    continue;
                }
            }
            if (isEdgeCreditLine(plain)) {
                changed = true;
                expectHeadingName = isCreditHeading(plain);
                continue;
            }
            if (/[®©]/.test(plain) && plain.length <= 45 && plain.split(/\s+/).length <= 5 && !/[.?!؟…،,]/.test(plain) && /(?:ترجم|subtitles?|translated|synced?|\bby\b|team|group|studio)/i.test(plain)) {
                changed = true;
                expectHeadingName = false;
                continue;
            }
        }
        expectHeadingName = false;
        kept.push(rawLine);
    }

    while (kept.length > 0 && !kept[0].trim()) kept.shift();
    while (kept.length > 0 && !kept[kept.length - 1].trim()) kept.pop();

    const hasVisible = kept.some(l => plainText(l).length > 0);
    return { text: hasVisible ? kept.join('\n') : '', changed };
}

/**
 * Remove promotional/spam watermark cues and edge-window translator credits
 * from SRT/VTT subtitles while preserving mixed dialogue lines and cue numbering.
 * Edge credit patterns adapted from 0-nj/SubSyncer (MIT License).
 */
function cleanSubtitleAds(content, format = 'srt') {
    if (!content || typeof content !== 'string') return content;
    const parsed = parseSubtitleBlocks(content, format);
    if (!parsed.cues || parsed.cues.length <= 10) return content;

    let maxStartSec = 0;
    const startSecs = parsed.cues.map((c) => {
        const s = parseStartSec(c.timeLine);
        if (Number.isFinite(s) && s > maxStartSec) maxStartSec = s;
        return s;
    });
    const hasEdgeRuntime = maxStartSec >= 300;

    const filtered = [];
    let anyChanged = false;
    for (let i = 0; i < parsed.cues.length; i++) {
        const c = parsed.cues[i];
        const s = startSecs[i];
        const isEdge = hasEdgeRuntime && Number.isFinite(s) && (s <= 150 || s >= maxStartSec - 240);
        const { text, changed } = cleanCueLines(c, isEdge);
        if (changed) anyChanged = true;
        if (text) {
            filtered.push(changed ? { ...c, text } : c);
        }
    }

    if (!anyChanged || filtered.length < 5) {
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
