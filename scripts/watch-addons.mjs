#!/usr/bin/env node
/**
 * Zero-dependency Stremio subtitle addon watcher for SubSense+.
 * Checks manifest.json versions/descriptions and optional GitHub Releases/Commits
 * against docs/addons-watchlist.json without touching the running server.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const USER_AGENT = 'SubSensePlus-AddonWatcher/1.0';
const TIMEOUT_MS = 15000;

function parseArgs(argv) {
  const opts = {
    watchlist: 'docs/addons-watchlist.json',
    update: false,
    init: false,
    forceReport: false,
    markdownOut: null,
    summaryOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--watchlist' && argv[i + 1]) opts.watchlist = argv[++i];
    else if (arg === '--update') opts.update = true;
    else if (arg === '--init') opts.init = true;
    else if (arg === '--force-report') opts.forceReport = true;
    else if (arg === '--markdown-out' && argv[i + 1]) opts.markdownOut = argv[++i];
    else if (arg === '--summary-out' && argv[i + 1]) opts.summaryOut = argv[++i];
  }
  return opts;
}

async function fetchJson(url, extraHeaders = {}, allow404 = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        ...extraHeaders,
      },
    });
    if (allow404 && res.status === 404) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeDescription(desc) {
  return String(desc || '').trim().replace(/\s+/g, ' ');
}

function hashText(text) {
  if (!text) return null;
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function githubHeaders() {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

async function inspectAddon(addon) {
  const errors = [];
  let manifestVersion = null;
  let manifestDescHash = null;
  let manifestDescPreview = null;

  try {
    const { data } = await fetchJson(addon.manifest_url);
    manifestVersion = data?.version ? String(data.version) : null;
    const normDesc = normalizeDescription(data?.description);
    manifestDescHash = hashText(normDesc);
    manifestDescPreview = normDesc ? normDesc.slice(0, 180) : null;
  } catch (err) {
    errors.push({ addon_id: addon.id, source: 'manifest', url: addon.manifest_url, error: err.message });
  }

  let githubLatestTag = null;
  let githubReleaseUrl = null;
  let githubReleaseBody = null;
  let githubLatestSha = null;
  let githubLastCommitAt = null;
  let githubCommitUrl = null;
  let githubCommitMessages = [];

  if (addon.github_repo) {
    const headers = githubHeaders();
    try {
      const rel = await fetchJson(
        `https://api.github.com/repos/${addon.github_repo}/releases/latest`,
        headers,
        true
      );
      if (rel.data) {
        githubLatestTag = rel.data.tag_name ? String(rel.data.tag_name) : null;
        githubReleaseUrl = rel.data.html_url || null;
        githubReleaseBody = rel.data.body ? String(rel.data.body).trim().slice(0, 600) : null;
      }
    } catch (err) {
      errors.push({ addon_id: addon.id, source: 'github_release', url: addon.github_repo, error: err.message });
    }

    try {
      const commits = await fetchJson(
        `https://api.github.com/repos/${addon.github_repo}/commits?per_page=3`,
        headers,
        false
      );
      if (Array.isArray(commits.data) && commits.data.length > 0) {
        const head = commits.data[0];
        githubLatestSha = head.sha ? String(head.sha).slice(0, 7) : null;
        githubLastCommitAt = head.commit?.author?.date || head.commit?.committer?.date || null;
        githubCommitUrl = head.html_url || null;
        githubCommitMessages = commits.data
          .map((c) => String(c.commit?.message || '').split('\n')[0].trim())
          .filter(Boolean);
      }
    } catch (err) {
      errors.push({ addon_id: addon.id, source: 'github_commits', url: addon.github_repo, error: err.message });
    }
  }

  return {
    manifestVersion,
    manifestDescHash,
    manifestDescPreview,
    githubLatestTag,
    githubReleaseUrl,
    githubReleaseBody,
    githubLatestSha,
    githubLastCommitAt,
    githubCommitUrl,
    githubCommitMessages,
    errors,
  };
}

function buildMarkdownReport({ checkedAt, addons, changes, errors, forceReport }) {
  const dateLabel = checkedAt.slice(0, 10);
  const lines = [];
  lines.push(`# تقرير متابعة إضافات الترجمة (${dateLabel})`);
  lines.push('');
  lines.push(`- **وقت الفحص:** \`${checkedAt}\``);
  lines.push(`- **عدد الإضافات المراقبة:** ${addons.length}`);
  lines.push(`- **التحديثات المكتشفة:** ${changes.length}`);
  lines.push(`- **الأخطاء المؤقتة:** ${errors.length}`);
  lines.push('');

  if (changes.length > 0) {
    lines.push('## التحديثات المكتشفة');
    lines.push('');
    for (const ch of changes) {
      lines.push(`### ${ch.name} (\`${ch.id}\`)`);
      for (const item of ch.diffs) {
        lines.push(`- **${item.field}:** \`${item.from ?? 'none'}\` → \`${item.to ?? 'none'}\``);
      }
      lines.push(`- **صفحة الإضافة:** ${ch.directory_url}`);
      lines.push(`- **ملف Manifest:** ${ch.manifest_url}`);
      if (ch.github_repo) {
        lines.push(`- **مستودع GitHub:** https://github.com/${ch.github_repo}`);
        if (ch.compare_url) {
          lines.push(`- **مقارنة التغييرات:** ${ch.compare_url}`);
        }
        if (ch.github_release_url) {
          lines.push(`- **الإصدار الأخير:** ${ch.github_release_url}`);
        }
        if (ch.github_release_body) {
          lines.push('');
          lines.push('> ' + ch.github_release_body.replace(/\r?\n/g, '\n> '));
        }
        if (ch.github_commit_messages?.length) {
          lines.push('- **أحدث الـ Commits:**');
          for (const msg of ch.github_commit_messages) {
            lines.push(`  - ${msg}`);
          }
        }
      }
      if (ch.manifest_description_preview) {
        lines.push(`- **ملخص الوصف الحالي:** ${ch.manifest_description_preview}`);
      }
      lines.push('');
    }
  } else if (forceReport) {
    lines.push('## لقطة الحالة الحالية (لا توجد تغييرات جديدة)');
    lines.push('');
    lines.push('| الإضافة | التصنيف | إصدار Manifest | GitHub SHA / Tag |');
    lines.push('| --- | --- | --- | --- |');
    for (const addon of addons) {
      const st = addon.state || {};
      const ghInfo = addon.github_repo
        ? `${st.github_latest_tag || '-'} / ${st.github_latest_sha || '-'}`
        : 'مغلق المصدر';
      lines.push(`| [${addon.name}](${addon.directory_url}) | \`${addon.category}\` | \`${st.manifest_version || '-'}\` | \`${ghInfo}\` |`);
    }
    lines.push('');
  }

  if (errors.length > 0) {
    lines.push('## أخطاء فحص مؤقتة');
    lines.push('');
    for (const err of errors) {
      lines.push(`- \`${err.addon_id}\` (${err.source}): ${err.error}`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('للمراجعة والدمج في SubSense+: اطلب من Antigravity مراجعة هذه التذكرة واقتراح التحسينات القابلة للدمج.');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const watchlistPath = path.resolve(opts.watchlist);
  const raw = await fs.readFile(watchlistPath, 'utf8');
  const watchlist = JSON.parse(raw);

  const checkedAt = new Date().toISOString();
  const changes = [];
  const allErrors = [];
  let stateMutated = false;

  for (const addon of watchlist.addons) {
    const prev = addon.state || {};
    const isBaseline = opts.init || !prev.last_checked_at;
    const live = await inspectAddon(addon);
    allErrors.push(...live.errors);

    const nextState = {
      last_checked_at: checkedAt,
      manifest_version: live.manifestVersion ?? prev.manifest_version ?? null,
      manifest_description_hash: live.manifestDescHash ?? prev.manifest_description_hash ?? null,
      manifest_description_preview: live.manifestDescPreview ?? prev.manifest_description_preview ?? null,
      github_latest_tag: live.githubLatestTag ?? prev.github_latest_tag ?? null,
      github_latest_sha: live.githubLatestSha ?? prev.github_latest_sha ?? null,
      github_last_commit_at: live.githubLastCommitAt ?? prev.github_last_commit_at ?? null,
    };

    const diffs = [];
    if (!isBaseline) {
      if (prev.manifest_version && live.manifestVersion && prev.manifest_version !== live.manifestVersion) {
        diffs.push({ field: 'Manifest Version', from: prev.manifest_version, to: live.manifestVersion });
      }
      if (
        prev.manifest_description_hash &&
        live.manifestDescHash &&
        prev.manifest_description_hash !== live.manifestDescHash
      ) {
        diffs.push({
          field: 'Manifest Description',
          from: prev.manifest_description_hash,
          to: live.manifestDescHash,
        });
      }
      if (prev.github_latest_tag && live.githubLatestTag && prev.github_latest_tag !== live.githubLatestTag) {
        diffs.push({ field: 'GitHub Release Tag', from: prev.github_latest_tag, to: live.githubLatestTag });
      }
      if (prev.github_latest_sha && live.githubLatestSha && prev.github_latest_sha !== live.githubLatestSha) {
        diffs.push({ field: 'GitHub Commit SHA', from: prev.github_latest_sha, to: live.githubLatestSha });
      }
    }

    if (diffs.length > 0) {
      stateMutated = true;
      changes.push({
        id: addon.id,
        name: addon.name,
        directory_url: addon.directory_url,
        manifest_url: addon.manifest_url,
        github_repo: addon.github_repo,
        compare_url:
          addon.github_repo && prev.github_latest_sha && live.githubLatestSha && prev.github_latest_sha !== live.githubLatestSha
            ? `https://github.com/${addon.github_repo}/compare/${prev.github_latest_sha}...${live.githubLatestSha}`
            : null,
        github_release_url: live.githubReleaseUrl,
        github_release_body: live.githubReleaseBody,
        github_commit_messages: live.githubCommitMessages,
        manifest_description_preview: nextState.manifest_description_preview,
        diffs,
      });
    }

    if (isBaseline || diffs.length > 0) {
      addon.state = nextState;
      if (isBaseline) stateMutated = true;
    }
  }

  if (opts.update && stateMutated) {
    watchlist.updated_at = checkedAt;
    await fs.writeFile(watchlistPath, JSON.stringify(watchlist, null, 2) + '\n', 'utf8');
  }

  const summary = {
    checked_at: checkedAt,
    total: watchlist.addons.length,
    change_count: changes.length,
    error_count: allErrors.length,
    has_updates: changes.length > 0,
    changes,
    errors: allErrors,
  };

  if (opts.summaryOut) {
    await fs.writeFile(path.resolve(opts.summaryOut), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }

  if (opts.markdownOut && (changes.length > 0 || opts.forceReport)) {
    const md = buildMarkdownReport({
      checkedAt,
      addons: watchlist.addons,
      changes,
      errors: allErrors,
      forceReport: opts.forceReport,
    });
    await fs.writeFile(path.resolve(opts.markdownOut), md, 'utf8');
  }

  console.log(
    `Checked ${summary.total} addons: ${summary.change_count} updated, ${summary.error_count} errors`
  );
}

main().catch((err) => {
  console.error('Addon watcher failed:', err);
  process.exit(1);
});
