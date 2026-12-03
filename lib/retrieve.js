// lib/retrieve.js — 公开检索（零依赖，Node 标准库 only）
//
// 不登录知乎账号时，Agent 1 用公开渠道检索：
//   - 知乎内容：DuckDuckGo HTML 端点，site:zhihu.com 限定，返回标题/摘要/链接
//   - 全网来源：同一端点，不限定站点
//   - 知乎热榜：今日热榜公开聚合页（tophub.today 知乎节点），解析问题标题与热度
// 若用户配置了知乎开放平台 Access Secret（环境变量 ZHIHU_ACCESS_SECRET，
// 且本机装有 zhihu-cli），则优先走 zhihu-cli 的原生 search zhihu / hot，
// 结果更完整；未配置时自动用公开渠道，并在 README 与界面中注明该局限。
// 所有 HTTP 请求均不带任何凭证；失败时返回空结果并记录原因，不抛错中断流程。

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const CLI_DEFAULT = join(homedir(), '.local/share/zhihu-cli/current/zhihu-cli');
const TOPHUB_ZHIHU = 'https://tophub.today/n/mproPpoq6O';

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x27;/g, "'").replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, '')).trim();
}

async function fetchText(url, timeoutMs = 15000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// DuckDuckGo HTML 端点搜索。出口 IP 会被 DDG 按时间窗口限流（偶发 202 无结果页），
// 因此多端点（html + lite）轮换、多轮重试、拉长间隔；单次提问的检索量很小，
// 正常使用下通常第一轮就能拿到结果。
export async function ddgSearch(query, count = 8) {
  const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const liteUrl = 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(query);
  const attempts = [
    { url, parse: parseDdgHtml },
    { url: liteUrl, parse: parseDdgLite },
    { url, parse: parseDdgHtml },
  ];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    try {
      const html = await fetchText(attempts[i].url, 12000);
      const out = attempts[i].parse(html, count);
      if (out.length > 0) return out;
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 2000 + i * 2000));
  }
  throw lastErr || new Error('DuckDuckGo 未返回结果');
}

function parseDdgHtml(html, count) {
  const out = [];
  const re = /class="result__a"[^>]*href="\/\/duckduckgo\.com\/l\/\?uddg=([^&"]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const snipRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets = [...html.matchAll(snipRe)].map((m) => stripTags(m[1]));
  let i = 0;
  for (const m of html.matchAll(re)) {
    if (out.length >= count) break;
    let target = '';
    try { target = decodeURIComponent(m[1]); } catch { target = ''; }
    if (!target.startsWith('http')) continue;
    out.push({ title: stripTags(m[2]), url: target, snippet: snippets[i] || '' });
    i++;
  }
  return out;
}

function parseDdgLite(html, count) {
  const out = [];
  const re = /class="result-link"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of html.matchAll(re)) {
    if (out.length >= count) break;
    if (!m[1].startsWith('http')) continue;
    out.push({ title: stripTags(m[2]), url: m[1], snippet: '' });
  }
  return out;
}

// Bing HTML 兜底：200 稳定，但结果链接是 Bing 跳转（机器人访问会被拦截页挡住），
// 因此引用链接用「按标题搜 Bing」的搜索页（人类点击可达原文），并在 origin 中标明。
export async function bingSearch(query, count = 8) {
  const url = 'https://www.bing.com/search?q=' + encodeURIComponent(query) + '&count=10';
  const html = await fetchText(url, 20000);
  const out = [];
  const re = /<h2><a[^>]*href="[^"]*"[^>]*>([\s\S]*?)<\/a><\/h2>/g;
  const snipRe = /<p>([\s\S]*?)<\/p>/g;
  const titles = [...html.matchAll(re)].map((m) => stripTags(m[1]));
  const snips = [...html.matchAll(snipRe)].map((m) => stripTags(m[1])).filter((s) => s.length > 20);
  titles.slice(0, count).forEach((t, i) => {
    if (!t) return;
    out.push({
      title: t,
      url: 'https://www.bing.com/search?q=' + encodeURIComponent(t),
      snippet: snips[i] || '',
      viaBing: true,
    });
  });
  return out;
}

function zhihuCliPath() {
  if (process.env.ZHIHU_CLI && existsSync(process.env.ZHIHU_CLI)) return process.env.ZHIHU_CLI;
  if (process.env.ZHIHU_ACCESS_SECRET && existsSync(CLI_DEFAULT)) return CLI_DEFAULT;
  return null;
}

