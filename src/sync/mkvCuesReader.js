'use strict';

/**
 * Fast Matroska (MKV/WebM) Cues Index Subtitle Timing Reader.
 *
 * Reads the EBML header, SeekHead, Info, Tracks, and Cues index via bounded
 * HTTP Range requests to extract full-movie/episode subtitle cue intervals
 * (including PGS/VobSub bitmap tracks) in < 1 second without ffmpeg decoding.
 *
 * Adapted from 0-nj/SubSyncer (MIT License) & rples/StremioSubtitlesSync (MIT).
 */

const ID = {
    EBML: 0x1a45dfa3,
    Segment: 0x18538067,
    SeekHead: 0x114d9b74,
    Seek: 0x4dbb,
    SeekID: 0x53ab,
    SeekPosition: 0x53ac,
    Info: 0x1549a966,
    TimestampScale: 0x2ad7b1,
    Duration: 0x4489,
    Tracks: 0x1654ae6b,
    TrackEntry: 0xae,
    TrackNumber: 0xd7,
    TrackType: 0x83,
    CodecID: 0x86,
    DefaultDuration: 0x23e383,
    Language: 0x22b59c,
    LanguageBCP47: 0x22b59d,
    Name: 0x536e,
    FlagForced: 0x55aa,
    Cluster: 0x1f43b675,
    Cues: 0x1c53bb6b,
    CuePoint: 0xbb,
    CueTime: 0xb3,
    CueTrackPositions: 0xb7,
    CueTrack: 0xf7,
    CueDuration: 0xb2
};

const HEAD_BYTES = 256 * 1024;
const MAX_ELEMENT_BYTES = 4 * 1024 * 1024;
const MAX_CUES_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_INDEX_POSITIONS = 1_000_000;
const MAX_INDEXED_TRACKS = 24;
const MAX_TEXT_TRACK_ENTRIES = 5000;
const MAX_TRACK_ENTRIES = 10_000;
const MAX_LINE_MS = 10_000;
const DEFAULT_LINE_MS = 2000;
const TRACK_TYPE_VIDEO = 1;
const TRACK_TYPE_SUBTITLE = 17;

