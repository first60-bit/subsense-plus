'use strict';

const { log } = require('../../src/utils');

function normalizeRelease(name) {
    if (!name) return '';
    return name.toLowerCase().replace(/[._\-\[\](){}]/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractGroup(name) {
    if (!name) return null;
    const m = name.match(/[-]([a-zA-Z0-9]+)(?:\.[a-z]{2,4})?$/);
    return m ? m[1].toLowerCase() : null;
}

function extractRes(name) {
    if (!name) return null;
    const m = name.match(/\b(2160p|1080p|720p|480p|4k|uhd)\b/i);
    return m ? m[1].toLowerCase() : null;
}

function extractSrc(name) {
    if (!name) return null;
    const m = name.match(/\b(bluray|blu-ray|bdrip|brrip|remux|web-dl|webdl|webrip|web|hdtv|pdtv|dvdrip|dvd|hdrip)\b/i);
    return m ? m[1].toLowerCase().replace(/-/g, '') : null;
}

function scoreSubtitle(sub, videoFilename) {
    let score = 0;
    const subName = sub.releaseName || sub.fileName || sub.r || sub.n || '';
    const vidNorm = normalizeRelease(videoFilename);
    const subNorm = normalizeRelease(subName);
    if (!videoFilename || !subName) return score;
    if (vidNorm === subNorm) { score += 50; }
    else {
        const vg = extractGroup(videoFilename), sg = extractGroup(subName);
        if (vg && sg && vg === sg) score += 25;
        const vr = extractRes(videoFilename), sr = extractRes(subName);
        if (vr && sr && vr === sr) score += 10;
        const vs = extractSrc(videoFilename), ss = extractSrc(subName);
        if (vs && ss && vs === ss) score += 10;
        const vw = new Set(vidNorm.split(/\s+/).filter(w => w.length > 2));
        const sw = new Set(subNorm.split(/\s+/).filter(w => w.length > 2));
        let ol = 0;
        for (const w of sw) { if (vw.has(w)) ol++; }
        if (vw.size > 0) score += Math.round((ol / vw.size) * 15);
    }
    if (!sub.h && !sub.hearingImpaired) score += 2;
    return Math.min(100, score);
}

function rankSubtitles(subtitles, videoFilename) {
    if (!videoFilename || !subtitles || subtitles.length === 0) return subtitles;
    const scored = subtitles.map(sub => ({ ...sub, _syncScore: scoreSubtitle(sub, videoFilename) }));
    scored.sort((a, b) => b._syncScore - a._syncScore);
    log('debug', '[smartRanker] ranked ' + scored.length + ' subs, top=' + (scored[0] ? scored[0]._syncScore : 0));
    return scored;
}

module.exports = { rankSubtitles, scoreSubtitle, normalizeRelease, extractGroup };
