'use strict';

const { BaseProvider, SubtitleResult } = require('./BaseProvider');
const { log } = require('../utils');
const { toAlpha2, toAlpha3B, getDisplayName } = require('../languages');

const BASE_URL = 'https://api.thesubtitledb.org';
const TIMEOUT_MS = 7000;
const LIMIT = 25;
const USER_AGENT = 'SubSense-Plus/2.0 (+https://subsense.jedbaba.site)';

/**
 * TheSubtitleDBProvider — Free, keyless REST API (>10M subtitle corpus) with direct UTF-8 downloads.
 *
 * Endpoints:
 *   Movie:  GET /v1/by-imdb/{imdb}?lang=ar,en&limit=25
 *   Series: GET /v1/by-imdb/{imdb}/season/{s}/episode/{e}?lang=ar,en&limit=25
 */
class TheSubtitleDBProvider extends BaseProvider {
    constructor(options = {}) {
        super('thesubtitledb', options);
        this.supportedTypes = ['movie', 'series'];
    }

    getSources() {
        return ['thesubtitledb'];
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
            log('warn', `[TheSubtitleDBProvider] Search failed: ${err.message}`);
            return { subtitles: [] };
        }
    }

    async _searchSubtitles(query) {
        const { imdbId, season, episode, languages } = query || {};
        if (!imdbId || !/^tt\d+/i.test(String(imdbId))) return [];

        const isEpisode = season != null && episode != null && Number(episode) > 0;
        const drill = isEpisode ? `/season/${Number(season)}/episode/${Number(episode)}` : '';
        const url = new URL(`/v1/by-imdb/${encodeURIComponent(imdbId)}${drill}`, BASE_URL);
        url.searchParams.set('limit', String(LIMIT));
        url.searchParams.set('client', 'stremio');

        const langCodes = [];
        if (Array.isArray(languages) && languages.length > 0) {
            for (const l of languages) {
                const a2 = toAlpha2(l);
                if (a2 && !langCodes.includes(a2)) langCodes.push(a2);
                if (langCodes.length >= 16) break;
            }
            if (langCodes.length > 0) {
                url.searchParams.set('lang', langCodes.join(','));
            }
        }

        const res = await fetch(url.toString(), {
            headers: {
                'Accept': 'application/json',
                'User-Agent': USER_AGENT
            },
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });

        if (res.status === 404) return [];
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();
        const items = (data && data.subtitles && Array.isArray(data.subtitles.items))
            ? data.subtitles.items
            : [];

        const out = [];
        for (const item of items) {
            if (!item || !item.id) continue;
            // Skip machine-transcribed tracks (we already provide Gemini AI separately)
            if (item.ai_transcribed === true) continue;

            const rawLang = String(item.language || '').toLowerCase();
            if (!rawLang) continue;
            const code3 = toAlpha3B(rawLang) || rawLang;
            const fmtRaw = String(item.format || 'srt').toLowerCase();
            const fmt = ['srt', 'vtt', 'ass', 'ssa'].includes(fmtRaw) ? fmtRaw : 'srt';
            const dlUrl = item.download_url || `${BASE_URL}/get/${item.id}`;
            const rel = String(item.release_name || '').trim();
            const fileName = rel ? (rel.toLowerCase().endsWith('.' + fmt) ? rel : `${rel}.${fmt}`) : `thesubtitledb-${item.id}.${fmt}`;

            out.push(new SubtitleResult({
                id: `sdb-${item.id}`,
                url: dlUrl,
                language: rawLang,
                languageCode: code3,
                source: 'thesubtitledb',
                provider: 'thesubtitledb',
                releaseName: rel,
                fileName,
                hearingImpaired: Boolean(item.hearing_impaired),
                display: getDisplayName(rawLang) || rawLang,
                format: fmt,
                needsConversion: fmt === 'ass' || fmt === 'ssa'
            }));
        }

        log('debug', `[TheSubtitleDBProvider] ${imdbId}${drill} -> ${out.length} subtitles`);
        return out;
    }
}

module.exports = TheSubtitleDBProvider;
