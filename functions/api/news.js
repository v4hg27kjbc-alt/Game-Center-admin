/**
 * GET /api/news
 * 返回 KV（绑定名 NEWS_KV）中的每日航空快讯缓存。
 * 缓存 key：news:latest，值结构：{ updatedAt, date, source, items: [{ title, url, time, snippet }] }
 *
 * 自愈刷新（v-fix1115）：
 *   原设计的定时 Worker（worker/news-cron.js）从未部署到账号，KV 中 news:last_run 的
 *   trigger 恒为 manual，快讯只能靠人工点「立即刷新」才更新。
 *   现改为「读取时自愈」：缓存超过 NEWS_MAX_AGE_MS（6 小时）或缺失时，
 *   用 ctx.waitUntil 在后台抓取并写回 KV，本次先返回旧数据，下次访问即为新数据；
 *   用 KV 锁 news:refresh_lock 防并发重复抓取。
 *   因此自动更新不依赖定时器，也不需要任何第三方 API Key。
 *
 * 绑定要求：NEWS_KV（KV）
 */

import { preflight, json, fail, errText } from './_utils.js';

export const NEWS_KV_KEY = 'news:latest';
const LAST_RUN_KEY = 'news:last_run';
const LOCK_KEY = 'news:refresh_lock';
const PROBE_KEY = 'news:probe';

const KV_TTL = 172800; // 2 天
const LOCK_TTL = 600; // 刷新锁 10 分钟
const NEWS_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 缓存最长新鲜期
const MAX_ITEMS_PER_SOURCE = 12;
const MAX_ITEMS_TOTAL = 24;
const SRC_TIMEOUT_MS = 8000;
const SOURCE_RETRIES = 2;
const RETRY_DELAY_MS = 600;

/* ---------------- 抓取源（公开 RSS / HTML，无需任何 Key） ---------------- */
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
  return new Promise((r) => setTimeout(r, ms));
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
  if (t && s.indexOf(t) === 0) s = s.slice(t.length).replace(/^[\s\-–—|·:：,，.。]+/, '').trim();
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

function sourceLabelOf(prev, okList) {
  const names = [];
  const push = (n) => {
    const v = String(n || '').trim();
    if (!v) return;
    for (const part of v.split('+')) {
      const q = part.trim();
      if (q && names.indexOf(q) < 0) names.push(q);
    }
  };
  if (prev && prev.source) push(prev.source);
  for (const s of okList) push(s.name);
  return names.join(' + ');
}

function mergeItems(successList) {
  const seen = new Set();
  const merged = [];
  for (const s of successList) {
    for (let idx = 0; idx < s.items.length; idx++) {
      const it = s.items[idx];
      const key = String(it.url || '').trim().toLowerCase() || String(it.title || '').trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(Object.assign({}, it, { src: s.name, srcIndex: idx }));
      if (merged.length >= MAX_ITEMS_TOTAL) return merged;
    }
  }
  return merged;
}

/* ---------------- 热度评分（v-heat1115） ----------------
 * 数据源本身不提供阅读量，热度用「多源共同报道 + 事件关键词 + 时效 + 源内位次」四项合成 0-100：
 *   多源覆盖：同一事件被越多家报道越热（最高 36 分）
 *   关键词  ：事故/首飞/订单/国产机型/巨头动态等硬新闻权重最高（最高 26 分）
 *   时效    ：24h 内 +20，48h +12，72h +6
 *   源内位次：源站头条位 +12，2-3 位 +8，4-6 位 +4
 * heat >= 75 判定为「爆」，前端红字标题；列表整体按 heat 降序，前三名给 1/2/3 名次。
 */
