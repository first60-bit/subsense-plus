'use strict';

/**
 * Background pre-warm: finds NEW episode releases in the AIOStreams Usenet library that have no
 * subtitles anywhere, then extracts + translates them before the user presses play.
 * Uses exactly the same condition as on-demand playback (all providers return nothing).
 *
 * Env: PREWARM_ENABLED (default true), PREWARM_INTERVAL_MIN (30), PREWARM_MAX_AGE_DAYS (3),
 *      PREWARM_MAX_PER_CYCLE (2), PREWARM_MAX_PER_DAY (12)
 */

const cluster = require('cluster');
const { log } = require('../utils');
const { metaDb } = require('../infra/db');
const ex = require('./embeddedExtractor');

const INTERVAL_MS = (parseInt(process.env.PREWARM_INTERVAL_MIN, 10) || 30) * 60 * 1000;
const MAX_AGE_MS = (parseInt(process.env.PREWARM_MAX_AGE_DAYS, 10) || 3) * 86400 * 1000;
const MAX_PER_CYCLE = parseInt(process.env.PREWARM_MAX_PER_CYCLE, 10) || 2;
const MAX_PER_DAY = parseInt(process.env.PREWARM_MAX_PER_DAY, 10) || 12;
const MAX_ATTEMPTS = 3;
const RETRY_COOLDOWN_S = 3600;
const JOB_WAIT_MS = 25 * 60 * 1000;
const EP_RE = /^(.*?)[. _-]+S(\d{1,2})E(\d{1,3})\b/i;

const state = { enabled: false, running: false, lastRunAt: 0, lastSummary: null };
const imdbCache = new Map();

