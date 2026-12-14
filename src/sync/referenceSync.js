'use strict';

const { log, capTo } = require('../utils');
const { metaDb } = require('../infra/db');
const { adaptForMatcher } = require('../utils/mediaParser');
const { calculateParsedSimilarity, isRealFilename, extractCutProfile, scoreCutCompatibility } = require('../utils/filenameMatcher');
const { parseSrtTs, parseVttTs } = require('./timingAdjuster');

const OS_BASE_URL = 'https://rest.opensubtitles.org';
const OS_USER_AGENT = 'VLSub 0.10.3';
const LOOKUP_TIMEOUT_MS = 2800;

const CANDIDATE_SCALES = [
    1.0,
    25.0 / 23.976,
    23.976 / 25.0,
    24.0 / 23.976,
    23.976 / 24.0,
    25.0 / 24.0,
    24.0 / 25.0
];

const SDH_STANDALONE_RE = /^(?:[♪♫\s]+|(?:\([A-Za-z0-9\s,\x27".!?:;\-–—]{2,90}\)|\[[A-Za-z0-9\s,\x27".!?:;\-–—]{2,90}\])(?:\s*(?:\([A-Za-z0-9\s,\x27".!?:;\-–—]{2,90}\)|\[[A-Za-z0-9\s,\x27".!?:;\-–—]{2,90}\]))*)$/;

const NON_DIALOGUE_RE = /^(?:♪|♫|\s*[\[(](?:music|singing|applause|laughter|sighs?|groans?)[\])]\s*$|.*(?:subtitles?\s*by|synced?\s*by|translated\s*by|opensubtitles|subscene|addic7ed|twitter\.com|https?:\/\/|www\.).*)$/i;

const ASS_NON_DIALOGUE_STYLE_RE = /(?:^|[\s._-])(?:sign|signs|song|songs|op|ed|opening|ending|karaoke|romaji|kanji|lyric|lyrics|title|titles|note|notes|caption|captions|credits|fx|typeset|banner|screen)(?:$|[\s._\-\d])/i;
const ASS_SIGN_TAG_RE = /\{\\[^}]*(?:pos\(|move\(|org\(|p[1-9])[^}]*\}/i;

const refLRU = new Map(); // refKey -> { starts, sourceLang, sourceName }
const REF_LRU_MAX = 300;

const recentTitleRef = new Map(); // "tt123456:4:2" -> { refKey, refUrl, ts }
const RECENT_TITLE_REF_TTL_MS = 5 * 60 * 1000;
const RECENT_TITLE_REF_MAX = 300;

function titleRefMapKey(imdbId, season, episode) {
    const id = String(imdbId || '').trim().toLowerCase();
    if (!id) return '';
    return `${id}:${parseInt(season, 10) || 0}:${parseInt(episode, 10) || 0}`;
}

function recordRecentTitleRef(imdbId, season, episode, ref) {
    if (!imdbId || !ref || !ref.refKey) return;
    const key = titleRefMapKey(imdbId, season, episode);
    if (!key) return;
    if (recentTitleRef.size >= RECENT_TITLE_REF_MAX && !recentTitleRef.has(key)) {
        recentTitleRef.delete(recentTitleRef.keys().next().value);
    }
    recentTitleRef.set(key, {
        refKey: String(ref.refKey),
        refUrl: ref.refUrl ? String(ref.refUrl) : null,
        ts: Date.now()
    });
}

function getRecentTitleRef(imdbId, season, episode) {
    const key = titleRefMapKey(imdbId, season, episode);
    if (!key) return null;
    const hit = recentTitleRef.get(key);
    if (!hit) return null;
    if (Date.now() - hit.ts > RECENT_TITLE_REF_TTL_MS) {
        recentTitleRef.delete(key);
        return null;
    }
    return hit;
}

const osSearchCache = new Map(); // cacheKey -> { data, ts }
const OS_SEARCH_TTL_MS = 10 * 60 * 1000;
const OS_SEARCH_MAX = 400;

function stripMarkup(text) {
    return String(text || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\{\\[^}]*\}/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseAssTs(ts) {
    const m = String(ts || '').trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})$/);
    if (!m) return NaN;
    const frac = m[4].length === 2 ? Number(m[4]) * 10 : (m[4].length === 1 ? Number(m[4]) * 100 : Number(m[4]));
    return ((Number(m[1]) * 3600) + (Number(m[2]) * 60) + Number(m[3])) * 1000 + frac;
}

function finalizeSortedIntervals(intervals) {
    intervals.sort((a, b) => a[0] - b[0]);
    const deduped = [];
    for (const iv of intervals) {
        if (deduped.length === 0 || iv[0] - deduped[deduped.length - 1][0] >= 100) {
            deduped.push(iv);
        }
    }
    return deduped;
}

function extractAssCueIntervals(content) {
    const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const cleanDialogue = [];
    const allDialogue = [];

    for (const line of lines) {
        if (!/^Dialogue:/i.test(line)) continue;
        // ASS Dialogue: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
        const body = line.slice(line.indexOf(':') + 1);
        const parts = body.split(',');
        if (parts.length < 10) continue;

        const startMs = parseAssTs(parts[1]);
        const endMs = parseAssTs(parts[2]);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < 150) continue;

        const style = String(parts[3] || '').trim();
        const effect = String(parts[8] || '').trim();
        const rawText = parts.slice(9).join(',');
        const cleanText = stripMarkup(rawText.replace(/\\N|\\n/g, ' '));
        if (!cleanText || cleanText.length < 2 || NON_DIALOGUE_RE.test(cleanText)) continue;

        allDialogue.push([startMs, endMs]);
        const isSignOrSong = ASS_NON_DIALOGUE_STYLE_RE.test(style)
            || /karaoke|banner|scroll/i.test(effect)
            || ASS_SIGN_TAG_RE.test(rawText);
        if (!isSignOrSong) {
            cleanDialogue.push([startMs, endMs]);
        }
    }

    const chosen = cleanDialogue.length >= 12 ? cleanDialogue : allDialogue;
    return finalizeSortedIntervals(chosen);
}

/**
 * Extract sorted dialogue cue intervals [[startMs, endMs], ...] from SRT, VTT, or ASS/SSA.
 * Automatically filters out anime signs, karaoke, OP/ED lyrics, and positioned tags when dialogue is present.
 */
function extractCueIntervals(content, format = 'srt') {
    if (!content || typeof content !== 'string') return [];
    const fmt = String(format || 'srt').toLowerCase();
    if (fmt === 'ass' || fmt === 'ssa' || (/^\[Script Info\]/im.test(content) && /^Dialogue:/im.test(content))) {
        return extractAssCueIntervals(content);
    }

    const blocks = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n\s*\n/);
    const tsRe = /(\d{1,2}:\d{2}:\d{2}[,.]\d{3}|\d{2}:\d{2}[.]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{3}|\d{2}:\d{2}[.]\d{3})/;
    const cleanIntervals = [];
    const allIntervals = [];

    for (const block of blocks) {
        const lines = block.split('\n');
        let tsIdx = -1;
        let match = null;
        for (let i = 0; i < lines.length; i++) {
            match = lines[i].match(tsRe);
            if (match) {
                tsIdx = i;
                break;
            }
        }
        if (!match) continue;

        const parseFn = (match[1].includes('.') || fmt === 'vtt') ? parseVttTs : parseSrtTs;
        const startMs = parseFn(match[1]);
        const endMs = parseFn(match[2]);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < 150) continue;

        const rawText = lines.slice(tsIdx + 1).join(' ');
        const text = stripMarkup(rawText);
        if (!text || text.length < 2 || NON_DIALOGUE_RE.test(text)) continue;
        const isSdhEffect = SDH_STANDALONE_RE.test(text);

        allIntervals.push([startMs, endMs]);
        if (!isSdhEffect && !ASS_SIGN_TAG_RE.test(rawText)) {
            cleanIntervals.push([startMs, endMs]);
        }
    }

    const chosen = cleanIntervals.length >= 12 ? cleanIntervals : allIntervals;
    return finalizeSortedIntervals(chosen);
}

function extractCueStarts(content, format = 'srt') {
    return extractCueIntervals(content, format).map(iv => iv[0]);
}

function normalizeIntervals(arr) {
    if (!Array.isArray(arr) || arr.length === 0) return [];
    if (Array.isArray(arr[0])) return arr;
    return arr.map(t => [Number(t) || 0, (Number(t) || 0) + 2200]);
}

function nearestIndex(sortedArr, target) {
    let lo = 0;
    let hi = sortedArr.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sortedArr[mid] < target) lo = mid + 1;
        else hi = mid;
    }
    if (lo > 0 && Math.abs(sortedArr[lo - 1] - target) < Math.abs(sortedArr[lo] - target)) {
        return lo - 1;
    }
    return lo;
}

function sampleUniform(arr, maxCount) {
    if (arr.length <= maxCount) return arr;
    const out = [];
    const step = arr.length / maxCount;
    for (let i = 0; i < maxCount; i++) {
        out.push(arr[Math.floor(i * step)]);
    }
    return out;
}

function fitLeastSquares(pairs) {
    const n = pairs.length;
    if (n < 2) return null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [x, y] of pairs) {
        sx += x;
        sy += y;
        sxx += x * x;
        sxy += x * y;
    }
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-6) return null;
    const slope = (n * sxy - sx * sy) / denom;
    const intercept = (sy - slope * sx) / n;
    return { slope, intercept };
}

