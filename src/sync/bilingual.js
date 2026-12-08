'use strict';

const { parseSrtTs, parseVttTs } = require('./timingAdjuster');
const { parseSubtitleBlocks, rebuildSubtitleBlocks } = require('./aiTranslator');

const TS_LINE_RE = /(\d{1,2}:\d{2}:\d{2}[,.]\d{3}|\d{2}:\d{2}[.]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{3}|\d{2}:\d{2}[.]\d{3})/;

function parseCueTimes(timeLine, format) {
    const m = String(timeLine || '').match(TS_LINE_RE);
    if (!m) return null;
    const pFn = (m[1].includes('.') || format === 'vtt') ? parseVttTs : parseSrtTs;
    return { startMs: pFn(m[1]), endMs: pFn(m[2]) };
}

function stripTagsClean(text) {
    return String(text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Pair each primary (Arabic) cue with matching secondary (English) dialogue cues
 * using interval overlap or proximity within ±900ms.
 */
function buildBilingualSubtitle({ primaryContent, secondaryContent, format = 'srt', style = 'gold' }) {
    if (!primaryContent || !secondaryContent) return primaryContent;

    const pParsed = parseSubtitleBlocks(primaryContent, format);
    const sParsed = parseSubtitleBlocks(secondaryContent, format);
    if (pParsed.cues.length === 0 || sParsed.cues.length === 0) return primaryContent;

    const secTimed = [];
    for (const c of sParsed.cues) {
        const t = parseCueTimes(c.timeLine, format);
        const clean = stripTagsClean(c.text);
        if (t && clean) {
            secTimed.push({ ...t, text: clean });
        }
    }
    if (secTimed.length === 0) return primaryContent;

    const mergedMap = new Map();
    let secPtr = 0;

    for (const pCue of pParsed.cues) {
        const pt = parseCueTimes(pCue.timeLine, format);
        if (!pt) continue;

        while (secPtr < secTimed.length && secTimed[secPtr].endMs < pt.startMs - 900) {
            secPtr++;
        }

        const matchedParts = [];
        let bestSingle = null;
        let bestDist = Infinity;

        for (let j = secPtr; j < secTimed.length; j++) {
            const st = secTimed[j];
            if (st.startMs > pt.endMs + 900) break;

            const overlap = Math.min(pt.endMs, st.endMs) - Math.max(pt.startMs, st.startMs);
            if (overlap > 250) {
                matchedParts.push(st.text);
            } else {
                const pMid = (pt.startMs + pt.endMs) / 2;
                const sMid = (st.startMs + st.endMs) / 2;
                const d = Math.abs(pMid - sMid);
                if (d <= 900 && d < bestDist) {
                    bestDist = d;
                    bestSingle = st.text;
                }
            }
        }

        const enText = matchedParts.length > 0
            ? matchedParts.slice(0, 2).join(' ')
            : bestSingle;

        if (enText && pCue.text.trim()) {
            let styledEn;
            if (format === 'vtt') {
                styledEn = `<i>${enText}</i>`;
                mergedMap.set(pCue.id, `${pCue.text.trim()}\n${styledEn}`);
            } else if (style === 'top') {
                styledEn = `{\\an8}<font color="#FFD54F"><i>${enText}</i></font>`;
                mergedMap.set(pCue.id, `${styledEn}\n${pCue.text.trim()}`);
            } else if (style === 'gray') {
                styledEn = `<font color="#cccccc"><i>${enText}</i></font>`;
                mergedMap.set(pCue.id, `${pCue.text.trim()}\n${styledEn}`);
            } else if (style === 'italic') {
                styledEn = `<i>${enText}</i>`;
                mergedMap.set(pCue.id, `${pCue.text.trim()}\n${styledEn}`);
            } else {
                styledEn = `<font color="#FFD54F"><i>${enText}</i></font>`;
                mergedMap.set(pCue.id, `${pCue.text.trim()}\n${styledEn}`);
            }
        }
    }

    return rebuildSubtitleBlocks(pParsed, mergedMap, format);
}

module.exports = {
    buildBilingualSubtitle
};
