'use strict';

const { log } = require('../utils');

const PLAY_WINDOW_MS = 10 * 60_000;
const SESSION_TTL_MS = 30 * 60_000;
const LOGS_CACHE_TTL_MS = 1500;
const REQUEST_TIMEOUT_MS = 1800;

let cachedSession = null;
let cachedLogs = null;

function getAioLogsConfig() {
    if (process.env.ENABLE_AIOSTREAMS_FAILOVER_SYNC === 'false') return null;
    const rawUrl = process.env.AIOSTREAMS_LOGS_URL || process.env.AIOSTREAMS_WEBDAV_URL;
    const user = process.env.AIOSTREAMS_LOGS_USER || process.env.AIOSTREAMS_WEBDAV_USER;
    const pass = process.env.AIOSTREAMS_LOGS_PASS || process.env.AIOSTREAMS_WEBDAV_PASS;
    if (!rawUrl || !user || !pass) return null;
    try {
        const u = new URL(String(rawUrl));
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
        return { origin: u.origin, user: String(user), pass: String(pass) };
    } catch (_) {
        return null;
    }
}

function sameReleaseName(a, b) {
    const norm = (v) => String(v || '')
        .trim()
        .toLowerCase()
        .replace(/\.(mkv|mp4|avi|mov|webm|ts)$/i, '')
        .replace(/[^a-z0-9]+/g, '');
    const na = norm(a);
    const nb = norm(b);
    return Boolean(na && nb && na === nb);
}

function parseChainLabel(label) {
    if (typeof label !== 'string') return null;
    const m = /^\s*(?:\u21b3\s*)?(.+?) \(([^()]*?) via ([^(),]+?)(?:, (clicked|variant))?\)\s*$/.exec(label);
    if (!m) return null;
    return {
        name: m[1].trim(),
        kind: m[2].trim(),
        service: m[3].trim(),
        clicked: m[4] === 'clicked'
    };
}

function playedInstead(records, filename, now = Date.now()) {
    if (!Array.isArray(records) || !filename) return null;
    const sorted = records
        .filter((r) => r && typeof r === 'object' && Number.isFinite(r.ts) && r.ts >= now - PLAY_WINDOW_MS && r.ts <= now + 5000 && typeof r.line === 'string')
        .sort((a, b) => (a.seq || 0) - (b.seq || 0));

    let chain = null;
    let played = null;
    for (const record of sorted) {
        let entry;
        try {
            entry = JSON.parse(record.line);
        } catch (_) {
            continue;
        }
        if (!entry || typeof entry !== 'object') continue;

        if (entry.msg === 'resolving failover chain' && Array.isArray(entry.chain) && typeof entry.chain[0] === 'string') {
            const clicked = parseChainLabel(entry.chain[0]);
            if (clicked && clicked.clicked && sameReleaseName(clicked.name, filename)) {
                if (!chain) chain = new Set();
                for (const item of entry.chain) {
                    if (typeof item === 'string') {
                        chain.add(item.replace(/^\s*\u21b3\s*/, '').trim());
                    }
                }
            }
        } else if (chain && entry.msg === 'failover succeeded on a lower-priority attempt' && typeof entry.label === 'string') {
            const normalizedLabel = entry.label.replace(/^\s*\u21b3\s*/, '').trim();
            if (chain.has(normalizedLabel)) {
                const step = parseChainLabel(normalizedLabel);
                if (step) played = step;
            }
        }
    }

    return played && !sameReleaseName(played.name, filename) ? played : null;
}

async function signIn(cfg) {
    const key = `${cfg.origin}\n${cfg.user}\n${cfg.pass}`;
    if (cachedSession && cachedSession.key === key && cachedSession.expires > Date.now()) {
        return cachedSession.cookie;
    }
    const res = await fetch(`${cfg.origin}/api/v1/auth/login`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json', 'user-agent': 'SubSense+' },
        body: JSON.stringify({ username: cfg.user, password: cfg.pass })
    });
    const setCookie = res.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';')[0] || '';
    if (res.status !== 200 || !cookie.startsWith('aiostreams.session=')) {
        throw new Error(`AIOStreams login refused (${res.status})`);
    }
    cachedSession = { key, cookie, expires: Date.now() + SESSION_TTL_MS };
    return cookie;
}

async function readFailoverLogs(cfg) {
    const now = Date.now();
    if (cachedLogs && cachedLogs.origin === cfg.origin && cachedLogs.expires > now) {
        return cachedLogs.records;
    }
    const query = new URLSearchParams({ q: 'failover', module: 'server,failover', limit: '500' }).toString();
    for (let attempt = 0; attempt < 2; attempt++) {
        const cookie = await signIn(cfg);
        const res = await fetch(`${cfg.origin}/api/v1/dashboard/logs?${query}`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: { cookie, 'user-agent': 'SubSense+' }
        });
        if ((res.status === 401 || res.status === 403) && attempt === 0) {
            cachedSession = null;
            continue;
        }
        if (res.status !== 200) {
            throw new Error(`AIOStreams logs HTTP ${res.status}`);
        }
        const body = await res.json();
        const records = Array.isArray(body && body.data && body.data.logs) ? body.data.logs : [];
        cachedLogs = { origin: cfg.origin, records, expires: Date.now() + LOGS_CACHE_TTL_MS };
        return records;
    }
    return [];
}

async function resolveAioPlayedFile({ filename, videoHash = null, videoSize = null } = {}) {
    const base = { filename, videoHash, videoSize, overridden: false };
    if (!filename) return base;
    const cfg = getAioLogsConfig();
    if (!cfg) return base;
    try {
        const records = await readFailoverLogs(cfg);
        const played = playedInstead(records, filename);
        if (!played) return base;
        log('info', `[aioLogs] failover override: clicked="${filename}" -> played="${played.name}" (${played.kind} via ${played.service})`);
        return {
            filename: played.name,
            videoHash: null,
            videoSize: null,
            overridden: true,
            played
        };
    } catch (err) {
        log('debug', `[aioLogs] failover lookup skipped: ${err.message}`);
        return base;
    }
}

module.exports = {
    getAioLogsConfig,
    parseChainLabel,
    sameReleaseName,
    playedInstead,
    resolveAioPlayedFile
};