function median(nums) {
    if (nums.length === 0) return Infinity;
    const s = nums.slice().sort((a, b) => a - b);
    const mid = s.length >> 1;
    return (s.length & 1) ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Find optimal (scaleFactor, offsetMs) aligning subStarts to refStarts:
 *   t_ref ~= scaleFactor * t_sub + offsetMs
 */
function findGlobalAlignment(subStarts, refStarts) {
    if (!Array.isArray(subStarts) || !Array.isArray(refStarts)) return null;
    if (subStarts.length < 12 || refStarts.length < 12) return null;

    const MAX_SHIFT_MS = 300000;
    const BIN_MS = 250;
    const sampledSub = refStarts.length <= 60 ? subStarts : sampleUniform(subStarts, 320);
    const sampledRef = subStarts.length <= 60 ? refStarts : sampleUniform(refStarts, 600);

    let best = null;

    for (const scale of CANDIDATE_SCALES) {
        const bins = new Map();
        let refStartPtr = 0;

        for (const tSub of sampledSub) {
            const scaled = tSub * scale;
            while (refStartPtr < sampledRef.length && sampledRef[refStartPtr] < scaled - MAX_SHIFT_MS) {
                refStartPtr++;
            }
            for (let j = refStartPtr; j < sampledRef.length; j++) {
                const diff = sampledRef[j] - scaled;
                if (diff > MAX_SHIFT_MS) break;
                const b = Math.round(diff / BIN_MS);
                bins.set(b, (bins.get(b) || 0) + 1);
            }
        }

        if (bins.size === 0) continue;

        const scoredBins = [];
        for (const [b] of bins.entries()) {
            let windowVotes = 0;
            for (let d = -2; d <= 2; d++) {
                windowVotes += (bins.get(b + d) || 0);
            }
            scoredBins.push([b, windowVotes]);
        }
        scoredBins.sort((a, b) => b[1] - a[1]);
        const peaks = [];
        for (const [b] of scoredBins) {
            if (peaks.every(p => Math.abs(p - b) > 4)) {
                peaks.push(b);
                if (peaks.length >= 6) break;
            }
        }
        if (scale === 1.0 && peaks.every(p => Math.abs(p) > 4)) {
            peaks.push(0);
        }

        const isSparseRef = refStarts.length <= 60 && subStarts.length >= refStarts.length * 2;
        const isSparseSub = subStarts.length <= 60 && refStarts.length >= subStarts.length * 2;

        for (const peakBin of peaks) {
            const coarseOffset = peakBin * BIN_MS;

            const coarsePairs = [];
            if (isSparseRef) {
                for (const tRef of refStarts) {
                    const expectedSub = (tRef - coarseOffset) / scale;
                    const idx = nearestIndex(subStarts, expectedSub);
                    const tSub = subStarts[idx];
                    if (Math.abs(tSub * scale + coarseOffset - tRef) <= 800) {
                        coarsePairs.push([tSub, tRef]);
                    }
                }
            } else {
                for (const tSub of subStarts) {
                    const target = tSub * scale + coarseOffset;
                    const idx = nearestIndex(refStarts, target);
                    const err = refStarts[idx] - target;
                    if (Math.abs(err) <= 800) {
                        coarsePairs.push([tSub, refStarts[idx]]);
                    }
                }
            }
            if (coarsePairs.length < 10) continue;

            let finalScale = scale;
            let finalOffset = coarseOffset + median(coarsePairs.map(([x, y]) => y - (x * scale + coarseOffset)));

            if (isSparseRef) {
                // Tight 1-to-1 pass within +-350ms to eliminate coarse-bin noise on sparse MKV anchors
                const tightPairs = [];
                for (const tRef of refStarts) {
                    const expectedSub = (tRef - finalOffset) / scale;
                    const idx = nearestIndex(subStarts, expectedSub);
                    const tSub = subStarts[idx];
                    if (Math.abs(tSub * scale + finalOffset - tRef) <= 350) {
                        tightPairs.push([tSub, tRef]);
                    }
                }
                if (tightPairs.length >= 10) {
                    finalOffset = median(tightPairs.map(([x, y]) => y - x * scale));
                }
            } else {
                const fit = fitLeastSquares(coarsePairs);
                if (fit && fit.slope >= 0.94 && fit.slope <= 1.07 && Math.abs(fit.slope - scale) < 0.015) {
                    finalScale = fit.slope;
                    finalOffset = fit.intercept;
                }
            }

            const scaleSnapEps = (isSparseRef || isSparseSub) ? 0.0007 : 0.00008;
            if (Math.abs(finalScale - 1.0) < scaleSnapEps) {
                finalScale = 1.0;
                finalOffset = median(coarsePairs.map(([x, y]) => y - x));
            }

            const errors = [];
            let matchedMinRef = Infinity;
            let matchedMaxRef = -Infinity;
            if (isSparseRef) {
                // 1-to-1 evaluation per sparse reference cue so multiple sub cues cannot double-count one anchor
                for (const tRef of refStarts) {
                    const expectedSub = (tRef - finalOffset) / finalScale;
                    const idx = nearestIndex(subStarts, expectedSub);
                    const absErr = Math.abs(subStarts[idx] * finalScale + finalOffset - tRef);
                    if (absErr <= 450) {
                        errors.push(absErr);
                        if (tRef < matchedMinRef) matchedMinRef = tRef;
                        if (tRef > matchedMaxRef) matchedMaxRef = tRef;
                    }
                }
            } else {
                for (const tSub of subStarts) {
                    const mapped = tSub * finalScale + finalOffset;
                    const idx = nearestIndex(refStarts, mapped);
                    const absErr = Math.abs(refStarts[idx] - mapped);
                    if (absErr <= 450) {
                        errors.push(absErr);
                    }
                }
            }

            const matched = errors.length;
            const minLen = isSparseRef ? refStarts.length : Math.min(subStarts.length, refStarts.length);
            const inlierRatio = matched / minLen;
            const medErr = median(errors);

            const scaleTieBreak = Math.abs(finalScale - 1.0) < 0.001 ? 1.5 : 0;
            const score = matched * 2 - medErr * 0.05 + scaleTieBreak;
            const cand = {
                mode: 'global',
                score,
                scaleFactor: finalScale,
                offsetMs: Math.round(finalOffset),
                matched,
                total: subStarts.length,
                inlierRatio,
                medianErrMs: Math.round(medErr),
                matchedSpanRatio: (isSparseRef && refStarts[refStarts.length - 1] > refStarts[0] && matchedMaxRef > matchedMinRef)
                    ? (matchedMaxRef - matchedMinRef) / (refStarts[refStarts.length - 1] - refStarts[0])
                    : 1.0
            };

            if (Math.abs(cand.offsetMs) > 600000) continue;
            const sparseLargeShiftOk = Math.abs(cand.offsetMs) <= 10000
                ? true
                : (cand.inlierRatio >= 0.80 && cand.medianErrMs <= 95) ||
                  (cand.matched >= 16 && cand.inlierRatio >= 0.62 && cand.medianErrMs <= 95 && (cand.matchedSpanRatio || 0) >= 0.50);
            const sparseScaleOk = Math.abs(cand.scaleFactor - 1.0) <= 0.005
                ? ((cand.inlierRatio >= 0.62 && cand.medianErrMs <= 220) ||
                   (cand.matched >= 15 && cand.inlierRatio >= 0.50 && cand.medianErrMs <= 180))
                : ((cand.inlierRatio >= 0.75 && cand.medianErrMs <= 160) ||
                   (cand.matched >= 16 && cand.inlierRatio >= 0.55 && cand.medianErrMs <= 220 && Math.abs(cand.offsetMs) <= 5000 && (cand.matchedSpanRatio || 0) >= 0.65));
            const acceptable = isSparseRef
                ? (cand.matched >= 12 && sparseScaleOk && (cand.matchedSpanRatio || 0) >= 0.40 && sparseLargeShiftOk)
                : (isSparseSub
                    ? (cand.matched >= 12 && cand.inlierRatio >= 0.62 && cand.medianErrMs <= 220 && sparseLargeShiftOk)
                    : ((cand.matched >= 12 && cand.inlierRatio >= 0.25 && cand.medianErrMs <= 350) ||
                       (cand.matched >= 35 && cand.inlierRatio >= 0.18 && cand.medianErrMs <= 300)));
            if (!acceptable) continue;

            if (!best || cand.score > best.score) {
                best = cand;
            }
        }
    }

    return best;
}

function findLargestGapMidpoint(subStarts, fromMs, toMs) {
    let bestGap = -1;
    let bestMid = (fromMs + toMs) / 2;
    for (let i = 1; i < subStarts.length; i++) {
        const a = subStarts[i - 1];
        const b = subStarts[i];
        if (a < fromMs || b > toMs) continue;
        const gap = b - a;
        if (gap > bestGap) {
            bestGap = gap;
            bestMid = (a + b) / 2;
        }
    }
    return bestMid;
}

function buildPiecewiseMapper(anchors, scale, subStarts) {
    const transitions = [];
    for (let i = 0; i < anchors.length - 1; i++) {
        const a = anchors[i];
        const b = anchors[i + 1];
        const diff = Math.abs(b.offsetMs - a.offsetMs);
        transitions.push({
            hardSplit: diff > 1200,
            splitMs: diff > 1200 ? findLargestGapMidpoint(subStarts, a.midMs, b.midMs) : null
        });
    }

    return function mapTime(t) {
        if (t <= anchors[0].midMs) {
            return t * scale + anchors[0].offsetMs;
        }
        const last = anchors[anchors.length - 1];
        if (t >= last.midMs) {
            return t * scale + last.offsetMs;
        }
        for (let i = 0; i < anchors.length - 1; i++) {
            const a = anchors[i];
            const b = anchors[i + 1];
            if (t >= a.midMs && t <= b.midMs) {
                const tr = transitions[i];
                if (tr.hardSplit) {
                    const off = (t < tr.splitMs) ? a.offsetMs : b.offsetMs;
                    return t * scale + off;
                }
                const span = Math.max(1, b.midMs - a.midMs);
                const alpha = (t - a.midMs) / span;
                const off = a.offsetMs + alpha * (b.offsetMs - a.offsetMs);
                return t * scale + off;
            }
        }
        return t * scale + last.offsetMs;
    };
}

function buildSpeechVec(intervals, scale = 1.0, binMs = 500, padMs = 320000) {
    const endMs = intervals.length ? intervals[intervals.length - 1][1] * scale : 0;
    const len = Math.ceil((endMs + padMs) / binMs) + 20;
    const vec = new Float32Array(len);
    for (const [s0, e0] of intervals) {
        const s = Math.floor((s0 * scale) / binMs);
        const e = Math.ceil((e0 * scale) / binMs);
        for (let i = Math.max(0, s); i <= e && i < len; i++) vec[i] = 1.0;
        if (s - 1 >= 0 && vec[s - 1] < 0.35) vec[s - 1] = 0.35;
        if (e + 1 < len && vec[e + 1] < 0.35) vec[e + 1] = 0.35;
    }
    return vec;
}

function fineRefineOffset(subStartsWin, refStarts, scale, approxOffsetMs) {
    const deltas = [];
    for (const tSub of subStartsWin) {
        const target = tSub * scale + approxOffsetMs;
        const idx = nearestIndex(refStarts, target);
        const err = refStarts[idx] - target;
        if (Math.abs(err) <= 1000) {
            deltas.push(refStarts[idx] - tSub * scale);
        }
    }
    if (deltas.length < 6) return approxOffsetMs;
    const fine = Math.round(median(deltas));
    return Math.abs(fine - approxOffsetMs) <= 1000 ? fine : approxOffsetMs;
}

function optimalBreakSplitMs(subGrid, refGrid, scale, binMs, fromMs, toMs, offA, offB) {
    const b0 = Math.max(0, Math.floor((fromMs * scale) / binMs));
    const b1 = Math.min(subGrid.length - 1, Math.ceil((toMs * scale) / binMs));
    const shA = Math.round(offA / binMs);
    const shB = Math.round(offB / binMs);
    const len = b1 - b0 + 1;
    if (len < 4) return (fromMs + toMs) / 2;

    const prefA = new Float64Array(len + 1);
    const prefB = new Float64Array(len + 1);
    for (let k = 0; k < len; k++) {
        const sb = b0 + k;
        const sv = subGrid[sb] - 0.35;
        const rvA = (sb + shA >= 0 && sb + shA < refGrid.length) ? refGrid[sb + shA] - 0.35 : -0.35;
        const rvB = (sb + shB >= 0 && sb + shB < refGrid.length) ? refGrid[sb + shB] - 0.35 : -0.35;
        prefA[k + 1] = prefA[k] + sv * rvA;
        prefB[k + 1] = prefB[k] + sv * rvB;
    }

    let bestK = Math.floor(len / 2);
    let bestVal = -Infinity;
    const totB = prefB[len];
    for (let k = 0; k <= len; k++) {
        const val = prefA[k] + (totB - prefB[k]);
        if (val > bestVal) {
            bestVal = val;
            bestK = k;
        }
    }
    return ((b0 + bestK) * binMs) / scale;
}

function cueExactBreakSplitMs(subIntervals, refStarts, scale, fromMs, toMs, offA, offB) {
    const idxs = [];
    for (let i = 0; i < subIntervals.length; i++) {
        const t = subIntervals[i][0];
        if (t >= fromMs && t <= toMs) idxs.push(i);
    }
    if (idxs.length < 2) return (fromMs + toMs) / 2;
    const n = idxs.length;
    const pA = new Float64Array(n + 1);
    const pB = new Float64Array(n + 1);
    for (let k = 0; k < n; k++) {
        const t = subIntervals[idxs[k]][0];
        const mA = t * scale + offA;
        const mB = t * scale + offB;
        const eA = Math.abs(refStarts[nearestIndex(refStarts, mA)] - mA);
        const eB = Math.abs(refStarts[nearestIndex(refStarts, mB)] - mB);
        pA[k + 1] = pA[k] + (eA <= 450 ? 2.0 : (eA <= 1000 ? 0.7 : (eA <= 1500 ? 0.1 : -0.6)));
        pB[k + 1] = pB[k] + (eB <= 450 ? 2.0 : (eB <= 1000 ? 0.7 : (eB <= 1500 ? 0.1 : -0.6)));
    }
    let bestK = Math.floor(n / 2);
    let bestVal = -Infinity;
    const totB = pB[n];
    for (let k = 1; k < n; k++) {
        const gap = subIntervals[idxs[k]][0] - subIntervals[idxs[k - 1]][1];
        const gapBonus = gap >= 8000 ? 2.8 : (gap >= 5000 ? 1.6 : (gap >= 3000 ? 0.8 : 0));
        const val = pA[k] + (totB - pB[k]) + gapBonus;
        if (val > bestVal) {
            bestVal = val;
            bestK = k;
        }
    }
    return (subIntervals[idxs[bestK - 1]][1] + subIntervals[idxs[bestK]][0]) / 2;
}

/**
 * Collapse noisy overlapping DP anchors into clean constant-offset Act plateaus,
 * prune single-window straddling transitions, and snap each commercial break
 * to the exact cue boundary using 2 iterations of cue-level prefix-sum splitting.
 */
function buildActStepMapper(anchors, subIntervalsAll, subStartsAll, refStarts, scale, subGrid = null, refGrid = null, binMs = 500) {
    // 1. Prune isolated single-window anchors straddling a commercial break
    const pruned = [];
    for (let i = 0; i < anchors.length; i++) {
        if (i > 0 && i < anchors.length - 1) {
            const dPrev = Math.abs(anchors[i].offsetMs - anchors[i - 1].offsetMs);
            const dNext = Math.abs(anchors[i + 1].offsetMs - anchors[i].offsetMs);
            if (dPrev > 1200 && dNext > 1200) continue;
        }
        pruned.push(anchors[i]);
    }
    const base = pruned.length >= 2 ? pruned : anchors;

    // 2. Cluster consecutive anchors within +-1100ms into flat Act plateaus
    const rawActs = [];
    for (const a of base) {
        const cur = rawActs[rawActs.length - 1];
        if (cur && Math.abs(a.offsetMs - cur.medOff) <= 1100) {
            cur.items.push(a);
            cur.medOff = median(cur.items.map(x => x.offsetMs));
        } else {
            rawActs.push({ items: [a], medOff: a.offsetMs });
        }
    }

    // Drop single-window interior outlier acts when multiple multi-window acts exist
    const countHits = (cues, off) => {
        let h = 0;
        for (const t of cues) {
            const m = t * scale + off;
            const err = Math.abs(refStarts[nearestIndex(refStarts, m)] - m);
            if (err <= 600) h++;
        }
        return h;
    };
    const filteredActs = rawActs.filter((act, idx) => {
        if (act.items.length >= 2) return true;
        if (idx === 0 && rawActs.length >= 2 && rawActs[1].items.length >= 2) {
            const edgeCues = subStartsAll.filter(t => t <= rawActs[0].items[rawActs[0].items.length - 1].midMs);
            if (edgeCues.length >= 8 && countHits(edgeCues, rawActs[1].medOff) >= countHits(edgeCues, act.medOff)) {
                return false;
            }
            return true;
        }
        if (idx === rawActs.length - 1 && rawActs.length >= 2 && rawActs[idx - 1].items.length >= 2) {
            const edgeCues = subStartsAll.filter(t => t >= rawActs[idx].items[0].midMs);
            if (edgeCues.length >= 8 && countHits(edgeCues, rawActs[idx - 1].medOff) >= countHits(edgeCues, act.medOff)) {
                return false;
            }
            return true;
        }
        return false;
    });
    const usedActs = filteredActs.length >= 1 ? filteredActs : rawActs;

    // Merge adjacent acts that ended up within 950ms after outlier drop
    const mergedActs = [];
    for (const act of usedActs) {
        const cur = mergedActs[mergedActs.length - 1];
        if (cur && Math.abs(act.medOff - cur.medOff) <= 950) {
            cur.items.push(...act.items);
            cur.medOff = median(cur.items.map(x => x.offsetMs));
        } else {
            mergedActs.push({ items: act.items.slice(), medOff: act.medOff });
        }
    }

    const acts = mergedActs.map(act => ({
        fromMs: act.items[0].midMs,
        toMs: act.items[act.items.length - 1].midMs,
        offsetMs: Math.round(act.medOff)
    }));

    if (acts.length === 1) {
        acts[0].offsetMs = fineRefineOffset(subStartsAll, refStarts, scale, acts[0].offsetMs);
        const off = acts[0].offsetMs;
        return {
            actsCount: 1,
            firstOffsetMs: off,
            mapFn: (t) => t * scale + off
        };
    }

    // 3. Two iterations of cue-exact commercial-break split + whole-Act offset refinement
    let splits = [];
    for (let it = 0; it < 2; it++) {
        splits = [];
        for (let i = 0; i < acts.length - 1; i++) {
            const prevBound = i === 0 ? 0 : Math.max(splits[i - 1] + 1000, acts[i].fromMs);
            const nextBound = i === acts.length - 2 ? (acts[i + 1].toMs + 60000) : acts[i + 1].toMs;
            const winLo = Math.max(prevBound, acts[i].toMs - 45000);
            const winHi = Math.max(winLo + 1000, Math.min(nextBound, acts[i + 1].fromMs + 45000));
            let sp;
            if (subGrid && refGrid) {
                const spGrid = optimalBreakSplitMs(subGrid, refGrid, scale, binMs, winLo, winHi, acts[i].offsetMs, acts[i + 1].offsetMs);
                sp = cueExactBreakSplitMs(subIntervalsAll, refStarts, scale, Math.max(winLo, spGrid - 8000), Math.min(winHi, spGrid + 8000), acts[i].offsetMs, acts[i + 1].offsetMs);
            } else {
                sp = cueExactBreakSplitMs(subIntervalsAll, refStarts, scale, winLo, winHi, acts[i].offsetMs, acts[i + 1].offsetMs);
            }
            splits.push(sp);
        }
        for (let i = 0; i < acts.length; i++) {
            const lo = i === 0 ? -Infinity : splits[i - 1];
            const hi = i === acts.length - 1 ? Infinity : splits[i];
            const actCues = subStartsAll.filter(t => t >= lo && t < hi);
            acts[i].offsetMs = fineRefineOffset(actCues, refStarts, scale, acts[i].offsetMs);
        }
    }

    return {
        actsCount: acts.length,
        firstOffsetMs: acts[0].offsetMs,
        mapFn: (t) => {
            for (let i = 0; i < splits.length; i++) {
                if (t < splits[i]) return t * scale + acts[i].offsetMs;
            }
            return t * scale + acts[acts.length - 1].offsetMs;
        }
    };
}

function buildOptimalPiecewiseMapper(anchors, scale, subGrid, refGrid, binMs) {
    const transitions = [];
    for (let i = 0; i < anchors.length - 1; i++) {
        const a = anchors[i];
        const b = anchors[i + 1];
        const diff = Math.abs(b.offsetMs - a.offsetMs);
        transitions.push({
            hardSplit: diff > 1000,
            splitMs: diff > 1000 ? optimalBreakSplitMs(subGrid, refGrid, scale, binMs, a.midMs, b.midMs, a.offsetMs, b.offsetMs) : null
        });
    }

    return function mapTime(t) {
        if (t <= anchors[0].midMs) return t * scale + anchors[0].offsetMs;
        const last = anchors[anchors.length - 1];
        if (t >= last.midMs) return t * scale + last.offsetMs;
        for (let i = 0; i < anchors.length - 1; i++) {
            const a = anchors[i];
            const b = anchors[i + 1];
            if (t >= a.midMs && t <= b.midMs) {
                const tr = transitions[i];
                if (tr.hardSplit) {
                    return t * scale + (t < tr.splitMs ? a.offsetMs : b.offsetMs);
                }
                const span = Math.max(1, b.midMs - a.midMs);
                const alpha = (t - a.midMs) / span;
                return t * scale + a.offsetMs + alpha * (b.offsetMs - a.offsetMs);
            }
        }
        return t * scale + last.offsetMs;
    };
}

/**
 * Scene-by-scene piecewise alignment using 0.5s speech-activity Pearson correlation,
 * Viterbi DP, and prefix-sum commercial-break boundary detection.
 */
function findPiecewiseAlignment(subInput, refInput, centerOffsetMs = 0) {
    const subIntervalsAll = normalizeIntervals(subInput);
    const refIntervals = normalizeIntervals(refInput);
    if (subIntervalsAll.length < 40 || refIntervals.length < 40) return null;

    // Skip isolated intro tag/watermark cues before an initial >20s silence gap
    let startIdx = 0;
    for (let i = 0; i < Math.min(4, subIntervalsAll.length - 20); i++) {
        if (subIntervalsAll[i + 1][0] - subIntervalsAll[i][1] > 20000) startIdx = i + 1;
    }
    const subIntervals = subIntervalsAll.slice(startIdx);
    const subStartsAll = subIntervalsAll.map(iv => iv[0]);
    const refStarts = refIntervals.map(iv => iv[0]);
    const BIN_MS = 500;
    const wideMode = Math.abs(centerOffsetMs || 0) > 80000;
    const minShiftMs = wideMode ? Math.min(-120000, Math.max(-360000, Math.round(centerOffsetMs - 140000))) : -120000;
    const maxShiftMs = wideMode ? Math.max(180000, Math.min(360000, Math.round(centerOffsetMs + 140000))) : 180000;
    const padMs = Math.max(320000, Math.max(Math.abs(minShiftMs), Math.abs(maxShiftMs)) + 60000);
    const refGrid = buildSpeechVec(refIntervals, 1.0, BIN_MS, padMs);
    const scalesToTry = [1.0, 23.976 / 25.0, 25.0 / 23.976, 24.0 / 25.0, 25.0 / 24.0];
    let scale1Best = null;
    let nonScale1Best = null;

    const WIN = 42;
    const STEP = 10;
    const minShiftB = Math.round(minShiftMs / BIN_MS);
    const maxShiftB = Math.round(maxShiftMs / BIN_MS);

    for (const scale of scalesToTry) {
        const subGrid = buildSpeechVec(subIntervals, scale, BIN_MS, padMs);
        const windows = [];

        for (let start = 0; start < subIntervals.length; start += STEP) {
            const sl = subIntervals.slice(start, Math.min(subIntervals.length, start + WIN));
            if (sl.length < 20 && windows.length > 0) break;

            const wStartB = Math.max(0, Math.floor((sl[0][0] * scale) / BIN_MS) - 8);
            const wEndB = Math.min(subGrid.length - 1, Math.ceil((sl[sl.length - 1][1] * scale) / BIN_MS) + 8);
            const wLen = wEndB - wStartB + 1;
            if (wLen < 20) continue;

            let subSum = 0;
            for (let k = wStartB; k <= wEndB; k++) subSum += subGrid[k];
            const subMean = subSum / wLen;
            const subCentered = new Float32Array(wLen);
            let subNorm2 = 0;
            for (let k = 0; k < wLen; k++) {
                const v = subGrid[wStartB + k] - subMean;
                subCentered[k] = v;
                subNorm2 += v * v;
            }
            if (subNorm2 < 1e-4) continue;
            const subNorm = Math.sqrt(subNorm2);

            const maxPad = Math.floor(wLen * 0.40);
            const evalShift = (sh) => {
                const rStart = wStartB + sh;
                if (rStart < -maxPad || rStart + wLen > refGrid.length + maxPad) return null;
                let dot = 0, rSum = 0, rSum2 = 0;
                for (let k = 0; k < wLen; k++) {
                    const rIdx = rStart + k;
                    const rv = (rIdx >= 0 && rIdx < refGrid.length) ? refGrid[rIdx] : 0;
                    rSum += rv;
                    rSum2 += rv * rv;
                    dot += subCentered[k] * rv;
                }
                const rVar = Math.max(1e-4, rSum2 - (rSum * rSum) / wLen);
                return { sh, offsetMs: sh * BIN_MS, corr: dot / (subNorm * Math.sqrt(rVar)) };
            };

            // 2-stage coarse-to-fine scan over [-120s .. +180s]
            const coarseCands = [];
            const evaluated = new Set();
            for (let sh = minShiftB; sh <= maxShiftB; sh += 2) {
                evaluated.add(sh);
                const c = evalShift(sh);
                if (c) coarseCands.push(c);
            }
            coarseCands.sort((a, b) => b.corr - a.corr);
            const coarsePeaks = [];
            for (const c of coarseCands) {
                if (coarsePeaks.every(p => Math.abs(p.sh - c.sh) >= 4)) {
                    coarsePeaks.push(c);
                    if (coarsePeaks.length >= 20) break;
                }
            }

            const cands = [...coarsePeaks];
            for (const pk of coarsePeaks) {
                const loSh = Math.max(minShiftB, pk.sh - 2);
                const hiSh = Math.min(maxShiftB, pk.sh + 2);
                for (let sh = loSh; sh <= hiSh; sh++) {
                    if (evaluated.has(sh)) continue;
                    evaluated.add(sh);
                    const c = evalShift(sh);
                    if (c) cands.push(c);
                }
            }

            cands.sort((a, b) => b.corr - a.corr);
            const peaks = [];
            for (const c of cands) {
                if (peaks.every(p => Math.abs(p.sh - c.sh) > 4)) {
                    peaks.push(c);
                    if (peaks.length >= 18) break;
                }
            }
            if (peaks.length > 0) {
                windows.push({
                    midMs: sl[Math.floor(sl.length / 2)][0],
                    winStarts: sl.map(iv => iv[0]),
                    cands: peaks
                });
            }
        }

        if (windows.length < 2) continue;

        const dp = windows.map(w => w.cands.map(() => ({ best: -Infinity, prev: -1 })));
        for (let j = 0; j < windows[0].cands.length; j++) {
            const c = windows[0].cands[j];
            dp[0][j].best = (c.offsetMs < minShiftMs + 5000 || c.offsetMs > maxShiftMs - 5000) ? -Infinity : (c.corr * 100 - Math.abs(c.offsetMs) * 0.0004);
        }

        const maxDeltaMs = wideMode ? 150000 : 95000;
        for (let i = 1; i < windows.length; i++) {
            const dt = Math.max(1000, windows[i].midMs - windows[i - 1].midMs);
            for (let j = 0; j < windows[i].cands.length; j++) {
                const cur = windows[i].cands[j];
                for (let p = 0; p < windows[i - 1].cands.length; p++) {
                    if (dp[i - 1][p].best === -Infinity) continue;
                    const prev = windows[i - 1].cands[p];
                    const delta = cur.offsetMs - prev.offsetMs;
                    if (delta < -dt * 0.55 || Math.abs(delta) > maxDeltaMs) continue;
                    let pen = Math.abs(delta) <= 1000
                        ? Math.abs(delta) * 0.0005
                        : (10 + Math.abs(delta) * 0.0006);
                    if (delta < -1200) pen += 4 + Math.abs(delta) * 0.0003;
                    const val = dp[i - 1][p].best + cur.corr * 100 - pen;
                    if (val > dp[i][j].best) dp[i][j] = { best: val, prev: p };
                }
            }
            if (dp[i].every(x => x.best === -Infinity)) {
                let bestP = 0;
                for (let p = 1; p < dp[i - 1].length; p++) {
                    if (dp[i - 1][p].best > dp[i - 1][bestP].best) bestP = p;
                }
                for (let j = 0; j < windows[i].cands.length; j++) {
                    dp[i][j] = {
                        best: dp[i - 1][bestP].best + windows[i].cands[j].corr * 100 - 30,
                        prev: bestP
                    };
                }
            }
        }

        let bestLast = 0;
        for (let j = 1; j < dp[windows.length - 1].length; j++) {
            if (dp[windows.length - 1][j].best > dp[windows.length - 1][bestLast].best) bestLast = j;
        }

        const rawPath = [];
        let curJ = bestLast;
        for (let i = windows.length - 1; i >= 0; i--) {
            rawPath.unshift({
                midMs: windows[i].midMs,
                winStarts: windows[i].winStarts,
                cands: windows[i].cands,
                ...windows[i].cands[curJ]
            });
            curJ = Math.max(0, dp[i][curJ].prev);
        }

        // Prefer high-confidence anchors that do not straddle commercial breaks
        const hi = rawPath.filter(a => a.corr >= 0.45);
        const filtered = hi.length >= 5 ? hi : rawPath.filter(a => a.corr >= 0.25);
        const used = filtered.length >= 2 ? filtered : rawPath;
        const anchors = used.map(a => ({
            midMs: a.midMs,
            offsetMs: fineRefineOffset(a.winStarts, refStarts, scale, a.offsetMs),
            corr: a.corr,
            cands: a.cands
        }));

        // Suppress any remaining single-window spikes
        for (let i = 1; i < anchors.length - 1; i++) {
            const prevOff = anchors[i - 1].offsetMs;
            const curOff = anchors[i].offsetMs;
            const nextOff = anchors[i + 1].offsetMs;
            const lo = Math.min(prevOff, nextOff);
            const hiB = Math.max(prevOff, nextOff);
            if (curOff > hiB + 4000 || curOff < lo - 4000) {
                const target = Math.round((prevOff + nextOff) / 2);
                const replacement = anchors[i].cands.find(c => c.offsetMs >= lo - 1500 && c.offsetMs <= hiB + 1500);
                anchors[i].offsetMs = replacement ? replacement.offsetMs : target;
            }
        }

        const avgCorr = anchors.reduce((s, a) => s + a.corr, 0) / anchors.length;
        if (avgCorr < 0.30) continue;

        const actModel = buildActStepMapper(anchors, subIntervalsAll, subStartsAll, refStarts, scale, subGrid, refGrid, BIN_MS);
        const mapFn = actModel.mapFn;
        const errors = [];
        for (const tSub of subStartsAll) {
            const mapped = mapFn(tSub);
            const idx = nearestIndex(refStarts, mapped);
            const absErr = Math.abs(refStarts[idx] - mapped);
            if (absErr <= 550) errors.push(absErr);
        }

        const matched = errors.length;
        const medErr = errors.length > 0 ? median(errors) : 999;
        const dpScore = dp[windows.length - 1][bestLast].best;
        const excessActsPenalty = Math.max(0, actModel.actsCount - 9) * 35;
        const scaleBonus = (scale === 1.0) ? 40 : 0;
        const totalScore = dpScore + matched * 1.2 - medErr * 0.15 - excessActsPenalty + scaleBonus;

        const cand = {
            mode: 'piecewise',
            score: totalScore,
            avgCorr,
            scaleFactor: scale,
            offsetMs: actModel.firstOffsetMs,
            anchorsCount: actModel.actsCount,
            mapFn,
            matched,
            total: subStartsAll.length,
            inlierRatio: matched / Math.min(subStartsAll.length, refStarts.length),
            medianErrMs: Math.round(medErr)
        };
        if (scale === 1.0) {
            if (!scale1Best || totalScore > scale1Best.score) scale1Best = cand;
        } else if (!nonScale1Best || totalScore > nonScale1Best.score) {
            nonScale1Best = cand;
        }
    }

    if (!scale1Best) return nonScale1Best;
    if (!nonScale1Best) return scale1Best;
    const nonScaleWins =
        (nonScale1Best.matched >= Math.ceil(scale1Best.matched * 1.15) && nonScale1Best.matched >= scale1Best.matched + 25) ||
        (nonScale1Best.avgCorr >= scale1Best.avgCorr + 0.08 && nonScale1Best.matched >= Math.ceil(scale1Best.matched * 1.05));
    return nonScaleWins ? nonScale1Best : scale1Best;
}

function countUnshiftedMatches(subStarts, refStarts) {
    let hits = 0;
    for (const t of subStarts) {
        const idx = nearestIndex(refStarts, t);
        if (Math.abs(refStarts[idx] - t) <= 450) hits++;
    }
    return hits;
}

/**
 * Find optimal alignment (global linear first; if cuts/commercial breaks exist, speech-activity DP piecewise).
 */
function findBestAlignment(subInput, refInput) {
    const subIntervals = normalizeIntervals(subInput);
    const refIntervals = normalizeIntervals(refInput);
    const subStarts = subIntervals.map(iv => iv[0]);
    const refStarts = refIntervals.map(iv => iv[0]);
    if (subStarts.length < 12 || refStarts.length < 12) return null;

    const minLen = Math.min(subStarts.length, refStarts.length);
    const zeroMatched = countUnshiftedMatches(subStarts, refStarts);
    const gateAlignment = (cand) => {
        if (!cand) return null;
        const largeShift = Math.abs(cand.offsetMs || 0) >= 500 || Math.abs((cand.scaleFactor || 1) - 1.0) >= 0.002;
        if (largeShift && zeroMatched >= 0.72 * minLen && cand.matched < Math.ceil(zeroMatched * 1.08)) {
            log('debug', `[refSync] safety gate kept unshifted timing (zeroMatched=${zeroMatched}/${minLen}, cand=${cand.matched})`);
            return null;
        }
        return cand;
    };

    const globalBest = findGlobalAlignment(subStarts, refStarts);

    // Sparse MKV anchor references (< 60 cues across 3-5 seeked windows) are designed for global linear/FPS alignment
    if (refStarts.length < 60) {
        return gateAlignment(globalBest);
    }

    if (globalBest && globalBest.matched >= 0.72 * minLen && globalBest.medianErrMs <= 200) {
        return gateAlignment(globalBest);
    }

    const piecewiseBest = findPiecewiseAlignment(subIntervals, refIntervals, globalBest ? globalBest.offsetMs : 0);
    if (piecewiseBest && piecewiseBest.inlierRatio >= 0.26 && piecewiseBest.avgCorr >= 0.34 &&
        (!globalBest || piecewiseBest.matched >= Math.ceil(globalBest.matched * 1.12) || (piecewiseBest.avgCorr >= 0.44 && piecewiseBest.matched > globalBest.matched))) {
        return gateAlignment(piecewiseBest);
    }

    return gateAlignment(globalBest);
}

function alignToReference(subContent, format, refData) {
    const subIntervals = extractCueIntervals(subContent, format);
    if (subIntervals.length < 12) return null;
    return findBestAlignment(subIntervals, refData);
}

// =====================================================
// Release Matching Helpers (group/source aware)
// =====================================================

function releaseMatchTier(videoParsed, subParsed, contentType) {
    if (!videoParsed || !subParsed) return 0;

    // Reject episode or season mismatch on series
    if (contentType === 'series') {
        const vEp = videoParsed.episodeNumbers || [];
        const sEp = subParsed.episodeNumbers || [];
        const vSe = videoParsed.seasons || [];
        const sSe = subParsed.seasons || [];
        if (vEp.length > 0 && sEp.length > 0) {
            if (!vEp.some(e => sEp.includes(e))) return 0;
            if (vSe.length > 0 && sSe.length > 0 && !vSe.some(s => sSe.includes(s))) return 0;
        }
    }

    const vGroup = (videoParsed.group || '').toLowerCase();
    const sGroup = (subParsed.group || '').toLowerCase();
    const groupExact = !!(vGroup && sGroup && vGroup === sGroup);
    const groupPartial = !!(vGroup && sGroup && !groupExact && (vGroup.includes(sGroup) || sGroup.includes(vGroup)));

    const isWebSrc = (s) => /^(?:web|web-?dl|web-?rip)$/i.test(String(s || ''));
    const isBluraySrc = (s) => /^(?:blu-?ray|bd-?rip|br-?rip|remux)$/i.test(String(s || ''));
    const vSources = videoParsed.sources || [];
    const sSources = subParsed.sources || [];
    const exactSourceMatch = vSources.length > 0 && sSources.length > 0 && vSources.some(s => sSources.includes(s));
    const webFamilyMatch = vSources.some(isWebSrc) && sSources.some(isWebSrc);
    const blurayFamilyMatch = vSources.some(isBluraySrc) && sSources.some(isBluraySrc);
    const sourceMatch = exactSourceMatch || webFamilyMatch || blurayFamilyMatch;

    const normCodec = (c) => {
        if (!c) return '';
        const l = c.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (['h264', 'x264', 'avc'].includes(l)) return 'h264';
        if (['h265', 'x265', 'hevc'].includes(l)) return 'hevc';
        return l;
    };
    const resMatch = !!(videoParsed.resolution && subParsed.resolution && videoParsed.resolution === subParsed.resolution);
    const vc1 = normCodec(videoParsed.videoCodec);
    const vc2 = normCodec(subParsed.videoCodec);
    const codecMatch = !!(vc1 && vc2 && vc1 === vc2);

    if (groupExact && sourceMatch) return 3; // exact release + source match
    if (groupExact || (groupPartial && sourceMatch)) return 2; // strong group match
    if (sourceMatch) return 1; // same source type (orange badge only, not used as cross-group ref)
    return 0;
}

// =====================================================
// Persistent Reference Storage & Discovery
// =====================================================

function setRefLRU(refKey, entry) {
    capTo(refLRU, REF_LRU_MAX);
    refLRU.delete(refKey);
    refLRU.set(refKey, entry);
}

async function getReferenceStarts(refKey) {
    if (!refKey) return null;
    const hit = refLRU.get(refKey);
    if (hit) {
        refLRU.delete(refKey);
        refLRU.set(refKey, hit);
        return hit;
    }
    try {
        const res = await metaDb.execute({
            sql: 'SELECT starts_json, source_lang, source_name FROM sync_references WHERE ref_key = ?',
            args: [refKey]
        });
        if (res.rows.length === 0) return null;
        const row = res.rows[0];
        const starts = JSON.parse(row.starts_json);
        if (!Array.isArray(starts) || starts.length < 12) return null;
        const entry = { starts, sourceLang: row.source_lang || '', sourceName: row.source_name || '' };
        setRefLRU(refKey, entry);
        return entry;
    } catch (err) {
        log('debug', `[refSync] DB read failed: ${err.message}`);
        return null;
    }
}

async function saveReferenceStarts(refKey, starts, sourceLang = '', sourceName = '') {
    if (!refKey || !Array.isArray(starts) || starts.length < 12) return;
    const entry = { starts, sourceLang, sourceName };
    setRefLRU(refKey, entry);
    try {
        await metaDb.execute({
            sql: `INSERT INTO sync_references (ref_key, starts_json, source_lang, source_name, cue_count, created_at)
                  VALUES (?, ?, ?, ?, ?, strftime('%s','now'))
                  ON CONFLICT(ref_key) DO UPDATE SET
                    starts_json = excluded.starts_json,
                    source_lang = excluded.source_lang,
                    source_name = excluded.source_name,
                    cue_count   = excluded.cue_count,
                    created_at  = strftime('%s','now')`,
            args: [refKey, JSON.stringify(starts), sourceLang, sourceName, starts.length]
        });
    } catch (err) {
        log('debug', `[refSync] DB write failed: ${err.message}`);
    }
}

async function fetchOsJson(searchPath) {
    const cached = osSearchCache.get(searchPath);
    if (cached && Date.now() - cached.ts < OS_SEARCH_TTL_MS) {
        return cached.data;
    }
    try {
        const res = await fetch(`${OS_BASE_URL}${searchPath}`, {
            headers: { 'X-User-Agent': OS_USER_AGENT, 'Accept': 'application/json' },
            signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
            redirect: 'follow'
        });
        if (!res.ok) return [];
        const data = await res.json();
        const arr = Array.isArray(data) ? data : [];
        capTo(osSearchCache, OS_SEARCH_MAX);
        osSearchCache.set(searchPath, { data: arr, ts: Date.now() });
        return arr;
    } catch (err) {
        log('debug', `[refSync] OS lookup failed (${searchPath}): ${err.message}`);
        return [];
    }
}

function buildOsDirectUrl(rawUrl, format = 'srt') {
    if (!rawUrl) return null;
    return rawUrl.replace(/\.gz$/, '') + '.' + format;
}

function pickBestOsCandidate(entries) {
    const filtered = entries.filter((e) => {
        if (!e || !e.SubDownloadLink) return false;
        const fmt = (e.SubFormat || '').toLowerCase();
        return fmt === 'srt' || fmt === 'vtt';
    });
    if (filtered.length === 0) return null;
    filtered.sort((a, b) => {
        const aEng = (a.ISO639 || '').toLowerCase() === 'en' ? 1 : 0;
        const bEng = (b.ISO639 || '').toLowerCase() === 'en' ? 1 : 0;
        if (bEng !== aEng) return bEng - aEng;
        return (parseInt(b.SubDownloadsCnt, 10) || 0) - (parseInt(a.SubDownloadsCnt, 10) || 0);
    });
    return filtered[0];
}

function parseLastTsSec(ts) {
    if (!ts || typeof ts !== 'string') return 0;
    const m = ts.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
    if (!m) return 0;
    return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
}

function pickSourceFallbackCandidate(engEntries, videoParsed, contentType, videoFilename = '') {
    const type = contentType || 'series';
    const videoCut = extractCutProfile(videoFilename);
    const parsedAll = [];
    let count25 = 0;
    let countNtsc = 0;
    let dl25 = 0;
    let dlNtsc = 0;

    for (const entry of engEntries) {
        const fmt = (entry.SubFormat || '').toLowerCase();
        if (fmt !== 'srt' && fmt !== 'vtt') continue;
        const name = entry.MovieReleaseName || entry.SubFileName || '';
        if (!name) continue;
        const subParsed = adaptForMatcher(name);
        const tier = releaseMatchTier(videoParsed, subParsed, type);
        const lastSec = parseLastTsSec(entry.SubLastTS);
        const fpsVal = parseFloat(entry.MovieFPS);
        const dlCnt = parseInt(entry.SubDownloadsCnt, 10) || 0;
        const isExplicit25 = !Number.isNaN(fpsVal) && Math.abs(fpsVal - 25) < 0.2;
        const isExplicitNtsc = !Number.isNaN(fpsVal) && (Math.abs(fpsVal - 23.976) < 0.25 || Math.abs(fpsVal - 24) < 0.2 || Math.abs(fpsVal - 29.97) < 0.2);
        if (isExplicit25) { count25++; dl25 += dlCnt + 1; }
        if (isExplicitNtsc) { countNtsc++; dlNtsc += dlCnt + 1; }
        const cut = extractCutProfile(name);
        parsedAll.push({ entry, name, subParsed, tier, lastSec, isExplicit25, isExplicitNtsc, cut });
    }

    const hasWebSrc = (arr) => (arr || []).some(s => /^(?:web|web-?dl|web-?rip)$/i.test(String(s || '')));
    const hasBluraySrc = (arr) => (arr || []).some(s => /^(?:blu-?ray|bd-?rip|br-?rip|remux)$/i.test(String(s || '')));
    const hasDvdSrc = (arr) => (arr || []).some(s => /^(?:dvd|dvd-?rip)$/i.test(String(s || '')));
    const isBlurayVid = hasBluraySrc(videoParsed?.sources) || /\b(?:remux|blu-?ray|bdrip)\b/i.test(videoFilename);

    const durs25 = parsedAll.filter(x => x.isExplicit25 && x.lastSec >= 120).map(x => x.lastSec);
    const med25Dur = durs25.length > 0 ? median(durs25) : 0;
    const isEffectively25 = (x) => x.isExplicit25 || (med25Dur > 0 && x.lastSec >= 120 && Math.abs(x.lastSec - med25Dur) / med25Dur <= 0.015);

    let usedCrossSource = false;
    let srcMatches = parsedAll.filter(x => x.tier >= 1);
    if (srcMatches.length === 0) {
        usedCrossSource = true;
        // Cross-source fallback: BluRay/REMUX/BDRip <-> WEB-DL/WEBRip (or PBS/DVD master if all WEB entries are 25fps)
        let crossMatches = [];
        if (isBlurayVid) {
            const webMatches = parsedAll.filter(x => hasWebSrc(x.subParsed?.sources));
            if (videoCut.fpsFamily !== 'pal' && med25Dur > 0) {
                // A Blu-ray/REMUX is the full master: prefer the longest non-25fps (PBS/DVD/WEB) reference
                // when WEB candidates are 25fps PAL cuts or noticeably shorter (trimmed) than the master.
                const longestNonPalWeb = Math.max(0, ...webMatches.filter(x => !isEffectively25(x)).map(x => x.lastSec));
                const masterMatches = parsedAll.filter(x =>
                    (hasDvdSrc(x.subParsed?.sources) || /\bpbs\b/i.test(x.name)) &&
                    !isEffectively25(x) &&
                    x.lastSec >= med25Dur * 1.032 &&
                    x.lastSec >= longestNonPalWeb * 1.015
                );
                crossMatches = masterMatches.length > 0 ? masterMatches : webMatches;
            } else {
                crossMatches = webMatches;
            }
        } else if (hasWebSrc(videoParsed?.sources)) {
            crossMatches = parsedAll.filter(x => hasBluraySrc(x.subParsed?.sources));
        }
        if (crossMatches.length === 0) return null;
        srcMatches = crossMatches;
    }

    const durations = parsedAll.map(x => x.lastSec).filter(s => s >= 120);
    const medianDur = durations.length >= 3 ? median(durations) : 0;
    const is25Majority = (isBlurayVid && videoCut.fpsFamily !== 'pal')
        ? false
        : (count25 > countNtsc || (count25 > 0 && dl25 > dlNtsc * 2));

    let pool;
    if (is25Majority) {
        // UK/25fps-majority shows (e.g. BBC documentaries): prefer 25fps cluster matching consensus duration, avoid rare 23.976 slowdown outliers
        const nonSlowOutlier = srcMatches.filter(x => {
            if (x.isExplicitNtsc && !x.isExplicit25) return false;
            if (medianDur > 0 && x.lastSec >= 120 && (x.lastSec / medianDur) > 1.028) return false;
            return true;
        });
        pool = nonSlowOutlier.length > 0 ? nonSlowOutlier : srcMatches;
        if (videoCut.fpsFamily !== 'ntsc') {
            const pal25 = pool.filter(isEffectively25);
            if (pal25.length > 0) pool = pal25;
        }
    } else {
        // US/NTSC-majority shows: exclude PAL 25fps speedup outliers (e.g., GDR ~39:45 vs 41:30 WEB) when normal-speed subs exist
        const isShortOutlier = (x) => medianDur > 0 && x.lastSec >= 120 && (x.lastSec / medianDur) < 0.975;
        const isPalTagged = (x) => /\b(?:pdtv|dvb|pal|25fps)\b/i.test(x.name);
        const normalMatches = srcMatches.filter(x => !isEffectively25(x) && !isShortOutlier(x) && !isPalTagged(x));

        if (normalMatches.length === 0 && videoCut.fpsFamily !== 'pal' &&
            srcMatches.every(x => x.isExplicit25 || isShortOutlier(x) || isPalTagged(x))) {
            const crossNormal = parsedAll.filter(x =>
                (hasBluraySrc(x.subParsed?.sources) || hasWebSrc(x.subParsed?.sources)) &&
                !isEffectively25(x) && !isShortOutlier(x) && !isPalTagged(x)
            );
            if (crossNormal.length > 0) {
                pool = crossNormal;
            } else {
                return null;
            }
        } else {
            pool = normalMatches.length > 0 ? normalMatches : srcMatches;
        }
    }

    if (videoCut.regionCut) {
        const sameOrNeutral = pool.filter(x => !x.cut.regionCut || x.cut.regionCut === videoCut.regionCut);
        if (sameOrNeutral.length > 0) pool = sameOrNeutral;
    }
    if (!videoCut.isMultiEp) {
        const singleEp = pool.filter(x => !x.cut.isMultiEp);
        if (singleEp.length > 0) pool = singleEp;
    }

    let bestEntry = null;
    let bestRank = -1;
    for (const item of pool) {
        const sim = calculateParsedSimilarity(videoParsed, item.subParsed, type);
        const dl = Math.min(20, Math.log10((parseInt(item.entry.SubDownloadsCnt, 10) || 0) + 1) * 4);
        const ungroupedBonus = !item.subParsed.group ? 40 : 0;
        const cutDelta = scoreCutCompatibility(videoFilename, item.name);
        const hiDelta = /\bnon[-_.\s]?hi\b/i.test(item.name) ? 15 : (/\bhi\b/i.test(item.name) ? -15 : 0);
        const vSrcs = videoParsed?.sources || [];
        const sSrcs = item.subParsed?.sources || [];
        const exactSrcBonus = (vSrcs.length > 0 && sSrcs.length > 0 && vSrcs.some(s => sSrcs.includes(s))) ? 15 : 0;
        const rank = item.tier * 100 + ungroupedBonus + sim + dl + cutDelta + hiDelta + exactSrcBonus;
        if (rank > bestRank) {
            bestRank = rank;
            bestEntry = item.entry;
        }
    }
    return bestEntry ? { ...bestEntry, _isCrossSource: usedCrossSource } : null;
}

/**
 * Resolve reference metadata for a playback request (fast: checks cache + up to 1 OS JSON call).
 */

let activeMkvWarm = null; // { key, abortController, promise }
const mkvWarmMissCache = new Map(); // refKey -> { ts, ttlMs }
const MKV_NOT_FOUND_TTL_MS = 15 * 1000;
const MKV_NO_TRACK_TTL_MS = 15 * 60 * 1000;

const mkvForcedSignsCache = new Map(); // refKey -> { lang, srt, cueCount, ts }
const mkvForcedPending = new Set();
const MKV_FORCED_SIGNS_TTL_MS = 2 * 60 * 60 * 1000;

function getCachedMkvForcedSigns(mkvKey) {
    if (!mkvKey) return null;
    const hit = mkvForcedSignsCache.get(mkvKey);
    if (!hit) return null;
    if (Date.now() - hit.ts > MKV_FORCED_SIGNS_TTL_MS) {
        mkvForcedSignsCache.delete(mkvKey);
        return null;
    }
    return hit;
}

function warmForcedSignsInBackground(refKey, fileUrl, authHeader, probe, fileSize) {
    if (!refKey || !probe || mkvForcedSignsCache.has(refKey) || mkvForcedPending.has(refKey)) return;
    if (fileSize && Number(fileSize) > 6 * 1024 * 1024 * 1024) return;
    const forcedTrack = probe.bestForcedArabic || probe.bestForcedEnglish;
    if (!forcedTrack || typeof forcedTrack.index !== 'number') return;
    const lang = probe.bestForcedArabic ? 'ara' : 'eng';
    mkvForcedPending.add(refKey);
    setImmediate(async () => {
        try {
            const ex = require('./embeddedExtractor');
            const srt = await ex.extractForcedSignsAsSrt(fileUrl, authHeader, forcedTrack.index, { timeoutMs: 25000 });
            const ivs = extractCueIntervals(srt, 'srt');
            if (ivs.length >= 1 && ivs.length <= 80) {
                if (mkvForcedSignsCache.size >= 80) {
                    mkvForcedSignsCache.delete(mkvForcedSignsCache.keys().next().value);
                }
                mkvForcedSignsCache.set(refKey, { lang, srt, cueCount: ivs.length, ts: Date.now() });
                log('info', `[refSync] cached forced signs for ${refKey} (${ivs.length} cues, lang=${lang})`);
            }
        } catch (err) {
            log('debug', `[refSync] forced signs warm skipped for ${refKey}: ${err.message}`);
        } finally {
            mkvForcedPending.delete(refKey);
        }
    });
}

function normMkvRefKey(videoFilename) {
    if (!isRealFilename(videoFilename)) return null;
    const stem = String(videoFilename)
        .trim()
        .toLowerCase()
        .replace(/\.(mkv|mp4|avi|mov|webm|ts)$/i, '')
        .replace(/-(?:obfuscated|\d{2,4})$/i, '')
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '');
    return stem.length >= 6 ? `mkv:${stem}` : null;
}

