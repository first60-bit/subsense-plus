'use strict';

/**
 * Direct Audio-to-Subtitle generator using ffmpeg 90s audio segmentation + Gemini Flash-Lite.
 * Used automatically when:
 *   1) A video has no extractable text subtitle track (e.g. PGS bitmap only or no subtitle streams),
 *   2) The embedded subtitle track is corrupted / from the wrong show (0 audio anchor matches), or
 *   3) The embedded subtitle is a live-TV stenographer track with severe/variable lag.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { log } = require('../utils');

const execFileAsync = promisify(execFile);

const CHUNK_SEC = 90;
const CONCURRENCY = 6;
const CALL_TIMEOUT_MS = 45000;
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

const CHUNK_SCHEMA = {
    type: 'object',
    properties: {
        cues: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    start: { type: 'number' },
                    end: { type: 'number' },
                    en: { type: 'string' },
                    ar: { type: 'string' }
                },
                required: ['start', 'end', 'en', 'ar']
            }
        }
    },
    required: ['cues']
};

const CHUNK_PROMPT = [
    `Listen carefully to this ${CHUNK_SEC}-second TV/movie audio clip (timestamps 0.0 to ${CHUNK_SEC}.0 seconds).`,
    'Generate accurate, well-timed subtitle cues for all spoken dialogue and vocal lyrics.',
    'STRICT SUBTITLE TIMING & FORMATTING RULES:',
    `1. Give exact start and end seconds (0.0 to ${CHUNK_SEC}.0, one decimal place) matching when the words are actually heard.`,
    '2. Keep each cue short and readable on TV: 1.2 to 4.5 seconds duration, maximum 12 words per cue. Split longer sentences into multiple consecutive cues.',
    '3. Put the exact English transcript in `en` and natural, fluent Modern Standard Arabic subtitle translation in `ar`.',
    '4. Skip pure crowd cheering, applause, or instrumental music with no spoken words.',
    '5. Cues must be in chronological order with non-overlapping timestamps.'
].join('\n');

function fmtSrtTime(sec) {
    const msTotal = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor(msTotal / 60000) % 60;
    const s = Math.floor(msTotal / 1000) % 60;
    const ms = msTotal % 1000;
    const pad = (n, w) => String(n).padStart(w, '0');
    return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms, 3)}`;
}

async function probeFileDurationSec(filePath) {
    try {
        const { stdout } = await execFileAsync('ffprobe', [
            '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath
        ], { timeout: 15000 });
        const d = parseFloat(String(stdout).trim());
        return Number.isFinite(d) && d > 0 ? d : CHUNK_SEC;
    } catch (_) {
        return CHUNK_SEC;
    }
}

async function segmentAudioToMp3Chunks(fileUrl, authHeader, tmpDir) {
    const hdr = authHeader ? `Authorization: ${authHeader}\r\n` : null;
    const outPattern = path.join(tmpDir, 'chunk_%04d.mp3');
    const args = ['-nostdin', '-nostats', '-hide_banner', '-v', 'error'];
    if (hdr) args.push('-headers', hdr);
    args.push(
        '-i', fileUrl,
        '-vn', '-sn',
        '-ac', '1', '-ar', '16000', '-b:a', '32k',
        '-f', 'segment',
        '-segment_time', String(CHUNK_SEC),
        '-reset_timestamps', '1',
        outPattern
    );
    await execFileAsync('ffmpeg', args, { timeout: 15 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });

    const files = fs.readdirSync(tmpDir)
        .filter(f => /^chunk_\d+\.mp3$/.test(f))
        .sort();

    const chunks = [];
    let offsetSec = 0;
    for (let i = 0; i < files.length; i++) {
        const fullPath = path.join(tmpDir, files[i]);
        const durSec = await probeFileDurationSec(fullPath);
        chunks.push({ index: i, path: fullPath, offsetSec, durSec });
        offsetSec += durSec;
    }
    return chunks;
}

async function transcribeChunkWithGemini(ai, chunkPath, durSec, contextTitle) {
    const buf = fs.readFileSync(chunkPath);
    if (buf.length < 4000) return [];
    const b64 = buf.toString('base64');
    const prompt = contextTitle
        ? `Show/Movie context: ${contextTitle}\n${CHUNK_PROMPT}`
        : CHUNK_PROMPT;

    for (let attempt = 0; attempt < 3; attempt++) {
        const model = MODELS[attempt % MODELS.length];
        try {
            const res = await Promise.race([
                ai.models.generateContent({
                    model,
                    contents: [
                        { inlineData: { mimeType: 'audio/mp3', data: b64 } },
                        { text: prompt }
                    ],
                    config: {
                        responseMimeType: 'application/json',
                        responseSchema: CHUNK_SCHEMA,
                        temperature: 0
                    }
                }),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), CALL_TIMEOUT_MS))
            ]);
            const parsed = JSON.parse(res.text || '{}');
            if (!Array.isArray(parsed.cues)) return [];
            const maxS = Math.max(CHUNK_SEC + 2, durSec + 1);
            return parsed.cues.filter(c =>
                c && typeof c.start === 'number' && typeof c.end === 'number' &&
                c.start >= 0 && c.end > c.start && c.start < maxS &&
                typeof c.en === 'string' && c.en.trim().length > 0 &&
                typeof c.ar === 'string' && c.ar.trim().length > 0
            );
        } catch (err) {
            log('debug', `[audioTranscribe] chunk attempt ${attempt + 1} (${model}) failed: ${String(err.message).slice(0, 120)}`);
            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
        }
    }
    return [];
}

async function runPool(items, concurrency, worker) {
    let idx = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (idx < items.length) {
            const cur = idx++;
            await worker(items[cur], cur);
        }
    });
    await Promise.all(runners);
}

/**
 * Split any overly long cue (>6.5s and >80 chars) into 2 proportional sub-cues
 * so subtitles never sit as a huge paragraph on screen.
 */
