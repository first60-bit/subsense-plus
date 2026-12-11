/**
 * Filename Similarity Matching Utilities
 * Scores subtitle candidates against the user's video filename. The parser is parsium, reached
 * through src/utils/mediaParser.js, which owns the LRU.
 */

const { log } = require('../utils');
const { adaptForMatcher } = require('./mediaParser');

/** Check if string is a real filename (not URL or empty) */
function isRealFilename(filename) {
    if (!filename || typeof filename !== 'string') return false;
    if (filename.startsWith('http://') || filename.startsWith('https://')) return false;
    const hasMediaExtension = /\.(mkv|mp4|avi|mov|webm|wmv|flv|m4v|srt|sub|ass|ssa|vtt)$/i.test(filename);
    const hasReleaseParts = /[\.\-_]/.test(filename) && filename.length > 10;
    return hasMediaExtension || hasReleaseParts;
}

/**
 * Calculate similarity score (0-100+)
 * Scoring: S/E match (50pts), Title (5/-50), Group (30/50), Source (10), Resolution (5), Codec (5)
 */
function calculateParsedSimilarity(videoParsed, subtitleParsed, contentType = 'series') {
    if (!videoParsed || !subtitleParsed) return 0;
    
    let score = 0;
    
    // Series: Season/Episode match is CRITICAL
    if (contentType === 'series') {
        const vSeasons = videoParsed.seasons || [];
        const sSeasons = subtitleParsed.seasons || [];
        const vEpisodes = videoParsed.episodeNumbers || [];
        const sEpisodes = subtitleParsed.episodeNumbers || [];
        
        if (vEpisodes.length > 0 && sEpisodes.length > 0) {
            const episodeMatch = vEpisodes.some(e => sEpisodes.includes(e));
            const seasonMatch = vSeasons.length === 0 || sSeasons.length === 0 || 
                               vSeasons.some(s => sSeasons.includes(s));
            
            score += (seasonMatch && episodeMatch) ? 50 : -30;
        }
    }
    
    // Title match (penalize different shows/movies)
    if (videoParsed.title && subtitleParsed.title) {
        const vTitle = videoParsed.title.toLowerCase().replace(/[^a-z0-9]/g, '');
        const sTitle = subtitleParsed.title.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (vTitle === sTitle) {
            score += 5;
        } else if (vTitle && sTitle && !vTitle.includes(sTitle) && !sTitle.includes(vTitle)) {
            if (contentType === 'movie') return -1;
            score -= 50;
        }
    }
    
    // Release Group match (30 for series, 50 for movies)
    const groupWeight = contentType === 'series' ? 30 : 50;
    if (videoParsed.group && subtitleParsed.group) {
        const vGroup = videoParsed.group.toLowerCase();
        const sGroup = subtitleParsed.group.toLowerCase();
        if (vGroup === sGroup) {
            score += groupWeight;
        } else if (vGroup.includes(sGroup) || sGroup.includes(vGroup)) {
            score += Math.floor(groupWeight * 0.5);
        }
    }
    
    // Source match (10 pts)
    if (videoParsed.sources && subtitleParsed.sources) {
        if (videoParsed.sources.some(s => subtitleParsed.sources.includes(s))) {
            score += 10;
        }
    }
    
    // Resolution match (5 pts)
    if (videoParsed.resolution && subtitleParsed.resolution) {
        if (videoParsed.resolution === subtitleParsed.resolution) score += 5;
    }
    
    // Codec match (5 pts)
    if (videoParsed.videoCodec && subtitleParsed.videoCodec) {
        if (videoParsed.videoCodec.toLowerCase() === subtitleParsed.videoCodec.toLowerCase()) score += 5;
    }
    
    return Math.max(0, score);
}

// Minimum filename match score to be considered meaningful.
// Below this threshold, filename matching is not useful and
// downloadCount becomes the primary sort signal
const MIN_FILENAME_SCORE = 10;

/**
 * Extract regional broadcast cut, edition, repack, FPS family, and multi-episode hints
 * so conflicting releases (e.g. ITV UK 25fps vs PBS Masterpiece US 23.976fps) are separated.
 */
