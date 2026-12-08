'use strict';

/**
 * Detects a constant timing offset between a subtitle track and the real audio.
 *
 * Energy/VAD correlation does NOT work on broadcast shows (continuous applause + music), so this
 * uses semantic anchors: a few short audio clips are sent to Gemini together with nearby subtitle
 * lines; Gemini reports at which second of the clip each audible line is spoken. The offset is the
 * median of (audio time - subtitle time) over all matched lines.
 *
 * Typical use: live-broadcast captions (NBC/Amazon) that lag the audio by several seconds.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const { log } = require('../utils');

const execFileAsync = promisify(execFile);

const CLIP_S = 45;
const SEARCH_S = 35;                 // how far (each side) the true offset may be
const MAX_LINES_PER_CLIP = 40;
const MIN_SAMPLES = 5;
const MIN_APPLY_S = 3.5;             // Only auto-shift clear live-broadcast caption lag (>=3.5s)
const INLIER_TOL_S = 2.5;
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const CALL_TIMEOUT_MS = 25000;

const TS_RE = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/;

function parseCues(content) {
    const out = [];
    const blocks = String(content || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
    for (const b of blocks) {
        const lines = b.split('\n').filter(l => l.length > 0);
        const ti = lines.findIndex(l => TS_RE.test(l));
        if (ti < 0) continue;
        const m = lines[ti].match(TS_RE);
        const start = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
        const end = (+m[5]) * 3600 + (+m[6]) * 60 + (+m[7]) + (+m[8]) / 1000;
        const text = lines.slice(ti + 1).join(' ').replace(/<[^>]+>|\{[^}]+\}/g, '').replace(/\s+/g, ' ').trim();
        if (text && end > start) out.push({ start, end, text });
    }
    return out;
}

function cueIntervalsSec(content) {
    return parseCues(content).map(c => [c.start, c.end]);
}

async function probeDurationS(fileUrl, hdr) {
    const args = ['-v', 'error'];
    if (hdr) args.push('-headers', hdr);
    args.push('-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', fileUrl);
    const { stdout } = await execFileAsync('ffprobe', args, { timeout: 45000 });
    const d = parseFloat(String(stdout).trim());
    return Number.isFinite(d) ? d : 0;
}

async function extractClip(fileUrl, hdr, startS) {
    const args = ['-nostdin', '-nostats', '-hide_banner', '-v', 'error'];
    if (hdr) args.push('-headers', hdr);
    args.push('-ss', String(Math.max(0, Math.floor(startS))), '-t', String(CLIP_S), '-i', fileUrl,
        '-vn', '-sn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-f', 'mp3', 'pipe:1');
    const { stdout } = await execFileAsync('ffmpeg', args, { timeout: 120000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' });
    return stdout;
}

const RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
        matches: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'integer' },
                    audio_sec: { type: 'number' }
                },
                required: ['id', 'audio_sec']
            }
        }
    },
    required: ['matches']
};

async function askGemini(ai, audioBuf, lines) {
    const prompt = [
        `This is a ${CLIP_S}-second audio clip from a TV episode. Below are subtitle lines (id: text), in order.`,
        'Some of these lines are spoken inside the clip, others are not (they belong to earlier/later moments).',
        'For each line that you can CLEARLY hear in the clip, return its id and the second (0 to ' + CLIP_S + ', one decimal)',
        'at which the speaker STARTS saying it. Skip any line you cannot clearly hear. Do not guess. Return at most 8 lines.',
        '',
        lines.map(l => `${l.id}: ${l.text}`).join('\n')
    ].join('\n');

    let lastErr = null;
    for (const model of MODELS) {
        try {
            const res = await Promise.race([
                ai.models.generateContent({
                    model,
                    contents: [
                        { inlineData: { mimeType: 'audio/mp3', data: audioBuf.toString('base64') } },
                        { text: prompt }
                    ],
                    config: { responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA, temperature: 0 }
                }),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), CALL_TIMEOUT_MS))
            ]);
            const parsed = JSON.parse(res.text);
            return Array.isArray(parsed.matches) ? parsed.matches : [];
        } catch (err) {
            lastErr = err;
            log('debug', `[audioOffset] ${model} failed: ${String(err.message).slice(0, 120)}`);
        }
    }
    throw lastErr || new Error('Gemini offset check failed');
}

function median(a) {
    const s = a.slice().sort((x, y) => x - y);
    const n = s.length;
    return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/**
 * @returns {Promise<{offsetMs:number, samples:number, inliers:number, windows:number}|null>}
 *   offsetMs is the value to ADD to subtitle timestamps (0 when no meaningful lag). null = not confident.
 */
