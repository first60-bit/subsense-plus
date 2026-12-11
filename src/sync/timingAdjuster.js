'use strict';

const { log } = require('../../src/utils');

const FPS_PROFILES = {
    '25to23.976':    { scale: 23.976 / 25.0,   label: '25>23.976 fps' },
    '23.976to25':    { scale: 25.0 / 23.976,   label: '23.976>25 fps' },
    '24to25':        { scale: 25.0 / 24.0,     label: '24>25 fps' },
    '25to24':        { scale: 24.0 / 25.0,     label: '25>24 fps' },
    '23.976to24':    { scale: 24.0 / 23.976,   label: '23.976>24 fps' },
    '24to23.976':    { scale: 23.976 / 24.0,    label: '24>23.976 fps' },
};

const FPS_FILENAME_PATTERNS = [
    { re: /\b(?:23\.976|23976)\s*(?:fps|p)\b/i, fps: 23.976 },
    { re: /\b24\s*fps\b/i, fps: 24 },
    { re: /\b25\s*fps\b/i, fps: 25 },
    { re: /\bPAL\b/i, fps: 25 },
    { re: /\bNTSC\b/i, fps: 23.976 },
];

const RELEASE_FPS_HINTS = {
    'bluray': 23.976, 'blu-ray': 23.976, 'bdrip': 23.976, 'brrip': 23.976,
    'remux': 23.976, 'uhd': 23.976,
    'web-dl': 23.976, 'webdl': 23.976, 'webrip': 23.976,
    'pdtv': 25, 'dvb': 25,
    'dvdrip': 23.976, 'dvd': 23.976,
};

function detectFps(filename) {
    if (!filename) return null;
    const lower = filename.toLowerCase();
    for (const { re, fps } of FPS_FILENAME_PATTERNS) { if (re.test(filename)) return fps; }
    for (const [tag, fps] of Object.entries(RELEASE_FPS_HINTS)) { if (lower.includes(tag)) return fps; }
    return null;
}

function parseSrtTs(ts) {
    const m = ts.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})$/);
    if (!m) return 0;
    return (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000 + +m[4];
}

function fmtSrtTs(ms) {
    if (ms < 0) ms = 0;
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const ml = Math.round(ms % 1000);
    return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')},${String(ml).padStart(3,'0')}`;
}

function parseVttTs(ts) {
    const m = ts.trim().match(/^(?:(\d{1,2}):)?(\d{2}):(\d{2})[.](\d{3})$/);
    if (!m) return 0;
    return ((+m[1] || 0) * 3600 + +m[2] * 60 + +m[3]) * 1000 + +m[4];
}