function extractCutProfile(name) {
    const s = String(name || '');
    const regionCut = /\b(?:itv|bbc|ch4|channel[\s._-]?4|sky|uk|gb|britbox|iplayer)\b/i.test(s)
        ? 'uk'
        : (/\b(?:pbs|masterpiece|us|usa|hbo|amc|showtime|starz|cw|nbc|cbs|abc|fox)\b/i.test(s) ? 'us' : null);
    const edition = /\b(?:extended|ext|uncut|unrated|directors?[\s._-]?cut|final[\s._-]?cut|ultimate[\s._-]?cut)\b/i.test(s)
        ? 'extended'
        : (/\btheatrical\b/i.test(s) ? 'theatrical' : null);
    const isRepack = /\b(?:repack|proper|rerip|real)\b/i.test(s);
    const fpsFamily = /\b(?:25\s*fps|pal|pdtv|dvb)\b/i.test(s)
        ? 'pal'
        : (/\b(?:23\.?976|24\s*fps|ntsc|bluray|blu-ray|bdrip|remux|web-dl|webdl|webrip|amzn|nf|dsnp|atvp)\b/i.test(s) ? 'ntsc' : null);
    const isMultiEp = /\b(?:\d+x\d+\s*[-+&]\s*\d+|s\d{1,2}e\d{1,3}\s*[-+&]\s*e?\d{1,3}|complete|season[\s._-]?\d+)\b/i.test(s);
    return { regionCut, edition, isRepack, fpsFamily, isMultiEp };
}

function scoreCutCompatibility(videoName, subName) {
    if (!videoName || !subName) return 0;
    const v = extractCutProfile(videoName);
    const s = extractCutProfile(subName);
    let delta = 0;
    if (v.regionCut && s.regionCut) {
        delta += (v.regionCut === s.regionCut) ? 25 : -40;
    }
    if (v.edition && s.edition) {
        delta += (v.edition === s.edition) ? 20 : -35;
    } else if (v.edition === 'extended' || s.edition === 'extended') {
        delta -= 15;
    }
    if (v.isRepack && s.isRepack) delta += 8;
    else if (v.isRepack !== s.isRepack) delta -= 4;
    if (v.fpsFamily && s.fpsFamily) {
        delta += (v.fpsFamily === s.fpsFamily) ? 6 : -18;
    }
    if (s.isMultiEp && !v.isMultiEp) delta -= 25;
    return delta;
}

/** Sort subtitles by how well their names match the video filename. */
function sortByFilenameSimilarity(subtitles, videoFilename, contentType = 'series') {
    if (!Array.isArray(subtitles) || subtitles.length === 0) return subtitles;
    if (!isRealFilename(videoFilename)) return subtitles;

    const startTime = Date.now();
    const videoParsed = adaptForMatcher(videoFilename);

    const scored = subtitles.map((sub, originalIndex) => {
        const candidates = [
            sub.fileName,
            sub.releaseName,
            ...(sub.releases || [])
        ].filter(c => c && typeof c === 'string' && c.length > 0);

        let score = 0;
        if (candidates.length > 0) {
            score = Math.max(...candidates.map(c => {
                const base = calculateParsedSimilarity(videoParsed, adaptForMatcher(c), contentType);
                if (base < 0) return base;
                return base + scoreCutCompatibility(videoFilename, c);
            }));
        } else {
            const matchString = sub.releaseInfo || sub.release || sub.id || sub.SubFileName || '';
            const base = calculateParsedSimilarity(videoParsed, adaptForMatcher(matchString), contentType);
            score = base < 0 ? base : (base + scoreCutCompatibility(videoFilename, matchString));
        }

        return { subtitle: sub, score, originalIndex };
    });

    scored.sort((a, b) => {
        // 3-tier scoring: >=MIN -> real match, 0..MIN -> no match (DL fallback), <0 -> wrong content / conflicting cut (last)
        const scoreA = a.score < 0 ? a.score : (a.score >= MIN_FILENAME_SCORE ? a.score : 0);
        const scoreB = b.score < 0 ? b.score : (b.score >= MIN_FILENAME_SCORE ? b.score : 0);

        if (scoreB !== scoreA) return scoreB - scoreA;
        const dlA = a.subtitle.downloadCount || 0;
        const dlB = b.subtitle.downloadCount || 0;
        if (dlA !== dlB) return dlB - dlA;
        return a.originalIndex - b.originalIndex;
    });

    log('debug', `[Filename Matching] Sorted ${subtitles.length} subs in ${Date.now() - startTime}ms`);
    return scored.map(s => s.subtitle);
}

module.exports = {
    isRealFilename,
    sortByFilenameSimilarity,
    calculateParsedSimilarity,
    extractCutProfile,
    scoreCutCompatibility
};