const HOT_KEYWORDS = [
  { re: /(坠机|空难|事故|迫降|故障|停飞|返航|紧急|疏散|crash|accident|emergency|incident|grounded|evacuat)/i, w: 26 },
  { re: /(首飞|首航|下线|总装|交付|maiden|first flight|first delivery|rolls out|unveil)/i, w: 22 },
  { re: /(C919|C929|C909|ARJ21|AG600|MA700|新舟|国产大飞机|国产客机)/i, w: 21 },
  { re: /(订单|订购|采购|签约|合同|增购|大单|order|orders|deal|contract|purchase|firm order)/i, w: 19 },
  { re: /(波音|空客|Boeing|Airbus|737|787|777|747|A320|A321|A330|A350)/i, w: 14 },
  { re: /(裁员|罢工|停摆|破产|罢工|strike|layoff|union|bankrupt)/i, w: 14 },
  { re: /(监管|适航|认证|取证|审查|FAA|EASA|CAAC|certif|regulat|audit)/i, w: 12 },
  { re: /(财报|利润|亏损|营收|亏损|earnings|profit|revenue|loss)/i, w: 11 },
  { re: /(复航|复飞|开通|新航线|航线|route|launch|resume|new route)/i, w: 10 },
  { re: /(eVTOL|电动飞机|氢能|可持续航空燃料|SAF|hydrogen|electric aircraft|sustainab)/i, w: 9 }
];

function parseTimeMs(t) {
  const v = String(t || '').trim();
  if (!v) return 0;
  let n = Date.parse(v);
  if (!isNaN(n)) return n;
  // 兼容「2 小时前 / 3 days ago」这类相对时间
  const m = /(\d+)\s*(分钟|小时|天|min|hour|day)/i.exec(v);
  if (m) {
    const num = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    let mul = 60000;
    if (/小时|hour/.test(unit)) mul = 3600000;
    if (/天|day/.test(unit)) mul = 86400000;
    return Date.now() - num * mul;
  }
  return 0;
}

function titleKeyOf(t) {
  // 归一化标题用于跨源同事件判定：去除站点尾巴、标点、空白
  return String(t || '')
    .toLowerCase()
    .replace(/[-|｜—–]\s*[^-|｜—–]{0,30}$/g, '')
    .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, '');
}

function scoreHeat(items) {
  const list = Array.isArray(items) ? items : [];
  const keyCount = {};
  for (const it of list) {
    const k = titleKeyOf(it.title).slice(0, 22);
    if (!k) continue;
    keyCount[k] = (keyCount[k] || 0) + 1;
  }
  const now = Date.now();
  for (let i = 0; i < list.length; i++) {
    const it = list[i] || {};
    const title = String(it.title || '');
    let score = 0;

    // 1) 多源覆盖
    const k = titleKeyOf(title).slice(0, 22);
    const dup = k ? (keyCount[k] || 1) : 1;
    score += Math.min(36, (dup - 1) * 18);

    // 2) 关键词（取最高权重，命中多个额外加成）
    let kwMax = 0;
    let kwHits = 0;
    for (const kw of HOT_KEYWORDS) {
      if (kw.re.test(title)) { kwHits++; if (kw.w > kwMax) kwMax = kw.w; }
    }
    score += kwMax + Math.min(6, Math.max(0, kwHits - 1) * 3);

    // 3) 时效
    const t = parseTimeMs(it.time) || parseTimeMs(it.pubDate) || 0;
    if (t) {
      const ageH = (now - t) / 3600000;
      if (ageH <= 24) score += 20;
      else if (ageH <= 48) score += 12;
      else if (ageH <= 72) score += 6;
    }

    // 4) 源内位次（items 已被 mergeItems 按源顺序拼好，用 idx 近似）
    const pos = Number(it.srcIndex);
    if (pos >= 0) {
      if (pos === 0) score += 12;
      else if (pos <= 2) score += 8;
      else if (pos <= 5) score += 4;
    }

    // 5) 硬数字（金额/架数/百分比）小幅加成
    if (/\d{2,}/.test(title)) score += 4;

    const heat = Math.max(1, Math.min(100, Math.round(score)));
    it.heat = heat;
  }
  return list;
}

