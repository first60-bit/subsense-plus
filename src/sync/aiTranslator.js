'use strict';

const crypto = require('crypto');
const { GoogleGenAI } = require('@google/genai');
const { log } = require('../../src/utils');
const { metaDb } = require('../infra/db');

const BATCH_SIZE = 60;
const CONCURRENCY = 8;
const MEM_CACHE_MAX = 80;
const VOLATILE_QUERY_PARAMS = ['tok', 'tk', 'key', 'k', 'sig', 'exp'];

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
        'gemini-3.5-flash-lite',
        'gemini-4-hydrogen',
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
        const translatedText = translatedMap.has(cue.id) ? translatedMap.get(cue.id) : cue.text;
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

/**
 * Strip SDH/HI (Hearing Impaired) sound effects, actor action descriptions, music cues,
 * and ALL-CAPS speaker prefixes before AI translation so only clean spoken dialogue remains.
 */
function stripSdhCueText(rawText) {
    if (!rawText) return '';
    let s = String(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // Remove bracketed [...] and parenthetical (...) SDH descriptions (including multi-line ones)
    s = s.replace(/\[[^\]]*\]/g, '');
    s = s.replace(/\([^)]*\)/g, '');
    // Process line by line for music notes, speaker prefixes, and stray formatting
    const lines = s.split('\n').map((line) => {
        let l = line.trim();
        // Drop pure music/lyric lines containing music symbols
        if (/[♪♫♬♩]/.test(l)) return '';
        // Strip ALL-CAPS speaker labels at start of line, e.g. "BETTY:" or "- MAN 1:"
        l = l.replace(/^(-\s*)?(?:<i>)?\s*[A-Z][A-Z0-9 .\x27-]{1,22}:\s*/g, (_, dash) => (dash || ''));
        // Clean empty italic/font tags left behind
        l = l.replace(/<\/?i>\s*<\/?i>/gi, '').replace(/^<i>\s*<\/i>$/i, '');
        // Clean stray leading/trailing hyphens or empty punctuation
        l = l.replace(/^[-–—\s]+$/, '').replace(/\s{2,}/g, ' ').trim();
        return l;
    }).filter(Boolean);
    return lines.join('\n').trim();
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
                    text: { type: 'string' }
                },
                required: ['id', 'src', 'text']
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
        '4. Translate SPOKEN DIALOGUE ONLY. Use adjacent cues for conversational context (Arabic masculine/feminine pronouns, tone, idioms) and preserve intentional line breaks (`\\n`) and HTML tags. Do NOT add or translate sound effects, actor actions, stage directions, music notes, or character name labels.',
        '5. If `previous_context` or `next_context` arrays are provided, treat them as READ-ONLY surrounding dialogue to preserve speaker gender, pronouns, and sentence continuity. NEVER include context lines in `translations`; output ONLY the exact `id`s present in `lines`.',
        '6. Return ONLY valid JSON matching the schema: {"translations": [{"id": number, "src": string, "text": string}]}.'
    ].join('\n');
}

const SYSTEM_PROMPT = [
    'You are an expert Arabic subtitle translator for movies and TV series.',
    'Translate every cue in `lines` into natural, fluent, concise Modern Standard Arabic suitable for screen subtitles.',
    'STRICT 1-TO-1 ALIGNMENT RULES (CRITICAL):',
    '1. For EVERY input cue, first copy its exact `id` and the first 2-4 words of its English text into `src`, then put the Arabic translation of ONLY that cue in `text`.',
    '2. Many cues are fragments of one sentence split across 2-3 consecutive timestamps (e.g. live TV captions). Translate ONLY the words belonging to that exact cue `id` so timing stays 100% locked.',
    '3. NEVER merge two consecutive cues into one `id`. NEVER skip or shift any `id`. Output array MUST have the exact same length and exact same `id` values as input.',
    '4. Translate SPOKEN DIALOGUE ONLY. Use adjacent cues for conversational context (Arabic masculine/feminine pronouns, tone, idioms) and preserve intentional line breaks (`\\n`) and HTML tags. Do NOT add or translate sound effects, actor actions, stage directions, music notes, or character name labels.',
    '5. If `previous_context` or `next_context` arrays are provided, treat them as READ-ONLY surrounding dialogue to preserve speaker gender, pronouns, and sentence continuity. NEVER include context lines in `translations`; output ONLY the exact `id`s present in `lines`.',
    '6. Return ONLY valid JSON matching the schema.'
].join('\n');

