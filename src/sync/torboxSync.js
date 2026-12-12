'use strict';

const crypto = require('crypto');
const { log } = require('../utils');

const TORBOX_BASE = 'https://api.torbox.app/v1/api';
const CACHE_TTL_MS = 30 * 1000;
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
            'User-Agent': 'SubSense-Plus/4.7'
        },
        signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return [];
    const body = await res.json().catch(() => null);
    const arr = body && Array.isArray(body.data) ? body.data : [];
    return arr.map((item) => ({ kind, item }));
}

async function getUserTorboxItems(apiKey, { bypassCache = false } = {}) {
    const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
    const cached = listCache.get(keyHash);
    if (!bypassCache && cached && Date.now() - cached.ts < CACHE_TTL_MS) {
        return { items: cached.items, fromCache: true };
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
    return { items, fromCache: false };
}

/**
 * Resolve the signed CDN download URL once so ffprobe/ffmpeg seek directly on CDN
 * without triggering 307 redirects on every HTTP Range request.
 * Never logs or persists the user's API key or tokenized URL.
 */
async function resolveTorboxDirectUrl(apiKey, kind, itemId, fileId) {
    const idParam = kind === 'torrents' ? 'torrent_id' : (kind === 'usenet' ? 'usenet_id' : 'web_id');
    const baseReq = `${TORBOX_BASE}/${kind}/requestdl?token=${encodeURIComponent(apiKey)}&${idParam}=${itemId}&file_id=${fileId}`;
    try {
        const res = await fetch(`${baseReq}&redirect=false`, {
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Accept': 'application/json',
                'User-Agent': 'SubSense-Plus/4.7'
            },
            signal: AbortSignal.timeout(5000)
        });
        if (res.ok) {
            const body = await res.json().catch(() => null);
            if (body && typeof body.data === 'string' && /^https?:\/\//i.test(body.data)) {
                return body.data;
            }
        }
    } catch (_) {}

    try {
        const res = await fetch(`${baseReq}&redirect=true`, {
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'User-Agent': 'SubSense-Plus/4.7'
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(5000)
        });
        const loc = res.headers.get('location');
        if (loc && /^https?:\/\//i.test(loc)) {
            return loc;
        }
    } catch (_) {}

    return null;
}

/**
 * Locate the matching video file in a user's personal TorBox library and return a direct CDN stream URL.
 * Never logs or persists the user's API key.
 */
async function findTorboxStreamForFile(apiKey, videoFilename, { season = null, episode = null } = {}) {
    if (!apiKey || !videoFilename) return null;
    const wantToks = normTokens(videoFilename);
    if (wantToks.length === 0) return null;
    const wantStem = wantToks.join('.');

    const epRe = (season != null && episode != null && Number(episode) > 0)
        ? new RegExp(`(?:s0*${Number(season)}e0*${Number(episode)}|\\b${Number(season)}x0*${Number(episode)}\\b)`, 'i')
        : null;

    const matchEntries = (entries) => {
        let best = null;
        let bestScore = 0;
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
                    best = {
                        kind,
                        itemId: item.id,
                        fileId: f.id,
                        name: baseName,
                        size: Number(f.size) || 0,
                        score
                    };
                }
            }
        }
        return best;
    };

    const first = await getUserTorboxItems(apiKey, { bypassCache: false });
    let best = matchEntries(first.items);
    if ((!best || best.score < 650) && first.fromCache) {
        const fresh = await getUserTorboxItems(apiKey, { bypassCache: true });
        best = matchEntries(fresh.items);
    }

    if (!best || best.score < 650) return null;
    const directUrl = await resolveTorboxDirectUrl(apiKey, best.kind, best.itemId, best.fileId);
    if (!directUrl) {
        log('info', `[torboxSync] requestdl failed for "${best.name}"`);
        return null;
    }

    log('info', `[torboxSync] matched user TorBox file="${best.name}" (score=${best.score})`);
    return {
        name: best.name,
        size: best.size,
        score: best.score,
        url: directUrl
    };
}

module.exports = { findTorboxStreamForFile };
