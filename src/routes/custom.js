'use strict';

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { log } = require('../utils');
const {
    parseContentSpec,
    normalizeSubtitleText,
    saveCustomSubtitle,
    getCustomSubtitleById,
    getCustomSubtitleByEpisodeLang,
    getCustomSubtitles,
    deleteCustomSubtitle,
    listRecentCustomSubtitles,
    isEmbeddedExtractionConfigured,
    triggerEmbeddedExtraction,
    getExtractionJob,
    getExtractionStatusSummary
} = require('../sync/embeddedExtractor');
const { cleanSubtitleAds } = require('../sync/subtitleCleaner');
const { fixArabicSubtitle } = require('../sync/arabicFixer');
const { translateSubtitleWithGemini } = require('../sync/aiTranslator');
const { buildBilingualSubtitle } = require('../sync/bilingual');
const { adjustTiming } = require('../sync/timingAdjuster');
const { extractCueIntervals, saveReferenceStarts } = require('../sync/referenceSync');

const { getPrewarmStatus } = require('../sync/prewarm');
const { providerManager } = require('../providers');
const { isHealthy: isRedisHealthy, redis } = require('../infra/redis');
const { metaDb } = require('../infra/db');
const { getDeadSubtitlesCount } = require('../cache/deadSubtitles');

const router = express.Router();
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

function requireAdminToken(req, res) {
    const expected = (process.env.SUBSENSE_ADMIN_TOKEN || '').trim();
    if (!expected) return true;
    const provided = String(req.headers['x-admin-token'] || (req.body && req.body.token) || '').trim();
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (provided && a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    res.status(401).json({ error: 'Unauthorized: invalid admin token' });
    return false;
}

router.get('/translate', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'translate.html'));
});

router.get('/tools', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(PUBLIC_DIR, 'tools.html'));
});

router.get('/api/custom-sub/pending.srt', (req, res) => {
    const jobParam = String(req.query.job || '').trim();
    let stageText = 'جاري استخراج وترجمة الفيديو بالخلفية...';
    if (jobParam) {
        const spec = parseContentSpec(jobParam);
        if (spec) {
            const job = getExtractionJob(spec.imdbId, spec.season, spec.episode);
            if (job && job.stageLabel) stageText = job.stageLabel;
        }
    }
    const rawSrt = [
        '1',
        '00:00:01,000 --> 00:00:18,000',
        `⏳ SubSense+: ${stageText}`,
        'أعد فتح قائمة الترجمات بعد 1–2 دقيقة لتظهر الترجمة العربية',
        '',
        '2',
        '00:00:22,000 --> 00:00:45,000',
        `⏳ ${stageText}`,
        'الترجمة ستُحفظ تلقائياً لهذه الحلقة فور الانتهاء',
        ''
    ].join('\n');

    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.send(fixArabicSubtitle(rawSrt));
});