const norm = (t) => String(t || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

async function resolveImdb(rawTitle) {
    const clean = String(rawTitle).replace(/[._]+/g, ' ').replace(/\s+(19|20)\d{2}\s*$/, '').trim();
    const key = norm(clean);
    if (!key) return null;
    if (imdbCache.has(key)) return imdbCache.get(key);
    let found = null;
    try {
        const res = await fetch(`https://v3-cinemeta.strem.io/catalog/series/top/search=${encodeURIComponent(clean)}.json`, {
            signal: AbortSignal.timeout(10000)
        });
        if (res.ok) {
            const j = await res.json();
            const hit = (j.metas || []).find(m => m && m.imdb_id && norm(m.name) === key);
            found = hit ? hit.imdb_id : null;
        }
    } catch (err) {
        log('debug', `[prewarm] cinemeta lookup failed for "${clean}": ${err.message}`);
        return null;
    }
    imdbCache.set(key, found);
    return found;
}

async function getRow(name) {
    const r = await metaDb.execute({ sql: 'SELECT status, attempts, updated_at FROM prewarm_seen WHERE name = ?', args: [name] });
    return r.rows[0] || null;
}

async function setRow(name, status, extra = {}) {
    await metaDb.execute({
        sql: `INSERT INTO prewarm_seen (name, status, attempts, imdb_id, season, episode, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, strftime('%s','now'))
              ON CONFLICT(name) DO UPDATE SET status = excluded.status, attempts = excluded.attempts,
                imdb_id = coalesce(excluded.imdb_id, prewarm_seen.imdb_id),
                season = coalesce(excluded.season, prewarm_seen.season),
                episode = coalesce(excluded.episode, prewarm_seen.episode),
                updated_at = strftime('%s','now')`,
        args: [name, status, extra.attempts || 0, extra.imdbId || null, extra.season ?? null, extra.episode ?? null]
    });
}

async function doneToday() {
    const r = await metaDb.execute("SELECT count(*) c FROM prewarm_seen WHERE status = 'done' AND updated_at > strftime('%s','now') - 86400");
    return r.rows[0].c || 0;
}

async function waitForJob(imdbId, season, episode) {
    const t0 = Date.now();
    await new Promise(r => setTimeout(r, 3000));
    while (Date.now() - t0 < JOB_WAIT_MS) {
        const job = ex.getExtractionJob(imdbId, season, episode);
        if (!job) return { ok: false, error: 'job vanished' };
        if (job.status === 'done') return { ok: true };
        if (job.status === 'error') return { ok: false, error: job.error };
        await new Promise(r => setTimeout(r, 10000));
    }
    return { ok: false, error: 'timeout' };
}

async function processOne(folder) {
    const m = folder.name.match(EP_RE);
    if (!m) return 'skip';
    const season = parseInt(m[2], 10);
    const episode = parseInt(m[3], 10);
    const prev = await getRow(folder.name);
    const attempts = prev ? prev.attempts : 0;

    const imdbId = await resolveImdb(m[1]);
    if (!imdbId) {
        await setRow(folder.name, 'no_imdb', { attempts: attempts + 1, season, episode });
        return 'no_imdb';
    }

    const have = await ex.getCustomSubtitles(imdbId, season, episode, ['ara']);
    if (have.length > 0) {
        await setRow(folder.name, 'done', { attempts, imdbId, season, episode });
        return 'already';
    }

    const { handleSubtitlesRequest } = require('../handlers/subtitles');
    const res = await handleSubtitlesRequest(
        { type: 'series', id: `${imdbId}:${season}:${episode}`, extra: { filename: `${folder.name}.mkv` } },
        { languages: ['eng', 'ara'], _userAgent: 'subsense-prewarm', _isInternalRequest: true }
    );
    const subs = (res && res.subtitles) || [];
    const external = subs.filter(s => !/^subsense-(custom|extracting)/.test(String(s.id || '')));
    if (external.length > 0) {
        await setRow(folder.name, 'has_subs', { attempts, imdbId, season, episode });
        return 'has_subs';
    }
    if (subs.some(s => String(s.id).startsWith('subsense-custom'))) {
        await setRow(folder.name, 'done', { attempts, imdbId, season, episode });
        return 'already';
    }
    if (!subs.some(s => String(s.id).startsWith('subsense-extracting'))) {
        await setRow(folder.name, 'failed', { attempts: attempts + 1, imdbId, season, episode });
        return 'not_started';
    }

    log('info', `[prewarm] extracting ${imdbId} S${season}E${episode} (${folder.name})`);
    const out = await waitForJob(imdbId, season, episode);
    await setRow(folder.name, out.ok ? 'done' : 'failed', { attempts: out.ok ? attempts : attempts + 1, imdbId, season, episode });
    log(out.ok ? 'info' : 'warn', `[prewarm] ${out.ok ? 'done' : 'failed (' + out.error + ')'} ${imdbId} S${season}E${episode}`);
    return out.ok ? 'done' : 'failed';
}

async function runCycle() {
    if (state.running) return;
    state.running = true;
    const summary = { scanned: 0, candidates: 0, processed: 0, results: {} };
    try {
        const { baseUrl, authHeader } = ex.getWebdavConfig();
        const entries = await ex.propfindDir(`${baseUrl}/usenet/content/`, authHeader);
        const now = Date.now();
        const recent = entries
            .filter(e => e.isDir && e.mtime && now - e.mtime <= MAX_AGE_MS && EP_RE.test(e.name))
            .sort((a, b) => b.mtime - a.mtime);
        summary.scanned = entries.length;

        const budgetToday = MAX_PER_DAY - await doneToday();
        let budget = Math.min(MAX_PER_CYCLE, budgetToday);
        const nowS = Math.floor(now / 1000);

        for (const folder of recent) {
            const prev = await getRow(folder.name);
            if (prev && (prev.status === 'done' || prev.status === 'has_subs')) continue;
            if (prev && prev.attempts >= MAX_ATTEMPTS) continue;
            if (prev && nowS - prev.updated_at < RETRY_COOLDOWN_S) continue;
            summary.candidates++;
            if (budget <= 0) break;
            try {
                const r = await processOne(folder);
                summary.results[r] = (summary.results[r] || 0) + 1;
                if (r === 'done' || r === 'failed' || r === 'not_started') { budget--; summary.processed++; }
            } catch (err) {
                log('warn', `[prewarm] ${folder.name}: ${err.message}`);
                summary.results.error = (summary.results.error || 0) + 1;
            }
        }
    } catch (err) {
        summary.error = err.message;
        log('warn', `[prewarm] cycle failed: ${err.message}`);
    } finally {
        state.running = false;
        state.lastRunAt = Date.now();
        state.lastSummary = summary;
        log('info', `[prewarm] cycle: ${JSON.stringify(summary)}`);
    }
}

function start() {
    if (process.env.PREWARM_ENABLED === 'false') { log('info', '[prewarm] disabled by PREWARM_ENABLED=false'); return; }
    if (cluster.isWorker && cluster.worker.id !== 1) return;
    if (!ex.isEmbeddedExtractionConfigured() || !process.env.GEMINI_API_KEY) {
        log('info', '[prewarm] not started (WebDAV or Gemini key not configured)');
        return;
    }
    state.enabled = true;
    setTimeout(() => runCycle().catch(() => {}), 2 * 60 * 1000).unref();
    setInterval(() => runCycle().catch(() => {}), INTERVAL_MS).unref();
    log('info', `[prewarm] started: every ${INTERVAL_MS / 60000}min, max ${MAX_PER_CYCLE}/cycle, ${MAX_PER_DAY}/day, window ${MAX_AGE_MS / 86400000}d`);
}

function getPrewarmStatus() {
    return { enabled: state.enabled, running: state.running, lastRunAt: state.lastRunAt || null, lastSummary: state.lastSummary };
}

module.exports = { start, runCycle, getPrewarmStatus, resolveImdb };
