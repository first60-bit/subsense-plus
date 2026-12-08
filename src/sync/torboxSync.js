'use strict';

const crypto = require('crypto');
const { log } = require('../utils');

const TORBOX_BASE = 'https://api.torbox.app/v1/api';
const CACHE_TTL_MS = 60 * 1000;
const listCache = new Map(); // keyHash -> { items, ts }

const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|mov|webm|avi|ts)$/i;

function normTokens(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/\.[a-z0-9]{2,4}$/i, '')
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2);
}

async function fetchTorboxKindList(apiKey, kind) {
    const res = await fetch(`${TORBOX_BASE}/${kind}/mylist?limit=60`, {
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Accept': 'application/json',
            'User-Agent': 'SubSense-Plus/4.0'
        },
        signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return [];
    const body = await res.json().catch(() => null);
    const arr = body && Array.isArray(body.data) ? body.data : [];
    return arr.map((item) => ({ kind, item }));
}

async function getUserTorboxItems(apiKey) {
    const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
    const cached = listCache.get(keyHash);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
        return cached.items;
    }
    const [torrents, usenet, webdl] = await Promise.all([
        fetchTorboxKindList(apiKey, 'torrents').catch(() => []),
        fetchTorboxKindList(apiKey, 'usenet').catch(() => []),
        fetchTorboxKindList(apiKey, 'webdl').catch(() => [])
    ]);
    const items = [...torrents, ...usenet, ...webdl];
    if (listCache.size >= 80) {
        listCache.delete(listCache.keys().next().value);
    }
    listCache.set(keyHash, { items, ts: Date.now() });
    return items;
}

/**
 * Locate the matching video file in a user's personal TorBox library and return a redirect permalink.
 * Never logs or persists the user's API key.
 */
async function findTorboxStreamForFile(apiKey, videoFilename, { season = null, episode = null } = {}) {
    if (!apiKey || !videoFilename) return null;
    const wantToks = normTokens(videoFilename);
    if (wantToks.length === 0) return null;
    const wantStem = wantToks.join('.');

    const entries = await getUserTorboxItems(apiKey);
    let best = null;
    let bestScore = 0;

    const epRe = (season != null && episode != null && Number(episode) > 0)
        ? new RegExp(`(?:s0*${Number(season)}e0*${Number(episode)}|\\b${Number(season)}x0*${Number(episode)}\\b)`, 'i')
        : null;

    for (const { kind, item } of entries) {
        if (!item || item.id == null) continue;
        const files = Array.isArray(item.files) ? item.files : [];
        for (const f of files) {
            const fname = f.short_name || f.name || '';
            if (!fname || !VIDEO_EXT_RE.test(fname)) continue;
            const baseName = fname.split('/').pop();
            const fToks = normTokens(baseName);
            if (fToks.length === 0) continue;
            const fStem = fToks.join('.');

            let score = 0;
            if (fStem === wantStem) {
                score = 1000;
            } else {
                const fSet = new Set(fToks);
                let common = 0;
                for (const t of wantToks) if (fSet.has(t)) common++;
                const ratio = common / Math.max(wantToks.length, fToks.length);
                if (epRe && !epRe.test(baseName)) continue;
                score = Math.round(ratio * 900);
            }

            if (score > bestScore) {
                bestScore = score;
                const idParam = kind === 'torrents' ? 'torrent_id' : (kind === 'usenet' ? 'usenet_id' : 'web_id');
                const dlUrl = `${TORBOX_BASE}/${kind}/requestdl?token=${encodeURIComponent(apiKey)}&${idParam}=${item.id}&file_id=${f.id}&redirect=true`;
                best = {
                    name: baseName,
                    size: Number(f.size) || 0,
                    score,
                    url: dlUrl
                };
            }
        }
    }

    if (!best || best.score < 650) return null;
    log('info', `[torboxSync] matched user TorBox file="${best.name}" (score=${best.score})`);
    return best;
}

module.exports = { findTorboxStreamForFile };
