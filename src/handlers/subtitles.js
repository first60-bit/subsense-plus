'use strict';

const { log, parseStremioId } = require('../../src/utils');
const { providerManager } = require('../providers');
const { dedupeSubtitles } = require('../providers/ProviderManager');
const l1 = require('../cache/response-cache');
const l2 = require('../cache/subtitle-store');
const inflight = require('../cache/inflight');
const { filterDeadSubtitles } = require('../cache/deadSubtitles');
const metrics = require('../infra/metrics');
const { prioritizeByLanguage, buildEntries, wrapSyncProxy, registerAutoFallbacks } = require('../utils/format');
const { resolveReferenceForVideo, getSubtitleReleaseTier, recordRecentTitleRef, normMkvRefKey, getReferenceStarts } = require('../sync/referenceSync');
const { resolveAioPlayedFile } = require('../sync/aioStreamsLogs');
const { getCustomSubtitles, isEmbeddedExtractionConfigured, triggerEmbeddedExtraction, getExtractionJob } = require('../sync/embeddedExtractor');
const { sameLanguage, getLanguageName } = require('../languages');
const { adaptForMatcher } = require('../utils/mediaParser');
const { isRealFilename, scoreCutCompatibility } = require('../utils/filenameMatcher');
const { validateWyzieUrls } = require('../utils/validateWyzie');
const { resolveKitsuId } = require('../utils/animeLists');
const { resolveExternalId } = require('../utils/externalIds');
const { statsService, track } = require('../stats');

let encryptConfig = null;
try {
    encryptConfig = require('../../src/utils/crypto').encryptConfig;
} catch (_) {
    log('warn', '[handlers/subtitles] crypto unavailable; SubSource downloads will be limited');
}

const STREMIO_UA_RE = /stremio|com\.stremio|libmpv/i;
const OS_DIRECT_URL_RE = /^https?:\/\/dl\.opensubtitles\.org\//;
const OS_PROXIED_URL_RE = /\/api\/subtitle\/(?:vtt|srt|ass)\/(https?:\/\/dl\.opensubtitles\.org\/[^\s]+)/;
const WYZIE_FG_CAP_MS = parseInt(process.env.WYZIE_FG_CAP_MS, 10) || 1500;
const REQUEST_TARGET_BUDGET_MS = parseInt(process.env.REQUEST_TARGET_BUDGET_MS, 10) || 5000;

function isStremioClient(userAgent) {
    return STREMIO_UA_RE.test(userAgent || '');
}

function extractOsUrl(url) {
    if (!url) return null;
    if (OS_DIRECT_URL_RE.test(url)) return url;
    const match = url.match(OS_PROXIED_URL_RE);
    if (match) return match[1];
    const localMatch = url.match(/^http:\/\/127\.0\.0\.1:11470\/subtitles\.[a-z0-9]+\?from=([^&]+)/i);
    if (localMatch) {
        try {
            const decoded = decodeURIComponent(localMatch[1]);
            if (OS_DIRECT_URL_RE.test(decoded)) return decoded;
        } catch (_) {}
    }
    return null;
}

function getSubtitleFormat(url) {
    const ext = url.match(/\.(\w+)$/)?.[1]?.toLowerCase();
    if (ext === 'ass' || ext === 'ssa') return 'ass';
    if (ext === 'vtt') return 'vtt';
    return 'srt';
}

/**
 * Wrap OpenSubtitles URLs with the Stremio local streaming server,
 * or unwrap proxy-wrapped OS URLs for non-Stremio clients.
 */
function applyStreamingServerWrap(subtitles, userAgent) {
    const isStremio = isStremioClient(userAgent);
    return subtitles.map(sub => {
        if (sub && (sub._aiTranslate || sub._bilingual || sub._skipProxy)) return sub;
        const osUrl = extractOsUrl(sub.url);
        if (!osUrl) return sub;
        if (isStremio) {
            const fmt = getSubtitleFormat(osUrl);
            return { ...sub, url: `http://127.0.0.1:11470/subtitles.${fmt}?from=${encodeURIComponent(osUrl)}` };
        }
        if (sub.url !== osUrl) return { ...sub, url: osUrl };
        return sub;
    });
}

/**
 * Resolve a subtitle request.
 *
 * L1 (Redis) -> L2 (cache.db) -> providers. A hit reads no SQLite and calls no upstream:
 * dead-URL filtering happens when an entry is written, not when it is served. Persistence
 * and stats are never awaited before responding.
 */
