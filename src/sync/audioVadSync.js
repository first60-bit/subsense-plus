'use strict';

/**
 * Lazy Local Silero VAD Audio Voice-Activity Sync Fallback.
 *
 * Used ONLY when a video has zero embedded text and zero bitmap subtitle tracks.
 * Extracts 6 short 16kHz mono PCM windows via ffmpeg and runs Silero VAD
 * (assets/vad/silero_vad.onnx, MIT) through onnxruntime-web to produce speech
 * onset intervals [[startMs, endMs], ...] for subtitle timing alignment.
 *
 * Adapted from 0-nj/SubSyncer (MIT License).
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { log } = require('../utils');

const execFileAsync = promisify(execFile);

const SPEECH_RATE = 16000;
const FRAME = 512;
const CONTEXT = 64;
const FRAME_SEC = FRAME / SPEECH_RATE;
const ON = 0.5;
const OFF = 0.35;
const END_SILENCE = 0.25;
const MIN_SPEECH = 0.20;
const WINDOW_SEC = 25;
const WINDOW_POINTS = [0.10, 0.24, 0.39, 0.54, 0.69, 0.83];
const MAX_EST_BYTES = 512 * 1024 * 1024;
const MODEL_PATH = process.env.VAD_MODEL_PATH || path.join(__dirname, '../../assets/vad/silero_vad.onnx');

let modelPromise = null;
let vadQueue = Promise.resolve();

function getModel() {
    if (!modelPromise) {
        modelPromise = (async () => {
            const ort = require('onnxruntime-web');
            ort.env.wasm.numThreads = 1;
            ort.env.logLevel = 'error';
            const modelBytes = await fs.promises.readFile(MODEL_PATH);
            const session = await ort.InferenceSession.create(modelBytes);
            return { ort, session };
        })().catch((err) => {
            modelPromise = null;
            throw err;
        });
    }
    return modelPromise;
}

function runExclusive(task) {
    const next = vadQueue.then(task, task);
    vadQueue = next.catch(() => {});
    return next;
}

function pcmFromS16(bytes) {
    const out = new Float32Array(bytes.length >> 1);
    for (let i = 0; i < out.length; i++) {
        out[i] = bytes.readInt16LE(i * 2) / 32768;
    }
    return out;
}

function speechProbabilities(pcm, signal) {
    return runExclusive(async () => {
        const { ort, session } = await getModel();
        let state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
        const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(SPEECH_RATE)]), []);
        const frames = Math.floor(pcm.length / FRAME);
        const out = new Float32Array(frames);
        const input = new Float32Array(CONTEXT + FRAME);

        for (let f = 0; f < frames; f++) {
            if (signal && signal.aborted) throw new Error('Speech detection aborted');
            input.fill(0, 0, CONTEXT);
            if (f > 0) input.set(pcm.subarray(f * FRAME - CONTEXT, f * FRAME), 0);
            input.set(pcm.subarray(f * FRAME, (f + 1) * FRAME), CONTEXT);
            const result = await session.run({
                input: new ort.Tensor('float32', input.slice(), [1, CONTEXT + FRAME]),
                state,
                sr
            });
            out[f] = result.output.data[0];
            state = result.stateN;
        }
        return out;
    });
}

function probabilitiesToSegments(probs) {
    const segments = [];
    let start = -1;
    let quiet = 0;
    for (let f = 0; f < probs.length; f++) {
        const p = probs[f];
        const t = f * FRAME_SEC;
        if (start < 0) {
            if (p >= ON) {
                start = t;
                quiet = 0;
            }
            continue;
        }
        if (p < OFF) {
            quiet += FRAME_SEC;
            if (quiet >= END_SILENCE) {
                segments.push({ start, end: t + FRAME_SEC - quiet });
                start = -1;
            }
        } else {
            quiet = 0;
        }
    }
    if (start >= 0) {
        segments.push({ start, end: probs.length * FRAME_SEC });
    }
    return segments.filter(s => s.end - s.start >= MIN_SPEECH);
}

async function detectSpeechSegments(pcm, signal) {
    const probs = await speechProbabilities(pcm, signal);
    return probabilitiesToSegments(probs);
}

async function extractPcmWindow(fileUrl, authHeader, startSec, durationSec, timeoutMs, signal) {
    const args = ['-nostdin', '-nostats', '-hide_banner', '-v', 'error'];
    if (authHeader) args.push('-headers', `Authorization: ${authHeader}\r\n`);
    args.push(
        '-ss', String(Math.max(0, Math.floor(startSec))),
        '-t', String(durationSec),
        '-i', fileUrl,
        '-vn', '-sn', '-ac', '1', '-ar', String(SPEECH_RATE), '-f', 's16le', 'pipe:1'
    );
    const execOpts = {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'buffer'
    };
    if (signal) execOpts.signal = signal;
    const { stdout } = await execFileAsync('ffmpeg', args, execOpts);
    return stdout;
}

/**
 * Sample 6 short audio windows across a subtitle-less video and detect speech segments.
 * Returns sorted, deduped intervals [[startMs, endMs], ...] or [] on skip/failure.
 */
