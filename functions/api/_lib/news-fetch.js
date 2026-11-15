/**
 * _lib/news-fetch.js
 * 航空快讯抓取内核（供 /api/news 懒刷新与 /api/news-refresh 手动刷新共用）。
 * ------------------------------------------------------------------
 * 背景：原设计依赖独立定时 Worker（worker/news-cron.js + cron 0 22 * * *），
 *       但该 Worker 从未部署到账号，KV 中 news:last_run 的 trigger 恒为 manual，
 *       导致快讯只能靠人工点「立即刷新」才更新。
 *       此处抽出抓取逻辑，供 Pages Function 在缓存过期时用 waitUntil 后台续期，
 *       无需额外 Worker、无需任何第三方密钥。
 *
 * 绑定要求：NEWS_KV（KV）
 * 不需要任何第三方 API Key：三个源均为公开 RSS / HTML 首页。
 */

export const NEWS_KV_KEY = 'news:latest';
export const LAST_RUN_KEY = 'news:last_run';
export const LOCK_KEY = 'news:refresh_lock';

const KV_TTL = 172800; // 2 天
const LOCK_TTL = 600; // 后台刷新锁 10 分钟（防并发重复抓取）
const MAX_ITEMS_PER_SOURCE = 12;
const MAX_ITEMS_TOTAL = 24;
const SRC_TIMEOUT_MS = 8000;
const SOURCE_RETRIES = 2;
const RETRY_DELAY_MS = 600;

/** 判定缓存是否过期（默认 6 小时） */
export const NEWS_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** 快讯源（与 worker/news-cron.js、news-refresh.js 保持一致） */
const SOURCES = [
  { name: 'Aviation Week', url: 'https://www.aviationweek.com/rss.xml', kind: 'rss' },
  { name: 'AeroTime', url: 'https://www.aerotime.aero/feed', kind: 'rss' },
  { name: '中国民航网', url: 'http://www.caacnews.com.cn/', kind: 'html' }
];

function ymd() {
  const d = new Date();
  const p = (n) => (n < 10 ? '0' : '') + n;
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripCdata(s) {
  return String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };

function decodeEntities(s) {
  return String(s).replace(/&[a-zA-Z#0-9]+;/g, (m) => {
    if (ENT[m]) return ENT[m];
    const mm = /^&#(\d+);$/.exec(m);
    if (mm) return String.fromCharCode(parseInt(mm[1], 10));
    return m;
  });
}

function stripTags(s) {
  return String(s).replace(/<[^>]*>/g, '');
}

function pick(block, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i');
  const m = re.exec(block);
  if (!m) return '';
  let s = stripCdata(m[1]);
  for (let i = 0; i < 2; i++) s = stripTags(decodeEntities(s));
  return s.replace(/\s+/g, ' ').trim();
}

const SNIPPET_MAX = 300;
const SUMMARY_MIN_LEN = 15;

function pickSummary(block, title) {
  let s = pick(block, 'description') || pick(block, 'summary') || pick(block, 'content:encoded') || pick(block, 'content') || '';
  s = decodeEntities(stripTags(decodeEntities(String(s)))).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (t && s.indexOf(t) === 0) {
    s = s.slice(t.length).replace(/^[\s\-–—|·:：,，.。]+/, '').trim();
  }
  const flat = s.replace(/\s+/g, '');
  if (!flat) return '';
  if (flat === t.replace(/\s+/g, '')) return '';
  if (flat.length < SUMMARY_MIN_LEN) return '';
  if (s.length > SNIPPET_MAX) s = s.slice(0, SNIPPET_MAX) + '…';
  return s;
}

function parseFeed(xml) {
  const items = [];
  const raw = String(xml || '');
  const blocks = raw.match(/<item[\s\S]*?<\/item>/gi) || raw.match(/<entry[\s\S]*?<\/entry>/gi) || [];
  for (let i = 0; i < blocks.length; i++) {
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
    const b = blocks[i];
    const title = pick(b, 'title');
    if (!title) continue;
    let link = pick(b, 'link');
    if (!link) {
      const m = /<link[^>]*href="([^"]+)"/i.exec(b);
      if (m) link = decodeEntities(m[1]);
    }
    const time = pick(b, 'pubDate') || pick(b, 'published') || pick(b, 'updated') || pick(b, 'dc:date');
    items.push({ title: title.slice(0, 160), url: link || '', time: time || '', snippet: pickSummary(b, title) });
  }
  return items;
}