async function handleSubtitlesRequest(args, parsedConfig) {
    const startedAt = Date.now();
    metrics.recordRequest();

    const rawIdStr = String(args.id || '');
    let parsed = null;
    if (rawIdStr.startsWith('kitsu:')) {
        parsed = await resolveKitsuId(rawIdStr);
    } else if (rawIdStr.startsWith('tmdb:') || rawIdStr.startsWith('tvdb:')) {
        parsed = await resolveExternalId(rawIdStr, args.type);
    } else {
        parsed = parseStremioId(rawIdStr);
    }
    if (!parsed) {
        log('info', `[Request] no IMDB mapping for ${args.id}`);
        return { subtitles: [] };
    }
    const languages = parsedConfig.languages || [];
    const userAgent = parsedConfig._userAgent || '';
    let filename = (args.extra && args.extra.filename) || null;
    let videoHash = (args.extra && args.extra.videoHash) || null;
    let videoSize = (args.extra && args.extra.videoSize) || null;
    // Keys: user-supplied from their encrypted config only.
    // Server .env keys are INTERNAL-ONLY (prewarm, WebDAV, audio transcription, admin translate).
    // External users who provide no key simply get no results for that provider.
    const ownerSessions = new Set(String(process.env.OWNER_SESSIONS || '').split(',').map(s => s.trim()).filter(Boolean));
    const isOwner = parsedConfig._isInternalRequest === true || Boolean(parsedConfig.userId && ownerSessions.has(String(parsedConfig.userId).trim()));
    const userAutoSync = parsedConfig.autoSync !== false;
    const syncEnabled = process.env.ENABLE_SUBTITLE_SYNC !== 'false' && userAutoSync;
    if (isOwner && !parsedConfig._isInternalRequest && syncEnabled && filename) {
        const aioResolved = await resolveAioPlayedFile({ filename, videoHash, videoSize }).catch(() => null);
        if (aioResolved && aioResolved.overridden) {
            filename = aioResolved.filename;
            videoHash = null;
            videoSize = null;
        }
    }
    const refPromise = syncEnabled
        ? resolveReferenceForVideo({
            imdbId: parsed.imdbId,
            season: parsed.season,
            episode: parsed.episode,
            contentType: parsed.type,
            videoHash,
            videoSize,
            videoFilename: filename,
            skipWebdavWarm: parsedConfig._isInternalRequest === true,
            torboxApiKey: parsedConfig.torboxApiKey || null,
            isOwner
        }).catch(() => null)
        : Promise.resolve(null);
    const apiKey = parsedConfig.subsourceApiKey || (isOwner ? process.env.SUBSOURCE_API_KEY : null) || null;
    const subdlApiKey = parsedConfig.subdlApiKey || (isOwner ? process.env.SUBDL_API_KEY : null) || null;
    const wyzieApiKey = parsedConfig.wyzieApiKey || (isOwner ? process.env.WYZIE_API_KEY : null) || null;
    const geminiApiKey = parsedConfig.geminiApiKey || (isOwner ? process.env.GEMINI_API_KEY : null) || null;
    // aiTranslateMode: 'off' | 'fallback' (only when no Arabic found) | 'always'
    const aiTranslateMode = parsedConfig.aiTranslateMode || process.env.GEMINI_TRANSLATE_MODE || 'fallback';
    const encryptedApiKey = apiKey && encryptConfig ? safeEncrypt({ apiKey }) : null;
    const encryptedSubdlKey = subdlApiKey && encryptConfig ? safeEncrypt({ apiKey: subdlApiKey }) : null;
    const encryptedGeminiKey = geminiApiKey && encryptConfig ? safeEncrypt({ apiKey: geminiApiKey }) : null;

    const hasProviderKeys = Boolean(apiKey || subdlApiKey);
    const refreshKeys = {
        subsource: apiKey,
        subdl: subdlApiKey,
        wyzie: wyzieApiKey,
        encryptedSubsource: encryptedApiKey,
        encryptedSubdl: encryptedSubdlKey
    };

    const finalizeCtx = {
        parsed,
        languages,
        filename,
        videoHash,
        userAgent,
        refPromise,
        geminiApiKey,
        encryptedGeminiKey,
        aiTranslateMode,
        parsedConfig,
        apiKeys: { subsource: apiKey, subdl: subdlApiKey, wyzie: wyzieApiKey },
        encryptedApiKeys: { subsource: encryptedApiKey, subdl: encryptedSubdlKey }
    };

    const sessionInfo = parsedConfig.userId ? `session=${parsedConfig.userId}` : 'no-session';
    const idTag = `${parsed.imdbId}${parsed.season != null ? `:${parsed.season}:${parsed.episode}` : ''}`;
    log('info', `[Request] ${sessionInfo} ${parsed.type} ${idTag} langs=[${languages.join(',')}]${filename ? ` file="${filename}"` : ''}${videoHash ? ` hash=${videoHash}` : ''}`);
    if (userAgent) log('debug', `[Request] UA: ${userAgent.substring(0, 120)} stremio=${isStremioClient(userAgent)}`);

    const cacheKey = l1.buildKey(parsed.imdbId, parsed.season, parsed.episode, languages,
        { keepAss: parsedConfig.keepAss, keyed: hasProviderKeys });

    const requestContext = {
        videoFilename: filename,
        contentType: parsed.type,
        encryptedSubsourceKey: encryptedApiKey,
        encryptedSubdlKey,
        maxPerLang: parsedConfig.maxSubtitles || 0
    };

    const cached = await l1.get(cacheKey, requestContext);
    if (cached) {
        metrics.recordCache('l1');
        log('info', `[handler] cache-${cached.status} ${reqTag(parsed, languages)} -> ${cached.subtitles.length} subs in ${Date.now() - startedAt}ms`);
        if (cached.status === 'stale') {
            scheduleRefresh(parsed, languages, parsedConfig, filename, refreshKeys, cacheKey);
        }
        fireTrack(parsedConfig, parsed, languages, cached.subtitles, Date.now() - startedAt, true);
        return { subtitles: await finalizeSubtitlesResponse(cached.subtitles, finalizeCtx) };
    }

    const l2Hit = await l2.getByContent(parsed.imdbId, parsed.season, parsed.episode, languages, { keyed: hasProviderKeys });
    const l2HasAllLangs = l2Hit && l2Hit.subtitles.length > 0 &&
        languages.every(reqL => l2Hit.subtitles.some(s => s.lang && sameLanguage(reqL, s.lang)));
    if (l2HasAllLangs) {
        metrics.recordCache('l2');
        l1.set(cacheKey, l2Hit.subtitles).catch(() => {});
        if (l2Hit.ageSeconds > l2.REFRESH_AFTER_SECONDS) {
            scheduleRefresh(parsed, languages, parsedConfig, filename, refreshKeys, cacheKey);
        }
        const returned = l1.materialize(l2Hit.subtitles, requestContext);
        log('info', `[handler] l2-hit ${reqTag(parsed, languages)} -> ${l2Hit.subtitles.length} subs (returning ${returned.length}) in ${Date.now() - startedAt}ms`);
        fireTrack(parsedConfig, parsed, languages, returned, Date.now() - startedAt, true);
        return { subtitles: await finalizeSubtitlesResponse(returned, finalizeCtx) };
    }

    // Another worker may already be fetching this key; wait for its result rather than duplicating.
    const owned = await inflight.acquire(cacheKey);
    if (!owned) {
        const waited = await inflight.pollFor(() => l1.get(cacheKey, requestContext));
        if (waited) {
            metrics.recordCache('l1');
            log('info', `[handler] dedup-wait ${reqTag(parsed, languages)} -> ${waited.subtitles.length} subs in ${Date.now() - startedAt}ms`);
            fireTrack(parsedConfig, parsed, languages, waited.subtitles, Date.now() - startedAt, true);
            return { subtitles: await finalizeSubtitlesResponse(waited.subtitles, finalizeCtx) };
        }
    }

    metrics.recordCache('miss');
    try {
        const result = await providerManager.searchAll({
            imdbId: parsed.imdbId,
            season: parsed.season,
            episode: parsed.episode,
            languages,
            filename,
            apiKeys: { subsource: apiKey, subdl: subdlApiKey, wyzie: wyzieApiKey },
            encryptedApiKeys: { subsource: encryptedApiKey, subdl: encryptedSubdlKey }
        }, { dedupeKey: cacheKey });

        const { formatted, languageMatch } = buildFormatted(result.subtitles, languages, 0, { keepAss: parsedConfig.keepAss });
        const wyzieBudgetMs = Math.max(0, Math.min(WYZIE_FG_CAP_MS, REQUEST_TARGET_BUDGET_MS - (Date.now() - startedAt)));
        const validatePromise = validateWyzieUrls(formatted).catch(() => formatted);

        let validated = formatted;
        let timedOutValidation = true;
        if (wyzieBudgetMs > 0) {
            const TIMEOUT_SENTINEL = Symbol('wyzie-fg-timeout');
            let timer = null;
            try {
                const raced = await Promise.race([
                    validatePromise,
                    new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), wyzieBudgetMs); })
                ]);
                if (raced !== TIMEOUT_SENTINEL) {
                    validated = raced;
                    timedOutValidation = false;
                }
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        if (timedOutValidation) {
            validatePromise.then((bgValidated) => {
                if (Array.isArray(bgValidated) && bgValidated.length < formatted.length) {
                    l1.set(cacheKey, bgValidated).catch(() => {});
                    l2.set(parsed.imdbId, parsed.season, parsed.episode, uniqueLangs(bgValidated), bgValidated, { keyed: hasProviderKeys })
                        .catch(() => {});
                    log('info', `[handler] bg-validate ${reqTag(parsed, languages)} -> ${bgValidated.length}/${formatted.length} subs`);
                }
            }).catch(() => {});
        }

        l1.set(cacheKey, validated).catch(() => {});
        l2.set(parsed.imdbId, parsed.season, parsed.episode, uniqueLangs(validated), validated, { keyed: hasProviderKeys })
            .then((delta) => { if (delta) track.dist(delta); })
            .catch((err) => log('debug', `[handler] L2 write failed: ${err.message}`));

        if (Array.isArray(result.backgroundPromises) && result.backgroundPromises.length > 0) {
            wireBackgroundPromises(result.backgroundPromises, parsed, languages, parsedConfig, cacheKey, validated, hasProviderKeys);
        }

        const returned = l1.materialize(validated, requestContext);
        log('info', `[handler] miss ${reqTag(parsed, languages)} -> ${validated.length} subs (returning ${returned.length}) in ${Date.now() - startedAt}ms`);
        fireTrack(parsedConfig, parsed, languages, returned, Date.now() - startedAt, false, languageMatch);
        return { subtitles: await finalizeSubtitlesResponse(returned, finalizeCtx) };
    } finally {
        if (owned) inflight.release(cacheKey).catch(() => {});
    }
}

