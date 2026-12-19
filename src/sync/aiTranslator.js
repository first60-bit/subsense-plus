'use strict';

const crypto = require('crypto');
const { GoogleGenAI } = require('@google/genai');
const { log } = require('../../src/utils');
const { metaDb } = require('../infra/db');
const { fetchTmdbTranslationContext, formatTmdbContextForPayload } = require('../utils/tmdbContext');
const { fixPersianLetters, balanceArabicLines } = require('./arabicFixer');

const DEFAULT_BATCH_SIZE = 85;
const DEFAULT_CONTEXT_OVERLAP = 6;
const DEFAULT_CONCURRENCY = 5;
const BATCH_TIMEOUT_MS = 35000;
const MODEL_COOLDOWN_MS = 60 * 1000;
const DAILY_QUOTA_COOLDOWN_MS = 30 * 60 * 1000;
const MEM_CACHE_MAX = 80;
const VOLATILE_QUERY_PARAMS = ['tok', 'tk', 'key', 'k', 'sig', 'exp'];

const modelCooldownUntil = new Map(); // model -> timestamp ms
const keyModelCooldownUntil = new Map(); // "${keyTag}:${model}" -> timestamp ms
const inFlightProgress = new Map(); // cacheKey -> { done, total, startedAt }
let rrKeyCursor = 0;

function parseGeminiKeys(raw) {
    if (!raw) return [];
    const seen = new Set();
    const keys = [];
    for (const part of String(raw).split(/[\s,;]+/)) {
        const k = part.trim();
        if (k.length >= 20 && !seen.has(k)) {
            seen.add(k);
            keys.push(k);
        }
    }
    return keys;
}

function getEffectiveGeminiKeys(userApiKey) {
    const userKeys = parseGeminiKeys(userApiKey);
    if (userKeys.length > 0) return userKeys;
    return parseGeminiKeys([process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEYS].filter(Boolean).join(','));
}

function keyTag(k) {
    return crypto.createHash('sha256').update(String(k || '')).digest('hex').slice(0, 8);
}

function isDailyQuotaError(err) {
    const msg = String(err && (err.message || err.status || '')).toLowerCase();
    return /resource_exhausted|generaterequestsperday|per day|quota exceeded|limit:\s*20/.test(msg);
}

function isKeyModelReady(tag, model) {
    return Date.now() >= (keyModelCooldownUntil.get(`${tag}:${model}`) || 0);
}

function pickStartModelIdx(modelCandidates) {
    const now = Date.now();
    for (let i = 0; i < modelCandidates.length; i++) {
        const until = modelCooldownUntil.get(modelCandidates[i]) || 0;
        if (now >= until) return i;
    }
    return 0;
}

function updateProgress(keys, done, total, startedAt) {
    const entry = { done, total, startedAt };
    for (const k of keys) {
        if (k) inFlightProgress.set(k, entry);
    }
}

function clearProgress(keys) {
    for (const k of keys) {
        if (k) inFlightProgress.delete(k);
    }
}

function getTranslationProgress(cacheKey, episodeKey = null) {
    const hit = (cacheKey && inFlightProgress.get(cacheKey)) || (episodeKey && inFlightProgress.get(episodeKey));
    if (!hit || !hit.total) return null;
    const elapsedMs = Math.max(0, Date.now() - hit.startedAt);
    const pct = Math.min(99, Math.max(0, Math.round((hit.done / hit.total) * 100)));
    let etaSec = 30;
    if (hit.done > 0 && elapsedMs > 1500) {
        const remaining = Math.max(0, hit.total - hit.done);
        etaSec = Math.min(90, Math.max(5, Math.round(((elapsedMs / hit.done) * remaining) / 1000)));
    }
    return { done: hit.done, total: hit.total, pct, elapsedMs, etaSec };
}

function parseClampedInt(raw, fallback, min, max) {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function getBatchSize() {
    return parseClampedInt(process.env.TRANSLATION_BATCH_SIZE, DEFAULT_BATCH_SIZE, 20, 120);
}

function getContextOverlap() {
    return parseClampedInt(process.env.TRANSLATION_CONTEXT_OVERLAP, DEFAULT_CONTEXT_OVERLAP, 0, 12);
}

function getNextContextOverlap(prevOverlap) {
    if (!prevOverlap || prevOverlap <= 0) return 0;
    return Math.min(4, Math.max(2, Math.floor(prevOverlap / 2)));
}

function getConcurrency() {
    return parseClampedInt(process.env.TRANSLATION_CONCURRENCY, DEFAULT_CONCURRENCY, 1, 16);
}

function isSequentialOverlapEnabled() {
    return String(process.env.TRANSLATION_SEQUENTIAL_OVERLAP || '').trim().toLowerCase() === 'true';
}

const PARTIAL_TTL_MS = 30 * 60 * 1000;
const PARTIAL_MAX = 40;

const memCache = new Map(); // cacheKey -> { content, model, cueCount, ts }
const inFlight = new Map(); // cacheKey -> Promise<result>
const partialBatchCache = new Map(); // cacheKey -> { entries: Array<[id, text]>, ts }

function savePartialProgress(cacheKey, translatedMap) {
    if (!cacheKey || !translatedMap || translatedMap.size === 0) return;
    if (partialBatchCache.size >= PARTIAL_MAX && !partialBatchCache.has(cacheKey)) {
        partialBatchCache.delete(partialBatchCache.keys().next().value);
    }
    partialBatchCache.delete(cacheKey);
    partialBatchCache.set(cacheKey, {
        entries: Array.from(translatedMap.entries()),
        ts: Date.now()
    });
}

function loadPartialProgress(cacheKey) {
    if (!cacheKey) return null;
    const hit = partialBatchCache.get(cacheKey);
    if (!hit) return null;
    if (Date.now() - hit.ts > PARTIAL_TTL_MS) {
        partialBatchCache.delete(cacheKey);
        return null;
    }
    return hit.entries;
}

function getModelCandidates() {
    const custom = process.env.GEMINI_TRANSLATE_MODEL;
    const list = [
        custom,
        'gemini-3.5-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite'
    ].filter(Boolean);
    return [...new Set(list)];
}

/**
 * Derive a stable cache key for a source subtitle URL so rotating provider tokens
 * (OpenSubtitles vrf-, Wyzie tok=, SubDL k=) still hit the cached AI translation.
 */
function normalizeDialect(dialect) {
    const d = String(dialect || 'fusha').trim().toLowerCase();
    return ['fusha', 'saudi', 'gulf', 'egyptian', 'levantine'].includes(d) ? d : 'fusha';
}

function normalizeTranslationSourceKey(sourceUrl, targetLang = 'ara', dialect = 'fusha') {
    const lang = String(targetLang || 'ara').toLowerCase();
    const dl = normalizeDialect(dialect);
    const dlTag = dl === 'fusha' ? '' : `:${dl}`;
    const raw = String(sourceUrl || '');
    const osMatch = raw.match(/\/file\/(\d+)(?:\.[a-z0-9]+)?/i);
    if (osMatch) {
        return `osfile:${osMatch[1]}::${lang}${dlTag}:clean`;
    }
    let normalized = raw;
    try {
        const u = new URL(raw);
        for (const p of VOLATILE_QUERY_PARAMS) u.searchParams.delete(p);
        normalized = u.toString();
    } catch (_) { /* keep raw if non-URL */ }
    const digest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32);
    return `tr:${digest}::${lang}${dlTag}:clean`;
}