const HTML_TITLE_MIN = 6;

function parseHtmlLinks(htmlText, pageUrl) {
  const items = [];
  const text = String(htmlText || '');
  const seen = new Set();
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (items.length >= MAX_ITEMS_PER_SOURCE) break;
    const href = decodeEntities(m[1]).trim();
    const rawTitle = stripTags(decodeEntities(m[2])).replace(/\s+/g, ' ').trim();
    if (!href || !rawTitle) continue;
    const title = rawTitle.slice(0, 160);
    if (title.length < HTML_TITLE_MIN) continue;
    let url = '';
    try {
      url = new URL(href, pageUrl).href;
    } catch (e) {
      continue;
    }
    if (!/^https?:\/\//i.test(url)) continue;
    if (/login|logout|register|javascript:|#|share|sitemap|rss/i.test(url) && !/\.(?:html?|shtml)$/i.test(url)) continue;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ title: title, url: url, time: '', snippet: '' });
  }
  return items;
}

const SUMMARY_FETCH_LIMIT = 8;
const SUMMARY_FETCH_TIMEOUT_MS = 4500;
const SUMMARY_CONCURRENCY = 4;

function extractMetaSummary(htmlText) {
  const head = String(htmlText || '').slice(0, 200 * 1024);
  const patterns = [
    /<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']{10,900})["']/i,
    /<meta[^>]+content=["']([^"']{10,900})["'][^>]*property=["']og:description["']/i,
    /<meta[^>]+name=["'](?:description|Description)["'][^>]*content=["']([^"']{10,900})["']/i,
    /<meta[^>]+content=["']([^"']{10,900})["'][^>]*name=["'](?:description|Description)["']/i,
    /<meta[^>]+name=["']twitter:description["'][^>]*content=["']([^"']{10,900})["']/i
  ];
  for (const re of patterns) {
    const m = re.exec(head);
    if (!m || !m[1]) continue;
    const s = decodeEntities(stripTags(stripCdata(m[1]))).replace(/\s+/g, ' ').trim();
    if (s.length >= SUMMARY_MIN_LEN) return s.slice(0, SNIPPET_MAX);
  }
  return '';
}

async function fetchArticleSummary(url) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SUMMARY_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    if (!res.ok) return '';
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && ct.indexOf('html') < 0) return '';
    const cm = /charset=["']?([\w-]+)/i.exec(ct);
    if (cm && !/^utf-?8$/i.test(cm[1])) return '';
    const buf = await res.arrayBuffer();
    const text = new TextDecoder('utf-8').decode(buf.slice(0, 200 * 1024));
    if (!cm) {
      const meta = /<meta[^>]+charset=["']?\s*([\w-]+)/i.exec(text.slice(0, 4000));
      if (meta && !/^utf-?8$/i.test(meta[1])) return '';
    }
    return extractMetaSummary(text);
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function enrichSummaries(items) {
  const targets = items.slice(0, SUMMARY_FETCH_LIMIT);
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const it = targets[cursor++];
      if (!it || it.snippet) continue;
      const s = await fetchArticleSummary(it.url);
      if (s) it.snippet = s;
    }
  }
  const workers = [];
  for (let i = 0; i < SUMMARY_CONCURRENCY; i++) workers.push(worker());
  await Promise.all(workers);
  return items;
}

async function fetchOnce(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'MarvisNewsBot/1.0 (+https://henry126923.pages.dev)',
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSource(src) {
  let lastError = '';
  for (let attempt = 1; attempt <= SOURCE_RETRIES; attempt++) {
    try {
      const res = await fetchOnce(src.url, SRC_TIMEOUT_MS);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.text();
      const items = src.kind === 'html' ? parseHtmlLinks(body, src.url) : parseFeed(body);
      if (!items.length) throw new Error('解析结果为空');
      return { name: src.name, ok: true, count: items.length, attempts: attempt, error: '', items: items };
    } catch (e) {
      lastError = (e && e.message) ? e.message : '未知错误';
      if (attempt < SOURCE_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  return { name: src.name, ok: false, count: 0, attempts: SOURCE_RETRIES, error: lastError || '抓取失败', items: [] };
}

function mergeItems(successList) {
  const seen = new Set();
  const merged = [];
  for (const s of successList) {
    for (const it of s.items) {
      const key = String(it.url || '').trim().toLowerCase() || String(it.title || '').trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(it);
      if (merged.length >= MAX_ITEMS_TOTAL) return merged;
    }
  }
  return merged;
}

function diagnosticsOf(results) {
  return results.map((r) => ({ name: r.name, ok: r.ok, count: r.count, attempts: r.attempts, error: r.error || '' }));
}

/** 读取缓存（损坏返回 null） */
export async function readNewsCache(env) {
  try {
    const raw = await env.NEWS_KV.get(NEWS_KV_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    return data;
  } catch (e) {
    return null;
  }
}

/** 缓存是否过期：无 updatedAt / 解析失败 / 超过 maxAge 均视为过期 */
export function isNewsStale(data, maxAgeMs = NEWS_MAX_AGE_MS) {
  if (!data) return true;
  if (data.fetched === false) return true;
  const t = Date.parse(data.updatedAt || '');
  if (!t || isNaN(t)) return true;
  return (Date.now() - t) > maxAgeMs;
}

/**
 * 执行一次抓取并写入 KV。
 * @returns {Promise<{ok:boolean,count:number,source:string,items:Array,errors:string[]}>}
 */
export async function runNewsRefresh(env, trigger = 'lazy') {
  const results = await Promise.all(SOURCES.map((src) => fetchSource(src)));
  const okList = results.filter((r) => r.ok && r.items.length);
  const errors = results.filter((r) => !r.ok).map((r) => r.name + '：' + (r.error || '抓取失败'));
  const diagnostics = diagnosticsOf(results);

  if (!okList.length) {
    try {
      await env.NEWS_KV.put(LAST_RUN_KEY, JSON.stringify({
        at: new Date().toISOString(), ok: false, count: 0, trigger: trigger, fallback: true,
        errors: errors, sources: diagnostics
      }), { expirationTtl: KV_TTL });
    } catch (e) {}
    return { ok: false, count: 0, source: '', items: [], errors: errors, sources: diagnostics };
  }

  const items = mergeItems(okList);
  await enrichSummaries(items);
  const payload = {
    updatedAt: new Date().toISOString(),
    date: ymd(),
    source: okList.map((s) => s.name).join(' + '),
    fetched: true,
    count: items.length,
    items: items
  };
  await env.NEWS_KV.put(NEWS_KV_KEY, JSON.stringify(payload), { expirationTtl: KV_TTL });
  try {
    await env.NEWS_KV.put(LAST_RUN_KEY, JSON.stringify({
      at: payload.updatedAt, ok: true, source: payload.source, count: items.length,
      trigger: trigger, sources: diagnostics, errors: errors
    }), { expirationTtl: KV_TTL });
  } catch (e) {}
  return { ok: true, count: items.length, source: payload.source, items: items, errors: errors, sources: diagnostics, updatedAt: payload.updatedAt };
}

/**
 * 懒刷新：缓存过期时加锁后台续期（不阻塞本次响应）。
 * 返回是否成功触发。
 */
export async function maybeRefreshInBackground(env, waitUntil, trigger = 'lazy') {
  if (!env || !env.NEWS_KV) return false;
  try {
    // 防并发锁：10 分钟内已有刷新在进行则跳过
    const locked = await env.NEWS_KV.get(LOCK_KEY);
    if (locked) return false;
    await env.NEWS_KV.put(LOCK_KEY, String(Date.now()), { expirationTtl: LOCK_TTL });
  } catch (e) {
    return false;
  }
  const task = (async () => {
    try {
      await runNewsRefresh(env, trigger);
    } catch (e) {
      // 静默失败，等待下次访问再试
    } finally {
      try { await env.NEWS_KV.delete(LOCK_KEY); } catch (e) {}
    }
  })();
  if (typeof waitUntil === 'function') {
    waitUntil(task);
    return true;
  }
  // 无 waitUntil 时同步等待（兜底，保证数据仍会更新）
  await task;
  return true;
}