function fireTrack(parsedConfig, parsed, languages, subtitles, fetchTimeMs, cacheHit, languageMatch) {
    try {
        statsService.trackRequest({
            type: parsed.type,
            userId: parsedConfig.userId,
            imdbId: parsed.imdbId,
            languages,
            season: parsed.season,
            episode: parsed.episode,
            fetchTimeMs,
            subtitleCount: subtitles ? subtitles.length : 0,
            subtitles: subtitles || [],
            cacheHit,
            languageMatch: languageMatch || null
        });
    } catch (_) { /* never fail the response path */ }
}

function buildFormatted(rawSubtitles, languages, maxPerLang, opts = {}) {
    const { subtitles, languageMatch } = prioritizeByLanguage(rawSubtitles, languages, maxPerLang);
    languageMatch.languages = languages;
    languageMatch.found = languages.filter(l => languageMatch.byLanguage[l]?.found);
    languageMatch.anyPreferredFound = languageMatch.found.length > 0;
    languageMatch.allPreferredFound = languageMatch.found.length === languages.length;
    return { formatted: buildEntries(subtitles, opts), languageMatch };
}

function wireBackgroundPromises(promises, parsed, languages, parsedConfig, cacheKey, foregroundFormatted, isKeyed = false) {
    Promise.allSettled(promises).then(async (results) => {
        const extra = [];
        for (const r of results) {
            if (r.status !== 'fulfilled' || !r.value) continue;
            const subs = r.value.subtitles || (Array.isArray(r.value) ? r.value : []);
            if (subs.length > 0) extra.push(...subs);
        }
        if (extra.length === 0) return;

        const { formatted: extraFormatted } = buildFormatted(extra, languages, 0, { keepAss: parsedConfig.keepAss });
        const merged = mergeFormatted(foregroundFormatted, extraFormatted);
        const added = merged.length - foregroundFormatted.length;
        if (added <= 0) return;

        const validated = await validateWyzieUrls(merged);
        await l1.set(cacheKey, validated);
        l2.set(parsed.imdbId, parsed.season, parsed.episode, uniqueLangs(validated), validated, { keyed: Boolean(isKeyed) })
            .then((delta) => { if (delta) track.dist(delta); }).catch(() => {});
        log('info', `[handler] bg-warm ${reqTag(parsed, uniqueLangs(validated))} -> ${validated.length} subs (+${added})`);
    }).catch((err) => log('debug', `[handler] bg error: ${err.message}`));
}

function mergeFormatted(existing, extra) {
    return dedupeSubtitles([...(existing || []), ...(extra || [])].filter(s => s && s.url));
}

function scheduleRefresh(parsed, languages, parsedConfig, filename, refreshKeys, cacheKey) {
    const subsourceApiKey = (refreshKeys && refreshKeys.subsource) || null;
    const subdlApiKey = (refreshKeys && refreshKeys.subdl) || null;
    const wyzieApiKey = (refreshKeys && refreshKeys.wyzie) || null;
    const encryptedSubsourceKey = (refreshKeys && refreshKeys.encryptedSubsource) || null;
    const encryptedSubdlKey = (refreshKeys && refreshKeys.encryptedSubdl) || null;
    const isKeyed = Boolean(subsourceApiKey || subdlApiKey);
    setImmediate(async () => {
        // One refresh per key across all workers; the rest keep serving the stale entry.
        if (!await inflight.acquire(`${cacheKey}:refresh`, 30)) return;
        try {
            const res = await providerManager.searchAll({
                imdbId: parsed.imdbId,
                season: parsed.season,
                episode: parsed.episode,
                languages,
                filename,
                apiKeys: { subsource: subsourceApiKey, subdl: subdlApiKey, wyzie: wyzieApiKey },
                encryptedApiKeys: { subsource: encryptedSubsourceKey, subdl: encryptedSubdlKey }
            }, { dedupeKey: `${cacheKey}:refresh` });

            const { formatted } = buildFormatted(res.subtitles, languages, 0, { keepAss: parsedConfig.keepAss });
            if (formatted.length === 0) return;

            const validated = await validateWyzieUrls(formatted);
            await l1.set(cacheKey, validated);
            l2.set(parsed.imdbId, parsed.season, parsed.episode, uniqueLangs(validated), validated, { keyed: isKeyed })
                .then((delta) => { if (delta) track.dist(delta); }).catch(() => {});
            log('info', `[handler] stale-refresh ${reqTag(parsed, languages)} -> ${validated.length} subs`);

            if (Array.isArray(res.backgroundPromises) && res.backgroundPromises.length > 0) {
                wireBackgroundPromises(res.backgroundPromises, parsed, languages, parsedConfig, cacheKey, validated, isKeyed);
            }
        } catch (err) {
            log('debug', `[handler] stale-refresh failed: ${err.message}`);
        } finally {
            inflight.release(`${cacheKey}:refresh`).catch(() => {});
        }
    });
}

