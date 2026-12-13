'use strict';

/**
 * Unified subtitle proxy.
 *
 * Endpoints:
 *   GET /api/subtitle/:format/*            generic URL proxy + ASS conversion
 *   GET /api/yify/proxy/:subtitleId        resolve YIFY ZIP and extract subtitle
 *   GET /api/tvsubtitles/proxy/:subtitleId
 *   GET /api/subsource/proxy/:subtitleId/:releaseName?
 *   GET /api/subdl/proxy/*                 SubDL ZIP proxy (public, no API key)
 *   GET /api/betaseries/proxy/:subtitleId
 *
 * Proxy results are cached in two tiers keyed by `${provider}:${id}:${variant}`: a bounded
 * per-worker LRU, and a Redis tier shared by every worker that survives a restart. Without
 * the shared tier each worker re-downloads what its siblings already hold, which is the
 * volume that gets our exit IP throttled upstream. Conversion runs at most once per entry.
 */

const dns = require('dns');
const net = require('net');
const express = require('express');
const cheerio = require('cheerio');
const { Agent, buildConnector, setGlobalDispatcher } = require('undici');

const { log } = require('../../src/utils');
const { warpFetch } = require('../utils/warpFetch');
const { subdlFetch, recordArchiveMiss } = require('../utils/subdlFetch');
const { withoutSubdlKey, SUBDL_PROXY_PATH, getAutoFallbacks } = require('../utils/format');
const { redis, isHealthy, safe } = require('../infra/redis');
const {
    isZipBuffer,
    isRarBuffer,
    isGzipBuffer,
    unpackGzipIfNeeded,
    extractSubtitleEntries,
    selectSubtitleEntry,
    detectEntryFormat,
    convertForOutput,
    bufferToText,
    contentTypeFor
} = require('../utils/archive');
const { repairArabicMojibake } = require('../utils/encoding');

/**
 * SSRF guard, two layers.
 *  1. Blocks any connection to a non-public address
 *  2. Pins the generic subtitle proxy to the hosts we actually download subtitles from
 */
const PRIVATE_V4 = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]
];

// Subtitle-source domains allowed in the proxy route
const SUBTITLE_DOMAINS = [
    'wyzie.io', 'betaseries.com', 'opensubtitles.org', 'opensubtitles.com',
    'subdl.com', 'subsource.net', 'yts-subs.com', 'tvsubtitles.net',
    'gestdown.info', 'animetosho.net', 'animetosho.xyz', 'subf2m.co',
    'addic7ed.com', 'podnapisi.com', 'jimaku.cc', 'kitsunekko.net', 'indexsubtitle.cc',
    'thesubtitledb.org', 'moviesubtitles.org', 'strem.io'
];

const SELF_ORIGIN = (() => {
    try {
        return new URL(process.env.SUBSENSE_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3100}`).origin;
    } catch (_) { return null; }
})();

// Where this process answers directly. An own-origin target connects here instead of going out
// through the public edge and back; the URL, its guards and the Host header are untouched.
const LOOPBACK = (() => {
    const publicHost = SELF_ORIGIN ? new URL(SELF_ORIGIN).hostname : '';
    if (!publicHost || net.isIP(publicHost) || publicHost === 'localhost') return null;
    const host = (process.env.HOST || '').trim();
    const port = parseInt(process.env.PORT, 10) || 3100;
    if (!host || host === '0.0.0.0' || host === '::' || host === 'localhost') return { hostname: '127.0.0.1', port };
    if (net.isIP(host)) return { hostname: host, port };
    return null;
})();

const isSubtitleDomain = (host) => SUBTITLE_DOMAINS.some(d => host === d || host.endsWith('.' + d));

const ipv4ToInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + (+o), 0) >>> 0;

function isPublicIp(ip) {
    const family = net.isIP(ip);
    if (family === 4) {
        const addr = ipv4ToInt(ip);
        return !PRIVATE_V4.some(([base, bits]) => (addr >>> (32 - bits)) === (ipv4ToInt(base) >>> (32 - bits)));
    }
    if (family !== 6) return false;
    const a = ip.toLowerCase().split('%')[0];
    const mapped = a.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPublicIp(mapped[1]);
    if (a === '::' || a === '::1') return false;
    return !/^(f[cd]|fe[89ab]|ff)/.test(a.split(':')[0]);
}

function ipLiteral(hostname) {
    const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    return net.isIP(bare) ? bare : null;
}

function guardedLookup(hostname, options, cb) {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return cb(err);
        const list = Array.isArray(addresses) ? addresses : [addresses];
        const bad = list.find(a => !isPublicIp(a.address));
        if (bad) return cb(new Error(`blocked non-public address ${bad.address}`));
        if (options && options.all) return cb(null, list);
        return cb(null, list[0].address, list[0].family);
    });
}

const baseConnector = buildConnector({ lookup: guardedLookup });
const plainConnector = buildConnector({});

function isSelfTarget(hostname, port) {
    if (!SELF_ORIGIN) return false;
    const self = new URL(SELF_ORIGIN);
    return self.hostname === hostname && (self.port || (self.protocol === 'https:' ? '443' : '80')) === port;
}

// undici skips `lookup` when the hostname is already an address, so literals are checked here.
function guardedConnector(restrictToSubtitleHosts) {
    return (options, callback) => {
        const hostname = options.hostname || '';
        const port = String(options.port || (options.protocol === 'https:' ? 443 : 80));
        if (restrictToSubtitleHosts) {
            if (isSelfTarget(hostname, port)) {
                if (LOOPBACK) return plainConnector({ ...options, protocol: 'http:', ...LOOPBACK }, callback);
                return plainConnector(options, callback);
            }
            if (!isSubtitleDomain(hostname)) return callback(new Error(`host not allowed (${hostname})`));
        }
        const literal = ipLiteral(hostname);
        if (literal && !isPublicIp(literal)) {
            return callback(new Error(`blocked non-public address ${literal}`));
        }
        return baseConnector(options, callback);
    };
}

setGlobalDispatcher(new Agent({ connect: guardedConnector(false) }));

const subtitleDispatcher = new Agent({ connect: guardedConnector(true) });

/** Layer 2 at the URL, so a rejected target is a 403 instead of a socket error. */
function assertAllowedSubtitleUrl(rawUrl) {
    let url;
    try { url = new URL(rawUrl); } catch (_) { throw proxyError(400, 'invalid URL'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw proxyError(403, 'scheme not allowed');
    }
    if (url.origin === SELF_ORIGIN) return url;
    if (!isSubtitleDomain(url.hostname)) throw proxyError(403, `host not allowed (${url.hostname})`);
    return url;
}

function proxyError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

/**
 * Fetch with WARP SOCKS5 proxy
 */
function proxyFetch(url, options = {}) {
    return warpFetch(url, options);
}

let decryptConfig = null;
try { decryptConfig = require('../../src/utils/crypto').decryptConfig; }
catch (_) { log('warn', '[proxy] crypto unavailable; SubSource downloads will be limited'); }

const PROXY_CACHE_MAX = parseInt(process.env.PROXY_CACHE_MAX, 10) || 5000;
const PROXY_CACHE_MAX_BYTES = parseInt(process.env.PROXY_CACHE_MAX_BYTES, 10) || 256 * 1024 * 1024;
const PROXY_CACHE_TTL_MS = (parseInt(process.env.PROXY_CACHE_TTL_HOURS, 10) || 24) * 60 * 60 * 1000;

const PROXY_REDIS_PREFIX = 'ss:px:';
const PROXY_REDIS_TTL_S = Math.floor(PROXY_CACHE_TTL_MS / 1000);
const PROXY_REDIS_MAX_BYTES = parseInt(process.env.PROXY_REDIS_MAX_BYTES, 10) || 4 * 1024 * 1024;

const VOLATILE_WYZIE_PARAMS = ['tok', 'tk', 'key'];

function subtitleCacheKey(format, targetUrl, rawQuery) {
    const params = new URLSearchParams(rawQuery || '');
    if (targetUrl.startsWith('https://sub.wyzie.io/')) VOLATILE_WYZIE_PARAMS.forEach((p) => params.delete(p));
    if (targetUrl.includes(SUBDL_PROXY_PATH)) {
        params.delete('k');
        targetUrl = withoutSubdlKey(targetUrl);
    }
    const query = params.toString();
    return `subtitle:${format}:${targetUrl}${query ? `?${query}` : ''}`;
}

const proxyCache = new Map(); // key -> { content, contentType, headers, storedAt, bytes }
const inflight = new Map();   // key -> Promise<entry>
let cacheBytes = 0;

/** Subtitle bodies vary by orders of magnitude, so the cache is capped by size, not count. */
function entryBytes(entry) {
    const c = entry && entry.content;
    if (!c) return 0;
    return Buffer.isBuffer(c) ? c.length : Buffer.byteLength(String(c));
}

function cacheDelete(key) {
    const e = proxyCache.get(key);
    if (!e) return;
    cacheBytes -= e.bytes || 0;
    proxyCache.delete(key);
}

function cacheGet(key) {
    const e = proxyCache.get(key);
    if (!e) return null;
    if (Date.now() - e.storedAt > PROXY_CACHE_TTL_MS) {
        cacheDelete(key);
        return null;
    }
    proxyCache.delete(key);
    proxyCache.set(key, e);
    return e;
}

function cacheSet(key, entry) {
    if (entry && typeof entry.content === 'string') {
        entry = { ...entry, content: Buffer.from(entry.content, 'utf8') };
    }
    const bytes = entryBytes(entry);
    if (bytes > PROXY_CACHE_MAX_BYTES) return;

    cacheDelete(key);
    while (proxyCache.size > 0 && (proxyCache.size >= PROXY_CACHE_MAX || cacheBytes + bytes > PROXY_CACHE_MAX_BYTES)) {
        const oldest = proxyCache.keys().next().value;
        if (oldest === undefined) break;
        cacheDelete(oldest);
    }
    proxyCache.set(key, { ...entry, storedAt: Date.now(), bytes });
    cacheBytes += bytes;
}

/** Bodies are stored as raw bytes in a hash, so nothing pays a base64 tax. */
async function sharedGet(key) {
    if (!isHealthy()) return null;
    const raw = await safe(r => r.hgetallBuffer(PROXY_REDIS_PREFIX + key));
    if (!raw || !raw.c) return null;
    let headers = {};
    if (raw.h) { try { headers = JSON.parse(raw.h.toString('utf8')); } catch (_) { /* drop unreadable headers */ } }
    return { content: raw.c, contentType: raw.t ? raw.t.toString('utf8') : 'text/plain', headers };
}

function sharedSet(key, entry) {
    if (!isHealthy()) return;
    const body = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content));
    if (body.length === 0 || body.length > PROXY_REDIS_MAX_BYTES) return;
    const k = PROXY_REDIS_PREFIX + key;
    safe(async r => {
        await r.hset(k, 'c', body, 't', entry.contentType || 'text/plain',
                     'h', JSON.stringify(entry.headers || {}));
        await r.expire(k, PROXY_REDIS_TTL_S);
    });
}

function getSharedCacheStats() {
    return { enabled: isHealthy(), prefix: PROXY_REDIS_PREFIX, ttlSeconds: PROXY_REDIS_TTL_S };
}

function dedupe(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
}

function sendCached(res, entry, cacheState) {
    res.setHeader('Content-Type', entry.contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Proxy-Cache', cacheState);
    if (entry.headers) {
        for (const [k, v] of Object.entries(entry.headers)) res.setHeader(k, v);
    }
    res.send(entry.content);
}

/**
 * Sanitize HTTP header value by encoding non-ASCII characters.
 */
function safeHeader(value) {
    if (value == null) return '';
    return String(value).replace(/[^\x20-\x7E]/gu, (ch) => encodeURIComponent(ch));
}

function resolveEntry(cacheKey, build) {
    return dedupe(cacheKey, async () => {
        const cached = cacheGet(cacheKey);
        if (cached) return { entry: cached, hit: true };

        const shared = await sharedGet(cacheKey);
        if (shared) {
            cacheSet(cacheKey, shared);
            return { entry: shared, hit: true };
        }

        const fresh = await build();
        cacheSet(cacheKey, fresh);
        sharedSet(cacheKey, fresh);
        return { entry: fresh, hit: false };
    });
}

const router = express.Router();

router.get('/subtitle/:format/*', async (req, res) => {
    const { format } = req.params;
    const prefix = `/api/subtitle/${format}/`;
    const pIdx = req.originalUrl.indexOf(prefix);
    let originalUrl = pIdx >= 0
        ? req.originalUrl.slice(pIdx + prefix.length)
        : (req.params[0] || '');
    const qIdx = originalUrl.indexOf('?');
    const rawQuery = qIdx >= 0 ? originalUrl.slice(qIdx + 1) : '';
    if (qIdx >= 0) originalUrl = originalUrl.slice(0, qIdx);
    if (!originalUrl) return res.status(400).send('Missing subtitle URL');

    const cacheKey = subtitleCacheKey(format, originalUrl, rawQuery);

    try {
        assertAllowedSubtitleUrl(originalUrl);

        const { entry, hit } = await resolveEntry(cacheKey, async () => {
            const proxiedUrl = new URL(originalUrl);
            for (const [k, v] of Object.entries(req.query || {})) {
                if (v == null || proxiedUrl.searchParams.has(k)) continue;
                if (Array.isArray(v)) v.forEach((vv) => vv != null && proxiedUrl.searchParams.append(k, vv));
                else proxiedUrl.searchParams.set(k, v);
            }

            const fetchHeaders = {};
            const response = await proxyFetch(proxiedUrl.toString(), {
                headers: Object.keys(fetchHeaders).length > 0 ? fetchHeaders : undefined,
                dispatcher: subtitleDispatcher,
                guard: assertAllowedSubtitleUrl
            });
            if (!response.ok) throw proxyError(response.status, `upstream ${response.status}`);
            let buffer = Buffer.from(await response.arrayBuffer());
            if (isGzipBuffer(buffer)) {
                buffer = unpackGzipIfNeeded(buffer);
            }
            if (isZipBuffer(buffer) || isRarBuffer(buffer)) {
                const entries = await extractSubtitleEntries(buffer);
                if (entries && entries.length > 0) {
                    const selected = selectSubtitleEntry(entries, {
                        season: req.query.season ? parseInt(req.query.season, 10) : null,
                        episode: req.query.episode ? parseInt(req.query.episode, 10) : null,
                        filename: req.query.filename || null
                    }) || entries.find((e) => e.name.toLowerCase().endsWith('.srt')) || entries[0];
                    if (selected) buffer = selected.getData();
                }
            }

            const text = bufferToText(buffer);
            const conv = convertForOutput(text, format);
            return {
                content: conv.content,
                contentType: contentTypeFor(conv.outputFormat),
                headers: {
                    'X-SubSense-Original-Format': conv.originalFormat,
                    'X-SubSense-Output-Format': conv.outputFormat
                }
            };
        });
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/subtitle] ${err.expose ? err.message : err.name} (${cacheKey})`);
        res.status(err.status || 500)
            .type('text/plain')
            .send(err.expose ? `Subtitle proxy error: ${err.message}` : 'Subtitle proxy error');
    }
});