function normalizeCommonFps(fps) {
    const n = Number(fps);
    if (!Number.isFinite(n) || n < 18 || n > 65) return 0;
    if (n > 45 && n < 55) return n / 2;       // 50i/50p -> 25.0
    if (n > 55 && n < 62) return n / 2;       // 59.94p -> 29.97
    return n;
}

function lookupRefFpsFromEntries(job, cachedSourceName = '') {
    const direct = normalizeCommonFps(job.textRefFps);
    if (direct) return direct;
    const entries = Array.isArray(job.engEntries) ? job.engEntries : [];
    const nameStr = String(cachedSourceName || job.textRefUrl || '');
    const idMatch = nameStr.match(/\/file\/(\d+)/);
    if (idMatch && entries.length > 0) {
        const hit = entries.find((e) => String(e.IDSubtitleFile || '') === idMatch[1]);
        if (hit) {
            const fps = normalizeCommonFps(hit.MovieFPS);
            if (fps) return fps;
        }
    }
    return 0;
}

async function tryRescaleTextRefToVideoFps(refKey, probe, job, fileName, imdbId, season, episode) {
    const vFps = normalizeCommonFps(probe && probe.videoFps);
    if (!vFps) return null;

    let baseStarts = null;
    let sourceName = '';
    if (job.textRefKey) {
        const cached = await getReferenceStarts(job.textRefKey);
        if (cached && cached.starts && cached.starts.length >= 12) {
            baseStarts = cached.starts;
            sourceName = cached.sourceName || '';
        }
    }
    if (!baseStarts && job.textRefUrl) {
        try {
            const dl = await fetch(job.textRefUrl, { signal: AbortSignal.timeout(8000) });
            if (dl.ok) {
                const txt = await dl.text();
                const ivs = extractCueIntervals(txt, job.textRefUrl.endsWith('.vtt') ? 'vtt' : 'srt');
                if (ivs.length >= 12) {
                    baseStarts = ivs;
                    sourceName = job.textRefUrl.slice(-60);
                }
            }
        } catch (_) {}
    }
    if (!baseStarts || baseStarts.length < 12) return null;

    let refFps = lookupRefFpsFromEntries(job, sourceName);
    const lastEntry = baseStarts[baseStarts.length - 1];
    const lastSec = (Array.isArray(lastEntry) ? lastEntry[0] : lastEntry) / 1000;
    const durSec = Number(probe && probe.durationSec) || 0;

    // Infer 25 <-> 23.976 from duration when unambiguous (also overrides mislabeled MovieFPS=23.976 on 25fps PAL files)
    if (durSec > 600 && lastSec > 600) {
        if (Math.abs(vFps - 23.976) < 0.15 && lastSec * (25.0 / 23.976) <= durSec - 5 && durSec - lastSec > 90 && durSec - lastSec < 320 && (durSec - lastSec) / durSec >= 0.048) {
            refFps = 25.0;
        } else if (!refFps && Math.abs(vFps - 25.0) < 0.15 && lastSec > durSec + 10 && lastSec * (23.976 / 25.0) <= durSec - 5) {
            refFps = 23.976;
        }
    }
    if (!refFps) return null;

    const ratio = refFps / vFps;
    if (Math.abs(ratio - 1.0) < 0.015 || Math.abs(ratio - 1.0) > 0.08) return null;

    // Sanity check: rescaled last cue must fit inside the actual video duration
    if (durSec > 300 && lastSec * ratio > durSec + 25) {
        log('debug', `[refSync] skipping FPS rescale (${refFps}->${vFps.toFixed(3)}): rescaled last=${(lastSec*ratio).toFixed(0)}s > dur=${durSec.toFixed(0)}s`);
        return null;
    }

    const scaled = baseStarts.map((item) =>
        Array.isArray(item)
            ? [Math.round(item[0] * ratio), Math.round(item[1] * ratio)]
            : Math.round(item * ratio)
    );
    const label = `${fileName} [fps:${refFps}->${vFps.toFixed(3)}]`;
    await saveReferenceStarts(refKey, scaled, 'eng', label);
    if (imdbId) recordRecentTitleRef(imdbId, season, episode, { refKey, refUrl: null });
    log('info', `[refSync] FPS-rescaled text ref into ${refKey} (${refFps}fps -> ${vFps.toFixed(3)}fps, ratio=${ratio.toFixed(4)}, ${scaled.length} cues, dur=${durSec.toFixed(0)}s)`);
    return scaled;
}

