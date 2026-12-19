'use strict';

const { log } = require('../utils');
const { safe: redisSafe } = require('../infra/redis');

const TMDB_BASE = 'https://api.themoviedb.org/3';
const FETCH_TIMEOUT_MS = 3500;
const MEM_CACHE_MAX = 500;
const MEM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_CACHE_TTL_MS = 10 * 60 * 1000;
const REDIS_PREFIX = 'ss:tmdbctx:';
const REDIS_TTL_S = 7 * 24 * 60 * 60;
const MAX_CAST = 15;
const MAX_OVERVIEW_CHARS = 380;
const MAX_EP_OVERVIEW_CHARS = 260;

const memCache = new Map(); // cacheKey -> { value, expiresAt }
const inFlight = new Map(); // cacheKey -> Promise<object|null>

const GENERIC_CHARACTERS = new Set([
    'self', 'himself', 'herself', 'themselves',
    'uncredited', 'narrator', 'various', 'unknown'
]);

function setMemCache(key, value, ttlMs) {
    if (memCache.size >= MEM_CACHE_MAX && !memCache.has(key)) {
        const oldest = memCache.keys().next().value;
        if (oldest !== undefined) memCache.delete(oldest);
    }
    memCache.delete(key);
    memCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function getMemCache(key) {
    const hit = memCache.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expiresAt) {
        memCache.delete(key);
        return undefined;
    }
    memCache.delete(key);
    memCache.set(key, hit);
    return hit.value;
}

function mapTmdbGender(code) {
    if (code === 1) return 'Female';
    if (code === 2) return 'Male';
    return null;
}

function cleanCharacterName(raw) {
    if (!raw) return '';
    let s = String(raw)
        .replace(/\((?:voice|uncredited|archive footage|credit only)[^)]*\)/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!s) return '';
    if (s.includes('/')) {
        s = s.split('/')[0].trim();
    }
    if (!s || GENERIC_CHARACTERS.has(s.toLowerCase())) return '';
    return s.length > 45 ? s.slice(0, 44).trim() + '…' : s;
}

function truncateText(str, maxLen) {
    const clean = String(str || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= maxLen) return clean;
    const cut = clean.slice(0, maxLen);
    const lastSpace = cut.lastIndexOf(' ');
    const base = lastSpace > Math.floor(maxLen * 0.6) ? cut.slice(0, lastSpace) : cut;
    return base.trim() + '…';
}

async function tmdbFetchJson(apiPath, params = {}, apiKey = '') {
    const key = String(apiKey || '').trim();
    if (!key) return null;

    const url = new URL(`${TMDB_BASE}${apiPath}`);
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') {
            url.searchParams.set(k, String(v));
        }
    }

    const headers = {
        Accept: 'application/json',
        'User-Agent': 'SubSense-Plus/4.2'
    };

    const isV4Token = key.startsWith('eyJ') && key.length > 60;
    if (isV4Token) {
        headers.Authorization = `Bearer ${key}`;
    } else {
        url.searchParams.set('api_key', key);
    }

    try {
        const res = await fetch(url.toString(), {
            headers,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!res.ok) return null;
        return await res.json();
    } catch (_) {
        return null;
    }
}

function extractCharacters(castList, { isAggregate = false, existing = [], seenNames = new Set() } = {}) {
    if (!Array.isArray(castList)) return existing;
    for (const person of castList) {
        if (existing.length >= MAX_CAST) break;
        if (!person) continue;
        const gender = mapTmdbGender(person.gender);
        if (!gender) continue;

        const rawChar = isAggregate
            ? (Array.isArray(person.roles) && person.roles[0] ? person.roles[0].character : person.character)
            : person.character;
        const charName = cleanCharacterName(rawChar);
        if (!charName) continue;

        const key = charName.toLowerCase();
        if (seenNames.has(key)) continue;
        seenNames.add(key);
        existing.push({ name: charName, gender });
    }
    return existing;
}

/**
 * Fetch plot overview and top 10-15 character genders from TMDB for an IMDb ID.
 * Uses a 2-tier (in-memory + Redis) cache and degrades gracefully to null on any error or missing key.
 */

const ANILIST_ENDPOINT = 'https://graphql.anilist.co';

function normAnimeTitle(s) {
    return String(s || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/g, ' ')
        .trim();
}

/**
 * Fetch main/supporting anime character genders from AniList GraphQL API.
 * Runs with a strict timeout and degrades gracefully to null on any error or miss.
 */