/**
 * Derive an episode/movie-level cache key so switching video releases (e.g. WEB-DL -> BluRay)
 * can reuse the existing Arabic AI translation and retime it automatically without calling Gemini again.
 */
function normalizeEpisodeTranslationKey(imdbId, season = 0, episode = 0, targetLang = 'ara', dialect = 'fusha') {
    const id = String(imdbId || '').trim().toLowerCase();
    if (!/^tt\d{5,}$/.test(id)) return null;
    const s = Math.max(0, parseInt(season, 10) || 0);
    const e = Math.max(0, parseInt(episode, 10) || 0);
    const lang = String(targetLang || 'ara').toLowerCase();
    const dl = normalizeDialect(dialect);
    const dlTag = dl === 'fusha' ? '' : `:${dl}`;
    return `ep:${id}:${s}:${e}::${lang}${dlTag}:clean`;
}

function setMemCache(key, entry) {
    if (memCache.size >= MEM_CACHE_MAX && !memCache.has(key)) {
        const oldest = memCache.keys().next().value;
        if (oldest !== undefined) memCache.delete(oldest);
    }
    memCache.delete(key);
    memCache.set(key, entry);
}

async function getCachedTranslation(cacheKey) {
    if (!cacheKey) return null;
    const hit = memCache.get(cacheKey);
    if (hit) {
        setMemCache(cacheKey, hit);
        return hit;
    }
    try {
        const res = await metaDb.execute({
            sql: 'SELECT content, model, cue_count FROM ai_translations WHERE cache_key = ?',
            args: [cacheKey]
        });
        if (res.rows.length === 0) return null;
        const row = res.rows[0];
        if (!row.content) return null;
        const entry = {
            content: row.content,
            model: row.model || 'gemini',
            cueCount: Number(row.cue_count) || 0
        };
        setMemCache(cacheKey, entry);
        return entry;
    } catch (err) {
        log('debug', `[aiTranslate] DB read failed: ${err.message}`);
        return null;
    }
}

async function saveCachedTranslation(cacheKey, { sourceUrl, targetLang, model, cueCount, content }) {
    if (!cacheKey || !content) return;
    setMemCache(cacheKey, { content, model, cueCount });
    try {
        await metaDb.execute({
            sql: `INSERT INTO ai_translations (cache_key, source_url, target_lang, model, cue_count, content, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, strftime('%s','now'))
                  ON CONFLICT(cache_key) DO UPDATE SET
                    model      = excluded.model,
                    cue_count  = excluded.cue_count,
                    content    = excluded.content,
                    created_at = strftime('%s','now')`,
            args: [cacheKey, String(sourceUrl || '').slice(0, 500), targetLang, model, cueCount, content]
        });
    } catch (err) {
        log('debug', `[aiTranslate] DB write failed: ${err.message}`);
    }
}

/**
 * Split SRT or WebVTT into lossless blocks preserving indices, timestamps, and headers.
 */
function parseSubtitleBlocks(rawContent, format = 'srt') {
    const clean = String(rawContent || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = clean.split(/\n{2,}/);
    const cues = [];
    const headerBlocks = [];
    const tsRe = /\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3}/;

    for (let b = 0; b < blocks.length; b++) {
        const block = blocks[b];
        if (!block.trim()) continue;
        const lines = block.split('\n');
        const tsIdx = lines.findIndex(l => tsRe.test(l));
        if (tsIdx === -1) {
            if (cues.length === 0 && (format === 'vtt' || /^WEBVTT/i.test(block.trim()) || /^(?:NOTE|STYLE|REGION)/i.test(block.trim()))) {
                headerBlocks.push(block);
            }
            continue;
        }
        const prefix = lines.slice(0, tsIdx);
        const timeLine = lines[tsIdx];
        const text = lines.slice(tsIdx + 1).join('\n');
        cues.push({
            id: cues.length + 1,
            prefix,
            timeLine,
            text
        });
    }
    return { headerBlocks, cues };
}

function rebuildSubtitleBlocks(parsed, translatedMap, format = 'srt') {
    const outBlocks = [];
    if (parsed.headerBlocks && parsed.headerBlocks.length > 0) {
        outBlocks.push(...parsed.headerBlocks);
    } else if (format === 'vtt') {
        outBlocks.push('WEBVTT');
    }

    for (const cue of parsed.cues) {
        const translatedText = translatedMap.has(cue.id)
            ? balanceArabicLines(fixPersianLetters(translatedMap.get(cue.id)))
            : cue.text;
        const lines = [];
        if (cue.prefix && cue.prefix.length > 0) {
            lines.push(...cue.prefix);
        } else if (format !== 'vtt') {
            lines.push(String(cue.id));
        }
        lines.push(cue.timeLine);
        lines.push(translatedText);
        outBlocks.push(lines.join('\n'));
    }
    return outBlocks.join('\n\n') + '\n';
}

const NON_SPEAKER_PREFIXES = new Set(['AM', 'PM', 'HTTP', 'HTTPS', 'NOTE', 'TV', 'ID', 'OK', 'PS']);
const ONSCREEN_TAG_RE = /\[(ON[- ]?SCREEN|SIGN|TEXT(?: MESSAGE)?|CAPTION|TITLE|SUBTITLE|NOTE|BANNER|CHYRON|NEWS|NEWSPAPER|LETTER|SCREEN)\s*:\s*([^\]\n]{1,140})\]|\((ON[- ]?SCREEN|SIGN|TEXT(?: MESSAGE)?|CAPTION|TITLE|SUBTITLE|NOTE|BANNER|CHYRON|NEWS|NEWSPAPER|LETTER|SCREEN)\s*:\s*([^)\n]{1,140})\)/gi;

/**
 * Strip SDH/HI (Hearing Impaired) sound effects, actor action descriptions, music cues,
 * and ALL-CAPS speaker prefixes before AI translation, while preserving any explicit speaker
 * label as read-only metadata for grammatical gender resolution and keeping explicit on-screen signs.
 */
