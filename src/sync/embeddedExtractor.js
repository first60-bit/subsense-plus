'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { metaDb } = require('../infra/db');
const { log } = require('../utils');
const { sameLanguage, toCanonical } = require('../languages');
const { cleanSubtitleAds } = require('./subtitleCleaner');
const { fixArabicSubtitle } = require('./arabicFixer');
const { translateSubtitleWithGemini, parseSubtitleBlocks } = require('./aiTranslator');
const { extractCueIntervals, saveReferenceStarts } = require('./referenceSync');
const { detectAudioOffset, shiftSrtClamped } = require('./audioOffset');
const { transcribeAndTranslateFromAudio } = require('./audioTranscriber');

const AUTO_OFFSET = process.env.AUTO_AUDIO_OFFSET !== 'false';

const execFileAsync = promisify(execFile);

const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|avi|mov|ts|webm)$/i;
const TEXT_SUB_CODECS = new Set([
    'subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'eia_608', 'cc_dec'
]);
const BITMAP_SUB_CODECS = new Set([
    'hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub', 'pgssub'
]);

const activeJobs = new Map();
const jobHistory = new Map();
const MAX_HISTORY = 50;
const FAILED_RETRY_COOLDOWN_MS = 30 * 1000;
const WEBDAV_RETRY_DELAYS_MS = [0, 5000, 12000, 25000];

function normalizeImdbId(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/(tt\d{5,10})/i);
    return m ? m[1].toLowerCase() : null;
}

function parseContentSpec(inputImdbId, inputSeason, inputEpisode) {
    const raw = String(inputImdbId || '').trim();
    const colon = raw.match(/^(tt\d{5,10})(?::(\d+):(\d+))?$/i);
    if (colon) {
        const imdbId = colon[1].toLowerCase();
        const season = colon[2] != null ? parseInt(colon[2], 10) : (parseInt(inputSeason, 10) || 0);
        const episode = colon[3] != null ? parseInt(colon[3], 10) : (parseInt(inputEpisode, 10) || 0);
        return { imdbId, season: Math.max(0, season), episode: Math.max(0, episode) };
    }
    const imdbId = normalizeImdbId(raw);
    if (!imdbId) return null;
    return {
        imdbId,
        season: Math.max(0, parseInt(inputSeason, 10) || 0),
        episode: Math.max(0, parseInt(inputEpisode, 10) || 0)
    };
}

function makeJobKey(imdbId, season, episode) {
    return `${String(imdbId).toLowerCase()}:${parseInt(season, 10) || 0}:${parseInt(episode, 10) || 0}`;
}

function makeCustomSubId(imdbId, season, episode, lang, source) {
    const key = `${String(imdbId).toLowerCase()}:${parseInt(season, 10) || 0}:${parseInt(episode, 10) || 0}:${String(lang).toLowerCase()}:${String(source).toLowerCase()}`;
    return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function normalizeSubtitleText(raw) {
    if (!raw) return '';
    let text = String(raw).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (/^WEBVTT\b/i.test(text)) {
        text = text
            .replace(/^WEBVTT[^\n]*\n(?:[^\n]*\n)*?\n+/i, '')
            .replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2})\.(\d{3})/g, '$1,$2 --> $3,$4')
            .replace(/(^|\n)(\d{2}:\d{2})\.(\d{3})\s*-->\s*(\d{2}:\d{2})\.(\d{3})/g, '$100:$2,$3 --> 00:$4,$5');
        const blocks = text.split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
        let idx = 1;
        const numbered = [];
        for (const block of blocks) {
            const lines = block.split('\n');
            if (lines.length === 0) continue;
            if (/^NOTE\b|^STYLE\b|^REGION\b/i.test(lines[0])) continue;
            if (lines[0].includes('-->')) {
                numbered.push(`${idx++}\n${block}`);
            } else if (lines.length >= 2 && lines[1].includes('-->')) {
                numbered.push(`${idx++}\n${lines.slice(1).join('\n')}`);
            }
        }
        text = numbered.join('\n\n');
    }
    return text.trim() + '\n';
}

async function saveCustomSubtitle({ imdbId, season = 0, episode = 0, lang = 'ara', releaseName = '', source = 'custom', content }) {
    const normImdb = normalizeImdbId(imdbId);
    if (!normImdb) throw new Error('Invalid IMDB ID');
    const s = Math.max(0, parseInt(season, 10) || 0);
    const e = Math.max(0, parseInt(episode, 10) || 0);
    const normLang = String(lang || 'ara').toLowerCase().startsWith('ar') ? 'ara'
        : String(lang || '').toLowerCase().startsWith('en') ? 'eng'
        : (toCanonical(lang) || String(lang || 'und').toLowerCase());
    const id = makeCustomSubId(normImdb, s, e, normLang, source);
    const body = normalizeSubtitleText(content);
    const cues = parseSubtitleBlocks(body, 'srt').cues.length;
    if (cues < 1) throw new Error('No valid subtitle cues found in content');

    await metaDb.execute({
        sql: `INSERT INTO custom_subtitles (id, imdb_id, season, episode, lang, release_name, source, content, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%s','now'))
              ON CONFLICT(id) DO UPDATE SET
                release_name = excluded.release_name,
                source       = excluded.source,
                content      = excluded.content,
                created_at   = strftime('%s','now')`,
        args: [id, normImdb, s, e, normLang, String(releaseName || '').slice(0, 220), source, body]
    });

    log('info', `[customSub] saved id=${id} ${normImdb}:${s}:${e} lang=${normLang} source=${source} cues=${cues}`);
    return { id, imdbId: normImdb, season: s, episode: e, lang: normLang, releaseName, source, cues };
}