function warmWebdavMkvReference(refKey, videoFilename, imdbId, season, episode, opts = {}) {
    if (!refKey || process.env.ENABLE_WEBDAV_MKV_WARM === 'false') return null;
    if (activeMkvWarm && activeMkvWarm.key === refKey) {
        return activeMkvWarm.promise;
    }
    const missed = mkvWarmMissCache.get(refKey);
    if (missed && Date.now() - missed.ts < missed.ttlMs) {
        return null;
    }

    // Strict concurrency=1: abort any older episode extraction immediately so 2 files are never pulled together
    if (activeMkvWarm && activeMkvWarm.key !== refKey) {
        try { activeMkvWarm.abortController.abort(); } catch (_) {}
        log('info', `[refSync] aborted previous MKV warm (${activeMkvWarm.key}) for ${refKey}`);
    }

    const abortController = new AbortController();
    const job = {
        key: refKey,
        abortController,
        promise: null,
        hasDiscTextRef: Boolean(opts.hasDiscTextRef),
        hasExactTextRef: Boolean(opts.hasExactTextRef),
        torboxApiKey: opts.torboxApiKey || null,
        isOwner: Boolean(opts.isOwner),
        textRefKey: opts.textRefKey || null,
        textRefUrl: opts.textRefUrl || null,
        textRefFps: opts.textRefFps || 0,
        engEntries: opts.engEntries || null
    };

    job.promise = (async () => {
        const t0 = Date.now();
        try {
            if (!job.torboxApiKey && !job.isOwner) return null;
            // Brief yield so the video player fills its initial startup buffer without delaying TorBox/AI sync
            await new Promise((r) => setTimeout(r, job.torboxApiKey ? 100 : 120));
            if (abortController.signal.aborted) return null;
            const ex = require('./embeddedExtractor');
            let f = null;
            let authHeader = null;
            if (job.torboxApiKey) {
                const { findTorboxStreamForFile } = require('./torboxSync');
                f = await findTorboxStreamForFile(job.torboxApiKey, videoFilename, { season, episode });
            } else if (job.isOwner && ex.isEmbeddedExtractionConfigured()) {
                authHeader = ex.getWebdavConfig().authHeader;
                f = await ex.findWebdavFileByFilename(videoFilename, { imdbId, season, episode });
            }
            if (abortController.signal.aborted) return null;
            if (!f || f.score < 700) {
                mkvWarmMissCache.set(refKey, { ts: Date.now(), ttlMs: MKV_NOT_FOUND_TTL_MS });
                return null;
            }
            // Fast Matroska Cues index path (0.2s-0.7s, no ffmpeg decoding required)
            if (/\.(mkv|webm)(?:\?|$)/i.test(f.name || f.url)) {
                try {
                    const { readMkvIndexedSubtitles } = require('./mkvCuesReader');
                    const indexed = await readMkvIndexedSubtitles(f.url, {
                        authHeader,
                        signal: abortController.signal,
                        timeoutMs: 8000
                    });
                    if (abortController.signal.aborted) return null;
                    if (indexed && Array.isArray(indexed.intervals) && indexed.intervals.length >= 50) {
                        await saveReferenceStarts(
                            refKey,
                            indexed.intervals,
                            indexed.language || 'und',
                            `${f.name} [mkv-cues:${indexed.codec}]`
                        );
                        if (imdbId) recordRecentTitleRef(imdbId, season, episode, { refKey, refUrl: null });
                        log('info', `[refSync] warmed fast MKV Cues reference ${refKey} (${indexed.intervals.length} cues in ${Date.now() - t0}ms, ${(indexed.bytesRead / 1024).toFixed(0)}KB from ${f.name}, track=${indexed.language || 'und'}#${indexed.order} ${indexed.codec}, fps=${indexed.fps ? indexed.fps.toFixed(3) : '?'})`);
                        if (indexed.hasForcedTextTrack) {
                            setImmediate(async () => {
                                try {
                                    const bgProbe = await ex.probeEmbeddedSubtitleTracks(f.url, authHeader);
                                    warmForcedSignsInBackground(refKey, f.url, authHeader, bgProbe, f.size);
                                } catch (_) {}
                            });
                        }
                        return indexed.intervals;
                    }
                } catch (cuesErr) {
                    log('debug', `[refSync] MKV Cues fast path skipped for ${f.name}: ${cuesErr.message}`);
                }
            }
            // Always run lightweight (<1MB) ffprobe header check first so we learn exact videoFps & duration
            const probe = await ex.probeEmbeddedSubtitleTracks(f.url, authHeader);
            if (abortController.signal.aborted) return null;
            const scheduleForced = () => warmForcedSignsInBackground(refKey, f.url, authHeader, probe, f.size);
            const candidateTracks = (probe.syncTracks && probe.syncTracks.length > 0)
                ? probe.syncTracks.slice(0, 3)
                : [probe.bestEnglish || probe.bestArabic || (probe.textStreams && probe.textStreams[0])].filter(Boolean);
            const bitmapTracks = (probe.bitmapSyncTracks || []).slice(0, 1);
            if (candidateTracks.length === 0 && bitmapTracks.length === 0) {
                if (process.env.ENABLE_AUDIO_VAD_SYNC !== 'false' && probe.durationSec >= 120) {
                    try {
                        const { extractAudioVadIntervals } = require('./audioVadSync');
                        const vadIntervals = await extractAudioVadIntervals(f.url, authHeader, probe.durationSec, {
                            fileSize: f.size || 0,
                            signal: abortController.signal
                        });
                        if (abortController.signal.aborted) return null;
                        if (vadIntervals.length >= 15) {
                            await saveReferenceStarts(refKey, vadIntervals, 'aud', `${f.name} [vad-audio]`);
                            if (imdbId) recordRecentTitleRef(imdbId, season, episode, { refKey, refUrl: null });
                            log('info', `[refSync] warmed Silero VAD audio reference ${refKey} (${vadIntervals.length} speech anchors in ${Date.now() - t0}ms from ${f.name})`);
                            scheduleForced();
                            return vadIntervals;
                        }
                    } catch (vadErr) {
                        log('debug', `[refSync] Silero VAD fallback skipped for ${f.name}: ${vadErr.message}`);
                    }
                }
                scheduleForced();
                const rescaled = await tryRescaleTextRefToVideoFps(refKey, probe, job, f.name, imdbId, season, episode);
                if (rescaled) return rescaled;
                mkvWarmMissCache.set(refKey, { ts: Date.now(), ttlMs: MKV_NO_TRACK_TTL_MS });
                log('info', `[refSync] no sub track in ${f.name} (fps=${probe.videoFps ? probe.videoFps.toFixed(3) : '?'}, dur=${probe.durationSec ? probe.durationSec.toFixed(0) : '?'}s)`);
                return null;
            }
            let lastCueCount = 0;
            for (const track of candidateTracks) {
                if (abortController.signal.aborted) return null;
                const srt = await ex.extractSparseTrackAsSrt(f.url, authHeader, track.index, probe.durationSec, {
                    maxCuesPerWindow: 10,
                    maxSpanSec: 35,
                    windowTimeoutMs: 6500,
                    signal: abortController.signal
                });
                if (abortController.signal.aborted) return null;
                const ivs = extractCueIntervals(srt, 'srt');
                lastCueCount = ivs.length;
                if (ivs.length >= 12) {
                    await saveReferenceStarts(refKey, ivs, track.lang || 'und', f.name);
                    if (imdbId) recordRecentTitleRef(imdbId, season, episode, { refKey, refUrl: null });
                    log('info', `[refSync] warmed sparse MKV reference ${refKey} (${ivs.length} cues in ${Date.now() - t0}ms from ${f.name}, track=${track.lang || 'und'}#${track.index}, fps=${probe.videoFps ? probe.videoFps.toFixed(3) : '?'})`);
                    scheduleForced();
                    return ivs;
                }
            }
            for (const track of bitmapTracks) {
                if (abortController.signal.aborted) return null;
                const ivs = await ex.extractSparseBitmapTrackIntervals(f.url, authHeader, track, probe.durationSec, {
                    signal: abortController.signal
                });
                if (abortController.signal.aborted) return null;
                lastCueCount = ivs.length;
                if (ivs.length >= 12) {
                    await saveReferenceStarts(refKey, ivs, track.lang || 'und', `${f.name} [${track.codec}]`);
                    if (imdbId) recordRecentTitleRef(imdbId, season, episode, { refKey, refUrl: null });
                    log('info', `[refSync] warmed sparse MKV bitmap reference ${refKey} (${ivs.length} cues in ${Date.now() - t0}ms from ${f.name}, track=${track.lang || 'und'}#${track.index} ${track.codec}, fps=${probe.videoFps ? probe.videoFps.toFixed(3) : '?'})`);
                    scheduleForced();
                    return ivs;
                }
            }
            scheduleForced();
            const rescaledFallback = await tryRescaleTextRefToVideoFps(refKey, probe, job, f.name, imdbId, season, episode);
            if (rescaledFallback) return rescaledFallback;
            mkvWarmMissCache.set(refKey, { ts: Date.now(), ttlMs: MKV_NO_TRACK_TTL_MS });
            log('info', `[refSync] sparse MKV warm yielded ${lastCueCount} cues (<12) for ${refKey}`);
            return null;
        } catch (err) {
            const safeMsg = String(err && err.message ? err.message : err).replace(/token=[^&\s]+/gi, 'token=***');
            log('info', `[refSync] sparse MKV warm failed for ${refKey}: ${safeMsg}`);
            return null;
        } finally {
            if (activeMkvWarm === job) activeMkvWarm = null;
            if (mkvWarmMissCache.size > 200) {
                mkvWarmMissCache.delete(mkvWarmMissCache.keys().next().value);
            }
        }
    })();

    activeMkvWarm = job;
    return job.promise;
}

