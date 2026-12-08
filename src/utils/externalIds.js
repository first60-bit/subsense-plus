'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const { log } = require('../utils');

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MEM_MAX = 2000;
const FETCH_TIMEOUT_MS = 4000;
const MOVIE_META_TIMEOUT_MS = 2200;

const memCache = new Map();       // "tmdb:movie:550" | "tvdb:series:81189" -> { imdbId, ts }
const movieMetaCache = new Map(); // "tt0137523" -> { name, year, ts }

let extDb = null;
function getDb() {
    if (extDb) return extDb;
    try {
        const dbPath = path.join(process.env.DATA_DIR || '/app/data', 'subsense-meta.db');
        extDb = new DatabaseSync(dbPath);
        extDb.exec('CREATE TABLE IF NOT EXISTS external_id_map (ext_key TEXT PRIMARY KEY, imdb_id TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    } catch (_) {
        extDb = null;
    }
    return extDb;
}

function getCachedImdb(extKey) {
    const now = Date.now();
    const hit = memCache.get(extKey);
    if (hit && now - hit.ts < CACHE_TTL_MS) return hit.imdbId;

    const db = getDb();
    if (db) {
        try {
            const row = db.prepare('SELECT imdb_id, updated_at FROM external_id_map WHERE ext_key = ?').get(extKey);
            if (row && row.imdb_id && now - Number(row.updated_at || 0) < CACHE_TTL_MS) {
                setMem(extKey, row.imdb_id);
                return row.imdb_id;
            }
        } catch (_) {}
    }
    return null;
}

function setMem(extKey, imdbId) {
    if (memCache.size >= MEM_MAX && !memCache.has(extKey)) {
        memCache.delete(memCache.keys().next().value);
    }
    memCache.delete(extKey);
    memCache.set(extKey, { imdbId, ts: Date.now() });
}

function saveCachedImdb(extKey, imdbId) {
    setMem(extKey, imdbId);
    const db = getDb();
    if (db) {
        try {
            db.prepare('INSERT OR REPLACE INTO external_id_map (ext_key, imdb_id, updated_at) VALUES (?, ?, ?)').run(extKey, imdbId, Date.now());
        } catch (_) {}
    }
}

async function fetchImdbFromTmdb(tmdbId, mediaType) {
    const urls = [
        `https://94c8cb9f702d-tmdb-addon.baby-beamup.club/meta/${mediaType}/tmdb:${tmdbId}.json`,
        `https://v3-cinemeta.strem.io/meta/${mediaType}/tmdb:${tmdbId}.json`
    ];
    for (const url of urls) {
        try {
            const res = await fetch(url, {
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                headers: { 'User-Agent': 'SubSense-Stremio/4.2' }
            });
            if (!res.ok) continue;
            const data = await res.json();
            const imdb = String(data?.meta?.imdb_id || '').trim();
            if (/^tt\d{5,}$/.test(imdb)) return imdb;
        } catch (_) {}
    }
    return null;
}

async function fetchImdbFromTvdb(tvdbId) {
    try {
        const res = await fetch(`https://api.tvmaze.com/lookup/shows?thetvdb=${encodeURIComponent(tvdbId)}`, {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            headers: { 'User-Agent': 'SubSense-Stremio/4.2' }
        });
        if (!res.ok) return null;
        const data = await res.json();
        const imdb = String(data?.externals?.imdb || '').trim();
        if (/^tt\d{5,}$/.test(imdb)) return imdb;
    } catch (_) {}
    return null;
}

/**
 * Resolve tmdb:<id>[:season:episode] or tvdb:<id>[:season:episode] to { imdbId, type, season, episode }.
 */
async function resolveExternalId(rawId, typeHint = null) {
    const str = String(rawId || '').trim();
    const parts = str.split(':');
    const prefix = (parts[0] || '').toLowerCase();
    const extId = parts[1] || '';
    if (!/^\d+$/.test(extId)) return null;

    const season = parts.length >= 3 && /^\d+$/.test(parts[2]) ? parseInt(parts[2], 10) : null;
    const episode = parts.length >= 4 && /^\d+$/.test(parts[3]) ? parseInt(parts[3], 10) : null;
    const mediaType = (season != null || typeHint === 'series') ? 'series' : 'movie';

    if (prefix === 'tmdb') {
        const extKey = `tmdb:${mediaType}:${extId}`;
        let imdbId = getCachedImdb(extKey);
        if (!imdbId) {
            imdbId = await fetchImdbFromTmdb(extId, mediaType);
            if (imdbId) saveCachedImdb(extKey, imdbId);
        }
        if (!imdbId) return null;
        log('debug', `[externalIds] ${str} -> ${imdbId} (${mediaType})`);
        return { imdbId, type: mediaType, season, episode };
    }

    if (prefix === 'tvdb') {
        const extKey = `tvdb:series:${extId}`;
        let imdbId = getCachedImdb(extKey);
        if (!imdbId) {
            imdbId = await fetchImdbFromTvdb(extId);
            if (imdbId) saveCachedImdb(extKey, imdbId);
        }
        if (!imdbId) return null;
        log('debug', `[externalIds] ${str} -> ${imdbId} (series)`);
        return { imdbId, type: 'series', season, episode };
    }

    return null;
}

/**
 * Resolve movie title & year from Cinemeta for title-based movie providers (cached in memory).
 */
async function resolveMovieTitleYear(imdbId) {
    if (!/^tt\d{5,}$/.test(String(imdbId || ''))) return null;
    const now = Date.now();
    const hit = movieMetaCache.get(imdbId);
    if (hit && now - hit.ts < CACHE_TTL_MS) return hit;

    try {
        const res = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`, {
            signal: AbortSignal.timeout(MOVIE_META_TIMEOUT_MS),
            headers: { 'User-Agent': 'SubSense-Stremio/4.2' }
        });
        if (!res.ok) return null;
        const data = await res.json();
        const name = String(data?.meta?.name || '').trim();
        if (!name) return null;
        const yearStr = String(data?.meta?.releaseInfo || data?.meta?.year || '').match(/\b(19\d{2}|20\d{2})\b/);
        const info = { name, year: yearStr ? yearStr[1] : null, ts: now };
        if (movieMetaCache.size >= MEM_MAX) {
            movieMetaCache.delete(movieMetaCache.keys().next().value);
        }
        movieMetaCache.set(imdbId, info);
        return info;
    } catch (_) {
        return null;
    }
}

module.exports = { resolveExternalId, resolveMovieTitleYear };