async function getCustomSubtitles(imdbId, season = 0, episode = 0, languages = null) {
    const normImdb = normalizeImdbId(imdbId);
    if (!normImdb) return [];
    const s = Math.max(0, parseInt(season, 10) || 0);
    const e = Math.max(0, parseInt(episode, 10) || 0);
    try {
        const res = await metaDb.execute({
            sql: `SELECT id, imdb_id, season, episode, lang, release_name, source, created_at
                  FROM custom_subtitles
                  WHERE imdb_id = ? AND season = ? AND episode = ?
                  ORDER BY
                    CASE source
                        WHEN 'embedded-ai' THEN 0
                        WHEN 'custom-ai'   THEN 1
                        WHEN 'custom'      THEN 2
                        WHEN 'embedded'    THEN 3
                        ELSE 4
                    END,
                    created_at DESC`,
            args: [normImdb, s, e]
        });
        const rows = res.rows || [];
        if (!Array.isArray(languages) || languages.length === 0) return rows;
        return rows.filter(r => languages.some(l => sameLanguage(l, r.lang)));
    } catch (err) {
        log('debug', `[customSub] DB read failed: ${err.message}`);
        return [];
    }
}

async function getCustomSubtitleById(id) {
    if (!id || !/^[a-f0-9]{8,32}$/i.test(String(id))) return null;
    try {
        const res = await metaDb.execute({
            sql: 'SELECT id, imdb_id, season, episode, lang, release_name, source, content, created_at FROM custom_subtitles WHERE id = ?',
            args: [String(id)]
        });
        return res.rows[0] || null;
    } catch (err) {
        log('debug', `[customSub] DB lookup failed: ${err.message}`);
        return null;
    }
}

async function getCustomSubtitleByEpisodeLang(imdbId, season = 0, episode = 0, lang = 'eng') {
    const normImdb = normalizeImdbId(imdbId);
    if (!normImdb) return null;
    try {
        const res = await metaDb.execute({
            sql: `SELECT id, imdb_id, season, episode, lang, release_name, source, content, created_at
                  FROM custom_subtitles
                  WHERE imdb_id = ? AND season = ? AND episode = ? AND lang = ?
                  ORDER BY created_at DESC LIMIT 1`,
            args: [normImdb, Math.max(0, parseInt(season, 10) || 0), Math.max(0, parseInt(episode, 10) || 0), lang]
        });
        return res.rows[0] || null;
    } catch (_) {
        return null;
    }
}

async function deleteCustomSubtitle(id) {
    if (!id || !/^[a-f0-9]{8,32}$/i.test(String(id))) return false;
    const res = await metaDb.execute({
        sql: 'DELETE FROM custom_subtitles WHERE id = ?',
        args: [String(id)]
    });
    return (res.rowsAffected || 0) > 0;
}

async function listRecentCustomSubtitles(limit = 30) {
    try {
        const res = await metaDb.execute({
            sql: `SELECT id, imdb_id, season, episode, lang, release_name, source, length(content) AS bytes, created_at
                  FROM custom_subtitles
                  ORDER BY created_at DESC LIMIT ?`,
            args: [Math.min(100, Math.max(1, parseInt(limit, 10) || 30))]
        });
        return res.rows || [];
    } catch (_) {
        return [];
    }
}