function extractSdhCue(rawText) {
    if (!rawText) return { text: '', speaker: null };
    let s = String(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // Unwrap explicit on-screen signs/captions before removing general SDH brackets
    s = s.replace(ONSCREEN_TAG_RE, (_, _k1, v1, _k2, v2) => (v1 || v2 || '').trim());
    // Remove bracketed [...] and parenthetical (...) SDH descriptions (including multi-line ones)
    s = s.replace(/\[[^\]]*\]/g, '');
    s = s.replace(/\([^)]*\)/g, '');

    const speakers = [];
    // Process line by line for music notes, speaker prefixes, and stray formatting
    const lines = s.split('\n').map((line) => {
        let l = line.trim();
        // Drop pure music/lyric lines containing music symbols
        if (/[♪♫♬♩]/.test(l)) return '';
        // Extract & strip ALL-CAPS speaker labels at start of line, e.g. "BETTY:" or "- MAN 1:"
        l = l.replace(/^(-\s*)?(?:<i>)?\s*([A-Z][A-Z0-9 .\x27-]{1,22}):\s*/g, (_, dash, spk) => {
            const cleanSpk = String(spk || '').replace(/\s+/g, ' ').trim();
            if (cleanSpk && !NON_SPEAKER_PREFIXES.has(cleanSpk.toUpperCase()) && !speakers.includes(cleanSpk)) {
                speakers.push(cleanSpk);
            }
            return dash || '';
        });
        // Clean empty italic/font tags left behind
        l = l.replace(/<\/?i>\s*<\/?i>/gi, '').replace(/^<i>\s*<\/i>$/i, '');
        // Clean stray leading/trailing hyphens or empty punctuation
        l = l.replace(/^[-–—\s]+$/, '').replace(/\s{2,}/g, ' ').trim();
        return l;
    }).filter(Boolean);

    return {
        text: lines.join('\n').trim(),
        speaker: speakers.length > 0 ? speakers.join(' / ') : null
    };
}

function stripSdhCueText(rawText) {
    return extractSdhCue(rawText).text;
}

const BATCH_RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
        translations: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'integer' },
                    src: { type: 'string' },
                    to: { type: 'string', enum: ['m', 'f', 'p', 'n'] },
                    text: { type: 'string' }
                },
                required: ['id', 'src', 'to', 'text']
            }
        }
    },
    required: ['translations']
};

const DIALECT_STYLE_LINE = {
    fusha: 'Translate every cue in `lines` into natural, fluent, concise Modern Standard Arabic (الفصحى السينمائية) suitable for screen subtitles.',
    saudi: 'Translate every cue in `lines` into natural, everyday Saudi Arabic dialect (اللهجة السعودية البيضاء) suitable for screen subtitles. Keep it clean, natural, and easy to read.',
    gulf: 'Translate every cue in `lines` into natural, everyday Gulf Arabic dialect (اللهجة الخليجية البيضاء) suitable for screen subtitles.',
    egyptian: 'Translate every cue in `lines` into natural, everyday Egyptian Arabic dialect (اللهجة المصرية العامية) suitable for screen subtitles.',
    levantine: 'Translate every cue in `lines` into natural, everyday Levantine Arabic dialect (اللهجة الشامية) suitable for screen subtitles.'
};

function buildSystemPrompt(dialect = 'fusha') {
    const dl = normalizeDialect(dialect);
    return [
        'You are an expert Arabic subtitle translator for movies and TV series.',
        DIALECT_STYLE_LINE[dl] || DIALECT_STYLE_LINE.fusha,
        'STRICT 1-TO-1 ALIGNMENT RULES (CRITICAL):',
        '1. For EVERY input cue, first copy its exact `id` and the first 2-4 words of its English text into `src`, then put the Arabic translation of ONLY that cue in `text`.',
        '2. Many cues are fragments of one sentence split across 2-3 consecutive timestamps (e.g. live TV captions). Translate ONLY the words belonging to that exact cue `id` so timing stays 100% locked.',
        '3. NEVER merge two consecutive cues into one `id`. NEVER skip or shift any `id`. Output array MUST have the exact same length and exact same `id` values as input.',
        '4. Translate SPOKEN DIALOGUE and any explicit on-screen text/signs/messages/titles present in `lines`. Preserve intentional line breaks (`\\n`) and HTML tags. Do NOT add or translate sound effects, actor actions, stage directions, music notes, or character name labels into `text`.',
        '5. If `previous_context` (which may contain `{en, ar}` pairs or English lines) or `next_context` arrays are provided, treat them strictly as READ-ONLY surrounding dialogue to maintain speaker gender, pronouns, and scene continuity. NEVER re-translate or include context lines in `translations`; output ONLY the exact `id`s present in `lines`.',
        'ARABIC GRAMMATICAL GENDER & CONTEXT RULES (CRITICAL):',
        '6. SPEAKER VS. ADDRESSEE RULE (CRITICAL): First-person forms ("I/me/my": أنا متعب/متعبة، آسف/آسفة) MUST match the SPEAKER\'s gender. Second-person forms ("you/your", imperatives, verbs: أنتَ/أنتِ، تريد/تريدين، لكَ/لكِ) MUST match the ADDRESSEE\'s (LISTENER\'s) gender — NEVER copy the speaker\'s gender onto "you" (when a woman speaks to a man, "I" is feminine and "you" is MASCULINE).',
        '7. BALANCED GENDER & NO OVER-FEMINIZATION: Fill the `to` field BEFORE writing `text` with the addressee\'s gender for that cue: "m" (male), "f" (female), "p" (plural/group), or "n" (no "you" / genuinely unknown). Use feminine "f" ONLY when dialogue, names, titles (Ms./Mrs./Ma\'am/Lady), family or romantic cues, or `media_context` clearly indicate a female addressee — NEVER guess feminine without evidence, and NEVER mix masculine and feminine for the same addressee in one cue.',
        '8. Analyze the full batch (plus `previous_context` and `next_context`) to track who is speaking to whom and keep grammatical gender strictly consistent across consecutive lines and dialogue turns.',
        '9. Use `media_context` (plot overview, episode overview, character gender list) and any cue `speaker` field (when provided) as READ-ONLY references to resolve speaker and addressee gender. NEVER output `speaker` names or metadata in `text`. If `cast_gender_note` flags an animation title, prioritize dialogue cues over voice actor gender.',
        '10. When addressing a group ("you guys/everyone/all of you"), use Arabic plural ("p": أنتم/لكم). If a singular addressee\'s gender is genuinely impossible to determine from the whole scene, set `to`:"n" and prefer natural gender-neutral Arabic phrasing over a wrong guess.',
        '11. DIACRITICS (TASHKEEL) RULE: Write clean, natural, unvocalized Arabic subtitle text. NEVER fully vocalize sentences with heavy harakat. Use minimal diacritics ONLY when strictly needed to clarify gender or standard tanween (e.g. أنتَ / أنتِ / لكَ / لكِ / حقاً / شكراً / حسناً).',
        '12. Return ONLY valid JSON matching the schema: {"translations": [{"id": number, "src": string, "to": "m"|"f"|"p"|"n", "text": string}]}.'
    ].join('\n');
}