function uniqueLangs(formatted) {
    const set = new Set();
    for (const s of formatted) if (s.lang) set.add(s.lang);
    return Array.from(set);
}

function reqTag(parsed, languages) {
    const parts = [];
    if (parsed && parsed.type) parts.push(`type=${parsed.type}`);
    if (parsed && parsed.imdbId) parts.push(`imdb=${parsed.imdbId}`);
    if (parsed && parsed.season != null) parts.push(`s=${parsed.season}`);
    if (parsed && parsed.episode != null) parts.push(`e=${parsed.episode}`);
    if (Array.isArray(languages) && languages.length > 0) parts.push(`langs=${languages.join(',')}`);
    return parts.join(' ');
}

function safeEncrypt(payload) {
    try { return encryptConfig(payload); } catch (_) { return null; }
}

async function getCacheStats() {
    return l1.stats();
}

/**
 * SubSense+ : Wrap subtitle URLs through the sync proxy for auto timing adjustment & Arabic RTL fix.
 */
function resolveEffectiveFilename(filename, ref) {
    if (isRealFilename(filename)) {
        const p = adaptForMatcher(filename);
        if (p && (p.group || (p.sources && p.sources.length > 0))) return filename;
    }
    if (ref && ref.refName) {
        const cand = String(ref.refName).replace(/\s*\[[^\]]+\]\s*$/, '').trim();
        if (isRealFilename(cand)) return cand;
    }
    return filename;
}

function badgeForSubtitle(sub, { isExactHash, releaseTier, hasRef, hasVerifiedVideoRef, isSeasonPack, hasFileInfo }) {
    if (isExactHash) return '\ud83d\udfe2'; // green: exact videoHash match
    if (hasVerifiedVideoRef && !isSeasonPack) return '\ud83d\udfe2'; // green: verified against MKV embedded timing or videoHash
    if (hasRef || releaseTier >= 2) return '\ud83d\udfe0'; // orange: release name or text-ref matched (unverified against MKV/hash)
    if (releaseTier >= 1 || hasFileInfo) return '\u26a1'; // bolt: source/FPS + Arabic RTL sync
    return '\u26a0\ufe0f'; // warning: no filename/hash from player
}

function formatTvLangDisplay(sub, badge) {
    const baseLang = getLanguageName(sub.lang) || sub.lang || 'Subtitle';
    if (sub.label) {
        // label already looks like "OpenSubtitles · [SRT] · ReleaseName"
        return `${baseLang} · ${badge} ${sub.label}`;
    }
    const src = sub.source || 'SubSense+';
    const rel = sub.fileName || sub.releaseName || '';
    return rel ? `${baseLang} · ${badge} ${src} · ${rel}` : `${baseLang} · ${badge} ${src}`;
}

function applySyncProxy(subtitles, opts = {}) {
    if (process.env.ENABLE_SUBTITLE_SYNC === 'false') return subtitles;
    const { videoFilename = null, videoHash = null, contentType = 'series', ref = null } = opts;
    const effectiveVideoName = resolveEffectiveFilename(videoFilename, ref);
    const hasFilename = isRealFilename(effectiveVideoName);
    const hasFileInfo = hasFilename || !!videoHash;
    const videoParsed = hasFilename ? adaptForMatcher(effectiveVideoName) : null;
    const exactOsIds = (ref && ref.exactOsIds) || null;
    const hasRef = !!(ref && (ref.hasCachedStarts || ref.refUrl));
    const hasVerifiedVideoRef = !!(ref && (ref.fromMkv || ref.fromHash));
    const seasonPackBadgeRe = /\bS\d{1,2}(?![\s._-]?E\d)\b|\b(?:complete|season[\s._-]?\d+)\b/i;

    return subtitles.map((sub) => {
        if (!sub.url || sub.url.includes('/sync-proxy') || sub.url.includes('/api/custom-sub/') || sub._skipProxy) {
            if (sub._skipProxy) {
                const clean = { ...sub };
                delete clean._skipProxy;
                return clean;
            }
            return sub;
        }
        const isExactHash = !!(exactOsIds && exactOsIds.size > 0 && sub.id && exactOsIds.has(sub.id));
        const releaseTier = getSubtitleReleaseTier(sub, videoParsed, contentType);
        const nameBlob = `${sub.fileName || ''} ${sub.releaseName || ''}`;
        const isSeasonPack = seasonPackBadgeRe.test(nameBlob);
        const badge = badgeForSubtitle(sub, { isExactHash, releaseTier, hasRef, hasVerifiedVideoRef, isSeasonPack, hasFileInfo });
        const tvLang = formatTvLangDisplay(sub, badge);
        const newLabel = sub.label ? `${badge} ${sub.label}` : sub.label;

        const isAi = !!sub._aiTranslate;
        const isBi = !!sub._bilingual;
        const isAutoBest = !!sub._isAutoBest;
        const autoFallbacks = Array.isArray(sub._autoFallbacks) ? sub._autoFallbacks : null;
        const enUrl = sub._enUrl || '';
        const cleanSub = (isAi || isBi || isAutoBest || autoFallbacks) ? { ...sub } : sub;
        if (isAi || isBi || isAutoBest || autoFallbacks) {
            delete cleanSub._aiTranslate;
            delete cleanSub._bilingual;
            delete cleanSub._enUrl;
            delete cleanSub._isAutoBest;
            delete cleanSub._autoFallbacks;
        }

        const relTitle = cleanSub.fileName || cleanSub.releaseName || 'Auto';
        let finalLang = isAutoBest ? `Arabic · #1 \u2b50 AUTO · ${badge} ${sub.label || relTitle}` : tvLang;
        let finalLabel = isAutoBest ? `#1 \u2b50 AUTO · ${badge} ${sub.label || relTitle}` : newLabel;
        if (isAi && isBi) {
            finalLang = `Arabic · \ud83d\udfe4 \ud83c\udf10 +EN Gemini AI · [SRT] · ${relTitle}`;
            finalLabel = `\ud83d\udfe4 Bilingual (Gemini AI) · [SRT] · ${relTitle}`;
        } else if (isAi) {
            finalLang = isAutoBest
                ? `Arabic · #1 \u2b50 AUTO · \ud83e\udd16 Gemini AI · [SRT] · ${relTitle}`
                : `Arabic · \ud83d\udfe3 \ud83e\udd16 Gemini AI · [SRT] · ${relTitle}`;
            finalLabel = isAutoBest
                ? `#1 \u2b50 AUTO · Gemini AI · [SRT] · ${relTitle}`
                : `\ud83d\udfe3 Gemini AI · [SRT] · ${relTitle}`;
        } else if (isBi) {
            finalLang = `Arabic · \ud83d\udfe4 \ud83c\udf10 +EN Bilingual · [SRT] · ${relTitle}`;
            finalLabel = `\ud83d\udfe4 Bilingual (AR+EN) · [SRT] · ${relTitle}`;
        }

        if (!isAi && !isBi && cleanSub.url.startsWith('http://127.0.0.1:11470')) {
            return { ...cleanSub, lang: finalLang, label: finalLabel };
        }

        const subFilename = cleanSub.fileName || cleanSub.releaseName || '';
        const isSelfRef = Boolean(hasRef && ref.refUrl && !isAi && !isBi && (cleanSub.url === ref.refUrl || extractOsUrl(cleanSub.url) === ref.refUrl));
        const passRef = !isExactHash && hasRef && !isSelfRef;
        const passTitleMeta = isAi || (!passRef && !isExactHash && !isSelfRef);
        const autoFbId = (isAutoBest && !isAi && !isBi && autoFallbacks && autoFallbacks.length > 0)
            ? registerAutoFallbacks(autoFallbacks)
            : '';
        return {
            ...cleanSub,
            lang: finalLang,
            label: finalLabel,
            url: wrapSyncProxy(cleanSub.url, {
                videoFilename: videoFilename || '',
                subFilename,
                refKey: passRef ? ref.refKey : '',
                refUrl: (passRef && !ref.hasCachedStarts && ref.refUrl) ? ref.refUrl : '',
                translate: isAi ? 'ara' : '',
                geminiToken: isAi ? (opts.geminiToken || '') : '',
                bilingual: isBi,
                enUrl: (!isAi && isBi) ? enUrl : '',
                imdbId: passTitleMeta ? (opts.imdbId || '') : '',
                season: passTitleMeta ? opts.season : null,
                episode: passTitleMeta ? opts.episode : null,
                noSync: opts.autoSync === false,
                keepSdh: opts.cleanSdh === false,
                aiDialect: isAi ? (opts.aiDialect || 'fusha') : '',
                biStyle: isBi ? (opts.biStyle || 'gold') : '',
                arabicDigits: opts.arabicDigits || 'western',
                openrouterToken: isAi ? (opts.openrouterToken || '') : '',
                autoFbId
            })
        };
    });
}