function runCli(args, timeoutMs = 30000) {
  const cli = zhihuCliPath();
  return new Promise((resolve, reject) => {
    execFile(cli, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: { ...process.env } }, (err, stdout) => {
      if (err) return reject(new Error(`zhihu-cli 调用失败: ${err.message}`));
      try { resolve(JSON.parse(String(stdout))); } catch { reject(new Error('zhihu-cli 返回非 JSON')); }
    });
  });
}

// 知乎原生检索（需 Access Secret）；失败时返回 null，由调用方走公开渠道。
export async function cliSearchZhihu(query, count = 8) {
  if (!zhihuCliPath()) return null;
  try {
    const res = await runCli(['search', 'zhihu', '--query', query, '--count', String(count)]);
    const data = res?.Data || res?.data || [];
    const items = Array.isArray(data) ? data : data?.items || [];
    return items.slice(0, count).map((it) => ({
      title: it.Title || it.title || '', url: it.Url || it.url || '',
      snippet: it.ContentText || it.contentText || it.Summary || '', author: it.AuthorName || it.authorName || '',
      origin: 'zhihu-cli',
    })).filter((x) => x.url);
  } catch {
    return null;
  }
}

export async function cliHot(limit = 10) {
  if (!zhihuCliPath()) return null;
  try {
    const res = await runCli(['hot', '--limit', String(limit)]);
    const data = res?.Data || res?.data || [];
    const items = Array.isArray(data) ? data : data?.items || [];
    return items.slice(0, limit).map((it) => ({
      title: it.Title || it.title || '', url: it.Url || it.url || '',
      heat: it.Heat || it.heat || '', origin: 'zhihu-cli',
    })).filter((x) => x.title);
  } catch {
    return null;
  }
}

// 公开聚合页解析知乎热榜。
export async function publicHot(limit = 10) {
  const html = await fetchText(TOPHUB_ZHIHU);
  const out = [];
  const seen = new Set();
  const re = /<a href="https:\/\/www\.zhihu\.com\/question\/(\d+)"[^>]*>([^<]+)<\/a>[\s\S]{0,400}?<div class="item-desc">([^<]*)<\/div>/g;
  for (const m of html.matchAll(re)) {
    if (out.length >= limit) break;
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ title: stripTags(m[2]), url: `https://www.zhihu.com/question/${m[1]}`, heat: stripTags(m[3]), origin: 'tophub' });
  }
  return out;
}

export async function getHot(limit = 10) {
  const viaCli = await cliHot(limit);
  if (viaCli && viaCli.length > 0) return { items: viaCli, source: 'zhihu-cli' };
  try {
    const items = await publicHot(limit);
    if (items.length > 0) return { items, source: 'tophub.today 公开聚合' };
  } catch (e) {
    return { items: [], source: 'none', error: String(e.message || e) };
  }
  return { items: [], source: 'none', error: '热榜暂不可用' };
}

// Agent 1 的一轮检索：知乎站内 + 全网，各取若干条，统一去重。
export async function searchRound(query, count = 6) {
  const sources = [];
  const errors = [];
  const cliRes = await cliSearchZhihu(query, count);
  if (cliRes && cliRes.length > 0) {
    sources.push(...cliRes);
  } else {
    try {
      const zh = await ddgSearch(`site:zhihu.com ${query}`, count);
      sources.push(...zh.map((s) => ({ ...s, origin: 'zhihu-public' })));
    } catch (e) {
      errors.push('知乎检索（DDG）失败: ' + (e.message || e));
      try {
        const zh = await bingSearch(`site:zhihu.com ${query}`, count);
        sources.push(...zh.map((s) => ({ ...s, origin: 'zhihu-bing' })));
      } catch (e2) { errors.push('知乎检索（Bing）失败: ' + (e2.message || e2)); }
    }
  }
  try {
    const web = await ddgSearch(query, count);
    sources.push(...web.map((s) => ({ ...s, origin: 'web' })));
  } catch (e) {
    errors.push('全网检索（DDG）失败: ' + (e.message || e));
    try {
      const web = await bingSearch(query, count);
      sources.push(...web.map((s) => ({ ...s, origin: 'web-bing' })));
    } catch (e2) { errors.push('全网检索（Bing）失败: ' + (e2.message || e2)); }
  }
  const seen = new Set();
  const deduped = sources.filter((s) => {
    if (!s.url || seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });
  return { sources: deduped, errors };
}