function createRangeReader(url, { authHeader = null, signal = null, timeoutMs = 8000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const state = { bytesRead: 0 };

    async function readRange(from, to) {
        if (signal && signal.aborted) throw new Error('aborted');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('MKV Cues read timeout');
        const want = to - from + 1;
        if (state.bytesRead + want > MAX_TOTAL_BYTES) {
            throw new Error('MKV Cues byte budget exceeded');
        }

        const headers = { Range: `bytes=${from}-${to}` };
        if (authHeader) headers.Authorization = authHeader;

        const timeoutSig = AbortSignal.timeout(Math.min(remaining, timeoutMs));
        const combinedSignal = signal && typeof AbortSignal.any === 'function'
            ? AbortSignal.any([signal, timeoutSig])
            : timeoutSig;

        const res = await fetch(url, { headers, signal: combinedSignal });
        if (from > 0 && res.status !== 206) {
            throw new Error(`HTTP ${res.status} (server ignored Range)`);
        }
        if (!res.ok && res.status !== 206) {
            return null;
        }
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        state.bytesRead += buf.length;
        return buf;
    }

    return { readRange, state };
}

function readId(b, p, to) {
    const first = b[p];
    if (first === undefined || first === 0) return null;
    const len = Math.clz32(first) - 23;
    if (len < 1 || len > 4 || p + len > to) return null;
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
    return { id, len };
}

function readSize(b, p, to) {
    const first = b[p];
    if (first === undefined || first === 0) return null;
    const len = Math.clz32(first) - 23;
    if (len < 1 || len > 8 || p + len > to) return null;
    const mask = 0xff >> len;
    let value = first & mask;
    let unknown = value === mask;
    for (let i = 1; i < len; i++) {
        value = value * 256 + b[p + i];
        if (b[p + i] !== 0xff) unknown = false;
    }
    return { value, len, unknown };
}

function children(b, from, to, partial = false, max = Infinity) {
    const out = [];
    const limit = Math.min(to, b.length);
    let p = from;
    while (p < limit && out.length < max) {
        const id = readId(b, p, limit);
        if (!id) break;
        const size = readSize(b, p + id.len, limit);
        if (!size) break;
        const start = p + id.len + size.len;
        const end = size.unknown ? limit : start + size.value;
        if (end > limit) {
            if (partial) out.push({ id: id.id, start, end });
            break;
        }
        out.push({ id: id.id, start, end });
        p = end;
    }
    return out;
}

function readUint(b, from, to) {
    if (to - from > 8 || to > b.length || from > to) return NaN;
    let value = 0;
    for (let i = from; i < to; i++) value = value * 256 + b[i];
    return value;
}

function readFloat(b, from, to) {
    if (to > b.length || from > to) return NaN;
    if (to - from === 8) return b.readDoubleBE(from);
    if (to - from === 4) return b.readFloatBE(from);
    return NaN;
}

function readSeekHead(b, seekHead, into) {
    for (const seek of children(b, seekHead.start, seekHead.end)) {
        if (seek.id !== ID.Seek) continue;
        let target = 0;
        let position;
        for (const field of children(b, seek.start, seek.end)) {
            if (field.id === ID.SeekID) target = readUint(b, field.start, field.end) || 0;
            else if (field.id === ID.SeekPosition) position = readUint(b, field.start, field.end);
        }
        if (target && position !== undefined && Number.isSafeInteger(position) && !into.has(target)) {
            into.set(target, position);
        }
    }
}

async function readElementAt(base, position, expectedId, readRange) {
    if (position === undefined || !Number.isSafeInteger(position)) return null;
    const offset = base + position;
    const header = await readRange(offset, offset + 11);
    if (!header || header.length < 2) return null;

    const id = readId(header, 0, header.length);
    if (!id || id.id !== expectedId) return null;
    const size = readSize(header, id.len, header.length);
    const maxAllowed = expectedId === ID.Cues ? MAX_CUES_BYTES : MAX_ELEMENT_BYTES;
    if (!size || size.unknown || size.value > maxAllowed) return null;

    const headerLen = id.len + size.len;
    const totalLen = headerLen + size.value;
    const chunks = [];
    for (let start = 0; start < totalLen; start += MAX_ELEMENT_BYTES) {
        const count = Math.min(MAX_ELEMENT_BYTES, totalLen - start);
        const chunk = await readRange(offset + start, offset + start + count - 1);
        if (!chunk || chunk.length !== count) return null;
        chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks, totalLen);
    return { buf, start: headerLen, end: totalLen };
}

function parseTimestampScale(info) {
    if (!info) return 1_000_000;
    for (const field of children(info.buf, info.start, info.end)) {
        if (field.id === ID.TimestampScale) {
            const scale = readUint(info.buf, field.start, field.end);
            if (Number.isSafeInteger(scale) && scale > 0) return scale;
        }
    }
    return 1_000_000;
}

function parseDurationSec(info, scaleNs) {
    if (!info) return 0;
    for (const field of children(info.buf, info.start, info.end)) {
        if (field.id === ID.Duration) {
            const value = readFloat(info.buf, field.start, field.end);
            if (Number.isFinite(value) && value > 0 && (value * scaleNs) / 1e9 < 1e7) {
                return (value * scaleNs) / 1e9;
            }
        }
    }
    return 0;
}

function parseVideoFps(tracks) {
    for (const entry of children(tracks.buf, tracks.start, tracks.end)) {
        if (entry.id !== ID.TrackEntry) continue;
        let type = 0;
        let frameNs = NaN;
        for (const field of children(tracks.buf, entry.start, entry.end)) {
            if (field.id === ID.TrackType) type = readUint(tracks.buf, field.start, field.end);
            else if (field.id === ID.DefaultDuration) frameNs = readUint(tracks.buf, field.start, field.end);
        }
        if (type !== TRACK_TYPE_VIDEO) continue;
        const fps = 1e9 / frameNs;
        if (Number.isFinite(fps) && fps >= 1 && fps <= 300) {
            return Math.round(fps * 1000) / 1000;
        }
    }
    return 0;
}

function listSubtitleTracks(tracks) {
    const out = [];
    for (const entry of children(tracks.buf, tracks.start, tracks.end)) {
        if (entry.id !== ID.TrackEntry) continue;
        let number = 0;
        let type = 0;
        let codec = '';
        let language = '';
        let name = '';
        let forced = false;

        for (const field of children(tracks.buf, entry.start, entry.end)) {
            if (field.id === ID.TrackNumber) number = readUint(tracks.buf, field.start, field.end);
            else if (field.id === ID.TrackType) type = readUint(tracks.buf, field.start, field.end);
            else if (field.id === ID.Language || field.id === ID.LanguageBCP47) {
                const raw = tracks.buf.subarray(field.start, field.end).toString('utf8').replace(/\0+$/, '').trim();
                if (raw && (!language || field.id === ID.LanguageBCP47)) language = raw;
            } else if (field.id === ID.Name) {
                name = tracks.buf.subarray(field.start, field.end).toString('utf8').replace(/\0+$/, '').trim();
            } else if (field.id === ID.FlagForced) {
                forced = readUint(tracks.buf, field.start, field.end) === 1;
            } else if (field.id === ID.CodecID) {
                codec = tracks.buf.subarray(field.start, field.end).toString('latin1').replace(/\0+$/, '').trim();
            }
        }
        if (type === TRACK_TYPE_SUBTITLE && number > 0) {
            out.push({ number, codec, order: out.length, language, forced, name });
        }
    }
    return out;
}

function isSkippedTrack(t) {
    return Boolean(t.forced || /\b(?:forced|sign|signs|song|songs|karaoke|commentary|trivia|facts)\b/i.test(t.name || ''));
}

function trackLangPriority(lang) {
    const l = String(lang || '').toLowerCase();
    if (/^(?:en|eng)(?:-|$)/i.test(l)) return 0;
    if (/^(?:ar|ara)(?:-|$)/i.test(l)) return 1;
    return 2;
}

function rankSubtitleTracks(tracks) {
    return [...tracks].sort((a, b) => {
        const skipDiff = Number(isSkippedTrack(a)) - Number(isSkippedTrack(b));
        if (skipDiff !== 0) return skipDiff;

        const aIsText = /^S_TEXT\//i.test(a.codec) ? 0 : 1;
        const bIsText = /^S_TEXT\//i.test(b.codec) ? 0 : 1;
        if (aIsText !== bIsText) return aIsText - bIsText;

        const langDiff = trackLangPriority(a.language) - trackLangPriority(b.language);
        if (langDiff !== 0) return langDiff;

        const aSdh = /\b(?:sdh|hi|cc)\b/i.test(a.name || '') ? 1 : 0;
        const bSdh = /\b(?:sdh|hi|cc)\b/i.test(b.name || '') ? 1 : 0;
        if (aSdh !== bSdh) return aSdh - bSdh;

        return a.order - b.order;
    });
}

function collectEntries(cues, scaleNs, wantedTracks) {
    const toMs = (value) => (value * scaleNs) / 1e6;
    const byTrack = new Map();
    let total = 0;

    for (const point of children(cues.buf, cues.start, cues.end, false, MAX_INDEX_POSITIONS + 1)) {
        if (point.id !== ID.CuePoint || point.end > cues.end) continue;
        let time;
        const positions = [];
        const fields = children(cues.buf, point.start, point.end, false, MAX_INDEX_POSITIONS - total + 2);
        if (fields.length > MAX_INDEX_POSITIONS - total + 1) throw new Error('cue index too large');

        for (const field of fields) {
            if (field.id === ID.CueTime) {
                time = readUint(cues.buf, field.start, field.end);
            } else if (field.id === ID.CueTrackPositions) {
                if (++total > MAX_INDEX_POSITIONS) throw new Error('cue index too large');
                let track = 0;
                let duration;
                for (const inner of children(cues.buf, field.start, field.end, false, 16)) {
                    if (inner.id === ID.CueTrack) track = readUint(cues.buf, inner.start, inner.end);
                    else if (inner.id === ID.CueDuration) duration = readUint(cues.buf, inner.start, inner.end);
                }
                if (wantedTracks.has(track)) positions.push({ track, duration });
            }
        }
        if (time === undefined || !Number.isFinite(time)) continue;
        for (const pos of positions) {
            if (pos.duration !== undefined && !Number.isFinite(pos.duration)) pos.duration = undefined;
            let list = byTrack.get(pos.track);
            if (!list) {
                list = [];
                byTrack.set(pos.track, list);
            }
            if (list.length > MAX_TRACK_ENTRIES) continue;
            list.push({
                start: toMs(time),
                duration: pos.duration === undefined ? undefined : toMs(pos.duration)
            });
        }
    }
    return byTrack;
}

function pairShowClear(times) {
    const unique = [...new Set(times.map(t => Math.round(t)))].sort((a, b) => a - b);
    const intervals = [];
    let i = 0;
    while (i < unique.length) {
        const start = unique[i];
        const next = unique[i + 1];
        if (next !== undefined && next - start <= MAX_LINE_MS) {
            intervals.push([start, next]);
            i += 2;
        } else {
            intervals.push([start, start + DEFAULT_LINE_MS]);
            i += 1;
        }
    }
    return intervals;
}

function dedupeIntervals(intervals) {
    intervals.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const iv of intervals) {
        if (out.length === 0 || iv[0] - out[out.length - 1][0] >= 100) {
            out.push(iv);
        }
    }
    return out;
}

