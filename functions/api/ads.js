/**
 * /api/ads —— 后台「广告管理」接口
 *
 * 与主站 /api/ads 共用同一份数据：KV 绑定 NEWS_KV，键 site:ads:v1。
 * 后台新增 / 编辑的广告，主站按 position / form 渲染（主站顶栏横排按钮即 position=top + form=button）。
 *
 * GET  /api/ads                       → 公开只读：仅返回 enabled 条目（?position=top,side 可按位置过滤）
 * GET  /api/ads?all=1                 → 需管理员：返回全部条目（KV 为空时回退内置清单）
 *
 * POST /api/ads                       → 需管理员
 *   { action:'upsert', item:{...} } / { action:'delete', id } / { action:'toggle', id, enabled }
 *   { action:'reorder', ids:[...] } / { action:'seed' } / { action:'reset' } / { items:[...] }
 *
 * 字段：id / title / sub / href / image / position(top|side|bottom|float)
 *       form(button|card|text|image) / badge / enabled / order / source / updatedAt
 */

import { isAdmin, json, fail, preflight, readBody, str, genId } from './_utils.js';

const KV_KEY = 'site:ads:v1';
const MAX_ITEMS = 80;
const POSITIONS = ['top', 'side', 'bottom', 'float'];
const FORMS = ['button', 'card', 'text', 'image'];

/** 内置兜底广告（与主站内置清单保持一致） */
export const BUILTIN_ADS = [
  {
    id: 'builtin-ads-read-737',
    title: '737 研读 ¥5',
    sub: '波音 737 系列综合研究报告',
    href: '/pay/737.html',
    image: '',
    position: 'top',
    form: 'button',
    badge: '¥5',
    enabled: true,
    order: 10,
    source: 'builtin'
  },
  {
    id: 'builtin-ads-read-a320',
    title: 'A320 研读 ¥5',
    sub: '空客 A320 系列综合研究报告',
    href: '/pay/a320.html',
    image: '',
    position: 'top',
    form: 'button',
    badge: '新上架',
    enabled: true,
    order: 20,
    source: 'builtin'
  },
  {
    id: 'builtin-ads-collection',
    title: '机型图鉴',
    sub: '按航司、代际浏览全部收录机型',
    href: '/aviation-collection.html',
    image: '',
    position: 'top',
    form: 'button',
    badge: '',
    enabled: true,
    order: 30,
    source: 'builtin'
  }
];

function bool(v, dflt) {
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return dflt;
}