function formatContextCue(cue, translatedMap = null) {
    const ar = translatedMap && translatedMap.has(cue.id) ? translatedMap.get(cue.id) : null;
    if (ar) {
        const entry = { en: cue.text, ar };
        if (cue.speaker) entry.speaker = cue.speaker;
        return entry;
    }
    return cue.speaker ? { speaker: cue.speaker, en: cue.text } : cue.text;
}

function buildBatchPayload(allCues, startIdx, batch, contextTitle, opts = {}) {
    const prevOverlap = Number.isFinite(opts.prevOverlap) ? opts.prevOverlap : DEFAULT_CONTEXT_OVERLAP;
    const nextOverlap = Number.isFinite(opts.nextOverlap) ? opts.nextOverlap : getNextContextOverlap(prevOverlap);
    const translatedMap = opts.translatedMap || null;
    const mediaContext = opts.mediaContext || null;

    const prevContext = (startIdx > 0 && prevOverlap > 0)
        ? allCues.slice(Math.max(0, startIdx - prevOverlap), startIdx).map(c => formatContextCue(c, translatedMap))
        : [];
    const nextStart = startIdx + batch.length;
    const nextContext = (nextStart < allCues.length && nextOverlap > 0)
        ? allCues.slice(nextStart, nextStart + nextOverlap).map(c => formatContextCue(c, null))
        : [];
    const payload = {
        context: contextTitle || 'TV Series / Movie'
    };
    if (mediaContext) payload.media_context = mediaContext;
    if (prevContext.length > 0) payload.previous_context = prevContext;
    if (nextContext.length > 0) payload.next_context = nextContext;
    payload.lines = batch.map(c => (c.speaker ? { id: c.id, speaker: c.speaker, text: c.text } : { id: c.id, text: c.text }));
    return payload;
}

function normalizeAnchorTokens(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/<[^>]+>|\{[^}]+\}/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
}

function isAlignedAnchor(cueText, returnedSrc) {
    const srcToks = normalizeAnchorTokens(cueText).slice(0, 6);
    if (srcToks.length === 0) return true;
    const retToks = normalizeAnchorTokens(returnedSrc);
    if (retToks.length === 0) return false;
    const retSet = new Set(retToks);
    let hits = 0;
    const checkLen = Math.min(srcToks.length, 4);
    for (let i = 0; i < checkLen; i++) {
        if (retSet.has(srcToks[i])) hits++;
    }
    return hits >= Math.max(1, Math.ceil(checkLen * 0.5));
}

/**
 * Guard against LLM full-vocalization slips (التشكيل الكامل):
 * Leave normal/lightly-vocalized cues untouched; when a cue has excessive harakat
 * (>22% of Arabic letters and >=4 marks), strip full vocalization while preserving
 * standard tanween fath (اً / ةً) and word-final feminine kasra (تِ / كِ).
 */
function normalizeArabicTashkeel(text) {
    if (!text || typeof text !== 'string') return text;
    const diacMatches = text.match(/[\u064B-\u0652\u0670]/g);
    if (!diacMatches || diacMatches.length < 4) return text;
    const arLetters = (text.match(/[\u0621-\u064A]/g) || []).length;
    if (arLetters === 0 || (diacMatches.length / arLetters) <= 0.22) return text;
    return text.replace(/([\u0621-\u064A])([\u064B-\u0652\u0670]+)(?=(.?))/gu, (_m, letter, marks, next) => {
        if ((letter === '\u0627' || letter === '\u0629' || letter === '\u0649') && marks.includes('\u064B')) {
            return letter + '\u064B';
        }
        const nextIsArabic = next && /[\u0621-\u064A]/.test(next);
        if (!nextIsArabic && (letter === '\u062A' || letter === '\u0643') && marks.includes('\u0650')) {
            return letter + '\u0650';
        }
        return letter;
    });
}

const LEAKED_AI_MARKER_RE = /^(?:\[?\s*(?:skip(?::[a-z0-9_-]+)?|placeholder|untranslated|omit|n\/a|none|null)\s*\]?)$/i;
const SAFE_FIVE_VERB_NOUN_RE = /(?:يون|نون|قانون|مليون|تلفزيون|كمبيوتر|كارتون|بليون|ترليون|يعين|تعيين|تمكين|تكوين|تحسين|تأمين|تخمين|تلوين|تدوين|تزيين|توطين|تضمين|تموين|تخزين|تأبين|تثمين|تلقين|تسمين|تسخين|تليين|تسكين|تبين|يتبين|تدين|تزين|تلين|يحين|يهين|يدين|يلين|يستعين|تستعين)$/;

function isLeakedAiMarker(text, sourceText = '') {
    const clean = String(text || '').trim();
    if (!clean) return false;
    if (!LEAKED_AI_MARKER_RE.test(clean)) return false;
    return /[A-Za-z0-9\u0600-\u06FF]{2,}/.test(String(sourceText || ''));
}