router.get('/api/providers-status', async (_req, res) => {
    try {
        const providerStats = providerManager.getStats();
        const wyzieProvider = providerManager.get('wyzie');
        let wyzieQuota = [];
        if (wyzieProvider && wyzieProvider.keyPool && typeof wyzieProvider.keyPool.getStatus === 'function') {
            wyzieQuota = wyzieProvider.keyPool.getStatus().map((k, idx) => ({
                slot: idx + 1,
                type: k.type,
                remaining: k.remaining,
                limit: k.limit
            }));
        }

        let aiTranslationsCount = null;
        let aiEpisodesCount = null;
        try {
            const r1 = await metaDb.execute({ sql: "SELECT COUNT(*) AS cnt FROM ai_translations WHERE cache_key NOT LIKE 'ep:%'", args: [] });
            aiTranslationsCount = (r1 && r1.rows && r1.rows[0]) ? Number(r1.rows[0].cnt) : 0;
            const r2 = await metaDb.execute({ sql: "SELECT COUNT(*) AS cnt FROM ai_translations WHERE cache_key LIKE 'ep:%'", args: [] });
            aiEpisodesCount = (r2 && r2.rows && r2.rows[0]) ? Number(r2.rows[0].cnt) : 0;
        } catch (_) {}

        const deadArchives = await getDeadSubtitlesCount().catch(() => ({ memoryCount: 0, redisCount: null }));
        const ownerSessionsCount = String(process.env.OWNER_SESSIONS || '')
            .split(',').map(s => s.trim()).filter(Boolean).length;

        res.setHeader('Cache-Control', 'no-store, max-age=0');
        return res.json({
            ok: true,
            timestamp: new Date().toISOString(),
            uptimeSec: Math.round(process.uptime()),
            redis: {
                healthy: isRedisHealthy(),
                status: redis && redis.status ? redis.status : 'unknown'
            },
            configuredKeys: {
                subsource: Boolean((process.env.SUBSOURCE_API_KEY || '').trim()),
                subdl: Boolean((process.env.SUBDL_API_KEY || '').trim()),
                wyzie: Boolean((process.env.WYZIE_API_KEY || '').trim()),
                gemini: Boolean((process.env.GEMINI_API_KEY || '').trim()),
                tmdb: Boolean((process.env.TMDB_API_KEY || '').trim()),
                webdav: isEmbeddedExtractionConfigured(),
                ownerSessionsCount
            },
            gemini: {
                configured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
                mode: (process.env.GEMINI_TRANSLATE_MODE || 'always').toLowerCase(),
                cachedTranslationsCount: aiTranslationsCount,
                cachedEpisodesCount: aiEpisodesCount
            },
            wyzieQuota,
            deadArchives,
            providers: providerStats
        });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
});

router.get('/api/custom-sub/status', async (_req, res) => {
    try {
        const summary = getExtractionStatusSummary();
        const savedSubtitles = await listRecentCustomSubtitles(40);
        res.setHeader('Cache-Control', 'no-store');
        const { webdavBaseUrl, ...publicSummary } = summary;
        return res.json({
            ...publicSummary,
            prewarm: getPrewarmStatus(),
            tokenRequired: Boolean((process.env.SUBSENSE_ADMIN_TOKEN || '').trim()),
            savedSubtitles
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

router.get('/api/custom-sub/:id.srt', async (req, res) => {
    try {
        const row = await getCustomSubtitleById(req.params.id);
        if (!row) return res.status(404).send('Subtitle not found');
        let content = row.content;
        const wantsBi = req.query.bi === '1' || req.query.bi === 'true';
        if (wantsBi && row.lang === 'ara') {
            const engRow = await getCustomSubtitleByEpisodeLang(row.imdb_id, row.season, row.episode, 'eng');
            if (engRow && engRow.content) {
                content = buildBilingualSubtitle({
                    primaryContent: content,
                    secondaryContent: engRow.content,
                    format: 'srt'
                });
                content = fixArabicSubtitle(content);
            }
        }
        const reqOffset = parseInt(req.query.offset, 10);
        if (Number.isFinite(reqOffset) && reqOffset !== 0 && Math.abs(reqOffset) <= 600000) {
            content = adjustTiming(content, 'srt', { offsetMs: reqOffset });
        }
        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Access-Control-Allow-Origin', '*');
        return res.send(content);
    } catch (err) {
        log('error', `[custom-route] serve failed: ${err.message}`);
        return res.status(500).send('Internal error');
    }
});

router.post('/api/custom-sub/upload', async (req, res) => {
    if (!requireAdminToken(req, res)) return;
    const startedAt = Date.now();
    try {
        const {
            imdbId, season = 0, episode = 0,
            lang = 'eng', releaseName = '', content = '', translateToArabic = true
        } = req.body || {};

        const spec = parseContentSpec(imdbId, season, episode);
        if (!spec) return res.status(400).json({ error: 'يرجى إدخال معرف IMDB صحيح مثل tt0759364 أو tt0759364:21:12' });
        if (!content || String(content).trim().length < 15) {
            return res.status(400).json({ error: 'محتوى الترجمة فارغ أو قصير جداً' });
        }

        const normContent = cleanSubtitleAds(normalizeSubtitleText(content), 'srt');
        const isArabicInput = String(lang).toLowerCase().startsWith('ar');
        const saved = [];

        if (isArabicInput) {
            const fixed = fixArabicSubtitle(normContent);
            saved.push(await saveCustomSubtitle({
                imdbId: spec.imdbId, season: spec.season, episode: spec.episode,
                lang: 'ara', releaseName: releaseName || 'Custom Upload', source: 'custom', content: fixed
            }));
            return res.json({ ok: true, translated: false, saved, elapsedMs: Date.now() - startedAt });
        }

        saved.push(await saveCustomSubtitle({
            imdbId: spec.imdbId, season: spec.season, episode: spec.episode,
            lang: 'eng', releaseName: releaseName || 'Custom Upload', source: 'custom', content: normContent
        }));

        try {
            const intervals = extractCueIntervals(normContent, 'srt');
            if (intervals.length >= 12) {
                await saveReferenceStarts(`custom:${spec.imdbId}:${spec.season}:${spec.episode}`, intervals, 'eng', releaseName || 'Custom Upload');
            }
        } catch (_) { /* optional */ }

        let translated = false;
        let translationError = null;
        if (translateToArabic && process.env.GEMINI_API_KEY) {
            try {
                const hash8 = crypto.createHash('sha256').update(normContent).digest('hex').slice(0, 8);
                const tr = await translateSubtitleWithGemini({
                    content: normContent, format: 'srt',
                    sourceUrl: `custom:${spec.imdbId}:${spec.season}:${spec.episode}:${hash8}`,
                    targetLang: 'ara', apiKey: process.env.GEMINI_API_KEY,
                    contextTitle: releaseName || `${spec.imdbId} S${spec.season}E${spec.episode}`,
                    imdbId: spec.imdbId,
                    season: spec.season,
                    episode: spec.episode
                });
                const fixedAr = fixArabicSubtitle(cleanSubtitleAds(tr.content, 'srt'));
                saved.push(await saveCustomSubtitle({
                    imdbId: spec.imdbId, season: spec.season, episode: spec.episode,
                    lang: 'ara', releaseName: releaseName || 'Custom Upload', source: 'custom-ai', content: fixedAr
                }));
                translated = true;
            } catch (err) {
                translationError = err.message;
                log('warn', `[custom-route] upload translation failed: ${err.message}`);
            }
        }

        return res.json({ ok: true, translated, translationError, saved, elapsedMs: Date.now() - startedAt });
    } catch (err) {
        log('error', `[custom-route] upload error: ${err.message}`);
        return res.status(400).json({ error: err.message });
    }
});

router.post('/api/custom-sub/extract', async (req, res) => {
    if (!requireAdminToken(req, res)) return;
    try {
        if (!isEmbeddedExtractionConfigured()) {
            return res.status(400).json({ error: 'AIOStreams WebDAV غير مُفعّل بعد (أضف AIOSTREAMS_WEBDAV_USER و AIOSTREAMS_WEBDAV_PASS في .env)' });
        }
        const { imdbId, season = 0, episode = 0, filename = '', force = true } = req.body || {};
        const spec = parseContentSpec(imdbId, season, episode);
        if (!spec) return res.status(400).json({ error: 'معرف IMDB غير صحيح' });
        const job = triggerEmbeddedExtraction({
            imdbId: spec.imdbId, season: spec.season, episode: spec.episode,
            filename, force: Boolean(force)
        });
        return res.json({ ok: true, job });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

router.delete('/api/custom-sub/:id', async (req, res) => {
    if (!requireAdminToken(req, res)) return;
    try {
        const deleted = await deleteCustomSubtitle(req.params.id);
        return res.json({ ok: deleted });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});


router.post('/api/custom-sub/:id/shift', async (req, res) => {
    if (!requireAdminToken(req, res)) return;
    try {
        const row = await getCustomSubtitleById(req.params.id);
        if (!row) return res.status(404).json({ error: 'Subtitle not found' });
        const offsetMs = parseInt(req.body && req.body.offsetMs, 10);
        if (!Number.isFinite(offsetMs) || offsetMs === 0 || Math.abs(offsetMs) > 600000) {
            return res.status(400).json({ error: 'offsetMs must be non-zero within +/-600000ms' });
        }
        const applyAll = req.body && req.body.applyAllEpisode !== false;
        const targets = applyAll
            ? (await getCustomSubtitles(row.imdb_id, row.season, row.episode))
            : [row];
        const shifted = [];
        for (const t of targets) {
            const full = t.content ? t : await getCustomSubtitleById(t.id);
            if (!full || !full.content) continue;
            const newContent = adjustTiming(full.content, 'srt', { offsetMs });
            const saved = await saveCustomSubtitle({
                imdbId: full.imdb_id,
                season: full.season,
                episode: full.episode,
                lang: full.lang,
                releaseName: full.release_name,
                source: full.source,
                content: newContent
            });
            shifted.push(saved);
        }
        return res.json({ ok: true, offsetMs, shifted });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;
