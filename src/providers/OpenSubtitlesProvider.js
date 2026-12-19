'use strict';

const { BaseProvider, SubtitleResult } = require('./BaseProvider');
const rateLimit = require('../infra/rate-limit');
const { log } = require('../utils');
const { toAlpha2, toAlpha3B, getDisplayName, getByAnyCode } = require('../languages');
const { isAnime } = require('../utils/animeLists');
const { cinemetaEpisode } = require('../utils/absoluteEpisode');

const BASE_URL = 'https://rest.opensubtitles.org';
const OSV3_BASE_URL = 'https://opensubtitles-v3.strem.io';
const USER_AGENT = 'VLSub 0.10.3';
const TIMEOUT = 12000;
const OSV3_TIMEOUT = 5500;
const REQUEST_DELAY_MS = 250;

/**
 * OpenSubtitles Legacy REST API provider.
 * Covers movies + TV shows. No API key required — just the VLSub User-Agent header.
 * 
 * API URL patterns:
 *   Movies:  /search/imdbid-{id}
 *   TV:      /search/episode-{ep}/imdbid-{id}/season-{season}
 *   Lang:    /search/episode-{ep}/imdbid-{id}/season-{season}/sublanguageid-{code3}
 * 
 * Download URL transform:
 *   Raw: https://dl.opensubtitles.org/en/download/src-api/vrf-{vrf}/file/{id}.gz
 *   Direct: https://dl.opensubtitles.org/en/download/src-api/vrf-{vrf}/file/{id}
 */
class OpenSubtitlesProvider extends BaseProvider {
    constructor(options = {}) {
        super('opensubtitles', options);
        this.supportedTypes = ['movie', 'series'];
        this._lastRequestAt = 0;
    }

    getSources() {
        return ['opensubtitles'];
    }

    async search(query) {
        if (!this.enabled) return { subtitles: [] };

        const startedAt = Date.now();
        try {
            const subs = await this._searchSubtitles(query);
            this._recordRequest(true, Date.now() - startedAt, subs.length);
            return { subtitles: subs };
        } catch (err) {
            this._recordRequest(false, Date.now() - startedAt, 0, err);
            log('error', `[OpenSubtitlesProvider] Search failed: ${err.message}`);
            return { subtitles: [] };
        }
    }