async function fetchAnilistAnimeCharacters({ title = '', originalTitle = '', year = null } = {}, timeoutMs = 2500) {
    const queries = [...new Set([title, originalTitle].map(t => String(t || '').trim()).filter(Boolean))];
    if (queries.length === 0) return null;

    const searchTitle = queries[0].slice(0, 140);
    const searchQuery = `query ($s: String) {
        Page(perPage: 10) {
            media(search: $s, type: ANIME) {
                id
                title { romaji english native }
                startDate { year }
            }
        }
    }`;

    try {
        const res = await fetch(ANILIST_ENDPOINT, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'User-Agent': 'SubSense-Plus/4.10'
            },
            body: JSON.stringify({ query: searchQuery, variables: { s: searchTitle } }),
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok) return null;
        const json = await res.json();
        const mediaList = json && json.data && json.data.Page && Array.isArray(json.data.Page.media)
            ? json.data.Page.media
            : [];
        if (mediaList.length === 0) return null;

        const targetNorms = new Set(queries.map(normAnimeTitle).filter(Boolean));
        const targetYear = year ? parseInt(year, 10) : null;

        let best = null;
        let bestScore = -1;
        for (const m of mediaList) {
            if (!m || !m.id) continue;
            const titles = [m.title && m.title.english, m.title && m.title.romaji, m.title && m.title.native]
                .map(normAnimeTitle)
                .filter(Boolean);
            let score = 0;
            if (titles.some(t => targetNorms.has(t))) score += 10;
            else if (titles.some(t => [...targetNorms].some(q => t.includes(q) || q.includes(t)))) score += 5;
            if (targetYear && m.startDate && m.startDate.year) {
                if (Math.abs(m.startDate.year - targetYear) <= 1) score += 3;
                else score -= 4;
            }
            if (score > bestScore) {
                bestScore = score;
                best = m;
            }
        }
        if (!best || bestScore <= 0) return null;

        const charQuery = `query ($id: Int) {
            Media(id: $id) {
                characters(sort: [ROLE, RELEVANCE], perPage: 25) {
                    edges {
                        role
                        node {
                            name { full }
                            gender
                        }
                    }
                }
            }
        }`;
        const charRes = await fetch(ANILIST_ENDPOINT, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'User-Agent': 'SubSense-Plus/4.10'
            },
            body: JSON.stringify({ query: charQuery, variables: { id: best.id } }),
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!charRes.ok) return null;
        const charJson = await charRes.json();
        const edges = charJson && charJson.data && charJson.data.Media && charJson.data.Media.characters
            && Array.isArray(charJson.data.Media.characters.edges)
            ? charJson.data.Media.characters.edges
            : [];

        const out = [];
        const seen = new Set();
        for (const edge of edges) {
            if (out.length >= MAX_CAST) break;
            const node = edge && edge.node;
            if (!node || !node.name || !node.name.full) continue;
            const gender = node.gender === 'Male' ? 'Male' : (node.gender === 'Female' ? 'Female' : null);
            if (!gender) continue;
            const cleanName = cleanCharacterName(node.name.full);
            if (!cleanName) continue;
            const key = cleanName.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ name: cleanName, gender });
        }
        return out.length > 0 ? out : null;
    } catch (_) {
        return null;
    }
}