function sortByHeat(items) {
  const list = (Array.isArray(items) ? items : []).slice();

  /* v3.6：原始分归一到 15-95 的「热度值」，让排行榜有直观梯度；已归一的数据不再重复压缩 */
  const needNorm = list.some((it) => it && !it.heatNorm);
  if (needNorm) {
    let maxRaw = 0;
    for (const it of list) {
      const r = Number(it && (it.rawHeat != null ? it.rawHeat : it.heat)) || 0;
      if (r > maxRaw) maxRaw = r;
    }
    for (const it of list) {
      const r = Number(it && (it.rawHeat != null ? it.rawHeat : it.heat)) || 0;
      it.rawHeat = r;
      it.heat = maxRaw > 0 ? Math.round(15 + 80 * (r / maxRaw)) : 0;
      it.heatNorm = true;
    }
  }

  list.sort((a, b) => {
    const d = (Number(b.heat) || 0) - (Number(a.heat) || 0);
    if (d !== 0) return d;
    const ta = parseTimeMs(a.time) || 0;
    const tb = parseTimeMs(b.time) || 0;
    return tb - ta;
  });
  // 「爆」判定：只标前 3 名里关注度最集中的（归一高分），且至少保证榜首有一条
  const top = Number(list[0] && list[0].heat) || 0;
  const boomLine = Math.max(70, top - 18);
  let boomed = 0;
  for (let i = 0; i < list.length; i++) {
    list[i].rank = i + 1;
    const h = Number(list[i].heat) || 0;
    const isHot = i < 3 && boomed < 3 && h >= boomLine;
    list[i].hot = isHot;
    if (isHot) boomed++;
  }
  if (!boomed && list.length) { list[0].hot = true; }
  return list;
}

function diagnosticsOf(results) {
  return results.map((r) => ({ name: r.name, ok: r.ok, count: r.count, attempts: r.attempts, error: r.error || '' }));
}