    async _searchSubtitles(query) {
        const { imdbId, season, episode, languages } = query;
        if (!imdbId) return [];

        const numericId = imdbId.replace(/^tt/, '');
        const isEpisode = season != null && episode != null;
        const expectedPromise = isEpisode && isAnime(imdbId)
            ? cinemetaEpisode(imdbId, season, episode).catch(() => null)
            : null;

        let baseSearchPath = `/search/imdbid-${numericId}`;
        if (isEpisode) {
            baseSearchPath = `/search/episode-${episode}/imdbid-${numericId}/season-${season}`;
        }

        // Run keyless OpenSubtitles V3 (subs*.strem.io CDN, zero daily download quota) in parallel as supplement & failover
        const v3Promise = this._fetchOsV3(imdbId, season, episode, languages).catch(() => []);

        // The legacy API only supports a single sublanguageid per request.
        // Without a language filter on multi-language requests, OpenSubtitles truncates results and drops most Arabic tracks.
        const osLangCodes = Array.isArray(languages)
            ? [...new Set(languages.map((l) => this._toOsLangCode(l)).filter(Boolean))]
            : [];

        let data = [];
        if (osLangCodes.length >= 1 && osLangCodes.length <= 4) {
            const legacyBatches = await Promise.all(
                osLangCodes.map((code) => this._fetchLegacyPath(`${baseSearchPath}/sublanguageid-${code}`))
            );
            data = legacyBatches.flat();
        } else {
            data = await this._fetchLegacyPath(baseSearchPath);
        }

        const expected = expectedPromise ? await expectedPromise : null;
        const v3Subs = await v3Promise;
        const v3UrlByFileId = new Map();
        for (const item of v3Subs) {
            if (!item || !item.url) continue;
            const m = String(item.url).match(/\/file\/(\d+)/);
            if (m && !v3UrlByFileId.has(m[1])) {
                v3UrlByFileId.set(m[1], item.url);
            }
        }
        const results = [];
        const seenIds = new Set();
        let otherEpisodes = 0;

        for (const entry of data) {
            if (expected && isOtherEpisode(entry, expected)) {
                otherEpisodes++;
                continue;
            }
            const id = entry.IDSubtitleFile;
            if (!id || seenIds.has(id)) continue;
            seenIds.add(id);

            const iso639 = (entry.ISO639 || '').toLowerCase();
            const langEntry = getByAnyCode(iso639);
            const alpha2 = langEntry ? langEntry.alpha2 : iso639;
            const alpha3B = langEntry ? langEntry.alpha3B : (toAlpha3B(iso639) || iso639);

            // Client-side language filter (for >1 languages since server only filters single lang)
            if (languages && languages.length > 1) {
                const matchesFilter = languages.some(l => {
                    const lAlpha2 = toAlpha2(l) || l;
                    return lAlpha2 === alpha2;
                });
                if (!matchesFilter) continue;
            }

            const fmt = (entry.SubFormat || 'srt').toLowerCase();
            const downloadUrl = v3UrlByFileId.get(String(id)) || this._buildDownloadUrl(entry.SubDownloadLink, fmt);

            results.push(new SubtitleResult({
                id: `os-${id}`,
                url: downloadUrl,
                language: alpha2,
                languageCode: alpha3B,
                source: 'opensubtitles',
                provider: 'opensubtitles',
                releaseName: entry.MovieReleaseName || '',
                fileName: entry.SubFileName || null,
                hearingImpaired: entry.SubHearingImpaired === '1',
                autoTranslated: entry.SubAutoTranslation === '1' || entry.SubAutoTranslation === 1 || entry.SubAutoTranslation === true,
                rating: entry.SubRating !== '0.0' ? parseFloat(entry.SubRating) : null,
                downloadCount: parseInt(entry.SubDownloadsCnt) || null,
                display: langEntry ? langEntry.name : getDisplayName(iso639),
                format: fmt,
                needsConversion: false
            }));
        }

        // Merge remaining non-duplicate OpenSubtitles V3 tracks (hosted on subs*.strem.io in clean UTF-8)
        let v3Added = 0;
        const v3PerLang = new Map();
        for (const item of v3Subs) {
            if (!item || !item.url) continue;
            const fileIdMatch = String(item.url).match(/\/file\/(\d+)/);
            const fileId = fileIdMatch ? fileIdMatch[1] : `v3-${item.id}`;
            if (seenIds.has(fileId)) continue;

            const rawLang = String(item.lang || '').toLowerCase();
            const langEntry = getByAnyCode(rawLang);
            const alpha2 = langEntry ? langEntry.alpha2 : (toAlpha2(rawLang) || rawLang);
            const alpha3B = langEntry ? langEntry.alpha3B : (toAlpha3B(rawLang) || rawLang);

            if (languages && languages.length > 0) {
                const matches = languages.some((l) => (toAlpha2(l) || l) === alpha2);
                if (!matches) continue;
            }

            const countForLang = v3PerLang.get(alpha2) || 0;
            if (countForLang >= 15) continue;
            v3PerLang.set(alpha2, countForLang + 1);
            seenIds.add(fileId);

            const relName = item.movieReleaseName || item.subtitleFileName || '';
            const fName = item.subtitleFileName || (relName ? `${relName}.srt` : `osv3-${item.id}.srt`);
            const isHi = /\b(?:hi|sdh|cc)\b/i.test(`${item.releaseOther || ''} ${fName}`);

            results.push(new SubtitleResult({
                id: `os-${fileId}`,
                url: item.url,
                language: alpha2,
                languageCode: alpha3B,
                source: 'opensubtitles',
                provider: 'opensubtitles',
                releaseName: relName,
                fileName: fName,
                hearingImpaired: isHi,
                autoTranslated: Boolean(item.ai_translated || item.machine_translated || item.autoTranslated),
                display: langEntry ? langEntry.name : getDisplayName(alpha2),
                format: 'srt',
                needsConversion: false
            }));
            v3Added++;
        }

        const dropped = otherEpisodes ? ` (${otherEpisodes} rows of another episode dropped)` : '';
        const v3Note = v3Added > 0 ? ` (+${v3Added} OSv3)` : '';
        log('info', `[OpenSubtitlesProvider] ${imdbId} S${season || '-'}E${episode || '-'}: ${results.length} subtitles${v3Note}${dropped}`);
        return results;
    }