function entriesToIntervals(entries, codec) {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const sorted = [...entries].sort((a, b) => a.start - b.start);
    let raw;
    if (sorted.every(e => e.duration !== undefined && e.duration > 0)) {
        raw = sorted.map(e => [Math.round(e.start), Math.round(e.start + e.duration)]);
    } else if (codec === 'S_HDMV/PGS') {
        raw = pairShowClear(sorted.map(e => e.start));
    } else {
        raw = sorted.map(e => [Math.round(e.start), Math.round(e.start + (e.duration || DEFAULT_LINE_MS))]);
    }
    return dedupeIntervals(raw);
}

/**
 * Extract subtitle timing intervals from a Matroska/WebM file's Cues index.
 * Returns null if the file is not Matroska, has no Cues index, or has no qualifying track.
 */
async function readMkvIndexedSubtitles(fileUrl, opts = {}) {
    const t0 = Date.now();
    const { readRange, state } = createRangeReader(fileUrl, opts);

    const head = await readRange(0, HEAD_BYTES - 1);
    if (!head || head.length < 32) return null;

    const top = children(head, 0, head.length, true);
    if (!top[0] || top[0].id !== ID.EBML) return null;
    const segment = top.find(el => el.id === ID.Segment);
    if (!segment) return null;

    const base = segment.start;
    const seeks = new Map();
    let info = null;
    let tracks = null;

    for (const el of children(head, base, head.length)) {
        if (el.end > head.length || el.id === ID.Cluster) break;
        if (el.id === ID.SeekHead) readSeekHead(head, el, seeks);
        else if (el.id === ID.Info) info = { buf: head, start: el.start, end: el.end };
        else if (el.id === ID.Tracks) tracks = { buf: head, start: el.start, end: el.end };
    }

    if (!tracks) tracks = await readElementAt(base, seeks.get(ID.Tracks), ID.Tracks, readRange);
    if (!info) info = await readElementAt(base, seeks.get(ID.Info), ID.Info, readRange);
    const cues = await readElementAt(base, seeks.get(ID.Cues), ID.Cues, readRange);
    if (!tracks || !cues) return null;

    const scaleNs = parseTimestampScale(info);
    const durationSec = parseDurationSec(info, scaleNs);
    const fps = parseVideoFps(tracks);
    const subtitleTracks = listSubtitleTracks(tracks);
    if (subtitleTracks.length === 0) return null;

    const hasForcedTextTrack = subtitleTracks.some(t =>
        /^S_TEXT\//i.test(t.codec) && (t.forced || /\b(?:forced|sign|signs|song|songs)\b/i.test(t.name || ''))
    );

    const ranked = rankSubtitleTracks(subtitleTracks);
    const wantedSet = new Set(ranked.slice(0, MAX_INDEXED_TRACKS).map(t => t.number));
    const entriesByTrack = collectEntries(cues, scaleNs, wantedSet);

    const minSpanMs = durationSec > 0 ? Math.min(600_000, durationSec * 1000 * 0.25) : 0;

    for (const track of ranked) {
        if (isSkippedTrack(track)) continue;
        const rawEntries = entriesByTrack.get(track.number);
        if (!rawEntries || rawEntries.length === 0) continue;
        const maxAllowed = /^S_TEXT\/(UTF8|WEBVTT)$/i.test(track.codec) ? MAX_TEXT_TRACK_ENTRIES : MAX_TRACK_ENTRIES;
        if (rawEntries.length > maxAllowed) continue;

        const intervals = entriesToIntervals(rawEntries, track.codec);
        if (intervals.length < 50) continue;

        const spanMs = intervals[intervals.length - 1][0] - intervals[0][0];
        if (minSpanMs > 0 && spanMs < minSpanMs) continue;

        return {
            intervals,
            language: track.language || 'und',
            codec: track.codec,
            name: track.name || '',
            order: track.order,
            fps,
            durationSec,
            cueCount: intervals.length,
            bytesRead: state.bytesRead,
            elapsedMs: Date.now() - t0,
            hasForcedTextTrack
        };
    }

    return null;
}

module.exports = { readMkvIndexedSubtitles };