async function waitForMkvRef(mkvKey, maxWaitMs = 9000) {
    if (!mkvKey) return null;
    const cached = await getReferenceStarts(mkvKey);
    if (cached && cached.starts && cached.starts.length >= 12) {
        return cached.starts;
    }
    if (activeMkvWarm && activeMkvWarm.key === mkvKey && activeMkvWarm.promise) {
        try {
            const res = await Promise.race([
                activeMkvWarm.promise,
                new Promise((resolve) => setTimeout(() => resolve(null), maxWaitMs))
            ]);
            if (Array.isArray(res) && res.length >= 12) return res;
        } catch (_) {}
    }
    return null;
}

async function resolveReferenceForVideo({ imdbId, season, episode, contentType, videoHash, videoSize, videoFilename, skipWebdavWarm = false, torboxApiKey = null, isOwner = false }) {
    const exactOsIds = new Set();

    // 0. Exact per-release WebDAV MKV reference
    //    - If cached with DENSE cues (>= 60), return immediately.
    //    - If cached with SPARSE cues (12..59), keep going so OpenSubtitles dense ref is ALSO passed
    //      to /sync-proxy for commercial-break piecewise sync + MKV ground-truth composition!
    const mkvKey = normMkvRefKey(videoFilename);
    let hasCachedSparseMkv = false;
    if (mkvKey) {
        const cachedMkv = await getReferenceStarts(mkvKey);
        if (cachedMkv && cachedMkv.starts && cachedMkv.starts.length >= 60) {
            return {
                refKey: mkvKey,
                refUrl: null,
                refLang: cachedMkv.sourceLang,
                refName: cachedMkv.sourceName,
                exactOsIds,
                hasCachedStarts: true,
                fromHash: false,
                fromMkv: true
            };
        }
        if (cachedMkv && cachedMkv.starts && cachedMkv.starts.length >= 12) {
            hasCachedSparseMkv = true;
        }
    }

    // 1. Exact videoHash path (highest accuracy)
    if (videoHash && /^[a-f0-9]{16}$/i.test(String(videoHash))) {
        const hashKey = `hash:${String(videoHash).toLowerCase()}`;
        const cachedStarts = await getReferenceStarts(hashKey);
        if (cachedStarts) {
            if (mkvKey && !hasCachedSparseMkv && !skipWebdavWarm && (torboxApiKey || isOwner)) {
                warmWebdavMkvReference(mkvKey, videoFilename, imdbId, season, episode, {
                    textRefKey: hashKey,
                    hasExactTextRef: true,
                    torboxApiKey,
                    isOwner
                });
            }
            return {
                refKey: hashKey,
                refUrl: null,
                refName: cachedStarts.sourceName || 'videoHash',
                exactOsIds,
                hasCachedStarts: true,
                fromHash: true
            };
        }

        const hashLower = String(videoHash).toLowerCase();
        const sizePart = videoSize && Number(videoSize) > 0 ? `/moviebytesize-${Number(videoSize)}` : '';
        let hashEntries = await fetchOsJson(`${sizePart}/moviehash-${hashLower}`);
        // Some stream/debrid addons report slightly off videoSize; retry by moviehash alone
        if ((!Array.isArray(hashEntries) || hashEntries.length === 0) && sizePart) {
            hashEntries = await fetchOsJson(`/moviehash-${hashLower}`);
            if (Array.isArray(hashEntries) && hashEntries.length > 0) {
                log('info', `[refSync] hash-only fallback matched ${hashEntries.length} entries (${hashLower})`);
            }
        }
        for (const e of hashEntries) {
            if (e.IDSubtitleFile) exactOsIds.add(`os-${e.IDSubtitleFile}`);
        }
        const bestHash = pickBestOsCandidate(hashEntries);
        if (bestHash) {
            const fmt = (bestHash.SubFormat || 'srt').toLowerCase();
            const hashRefUrl = buildOsDirectUrl(bestHash.SubDownloadLink, fmt);
            if (mkvKey && !hasCachedSparseMkv && !skipWebdavWarm && (torboxApiKey || isOwner)) {
                warmWebdavMkvReference(mkvKey, videoFilename, imdbId, season, episode, {
                    textRefKey: hashKey,
                    textRefUrl: hashRefUrl || null,
                    hasExactTextRef: true,
                    torboxApiKey,
                    isOwner
                });
            }
            return {
                refKey: hashKey,
                refUrl: hashRefUrl,
                refName: bestHash.SubFileName || bestHash.MovieReleaseName || 'videoHash',
                exactOsIds,
                hasCachedStarts: false,
                fromHash: true
            };
        }
    }

    // 2. Release-matched English reference on OpenSubtitles
    if (!imdbId || !imdbId.startsWith('tt') || !isRealFilename(videoFilename)) {
        return exactOsIds.size > 0 ? { refKey: null, refUrl: null, exactOsIds, hasCachedStarts: false, fromHash: true } : null;
    }

    const videoParsed = adaptForMatcher(videoFilename);
    const sig = (videoParsed.group || '').toLowerCase();
    const sourceTag = (videoParsed.sources || []).map(s => String(s).toLowerCase()).sort().join('+');
    if (!sig && !sourceTag) {
        return exactOsIds.size > 0 ? { refKey: null, refUrl: null, exactOsIds, hasCachedStarts: false, fromHash: true } : null;
    }

    const canWarmMkv = Boolean(mkvKey && !hasCachedSparseMkv && !skipWebdavWarm && (torboxApiKey || isOwner));
    const triggerMkvWarm = (extraOpts = {}) => {
        if (!canWarmMkv) return;
        const isBluRayDisc = /bluray|remux/i.test(sourceTag || '');
        warmWebdavMkvReference(mkvKey, videoFilename, imdbId, season, episode, {
            hasDiscTextRef: isBluRayDisc,
            hasExactTextRef: Boolean(extraOpts.hasExactTextRef),
            torboxApiKey,
            isOwner,
            ...extraOpts
        });
    };

    const relKey = sig ? `rel:${imdbId}:${season || 0}:${episode || 0}:${sig}` : '';
    if (relKey) {
        const cachedRel = await getReferenceStarts(relKey);
        if (cachedRel) {
            triggerMkvWarm({ textRefKey: relKey, hasExactTextRef: true });
            return {
                refKey: relKey,
                refUrl: null,
                refName: cachedRel.sourceName || sig,
                exactOsIds,
                hasCachedStarts: true,
                fromHash: false,
                fromMkv: hasCachedSparseMkv
            };
        }
    }

    const srcKey = sourceTag ? `src:${imdbId}:${season || 0}:${episode || 0}:${sourceTag}` : '';
    if (!relKey && srcKey) {
        const cachedSrc = await getReferenceStarts(srcKey);
        if (cachedSrc) {
            triggerMkvWarm({ textRefKey: srcKey });
            return {
                refKey: srcKey,
                refUrl: null,
                refName: cachedSrc.sourceName || sourceTag,
                exactOsIds,
                hasCachedStarts: true,
                fromHash: false,
                fromMkv: hasCachedSparseMkv
            };
        }
    }

    const numericId = imdbId.replace(/^tt/, '');
    const searchPath = (season != null && episode != null)
        ? `/search/episode-${episode}/imdbid-${numericId}/season-${season}/sublanguageid-eng`
        : `/search/imdbid-${numericId}/sublanguageid-eng`;

    const engEntries = await fetchOsJson(searchPath);
    if (engEntries.length === 0) {
        triggerMkvWarm();
        return hasCachedSparseMkv && mkvKey ? { refKey: mkvKey, refUrl: null, exactOsIds, hasCachedStarts: true, fromHash: false, fromMkv: true } : null;
    }

    if (relKey) {
        const engDurs = engEntries.map(e => parseLastTsSec(e.SubLastTS)).filter(s => s >= 120);
        const engMedDur = engDurs.length >= 3 ? median(engDurs) : 0;
        let bestEntry = null;
        let bestRank = 0;
        for (const entry of engEntries) {
            const fmt = (entry.SubFormat || '').toLowerCase();
            if (fmt !== 'srt' && fmt !== 'vtt') continue;
            const entryLast = parseLastTsSec(entry.SubLastTS);
            if (engMedDur >= 300 && entryLast >= 60 && entryLast < engMedDur * 0.80) continue;
            const name = entry.MovieReleaseName || entry.SubFileName || '';
            if (!name) continue;
            const subParsed = adaptForMatcher(name);
            const tier = releaseMatchTier(videoParsed, subParsed, contentType || 'series');
            if (tier < 2) continue;
            const sim = calculateParsedSimilarity(videoParsed, subParsed, contentType || 'series');
            const dl = Math.min(20, Math.log10((parseInt(entry.SubDownloadsCnt, 10) || 0) + 1) * 4);
            const cutDelta = scoreCutCompatibility(videoFilename, name);
            const rank = tier * 100 + sim + dl + cutDelta;
            if (rank > bestRank) {
                bestRank = rank;
                bestEntry = entry;
            }
        }

        if (bestEntry) {
            const fmt = (bestEntry.SubFormat || 'srt').toLowerCase();
            const bestUrl = buildOsDirectUrl(bestEntry.SubDownloadLink, fmt);
            triggerMkvWarm({
                textRefKey: relKey,
                textRefUrl: bestUrl,
                textRefFps: parseFloat(bestEntry.MovieFPS) || 0,
                hasExactTextRef: true,
                engEntries
            });
            return {
                refKey: relKey,
                refUrl: bestUrl,
                refName: bestEntry.SubFileName || bestEntry.MovieReleaseName || sig,
                exactOsIds,
                hasCachedStarts: false,
                fromHash: false,
                fromMkv: hasCachedSparseMkv
            };
        }
    }

    // 3. Safe Source-Matched Reference Fallback (for Usenet/Debrid files missing videoHash & release group)
    let fallbackResult = null;
    let fallbackRefFps = 0;
    if (srcKey) {
        const xsrcKey = `xsrc:${imdbId}:${season || 0}:${episode || 0}:${sourceTag}`;
        const cachedSrc = await getReferenceStarts(srcKey);
        const cachedXsrc = cachedSrc ? null : await getReferenceStarts(xsrcKey);
        if (cachedSrc || cachedXsrc) {
            const hit = cachedSrc || cachedXsrc;
            fallbackResult = {
                refKey: cachedSrc ? srcKey : xsrcKey,
                refUrl: null,
                refName: hit.sourceName || sourceTag,
                exactOsIds,
                hasCachedStarts: true,
                fromHash: false,
                fromMkv: hasCachedSparseMkv
            };
        } else {
            const bestSrc = pickSourceFallbackCandidate(engEntries, videoParsed, contentType, videoFilename);
            if (bestSrc) {
                const fmt = (bestSrc.SubFormat || 'srt').toLowerCase();
                fallbackRefFps = parseFloat(bestSrc.MovieFPS) || 0;
                fallbackResult = {
                    refKey: bestSrc._isCrossSource ? xsrcKey : srcKey,
                    refUrl: buildOsDirectUrl(bestSrc.SubDownloadLink, fmt),
                    refName: bestSrc.SubFileName || bestSrc.MovieReleaseName || sourceTag,
                    exactOsIds,
                    hasCachedStarts: false,
                    fromHash: false,
                    fromMkv: hasCachedSparseMkv
                };
            }
        }
    }

    // Warm ultra-light MKV header/sparse ground-truth in background (with textRef metadata for 25<->23.976 FPS rescaling!)
    triggerMkvWarm({
        textRefKey: fallbackResult ? fallbackResult.refKey : null,
        textRefUrl: fallbackResult ? fallbackResult.refUrl : null,
        textRefFps: fallbackRefFps,
        engEntries
    });

    if (fallbackResult) {
        return fallbackResult;
    }

    if (hasCachedSparseMkv && mkvKey) {
        return { refKey: mkvKey, refUrl: null, exactOsIds, hasCachedStarts: true, fromHash: false, fromMkv: true };
    }
    return exactOsIds.size > 0 ? { refKey: null, refUrl: null, exactOsIds, hasCachedStarts: false, fromHash: true } : null;
}

/**
 * Determine release match tier (0..3) of a subtitle entry against videoParsed.
 */
function getSubtitleReleaseTier(sub, videoParsed, contentType) {
    if (!videoParsed) return 0;
    const candidates = [sub.fileName, sub.releaseName, ...(sub.releases || [])]
        .filter(c => c && typeof c === 'string' && c.length > 0);
    let maxTier = 0;
    for (const c of candidates) {
        const t = releaseMatchTier(videoParsed, adaptForMatcher(c), contentType || 'series');
        if (t > maxTier) maxTier = t;
    }
    return maxTier;
}

module.exports = {
    extractCueStarts,
    extractCueIntervals,
    findBestAlignment,
    alignToReference,
    getReferenceStarts,
    saveReferenceStarts,
    resolveReferenceForVideo,
    normMkvRefKey,
    waitForMkvRef,
    getCachedMkvForcedSigns,
    recordRecentTitleRef,
    getRecentTitleRef,
    releaseMatchTier,
    getSubtitleReleaseTier
};