async function readCache(env) {
  try {
    const raw = await env.NEWS_KV.get(NEWS_KV_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    return (data && typeof data === 'object') ? data : null;
  } catch (e) {
    return null;
  }
}

function isStale(data) {
  if (!data) return true;
  if (data.fetched === false) return true;
  const t = Date.parse(data.updatedAt || '');
  if (!t || isNaN(t)) return true;
  return (Date.now() - t) > NEWS_MAX_AGE_MS;
}

/** 执行一次抓取并写回 KV（内部使用，异常由调用方兜住） */
async function runRefresh(env, trigger, srcList) {
  const list = (Array.isArray(srcList) && srcList.length) ? srcList : SOURCES;
  const isPartial = list.length < SOURCES.length;
  const results = await Promise.all(list.map((src) => fetchSource(src)));
  const okList = results.filter((r) => r.ok && r.items.length);
  const errors = results.filter((r) => !r.ok).map((r) => r.name + '：' + (r.error || '抓取失败'));
  const diagnostics = diagnosticsOf(results);

  if (!okList.length) {
    try {
      await env.NEWS_KV.put(LAST_RUN_KEY, JSON.stringify({
        at: new Date().toISOString(), ok: false, count: 0, trigger: trigger,
        fallback: true, errors: errors, sources: diagnostics
      }), { expirationTtl: KV_TTL });
    } catch (e) {}
    return { ok: false, count: 0, items: [], errors: errors };
  }

  let items = mergeItems(okList);
  const prev = isPartial ? await readCache(env) : null;
  if (isPartial) {
    const prevItems = (prev && Array.isArray(prev.items)) ? prev.items : [];
    const seen = new Set(items.map((x) => String(x.url || x.title || '').trim().toLowerCase()).filter(Boolean));
    for (const p of prevItems) {
      const k = String(p.url || p.title || '').trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      items.push(p);
      if (items.length >= MAX_ITEMS_TOTAL) break;
    }
    await enrichSummaries(items.slice(0, 4));
  } else {
    await enrichSummaries(items);
  }
  const ranked = sortByHeat(scoreHeat(items));
  const payload = {
    updatedAt: new Date().toISOString(),
    date: ymd(),
    source: sourceLabelOf(prev, okList),
    fetched: true,
    count: ranked.length,
    items: ranked
  };
  await env.NEWS_KV.put(NEWS_KV_KEY, JSON.stringify(payload), { expirationTtl: KV_TTL });
  try {
    await env.NEWS_KV.put(LAST_RUN_KEY, JSON.stringify({
      at: payload.updatedAt, ok: true, source: payload.source, count: items.length,
      trigger: trigger, sources: diagnostics, errors: errors
    }), { expirationTtl: KV_TTL });
  } catch (e) {}
  return { ok: true, count: ranked.length, items: ranked, errors: errors, updatedAt: payload.updatedAt };
}

/** 加锁后台刷新；返回是否触发 */
async function refreshInBackground(env, waitUntil, trigger) {
  try {
    const locked = await env.NEWS_KV.get(LOCK_KEY);
    if (locked) return false;
    await env.NEWS_KV.put(LOCK_KEY, String(Date.now()), { expirationTtl: LOCK_TTL });
  } catch (e) {
    return false;
  }
  // 分片刷新：每次只抓一个源（约 8s 内完成），避免 waitUntil 长任务被 isolate 回收
  const src = SOURCES[Math.floor(Date.now() / 3600000) % SOURCES.length];
  const task = (async () => {
    try {
      await env.NEWS_KV.put(PROBE_KEY, JSON.stringify({ phase: 'start', at: new Date().toISOString(), trigger: trigger, src: src.name }), { expirationTtl: KV_TTL });
    } catch (e) {}
    try {
      const r = await runRefresh(env, trigger, [src]);
      try {
        await env.NEWS_KV.put(PROBE_KEY, JSON.stringify({ phase: 'done', at: new Date().toISOString(), trigger: trigger, src: src.name, ok: !!(r && r.ok), count: (r && r.count) || 0 }), { expirationTtl: KV_TTL });
      } catch (e) {}
    } catch (e) {
      try {
        await env.NEWS_KV.put(PROBE_KEY, JSON.stringify({ phase: 'error', at: new Date().toISOString(), trigger: trigger, src: src.name, error: (e && e.message) || 'ERR' }), { expirationTtl: KV_TTL });
      } catch (e2) {}
    } finally {
      try { await env.NEWS_KV.delete(LOCK_KEY); } catch (e) {}
    }
  })();
  if (typeof waitUntil === 'function') {
    waitUntil(task);
    return true;
  }
  await task;
  return true;
}

export async function onRequestOptions({ request }) {
  return preflight(request);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  try {
    if (!env.NEWS_KV) return fail('服务端未配置 KV 绑定（NEWS_KV）', 500, request);

    const data = await readCache(env);
    const stale = isStale(data);

    let refreshing = false;
    if (stale) {
      try {
        const waitUntil = (typeof context.waitUntil === 'function') ? context.waitUntil.bind(context) : null;
        refreshing = await refreshInBackground(env, waitUntil, 'lazy');
      } catch (e) {
        refreshing = false;
      }
    }

    if (!data) {
      return json({
        ok: true,
        updatedAt: '',
        items: [],
        fetched: false,
        refreshing: refreshing,
        message: '暂无快讯缓存，后台正在抓取，请稍后刷新'
      }, 200, request);
    }

    let items = Array.isArray(data.items) ? data.items : [];
    // 旧缓存没有 heat 字段时即时补算（不写回 KV，等下次刷新自然带上）
    if (items.length && typeof items[0].heat !== 'number') {
      items = sortByHeat(scoreHeat(items));
    }
    return json({
      ok: true,
      updatedAt: data.updatedAt || '',
      date: data.date || '',
      source: data.source || '',
      fetched: data.fetched !== false,
      stale: stale,
      refreshing: refreshing,
      maxAgeHours: Math.round(NEWS_MAX_AGE_MS / 3600000),
      count: items.length,
      items: items
    }, 200, request);
  } catch (err) {
    return fail('读取快讯缓存失败：' + errText(err), 500, request);
  }
}