function detectArabicTranslationIssues(sourceText, arabicText, { dialect = 'fusha' } = {}) {
    const issues = [];
    const ar = String(arabicText || '').trim();
    const src = String(sourceText || '').trim();
    if (!ar) return issues;

    if (isLeakedAiMarker(ar, src)) {
        issues.push('leaked AI marker');
        return issues;
    }

    const arLetters = (ar.match(/[\u0621-\u064A]/g) || []).length;
    const latinWords = ar.match(/\b[a-z]{4,}\b/g) || [];
    if (arLetters >= 6 && latinWords.length > 0 && latinWords.length <= 2) {
        const srcLower = new Set((src.match(/\b[a-zA-Z]{4,}\b/g) || []).map(w => w.toLowerCase()));
        const stray = latinWords.find(w => srcLower.has(w) && !/^(?:http|https|html|smtp|json|imdb|tmdb|hdtv|x264|x265|hevc)$/i.test(w));
        if (stray) {
            issues.push('stray English word copied from source');
        }
    }

    if (dialect === 'fusha') {
        const folded = ar.replace(/[\u064B-\u065F\u0670]/g, '');
        const fvRe = /(?:^|[\s،,.;:!?()«»"'])(?:لم|لن|كي|لكي|حتى)\s+((?:ي|ت)[\u0621-\u064A]{2,}(?:ون|ين))(?=$|[\s،,.;:!?()«»"'])/g;
        let m;
        while ((m = fvRe.exec(folded)) !== null) {
            const w = m[1];
            if (!SAFE_FIVE_VERB_NOUN_RE.test(w)) {
                issues.push('five-verb jussive/subjunctive nun retained');
                break;
            }
        }
    }

    return issues;
}

function collectVerifiedTranslations(batch, translations, translatedMap, opts = {}) {
    const byId = new Map(batch.map(c => [c.id, c]));
    const acceptOnlyIfFewerIssues = Boolean(opts && opts.acceptOnlyIfFewerIssues);
    const dialect = (opts && opts.dialect) || 'fusha';
    let accepted = 0;
    let rejected = 0;
    for (const item of translations) {
        if (!item || typeof item.id !== 'number' || typeof item.text !== 'string') continue;
        const cue = byId.get(item.id);
        if (!cue) continue;
        if (isLeakedAiMarker(item.text, cue.text)) {
            rejected++;
            continue;
        }
        if (item.src !== undefined && !isAlignedAnchor(cue.text, item.src)) {
            rejected++;
            continue;
        }
        const normalized = normalizeArabicTashkeel(item.text);
        if (acceptOnlyIfFewerIssues && translatedMap.has(item.id)) {
            const prev = translatedMap.get(item.id);
            const prevIssues = detectArabicTranslationIssues(cue.text, prev, { dialect }).length;
            const nextIssues = detectArabicTranslationIssues(cue.text, normalized, { dialect }).length;
            if (nextIssues >= prevIssues) {
                rejected++;
                continue;
            }
        }
        translatedMap.set(item.id, normalized);
        accepted++;
    }
    return { accepted, rejected };
}

function extractOutputText(interaction) {
    if (interaction && typeof interaction.output_text === 'string' && interaction.output_text.length > 0) {
        return interaction.output_text;
    }
    const outputs = interaction && interaction.outputs;
    if (Array.isArray(outputs)) {
        for (let i = outputs.length - 1; i >= 0; i--) {
            if (outputs[i] && outputs[i].type === 'text' && outputs[i].text) {
                return outputs[i].text;
            }
        }
    }
    return '';
}

function isModelError(err) {
    const msg = String(err && (err.message || err.status || '')).toLowerCase();
    return msg.includes('not found') || msg.includes('404') || msg.includes('not supported') || msg.includes('unknown model');
}

function isTransientError(err) {
    const msg = String(err && (err.message || err.status || '')).toLowerCase();
    return msg.includes('429') || msg.includes('rate') || msg.includes('503') || msg.includes('500') || msg.includes('timeout') || msg.includes('econnreset');
}

async function requestOpenRouterBatch(openrouterKey, systemPrompt, payloadObj) {
    const model = process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash-lite';
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${openrouterKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': process.env.SUBSENSE_BASE_URL || 'https://github.com/first60-bit/subsense-plus',
            'X-Title': 'SubSense+ v4.6'
        },
        body: JSON.stringify({
            model,
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: JSON.stringify(payloadObj) }
            ]
        }),
        signal: AbortSignal.timeout(45000)
    });
    if (!r.ok) {
        const errBody = await r.text().catch(() => '');
        throw new Error(`OpenRouter HTTP ${r.status}: ${errBody.slice(0, 120)}`);
    }
    const data = await r.json();
    const rawText = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!rawText) throw new Error('Empty response from OpenRouter');
    const cleanJson = rawText.replace(/^```json\s*|```$/gi, '').trim();
    const parsed = JSON.parse(cleanJson);
    if (!parsed || !Array.isArray(parsed.translations)) {
        throw new Error('Malformed OpenRouter translations JSON');
    }
    return { model: `openrouter/${model}`, modelIdx: 0, translations: parsed.translations };
}

async function requestBatchTranslation(keyPool, modelCandidates, startModelIdx, payloadObj, opts = {}) {
    const systemPrompt = opts.systemPrompt || buildSystemPrompt('fusha');
    const openrouterKey = opts.openrouterKey || null;
    const pool = Array.isArray(keyPool) ? keyPool : (keyPool ? [{ key: '', tag: 'single', ai: keyPool }] : []);

    if (pool.length === 0 && openrouterKey) {
        return requestOpenRouterBatch(openrouterKey, systemPrompt, payloadObj);
    }

    let modelIdx = startModelIdx;
    let lastErr = null;

    while (modelIdx < modelCandidates.length) {
        const model = modelCandidates[modelIdx];
        const startOffset = pool.length > 0 ? (rrKeyCursor++ % pool.length) : 0;
        const rotated = pool.map((_, i) => pool[(startOffset + i) % pool.length]);
        const readyKeys = rotated.filter((entry) => isKeyModelReady(entry.tag, model));
        const keysToTry = readyKeys.length > 0 ? readyKeys : rotated;

        let modelFailedAllKeys = true;
        for (const entry of keysToTry) {
            let attempt = 0;
            while (attempt <= 1) {
                let timeoutId = null;
                try {
                    const genConfig = {
                        systemInstruction: systemPrompt,
                        responseMimeType: 'application/json',
                        responseSchema: BATCH_RESPONSE_SCHEMA
                    };
                    if (!/lite/i.test(model)) {
                        genConfig.thinkingConfig = { thinkingBudget: 0 };
                    }
                    const response = await Promise.race([
                        entry.ai.models.generateContent({
                            model,
                            contents: JSON.stringify(payloadObj),
                            config: genConfig
                        }),
                        new Promise((_, reject) => {
                            timeoutId = setTimeout(() => reject(new Error(`Gemini request timeout (${BATCH_TIMEOUT_MS}ms)`)), BATCH_TIMEOUT_MS);
                        })
                    ]);
                    const rawText = (response && typeof response.text === 'string' && response.text.length > 0)
                        ? response.text
                        : extractOutputText(response);
                    if (!rawText) throw new Error('Empty response from Gemini');
                    const parsed = JSON.parse(rawText);
                    if (!parsed || !Array.isArray(parsed.translations)) {
                        throw new Error('Malformed translations JSON');
                    }
                    return { model, modelIdx, translations: parsed.translations };
                } catch (err) {
                    lastErr = err;
                    if (isModelError(err)) {
                        log('warn', `[aiTranslate] Model ${model} unavailable (${err.message}), trying fallback`);
                        modelCooldownUntil.set(model, Date.now() + MODEL_COOLDOWN_MS);
                        modelFailedAllKeys = true;
                        break;
                    }
                    if (isDailyQuotaError(err)) {
                        keyModelCooldownUntil.set(`${entry.tag}:${model}`, Date.now() + DAILY_QUOTA_COOLDOWN_MS);
                        log('warn', `[aiTranslate] Key ${entry.tag} hit daily quota on ${model}, rotating`);
                        break;
                    }
                    if (isTransientError(err)) {
                        if (keysToTry.length > 1) {
                            log('warn', `[aiTranslate] Key ${entry.tag} transient error on ${model}, rotating key`);
                            break;
                        }
                        if (attempt < 1) {
                            attempt++;
                            const isRateLimit = String(err.message || '').includes('429') || String(err.message || '').toLowerCase().includes('rate');
                            await new Promise(r => setTimeout(r, isRateLimit ? 2500 : 1200));
                            continue;
                        }
                    }
                    break;
                } finally {
                    if (timeoutId) clearTimeout(timeoutId);
                }
            }
            if (modelCooldownUntil.get(model) && Date.now() < modelCooldownUntil.get(model)) {
                break;
            }
        }

        if (modelFailedAllKeys) {
            if (modelIdx + 1 < modelCandidates.length) {
                log('warn', `[aiTranslate] All keys exhausted/overloaded on ${model}, failing over to ${modelCandidates[modelIdx + 1]}`);
                modelCooldownUntil.set(model, Date.now() + MODEL_COOLDOWN_MS);
            }
            modelIdx++;
        }
    }
    if (openrouterKey) {
        log('warn', `[aiTranslate] Gemini pool failed (${lastErr ? lastErr.message : 'exhausted'}), failing over to OpenRouter`);
        return requestOpenRouterBatch(openrouterKey, systemPrompt, payloadObj);
    }
    throw lastErr || new Error('No working AI translation model available');
}