async function extractAudioVadIntervals(fileUrl, authHeader, durationSec, opts = {}) {
    if (!fileUrl || !Number.isFinite(durationSec) || durationSec < 120) return [];
    if (!fs.existsSync(MODEL_PATH)) {
        log('debug', `[audioVad] model not found at ${MODEL_PATH}`);
        return [];
    }

    const fileSize = Number(opts.fileSize) || 0;
    if (fileSize > 0) {
        const estBytes = (fileSize / durationSec) * (WINDOW_POINTS.length * WINDOW_SEC) * 1.3;
        if (estBytes > MAX_EST_BYTES) {
            log('info', `[audioVad] skipped high-bitrate file (est ${(estBytes / (1024 * 1024)).toFixed(0)}MB > 512MB)`);
            return [];
        }
    }

    const deadline = Date.now() + (opts.timeoutMs || 28000);
    const signal = opts.signal || null;
    const starts = WINDOW_POINTS.map(p => Math.max(0, Math.min(durationSec - WINDOW_SEC - 2, Math.floor(durationSec * p))));
    const intervals = [];
    let heardWindows = 0;

    // Concurrency = 2 across the 6 windows
    for (let i = 0; i < starts.length; i += 2) {
        if (signal && signal.aborted) break;
        const leftMs = deadline - Date.now();
        if (leftMs <= 1500) break;

        const batch = starts.slice(i, i + 2);
        const batchResults = await Promise.all(batch.map(async (startSec) => {
            try {
                const pcmBuf = await extractPcmWindow(
                    fileUrl,
                    authHeader,
                    startSec,
                    WINDOW_SEC,
                    Math.min(12000, Math.max(2000, deadline - Date.now())),
                    signal
                );
                if (!pcmBuf || pcmBuf.length < SPEECH_RATE) return [];
                const pcm = pcmFromS16(pcmBuf);
                const segs = await detectSpeechSegments(pcm, signal);
                if (segs.length > 0) heardWindows++;
                return segs.map(s => [
                    Math.round((startSec + s.start) * 1000),
                    Math.round((startSec + s.end) * 1000)
                ]);
            } catch (_) {
                return [];
            }
        }));
        for (const list of batchResults) intervals.push(...list);
    }

    if (heardWindows < 3 || intervals.length < 15) return [];

    intervals.sort((a, b) => a[0] - b[0]);
    const deduped = [];
    for (const iv of intervals) {
        if (deduped.length === 0 || iv[0] - deduped[deduped.length - 1][0] >= 100) {
            deduped.push(iv);
        }
    }
    if (deduped.length < 15) return [];

    const spanMs = deduped[deduped.length - 1][0] - deduped[0][0];
    if (spanMs < durationSec * 1000 * 0.30) return [];

    return deduped;
}

module.exports = {
    pcmFromS16,
    detectSpeechSegments,
    extractAudioVadIntervals
};