async function fetchTmdbTranslationContext({ imdbId, season = 0, episode = 0, apiKey = null } = {}) {
    const key = String(apiKey || process.env.TMDB_API_KEY || '').trim();
    const normImdb = String(imdbId || '').trim().toLowerCase();
    if (!key || !/^tt\d{5,}$/.test(normImdb)) return null;

    const s = Math.max(0, parseInt(season, 10) || 0);
    const e = Math.max(0, parseInt(episode, 10) || 0);
    const cacheKey = (s > 0 && e > 0) ? `${normImdb}:s${s}e${e}` : normImdb;

    const memHit = getMemCache(cacheKey);
    if (memHit !== undefined) return memHit;

    const redisRaw = await redisSafe(r => r.get(REDIS_PREFIX + cacheKey));
    if (redisRaw) {
        try {
            const parsed = JSON.parse(redisRaw);
            if (parsed && typeof parsed === 'object') {
                setMemCache(cacheKey, parsed, MEM_CACHE_TTL_MS);
                return parsed;
            }
        } catch (_) { /* ignore corrupt cache entry */ }
    }

    if (inFlight.has(cacheKey)) {
        return inFlight.get(cacheKey);
    }

    const work = (async () => {
        try {
            const findData = await tmdbFetchJson(
                `/find/${encodeURIComponent(normImdb)}`,
                { external_source: 'imdb_id', language: 'en-US' },
                key
            );
            if (!findData) {
                setMemCache(cacheKey, null, MISS_CACHE_TTL_MS);
                return null;
            }

            const tvHit = Array.isArray(findData.tv_results) && findData.tv_results[0] ? findData.tv_results[0] : null;
            const movieHit = Array.isArray(findData.movie_results) && findData.movie_results[0] ? findData.movie_results[0] : null;
            const preferTv = s > 0 || e > 0;
            const item = preferTv ? (tvHit || movieHit) : (movieHit || tvHit);
            if (!item || !item.id) {
                setMemCache(cacheKey, null, MISS_CACHE_TTL_MS);
                return null;
            }

            const mediaType = (item === tvHit) ? 'tv' : 'movie';
            const tmdbId = item.id;
            const title = String(mediaType === 'tv' ? (item.name || item.original_name || '') : (item.title || item.original_title || '')).trim();
            const originalTitle = String(mediaType === 'tv' ? (item.original_name || '') : (item.original_title || '')).trim();
            const dateStr = String(mediaType === 'tv' ? (item.first_air_date || '') : (item.release_date || ''));
            const yearMatch = dateStr.match(/^(\d{4})/);
            const year = yearMatch ? yearMatch[1] : null;
            const overview = truncateText(item.overview, MAX_OVERVIEW_CHARS);
            const isAnimation = Array.isArray(item.genre_ids) && item.genre_ids.includes(16);

            const characters = [];
            const seenNames = new Set();
            let episodeOverview = '';
            const anilistPromise = isAnimation
                ? fetchAnilistAnimeCharacters({ title, originalTitle, year }, 2500).catch(() => null)
                : Promise.resolve(null);
            let anilistChars = null;

            if (mediaType === 'movie') {
                const [credits, alChars] = await Promise.all([
                    tmdbFetchJson(`/movie/${tmdbId}/credits`, { language: 'en-US' }, key),
                    anilistPromise
                ]);
                anilistChars = alChars;
                if (Array.isArray(anilistChars)) {
                    for (const ch of anilistChars) {
                        if (characters.length >= MAX_CAST) break;
                        const k = ch.name.toLowerCase();
                        if (!seenNames.has(k)) {
                            seenNames.add(k);
                            characters.push(ch);
                        }
                    }
                }
                if (credits && Array.isArray(credits.cast)) {
                    extractCharacters(credits.cast, { isAggregate: false, existing: characters, seenNames });
                }
            } else {
                const creditsPromise = tmdbFetchJson(`/tv/${tmdbId}/aggregate_credits`, { language: 'en-US' }, key)
                    .then(res => res || tmdbFetchJson(`/tv/${tmdbId}/credits`, { language: 'en-US' }, key));
                const epPromise = (s > 0 && e > 0)
                    ? tmdbFetchJson(`/tv/${tmdbId}/season/${s}/episode/${e}`, { language: 'en-US' }, key)
                    : Promise.resolve(null);

                const [credits, epData, alChars] = await Promise.all([creditsPromise, epPromise, anilistPromise]);
                anilistChars = alChars;
                if (Array.isArray(anilistChars)) {
                    for (const ch of anilistChars) {
                        if (characters.length >= MAX_CAST) break;
                        const k = ch.name.toLowerCase();
                        if (!seenNames.has(k)) {
                            seenNames.add(k);
                            characters.push(ch);
                        }
                    }
                }
                if (credits && Array.isArray(credits.cast)) {
                    const isAgg = Boolean(credits.cast[0] && Array.isArray(credits.cast[0].roles));
                    extractCharacters(credits.cast, { isAggregate: isAgg, existing: characters, seenNames });
                }
                if (epData) {
                    episodeOverview = truncateText(epData.overview, MAX_EP_OVERVIEW_CHARS);
                    if (Array.isArray(epData.guest_stars)) {
                        extractCharacters(epData.guest_stars, { isAggregate: false, existing: characters, seenNames });
                    }
                }
            }
            const usedAnilist = Array.isArray(anilistChars) && anilistChars.length > 0;

            if (!overview && !episodeOverview && characters.length === 0) {
                setMemCache(cacheKey, null, MISS_CACHE_TTL_MS);
                return null;
            }

            const result = {
                imdbId: normImdb,
                tmdbId,
                mediaType,
                title,
                year,
                overview,
                episodeOverview,
                isAnimation,
                usedAnilist,
                characters
            };

            setMemCache(cacheKey, result, MEM_CACHE_TTL_MS);
            redisSafe(r => r.set(REDIS_PREFIX + cacheKey, JSON.stringify(result), 'EX', REDIS_TTL_S));
            log('debug', `[tmdbContext] loaded ${cacheKey} (${mediaType}, ${characters.length} cast${isAnimation ? ', animation' : ''})`);
            return result;
        } catch (err) {
            log('debug', `[tmdbContext] lookup failed for ${cacheKey}: ${err.message}`);
            return null;
        } finally {
            inFlight.delete(cacheKey);
        }
    })();

    inFlight.set(cacheKey, work);
    return work;
}

/**
 * Format a TMDB context object into a compact payload block for the AI translator.
 */
function formatTmdbContextForPayload(ctx) {
    if (!ctx || typeof ctx !== 'object') return null;
    const out = {};
    if (ctx.title) {
        out.title = ctx.year ? `${ctx.title} (${ctx.year})` : ctx.title;
    }
    if (ctx.overview) out.overview = ctx.overview;
    if (ctx.episodeOverview) out.episode_overview = ctx.episodeOverview;
    if (Array.isArray(ctx.characters) && ctx.characters.length > 0) {
        out.characters = ctx.characters.map(c => `${c.name} (${c.gender})`);
    }
    if (ctx.isAnimation && !ctx.usedAnilist) {
        out.cast_gender_note = 'Animation title: TMDB cast genders reflect voice actors and may differ from character gender; prioritize dialogue cues.';
    }
    if (!out.overview && !out.episode_overview && !out.characters) {
        return null;
    }
    return out;
}

module.exports = {
    fetchTmdbTranslationContext,
    formatTmdbContextForPayload,
    fetchAnilistAnimeCharacters
};