function pickBestTranslationSource(subs, { videoFilename, contentType, ref }) {
    const hasFilename = isRealFilename(videoFilename);
    const videoParsed = hasFilename ? adaptForMatcher(videoFilename) : null;
    const exactOsIds = (ref && ref.exactOsIds) || null;
    const multiEpRe = /\b(?:\d+x\d+\s*[-+&]\s*\d+|s\d{1,2}e\d{1,3}\s*[-+&]\s*e?\d{1,3}|complete|season[\s._-]?\d+)\b/i;

    let best = null;
    let bestScore = -1;
    for (const s of subs) {
        if (!s || !s.url) continue;
        if (s.lang && sameLanguage('ara', s.lang)) continue;
        if (/\.ass$|\?fmt=ass/i.test(s.url)) continue;
        const isExact = !!(exactOsIds && s.id && exactOsIds.has(s.id));
        const tier = getSubtitleReleaseTier(s, videoParsed, contentType || 'series');
        const isEng = s.lang && sameLanguage('eng', s.lang) ? 1 : 0;
        const nameBlob = `${s.fileName || ''} ${s.releaseName || ''}`;
        const cutScore = hasFilename ? scoreCutCompatibility(videoFilename, nameBlob) * 3 : 0;
        const isMultiEp = multiEpRe.test(nameBlob);
        const isPalOutlier = /[-.]GDR\b/i.test(nameBlob) && !/[-.]GDR\b/i.test(videoFilename || '');
        const isHi = Boolean(s.isHI || /[\s._-](?:HI|SDH|CC)(?:[\s._-]|$)/i.test(`${nameBlob} ${s.label || ''}`));
        const score = (isExact ? 1000 : 0) + tier * 200 + isEng * 50 + cutScore - (isMultiEp ? 120 : 0) - (isPalOutlier ? 80 : 0) - (isHi ? 15 : 0);
        if (score > bestScore) {
            bestScore = score;
            best = s;
        }
    }
    return best;
}

function findReferenceEnglishSub(subs, ref, fallbackEng, videoFilename = '') {
    if (fallbackEng && ref && ref.refName && videoFilename) {
        const refCut = scoreCutCompatibility(videoFilename, ref.refName);
        const fbCut = scoreCutCompatibility(videoFilename, `${fallbackEng.fileName || ''} ${fallbackEng.releaseName || ''}`);
        if (refCut <= -30 && fbCut >= 0) {
            return fallbackEng;
        }
    }
    if (ref && ref.refName) {
        const fileIdMatch = String(ref.refName).match(/\/file\/(\d+)/);
        const refFileId = fileIdMatch ? fileIdMatch[1] : null;
        const refMatch = subs.find(s => s && s.url && s.lang && sameLanguage('eng', s.lang) &&
            ((refFileId && s.url.includes(refFileId)) ||
             (s.fileName && ref.refName.includes(s.fileName)) ||
             (s.fileName && s.fileName === ref.refName)));
        if (refMatch) return refMatch;
    }
    if (ref && ref.refUrl) {
        return {
            id: 'ref-eng-0',
            lang: 'eng',
            source: 'OpenSubtitles',
            url: ref.refUrl,
            fileName: ref.refName || 'Reference.srt'
        };
    }
    return fallbackEng || null;
}