async function runPool(items, concurrency, fn) {
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (idx < items.length) {
            const cur = idx++;
            await fn(items[cur], cur);
        }
    });
    await Promise.all(workers);
}

function resolveEffectiveImdbId(imdbId, episodeKey, contextTitle) {
    for (const candidate of [imdbId, episodeKey, contextTitle]) {
        const m = String(candidate || '').match(/\b(tt\d{5,})\b/i);
        if (m) return m[1].toLowerCase();
    }
    return null;
}

/**
 * Translate a subtitle file into Arabic using Gemini with persistent DB caching and in-flight coalescing.
 */
async function translateSubtitleWithGemini({ content, format = 'srt', sourceUrl = '', targetLang = 'ara', apiKey = null, openrouterKey = null, dialect = 'fusha', contextTitle = '', episodeKey = null, imdbId = null, season = 0, episode = 0 }) {
    const dl = normalizeDialect(dialect);
    const cacheKey = normalizeTranslationSourceKey(sourceUrl, targetLang, dl);
    const cached = await getCachedTranslation(cacheKey);
    if (cached) {
        if (episodeKey && episodeKey !== cacheKey) {
            getCachedTranslation(episodeKey).then((epHit) => {
                if (!epHit) {
                    saveCachedTranslation(episodeKey, {
                        sourceUrl, targetLang, model: cached.model, cueCount: cached.cueCount, content: cached.content
                    }).catch(() => {});
                }
            }).catch(() => {});
        }
        return { ...cached, cached: true, reusedEpisode: false, cacheKey };
    }

    if (episodeKey && episodeKey !== cacheKey) {
        const epCached = await getCachedTranslation(episodeKey);
        if (epCached) {
            log('info', `[aiTranslate] Reusing cached episode translation ${episodeKey} for new release (${cacheKey.slice(0, 22)})`);
            return { ...epCached, cached: true, reusedEpisode: true, cacheKey: episodeKey };
        }
    }

    if (inFlight.has(cacheKey)) {
        return inFlight.get(cacheKey);
    }
    if (episodeKey && inFlight.has(episodeKey)) {
        return inFlight.get(episodeKey);
    }

    const work = (async () => {
        const keys = getEffectiveGeminiKeys(apiKey);
        const orKey = openrouterKey || null;
        if (keys.length === 0 && !orKey) {
            throw new Error('AI API key is not configured');
        }
        const systemPrompt = buildSystemPrompt(dl);
        const reqOpts = { systemPrompt, openrouterKey: orKey };

        const parsed = parseSubtitleBlocks(content, format);
        const cleanedCues = [];
        for (const c of parsed.cues) {
            const extracted = extractSdhCue(c.text);
            if (!extracted.text || !/[A-Za-z0-9\u0600-\u06FF]/.test(extracted.text)) continue;
            cleanedCues.push({
                ...c,
                id: cleanedCues.length + 1,
                prefix: format === 'vtt' ? c.prefix : [String(cleanedCues.length + 1)],
                text: extracted.text,
                speaker: extracted.speaker
            });
        }
        const cleanedParsed = { headerBlocks: parsed.headerBlocks, cues: cleanedCues };
        const nonEmptyCues = cleanedCues;
        if (nonEmptyCues.length === 0) {
            throw new Error('No subtitle dialogue cues found to translate');
        }

        const effectiveImdbId = resolveEffectiveImdbId(imdbId, episodeKey, contextTitle);
        const tmdbRaw = effectiveImdbId
            ? await fetchTmdbTranslationContext({ imdbId: effectiveImdbId, season, episode }).catch(() => null)
            : null;
        const mediaContext = formatTmdbContextForPayload(tmdbRaw);

        const batchSize = getBatchSize();
        const prevOverlap = getContextOverlap();
        const nextOverlap = getNextContextOverlap(prevOverlap);
        const effectiveConcurrency = isSequentialOverlapEnabled() ? 1 : getConcurrency();

        const batches = [];
        for (let i = 0; i < nonEmptyCues.length; i += batchSize) {
            batches.push(nonEmptyCues.slice(i, i + batchSize));
        }

        const keyPool = keys.map((k) => ({ key: k, tag: keyTag(k), ai: new GoogleGenAI({ apiKey: k }) }));
        const modelCandidates = getModelCandidates();
        const activeModelIdx = pickStartModelIdx(modelCandidates);
        let usedModel = modelCandidates[activeModelIdx];
        const translatedMap = new Map();
        const startedAt = Date.now();
        const progressKeys = [cacheKey, episodeKey];

        // Resume any previously completed cues if an earlier attempt was interrupted mid-movie
        const savedEntries = loadPartialProgress(cacheKey) || (episodeKey ? loadPartialProgress(episodeKey) : null);
        if (savedEntries && savedEntries.length > 0) {
            const validIds = new Set(nonEmptyCues.map(c => c.id));
            for (const [cid, ctext] of savedEntries) {
                if (validIds.has(cid) && typeof ctext === 'string' && ctext.length > 0) {
                    translatedMap.set(cid, ctext);
                }
            }
            if (translatedMap.size > 0) {
                log('info', `[aiTranslate] Resuming from ${translatedMap.size}/${nonEmptyCues.length} saved cues (${cacheKey.slice(0, 22)})`);
            }
        }

        updateProgress(progressKeys, translatedMap.size, nonEmptyCues.length, startedAt);

        const pendingBatches = batches
            .map((batch, idx) => ({ batch, startIdx: idx * batchSize, batchNum: idx + 1 }))
            .filter(({ batch }) => batch.some(c => !translatedMap.has(c.id)));

        const runSingleBatch = async (item) => {
            const todo = item.batch.filter(c => !translatedMap.has(c.id));
            if (todo.length === 0) return;
            const payload = buildBatchPayload(nonEmptyCues, item.startIdx, todo, contextTitle, {
                mediaContext,
                translatedMap,
                prevOverlap,
                nextOverlap
            });
            const res = await requestBatchTranslation(keyPool, modelCandidates, activeModelIdx, payload, reqOpts);
            usedModel = res.model;
            const c = collectVerifiedTranslations(todo, res.translations, translatedMap);
            if (targetLang === 'ara') {
            const flaggedCues = nonEmptyCues.filter((c) => {
                const tr = translatedMap.get(c.id);
                return tr && detectArabicTranslationIssues(c.text, tr, { dialect: dl }).length > 0;
            }).slice(0, 25);

            if (flaggedCues.length > 0) {
                try {
                    const qaRepairNotes = {};
                    for (const c of flaggedCues) {
                        qaRepairNotes[c.id] = detectArabicTranslationIssues(c.text, translatedMap.get(c.id), { dialect: dl }).join('; ');
                    }
                    const payload = {
                        context: contextTitle || 'TV Series / Movie',
                        qa_repair_notes: qaRepairNotes
                    };
                    if (mediaContext) payload.media_context = mediaContext;
                    payload.lines = flaggedCues.map(c => (
                        c.speaker
                            ? { id: c.id, speaker: c.speaker, text: c.text, current_translation: translatedMap.get(c.id) }
                            : { id: c.id, text: c.text, current_translation: translatedMap.get(c.id) }
                    ));
                    const res = await requestBatchTranslation(keyPool, modelCandidates, activeModelIdx, payload, reqOpts);
                    const qaStats = collectVerifiedTranslations(flaggedCues, res.translations, translatedMap, {
                        acceptOnlyIfFewerIssues: true,
                        dialect: dl
                    });
                    log('info', `[aiTranslate] Arabic QA repair pass: ${qaStats.accepted}/${flaggedCues.length} improved`);
                } catch (err) {
                    log('debug', `[aiTranslate] Arabic QA repair pass skipped: ${err.message}`);
                }
            }
        }

        savePartialProgress(cacheKey, translatedMap);
            updateProgress(progressKeys, translatedMap.size, nonEmptyCues.length, startedAt);
            if (c.rejected > 0) log('warn', `[aiTranslate] Batch ${item.batchNum}/${batches.length} rejected ${c.rejected} misaligned cues (will retry)`);
        };

        if (pendingBatches.length > 0) {
            await runPool(pendingBatches, effectiveConcurrency, async (item) => {
                try {
                    await runSingleBatch(item);
                } catch (err) {
                    log('warn', `[aiTranslate] Batch ${item.batchNum}/${batches.length} failed: ${err.message}`);
                }
            });
        }

        // Up to 2 small-batch retry passes for any omitted or rejected (misaligned) cues
        for (let pass = 0; pass < 2; pass++) {
            const missedCues = nonEmptyCues.filter(c => !translatedMap.has(c.id) && /[A-Za-z]{2,}/.test(c.text));
            if (missedCues.length === 0 || missedCues.length > nonEmptyCues.length * 0.7) break;
            const retrySize = pass === 0 ? 20 : 10;
            const retryBatches = [];
            for (let i = 0; i < missedCues.length; i += retrySize) {
                retryBatches.push(missedCues.slice(i, i + retrySize));
            }
            await runPool(retryBatches, effectiveConcurrency, async (batch) => {
                try {
                    const anchorIdx = Math.max(0, batch[0].id - 1);
                    const priorCues = anchorIdx > 0
                        ? nonEmptyCues.slice(Math.max(0, anchorIdx - 3), anchorIdx).map(c => formatContextCue(c, translatedMap))
                        : [];
                    const payload = {
                        context: contextTitle || 'TV Series / Movie'
                    };
                    if (mediaContext) payload.media_context = mediaContext;
                    if (priorCues.length > 0) payload.previous_context = priorCues;
                    payload.lines = batch.map(c => (c.speaker ? { id: c.id, speaker: c.speaker, text: c.text } : { id: c.id, text: c.text }));
                    const res = await requestBatchTranslation(keyPool, modelCandidates, activeModelIdx, payload, reqOpts);
                    collectVerifiedTranslations(batch, res.translations, translatedMap);
                } catch (err) {
                    log('debug', `[aiTranslate] Retry pass ${pass + 1} batch failed: ${err.message}`);
                }
            });
        }

        savePartialProgress(cacheKey, translatedMap);
        const minAcceptable = Math.max(1, Math.floor(nonEmptyCues.length * 0.6));
        if (translatedMap.size < minAcceptable) {
            throw new Error(`Translation incomplete (${translatedMap.size}/${nonEmptyCues.length} cues; progress saved)`);
        }

        partialBatchCache.delete(cacheKey);
        if (episodeKey) partialBatchCache.delete(episodeKey);
        const outContent = rebuildSubtitleBlocks(cleanedParsed, translatedMap, format);
        await saveCachedTranslation(cacheKey, {
            sourceUrl,
            targetLang,
            model: usedModel,
            cueCount: cleanedParsed.cues.length,
            content: outContent
        });
        if (episodeKey && episodeKey !== cacheKey) {
            await saveCachedTranslation(episodeKey, {
                sourceUrl,
                targetLang,
                model: usedModel,
                cueCount: cleanedParsed.cues.length,
                content: outContent
            });
        }

        log('info', `[aiTranslate] Translated ${translatedMap.size}/${nonEmptyCues.length} clean dialogue cues (stripped ${parsed.cues.length - cleanedParsed.cues.length} SDH cues) in ${Date.now() - startedAt}ms via ${usedModel} (${cacheKey.slice(0, 22)})`);
        return {
            content: outContent,
            model: usedModel,
            cueCount: cleanedParsed.cues.length,
            translatedCount: translatedMap.size,
            cached: false,
            reusedEpisode: false,
            cacheKey
        };
    })();

    inFlight.set(cacheKey, work);
    if (episodeKey && episodeKey !== cacheKey) inFlight.set(episodeKey, work);
    try {
        return await work;
    } finally {
        clearProgress([cacheKey, episodeKey]);
        inFlight.delete(cacheKey);
        if (episodeKey && episodeKey !== cacheKey) inFlight.delete(episodeKey);
    }
}

