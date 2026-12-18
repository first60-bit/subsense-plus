#!/usr/bin/env node
/**
 * Zero-dependency AIOMetadata release watcher.
 * Checks JigSawFr/aiometadata-docker latest release and fetches upstream
 * cedya77/aiometadata release notes against docs/aiometadata-watch.json.
 */

import fs from "node:fs/promises";
import path from "node:path";

const USER_AGENT = "SubSensePlus-AIOMetadataWatcher/1.0";
const TIMEOUT_MS = 15000;

function parseArgs(argv) {
  const opts = {
    state: "docs/aiometadata-watch.json",
    update: false,
    forceReport: false,
    markdownOut: null,
    summaryOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--state" && argv[i + 1]) opts.state = argv[++i];
    else if (arg === "--update") opts.update = true;
    else if (arg === "--force-report") opts.forceReport = true;
    else if (arg === "--markdown-out" && argv[i + 1]) opts.markdownOut = argv[++i];
    else if (arg === "--summary-out" && argv[i + 1]) opts.summaryOut = argv[++i];
  }
  return opts;
}

function githubHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

async function fetchJson(url, allow404 = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: githubHeaders(),
    });
    if (allow404 && res.status === 404) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return { status: res.status, data: await res.json() };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUpstreamRelease(upstreamRepo, tag) {
  const byTag = await fetchJson(
    `https://api.github.com/repos/${upstreamRepo}/releases/tags/${encodeURIComponent(tag)}`,
    true
  );
  if (byTag.data) return byTag.data;

  const latest = await fetchJson(
    `https://api.github.com/repos/${upstreamRepo}/releases/latest`,
    true
  );
  if (latest.data && latest.data.tag_name === tag) {
    return latest.data;
  }
  return null;
}

function quoteMarkdown(text, maxLen = 3500) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return "";
  const clipped =
    trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}\n\n... (مقتطع)` : trimmed;
  return clipped
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function buildMarkdownReport({
  checkedAt,
  prevTag,
  latestTag,
  publishedAt,
  hasUpdate,
  dockerReleaseUrl,
  upstreamReleaseUrl,
  releaseBody,
}) {
  const lines = [];
  lines.push(
    hasUpdate
      ? `# تحديث جديد لـ AIOMetadata (${latestTag})`
      : `# تقرير حالة AIOMetadata (${latestTag})`
  );
  lines.push("");
  lines.push(`- **وقت الفحص:** \`${checkedAt}\``);
  lines.push(`- **الإصدار السابق:** \`${prevTag || "none"}\``);
  lines.push(`- **الإصدار الأحدث:** \`${latestTag}\``);
  lines.push(`- **تاريخ النشر:** \`${publishedAt || "-"}\``);
  lines.push(`- **إصدار صورة Docker:** ${dockerReleaseUrl}`);
  lines.push(`- **إصدار المستودع الأصلي:** ${upstreamReleaseUrl}`);
  lines.push("");

  if (releaseBody) {
    lines.push("## ملاحظات الإصدار (Changelog)");
    lines.push("");
    lines.push(quoteMarkdown(releaseBody, 3500));
    lines.push("");
  }

  lines.push("## تنبيه قبل التحديث اليدوي");
  lines.push("");
  lines.push(
    "- راجع ملاحظات الإصدار أعلاه للتأكد من عدم وجود تغييرات كاسرة في المتغيرات البيئية أو قاعدة البيانات (مثل `DATABASE_URI` و `REDIS_URL`)."
  );
  lines.push(
    "- خذ نسخة احتياطية من مجلد البيانات `aiometadata/data` قبل سحب الصورة الجديدة وإعادة تشغيل الحاوية."
  );
  lines.push("");
  lines.push("---");
  lines.push(
    "للتحديث الآمن مع نسخة احتياطية: اطلب من Antigravity مراجعة التغييرات وتحديث AIOMetadata."
  );
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const statePath = path.resolve(opts.state);
  const state = JSON.parse(await fs.readFile(statePath, "utf8"));

  const checkedAt = new Date().toISOString();
  const dockerRes = await fetchJson(
    `https://api.github.com/repos/${state.docker_repo}/releases/latest`
  );
  const dockerRelease = dockerRes.data;
  const latestTag = dockerRelease?.tag_name ? String(dockerRelease.tag_name) : null;
  if (!latestTag) {
    throw new Error(`No tag_name returned from ${state.docker_repo}/releases/latest`);
  }

  const prevTag = state.last_seen_tag || null;
  const publishedAt = dockerRelease.published_at || null;
  const hasUpdate = Boolean(latestTag && latestTag !== prevTag);
  const dockerReleaseUrl =
    dockerRelease.html_url ||
    `https://github.com/${state.docker_repo}/releases/tag/${latestTag}`;
  const upstreamReleaseUrlDefault = `https://github.com/${state.upstream_repo}/releases/tag/${latestTag}`;

  let upstreamRelease = null;
  let upstreamReleaseUrl = upstreamReleaseUrlDefault;

  if (hasUpdate || opts.forceReport) {
    upstreamRelease = await fetchUpstreamRelease(state.upstream_repo, latestTag);
    if (upstreamRelease?.html_url) {
      upstreamReleaseUrl = upstreamRelease.html_url;
    }

    if (opts.markdownOut) {
      const releaseBody = upstreamRelease?.body || dockerRelease.body || "";
      const md = buildMarkdownReport({
        checkedAt,
        prevTag,
        latestTag,
        publishedAt,
        hasUpdate,
        dockerReleaseUrl,
        upstreamReleaseUrl,
        releaseBody,
      });
      await fs.writeFile(path.resolve(opts.markdownOut), md, "utf8");
    }
  }

  const summary = {
    checked_at: checkedAt,
    has_update: hasUpdate,
    prev_tag: prevTag,
    latest_tag: latestTag,
    published_at: publishedAt,
    docker_release_url: dockerReleaseUrl,
    upstream_release_url: upstreamReleaseUrl,
  };

  if (opts.summaryOut) {
    await fs.writeFile(
      path.resolve(opts.summaryOut),
      JSON.stringify(summary, null, 2) + "\n",
      "utf8"
    );
  }

  if (opts.update && hasUpdate) {
    state.last_seen_tag = latestTag;
    state.last_seen_published_at = publishedAt;
    state.last_checked_at = checkedAt;
    await fs.writeFile(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
  }

  console.log(
    `AIOMetadata check: prev=${prevTag}, latest=${latestTag}, has_update=${hasUpdate}`
  );
}

main().catch((err) => {
  console.error("AIOMetadata watcher failed:", err);
  process.exit(1);
});
