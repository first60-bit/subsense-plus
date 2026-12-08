'use strict';

const cheerio = require('cheerio');
const { BaseProvider, SubtitleResult } = require('./BaseProvider');
const { log } = require('../utils');
const { resolveMovieTitleYear } = require('../utils/externalIds');
const { getDisplayName } = require('../languages');

const BASE_URL = 'https://www.moviesubtitles.org';
const TIMEOUT_MS = 2500;
const MAX_RESULTS = 12;

const FLAG_TO_LANG = {
    ar: 'ara', en: 'eng', fr: 'fre', es: 'spa', de: 'ger',
    it: 'ita', pt: 'por', br: 'pob', ru: 'rus', tr: 'tur',
    nl: 'dut', pl: 'pol', ro: 'rum', el: 'gre', gr: 'gre',
    sv: 'swe', no: 'nor', da: 'dan', fi: 'fin', cs: 'cze',
    hu: 'hun', he: 'heb', id: 'ind', vi: 'vie', th: 'tha',
    ko: 'kor', ja: 'jpn', zh: 'chi', cn: 'chi', fa: 'per',
    uk: 'ukr', bg: 'bul', hr: 'hrv', sr: 'scc'
};

function normTitle(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

class MoviesubtitlesProvider extends BaseProvider {
    constructor(options = {}) {
        super('moviesubtitles', options);
        this.supportedTypes = ['movie'];
    }

    getSources() {
        return ['moviesubtitles.org'];
    }

    async search(query) {
        if (!this.enabled) return { subtitles: [] };
        if (query.season != null || query.episode != null) return { subtitles: [] };

        const startedAt = Date.now();
        try {
            const subs = await this._searchMovie(query.imdbId, query.languages || []);
            this._recordRequest(true, Date.now() - startedAt, subs.length);
            return { subtitles: subs };
        } catch (err) {
            this._recordRequest(false, Date.now() - startedAt, 0, err);
            return { subtitles: [] };
        }
    }

    async _searchMovie(imdbId, preferredLangs = []) {
        const meta = await resolveMovieTitleYear(imdbId);
        if (!meta || !meta.name) return [];

        const searchRes = await fetch(`${BASE_URL}/search.php`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            body: `q=${encodeURIComponent(meta.name)}`,
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!searchRes.ok) throw new Error(`Search HTTP ${searchRes.status}`);

        const searchHtml = await searchRes.text();
        const $s = cheerio.load(searchHtml);
        const targetNorm = normTitle(meta.name);
        let bestMovieId = null;
        let bestScore = -1;

        $s('a[href^="/movie-"], a[href*="movie-"]').each((_, el) => {
            const href = $s(el).attr('href') || '';
            const m = href.match(/movie-(\d+)\.html/);
            if (!m) return;
            const text = $s(el).text().trim();
            const textNorm = normTitle(text.replace(/\(\d{4}\)/g, ''));
            if (!textNorm) return;

            let sc = 0;
            if (textNorm === targetNorm) sc += 50;
            else if (textNorm.includes(targetNorm) || targetNorm.includes(textNorm)) sc += 25;
            else return;

            if (meta.year && text.includes(`(${meta.year})`)) sc += 30;
            if (sc > bestScore) {
                bestScore = sc;
                bestMovieId = m[1];
            }
        });

        if (!bestMovieId) return [];

        const pageRes = await fetch(`${BASE_URL}/movie-${bestMovieId}.html`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!pageRes.ok) throw new Error(`Movie page HTTP ${pageRes.status}`);

        const pageHtml = await pageRes.text();
        const $p = cheerio.load(pageHtml);
        const wantSet = new Set(preferredLangs.map(l => String(l).toLowerCase().slice(0, 3)));
        const preferred = [];
        const others = [];

        $p('a[href*="subtitle-"]').each((_, el) => {
            const href = $p(el).attr('href') || '';
            const sm = href.match(/subtitle-(\d+)\.html/);
            if (!sm) return;
            const subId = sm[1];
            const flagSrc = $p(el).find('img[src*="flags/"]').attr('src') || '';
            const fm = flagSrc.match(/flags\/([a-z]{2})\./i);
            const flagCode = fm ? fm[1].toLowerCase() : 'en';
            const iso3 = FLAG_TO_LANG[flagCode] || flagCode;

            const titleText = $p(el).text().replace(/\s+/g, ' ').trim();
            const relMatch = titleText.match(/\(([^)]+)\)\s*$/);
            const relTag = relMatch && relMatch[1].trim() ? relMatch[1].trim() : `${meta.name}${meta.year ? '.' + meta.year : ''}`;
            const displayName = getDisplayName(iso3) || flagCode.toUpperCase();

            const item = new SubtitleResult({
                id: `moviesubtitles-${subId}`,
                url: `${BASE_URL}/download-${subId}.html`,
                language: iso3,
                languageCode: flagCode,
                source: 'moviesubtitles',
                provider: 'moviesubtitles',
                format: 'srt',
                fileName: `${relTag}.srt`,
                releaseName: relTag,
                display: displayName,
                needsConversion: false
            });

            if (wantSet.size === 0 || wantSet.has(iso3) || wantSet.has(flagCode)) {
                preferred.push(item);
            } else {
                others.push(item);
            }
        });

        const finalSubs = (preferred.length > 0 ? preferred : others).slice(0, MAX_RESULTS);
        if (finalSubs.length > 0) {
            log('debug', `[MoviesubtitlesProvider] ${imdbId} (${meta.name}) -> ${finalSubs.length} subs`);
        }
        return finalSubs;
    }
}

module.exports = MoviesubtitlesProvider;