async function detectAudioOffset({ fileUrl, authHeader, srtContent, apiKey }) {
    const key = apiKey || process.env.GEMINI_API_KEY;
    if (!key) return null;
    const cues = parseCues(srtContent);
    if (cues.length < 60) return null;

    const hdr = authHeader ? `Authorization: ${authHeader}\r\n` : null;
    const dur = await probeDurationS(fileUrl, hdr);
    if (dur < 300) return null;

    const { GoogleGenAI } = require('@google/genai');
    const ai = new GoogleGenAI({ apiKey: key });

    const starts = [0.12, 0.4, 0.7].map(f => Math.floor(dur * f));
    const deltas = [];
    let windows = 0;

    await Promise.all(starts.map(async (start) => {
        try {
            const near = cues.filter(c => c.start >= start - SEARCH_S && c.start <= start + CLIP_S + SEARCH_S)
                .filter(c => c.text.length >= 12);
            if (near.length < 8) return;
            const step = Math.max(1, Math.ceil(near.length / MAX_LINES_PER_CLIP));
            const picked = near.filter((_, i) => i % step === 0).slice(0, MAX_LINES_PER_CLIP)
                .map((c, i) => ({ id: i + 1, text: c.text, start: c.start }));

            const audio = await extractClip(fileUrl, hdr, start);
            if (!audio || audio.length < 20000) return;
            const matches = await askGemini(ai, audio, picked);
            windows++;

            const byId = new Map(picked.map(p => [p.id, p]));
            for (const m of matches) {
                const line = byId.get(m.id);
                if (!line || typeof m.audio_sec !== 'number' || m.audio_sec < 0 || m.audio_sec > CLIP_S) continue;
                deltas.push((start + m.audio_sec) - line.start);
            }
        } catch (err) {
            log('debug', `[audioOffset] window@${start}s failed: ${String(err.message).slice(0, 160)}`);
        }
    }));

    if (windows >= 2 && deltas.length <= 2) {
        log('warn', `[audioOffset] corrupted/wrong-show embedded subtitle detected (${deltas.length} matches in ${windows} windows)`);
        return { offsetMs: 0, corrupted: true, samples: deltas.length, inliers: 0, windows };
    }
    if (deltas.length < MIN_SAMPLES) {
        log('info', `[audioOffset] not enough anchors (${deltas.length}/${MIN_SAMPLES}) in ${windows} windows`);
        return null;
    }
    const med = median(deltas);
    const inliers = deltas.filter(d => Math.abs(d - med) <= INLIER_TOL_S);
    const sortedD = deltas.slice().sort((a, b) => a - b);
    const iqr = sortedD[Math.floor(sortedD.length * 0.75)] - sortedD[Math.floor(sortedD.length * 0.25)];
    log('info', `[audioOffset] median=${med.toFixed(2)}s iqr=${iqr.toFixed(2)}s samples=${deltas.length} inliers=${inliers.length} windows=${windows}`);

    if (iqr > 3.5 || (Math.abs(med) >= 4.0 && inliers.length < Math.ceil(deltas.length * 0.65))) {
        log('warn', `[audioOffset] variable live-stenographer lag detected (median=${med.toFixed(2)}s, iqr=${iqr.toFixed(2)}s)`);
        return { offsetMs: Math.round(med * 100) * 10, variableLag: true, samples: deltas.length, inliers: inliers.length, windows };
    }
    if (inliers.length < Math.max(MIN_SAMPLES, Math.ceil(deltas.length * 0.6))) return null;
    const refined = median(inliers);
    if (Math.abs(refined) > SEARCH_S) return null;
    if (Math.abs(refined) < MIN_APPLY_S) return { offsetMs: 0, samples: deltas.length, inliers: inliers.length, windows };
    return { offsetMs: Math.round(refined * 100) * 10, samples: deltas.length, inliers: inliers.length, windows };
}

function fmtTs(ms) {
    const t = Math.max(0, Math.round(ms));
    const h = Math.floor(t / 3600000), m = Math.floor(t / 60000) % 60, s = Math.floor(t / 1000) % 60, x = t % 1000;
    const p = (n, w) => String(n).padStart(w, '0');
    return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)},${p(x, 3)}`;
}

/** Shift every SRT cue by offsetMs, clamping at 00:00:00,000 (never emits negative times). */
function shiftSrtClamped(content, offsetMs) {
    if (!offsetMs) return content;
    const re = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})(\s*-->\s*)(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/g;
    return String(content).replace(re, (_m, h1, m1, s1, x1, arrow, h2, m2, s2, x2) => {
        const a = ((+h1) * 3600 + (+m1) * 60 + (+s1)) * 1000 + (+x1) + offsetMs;
        const b = ((+h2) * 3600 + (+m2) * 60 + (+s2)) * 1000 + (+x2) + offsetMs;
        return fmtTs(a) + arrow + fmtTs(b);
    });
}

module.exports = { detectAudioOffset, cueIntervalsSec, shiftSrtClamped };