    async _fetchLegacyPath(searchPath) {
        const url = `${BASE_URL}${searchPath}`;
        log('debug', `[OpenSubtitlesProvider] Fetching: ${url}`);
        try {
            await this._throttle();
            const response = await fetch(url, {
                headers: {
                    'X-User-Agent': USER_AGENT,
                    'Accept': 'application/json'
                },
                signal: AbortSignal.timeout(TIMEOUT),
                redirect: 'follow'
            });
            if (response.ok) {
                const parsedJson = await response.json();
                return Array.isArray(parsedJson) ? parsedJson : [];
            }
            if (response.status !== 404) {
                log('warn', `[OpenSubtitlesProvider] Legacy REST HTTP ${response.status}; relying on OSv3 failover`);
            }
        } catch (legacyErr) {
            log('warn', `[OpenSubtitlesProvider] Legacy REST error (${legacyErr.message}); relying on OSv3 failover`);
        }
        return [];
    }

    async _fetchOsV3(imdbId, season, episode, _languages) {
        if (!imdbId || !/^tt\d+/i.test(String(imdbId))) return [];
        const isEp = season != null && episode != null && Number(episode) > 0;
        const type = isEp ? 'series' : 'movie';
        const idPart = isEp ? `${imdbId}:${Number(season)}:${Number(episode)}` : imdbId;
        const v3Url = `${OSV3_BASE_URL}/subtitles/${type}/${encodeURIComponent(idPart)}.json`;
        const res = await fetch(v3Url, {
            headers: { 'Accept': 'application/json', 'User-Agent': 'SubSense-Plus/2.0' },
            signal: AbortSignal.timeout(OSV3_TIMEOUT)
        });
        if (!res.ok) return [];
        const body = await res.json();
        return (body && Array.isArray(body.subtitles)) ? body.subtitles : [];
    }

    /**
     * Build a direct download URL from the raw SubDownloadLink.
     * Strips .gz extension and appends format extension.
     */
    _buildDownloadUrl(rawUrl, format = 'srt') {
        if (!rawUrl) return null;
        return rawUrl.replace(/\.gz$/, '') + '.' + format;
    }

    /**
     * Convert any language code to OpenSubtitles 3-letter format.
     * OS uses ISO 639-2/B but with some non-standard codes (pob, scc, etc.)
     */
    _toOsLangCode(code) {
        if (!code) return null;
        const lower = code.toLowerCase();

        const OS_SPECIAL = {
            'pt-br': 'pob',
            'pb': 'pob',
            'zh-tw': 'zht',
            'zh-cn': 'zho',
            'sr': 'scc',
            'no': 'nor',
            'nb': 'nor'
        };
        if (OS_SPECIAL[lower]) return OS_SPECIAL[lower];

        const alpha3 = toAlpha3B(lower);
        if (alpha3) return alpha3;

        if (lower.length === 3) return lower;

        return null;
    }

    /**
     * Throttle to avoid hammering the API
     */
    async _throttle() {
        await rateLimit.throttle('opensubtitles', REQUEST_DELAY_MS);
        this._lastRequestAt = Date.now();
    }
}

const normalizeTitle = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

function isOtherEpisode(entry, expected) {
    const year = Number(entry.MovieYear);
    if (!year || !expected.year || year === expected.year) return false;
    const want = normalizeTitle(expected.name);
    const got = normalizeTitle(String(entry.MovieName || '').replace(/^"[^"]*"\s*/, ''));
    if (!want || !got || /^episode \d+$/.test(want)) return false;
    return !(want.includes(got) || got.includes(want));
}

module.exports = OpenSubtitlesProvider;