function safeLink(v) {
  const s = str(v, 500);
  if (!s) return '';
  if (/^\//.test(s)) return s;
  if (/^https:\/\//i.test(s)) return s;
  return '';
}

function normId(v, idx) {
  const s = str(v, 64).replace(/[^a-zA-Z0-9_\-:.]/g, '');
  return s || ('ad' + Date.now().toString(36) + '-' + idx);
}

function normalize(raw, idx) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const posRaw = str(r.position, 16);
  const formRaw = str(r.form, 16);
  const orderNum = Number(r.order);
  return {
    id: normId(r.id, idx),
    title: str(r.title, 120),
    sub: str(r.sub, 300),
    href: safeLink(r.href),
    image: safeLink(r.image),
    position: POSITIONS.indexOf(posRaw) >= 0 ? posRaw : 'top',
    form: FORMS.indexOf(formRaw) >= 0 ? formRaw : 'button',
    badge: str(r.badge, 24),
    enabled: bool(r.enabled, true),
    order: Number.isFinite(orderNum) ? Math.round(orderNum) : 100,
    source: str(r.source, 16) || 'admin',
    updatedAt: Number(r.updatedAt) || 0
  };
}

function normalizeList(list) {
  const arr = Array.isArray(list) ? list.slice(0, MAX_ITEMS) : [];
  const seen = {};
  const out = [];
  arr.forEach(function (it, i) {
    const n = normalize(it, i);
    if (seen[n.id]) n.id = n.id + '-' + i;
    seen[n.id] = true;
    out.push(n);
  });
  return out.sort(function (a, b) {
    return (a.order - b.order) || String(a.id).localeCompare(String(b.id));
  });
}

async function kvGet(env) {
  if (!env || !env.NEWS_KV) return { available: false, items: null };
  try {
    const raw = await env.NEWS_KV.get(KV_KEY);
    if (!raw) return { available: true, items: null };
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
    return { available: true, items: items ? normalizeList(items) : null };
  } catch (e) {
    return { available: true, items: null, error: String((e && e.message) || e) };
  }
}

async function kvPut(env, items) {
  await env.NEWS_KV.put(
    KV_KEY,
    JSON.stringify({ v: 1, updatedAt: Date.now(), items: items }),
    { expirationTtl: 60 * 60 * 24 * 365 * 3 }
  );
}

export async function onRequestOptions(context) {
  return preflight(context.request) || new Response(null, { status: 204 });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const pf = preflight(request);
  if (pf) return pf;
  const url = new URL(request.url);
  const wantAll = url.searchParams.get('all') === '1';
  const posFilter = str(url.searchParams.get('position'), 64);
  const store = await kvGet(env);
  const hasKv = !!(store.items && store.items.length);
  const base = hasKv ? store.items : BUILTIN_ADS.map(function (a, i) { return normalize(a, i); });

  if (wantAll) {
    if (!(await isAdmin(request, env))) return fail('未授权：请先登录后台', 401, request);
    return json({
      ok: true,
      items: base,
      count: base.length,
      source: hasKv ? 'kv' : 'builtin',
      kvAvailable: store.available
    }, 200, request);
  }

  let items = base.filter(function (a) { return a.enabled; });
  if (posFilter) {
    const want = posFilter.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (want.length) items = items.filter(function (a) { return want.indexOf(a.position) >= 0; });
  }
  return json({
    ok: true,
    items: items,
    count: items.length,
    source: hasKv ? 'kv' : 'builtin',
    kvAvailable: store.available
  }, 200, request);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const pf = preflight(request);
  if (pf) return pf;
  if (!(await isAdmin(request, env))) return fail('未授权：请先登录后台', 401, request);
  if (!env || !env.NEWS_KV) return fail('服务端未绑定 NEWS_KV，无法保存广告', 503, request);

  const body = await readBody(request);
  const store = await kvGet(env);
  let items = store.items && store.items.length ? store.items.slice() : [];
  const action = str(body.action, 16);

  if (action === 'seed') {
    const existing = {};
    items.forEach(function (it) { existing[it.id] = true; });
    BUILTIN_ADS.forEach(function (a, i) {
      if (existing[a.id]) return;
      const n = normalize(a, i);
      n.source = 'builtin';
      items.push(n);
    });
  } else if (action === 'reset') {
    items = [];
  } else if (action === 'upsert') {
    const n = normalize(body.item, items.length);
    n.updatedAt = Date.now();
    if (!body.item || !str(body.item.id, 64)) n.id = genId('ad');
    n.source = str((body.item || {}).source, 16) || 'admin';
    let hit = -1;
    for (let i = 0; i < items.length; i++) { if (items[i].id === n.id) { hit = i; break; } }
    if (hit >= 0) items[hit] = n; else items.push(n);
  } else if (action === 'delete') {
    const id = str(body.id, 64);
    if (!id) return fail('缺少 id', 400, request);
    items = items.filter(function (x) { return x.id !== id; });
  } else if (action === 'toggle') {
    const id = str(body.id, 64);
    if (!id) return fail('缺少 id', 400, request);
    let hit = -1;
    for (let i = 0; i < items.length; i++) { if (items[i].id === id) { hit = i; break; } }
    if (hit < 0) return fail('广告不存在', 404, request);
    items[hit].enabled = bool(body.enabled, !items[hit].enabled);
    items[hit].updatedAt = Date.now();
  } else if (action === 'reorder') {
    const ids = Array.isArray(body.ids) ? body.ids.map(function (v) { return str(v, 64); }) : [];
    if (!ids.length) return fail('缺少 ids', 400, request);
    const map = {};
    items.forEach(function (it) { map[it.id] = it; });
    const ordered = [];
    ids.forEach(function (id, i) {
      const it = map[id];
      if (!it) return;
      it.order = (i + 1) * 10;
      it.updatedAt = Date.now();
      ordered.push(it);
      delete map[id];
    });
    Object.keys(map).forEach(function (id) {
      const it = map[id];
      it.order = (ordered.length + 1) * 10;
      ordered.push(it);
    });
    items = ordered;
  } else if (Array.isArray(body.items)) {
    items = normalizeList(body.items);
  } else {
    return fail('缺少 items 或 action', 400, request);
  }

  items = normalizeList(items);
  if (action === 'reset') {
    await env.NEWS_KV.delete(KV_KEY);
    return json({ ok: true, items: BUILTIN_ADS.map(function (a, i) { return normalize(a, i); }), count: BUILTIN_ADS.length, source: 'builtin' }, 200, request);
  }
  await kvPut(env, items);
  return json({ ok: true, items: items, count: items.length, source: 'kv' }, 200, request);
}