function parseBlockStartEndMs(timeLine) {
    const m = String(timeLine || '').match(/(\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3})/);
    if (!m) return null;
    const toMs = (t) => {
        const parts = t.replace(',', '.').split(':');
        if (parts.length === 2) return Math.round(((+parts[0]) * 60 + parseFloat(parts[1])) * 1000);
        if (parts.length === 3) return Math.round(((+parts[0]) * 3600 + (+parts[1]) * 60 + parseFloat(parts[2])) * 1000);
        return NaN;
    };
    const startMs = toMs(m[1]);
    const endMs = toMs(m[2]);
    return (Number.isFinite(startMs) && Number.isFinite(endMs)) ? { startMs, endMs } : null;
}

function normalizeArabicCompare(text) {
    return String(text || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[\u064B-\u065F\u0670\u200e\u200f\u202a-\u202e]/g, '')
        .replace(/[^\u0600-\u06FFa-zA-Z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function formatTimeLineForFormat(startMs, endMs, format) {
    const fmtMs = (ms) => {
        const clamped = Math.max(0, Math.round(ms));
        const h = Math.floor(clamped / 3600000);
        const m = Math.floor((clamped % 3600000) / 60000);
        const s = Math.floor((clamped % 60000) / 1000);
        const millis = clamped % 1000;
        const sep = format === 'vtt' ? '.' : ',';
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(millis).padStart(3, '0')}`;
    };
    return `${fmtMs(startMs)} --> ${fmtMs(endMs)}`;
}

async function mergeOnScreenSignsIntoArabic({ arabicContent, signsSrt, signsLang = 'eng', format = 'srt', apiKey = null, openrouterKey = null, dialect = 'fusha', contextTitle = '', signsCacheKey = null }) {
    try {
        if (!arabicContent || !signsSrt) return { content: arabicContent, addedCount: 0, cached: false };
        const parsedSigns = parseSubtitleBlocks(signsSrt, 'srt');
        const signCues = [];
        for (const c of parsedSigns.cues) {
            const cleaned = extractSdhCue(c.text).text;
            const span = parseBlockStartEndMs(c.timeLine);
            if (!cleaned || !span || !/[A-Za-z0-9\u0600-\u06FF]/.test(cleaned)) continue;
            signCues.push({ id: signCues.length + 1, startMs: span.startMs, endMs: span.endMs, text: cleaned });
        }
        if (signCues.length === 0 || signCues.length > 80) {
            return { content: arabicContent, addedCount: 0, cached: false };
        }

        const dl = normalizeDialect(dialect);
        let translatedById = new Map();
        let usedCache = false;

        if (signsLang === 'ara') {
            for (const sc of signCues) translatedById.set(sc.id, sc.text);
        } else {
            const hash = crypto.createHash('sha256').update(signsSrt).digest('hex').slice(0, 20);
            const fullCacheKey = `signs:${signsCacheKey || hash}::ara:${dl}`;
            const cachedSigns = await getCachedTranslation(fullCacheKey).catch(() => null);
            if (cachedSigns && cachedSigns.content) {
                try {
                    const obj = JSON.parse(cachedSigns.content);
                    for (const [k, v] of Object.entries(obj)) translatedById.set(Number(k), String(v));
                    usedCache = true;
                } catch (_) {}
            }
            if (translatedById.size === 0) {
                const keys = getEffectiveGeminiKeys(apiKey);
                if (keys.length === 0 && !openrouterKey) {
                    return { content: arabicContent, addedCount: 0, cached: false };
                }
                const keyPool = keys.map((k) => ({ key: k, tag: keyTag(k), ai: new GoogleGenAI({ apiKey: k }) }));
                const modelCandidates = getModelCandidates();
                const startModelIdx = pickStartModelIdx(modelCandidates);
                const systemPrompt = [
                    'You translate concise on-screen text, signs, titles, and text messages from movies/series into natural Arabic subtitles.',
                    DIALECT_STYLE_LINE[dl] || DIALECT_STYLE_LINE.fusha,
                    'Return ONLY valid JSON: {"translations": [{"id": number, "src": string, "to": "n", "text": string}]}.'
                ].join('\n');
                const payload = {
                    context: contextTitle || 'On-screen text & signs',
                    lines: signCues.map((c) => ({ id: c.id, text: c.text }))
                };
                const res = await requestBatchTranslation(keyPool, modelCandidates, startModelIdx, payload, { systemPrompt, openrouterKey });
                collectVerifiedTranslations(signCues, res.translations, translatedById);
                if (translatedById.size > 0) {
                    const obj = {};
                    for (const [k, v] of translatedById.entries()) obj[k] = v;
                    saveCachedTranslation(fullCacheKey, {
                        sourceUrl: signsCacheKey || hash,
                        targetLang: 'ara',
                        model: res.model,
                        cueCount: signCues.length,
                        content: JSON.stringify(obj)
                    }).catch(() => {});
                }
            }
        }

        if (translatedById.size === 0) {
            return { content: arabicContent, addedCount: 0, cached: usedCache };
        }

        const parsedMain = parseSubtitleBlocks(arabicContent, format);
        const mergedCues = parsedMain.cues.map((c) => {
            const span = parseBlockStartEndMs(c.timeLine);
            return {
                startMs: span ? span.startMs : 0,
                endMs: span ? span.endMs : 0,
                timeLine: c.timeLine,
                prefix: c.prefix,
                text: c.text
            };
        });

        let addedCount = 0;
        for (const sc of signCues) {
            const arSign = translatedById.get(sc.id);
            if (!arSign) continue;
            const normSign = normalizeArabicCompare(arSign);
            if (!normSign) continue;
            const duplicate = mergedCues.some((m) => {
                if (Math.abs(m.startMs - sc.startMs) > 2000) return false;
                const normMain = normalizeArabicCompare(m.text);
                return normMain && (normMain.includes(normSign) || normSign.includes(normMain));
            });
            if (duplicate) continue;
            mergedCues.push({
                startMs: sc.startMs,
                endMs: sc.endMs,
                timeLine: formatTimeLineForFormat(sc.startMs, sc.endMs, format),
                prefix: [],
                text: arSign
            });
            addedCount++;
        }

        if (addedCount === 0) {
            return { content: arabicContent, addedCount: 0, cached: usedCache };
        }

        mergedCues.sort((a, b) => a.startMs - b.startMs);
        const rebuiltCues = mergedCues.map((c, idx) => ({
            id: idx + 1,
            prefix: format === 'vtt' ? c.prefix : [String(idx + 1)],
            timeLine: c.timeLine,
            text: c.text
        }));
        const translatedMap = new Map(rebuiltCues.map((c) => [c.id, c.text]));
        const outContent = rebuildSubtitleBlocks({ headerBlocks: parsedMain.headerBlocks, cues: rebuiltCues }, translatedMap, format);
        return { content: outContent, addedCount, cached: usedCache };
    } catch (err) {
        log('debug', `[aiTranslate] mergeOnScreenSignsIntoArabic skipped: ${err.message}`);
        return { content: arabicContent, addedCount: 0, cached: false };
    }
}

module.exports = {
    isLeakedAiMarker,
    detectArabicTranslationIssues,
    normalizeTranslationSourceKey,
    normalizeEpisodeTranslationKey,
    normalizeArabicTashkeel,
    extractSdhCue,
    parseSubtitleBlocks,
    rebuildSubtitleBlocks,
    translateSubtitleWithGemini,
    mergeOnScreenSignsIntoArabic,
    getCachedTranslation,
    getTranslationProgress,
    parseGeminiKeys
};
