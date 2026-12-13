(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.SubtitleToolbox = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const RLE = '\u202b';
    const PDF = '\u202c';
    const RLM = '\u200f';
    const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
    const BIDI_MARKS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
    const MOJIBAKE_RE = /(?:Ã[\x80-\xBF]|Â[\x80-\xBF]|Ø[\x80-\xBF]|Ù[\x80-\xBF]|Ð[\x80-\xBF]|Ñ[\x80-\xBF]){2,}/;

    const ONSCREEN_TAG_RE = /\[(ON[- ]?SCREEN|SIGN|TEXT(?: MESSAGE)?|CAPTION|TITLE|SUBTITLE|NOTE|BANNER|CHYRON|NEWS|NEWSPAPER|LETTER|SCREEN)\s*:\s*([^\]\n]{1,120})\]|\((ON[- ]?SCREEN|SIGN|TEXT(?: MESSAGE)?|CAPTION|TITLE|SUBTITLE|NOTE|BANNER|CHYRON|NEWS|NEWSPAPER|LETTER|SCREEN)\s*:\s*([^)\n]{1,120})\)/gi;
    const AD_LINE_RE = /(?:opensubtitles|subscene|yify|subdl|subsource|addic7ed|podnapisi|synced\s+and\s+corrected\s+by|all\s+rights\s+reserved|https?:\/\/|www\.|t\.me\/|@[a-z0-9_]{3,})/i;
    const SDH_SOUND_RE = /\[[^\]]*\]|\([^)]*\)|[♪♫♬♩]/g;
    const SPEAKER_PREFIX_RE = /^(-\s*)?(?:<i>)?\s*([A-Z][A-Z0-9 .'-]{1,22}):\s*/;

    function detectFormat(raw) {
        const s = String(raw || '').replace(/^\uFEFF/, '').trimStart();
        if (/^\[Script Info\]/i.test(s) || /^Dialogue:\s*\d+,/m.test(s)) return 'ass';
        if (/^WEBVTT\b/i.test(s) || /\d{1,2}:\d{2}\.\d{3}\s*-->\s*\d{1,2}:\d{2}\.\d{3}/.test(s)) return 'vtt';
        return 'srt';
    }

    function parseTimestampMs(raw) {
        const s = String(raw || '').trim().replace(',', '.');
        const parts = s.split(':');
        if (parts.length === 2) {
            const m = parseInt(parts[0], 10);
            const sec = parseFloat(parts[1]);
            if (Number.isFinite(m) && Number.isFinite(sec)) return Math.round((m * 60 + sec) * 1000);
        } else if (parts.length === 3) {
            const h = parseInt(parts[0], 10);
            const m = parseInt(parts[1], 10);
            const sec = parseFloat(parts[2]);
            if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(sec)) {
                return Math.round(((h * 3600) + (m * 60) + sec) * 1000);
            }
        }
        return NaN;
    }

    function formatTimestampMs(ms, targetFormat) {
        const clamped = Math.max(0, Math.round(ms));
        const h = Math.floor(clamped / 3600000);
        const m = Math.floor((clamped % 3600000) / 60000);
        const s = Math.floor((clamped % 60000) / 1000);
        const millis = clamped % 1000;
        const sep = targetFormat === 'vtt' ? '.' : ',';
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(millis).padStart(3, '0')}`;
    }

    function cleanAssDialogueText(rawText) {
        let s = String(rawText || '')
            .replace(/\\N/g, '\n')
            .replace(/\\n/g, '\n')
            .replace(/\\h/g, ' ');
        if (/\{\\p[1-9]\d*/i.test(s)) return '';
        s = s.replace(/\{\\i1\}/gi, '<i>').replace(/\{\\i0\}/gi, '</i>');
        s = s.replace(/\{[^}]*\}/g, '');
        return s.trim();
    }

    function parseAssSubtitles(clean) {
        const lines = clean.split('\n');
        let inEvents = false;
        let fields = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
        const cues = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (/^\[(.+)\]$/i.test(trimmed)) {
                inEvents = /^\[Events\]$/i.test(trimmed);
                continue;
            }
            if (!inEvents && !/^Dialogue:/i.test(trimmed)) continue;
            if (/^Format:/i.test(trimmed)) {
                fields = trimmed.slice(7).split(',').map((f) => f.trim());
                continue;
            }
            if (!/^Dialogue:/i.test(trimmed)) continue;
            const body = trimmed.slice(9).trimStart();
            const cols = [];
            let start = 0;
            for (let i = 0; i < fields.length - 1; i++) {
                const comma = body.indexOf(',', start);
                if (comma === -1) break;
                cols.push(body.slice(start, comma).trim());
                start = comma + 1;
            }
            cols.push(body.slice(start));
            const startIdx = fields.indexOf('Start');
            const endIdx = fields.indexOf('End');
            const textIdx = fields.indexOf('Text');
            const startMs = parseTimestampMs(cols[startIdx >= 0 ? startIdx : 1]);
            const endMs = parseTimestampMs(cols[endIdx >= 0 ? endIdx : 2]);
            const text = cleanAssDialogueText(cols[textIdx >= 0 ? textIdx : cols.length - 1]);
            if (Number.isFinite(startMs) && Number.isFinite(endMs) && text) {
                cues.push({ startMs, endMs: Math.max(startMs + 200, endMs), text });
            }
        }
        return cues;
    }

    function parseSubtitles(raw, formatHint) {
        const clean = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const format = formatHint || detectFormat(clean);
        if (format === 'ass') {
            return { format, cues: parseAssSubtitles(clean) };
        }
        const blocks = clean.split(/\n{2,}/);
        const cues = [];
        const tsRe = /((?:\d{1,2}:)?\d{2}:\d{2}[,.]\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[,.]\d{3})/;
        for (const block of blocks) {
            if (!block.trim()) continue;
            const lines = block.split('\n');
            const tsIdx = lines.findIndex((l) => tsRe.test(l));
            if (tsIdx === -1) continue;
            const m = lines[tsIdx].match(tsRe);
            const startMs = parseTimestampMs(m[1]);
            const endMs = parseTimestampMs(m[2]);
            const text = lines.slice(tsIdx + 1).join('\n').trim();
            if (Number.isFinite(startMs) && Number.isFinite(endMs) && text) {
                cues.push({ startMs, endMs, text });
            }
        }
        return { format, cues };
    }

    function serializeSubtitles(cues, targetFormat) {
        const fmt = targetFormat === 'vtt' ? 'vtt' : 'srt';
        const blocks = [];
        if (fmt === 'vtt') blocks.push('WEBVTT');
        for (let i = 0; i < cues.length; i++) {
            const cue = cues[i];
            const startMs = Math.max(0, Math.round(cue.startMs));
            const endMs = Math.max(startMs + 200, Math.round(cue.endMs));
            const timeLine = `${formatTimestampMs(startMs, fmt)} --> ${formatTimestampMs(endMs, fmt)}`;
            if (fmt === 'vtt') {
                blocks.push(`${timeLine}\n${cue.text}`);
            } else {
                blocks.push(`${i + 1}\n${timeLine}\n${cue.text}`);
            }
        }
        return blocks.join('\n\n') + '\n';
    }

    function scoreDecodedText(text) {
        if (!text) return -10000;
        const bad = (text.match(/\uFFFD/g) || []).length;
        const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
        const hebrew = (text.match(/[\u0590-\u05FF]/g) || []).length;
        const cyrillic = (text.match(/[\u0400-\u04FF]/g) || []).length;
        const greek = (text.match(/[\u0370-\u03FF]/g) || []).length;
        const latin = (text.match(/[A-Za-z]/g) || []).length;
        const mojibakePenalty = MOJIBAKE_RE.test(text) ? 500 : 0;
        return (arabic * 3) + (hebrew * 3) + (cyrillic * 3) + (greek * 3) + latin - (bad * 200) - mojibakePenalty;
    }

    function decodeBytesAuto(bytes, forcedEncoding) {
        const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        const enc = String(forcedEncoding || 'auto').toLowerCase();
        if (enc !== 'auto') {
            return { text: new TextDecoder(enc).decode(buf), encoding: enc };
        }
        if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
            return { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf-8' };
        }
        try {
            const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
            if (!MOJIBAKE_RE.test(utf8)) return { text: utf8, encoding: 'utf-8' };
        } catch (_) {}

        const candidates = ['windows-1256', 'windows-1255', 'windows-1251', 'windows-1253', 'windows-1252'];
        let best = { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf-8', score: -10000 };
        for (const candidate of candidates) {
            try {
                const decoded = new TextDecoder(candidate).decode(buf);
                const sc = scoreDecodedText(decoded);
                if (sc > best.score) best = { text: decoded, encoding: candidate, score: sc };
            } catch (_) {}
        }
        return { text: best.text, encoding: best.encoding };
    }

    function repairMojibakeText(text) {
        const s = String(text || '');
        if (!MOJIBAKE_RE.test(s)) return s;
        const bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) {
            const code = s.charCodeAt(i);
            if (code > 255) return s;
            bytes[i] = code;
        }
        try {
            const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            if (scoreDecodedText(decoded) > scoreDecodedText(s)) return decoded;
        } catch (_) {}
        return s;
    }

    function isPurelyLTR(text) {
        return /^[A-Za-z0-9\s\[\](){}<>\/\-:;,.'""!?@#$%^&*+=~`|\\_ ♪♫•…—–\u200e\u200f\u202a-\u202e]*$/.test(text);
    }

    function fixArabicRtl(text) {
        if (!text || !ARABIC_RE.test(text)) return text;
        const fileUsesArabicQmark = text.includes('؟');
        const hasBidiCorruption = /[\u0600-\u06FF\u064B-\u065F]\?\s+\?[\u0600-\u06FF]|(?:^|\s)\?[\u0600-\u06FF]/.test(text)
            || (fileUsesArabicQmark && /[\u0600-\u06FF]\?\s+[\u0600-\u06FF]/.test(text));
        const tsRe = /^\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3}\s*-->/;
        const indexRe = /^\d+\s*$/;

        return text.split('\n').map((rawLine) => {
            const line = rawLine.replace(/\r$/, '');
            if (!line.trim() || indexRe.test(line.trim()) || tsRe.test(line.trim()) || /^WEBVTT/i.test(line)) {
                return line;
            }
            let cleaned = line
                .replace(/\{\\i1\}/gi, '<i>')
                .replace(/\{\\i0\}/gi, '</i>')
                .replace(/\{\\[^}\n]{1,80}\}/g, '')
                .replace(BIDI_MARKS_RE, '')
                .replace(/[\uFB50-\uFDFF\uFE70-\uFEFF]/g, (ch) => ch.normalize('NFKC'))
                .trim();
            if (!cleaned) return '';
            if (cleaned.includes('?') && ARABIC_RE.test(cleaned)) {
                if (hasBidiCorruption && fileUsesArabicQmark) {
                    cleaned = cleaned.replace(/\?/g, '').replace(/ {2,}/g, ' ').trim();
                } else {
                    cleaned = cleaned
                        .replace(/([\u0600-\u06FF\u064B-\u065F])\?\s+\?([\u0600-\u06FF])/g, '$1 $2')
                        .replace(/(^|[\s(\["«—–-])\?+(?=[\u0600-\u06FF])/g, '$1');
                }
            }
            if (isPurelyLTR(cleaned) || !ARABIC_RE.test(cleaned)) return cleaned;
            return RLE + cleaned + PDF + RLM;
        }).join('\n');
    }

    function retimeCues(cues, options) {
        const opts = options || {};
        const offsetMs = Number(opts.offsetMs) || 0;
        const fromFps = Number(opts.fromFps) || 0;
        const toFps = Number(opts.toFps) || 0;
        const scale = (fromFps > 0 && toFps > 0) ? (fromFps / toFps) : 1;
        return cues.map((cue) => {
            const dur = Math.max(200, cue.endMs - cue.startMs);
            const nextStart = Math.max(0, Math.round((cue.startMs * scale) + offsetMs));
            const nextEnd = Math.max(nextStart + 200, Math.round((cue.endMs * scale) + offsetMs));
            return { ...cue, startMs: nextStart, endMs: Math.max(nextEnd, nextStart + Math.min(dur, 200)) };
        });
    }

    function stripSdhPreservingSigns(text) {
        let s = String(text || '').replace(ONSCREEN_TAG_RE, (_, _k1, v1, _k2, v2) => (v1 || v2 || '').trim());
        s = s.replace(SDH_SOUND_RE, '');
        return s.split('\n')
            .map((l) => l.trim().replace(SPEAKER_PREFIX_RE, '$1').trim())
            .filter(Boolean)
            .join('\n')
            .trim();
    }

    function cleanCues(cues, options) {
        const opts = options || {};
        let out = cues.map((c) => ({ ...c }));
        if (opts.removeAds) {
            out = out.map((c) => ({
                ...c,
                text: c.text.split('\n').filter((l) => !AD_LINE_RE.test(l)).join('\n').trim()
            })).filter((c) => c.text.length > 0);
        }
        if (opts.removeSdh) {
            out = out.map((c) => ({
                ...c,
                text: stripSdhPreservingSigns(c.text)
            })).filter((c) => c.text.length > 0);
        }
        if (opts.fixOverlaps) {
            out.sort((a, b) => a.startMs - b.startMs);
            for (let i = 0; i < out.length - 1; i++) {
                if (out[i].endMs > out[i + 1].startMs) {
                    out[i].endMs = Math.max(out[i].startMs + 100, out[i + 1].startMs - 1);
                }
            }
        }
        if (opts.fixRtl) {
            out = out.map((c) => ({ ...c, text: fixArabicRtl(c.text) }));
        }
        return out;
    }

    function analyzeQuality(cues, rawText) {
        const sorted = cues.slice().sort((a, b) => a.startMs - b.startMs);
        let overlaps = 0;
        let invalidTiming = 0;
        let highCps = 0;
        let longLines = 0;
        let adsDetected = 0;
        for (let i = 0; i < sorted.length; i++) {
            const c = sorted[i];
            if (c.endMs <= c.startMs) invalidTiming++;
            if (i < sorted.length - 1 && c.endMs > sorted[i + 1].startMs) overlaps++;
            const plain = c.text.replace(/<[^>]+>/g, '');
            const sec = Math.max(0.2, (c.endMs - c.startMs) / 1000);
            if ((plain.replace(/\s+/g, '').length / sec) > 25) highCps++;
            if (plain.split('\n').some((l) => l.length > 48)) longLines++;
            if (AD_LINE_RE.test(plain)) adsDetected++;
        }
        const encodingIssues = (String(rawText || '').match(/\uFFFD/g) || []).length + (MOJIBAKE_RE.test(String(rawText || '')) ? 1 : 0);
        const durationMs = sorted.length > 0 ? sorted[sorted.length - 1].endMs : 0;
        const penalty = (overlaps * 2) + (invalidTiming * 5) + (highCps * 1) + (longLines * 1) + (encodingIssues * 15) + (adsDetected * 5);
        const score = Math.max(0, Math.min(100, 100 - penalty));
        return { totalCues: sorted.length, durationMs, overlaps, invalidTiming, highCps, longLines, encodingIssues, adsDetected, score };
    }

    function processSubtitle(rawText, options) {
        const opts = options || {};
        const repairedRaw = opts.repairMojibake !== false ? repairMojibakeText(rawText) : String(rawText || '');
        const parsed = parseSubtitles(repairedRaw, opts.sourceFormat);
        const statsBefore = analyzeQuality(parsed.cues, rawText);
        let cues = retimeCues(parsed.cues, {
            offsetMs: opts.offsetMs || 0,
            fromFps: opts.fromFps || 0,
            toFps: opts.toFps || 0
        });
        cues = cleanCues(cues, {
            removeAds: Boolean(opts.removeAds),
            removeSdh: Boolean(opts.removeSdh),
            fixOverlaps: Boolean(opts.fixOverlaps),
            fixRtl: Boolean(opts.fixRtl)
        });
        const targetFormat = opts.targetFormat === 'vtt' ? 'vtt' : 'srt';
        const content = serializeSubtitles(cues, targetFormat);
        const statsAfter = analyzeQuality(cues, content);
        return { content, format: targetFormat, statsBefore, statsAfter, cues };
    }

    return {
        detectFormat,
        parseTimestampMs,
        formatTimestampMs,
        parseSubtitles,
        serializeSubtitles,
        decodeBytesAuto,
        repairMojibakeText,
        fixArabicRtl,
        retimeCues,
        cleanCues,
        analyzeQuality,
        processSubtitle
    };
}));