function fmtVttTs(ms) {
    if (ms < 0) ms = 0;
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const ml = Math.round(ms % 1000);
    return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(ml).padStart(3,'0')}`;
}

function adjustTiming(content, format, opts = {}) {
    let { offsetMs = 0, scaleFactor = 1.0, fpsProfile } = opts;
    if (fpsProfile && FPS_PROFILES[fpsProfile]) { scaleFactor = FPS_PROFILES[fpsProfile].scale; }
    if (offsetMs === 0 && scaleFactor === 1.0) return content;
    log('debug', '[sync] adjust: offset=' + offsetMs + 'ms scale=' + scaleFactor.toFixed(5) + ' fmt=' + format);
    const tsLineRe = /(\d{1,2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{3})(.*)/;

    if (format === 'srt' || format === 'vtt') {
        const blocks = String(content || '').split(/\r?\n\s*\r?\n/);
        const kept = [];
        let cueIdx = 1;
        let sawCue = false;

        for (const rawBlock of blocks) {
            const block = rawBlock.trim();
            if (!block) continue;
            const lines = block.split(/\r?\n/);
            const tsIdx = lines.findIndex((l) => tsLineRe.test(l));
            if (tsIdx === -1) {
                kept.push(block);
                continue;
            }
            sawCue = true;
            const m = lines[tsIdx].match(tsLineRe);
            const dot = m[1].includes('.');
            const p = dot ? parseVttTs : parseSrtTs;
            const f = dot ? fmtVttTs : fmtSrtTs;
            const rawStart = Math.round(p(m[1]) * scaleFactor) + offsetMs;
            const rawEnd = Math.round(p(m[2]) * scaleFactor) + offsetMs;
            if (rawEnd <= 0) continue; // shifted completely before 00:00:00 — drop invalid cue
            const newStart = Math.max(0, rawStart);
            const newEnd = Math.max(newStart + 100, rawEnd);
            const newTsLine = `${f(newStart)} --> ${f(newEnd)}${m[3] || ''}`;
            const bodyLines = lines.slice(tsIdx + 1);
            if (format === 'srt') {
                kept.push(`${cueIdx++}\n${newTsLine}\n${bodyLines.join('\n')}`);
            } else {
                const prefix = tsIdx > 0 && !/^\d+$/.test(lines[0].trim()) ? lines.slice(0, tsIdx) : [];
                kept.push([...prefix, newTsLine, ...bodyLines].join('\n'));
            }
        }

        if (sawCue) {
            return kept.join('\n\n') + '\n';
        }
    }

    const re = /(\d{1,2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{3})/g;
    return content.replace(re, function(_m, st, en) {
        const dot = st.includes('.');
        const p = dot ? parseVttTs : parseSrtTs;
        const f = dot ? fmtVttTs : fmtSrtTs;
        const newStart = Math.max(0, Math.round(p(st) * scaleFactor) + offsetMs);
        const newEnd = Math.max(newStart + 100, Math.round(p(en) * scaleFactor) + offsetMs);
        return f(newStart) + ' --> ' + f(newEnd);
    });
}

function autoDetectCorrection(subFile, vidFile) {
    const sf = detectFps(subFile);
    const vf = detectFps(vidFile);

    // Both known and different: straightforward correction
    if (sf && vf && sf !== vf) {
        const key = sf + 'to' + vf;
        if (FPS_PROFILES[key]) return { scaleFactor: FPS_PROFILES[key].scale, fpsProfile: key, label: FPS_PROFILES[key].label };
        const scale = vf / sf;
        if (Math.abs(scale - 1.0) > 0.001) return { scaleFactor: scale, fpsProfile: null, label: sf + '>' + vf + ' fps' };
        return null;
    }

    // If both same or both unknown: no correction
    if (sf === vf) return null;

    // If only video fps is known and subtitle fps is unknown:
    // Most subtitles online are authored at 23.976fps (film standard).
    // If video is 25fps (PAL/HDTV), apply 23.976->25 correction.
    // If video is 24fps and subs might be 23.976, the diff is tiny (0.1%), skip.
    if (!sf && vf) {
        if (Math.abs(vf - 25) < 0.01) {
            // Video is 25fps, assume sub is 23.976fps
            const key = '23.976to25';
            return { scaleFactor: FPS_PROFILES[key].scale, fpsProfile: key, label: FPS_PROFILES[key].label + ' (auto)' };
        }
        // Video is 23.976 or 24 — most subs already match, no correction
        return null;
    }

    // If only subtitle fps is known and video is unknown: skip
    return null;
}

function adjustTimingPiecewise(content, format, mapFn, scaleFactor = 1.0) {
    if (typeof mapFn !== 'function') return content;
    const re = /(\d{1,2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{3})/g;
    let prevOrigStart = -1;
    let prevNewStart = -1;
    return content.replace(re, function(_m, st, en) {
        const dot = st.includes('.');
        const pFn = dot ? parseVttTs : parseSrtTs;
        const fFn = dot ? fmtVttTs : fmtSrtTs;
        const sMs = pFn(st);
        const eMs = pFn(en);
        const dur = Math.max(200, eMs - sMs);
        let newStart = Math.max(0, Math.round(mapFn(sMs)));
        if (prevOrigStart >= 0 && sMs > prevOrigStart && newStart <= prevNewStart) {
            newStart = prevNewStart + 50;
        }
        prevOrigStart = sMs;
        prevNewStart = newStart;
        const newEnd = Math.max(newStart + 100, newStart + Math.round(dur * scaleFactor));
        return fFn(newStart) + ' --> ' + fFn(newEnd);
    });
}

module.exports = { adjustTiming, adjustTimingPiecewise, autoDetectCorrection, detectFps, FPS_PROFILES, parseSrtTs, fmtSrtTs, parseVttTs, fmtVttTs };