function pickFmt(req) {
    const fmt = req && req.query && req.query.fmt;
    if (Array.isArray(fmt)) return fmt.includes('ass') ? 'ass' : 'vtt';
    return fmt === 'ass' ? 'ass' : 'vtt';
}

router.get('/yify/proxy/:subtitleId', async (req, res) => {
    const { subtitleId } = req.params;
    const fmt = pickFmt(req);
    const cacheKey = `yify:${subtitleId}:${fmt}`;
    try {
        const { entry, hit } = await resolveEntry(cacheKey, () => fetchYify(subtitleId, fmt));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/yify] ${err.message}`);
        res.status(err.status || 500).send(`YIFY proxy error: ${err.message}`);
    }
});

async function fetchYify(subtitleId, fmt = 'vtt') {
    const pageUrl = `https://yts-subs.com/subtitles/${subtitleId}`;
    const pageRes = await fetch(pageUrl, { headers: BROWSER_UA });
    if (!pageRes.ok) {
        const err = new Error(`detail page ${pageRes.status}`);
        err.status = pageRes.status;
        throw err;
    }
    const $ = cheerio.load(await pageRes.text());
    const dataLink = $('a.download-subtitle, a[data-link]').first().attr('data-link');
    if (!dataLink) throw new Error('YIFY download link not found');
    const downloadUrl = Buffer.from(dataLink, 'base64').toString('utf-8');

    const zipRes = await fetch(downloadUrl, { headers: { 'User-Agent': 'SubSense/2.0' } });
    if (!zipRes.ok) {
        const err = new Error(`download ${zipRes.status}`);
        err.status = zipRes.status;
        throw err;
    }
    const buffer = Buffer.from(await zipRes.arrayBuffer());
    const entries = await extractSubtitleEntries(buffer);
    if (!entries || entries.length === 0) throw new Error('No subtitle in YIFY archive');

    const selected = entries.find((e) => e.name.toLowerCase().endsWith('.srt')) || entries[0];
    const original = detectEntryFormat(selected.name);
    const target = (fmt === 'ass' && original === 'ass') ? 'ass' : 'vtt';
    const conv = convertForOutput(bufferToText(selected.getData()), target);
    return {
        content: conv.content,
        contentType: contentTypeFor(conv.outputFormat),
        headers: {
            'X-YIFY-Original-Format': conv.originalFormat,
            'X-YIFY-Output-Format': conv.outputFormat,
            'X-YIFY-Selected-File': safeHeader(selected.name)
        }
    };
}

router.get('/tvsubtitles/proxy/:subtitleId', async (req, res) => {
    const { subtitleId } = req.params;
    const { episodeUrl, lang } = req.query;
    const fmt = pickFmt(req);
    const cacheKey = `tvsubs:${subtitleId}:${lang || 'en'}:${fmt}`;
    try {
        const { entry, hit } = await resolveEntry(cacheKey, () => fetchTvsubs(subtitleId, episodeUrl, fmt));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/tvsubs] ${err.message}`);
        res.status(err.status || 500).send(`TVsubtitles proxy error: ${err.message}`);
    }
});

async function fetchTvsubs(subtitleId, episodeUrl, fmt = 'vtt') {
    let downloadPageUrl = null;
    if (episodeUrl) {
        const epRes = await fetch(episodeUrl, { headers: BROWSER_UA });
        if (epRes.ok) {
            const $ = cheerio.load(await epRes.text());
            const link = $(`a[href*="/subtitle-${subtitleId}.html"]`).first().attr('href');
            if (link) downloadPageUrl = link.startsWith('http') ? link : `http://www.tvsubtitles.net${link}`;
        }
    }
    if (!downloadPageUrl) downloadPageUrl = `http://www.tvsubtitles.net/download-${subtitleId}.html`;
    else if (downloadPageUrl.includes('subtitle-')) downloadPageUrl = downloadPageUrl.replace('subtitle-', 'download-');

    const dpRes = await fetch(downloadPageUrl, { headers: BROWSER_UA });
    if (!dpRes.ok) {
        const err = new Error(`download page ${dpRes.status}`);
        err.status = dpRes.status;
        throw err;
    }
    const html = await dpRes.text();
    const m = html.match(/var s1\s*=\s*['"]([^'"]+)['"][\s\S]*?var s2\s*=\s*['"]([^'"]+)['"][\s\S]*?var s3\s*=\s*['"]([^'"]+)['"][\s\S]*?var s4\s*=\s*['"]([^'"]+)['"]/);
    if (!m) throw new Error('TVsubs download URL parse failed');
    const filename = m[1] + m[2] + m[3] + m[4];

    const zipRes = await fetch(`http://www.tvsubtitles.net/${filename}`, { headers: { 'User-Agent': 'SubSense/2.0' } });
    if (!zipRes.ok) {
        const err = new Error(`download ${zipRes.status}`);
        err.status = zipRes.status;
        throw err;
    }
    const buffer = Buffer.from(await zipRes.arrayBuffer());
    return materializeFromBuffer(buffer, { headerPrefix: 'X-TVsubs', fmt });
}