async function maybeInjectExtraTracks(subs, ctx, ref) {
    const { parsed, languages, filename, geminiApiKey, aiTranslateMode, parsedConfig, apiKeys, encryptedApiKeys } = ctx;
    const wantsArabic = languages.some(l => sameLanguage('ara', l));
    if (!wantsArabic) return subs;

    const wantsEnglish = languages.some(l => sameLanguage('eng', l));
    const humanArabicSubs = subs.filter(s => s && s.url && s.lang && sameLanguage('ara', s.lang) && !/\.ass$|\?fmt=ass/i.test(s.url));
    const hasArabic = humanArabicSubs.length > 0;
    const hasAnyAiKey = Boolean(geminiApiKey || (parsedConfig && parsedConfig.openrouterApiKey));
    const canAi = hasAnyAiKey && aiTranslateMode !== 'off' && (!hasArabic || aiTranslateMode === 'always');

    const fallbackBestEng = pickBestTranslationSource(subs, { videoFilename: filename, contentType: parsed.type, ref });
    let bestEng = findReferenceEnglishSub(subs, ref, fallbackBestEng, filename) || fallbackBestEng;

    if (!bestEng && ref && ref.refUrl) {
        bestEng = {
            id: 'ref-eng-0',
            lang: 'eng',
            source: 'OpenSubtitles',
            url: ref.refUrl,
            fileName: ref.refName || 'Reference.srt'
        };
    }

    if (!bestEng && canAi) {
        try {
            const fallbackRes = await providerManager.searchAll({
                imdbId: parsed.imdbId,
                season: parsed.season,
                episode: parsed.episode,
                languages: ['eng'],
                filename,
                apiKeys,
                encryptedApiKeys
            }, { dedupeKey: `ai-eng:${parsed.imdbId}:${parsed.season || 0}:${parsed.episode || 0}` });
            const { formatted } = buildFormatted(fallbackRes.subtitles || [], ['eng'], 5, { keepAss: parsedConfig.keepAss });
            bestEng = pickBestTranslationSource(formatted, { videoFilename: filename, contentType: parsed.type, ref });
        } catch (err) {
            log('debug', `[handler] AI English fallback lookup failed: ${err.message}`);
        }
    }

    const extra = [];
    if (canAi && bestEng && bestEng.url) {
        const rawEngUrl = extractOsUrl(bestEng.url) || bestEng.url;
        extra.push({
            ...bestEng,
            id: 'subsense-ai-ara-0',
            lang: 'ara',
            url: rawEngUrl,
            _aiTranslate: true
        });
    }

    // Add 1 clean Bilingual (Arabic + English) option when user configured both Arabic & English OR enabled bilingualDefault
    if (wantsEnglish || (parsedConfig && parsedConfig.bilingualDefault)) {
        const refEng = findReferenceEnglishSub(subs, ref, bestEng, filename);
        if (canAi && bestEng && bestEng.url) {
            // Prefer Gemini AI Bilingual (exact 1-to-1 timestamps, shares cached AI translation, never hits 404 multi-ep packs)
            const rawEngUrl = extractOsUrl(bestEng.url) || bestEng.url;
            extra.push({
                ...bestEng,
                id: 'subsense-ai-bi-0',
                lang: 'ara',
                url: rawEngUrl,
                _aiTranslate: true,
                _bilingual: true
            });
        } else if (hasArabic && refEng && refEng.url) {
            // Avoid combined multi-episode packs (e.g. 4x01-02, E01-E02) if a single-episode/complete Arabic track exists
            const multiEpRe = /\b\d+x\d+\s*[-+&]\s*\d+|\b[eE]\d+\s*[-+&]?[eE]\d+\b/;
            const topAr = humanArabicSubs.find(s => !multiEpRe.test(`${s.fileName || ''} ${s.releaseName || ''}`)) || humanArabicSubs[0];
            extra.push({
                ...topAr,
                id: 'subsense-bi-ara-0',
                lang: 'ara',
                url: extractOsUrl(topAr.url) || topAr.url,
                _bilingual: true,
                _enUrl: extractOsUrl(refEng.url) || refEng.url
            });
        }
    }

    // External AI/machine-translated detector + Wrong-Episode guard (v4.1)
    const EXTERNAL_AI_RE = /(?:\b(?:machine[\s._-]*translat\w*|google[\s._-]*translat\w*|ai[\s._-]*translat\w*|auto[\s._-]*translat\w*|chatgpt|gpt-?[34]|deepl|subtitlecat)\b|\[ai\]|\.ai\.)/i;
    const hideExtAi = Boolean(parsedConfig && parsedConfig.hideExternalAi);
    const reqS = parsed && parsed.type === 'series' ? (parseInt(parsed.season, 10) || 0) : 0;
    const reqE = parsed && parsed.type === 'series' ? (parseInt(parsed.episode, 10) || 0) : 0;

    function isWrongEpisodeSub(item) {
        if (reqS <= 0 || reqE <= 0 || !item) return false;
        const name = `${item.fileName || ''} ${item.releaseName || ''}`;
        const m = name.match(/(?:\bS(\d{1,2})[\s._-]*E(\d{1,3})(?:\s*[-+&]\s*E?(\d{1,3}))?\b|\b(\d{1,2})x(\d{1,3})(?:\s*[-+&]\s*(\d{1,3}))?\b)/i);
        if (!m) return false;
        const sNum = parseInt(m[1] || m[4], 10);
        const eStart = parseInt(m[2] || m[5], 10);
        const eEnd = parseInt(m[3] || m[6] || m[2] || m[5], 10);
        if (sNum !== reqS) return true;
        if (reqE < Math.min(eStart, eEnd) || reqE > Math.max(eStart, eEnd)) return true;
        return false;
    }

    // Group Arabic tracks at the top:
    //   1) Clean Human Arabic (ranked by exact hash, release tier, cut compatibility)
    //   2) Demoted external AI Arabic (unless hidden)
    //   3) SubSense AI & Bilingual
    //   4) Other languages
    const arHuman = [];
    const arExtAi = [];
    const others = [];
    for (const s of subs) {
        if (!s || isWrongEpisodeSub(s)) continue;
        const isExtAi = Boolean(s.autoTranslated || s.ai) || EXTERNAL_AI_RE.test(`${s.fileName || ''} ${s.releaseName || ''} ${s.label || ''}`);
        if (hideExtAi && isExtAi) continue;
        if (s.lang && sameLanguage('ara', s.lang)) {
            if (isExtAi) arExtAi.push(s);
            else arHuman.push(s);
        } else {
            others.push(s);
        }
    }

    const effectiveName = resolveEffectiveFilename(filename, ref);
    const hasFilename = isRealFilename(effectiveName);
    const videoParsed = hasFilename ? adaptForMatcher(effectiveName) : null;
    const exactOsIds = (ref && ref.exactOsIds) || null;
    const hasRef = Boolean(ref && (ref.hasCachedStarts || ref.refUrl));
    const multiEpRe = /\b(?:\d+x\d+\s*[-+&]\s*\d+|s\d{1,2}e\d{1,3}\s*[-+&]\s*e?\d{1,3}|complete|season[\s._-]?\d+)\b/i;

    const scoreArabicCandidate = (s) => {
        if (!s) return -9999;
        const nameBlob = `${s.fileName || ''} ${s.releaseName || ''}`;
        const isExact = !!(exactOsIds && s.id && exactOsIds.has(s.id));
        const tier = videoParsed ? getSubtitleReleaseTier(s, videoParsed, parsed.type || 'series') : 0;
        const cut = hasFilename ? scoreCutCompatibility(effectiveName, nameBlob) * 4 : 0;
        const isMulti = multiEpRe.test(nameBlob);
        const isSeasonOnlyPack = /\bS\d{1,2}(?![\s._-]?E\d)\b/i.test(nameBlob);
        const isHi = Boolean(s.isHI || /[\s._-](?:HI|SDH|CC)(?:[\s._-]|$)/i.test(`${nameBlob} ${s.label || ''}`));
        return (isExact ? 1000 : 0) + tier * 200 + cut - (isMulti ? 150 : 0) - (isSeasonOnlyPack ? 45 : 0) - (isHi ? 20 : 0);
    };

    const rankedArHuman = arHuman
        .map((s, idx) => ({ s, idx, sc: scoreArabicCandidate(s) }))
        .sort((a, b) => (b.sc !== a.sc ? b.sc - a.sc : a.idx - b.idx))
        .map(x => x.s);

    // Promote a unified ⭐ AUTO track at position #1 (USS-style)
    const promoted = [];
    const remainingExtra = [...extra];
    if (rankedArHuman.length > 0) {
        const topHuman = rankedArHuman[0];
        const topName = `${topHuman.fileName || ''} ${topHuman.releaseName || ''}`;
        const topCut = hasFilename ? scoreCutCompatibility(effectiveName, topName) : 0;
        const aiIdx = remainingExtra.findIndex(e => e._aiTranslate && !e._bilingual);
        if (topCut <= -30 && !hasRef && aiIdx !== -1) {
            const [aiTrack] = remainingExtra.splice(aiIdx, 1);
            promoted.push({ ...aiTrack, _isAutoBest: true });
        } else {
            const autoFallbacks = rankedArHuman
                .slice(1)
                .filter((c) => c && c.url && c.url !== topHuman.url && !c.url.startsWith('http://127.0.0.1:11470') && !c.url.includes('/sync-proxy') && !/\.ass$|\?fmt=ass/i.test(c.url))
                .slice(0, 8)
                .map((c) => ({ url: c.url, subfile: c.fileName || c.releaseName || '' }));
            rankedArHuman[0] = { ...topHuman, _isAutoBest: true, _autoFallbacks: autoFallbacks };
        }
    } else if (remainingExtra.length > 0) {
        const aiIdx = remainingExtra.findIndex(e => e._aiTranslate && !e._bilingual);
        if (aiIdx !== -1) {
            const [aiTrack] = remainingExtra.splice(aiIdx, 1);
            promoted.push({ ...aiTrack, _isAutoBest: true });
        }
    }

    return [...promoted, ...rankedArHuman, ...arExtAi, ...remainingExtra, ...others];
}