function getWebdavConfig() {
    const baseUrl = (process.env.AIOSTREAMS_WEBDAV_URL || 'http://host.docker.internal:3000/webdav').replace(/\/+$/, '');
    const user = (process.env.AIOSTREAMS_WEBDAV_USER || '').trim();
    const pass = (process.env.AIOSTREAMS_WEBDAV_PASS || '').trim();
    const noAuth = process.env.AIOSTREAMS_WEBDAV_NO_AUTH === 'true';
    const configured = noAuth || Boolean(user && pass);
    const authHeader = (user && pass)
        ? `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
        : null;
    return { baseUrl, configured, authHeader };
}

function isEmbeddedExtractionConfigured() {
    return getWebdavConfig().configured;
}

function decodeXmlEntities(str) {
    return String(str || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

function parsePropfindXml(xml, requestUrl) {
    const entries = [];
    const reqParsed = new URL(requestUrl);
    const reqPathNorm = reqParsed.pathname.replace(/\/+$/, '');
    const responseRe = /<(?:[a-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?response>/gi;
    let m;
    while ((m = responseRe.exec(xml)) !== null) {
        const block = m[1];
        const hrefMatch = block.match(/<(?:[a-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?href>/i);
        if (!hrefMatch) continue;
        const rawHref = decodeXmlEntities(hrefMatch[1].trim());
        let resolved;
        try {
            resolved = new URL(rawHref, reqParsed.origin);
        } catch (_) {
            continue;
        }
        const entryPathNorm = resolved.pathname.replace(/\/+$/, '');
        if (entryPathNorm === reqPathNorm) continue;

        const isCollection = /<(?:[a-z0-9_-]+:)?collection\s*\/?>/i.test(block) || rawHref.endsWith('/');
        let decodedName = '';
        try {
            const parts = entryPathNorm.split('/').filter(Boolean);
            decodedName = decodeURIComponent(parts[parts.length - 1] || '');
        } catch (_) {
            decodedName = entryPathNorm.split('/').pop() || '';
        }
        const lmMatch = block.match(/<(?:[a-z0-9_-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?getlastmodified>/i);
        const mtime = lmMatch ? Date.parse(lmMatch[1].trim()) : NaN;
        entries.push({ url: resolved.toString(), name: decodedName, isDir: isCollection, mtime: Number.isFinite(mtime) ? mtime : 0 });
    }
    return entries;
}

function normalizeMatchStr(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/\.[a-z0-9]{2,4}$/i, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function extractSeTag(str) {
    const m = String(str || '').match(/s(\d{1,2})e(\d{1,3})|(\d{1,2})x(\d{1,3})/i);
    if (!m) return null;
    return { s: parseInt(m[1] || m[3], 10), e: parseInt(m[2] || m[4], 10) };
}

function scoreWebdavCandidate(entryName, targetFilename, opts = {}) {
    if (!opts.allowDir && !VIDEO_EXT_RE.test(entryName)) return 0;
    const eLower = entryName.toLowerCase();
    const tLower = String(targetFilename || '').trim().toLowerCase();
    if (tLower && eLower === tLower) return 1000;

    const eNorm = normalizeMatchStr(entryName);
    const tNorm = normalizeMatchStr(targetFilename);
    if (tNorm && eNorm === tNorm) return 900;

    const wantedS = parseInt(opts.season, 10) || 0;
    const wantedE = parseInt(opts.episode, 10) || 0;
    const targetSe = extractSeTag(targetFilename) || (wantedS > 0 && wantedE > 0 ? { s: wantedS, e: wantedE } : null);
    const entrySe = extractSeTag(entryName);
    if (targetSe && (!entrySe || entrySe.s !== targetSe.s || entrySe.e !== targetSe.e)) return 0;

    const stopWords = new Set(['1080p', '1080i', '2160p', '720p', '4k', 'web', 'dl', 'webrip', 'amzn', 'nf', 'h264', 'h', '264', 'x264', 'x265', 'hevc', 'ddp5', '1', 'ddp', 'aac', 'mkv', 'mp4']);
    const tTokens = new Set(tNorm.split(' ').filter(w => w.length >= 2 && !stopWords.has(w)));
    const eTokens = new Set(eNorm.split(' ').filter(w => w.length >= 2 && !stopWords.has(w)));
    if (tTokens.size === 0 || eTokens.size === 0) return targetSe ? 300 : 0;

    let overlap = 0;
    for (const tok of tTokens) if (eTokens.has(tok)) overlap++;
    const ratio = overlap / Math.min(tTokens.size, eTokens.size);
    if (targetSe && ratio >= 0.4) return Math.round(500 + ratio * 300 + overlap * 15);
    if (!targetSe && ratio >= 0.7) return Math.round(400 + ratio * 350);
    return 0;
}

function httpPropfind(targetUrl, headers, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const mod = parsed.protocol === 'https:' ? https : http;
        const req = mod.request({
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'PROPFIND',
            headers,
            timeout: timeoutMs
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('timeout', () => req.destroy(new Error('WebDAV PROPFIND timeout')));
        req.on('error', reject);
        req.end();
    });
}

async function propfindDir(url, authHeader) {
    const targetUrl = url.endsWith('/') ? url : `${url}/`;
    const headers = { Depth: '1' };
    if (authHeader) headers.Authorization = authHeader;
    const res = await httpPropfind(targetUrl, headers, 12000);
    if (res.status === 401 || res.status === 403) {
        throw new Error(`WebDAV authentication failed (HTTP ${res.status})`);
    }
    if ((res.status < 200 || res.status >= 300) && res.status !== 207) {
        throw new Error(`WebDAV PROPFIND HTTP ${res.status}`);
    }
    return parsePropfindXml(res.body, targetUrl);
}

async function findBestVideoInDir(dirUrl, targetFilename, opts, authHeader, maxDepth = 2) {
    const queue = [{ url: dirUrl, depth: 0 }];
    const visited = new Set();
    let best = null;
    while (queue.length > 0 && visited.size < 20) {
        const cur = queue.shift();
        if (visited.has(cur.url)) continue;
        visited.add(cur.url);
        let entries;
        try {
            entries = await propfindDir(cur.url, authHeader);
        } catch (_) {
            continue;
        }
        for (const entry of entries) {
            if (entry.isDir) {
                if (cur.depth < maxDepth) queue.push({ url: entry.url, depth: cur.depth + 1 });
            } else if (VIDEO_EXT_RE.test(entry.name)) {
                const score = scoreWebdavCandidate(entry.name, targetFilename, opts) || 100;
                if (!best || score > best.score) {
                    best = { ...entry, score };
                    if (score >= 1000) return best;
                }
            }
        }
    }
    return best;
}

async function findWebdavFileByFilename(targetFilename, opts = {}) {
    const { baseUrl, configured, authHeader } = getWebdavConfig();
    if (!configured) throw new Error('WebDAV credentials not configured');

    // Fast path: AIOStreams Usenet content directory (/webdav/usenet/content/)
    // Lists release folders directly so we only descend into the top-3 matching folders (~50ms total).
    const fastRoots = [`${baseUrl}/usenet/content/`, `${baseUrl}/`];
    for (const rootUrl of fastRoots) {
        let entries;
        try {
            entries = await propfindDir(rootUrl, authHeader);
        } catch (err) {
            if (rootUrl === `${baseUrl}/`) throw err;
            continue;
        }

        let bestFile = null;
        const rankedDirs = [];
        for (const entry of entries) {
            if (entry.isDir) {
                if (/\/(by-id|audio|software)\/?$/i.test(entry.url)) continue;
                const dScore = scoreWebdavCandidate(entry.name, targetFilename, { ...opts, allowDir: true });
                if (dScore > 0) rankedDirs.push({ ...entry, score: dScore });
            } else {
                const fScore = scoreWebdavCandidate(entry.name, targetFilename, opts);
                if (fScore > 0 && (!bestFile || fScore > bestFile.score)) {
                    bestFile = { ...entry, score: fScore };
                    if (fScore >= 1000) return bestFile;
                }
            }
        }

        rankedDirs.sort((a, b) => b.score - a.score);
        for (const dir of rankedDirs.slice(0, 3)) {
            const found = await findBestVideoInDir(dir.url, targetFilename, opts, authHeader, 2);
            if (found) {
                const combinedScore = Math.max(found.score, dir.score);
                if (!bestFile || combinedScore > bestFile.score) {
                    bestFile = { ...found, score: combinedScore };
                    if (bestFile.score >= 900) return bestFile;
                }
            }
        }
        if (bestFile) return bestFile;
    }
    return null;
}

function buildFfmpegHeaders(authHeader) {
    return authHeader ? `Authorization: ${authHeader}\r\n` : null;
}

function parseFrameRate(rateStr) {
    if (!rateStr || typeof rateStr !== 'string') return 0;
    const parts = rateStr.split('/');
    if (parts.length === 2) {
        const n = parseFloat(parts[0]), d = parseFloat(parts[1]);
        if (Number.isFinite(n) && Number.isFinite(d) && d > 0 && n > 0) return n / d;
    }
    const v = parseFloat(rateStr);
    return Number.isFinite(v) && v > 0 ? v : 0;
}

async function probeEmbeddedSubtitleTracks(fileUrl, authHeader) {
    const args = ['-v', 'error'];
    const hdr = buildFfmpegHeaders(authHeader);
    if (hdr) args.push('-headers', hdr);
    args.push(
        '-show_entries',
        'format=duration:stream=index,codec_type,codec_name,avg_frame_rate,r_frame_rate:stream_tags=language,title:stream_disposition=forced,hearing_impaired',
        '-of', 'json',
        fileUrl
    );

    const { stdout } = await execFileAsync('ffprobe', args, { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    const parsed = JSON.parse(stdout || '{}');
    const allStreams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const durationSec = parseFloat(parsed.format && parsed.format.duration) || 0;
    const videoStream = allStreams.find(st => st.codec_type === 'video');
    const videoFps = videoStream ? (parseFrameRate(videoStream.avg_frame_rate) || parseFrameRate(videoStream.r_frame_rate)) : 0;
    const streams = allStreams.filter(st => st.codec_type === 'subtitle');

    const allSubStreams = streams.map((st, ord) => {
        const codec = String(st.codec_name || '').toLowerCase();
        const lang = String((st.tags && (st.tags.language || st.tags.LANGUAGE)) || 'und').toLowerCase();
        const title = String((st.tags && (st.tags.title || st.tags.TITLE)) || '');
        const disp = st.disposition || {};
        const isForced = Boolean(disp.forced) || /\bforced\b/i.test(title);
        const isSignsTrack = isForced || /\b(?:signs?|songs?\s*&\s*signs?|signs?\s*&\s*songs?|on[- ]?screen)\b/i.test(title);
        const isSdh = Boolean(disp.hearing_impaired) || /\b(sdh|cc|hi)\b/i.test(title);
        const isBitmap = BITMAP_SUB_CODECS.has(codec) || /^(?:hdmv_pgs_subtitle|pgssub|dvd_subtitle|vobsub)$/i.test(codec);
        const isText = !isBitmap && (TEXT_SUB_CODECS.has(codec) || /text|srt|sub|vtt|ass|ssa/i.test(codec));
        return { index: st.index, ord, codec, lang, title, isForced, isSignsTrack, isSdh, isText, isBitmap };
    });
    const textStreams = allSubStreams.filter(s => s.isText);
    const bitmapStreams = allSubStreams.filter(s => s.isBitmap);

    const scoreTrack = (t, targetLang) => {
        let s = 0;
        const langMatch = targetLang === 'ara'
            ? (t.lang === 'ara' || t.lang === 'ar' || /arab/i.test(t.title))
            : (t.lang === 'eng' || t.lang === 'en' || /eng/i.test(t.title));
        if (langMatch) s += 100;
        else if (targetLang === 'eng' && (t.lang === 'und' || !t.lang)) s += 30;
        else return -1;
        if (!t.isForced) s += 20;
        if (!t.isSdh) s += 10;
        if (t.codec === 'subrip' || t.codec === 'srt') s += 8;
        else if (t.codec === 'webvtt' || t.codec === 'ass' || t.codec === 'ssa') s += 4;
        return s;
    };

    const pickBest = (targetLang) => {
        let best = null, bestScore = -1;
        for (const t of textStreams) {
            const sc = scoreTrack(t, targetLang);
            if (sc > bestScore) { bestScore = sc; best = t; }
        }
        return best;
    };

    // Priority list for timing reference extraction: never pick a forced track if any full dialogue track exists.
    const syncScore = (t) => {
        let s = t.isForced ? 0 : 1000;
        const isEng = t.lang === 'eng' || t.lang === 'en' || /eng/i.test(t.title);
        const isAra = t.lang === 'ara' || t.lang === 'ar' || /arab/i.test(t.title);
        if (isEng) s += 300;
        else if (isAra) s += 200;
        else if (t.lang === 'und' || !t.lang) s += 100;
        else s += 50;
        if (!t.isSdh) s += 20;
        if (t.codec === 'subrip' || t.codec === 'srt') s += 10;
        else if (t.codec === 'webvtt' || t.codec === 'ass' || t.codec === 'ssa') s += 5;
        return s;
    };
    const syncTracks = textStreams.slice().sort((a, b) => syncScore(b) - syncScore(a));

    const bitmapSyncScore = (t) => {
        let s = t.isForced ? 0 : 1000;
        if (!t.isSdh) s += 120;
        if (/^(?:eng|en|ara|ar)$/i.test(t.lang) || /\b(eng|arab)\b/i.test(t.title)) s += 100;
        else if (/^(?:spa|es|fre|fra|fr|ger|deu|de|ita|it|por|pt|dut|nld|nl)$/i.test(t.lang)) s += 60;
        else if (t.lang === 'und' || !t.lang) s += 40;
        else s += 20;
        if (/pgs/i.test(t.codec)) s += 10;
        return s;
    };
    const bitmapSyncTracks = bitmapStreams.slice().sort((a, b) => {
        const diff = bitmapSyncScore(b) - bitmapSyncScore(a);
        return diff !== 0 ? diff : (a.ord - b.ord);
    });

    const pickBestForced = (targetLang) => {
        let best = null, bestScore = -1;
        for (const t of textStreams) {
            if (!t.isSignsTrack) continue;
            const langMatch = targetLang === 'ara'
                ? (t.lang === 'ara' || t.lang === 'ar' || /arab/i.test(t.title))
                : (t.lang === 'eng' || t.lang === 'en' || /eng/i.test(t.title));
            let s = 0;
            if (langMatch) s += 100;
            else if (targetLang === 'eng' && (t.lang === 'und' || !t.lang)) s += 30;
            else continue;
            if (!t.isSdh) s += 15;
            if (t.codec === 'subrip' || t.codec === 'srt') s += 8;
            else if (t.codec === 'ass' || t.codec === 'ssa' || t.codec === 'webvtt') s += 5;
            if (s > bestScore) { bestScore = s; best = t; }
        }
        return best;
    };

    return {
        allCount: streams.length,
        textStreams,
        bitmapStreams,
        syncTracks,
        bitmapSyncTracks,
        bestArabic: pickBest('ara'),
        bestEnglish: pickBest('eng'),
        bestForcedArabic: pickBestForced('ara'),
        bestForcedEnglish: pickBestForced('eng'),
        durationSec,
        videoFps
    };
}

function sampleSubtitleWindow(fileUrl, authHeader, streamIndex, startSec, opts = {}) {
    const maxCues = opts.maxCues || 5;
    const maxSpanSec = opts.maxSpanSec || 25;
    const timeoutMs = opts.timeoutMs || 8000;
    const signal = opts.signal || null;

    return new Promise((resolve) => {
        if (signal && signal.aborted) return resolve('');
        const args = ['-nostdin', '-v', 'error', '-probesize', '2000000', '-analyzeduration', '1000000'];
        const hdr = buildFfmpegHeaders(authHeader);
        if (hdr) args.push('-headers', hdr);
        args.push(
            '-ss', String(Math.max(0, Math.floor(startSec))),
            '-t', String(Math.max(10, Math.min(30, Math.floor(maxSpanSec)))),
            '-i', fileUrl,
            '-copyts',
            '-vn', '-an',
            '-map', `0:${streamIndex}`,
            '-c:s', 'srt',
            '-f', 'srt',
            'pipe:1'
        );

        const cp = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
        let buf = '';
        let done = false;

        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            try { cp.kill('SIGKILL'); } catch (_) {}
            resolve(buf);
        };
        const onAbort = () => finish();
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(finish, timeoutMs);

        cp.stdout.on('data', (chunk) => {
            if (done) return;
            buf += chunk.toString('utf8');
            if (buf.length > 256 * 1024) { finish(); return; }
            const matches = buf.match(/(\d\d:\d\d:\d\d,\d\d\d)\s*-->/g);
            if (matches && matches.length >= maxCues + 1) {
                finish();
                return;
            }
            if (matches && matches.length > 0) {
                const last = matches[matches.length - 1];
                const m = last.match(/(\d\d):(\d\d):(\d\d)/);
                if (m) {
                    const sec = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
                    if (sec >= startSec + maxSpanSec) finish();
                }
            }
        });

        cp.on('close', finish);
        cp.on('error', finish);
    });
}

/**
 * Lightweight sparse MKV subtitle sampler using HTTP Range seek (-ss before -i).
 * Reads short windows in parallel (~2-3.5s total) instead of downloading the entire MKV.
 */
async function extractSparseTrackAsSrt(fileUrl, authHeader, streamIndex, durationSec, opts = {}) {
    const dur = Number(durationSec) || 0;
    const signal = opts.signal || null;
    if (dur < 120) {
        // Very short clip: single capped window from start
        const raw = await sampleSubtitleWindow(fileUrl, authHeader, streamIndex, 0, {
            maxCues: 24, maxSpanSec: 120, timeoutMs: 12000, signal
        });
        return normalizeSubtitleText(raw);
    }

    const baseFractions = dur >= 500 ? [0.08, 0.28, 0.50, 0.72, 0.90] : [0.15, 0.48, 0.78];
    const windowOpts = {
        maxCues: opts.maxCuesPerWindow || 10,
        maxSpanSec: opts.maxSpanSec || 35,
        timeoutMs: opts.windowTimeoutMs || 6500,
        signal
    };

    const rawChunks = await Promise.all(
        baseFractions.map((frac) => {
            if (signal && signal.aborted) return '';
            const startS = Math.max(15, Math.min(Math.floor(dur - 45), Math.floor(dur * frac)));
            return sampleSubtitleWindow(fileUrl, authHeader, streamIndex, startS, windowOpts).catch(() => '');
        })
    );

    const chunks = [];
    let totalCueCount = 0;
    for (const raw of rawChunks) {
        if (raw) {
            chunks.push(raw);
            totalCueCount += (raw.match(/-->/g) || []).length;
        }
    }

    // Grab 1 short fallback window if < 12 cues were found across the parallel batch
    if (totalCueCount < 12 && dur >= 500 && !(signal && signal.aborted)) {
        const startS = Math.floor(dur * 0.38);
        const raw = await sampleSubtitleWindow(fileUrl, authHeader, streamIndex, startS, windowOpts).catch(() => '');
        if (raw) chunks.push(raw);
    }

    return normalizeSubtitleText(chunks.join('\n\n'));
}

/**
 * Sample bitmap subtitle (PGS / VobSub) packet timestamps from one seek window (zero OCR).
 */
function sampleBitmapWindow(fileUrl, authHeader, streamIndex, codec, startSec, opts = {}) {
    const spanSec = Math.max(15, Math.min(60, Math.floor(opts.spanSec || 35)));
    const timeoutMs = opts.timeoutMs || 7500;
    const signal = opts.signal || null;
    const isPgs = /pgs/i.test(String(codec || ''));
    const minSize = isPgs ? 100 : 32;

    return new Promise((resolve) => {
        if (signal && signal.aborted) return resolve([]);
        const args = ['-v', 'error', '-probesize', '2000000', '-analyzeduration', '1000000'];
        const hdr = buildFfmpegHeaders(authHeader);
        if (hdr) args.push('-headers', hdr);
        args.push(
            '-read_intervals', `${Math.max(0, Math.floor(startSec))}%+${spanSec}`,
            '-select_streams', String(streamIndex),
            '-show_entries', 'packet=pts_time,duration_time,size',
            '-of', 'json',
            fileUrl
        );

        let done = false;
        let cp = null;
        const finish = (out) => {
            if (done) return;
            done = true;
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve(out);
        };
        const onAbort = () => {
            try { if (cp) cp.kill('SIGKILL'); } catch (_) {}
            finish([]);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        cp = execFile('ffprobe', args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
            if (done) return;
            if (err && !stdout) return finish([]);
            try {
                const parsed = JSON.parse(stdout || '{}');
                const rawPkts = Array.isArray(parsed.packets) ? parsed.packets : [];
                const pkts = rawPkts
                    .map(p => ({
                        ms: Math.round(parseFloat(p.pts_time) * 1000),
                        durMs: Math.round((parseFloat(p.duration_time) || 0) * 1000),
                        sz: parseInt(p.size, 10) || 0
                    }))
                    .filter(p => Number.isFinite(p.ms) && p.ms >= 0);

                const ivs = [];
                let lastStart = -1000;
                for (let i = 0; i < pkts.length; i++) {
                    if (pkts[i].sz <= minSize) continue;
                    const start = pkts[i].ms;
                    if (start - lastStart < 300) continue;
                    let end = start + 2000;
                    if (isPgs) {
                        const next = pkts[i + 1];
                        if (next && next.ms > start && next.ms - start <= 8000) end = next.ms;
                    } else if (pkts[i].durMs >= 100 && pkts[i].durMs <= 10000) {
                        end = start + pkts[i].durMs;
                    }
                    ivs.push([start, end]);
                    lastStart = start;
                }
                finish(ivs);
            } catch (_) {
                finish([]);
            }
        });
    });
}

/**
 * Lightweight sparse MKV bitmap (PGS / VobSub) timestamp sampler using ffprobe packet timestamps.
 */
async function extractSparseBitmapTrackIntervals(fileUrl, authHeader, track, durationSec, opts = {}) {
    if (!track || !Number.isInteger(track.index)) return [];
    const dur = Number(durationSec) || 0;
    const signal = opts.signal || null;
    if (dur < 120) {
        return sampleBitmapWindow(fileUrl, authHeader, track.index, track.codec, 0, {
            spanSec: 120, timeoutMs: 9000, signal
        });
    }

    const isLongMovie = dur >= 3600;
    const primaryFracs = isLongMovie ? [0.18, 0.42, 0.61] : [0.10, 0.28, 0.50, 0.72, 0.88];
    const primarySpan = opts.spanSec || (isLongMovie ? 40 : 30);
    const primaryTimeout = opts.windowTimeoutMs || (isLongMovie ? 11500 : 8000);
    const collectWindows = async (fracs, timeoutMs, spanOverride) => {
        const batches = await Promise.all(fracs.map((frac) => {
            if (signal && signal.aborted) return [];
            const startS = Math.max(15, Math.min(Math.floor(dur - 45), Math.floor(dur * frac)));
            return sampleBitmapWindow(fileUrl, authHeader, track.index, track.codec, startS, {
                spanSec: spanOverride || primarySpan, timeoutMs, signal
            }).catch(() => []);
        }));
        return batches.flat();
    };

    const dedupeSort = (arr) => {
        const sorted = arr.slice().sort((a, b) => a[0] - b[0]);
        const out = [];
        let lastStart = -1000;
        for (const iv of sorted) {
            if (!Array.isArray(iv) || iv[0] - lastStart < 250) continue;
            out.push(iv);
            lastStart = iv[0];
        }
        return out;
    };

    let merged = dedupeSort(await collectWindows(primaryFracs, primaryTimeout));
    if (merged.length < 12 && !(signal && signal.aborted)) {
        const extra = await collectWindows(isLongMovie ? [0.28, 0.72] : [0.18, 0.66], isLongMovie ? 7500 : 5500);
        merged = dedupeSort([...merged, ...extra]);
    }
    return merged;
}

async function extractTrackAsSrt(fileUrl, authHeader, streamIndex) {
    const args = ['-nostdin', '-v', 'error'];
    const hdr = buildFfmpegHeaders(authHeader);
    if (hdr) args.push('-headers', hdr);
    args.push('-i', fileUrl, '-map', `0:${streamIndex}`, '-c:s', 'srt', '-f', 'srt', 'pipe:1');
    const { stdout } = await execFileAsync('ffmpeg', args, { timeout: 15 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
    return normalizeSubtitleText(stdout);
}

async function extractForcedSignsAsSrt(fileUrl, authHeader, streamIndex, opts = {}) {
    const args = ['-nostdin', '-v', 'error'];
    const hdr = buildFfmpegHeaders(authHeader);
    if (hdr) args.push('-headers', hdr);
    args.push('-i', fileUrl, '-vn', '-an', '-map', `0:${streamIndex}`, '-c:s', 'srt', '-f', 'srt', 'pipe:1');
    const { stdout } = await execFileAsync('ffmpeg', args, {
        timeout: opts.timeoutMs || 25000,
        maxBuffer: 4 * 1024 * 1024
    });
    return normalizeSubtitleText(stdout);
}

function recordJobHistory(key, job) {
    jobHistory.set(key, { ...job });
    if (jobHistory.size > MAX_HISTORY) {
        jobHistory.delete(jobHistory.keys().next().value);
    }
}

function getExtractionJob(imdbId, season = 0, episode = 0) {
    const key = makeJobKey(imdbId, season, episode);
    return activeJobs.get(key) || jobHistory.get(key) || null;
}

function getExtractionStatusSummary() {
    const { configured, baseUrl } = getWebdavConfig();
    return {
        webdavConfigured: configured,
        webdavBaseUrl: baseUrl,
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
        activeJobs: Array.from(activeJobs.values()),
        recentJobs: Array.from(jobHistory.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 20)
    };
}

function triggerEmbeddedExtraction({ imdbId, season = 0, episode = 0, filename = '', geminiApiKey = null, force = false, forceAudio = false }) {
    const normImdb = normalizeImdbId(imdbId);
    if (!normImdb || !isEmbeddedExtractionConfigured()) return null;

    const s = Math.max(0, parseInt(season, 10) || 0);
    const e = Math.max(0, parseInt(episode, 10) || 0);
    const key = makeJobKey(normImdb, s, e);

    if (activeJobs.has(key)) return activeJobs.get(key);
    const prev = jobHistory.get(key);
    if (!force && prev && prev.status === 'error' && (Date.now() - prev.updatedAt) < FAILED_RETRY_COOLDOWN_MS) {
        return prev;
    }

    const job = {
        key, imdbId: normImdb, season: s, episode: e,
        filename: String(filename || ''),
        status: 'searching_webdav',
        stageLabel: 'جاري البحث عن الملف في مكتبة الفيديو...',
        startedAt: Date.now(), updatedAt: Date.now(),
        error: null, result: null
    };
    activeJobs.set(key, job);

    const setStage = (status, stageLabel) => {
        job.status = status;
        job.stageLabel = stageLabel;
        job.updatedAt = Date.now();
    };

    const run = async () => {
        const { authHeader } = getWebdavConfig();
        try {
            log('info', `[embedded] start ${key} file="${filename}"`);
            let matchedFile = null;
            for (let attempt = 0; attempt < WEBDAV_RETRY_DELAYS_MS.length; attempt++) {
                const delay = WEBDAV_RETRY_DELAYS_MS[attempt];
                if (delay > 0) {
                    setStage('searching_webdav', `في انتظار جاهزية ملف الفيديو على WebDAV (محاولة ${attempt + 1}/${WEBDAV_RETRY_DELAYS_MS.length})...`);
                    await new Promise(r => setTimeout(r, delay));
                }
                matchedFile = await findWebdavFileByFilename(filename, { imdbId: normImdb, season: s, episode: e });
                if (matchedFile) break;
            }
            if (!matchedFile) throw new Error(`No matching video file found on WebDAV for "${filename || key}"`);
            job.matchedFile = matchedFile.name;
            log('info', `[embedded] ${key} matched WebDAV file="${matchedFile.name}" (score=${matchedFile.score})`);

            setStage('probing', 'جاري فحص مسارات الترجمة المدمجة داخل الفيديو...');
            const probe = await probeEmbeddedSubtitleTracks(matchedFile.url, authHeader);
            let useAudioFallback = Boolean(forceAudio) || (!probe.bestArabic && !probe.bestEnglish);

            const savedTracks = [];
            let rawAr = null;
            let rawEn = null;

            if (probe.bestArabic) {
                setStage('extracting', 'جاري استخراج الترجمة العربية المدمجة...');
                rawAr = cleanSubtitleAds(await extractTrackAsSrt(matchedFile.url, authHeader, probe.bestArabic.index), 'srt');
            }
            if (probe.bestEnglish) {
                setStage('extracting', 'جاري استخراج الترجمة الإنجليزية المدمجة...');
                rawEn = cleanSubtitleAds(await extractTrackAsSrt(matchedFile.url, authHeader, probe.bestEnglish.index), 'srt');
            }

            let offsetMs = 0;
            if (!useAudioFallback && AUTO_OFFSET && (rawEn || rawAr)) {
                setStage('syncing', 'جاري فحص مزامنة الترجمة مع صوت الفيديو...');
                try {
                    const det = await detectAudioOffset({ fileUrl: matchedFile.url, authHeader, srtContent: rawEn || rawAr });
                    if (det) {
                        job.audioOffset = det;
                        if (det.corrupted || det.variableLag) {
                            log('warn', `[embedded] ${key} switching to direct audio transcription (corrupted=${!!det.corrupted}, variableLag=${!!det.variableLag})`);
                            useAudioFallback = true;
                            rawEn = null;
                            rawAr = null;
                        } else {
                            offsetMs = det.offsetMs || 0;
                        }
                    }
                } catch (err) {
                    log('warn', `[embedded] ${key} audio offset check failed: ${err.message}`);
                }
            }
            if (!useAudioFallback && offsetMs) {
                log('info', `[embedded] ${key} applying auto audio offset ${offsetMs}ms`);
                if (rawAr) rawAr = shiftSrtClamped(rawAr, offsetMs);
                if (rawEn) rawEn = shiftSrtClamped(rawEn, offsetMs);
            }

            if (useAudioFallback) {
                const activeKey = geminiApiKey || process.env.GEMINI_API_KEY;
                const aud = await transcribeAndTranslateFromAudio({
                    fileUrl: matchedFile.url,
                    authHeader,
                    apiKey: activeKey,
                    contextTitle: matchedFile.name,
                    onProgress: (msg) => setStage('transcribing_audio', msg)
                });
                rawEn = cleanSubtitleAds(aud.enSrt, 'srt');
                rawAr = cleanSubtitleAds(aud.arSrt, 'srt');
            }

            const activeGeminiKey = geminiApiKey || process.env.GEMINI_API_KEY || null;
            const forcedTrack = probe.bestForcedArabic || probe.bestForcedEnglish;
            const mainIdx = rawAr && probe.bestArabic ? probe.bestArabic.index : (probe.bestEnglish ? probe.bestEnglish.index : -1);
            let forcedSignsCache = null;
            const tryMergeForcedSigns = async (arText) => {
                if (!forcedTrack || forcedTrack.index === mainIdx) return arText;
                try {
                    if (!forcedSignsCache) {
                        const rawSigns = await extractForcedSignsAsSrt(matchedFile.url, authHeader, forcedTrack.index, { timeoutMs: 20000 });
                        forcedSignsCache = cleanSubtitleAds(rawSigns, 'srt');
                    }
                    if (!forcedSignsCache) return arText;
                    const { mergeOnScreenSignsIntoArabic } = require('./aiTranslator');
                    const merged = await mergeOnScreenSignsIntoArabic({
                        arabicContent: arText,
                        signsSrt: forcedSignsCache,
                        signsLang: probe.bestForcedArabic ? 'ara' : 'eng',
                        format: 'srt',
                        apiKey: activeGeminiKey,
                        contextTitle: matchedFile.name,
                        signsCacheKey: `embedded:${key}`
                    });
                    return (merged && merged.content) ? merged.content : arText;
                } catch (_) {
                    return arText;
                }
            };

            if (rawAr) {
                const arWithSigns = await tryMergeForcedSigns(rawAr);
                savedTracks.push(await saveCustomSubtitle({
                    imdbId: normImdb, season: s, episode: e, lang: 'ara',
                    releaseName: matchedFile.name, source: useAudioFallback ? 'embedded-ai' : 'embedded', content: fixArabicSubtitle(arWithSigns)
                }));
            }
            const cleanedEng = rawEn;
            if (cleanedEng) {
                savedTracks.push(await saveCustomSubtitle({
                    imdbId: normImdb, season: s, episode: e, lang: 'eng',
                    releaseName: matchedFile.name, source: 'embedded', content: cleanedEng
                }));
                try {
                    const intervals = extractCueIntervals(cleanedEng, 'srt');
                    if (intervals.length >= 12) {
                        await saveReferenceStarts(`embedded:${key}`, intervals, 'eng', matchedFile.name);
                    }
                } catch (_) { /* optional */ }
            }

            if (!rawAr && cleanedEng && activeGeminiKey) {
                setStage('translating', 'جاري ترجمة النص إلى العربية عبر Gemini AI...');
                const hash8 = crypto.createHash('sha256').update(cleanedEng).digest('hex').slice(0, 8);
                const tr = await translateSubtitleWithGemini({
                    content: cleanedEng, format: 'srt',
                    sourceUrl: `embedded:${key}:${hash8}`, targetLang: 'ara',
                    apiKey: activeGeminiKey, contextTitle: matchedFile.name,
                    imdbId: normImdb, season: s, episode: e
                });
                const arWithSigns = await tryMergeForcedSigns(cleanSubtitleAds(tr.content, 'srt'));
                const cleanTranslated = fixArabicSubtitle(arWithSigns);
                savedTracks.push(await saveCustomSubtitle({
                    imdbId: normImdb, season: s, episode: e, lang: 'ara',
                    releaseName: matchedFile.name, source: 'embedded-ai', content: cleanTranslated
                }));
            }

            job.status = 'done';
            job.stageLabel = 'تم الاستخراج والترجمة بنجاح';
            job.updatedAt = Date.now();
            job.elapsedMs = job.updatedAt - job.startedAt;
            job.result = { matchedFile: matchedFile.name, savedTracks };
            log('info', `[embedded] done ${key} in ${Math.round(job.elapsedMs / 1000)}s (${savedTracks.length} tracks saved)`);
        } catch (err) {
            job.status = 'error';
            job.error = err.message;
            job.stageLabel = `فشل الاستخراج: ${err.message}`;
            job.updatedAt = Date.now();
            job.elapsedMs = job.updatedAt - job.startedAt;
            log('warn', `[embedded] failed ${key}: ${err.message}`);
        } finally {
            activeJobs.delete(key);
            recordJobHistory(key, job);
        }
    };

    setImmediate(run);
    return job;
}

module.exports = {
    normalizeImdbId, parseContentSpec, normalizeSubtitleText,
    saveCustomSubtitle, getCustomSubtitles, getCustomSubtitleById,
    getCustomSubtitleByEpisodeLang, deleteCustomSubtitle, listRecentCustomSubtitles,
    isEmbeddedExtractionConfigured, findWebdavFileByFilename, getWebdavConfig, propfindDir,
    probeEmbeddedSubtitleTracks, extractTrackAsSrt, extractForcedSignsAsSrt, extractSparseTrackAsSrt, extractSparseBitmapTrackIntervals,
    triggerEmbeddedExtraction, getExtractionJob, getExtractionStatusSummary
};
