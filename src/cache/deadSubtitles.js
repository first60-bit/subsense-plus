"use strict";

const crypto = require("crypto");
const { redis, isHealthy, safe } = require("../infra/redis");
const { log } = require("../utils");

const PREFIX = "ss:dead:";
const TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const MEM_MAX = 1500;
const VOLATILE_PARAMS = ["key", "k", "tok", "tk", "sig", "exp", "filename"];

const memDead = new Set();

function unwrapInnerUrl(rawUrl) {
    let cur = String(rawUrl || "").trim();
    if (!cur) return "";
    // Unwrap /api/sync-proxy?url=... if present
    try {
        const u = new URL(cur);
        if (u.pathname.includes("/sync-proxy") && u.searchParams.get("url")) {
            cur = u.searchParams.get("url");
        }
    } catch (_) {}
    // Unwrap /api/subtitle/:fmt/<encodedUrl> if present
    const m = cur.match(/\/api\/subtitle\/[^/]+\/(https?(?::|%3A).*)$/i);
    if (m) {
        try { cur = decodeURIComponent(m[1]); } catch (_) { cur = m[1]; }
    }
    return cur;
}

function deadHashForUrl(rawUrl) {
    const inner = unwrapInnerUrl(rawUrl);
    if (!inner) return null;
    let canonical = inner;
    try {
        const u = new URL(inner);
        for (const p of VOLATILE_PARAMS) u.searchParams.delete(p);
        u.searchParams.sort();
        canonical = `${u.pathname}?${u.searchParams.toString()}`;
    } catch (_) {}
    return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

async function recordDeadSubtitleUrl(rawUrl) {
    const h = deadHashForUrl(rawUrl);
    if (!h) return;
    memDead.add(h);
    if (memDead.size > MEM_MAX) {
        memDead.delete(memDead.values().next().value);
    }
    if (isHealthy()) {
        await safe(() => redis.set(PREFIX + h, "1", "EX", TTL_SECONDS));
    }
    log("info", `[deadSub] hid broken/missing archive (${h.slice(0, 10)})`);
}

async function filterDeadSubtitles(subtitles) {
    if (!Array.isArray(subtitles) || subtitles.length === 0) return subtitles;
    const hashes = subtitles.map((s) => (s && s.url ? deadHashForUrl(s.url) : null));

    const toCheckRedis = [];
    const redisIdxMap = [];
    for (let i = 0; i < hashes.length; i++) {
        const h = hashes[i];
        if (!h || memDead.has(h)) continue;
        toCheckRedis.push(PREFIX + h);
        redisIdxMap.push(h);
    }

    if (toCheckRedis.length > 0 && isHealthy()) {
        const vals = await safe(() => redis.mget(...toCheckRedis));
        if (Array.isArray(vals)) {
            for (let i = 0; i < vals.length; i++) {
                if (vals[i]) {
                    memDead.add(redisIdxMap[i]);
                }
            }
        }
    }

    return subtitles.filter((_, i) => !hashes[i] || !memDead.has(hashes[i]));
}

async function getDeadSubtitlesCount() {
    let redisCount = null;
    if (isHealthy()) {
        redisCount = await safe(async () => {
            let cursor = "0";
            let total = 0;
            for (let i = 0; i < 8; i++) {
                const res = await redis.scan(cursor, "MATCH", PREFIX + "*", "COUNT", 200);
                cursor = res[0];
                total += (res[1] || []).length;
                if (cursor === "0") break;
            }
            return total;
        });
    }
    return { memoryCount: memDead.size, redisCount };
}

module.exports = {
    deadHashForUrl,
    recordDeadSubtitleUrl,
    filterDeadSubtitles,
    getDeadSubtitlesCount
};