function buildCustomSubtitleEntries(rows, languages) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const baseUrl = (process.env.SUBSENSE_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3100}`).replace(/\/+$/, '');
    const entries = [];
    const wantsEng = Array.isArray(languages) && languages.some(l => sameLanguage('eng', l));
    const hasCustomAr = rows.find(r => r.lang === 'ara');
    const hasCustomEn = rows.find(r => r.lang === 'eng');

    for (const r of rows) {
        const rel = r.release_name || 'Custom';
        const isAr = r.lang === 'ara';
        const srcTag = r.source === 'embedded-ai' ? 'Embedded + Gemini AI'
            : r.source === 'embedded' ? 'Embedded MKV'
            : r.source === 'custom-ai' ? 'Custom + Gemini AI'
            : 'Custom';
        const langName = isAr ? 'Arabic' : (getLanguageName(r.lang) || r.lang);
        const icon = r.source.startsWith('embedded') ? '\ud83c\udfac' : '\ud83d\udccc';
        entries.push({
            id: `subsense-custom-${r.id}`,
            lang: `${langName} · ${icon} ${srcTag} · [SRT] · ${rel}`,
            label: `${icon} ${srcTag} · [SRT] · ${rel}`,
            url: `${baseUrl}/api/custom-sub/${r.id}.srt`,
            _skipProxy: true
        });
    }

    if (wantsEng && hasCustomAr && hasCustomEn) {
        const rel = hasCustomAr.release_name || hasCustomEn.release_name || 'Embedded';
        entries.splice(1, 0, {
            id: `subsense-custom-bi-${hasCustomAr.id}`,
            lang: `Arabic · \ud83d\udfe4 \ud83c\udf10 +EN Embedded/Custom · [SRT] · ${rel}`,
            label: `\ud83c\udf10 Bilingual (AR+EN) · [SRT] · ${rel}`,
            url: `${baseUrl}/api/custom-sub/${hasCustomAr.id}.srt?bi=1`,
            _skipProxy: true
        });
    }
    return entries;
}

function pickSameReleaseFallbackRef(subtitles, ctx) {
    if (!ctx || !isRealFilename(ctx.filename) || !Array.isArray(subtitles) || subtitles.length === 0) return null;
    const videoParsed = adaptForMatcher(ctx.filename);
    const sig = (videoParsed.group || '').toLowerCase();
    const sourceTag = (videoParsed.sources || []).map(s => String(s).toLowerCase()).sort().join('+');
    if (!sig && !sourceTag) return null;

    const multiEpRe = /\b(?:complete|season\s*\d+|s\d+\.complete|\d+x\d+\s*[-+&]\s*\d+|e\d+\s*[-+&]?e\d+)\b/i;
    let best = null;
    let bestScore = -1;

    for (const s of subtitles) {
        if (!s || !s.url || s._aiTranslate || s._bilingual || s._skipProxy) continue;
        if (/\.ass$|\?fmt=ass/i.test(s.url)) continue;
        const nameBlob = `${s.fileName || ''} ${s.releaseName || ''}`;
        if (multiEpRe.test(nameBlob)) continue;
        const tier = getSubtitleReleaseTier(s, videoParsed, ctx.parsed.type || 'series');
        if (tier < 2) continue;

        const isEng = s.lang && sameLanguage('eng', s.lang) ? 1 : 0;
        const isAra = s.lang && sameLanguage('ara', s.lang) ? 1 : 0;
        const score = tier * 100 + isEng * 20 + isAra * 10;
        if (score > bestScore) {
            bestScore = score;
            best = s;
        }
    }

    if (!best) return null;
    const refUrl = extractOsUrl(best.url) || best.url;
    const tag = sig || sourceTag;
    const refKey = `subref:${ctx.parsed.imdbId}:${ctx.parsed.season || 0}:${ctx.parsed.episode || 0}:${tag}`;
    log('info', `[handler] fallback release-matched ref (${best.lang || '?'}) for ${ctx.parsed.imdbId}: ${best.fileName || best.releaseName || tag}`);
    return {
        refKey,
        refUrl,
        refLang: best.lang || '',
        refName: best.fileName || best.releaseName || tag,
        exactOsIds: new Set(),
        hasCachedStarts: false,
        fromHash: false
    };
}

async function finalizeSubtitlesResponse(subtitles, ctx) {
    let ref = await ctx.refPromise;
    const customRows = await getCustomSubtitles(ctx.parsed.imdbId, ctx.parsed.season, ctx.parsed.episode, ctx.languages);
    const customEntries = buildCustomSubtitleEntries(customRows, ctx.languages);
    const hasCustomArabic = customRows.some(r => r.lang === 'ara');

    const liveSubtitles = await filterDeadSubtitles(subtitles);
    const uniqueSubtitles = dedupeSubtitles(liveSubtitles);
    if (!ref || !ref.refKey) {
        const fallbackRef = pickSameReleaseFallbackRef(uniqueSubtitles, ctx);
        if (fallbackRef) {
            ref = ref ? { ...ref, ...fallbackRef, exactOsIds: ref.exactOsIds || fallbackRef.exactOsIds } : fallbackRef;
        }
    }
    if (isRealFilename(ctx.filename) && !(ref && ref.fromMkv)) {
        const mkvKey = normMkvRefKey(ctx.filename);
        const cachedMkv = mkvKey ? await getReferenceStarts(mkvKey) : null;
        if (cachedMkv && cachedMkv.starts && cachedMkv.starts.length >= 12) {
            ref = {
                ...(ref || { refKey: mkvKey, refUrl: null, exactOsIds: new Set(), hasCachedStarts: true, fromHash: false }),
                refName: cachedMkv.sourceName || (ref && ref.refName) || null,
                fromMkv: true
            };
        }
    }
    if (ref && ref.refKey && ctx.parsed && ctx.parsed.imdbId) {
        recordRecentTitleRef(ctx.parsed.imdbId, ctx.parsed.season, ctx.parsed.episode, ref);
    }
    const augmented = await maybeInjectExtraTracks(uniqueSubtitles, ctx, ref);
    const syncActive = process.env.ENABLE_SUBTITLE_SYNC !== 'false' && (ctx.parsedConfig ? ctx.parsedConfig.autoSync !== false : true);
    const wrapped = syncActive ? augmented : applyStreamingServerWrap(augmented, ctx.userAgent);
    const proxied = applySyncProxy(wrapped, {
        videoFilename: ctx.filename,
        videoHash: ctx.videoHash,
        contentType: ctx.parsed.type,
        ref,
        geminiToken: ctx.encryptedGeminiKey,
        imdbId: ctx.parsed.imdbId,
        season: ctx.parsed.season,
        episode: ctx.parsed.episode,
        autoSync: ctx.parsedConfig ? ctx.parsedConfig.autoSync : true,
        cleanSdh: ctx.parsedConfig ? ctx.parsedConfig.cleanSdh : true,
        aiDialect: ctx.parsedConfig ? ctx.parsedConfig.aiDialect : 'fusha',
        biStyle: ctx.parsedConfig ? ctx.parsedConfig.biStyle : 'gold',
        arabicDigits: ctx.parsedConfig ? ctx.parsedConfig.arabicDigits : 'western',
        openrouterToken: (ctx.parsedConfig && ctx.parsedConfig.openrouterApiKey && encryptConfig) ? (safeEncrypt({ apiKey: ctx.parsedConfig.openrouterApiKey }) || '') : ''
    });

    if (customEntries.length > 0) {
        const cleanCustom = customEntries.map(c => {
            const out = { ...c };
            delete out._skipProxy;
            return out;
        });
        if (!hasCustomArabic) {
            const activeJob = getExtractionJob(ctx.parsed.imdbId, ctx.parsed.season, ctx.parsed.episode);
            if (activeJob && activeJob.status && activeJob.status !== 'done' && activeJob.status !== 'error') {
                const baseUrl = (process.env.SUBSENSE_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3100}`).replace(/\/+$/, '');
                const jobKey = encodeURIComponent(activeJob.key);
                cleanCustom.unshift({
                    id: 'subsense-extracting-0',
                    lang: `\u23f3 Arabic · ${activeJob.stageLabel || 'جاري الترجمة عبر Gemini AI...'} (أعد المحاولة بعد لحظات)`,
                    label: `\u23f3 ${activeJob.stageLabel || 'جاري الترجمة عبر Gemini AI...'}`,
                    url: `${baseUrl}/api/custom-sub/pending.srt?job=${jobKey}`
                });
            }
        }
        return [...cleanCustom, ...proxied];
    }

    if (process.env.AUTO_EMBEDDED_EXTRACT === 'true' && proxied.length === 0 && !hasCustomArabic && isEmbeddedExtractionConfigured() && isRealFilename(ctx.filename)) {
        const job = triggerEmbeddedExtraction({
            imdbId: ctx.parsed.imdbId,
            season: ctx.parsed.season,
            episode: ctx.parsed.episode,
            filename: ctx.filename,
            geminiApiKey: ctx.geminiApiKey
        });
        if (job && job.status !== 'error') {
            const baseUrl = (process.env.SUBSENSE_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3100}`).replace(/\/+$/, '');
            const jobKey = encodeURIComponent(job.key);
            return [{
                id: 'subsense-extracting-0',
                lang: '\u23f3 Arabic · جاري استخراج وترجمة الفيديو بالخلفية (أعد المحاولة بعد 1–2 دقيقة)',
                label: '\u23f3 جاري استخراج وترجمة الفيديو بالخلفية...',
                url: `${baseUrl}/api/custom-sub/pending.srt?job=${jobKey}`
            }];
        }
    }

    return proxied;
}

module.exports = { handleSubtitlesRequest, getCacheStats };