function buildBatchPayload(allCues, startIdx, batch, contextTitle) {
    const prevContext = startIdx > 0
        ? allCues.slice(Math.max(0, startIdx - 3), startIdx).map(c => c.text)
        : [];
    const nextStart = startIdx + batch.length;
    const nextContext = nextStart < allCues.length
        ? allCues.slice(nextStart, nextStart + 2).map(c => c.text)
        : [];
    const payload = {
        context: contextTitle || 'TV Series / Movie'
    };
    if (prevContext.length > 0) payload.previous_context = prevContext;
    if (nextContext.length > 0) payload.next_context = nextContext;
    payload.lines = batch.map(c => ({ id: c.id, text: c.text }));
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

function collectVerifiedTranslations(batch, translations, translatedMap) {
    const byId = new Map(batch.map(c => [c.id, c]));
    let accepted = 0;
    let rejected = 0;
    for (const item of translations) {
        if (!item || typeof item.id !== 'number' || typeof item.text !== 'string') continue;
        const cue = byId.get(item.id);
        if (!cue) continue;
        if (item.src !== undefined && !isAlignedAnchor(cue.text, item.src)) {
            rejected++;
            continue;
        }
        translatedMap.set(item.id, item.text);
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
            'HTTP-Referer': process.env.SUBSENSE_BASE_URL || 'https://subsense.jedbaba.site',
            'X-Title': 'SubSense+ v4.1'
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

async function requestBatchTranslation(ai, modelCandidates, startModelIdx, payloadObj, opts = {}) {
    const systemPrompt = opts.systemPrompt || SYSTEM_PROMPT;
    const openrouterKey = opts.openrouterKey || null;

    if (!ai && openrouterKey) {
        return requestOpenRouterBatch(openrouterKey, systemPrompt, payloadObj);
    }

    let modelIdx = startModelIdx;
    let attempt = 0;

    while (modelIdx < modelCandidates.length) {
        const model = modelCandidates[modelIdx];
        try {
            const interaction = await ai.interactions.create({
                model,
                store: false,
                system_instruction: systemPrompt,
                input: JSON.stringify(payloadObj),
                response_format: {
                    type: 'text',
                    mime_type: 'application/json',
                    schema: BATCH_RESPONSE_SCHEMA
                }
            });
            const rawText = extractOutputText(interaction);
            if (!rawText) throw new Error('Empty response from Gemini');
            const parsed = JSON.parse(rawText);
            if (!parsed || !Array.isArray(parsed.translations)) {
                throw new Error('Malformed translations JSON');
            }
            return { model, modelIdx, translations: parsed.translations };
        } catch (err) {
            if (isModelError(err) && modelIdx + 1 < modelCandidates.length) {
                log('warn', `[aiTranslate] Model ${model} unavailable (${err.message}), trying fallback`);
                modelIdx++;
                attempt = 0;
                continue;
            }
            if (isTransientError(err)) {
                if (attempt < 2) {
                    attempt++;
                    await new Promise(r => setTimeout(r, 1200 * attempt));
                    continue;
                }
                if (modelIdx + 1 < modelCandidates.length) {
                    log('warn', `[aiTranslate] Model ${model} overloaded (${err.message}), failing over to ${modelCandidates[modelIdx + 1]}`);
                    modelIdx++;
                    attempt = 0;
                    continue;
                }
            }
            if (openrouterKey) {
                log('warn', `[aiTranslate] Gemini failed (${err.message}), failing over to OpenRouter`);
                return requestOpenRouterBatch(openrouterKey, systemPrompt, payloadObj);
            }
            throw err;
        }
    }
    if (openrouterKey) {
        return requestOpenRouterBatch(openrouterKey, systemPrompt, payloadObj);
    }
    throw new Error('No working AI translation model available');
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

/**
 * Translate a subtitle file into Arabic using Gemini with persistent DB caching and in-flight coalescing.
 */
async function translateSubtitleWithGemini({ content, format = 'srt', sourceUrl = '', targetLang = 'ara', apiKey = null, openrouterKey = null, dialect = 'fusha', contextTitle = '', episodeKey = null }) {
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
        const key = apiKey || process.env.GEMINI_API_KEY;
        const orKey = openrouterKey || null;
        if (!key && !orKey) {
            throw new Error('AI API key is not configured');
        }
        const systemPrompt = buildSystemPrompt(dl);
        const reqOpts = { systemPrompt, openrouterKey: orKey };

        const parsed = parseSubtitleBlocks(content, format);
        const cleanedCues = [];
        for (const c of parsed.cues) {
            const cleanText = stripSdhCueText(c.text);
            if (!cleanText || !/[A-Za-z0-9\u0600-\u06FF]/.test(cleanText)) continue;
            cleanedCues.push({
                ...c,
                id: cleanedCues.length + 1,
                prefix: format === 'vtt' ? c.prefix : [String(cleanedCues.length + 1)],
                text: cleanText
            });
        }
        const cleanedParsed = { headerBlocks: parsed.headerBlocks, cues: cleanedCues };
        const nonEmptyCues = cleanedCues;
        if (nonEmptyCues.length === 0) {
            throw new Error('No subtitle dialogue cues found to translate');
        }

        const batches = [];
        for (let i = 0; i < nonEmptyCues.length; i += BATCH_SIZE) {
            batches.push(nonEmptyCues.slice(i, i + BATCH_SIZE));
        }

        const ai = key ? new GoogleGenAI({ apiKey: key }) : null;
        const modelCandidates = getModelCandidates();
        let activeModelIdx = 0;
        let usedModel = modelCandidates[0];
        const translatedMap = new Map();
        const startedAt = Date.now();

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

        const pendingBatches = batches
            .map((batch, idx) => ({ batch, startIdx: idx * BATCH_SIZE, batchNum: idx + 1 }))
            .filter(({ batch }) => batch.some(c => !translatedMap.has(c.id)));

        if (pendingBatches.length > 0) {
            const firstItem = pendingBatches[0];
            const firstTodo = firstItem.batch.filter(c => !translatedMap.has(c.id));
            const firstPayload = buildBatchPayload(nonEmptyCues, firstItem.startIdx, firstTodo, contextTitle);
            const firstRes = await requestBatchTranslation(ai, modelCandidates, activeModelIdx, firstPayload, reqOpts);
            activeModelIdx = firstRes.modelIdx;
            usedModel = firstRes.model;
            const c1 = collectVerifiedTranslations(firstTodo, firstRes.translations, translatedMap);
            savePartialProgress(cacheKey, translatedMap);
            if (c1.rejected > 0) log('warn', `[aiTranslate] Batch ${firstItem.batchNum} rejected ${c1.rejected} misaligned cues (will retry)`);

            if (pendingBatches.length > 1) {
                const rest = pendingBatches.slice(1);
                await runPool(rest, CONCURRENCY, async (item) => {
                    try {
                        const todo = item.batch.filter(c => !translatedMap.has(c.id));
                        if (todo.length === 0) return;
                        const payload = buildBatchPayload(nonEmptyCues, item.startIdx, todo, contextTitle);
                        const res = await requestBatchTranslation(ai, modelCandidates, activeModelIdx, payload, reqOpts);
                        usedModel = res.model;
                        const c = collectVerifiedTranslations(todo, res.translations, translatedMap);
                        savePartialProgress(cacheKey, translatedMap);
                        if (c.rejected > 0) log('warn', `[aiTranslate] Batch ${item.batchNum}/${batches.length} rejected ${c.rejected} misaligned cues (will retry)`);
                    } catch (err) {
                        log('warn', `[aiTranslate] Batch ${item.batchNum}/${batches.length} failed: ${err.message}`);
                    }
                });
            }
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
            await runPool(retryBatches, CONCURRENCY, async (batch) => {
                try {
                    const payload = {
                        context: contextTitle || 'TV Series / Movie',
                        lines: batch.map(c => ({ id: c.id, text: c.text }))
                    };
                    const res = await requestBatchTranslation(ai, modelCandidates, activeModelIdx, payload, reqOpts);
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
        inFlight.delete(cacheKey);
        if (episodeKey && episodeKey !== cacheKey) inFlight.delete(episodeKey);
    }
}

module.exports = {
    normalizeTranslationSourceKey,
    normalizeEpisodeTranslationKey,
    parseSubtitleBlocks,
    rebuildSubtitleBlocks,
    translateSubtitleWithGemini,
    getCachedTranslation
};