function normalizeAndSplitCues(rawCues) {
    const out = [];
    for (const c of rawCues) {
        const dur = Math.min(7.0, Math.max(1.0, c.end - c.start));
        const end = c.start + dur;
        const en = c.en.replace(/\s+/g, ' ').trim();
        const ar = c.ar.replace(/\s+/g, ' ').trim();
        if (!en || !ar) continue;

        if (dur >= 5.2 && en.length > 70 && ar.length > 55) {
            const enWords = en.split(' ');
            const arWords = ar.split(' ');
            if (enWords.length >= 8 && arWords.length >= 6) {
                const midT = +(c.start + dur / 2).toFixed(2);
                const eMid = Math.ceil(enWords.length / 2);
                const aMid = Math.ceil(arWords.length / 2);
                out.push({ start: c.start, end: midT - 0.05, en: enWords.slice(0, eMid).join(' '), ar: arWords.slice(0, aMid).join(' ') });
                out.push({ start: midT, end, en: enWords.slice(eMid).join(' '), ar: arWords.slice(aMid).join(' ') });
                continue;
            }
        }
        out.push({ start: c.start, end, en, ar });
    }

    out.sort((a, b) => a.start - b.start);
    for (let i = 1; i < out.length; i++) {
        if (out[i].start < out[i - 1].end + 0.04) {
            if (out[i - 1].end - 0.04 > out[i - 1].start + 0.7) {
                out[i - 1].end = +(out[i].start - 0.04).toFixed(2);
            } else {
                out[i].start = +(out[i - 1].end + 0.04).toFixed(2);
                if (out[i].end <= out[i].start + 0.8) out[i].end = +(out[i].start + 1.2).toFixed(2);
            }
        }
    }
    return out;
}

function buildSrtFromCues(cues, field) {
    const blocks = [];
    let idx = 1;
    for (const c of cues) {
        const text = String(c[field] || '').trim();
        if (!text) continue;
        blocks.push(`${idx++}\n${fmtSrtTime(c.start)} --> ${fmtSrtTime(c.end)}\n${text}`);
    }
    return blocks.join('\n\n') + '\n';
}

async function transcribeAndTranslateFromAudio({ fileUrl, authHeader, apiKey, contextTitle = '', onProgress = null }) {
    const key = apiKey || process.env.GEMINI_API_KEY;
    if (!key) throw new Error('GEMINI_API_KEY not configured');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsense-aud-'));
    const t0 = Date.now();
    try {
        if (onProgress) onProgress('جاري استخراج المسار الصوتي من الفيديو...');
        const chunks = await segmentAudioToMp3Chunks(fileUrl, authHeader, tmpDir);
        if (chunks.length === 0) throw new Error('No audio segments extracted from video');
        log('info', `[audioTranscribe] segmented ${chunks.length} audio chunks in ${Math.round((Date.now() - t0) / 1000)}s (${contextTitle})`);

        const { GoogleGenAI } = require('@google/genai');
        const ai = new GoogleGenAI({ apiKey: key });
        const perChunk = new Array(chunks.length);
        let doneCount = 0;

        await runPool(chunks, CONCURRENCY, async (ch, i) => {
            const relCues = await transcribeChunkWithGemini(ai, ch.path, ch.durSec, contextTitle);
            perChunk[i] = relCues.map(c => ({
                start: +(ch.offsetSec + c.start).toFixed(2),
                end: +(ch.offsetSec + c.end).toFixed(2),
                en: c.en,
                ar: c.ar
            }));
            doneCount++;
            if (onProgress) {
                onProgress(`جاري تفريغ وترجمة الصوت بالذكاء الاصطناعي (${doneCount}/${chunks.length})...`);
            }
        });

        const allCues = normalizeAndSplitCues(perChunk.flat().filter(Boolean));
        if (allCues.length < 20) {
            throw new Error(`Audio transcription produced too few cues (${allCues.length})`);
        }
        const enSrt = buildSrtFromCues(allCues, 'en');
        const arSrt = buildSrtFromCues(allCues, 'ar');
        log('info', `[audioTranscribe] generated ${allCues.length} synced cues in ${Math.round((Date.now() - t0) / 1000)}s (${contextTitle})`);
        return { cueCount: allCues.length, enSrt, arSrt, chunks: chunks.length };
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

module.exports = { transcribeAndTranslateFromAudio };