router.get('/subsource/proxy/:subtitleId/:releaseName?', async (req, res) => {
    const { subtitleId } = req.params;
    const { key, season, episode, filename, track } = req.query;
    const fmt = pickFmt(req);
    const fileHint = (typeof filename === 'string' && filename.trim()) ? filename.trim().toLowerCase() : 'nofilename';
    const cacheKey = `subsource:${subtitleId}:${season || 'all'}:${episode || 'all'}:${fileHint}:${track || 'plain'}:${fmt}`;

    if (!key) return res.status(401).send('SubSource API key required');
    if (!decryptConfig) return res.status(500).send('Encryption not configured');

    let apiKey;
    try {
        const cfg = decryptConfig(key);
        apiKey = cfg.apiKey || cfg;
    } catch (err) {
        return res.status(401).send('Invalid API key');
    }

    try {
        const { entry, hit } = await resolveEntry(cacheKey, () => fetchSubsource(subtitleId, apiKey, { season, episode, filename, track, fmt }));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/subsource] ${err.message}`);
        res.status(err.status || 500).send(`SubSource proxy error: ${err.message}`);
    }
});

async function fetchSubsource(subtitleId, apiKey, { season, episode, filename, track, fmt = 'vtt' }) {
    const url = `https://api.subsource.net/api/v1/subtitles/${subtitleId}/download`;
    const dlRes = await fetch(url, {
        headers: {
            'X-API-Key': apiKey,
            'User-Agent': 'SubSense/2.0',
            'Accept': 'application/zip'
        }
    });
    if (!dlRes.ok) {
        const err = new Error(`subsource ${dlRes.status}`);
        err.status = dlRes.status;
        throw err;
    }
    const buffer = Buffer.from(await dlRes.arrayBuffer());
    const entries = await extractSubtitleEntries(buffer);
    if (!entries || entries.length === 0) {
        const err = new Error('No subtitle file in SubSource archive');
        err.status = 404;
        throw err;
    }

    const selected = selectSubtitleEntry(entries, { season, episode, filename, track });
    if (!selected) {
        const err = new Error(`Episode ${episode} not found in this pack`);
        err.status = 404;
        throw err;
    }

    const format = detectEntryFormat(selected.name);
    const text = bufferToText(selected.getData());
    const target = (format === 'ass') ? (fmt === 'ass' ? 'ass' : 'vtt') : format;
    const conv = convertForOutput(text, target);
    return {
        content: conv.content,
        contentType: contentTypeFor(conv.outputFormat),
        headers: {
            'X-SubSource-Original-Format': conv.originalFormat,
            'X-SubSource-Output-Format': conv.outputFormat,
            'X-SubSource-Selected-File': safeHeader(selected.name)
        }
    };
}

router.get('/betaseries/proxy/:subtitleId', async (req, res) => {
    const { subtitleId } = req.params;
    const lang = req.query.lang || 'vo';
    const fmt = pickFmt(req);
    const cacheKey = `betaseries:${subtitleId}:${lang}:${fmt}`;
    try {
        const { entry, hit } = await resolveEntry(cacheKey, () => fetchBetaseries(subtitleId, lang, fmt));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/betaseries] ${err.message}`);
        res.status(err.status || 500).send(`BetaSeries proxy error: ${err.message}`);
    }
});

const BETASERIES_LANG_PATTERNS = {
    vf: ['.vf.', '.fr.', 'french', 'fra', '_vf', '-vf'],
    vo: ['.vo.', '.en.', 'english', 'eng', '_vo', '-vo', '_en', '-en']
};

async function fetchBetaseries(subtitleId, lang, fmt = 'vtt') {
    const url = `https://www.betaseries.com/srt/${subtitleId}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'SubSense/2.0' } });
    if (!r.ok) {
        const err = new Error(`betaseries ${r.status}`);
        err.status = r.status;
        throw err;
    }
    const buffer = Buffer.from(await r.arrayBuffer());
    const entries = await extractSubtitleEntries(buffer);

    if (!entries || entries.length === 0) {
        const text = bufferToText(buffer);
        const conv = convertForOutput(text, 'vtt');
        return {
            content: conv.content,
            contentType: contentTypeFor(conv.outputFormat),
            headers: {
                'X-BetaSeries-Original-Format': conv.originalFormat,
                'X-BetaSeries-Output-Format': conv.outputFormat,
                'X-BetaSeries-Extracted': 'no'
            }
        };
    }

    const langPatterns = BETASERIES_LANG_PATTERNS[lang] || BETASERIES_LANG_PATTERNS.vo;
    const selected = selectSubtitleEntry(entries, { langPatterns })
        || entries.find((e) => e.name.toLowerCase().endsWith('.srt'))
        || entries[0];

    const format = detectEntryFormat(selected.name);
    const target = (format === 'ass') ? (fmt === 'ass' ? 'ass' : 'vtt') : format;
    const conv = convertForOutput(bufferToText(selected.getData()), target);
    return {
        content: conv.content,
        contentType: contentTypeFor(conv.outputFormat),
        headers: {
            'X-BetaSeries-Original-Format': conv.originalFormat,
            'X-BetaSeries-Output-Format': conv.outputFormat,
            'X-BetaSeries-Extracted': 'yes',
            'X-BetaSeries-Selected-File': safeHeader(selected.name)
        }
    };
}

function materializeFromBuffer(buffer, { headerPrefix, fmt = 'vtt' }) {
    return Promise.resolve(extractSubtitleEntries(buffer)).then((entries) => {
        if (!entries || entries.length === 0) {
            const text = bufferToText(buffer);
            const conv = convertForOutput(text, 'vtt');
            return {
                content: conv.content,
                contentType: contentTypeFor(conv.outputFormat),
                headers: {
                    [`${headerPrefix}-Original-Format`]: conv.originalFormat,
                    [`${headerPrefix}-Output-Format`]: conv.outputFormat,
                    [`${headerPrefix}-Extracted`]: 'no'
                }
            };
        }
        const selected = entries.find((e) => e.name.toLowerCase().endsWith('.srt')) || entries[0];
        const format = detectEntryFormat(selected.name);
        const target = (format === 'ass') ? (fmt === 'ass' ? 'ass' : 'vtt') : format;
        const conv = convertForOutput(bufferToText(selected.getData()), target);
        return {
            content: conv.content,
            contentType: contentTypeFor(conv.outputFormat),
            headers: {
                [`${headerPrefix}-Original-Format`]: conv.originalFormat,
                [`${headerPrefix}-Output-Format`]: conv.outputFormat,
                [`${headerPrefix}-Extracted`]: 'yes',
                [`${headerPrefix}-Selected-File`]: safeHeader(selected.name)
            }
        };
    });
}

const BROWSER_UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
};

function getProxyCacheStats() {
    return {
        size: proxyCache.size,
        maxEntries: PROXY_CACHE_MAX,
        bytes: cacheBytes,
        maxBytes: PROXY_CACHE_MAX_BYTES,
        ttlMs: PROXY_CACHE_TTL_MS,
        inflight: inflight.size
    };
}

// SubDL proxy (public downloads, no API key needed)
router.get('/subdl/proxy/*', async (req, res) => {
    const prefix = '/api/subdl/proxy/';
    const pIdx = req.originalUrl.indexOf(prefix);
    let subdlPath = pIdx >= 0
        ? req.originalUrl.slice(pIdx + prefix.length)
        : (req.params[0] || '');
    const qIdx = subdlPath.indexOf('?');
    if (qIdx >= 0) subdlPath = subdlPath.slice(0, qIdx);

    subdlPath = decodeURIComponent(subdlPath).replace(/^\/+/, '');
    const embedded = subdlPath.indexOf('?');
    const legacyKey = embedded >= 0 ? new URLSearchParams(subdlPath.slice(embedded + 1)).get('api_key') : null;
    if (embedded >= 0) subdlPath = subdlPath.slice(0, embedded);
    if (!subdlPath) return res.status(400).send('Missing subtitle path');

    const { season, episode, filename, track, k } = req.query;
    const apiKey = decryptSubdlToken(k) || legacyKey;
    const fmt = pickFmt(req);
    const fileHint = (typeof filename === 'string' && filename.trim())
        ? filename.trim().toLowerCase() : 'nofilename';
    const cacheKey = `subdl:${subdlPath}:${season || 'all'}:${episode || 'all'}:${fileHint}:${track || 'plain'}:${fmt}`;

    try {
        const { entry, hit } = await resolveEntry(cacheKey,
            () => fetchSubdl(subdlPath, { season, episode, filename, track, fmt, apiKey }));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/subdl] ${err.message}`);
        res.status(err.status || 500).send(`SubDL proxy error: ${err.message}`);
    }
});

function decryptSubdlToken(token) {
    if (!token || typeof token !== 'string' || !decryptConfig) return null;
    try {
        const cfg = decryptConfig(token);
        return (cfg && typeof cfg.apiKey === 'string' && cfg.apiKey) || null;
    } catch (_) {
        return null;
    }
}

async function fetchSubdl(subdlPath, { season, episode, filename, track, fmt = 'vtt', apiKey = null }) {
    const downloadUrl = `https://dl.subdl.com/${subdlPath}${apiKey ? `?api_key=${encodeURIComponent(apiKey)}` : ''}`;
    const dlRes = await subdlFetch(downloadUrl, {
        headers: { 'User-Agent': 'SubSense/2.0' }
    });
    if (!dlRes.ok) {
        const err = new Error(`subdl download ${dlRes.status}`);
        err.status = dlRes.status;
        throw err;
    }

    const buffer = Buffer.from(await dlRes.arrayBuffer());
    const entries = await extractSubtitleEntries(buffer);
    if (!entries || entries.length === 0) {
        const text = bufferToText(buffer);
        const conv = convertForOutput(text, 'vtt');
        return {
            content: conv.content,
            contentType: contentTypeFor(conv.outputFormat),
            headers: {
                'X-SubDL-Original-Format': conv.originalFormat,
                'X-SubDL-Output-Format': conv.outputFormat,
                'X-SubDL-Extracted': 'no'
            }
        };
    }

    const selected = selectSubtitleEntry(entries, { season, episode, filename, track });
    if (!selected) {
        if (season && episode) await recordArchiveMiss(subdlPath, season, episode, track);
        const err = new Error('No matching subtitle in SubDL archive');
        err.status = 404;
        throw err;
    }

    const format = detectEntryFormat(selected.name);
    const text = bufferToText(selected.getData());
    const target = (format === 'ass') ? (fmt === 'ass' ? 'ass' : 'vtt') : format;
    const conv = convertForOutput(text, target);
    return {
        content: conv.content,
        contentType: contentTypeFor(conv.outputFormat),
        headers: {
            'X-SubDL-Original-Format': conv.originalFormat,
            'X-SubDL-Output-Format': conv.outputFormat,
            'X-SubDL-Extracted': 'yes',
            'X-SubDL-Selected-File': safeHeader(selected.name)
        }
    };
}

// =====================================================
// AnimeTosho subtitle proxy
// =====================================================

let xz = null;
try { xz = require('@napi-rs/lzma').xz; }
catch (_) { log('warn', '[proxy] @napi-rs/lzma unavailable; AnimeTosho downloads disabled'); }

const { decodeProxyToken, storageUrlForPath } = require('../utils/animetoshoXyzApi');

/**
 * AnimeTosho subtitle proxy.
 * Downloads XZ-compressed subtitle from storage.animetosho.net, decompresses, converts.
 * The token encodes the attachment id and the storage path the feed payload gave us.
 *
 * GET /api/animetosho-xyz/proxy/:token?fmt=vtt|ass|srt
 */
router.get('/animetosho-xyz/proxy/:token', async (req, res) => {
    const { token } = req.params;
    const fmt = pickFmt(req);

    if (!xz) {
        return res.status(500).send('XZ decompression not available');
    }

    const decoded = decodeProxyToken(token);
    const url = decoded && storageUrlForPath(decoded.p);
    if (!url || decoded.i == null) {
        return res.status(400).send('Invalid proxy token');
    }

    const cacheKey = `animetosho-xyz:${decoded.i}:${fmt}`;

    try {
        const { entry, hit } = await resolveEntry(cacheKey, () => fetchAnimetoshoXyz(url, fmt));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/animetosho-xyz] attachment ${decoded.i}: ${err.message}`);
        res.status(err.status || 500).send(`AnimeTosho XYZ proxy error: ${err.message}`);
    }
});

async function fetchAnimetoshoXyz(url, fmt = 'vtt') {
    const response = await fetch(url, {
        headers: { 'User-Agent': 'SubSense-Stremio/2.0' },
        signal: AbortSignal.timeout(30000)
    });

    if (!response.ok) {
        const err = new Error(`AT-XYZ storage returned ${response.status}`);
        err.status = response.status === 404 ? 404 : 502;
        throw err;
    }

    const compressed = Buffer.from(await response.arrayBuffer());

    let decompressed;
    try {
        decompressed = await xz.decompress(compressed);
    } catch (e) {
        throw new Error(`XZ decompression failed: ${e.message}`);
    }

    const text = decompressed.toString('utf8');

    const originalFormat = text.includes('[Script Info]') ? 'ass' :
                          /^\d+\s*\r?\n\d{2}:\d{2}/.test(text) ? 'srt' :
                          text.includes('WEBVTT') ? 'vtt' : 'unknown';

    const target = (fmt === 'ass' && originalFormat === 'ass') ? 'ass' : fmt;
    const conv = convertForOutput(text, target);

    return {
        content: conv.content,
        contentType: contentTypeFor(conv.outputFormat),
        headers: {
            'X-SubSense-Original-Format': originalFormat,
            'X-SubSense-Output-Format': conv.outputFormat,
            'X-SubSense-Source': 'animetosho-xyz'
        }
    };
}

// =====================================================
// Gestdown proxy (direct SRT download)
// =====================================================

router.get('/gestdown/proxy/:subtitleId', async (req, res) => {
    const { subtitleId } = req.params;
    const fmt = pickFmt(req);
    const cacheKey = `gestdown:${subtitleId}:${fmt}`;

    try {
        const { entry, hit } = await resolveEntry(cacheKey, () => fetchGestdown(subtitleId, fmt));
        sendCached(res, entry, hit ? 'hit' : 'miss');
    } catch (err) {
        log('error', `[proxy/gestdown] ${err.message}`);
        res.status(err.status || 500).send(`Gestdown proxy error: ${err.message}`);
    }
});

async function fetchGestdown(subtitleId, fmt = 'vtt') {
    const downloadUrl = `https://api.gestdown.info/subtitles/download/${subtitleId}`;
    const dlRes = await fetch(downloadUrl, {
        headers: { 'Accept': 'text/srt, text/plain, */*' }
    });
    if (!dlRes.ok) {
        const err = new Error(`gestdown download ${dlRes.status}`);
        err.status = dlRes.status;
        throw err;
    }

    const buffer = Buffer.from(await dlRes.arrayBuffer());
    const text = bufferToText(buffer);
    const conv = convertForOutput(text, fmt);
    return {
        content: conv.content,
        contentType: contentTypeFor(conv.outputFormat),
        headers: {
            'X-Gestdown-Original-Format': conv.originalFormat,
            'X-Gestdown-Output-Format': conv.outputFormat
        }
    };
}


// =====================================================
// SubSense+ Subtitle Sync Proxy (Reference + FPS + Arabic RTL)
// =====================================================

const crypto = require('crypto');
const http = require('http');
const {
    adjustTiming,
    adjustTimingPiecewise,
    autoDetectCorrection,
    fixArabicSubtitle,
    extractCueStarts,
    extractCueIntervals,
    findBestAlignment,
    alignToReference,
    getReferenceStarts,
    saveReferenceStarts,
    normMkvRefKey,
    waitForMkvRef,
    translateSubtitleWithGemini,
    cleanSubtitleAds,
    cleanHumanSdh,
    convertArabicDigits,
    buildBilingualSubtitle
} = require('../sync');
const { recordDeadSubtitleUrl } = require('../cache/deadSubtitles');
const { resolveReferenceForVideo, getRecentTitleRef, getCachedMkvForcedSigns } = require('../sync/referenceSync');
const { normalizeTranslationSourceKey, normalizeEpisodeTranslationKey, getCachedTranslation, getTranslationProgress, mergeOnScreenSignsIntoArabic } = require('../sync/aiTranslator');
const { providerManager } = require('../providers');

const NEXT_EP_DEDUPE_TTL_MS = 6 * 60 * 60 * 1000;
const nextEpPrefetchSeen = new Map();
let nextEpPrefetchActive = false;

function bumpEpisodeFilename(filename, season, nextEp) {
    if (!filename || !nextEp) return '';
    const s = String(filename);
    const pad2 = (n) => String(n).padStart(2, '0');
    let out = s.replace(/\b(S0*\d{1,2}E)(0*\d{1,3})\b/i, (_m, prefix, epStr) => {
        const width = Math.max(2, epStr.length);
        return prefix + String(nextEp).padStart(width, '0');
    });
    if (out !== s) return out;
    out = s.replace(/\b(\d{1,2}x)(0*\d{1,3})\b/i, (_m, prefix, epStr) => {
        const width = Math.max(2, epStr.length);
        return prefix + String(nextEp).padStart(width, '0');
    });
    if (out !== s) return out;
    return `${s} S${pad2(season)}E${pad2(nextEp)}`;
}

function scheduleNextEpisodeGeminiPrefetch({ imdbId, season, episode, vidfile, geminiKey }) {
    const sNum = parseInt(season, 10) || 0;
    const eNum = parseInt(episode, 10) || 0;
    if (!imdbId || sNum < 1 || eNum < 1 || eNum >= 500) return;
    const ownerKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!ownerKey || !geminiKey || geminiKey !== ownerKey) return;

    const nextEp = eNum + 1;
    const dedupeKey = `${imdbId}:S${sNum}E${nextEp}`;
    const now = Date.now();
    const prevTs = nextEpPrefetchSeen.get(dedupeKey);
    if (prevTs && (now - prevTs) < NEXT_EP_DEDUPE_TTL_MS) return;
    if (nextEpPrefetchActive) return;

    if (nextEpPrefetchSeen.size >= 200) {
        nextEpPrefetchSeen.delete(nextEpPrefetchSeen.keys().next().value);
    }
    nextEpPrefetchSeen.set(dedupeKey, now);
    nextEpPrefetchActive = true;

    setImmediate(async () => {
        try {
            const nextFilename = bumpEpisodeFilename(vidfile, sNum, nextEp);
            let targetUrl = null;

            // Text-only reference lookup (skipWebdavWarm=true => zero video/WebDAV traffic)
            const ref = await resolveReferenceForVideo({
                imdbId,
                season: sNum,
                episode: nextEp,
                contentType: 'series',
                videoFilename: nextFilename || null,
                skipWebdavWarm: true
            }).catch(() => null);

            if (ref && ref.refUrl) {
                targetUrl = ref.refUrl;
            } else {
                const res = await providerManager.searchAll({
                    imdbId,
                    season: sNum,
                    episode: nextEp,
                    languages: ['eng'],
                    filename: nextFilename || null,
                    apiKeys: {},
                    encryptedApiKeys: {}
                }, { dedupeKey: `ai-next-eng:${dedupeKey}` }).catch(() => null);
                const list = (res && Array.isArray(res.subtitles)) ? res.subtitles : [];
                const pick = list.find(sub => sub && sub.url && !/\.ass$|\?fmt=ass/i.test(sub.url));
                if (pick && pick.url) targetUrl = pick.url;
            }

            if (!targetUrl) {
                log('debug', `[next-ep-ai] no English source found for ${dedupeKey}`);
                return;
            }

            const cacheKey = normalizeTranslationSourceKey(targetUrl, 'ara');
            const nextEpKey = normalizeEpisodeTranslationKey(imdbId, sNum, nextEp, 'ara');
            const already = (await getCachedTranslation(cacheKey)) || (nextEpKey ? await getCachedTranslation(nextEpKey) : null);
            if (already && already.content) {
                log('debug', `[next-ep-ai] already cached for ${dedupeKey}`);
                return;
            }

            const raw = await fetchViaInternalSubtitleProxy(new URL(targetUrl).href, 15000);
            const fmt = detectSubFormat(raw);
            if (fmt === 'ass') return;
            const cleaned = (fmt === 'srt' || fmt === 'vtt') ? cleanSubtitleAds(raw, fmt) : raw;
            const trRes = await translateSubtitleWithGemini({
                content: cleaned,
                format: fmt,
                sourceUrl: targetUrl,
                targetLang: 'ara',
                apiKey: geminiKey,
                contextTitle: nextFilename || `${imdbId} S${sNum}E${nextEp}`,
                episodeKey: nextEpKey,
                imdbId,
                season: sNum,
                episode: nextEp
            });
            log('info', `[next-ep-ai] pre-translated ${dedupeKey} (${trRes.translatedCount || trRes.cueCount} cues, cached=${!!trRes.cached})`);
        } catch (err) {
            log('debug', `[next-ep-ai] skipped ${dedupeKey}: ${err.message}`);
        } finally {
            nextEpPrefetchActive = false;
        }
    });
}

const syncLRU = (() => {
    const _map = new Map();
    const _max = 500;
    return {
        get(k) { const v = _map.get(k); if (v) { _map.delete(k); _map.set(k, v); } return v; },
        set(k, v) { _map.delete(k); _map.set(k, v); if (_map.size > _max) { _map.delete(_map.keys().next().value); } }
    };
})();

const refFetchInflight = new Map();

function syncCacheKey(originalUrl, fps, offset, subfile, vidfile, refkey, translate, bi, enurl) {
    const digest = crypto.createHash('sha256')
        .update([originalUrl, fps || 'n', offset || '0', subfile || '', vidfile || '', refkey || '', translate || '', bi ? '1' : '0', enurl || ''].join('\0'))
        .digest('hex');
    return `sync:v27:${digest}`;
}

function decryptGeminiToken(gk) {
    if (!gk || !decryptConfig) return null;
    try {
        const obj = decryptConfig(String(gk));
        return (obj && obj.apiKey) ? String(obj.apiKey) : null;
    } catch (_) {
        return null;
    }
}

function detectSubFormat(content) {
    if (content.includes('WEBVTT')) return 'vtt';
    if (content.includes('[Script Info]')) return 'ass';
    return 'srt';
}

function fetchViaInternalSubtitleProxy(normalizedUrl, timeoutMs = 20000) {
    const internalPath = '/api/subtitle/srt/' + normalizedUrl;
    const port = parseInt(process.env.PORT, 10) || 3100;
    return new Promise((resolve, reject) => {
        const opts = {
            hostname: '127.0.0.1',
            port,
            path: internalPath,
            method: 'GET',
            headers: { 'User-Agent': 'SubSense-Plus-Sync/1.0' },
            timeout: timeoutMs
        };
        const reqOut = http.request(opts, (r) => {
            if (r.statusCode !== 200) {
                r.resume();
                return reject(new Error(`internal proxy ${r.statusCode}`));
            }
            const chunks = [];
            r.on('data', (chunk) => chunks.push(chunk));
            r.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        });
        reqOut.on('error', reject);
        reqOut.on('timeout', () => reqOut.destroy(new Error('timeout')));
        reqOut.end();
    });
}

async function resolveReferenceStarts(refkey, refurl) {
    if (!refkey) return null;
    const existing = await getReferenceStarts(refkey);
    if (existing && existing.starts) return existing.starts;
    if (!refurl) return null;

    if (refFetchInflight.has(refkey)) {
        return refFetchInflight.get(refkey);
    }

    const p = (async () => {
        try {
            const normRef = new URL(String(refurl)).href;
            const refText = await fetchViaInternalSubtitleProxy(normRef, 12000);
            const refFmt = detectSubFormat(refText);
            const starts = extractCueIntervals(refText, refFmt);
            if (starts.length >= 12) {
                await saveReferenceStarts(refkey, starts, 'eng', normRef.slice(-60));
                log('info', `[sync-proxy] saved ref ${refkey} (${starts.length} cues)`);
                return starts;
            }
            return null;
        } catch (err) {
            log('debug', `[sync-proxy] ref fetch failed (${refkey}): ${err.message}`);
            return null;
        } finally {
            refFetchInflight.delete(refkey);
        }
    })();

    refFetchInflight.set(refkey, p);
    return p;
}

router.get('/sync-proxy', async (req, res) => {
    const reqStartedAt = Date.now();
    const rawUrl = req.query.url;
    const fps = req.query.fps;
    const offset = req.query.offset;
    const subfile = req.query.subfile;
    const vidfile = req.query.vidfile;
    const refkey = req.query.refkey;
    const refurl = req.query.refurl;
    const translate = req.query.tr ? String(req.query.tr).toLowerCase() : '';
    const gk = req.query.gk ? String(req.query.gk) : '';
    const bi = req.query.bi === '1' || req.query.bi === 'true';
    const enurl = req.query.enurl ? String(req.query.enurl) : '';
    const imdbId = req.query.imdb ? String(req.query.imdb).trim() : '';
    const epSeason = parseInt(req.query.s, 10) || 0;
    const epNum = parseInt(req.query.e, 10) || 0;
    const noSync = req.query.ns === '1';
    const keepSdh = req.query.sdh === '1';
    const aiDialect = req.query.dl ? String(req.query.dl).toLowerCase() : 'fusha';
    const biStyle = req.query.bs ? String(req.query.bs).toLowerCase() : 'gold';
    const easternDigits = req.query.dig === '1';
    const ork = req.query.ork ? String(req.query.ork) : '';
    const fbId = req.query.fb ? String(req.query.fb) : '';
    const autoFallbacks = (fbId && translate !== 'ara') ? (getAutoFallbacks(fbId) || []) : [];

    if (!rawUrl) {
        return res.status(400).json({ error: 'Missing url parameter' });
    }

    let originalUrl = String(rawUrl);
    if (!/^https?:\/\//i.test(originalUrl)) {
        try {
            originalUrl = decodeURIComponent(originalUrl);
        } catch (_e) {
            return res.status(400).json({ error: 'Invalid url encoding' });
        }
    }

    let normalizedUrl;
    try {
        normalizedUrl = new URL(originalUrl).href;
    } catch (_e) {
        return res.status(400).json({ error: 'Invalid target url' });
    }

    try {
        // Prefer exact MKV sparse/full reference if cached or currently warming (takes ~5-8s)
        let effectiveRefKey = refkey ? String(refkey) : '';
        let effectiveRefUrl = refurl ? String(refurl) : '';
        let preResolvedMkvStarts = null;
        let pendingMkvPromise = null;
        let pendingMkvKey = '';
        if (!noSync && vidfile && !effectiveRefKey.startsWith('mkv:')) {
            const mkvKey = normMkvRefKey(String(vidfile));
            if (mkvKey) {
                if (translate === 'ara') {
                    const instantMkv = await waitForMkvRef(mkvKey, 150);
                    if (instantMkv && instantMkv.length >= 12) {
                        effectiveRefKey = mkvKey;
                        preResolvedMkvStarts = instantMkv;
                    } else {
                        pendingMkvKey = mkvKey;
                        pendingMkvPromise = waitForMkvRef(mkvKey, 8500);
                    }
                } else {
                    const mkvStarts = await waitForMkvRef(mkvKey, 14000);
                    if (mkvStarts && mkvStarts.length >= 12) {
                        effectiveRefKey = mkvKey;
                        preResolvedMkvStarts = mkvStarts;
                    }
                }
            }
        }
        // Dual-request linking (Stremio Web / TV): if Request 1 had no filename/hash (no refkey),
        // adopt the recent reference discovered by Request 2 for this same title within the last 5 minutes.
        if (!noSync && !effectiveRefKey && !vidfile && imdbId) {
            const recentRef = getRecentTitleRef(imdbId, epSeason, epNum);
            if (recentRef && recentRef.refKey && recentRef.refUrl !== normalizedUrl) {
                effectiveRefKey = recentRef.refKey;
                if (!effectiveRefUrl && recentRef.refUrl) effectiveRefUrl = recentRef.refUrl;
                log('info', `[sync-proxy] linked untimed request to recent title ref ${effectiveRefKey}`);
            }
        }

        const ck = syncCacheKey(normalizedUrl, fps, offset, subfile, vidfile, noSync ? 'nosync' : effectiveRefKey, `${translate}:${aiDialect}`, bi, `${enurl || ''}:${keepSdh ? 'sdh' : 'clean'}:${biStyle}:${easternDigits ? 'e' : 'w'}`);

        const lruHit = syncLRU.get(ck);
        if (lruHit) {
            log('debug', `[sync-proxy] LRU cache hit (${ck.slice(0, 19)})`);
            if (translate === 'ara' && imdbId && epSeason > 0 && epNum > 0) {
                scheduleNextEpisodeGeminiPrefetch({ imdbId, season: epSeason, episode: epNum, vidfile, geminiKey: decryptGeminiToken(gk) });
            }
            res.setHeader('Content-Type', `${lruHit.ct}; charset=utf-8`);
            res.setHeader('X-SubSense-Sync', lruHit.syncLabel || 'cached');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cache-Control', 'public, max-age=300');
            return res.send(lruHit.body);
        }

        const cached = await sharedGet(ck);
        if (cached && cached.content) {
            log('debug', `[sync-proxy] shared cache hit (${ck.slice(0, 19)})`);
            if (translate === 'ara' && imdbId && epSeason > 0 && epNum > 0) {
                scheduleNextEpisodeGeminiPrefetch({ imdbId, season: epSeason, episode: epNum, vidfile, geminiKey: decryptGeminiToken(gk) });
            }
            const cachedBody = Buffer.isBuffer(cached.content) ? cached.content.toString('utf-8') : String(cached.content);
            const ct = cachedBody.includes('WEBVTT') ? 'text/vtt' : 'text/plain';
            syncLRU.set(ck, { body: cachedBody, ct, syncLabel: 'cached' });
            res.setHeader('Content-Type', `${ct}; charset=utf-8`);
            res.setHeader('X-SubSense-Sync', 'cached');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cache-Control', 'public, max-age=300');
            return res.send(cachedBody);
        }

        const biEnTarget = (bi && translate !== 'ara') ? (enurl || effectiveRefUrl) : '';
        const [subContentRaw, refStarts, enRaw] = await Promise.all([
            fetchViaInternalSubtitleProxy(normalizedUrl, 20000).catch((err) => (
                autoFallbacks.length > 0 ? { __fetchErr: err } : Promise.reject(err)
            )),
            preResolvedMkvStarts
                ? Promise.resolve(preResolvedMkvStarts)
                : (effectiveRefKey ? resolveReferenceStarts(effectiveRefKey, effectiveRefUrl || null) : Promise.resolve(null)),
            biEnTarget ? fetchViaInternalSubtitleProxy(new URL(biEnTarget).href, 12000).catch(() => null) : Promise.resolve(null)
        ]);

        const prepareCandidate = (rawText) => {
            const fmt = detectSubFormat(rawText);
            let txt = repairArabicMojibake(rawText);
            txt = (fmt === 'srt' || fmt === 'vtt') ? cleanSubtitleAds(txt, fmt) : txt;
            if (translate !== 'ara' && !keepSdh && (fmt === 'srt' || fmt === 'vtt')) {
                txt = cleanHumanSdh(txt, fmt);
            }
            const ivs = (fmt === 'srt' || fmt === 'vtt') ? extractCueIntervals(txt, fmt) : [];
            const cueCount = (fmt === 'srt' || fmt === 'vtt') ? ivs.length : 100;
            const lastCueMs = ivs.length > 0 ? ivs[ivs.length - 1][0] : 0;
            return { content: txt, format: fmt, cueCount, lastCueMs };
        };

        const primaryFailed = Boolean(subContentRaw && subContentRaw.__fetchErr);
        const primaryPrep = primaryFailed ? null : prepareCandidate(subContentRaw);
        let format = primaryPrep ? primaryPrep.format : 'srt';
        let subContent = primaryPrep ? primaryPrep.content : '';
        let activeSubfile = subfile ? String(subfile) : '';
        let autoFallbackTag = '';
        let rawEnglishForBi = null;
        let sourceEngForRetiming = null;
        let reusedEpisodeCache = false;
        let aiBadge = '';

        if (translate === 'ara') {
            if (format === 'ass') {
                const arch = require('../utils/archive');
                const conv = arch.convertForOutput(subContent, 'srt');
                subContent = conv.content;
                format = 'srt';
            }
            sourceEngForRetiming = subContent;
            if (bi) rawEnglishForBi = subContent;
            // Use per-user Gemini key only — server .env key is internal-only
            const geminiKey = decryptGeminiToken(gk) || null;
            const openrouterKey = decryptGeminiToken(ork) || null;
            const episodeKey = imdbId ? normalizeEpisodeTranslationKey(imdbId, epSeason, epNum, 'ara', aiDialect) : null;
            const AI_PENDING = Symbol('ai-pending');
            const waitBudgetMs = Math.max(3500, 9000 - (Date.now() - reqStartedAt));
            let pendingTimer = null;
            const trPromise = translateSubtitleWithGemini({
                content: subContent,
                format,
                sourceUrl: normalizedUrl,
                targetLang: 'ara',
                apiKey: geminiKey,
                openrouterKey,
                dialect: aiDialect,
                contextTitle: vidfile || subfile || '',
                episodeKey,
                imdbId,
                season: epSeason,
                episode: epNum
            });
            try {
                const raced = await Promise.race([
                    trPromise,
                    new Promise((resolve) => {
                        pendingTimer = setTimeout(() => resolve(AI_PENDING), waitBudgetMs);
                    })
                ]);
                if (pendingTimer) clearTimeout(pendingTimer);

                if (raced === AI_PENDING) {
                    log('info', `[sync-proxy] AI translate continuing in background (> ${waitBudgetMs}ms); returning wait notice`);
                    trPromise.then(() => {
                        if (imdbId && epSeason > 0 && epNum > 0) {
                            scheduleNextEpisodeGeminiPrefetch({ imdbId, season: epSeason, episode: epNum, vidfile, geminiKey });
                        }
                    }).catch((bgErr) => {
                        log('error', `[sync-proxy] background AI translate failed: ${bgErr.message}`);
                    });
                    const trCacheKey = normalizeTranslationSourceKey(normalizedUrl, 'ara', aiDialect);
                    const prog = getTranslationProgress(trCacheKey, episodeKey);
                    let waitText = '⏳ جاري تجهيز ترجمة Gemini AI في الخلفية...\nتستغرق عادةً 25–45 ثانية — أعد اختيارها بعد 30 ثانية';
                    if (prog && prog.total > 0) {
                        if (prog.done > 0) {
                            waitText = `⏳ جاري تجهيز ترجمة Gemini AI... (${prog.pct}% — ${prog.done}/${prog.total} سطر)\nأعد اختيارها بعد ${prog.etaSec} ثانية تقريباً وستعمل فوراً`;
                        } else {
                            const estSec = Math.min(75, Math.max(20, Math.round((prog.total / 55) * 3)));
                            waitText = `⏳ جاري تجهيز ترجمة Gemini AI... (0% — 0/${prog.total} سطر)\nالوقت التقديري ~${estSec} ثانية — أعد اختيارها بعد 25 ثانية`;
                        }
                    }
                    const waitSrt = fixArabicSubtitle(
                        `1\n00:00:00,500 --> 03:59:59,000\n${waitText}\n`
                    );
                    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                    res.setHeader('X-SubSense-Sync', 'ai-pending');
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    res.setHeader('Cache-Control', 'no-store, max-age=0');
                    return res.send(waitSrt);
                }

                const trRes = raced;
                subContent = (format === 'srt' || format === 'vtt') ? cleanSubtitleAds(trRes.content, format) : trRes.content;
                reusedEpisodeCache = Boolean(trRes.reusedEpisode);
                aiBadge = reusedEpisodeCache ? 'ai-ep-retime' : (trRes.cached ? 'ai-hit' : 'ai-gen');

                // If we reused an episode translation cached from a different release, align it first
                // onto this release's English timeline so both standalone and Bilingual tracks stay locked!
                if (reusedEpisodeCache && sourceEngForRetiming) {
                    try {
                        const engIntervals = extractCueIntervals(sourceEngForRetiming, format);
                        if (engIntervals && engIntervals.length >= 12) {
                            const engAlign = alignToReference(subContent, format, engIntervals);
                            if (engAlign) {
                                const engDesc = `${engAlign.matched}/${engAlign.total}, s=${(engAlign.scaleFactor || 1).toFixed(4)}`;
                                if (engAlign.mode === 'piecewise' && engAlign.mapFn) {
                                    subContent = adjustTimingPiecewise(subContent, format, engAlign.mapFn, engAlign.scaleFactor);
                                    log('info', `[sync-proxy] retimed reused episode AI to current release (piecewise ${engDesc})`);
                                } else if (Math.abs((engAlign.scaleFactor || 1) - 1.0) > 0.0001 || (engAlign.offsetMs || 0) !== 0) {
                                    subContent = adjustTiming(subContent, format, { offsetMs: engAlign.offsetMs || 0, scaleFactor: engAlign.scaleFactor || 1.0 });
                                    log('info', `[sync-proxy] retimed reused episode AI to current release (${engDesc})`);
                                }
                            }
                        }
                    } catch (retimeErr) {
                        log('debug', `[sync-proxy] reused episode pre-retime skipped: ${retimeErr.message}`);
                    }
                }

                if (imdbId && epSeason > 0 && epNum > 0) {
                    scheduleNextEpisodeGeminiPrefetch({ imdbId, season: epSeason, episode: epNum, vidfile, geminiKey });
                }
            } catch (trErr) {
                if (pendingTimer) clearTimeout(pendingTimer);
                log('error', `[sync-proxy] AI translate failed: ${trErr.message}`);
                const errSrt = fixArabicSubtitle(
                    `1\n00:00:01,000 --> 00:00:12,000\n⚠️ تعذرت الترجمة الآلية عبر Gemini: ${trErr.message}\n`
                );
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.setHeader('X-SubSense-Sync', 'ai-error');
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Cache-Control', 'no-store');
                return res.send(errSrt);
            }
        }

        let resolvedRefStarts = refStarts;
        if (pendingMkvPromise && !noSync) {
            const mkvWaitMs = Math.max(1200, Math.min(4500, 7500 - (Date.now() - reqStartedAt)));
            try {
                const mkvStarts = await Promise.race([
                    pendingMkvPromise,
                    new Promise((resolve) => setTimeout(() => resolve(null), mkvWaitMs))
                ]);
                if (Array.isArray(mkvStarts) && mkvStarts.length >= 12) {
                    effectiveRefKey = pendingMkvKey;
                    resolvedRefStarts = mkvStarts;
                    log('info', `[sync-proxy] adopted parallel MKV ref ${pendingMkvKey} (${mkvStarts.length} cues)`);
                }
            } catch (_) {}
        }

        let scaleFactor = 1.0;
        let offsetMs = parseInt(offset, 10) || 0;
        let syncLabel = '';

        let piecewiseAligned = null;

        // 1. Try Reference-Based Alignment (with silent AUTO fallback if primary fails/empty/misaligned)
        const alignCandidate = async (candContent, candFormat, refStartsList, refKeyStr) => {
            if (!refStartsList || refStartsList.length < 12) return null;
            let aligned = null;
            if (refStartsList.length < 60 && refkey && String(refkey) !== refKeyStr) {
                const denseStarts = await resolveReferenceStarts(String(refkey), refurl ? String(refurl) : null);
                if (denseStarts && denseStarts.length >= 40) {
                    aligned = alignToReference(candContent, candFormat, denseStarts);
                    if (aligned) {
                        let s2 = null;
                        let o2 = null;
                        const invAdj = findBestAlignment(refStartsList, denseStarts);
                        if (invAdj && invAdj.mode === 'global' && invAdj.scaleFactor > 0.9) {
                            s2 = 1.0 / invAdj.scaleFactor;
                            o2 = Math.round(-(invAdj.offsetMs || 0) / invAdj.scaleFactor);
                        } else {
                            const fwdAdj = findBestAlignment(denseStarts, refStartsList);
                            if (fwdAdj && fwdAdj.mode === 'global') {
                                s2 = fwdAdj.scaleFactor || 1.0;
                                o2 = fwdAdj.offsetMs || 0;
                            }
                        }
                        if (s2 !== null && o2 !== null) {
                            if (aligned.mode === 'piecewise' && typeof aligned.mapFn === 'function') {
                                const origMap = aligned.mapFn;
                                aligned = {
                                    ...aligned,
                                    scaleFactor: aligned.scaleFactor * s2,
                                    mapFn: (t) => origMap(t) * s2 + o2,
                                    mkvComposedOffsetMs: o2
                                };
                            } else {
                                aligned = {
                                    ...aligned,
                                    scaleFactor: aligned.scaleFactor * s2,
                                    offsetMs: Math.round(aligned.offsetMs * s2 + o2),
                                    mkvComposedOffsetMs: o2
                                };
                            }
                        } else {
                            log('info', `[sync-proxy] dense->mkv composition failed for ${refKeyStr}; falling back to direct MKV alignment`);
                            aligned = null;
                        }
                    }
                }
            }
            if (!aligned) {
                aligned = alignToReference(candContent, candFormat, refStartsList);
            }
            return aligned;
        };

        const getRefLastMs = (refList) => {
            if (!Array.isArray(refList) || refList.length === 0) return 0;
            const last = refList[refList.length - 1];
            return Array.isArray(last) ? (last[0] || 0) : (Number(last) || 0);
        };
        const getCoverageRatio = (al, refList, candPrep) => {
            const refLastMs = getRefLastMs(refList);
            if (!al || !candPrep || !candPrep.lastCueMs || refLastMs < 600000) return 1.0;
            const alignedLastMs = (al.mode === 'piecewise' && typeof al.mapFn === 'function')
                ? al.mapFn(candPrep.lastCueMs)
                : (candPrep.lastCueMs * (al.scaleFactor || 1) + (al.offsetMs || 0));
            return alignedLastMs / refLastMs;
        };
        const isGoodAlignment = (al, refList, candPrep) => {
            if (!al) return false;
            if (refList && refList.length < 60) {
                const scaled = Math.abs((al.scaleFactor || 1) - 1.0) > 0.005;
                return scaled
                    ? (al.matched >= 16 && (al.inlierRatio || 0) >= 0.55)
                    : (al.matched >= 12 && (al.inlierRatio || 0) >= 0.62);
            }
            if (al.matched < 15 || (al.inlierRatio || 0) < 0.45) return false;
            if (candPrep && refList && refList.length >= 200 && candPrep.cueCount < 60) return false;
            if (getCoverageRatio(al, refList, candPrep) < 0.72) return false;
            return true;
        };
        const activeRefStarts = noSync ? null : resolvedRefStarts;
        const primaryTooShort = Boolean(primaryPrep && primaryPrep.cueCount < 10);
        let aligned = (!primaryFailed && !primaryTooShort && activeRefStarts && activeRefStarts.length >= 12)
            ? await alignCandidate(subContent, format, activeRefStarts, effectiveRefKey)
            : null;

        if (autoFallbacks.length > 0 && (primaryFailed || primaryTooShort || (activeRefStarts && activeRefStarts.length >= 12 && !isGoodAlignment(aligned, activeRefStarts, primaryPrep)))) {
            if (primaryFailed && /internal proxy 404/i.test(String(subContentRaw.__fetchErr.message || ''))) {
                recordDeadSubtitleUrl(normalizedUrl).catch(() => {});
            }
            const fbStart = Date.now();
            let fallbackBackup = null;
            let bestFallback = null;
            let wonFallback = false;

            for (let i = 0; i < autoFallbacks.length && i < 4; i++) {
                if (Date.now() - fbStart > 12000) break;
                const fb = autoFallbacks[i];
                try {
                    const fbNorm = new URL(fb.url).href;
                    const fbRaw = await fetchViaInternalSubtitleProxy(fbNorm, 8000);
                    const fbPrep = prepareCandidate(fbRaw);
                    if (fbPrep.cueCount < 10) continue;
                    if (!fallbackBackup) fallbackBackup = { prep: fbPrep, subfile: fb.subfile, idx: i + 2 };

                    if (activeRefStarts && activeRefStarts.length >= 12) {
                        const fbAligned = await alignCandidate(fbPrep.content, fbPrep.format, activeRefStarts, effectiveRefKey);
                        if (isGoodAlignment(fbAligned, activeRefStarts, fbPrep)) {
                            subContent = fbPrep.content;
                            format = fbPrep.format;
                            aligned = fbAligned;
                            activeSubfile = fb.subfile || activeSubfile;
                            autoFallbackTag = `auto-fb#${i + 2}`;
                            wonFallback = true;
                            log('info', `[sync-proxy] AUTO silent fallback -> candidate #${i + 2} (${fb.subfile || fbNorm.slice(-40)})`);
                            break;
                        }
                        if (fbAligned) {
                            const fbCov = Math.min(1, getCoverageRatio(fbAligned, activeRefStarts, fbPrep));
                            const fbScore = (fbAligned.inlierRatio || 0) * fbCov;
                            const bestScore = bestFallback ? (bestFallback.aligned.inlierRatio || 0) * bestFallback.cov : -1;
                            if (fbScore > bestScore) {
                                bestFallback = { prep: fbPrep, aligned: fbAligned, cov: fbCov, score: fbScore, subfile: fb.subfile, idx: i + 2, norm: fbNorm };
                            }
                        }
                    } else {
                        subContent = fbPrep.content;
                        format = fbPrep.format;
                        activeSubfile = fb.subfile || activeSubfile;
                        autoFallbackTag = `auto-fb#${i + 2}`;
                        wonFallback = true;
                        log('info', `[sync-proxy] AUTO silent fallback -> candidate #${i + 2} (${fb.subfile || fbNorm.slice(-40)})`);
                        break;
                    }
                } catch (fbErr) {
                    log('debug', `[sync-proxy] AUTO fallback #${i + 2} skipped: ${fbErr.message}`);
                }
            }

            const priCov = Math.min(1, getCoverageRatio(aligned, activeRefStarts, primaryPrep));
            const priScore = ((aligned && aligned.inlierRatio) || 0) * priCov;
            if (!wonFallback && bestFallback && (bestFallback.score >= priScore + 0.15 || (priCov < 0.72 && bestFallback.cov >= 0.72))) {
                subContent = bestFallback.prep.content;
                format = bestFallback.prep.format;
                aligned = bestFallback.aligned;
                activeSubfile = bestFallback.subfile || activeSubfile;
                autoFallbackTag = `auto-fb#${bestFallback.idx}`;
                wonFallback = true;
                log('info', `[sync-proxy] AUTO silent fallback -> best candidate #${bestFallback.idx} (${bestFallback.subfile || bestFallback.norm.slice(-40)})`);
            }

            if (!wonFallback && primaryFailed) {
                if (fallbackBackup) {
                    subContent = fallbackBackup.prep.content;
                    format = fallbackBackup.prep.format;
                    activeSubfile = fallbackBackup.subfile || activeSubfile;
                    autoFallbackTag = `auto-fb#${fallbackBackup.idx}`;
                } else {
                    throw subContentRaw.__fetchErr;
                }
            }
        } else if (primaryFailed) {
            throw subContentRaw.__fetchErr;
        }

        const sameSourceFamily = (a, b) => {
            const blurayRe = /\b(?:blu-?ray|bd-?rip|br-?rip|remux)\b/i;
            const webRe = /\b(?:web-?dl|web-?rip|amzn|nf|dsnp|atvp|hmax|max)\b/i;
            return (blurayRe.test(a) && blurayRe.test(b)) || (webRe.test(a) && webRe.test(b));
        };
        if (aligned && effectiveRefKey.startsWith('xsrc:') && aligned.mode === 'piecewise' && (aligned.anchorsCount || 0) >= 4 && activeSubfile && vidfile && sameSourceFamily(activeSubfile, vidfile)) {
            log('info', `[sync-proxy] skipped cross-source piecewise warp (${aligned.anchorsCount} segs) on same-source sub (${activeSubfile})`);
            aligned = null;
        }

        if (aligned) {
            const mkvTag = Number.isFinite(aligned.mkvComposedOffsetMs) ? `+mkv(${aligned.mkvComposedOffsetMs >= 0 ? '+' : ''}${aligned.mkvComposedOffsetMs}ms)` : '';
            if (aligned.mode === 'piecewise' && typeof aligned.mapFn === 'function') {
                piecewiseAligned = aligned;
                scaleFactor = aligned.scaleFactor;
                syncLabel = `ref-pw${mkvTag} (${aligned.matched}/${aligned.total}, ${aligned.anchorsCount} segs, s=${aligned.scaleFactor.toFixed(4)})`;
            } else {
                scaleFactor = aligned.scaleFactor;
                offsetMs += aligned.offsetMs;
                syncLabel = `ref${mkvTag} (${aligned.matched}/${aligned.total}, ${aligned.offsetMs >= 0 ? '+' : ''}${aligned.offsetMs}ms, s=${aligned.scaleFactor.toFixed(4)})`;
            }
            log('info', `[sync-proxy] ${syncLabel}`);
        }

        // 2. Fallback to filename FPS detection if reference alignment did not apply
        if (!syncLabel && !noSync) {
            if (fps === 'auto' && (activeSubfile || vidfile)) {
                const correction = autoDetectCorrection(activeSubfile || '', vidfile || '');
                if (correction) {
                    scaleFactor = correction.scaleFactor;
                    syncLabel = correction.label;
                    log('info', `[sync-proxy] auto: ${correction.label}`);
                }
            } else if (fps && fps !== 'none') {
                const fpsProfiles = require('../sync/timingAdjuster').FPS_PROFILES;
                const profile = fpsProfiles[fps];
                if (profile) {
                    scaleFactor = profile.scale;
                    syncLabel = profile.label;
                }
            }
        }
        if (autoFallbackTag) {
            syncLabel = syncLabel ? `${autoFallbackTag}+${syncLabel}` : autoFallbackTag;
        }

        if (piecewiseAligned) {
            if (format === 'ass') {
                const arch = require('../utils/archive');
                const conv = arch.convertForOutput(subContent, 'srt');
                subContent = conv.content;
                format = 'srt';
            }
            const extraOffset = offsetMs;
            subContent = adjustTimingPiecewise(
                subContent,
                format,
                (t) => piecewiseAligned.mapFn(t) + extraOffset,
                piecewiseAligned.scaleFactor
            );
        } else if (Math.abs(scaleFactor - 1.0) > 0.0001 || offsetMs !== 0) {
            if (format === 'ass') {
                const arch = require('../utils/archive');
                const conv = arch.convertForOutput(subContent, 'srt');
                subContent = conv.content;
                format = 'srt';
            }
            subContent = adjustTiming(subContent, format, { offsetMs, scaleFactor });
        }

        // Patch any cached MKV forced/on-screen signs into Arabic tracks without re-translating the episode
        const signsMkvKey = effectiveRefKey.startsWith('mkv:') ? effectiveRefKey : (vidfile ? normMkvRefKey(String(vidfile)) : null);
        if (signsMkvKey && (format === 'srt' || format === 'vtt') && (translate === 'ara' || /[\u0600-\u06FF]/.test(subContent))) {
            const cachedSigns = getCachedMkvForcedSigns(signsMkvKey);
            if (cachedSigns && cachedSigns.srt) {
                const signGeminiKey = decryptGeminiToken(gk) || null;
                const signOpenrouterKey = decryptGeminiToken(ork) || null;
                const mergePromise = mergeOnScreenSignsIntoArabic({
                    arabicContent: subContent,
                    signsSrt: cachedSigns.srt,
                    signsLang: cachedSigns.lang || 'eng',
                    format,
                    apiKey: signGeminiKey,
                    openrouterKey: signOpenrouterKey,
                    dialect: aiDialect,
                    contextTitle: vidfile || subfile || '',
                    signsCacheKey: signsMkvKey
                });
                const SIGN_TIMEOUT = Symbol('signs-timeout');
                const merged = await Promise.race([
                    mergePromise,
                    new Promise((resolve) => setTimeout(() => resolve(SIGN_TIMEOUT), 3500))
                ]);
                if (merged === SIGN_TIMEOUT) {
                    mergePromise.catch(() => {});
                } else if (merged && merged.addedCount > 0 && merged.content) {
                    subContent = merged.content;
                    syncLabel = syncLabel ? `${syncLabel}+signs(${merged.addedCount})` : `signs(${merged.addedCount})`;
                    log('info', `[sync-proxy] merged ${merged.addedCount} forced on-screen signs from ${signsMkvKey}`);
                }
            }
        }

        // Apply Bilingual merge (Arabic on top + subtle English below) when requested
        if (bi) {
            let enText = null;
            if (rawEnglishForBi) {
                if (piecewiseAligned) {
                    const extraOffset = offsetMs;
                    enText = adjustTimingPiecewise(
                        rawEnglishForBi,
                        format,
                        (t) => piecewiseAligned.mapFn(t) + extraOffset,
                        piecewiseAligned.scaleFactor
                    );
                } else if (Math.abs(scaleFactor - 1.0) > 0.0001 || offsetMs !== 0) {
                    enText = adjustTiming(rawEnglishForBi, format, { offsetMs, scaleFactor });
                } else {
                    enText = rawEnglishForBi;
                }
            } else if (enRaw) {
                const enFmt = detectSubFormat(enRaw);
                enText = (enFmt === 'srt' || enFmt === 'vtt') ? cleanSubtitleAds(enRaw, enFmt) : enRaw;
                if (!keepSdh && (enFmt === 'srt' || enFmt === 'vtt')) {
                    enText = cleanHumanSdh(enText, enFmt);
                }
                // Align human English track onto the same video reference so Arabic + English never drift apart
                if (!noSync && activeRefStarts && activeRefStarts.length >= 12 && (enFmt === 'srt' || enFmt === 'vtt')) {
                    try {
                        const enIntervals = extractCueIntervals(enText, enFmt);
                        if (enIntervals.length >= 12) {
                            const enAlign = findBestAlignment(enIntervals, activeRefStarts);
                            if (enAlign) {
                                if (enAlign.mode === 'piecewise' && typeof enAlign.mapFn === 'function') {
                                    enText = adjustTimingPiecewise(enText, enFmt, enAlign.mapFn, enAlign.scaleFactor);
                                } else if (Math.abs(enAlign.offsetMs || 0) >= 120 || Math.abs((enAlign.scaleFactor || 1) - 1.0) > 0.0005) {
                                    enText = adjustTiming(enText, enFmt, { offsetMs: enAlign.offsetMs || 0, scaleFactor: enAlign.scaleFactor || 1.0 });
                                }
                            }
                        }
                    } catch (_) { /* keep original English timing if alignment fails */ }
                }
            }
            if (enText) {
                subContent = buildBilingualSubtitle({ primaryContent: subContent, secondaryContent: enText, format, style: biStyle });
            }
        }

        // Optional Eastern Arabic numerals (٠-٩) inside Arabic cues
        if (easternDigits && (format === 'srt' || format === 'vtt')) {
            subContent = convertArabicDigits(subContent, format);
        }

        // Apply Arabic RTL fix if subtitle contains Arabic text (leaves pure English lines untouched)
        subContent = fixArabicSubtitle(subContent);

        const ctype = format === 'vtt' ? 'text/vtt' : 'text/plain';
        syncLRU.set(ck, { body: subContent, ct: ctype, syncLabel: syncLabel || 'adjusted' });
        try { sharedSet(ck, { content: subContent, contentType: ctype }); } catch (_e) {}

        res.setHeader('Content-Type', `${ctype}; charset=utf-8`);
        const finalLabel = aiBadge ? (syncLabel ? `${aiBadge}+${syncLabel}` : aiBadge) : (syncLabel || 'adjusted');
        res.setHeader('X-SubSense-Sync', finalLabel);
        res.setHeader('X-SubSense-Offset', String(offsetMs));
        res.setHeader('X-SubSense-Scale', String(scaleFactor));
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.send(subContent);
    } catch (err) {
        log('error', `[sync-proxy] ${err.message}`);
        if (/internal proxy 404/i.test(String(err.message || ''))) {
            recordDeadSubtitleUrl(normalizedUrl).catch(() => {});
            const noticeSrt = fixArabicSubtitle(
                '1\n00:00:00,500 --> 03:59:59,000\n⚠️ هذه الحزمة لا تحتوي ملفاً منفصلاً لهذه الحلقة\nاختر النتيجة التالية أو Gemini AI\n'
            );
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.setHeader('X-SubSense-Sync', 'pack-missing-episode');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cache-Control', 'no-store');
            return res.send(noticeSrt);
        }
        res.redirect(302, normalizedUrl);
    }
});

module.exports = router;
module.exports._cache = { cacheGet, cacheSet, sharedGet, sharedSet, getProxyCacheStats, getSharedCacheStats, subtitleCacheKey, PROXY_CACHE_MAX_BYTES };
module.exports.getProxyCacheStats = getProxyCacheStats;
