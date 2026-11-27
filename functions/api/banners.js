/**
 * /api/banners —— 后台「横幅管理」接口
 *
 * 与主站 /api/banners 共用同一份数据：KV 绑定 NEWS_KV，键 site:banners:v1。
 * 后台写入后，主站刷新即读到最新配置（主站 KV 为空时回退其内置兜底横幅）。
 * 字段规范化规则与主站保持一致，保证后台写入的条目主站能正常渲染。
 *
 * GET  /api/banners            → 公开只读：仅返回 enabled 条目
 * GET  /api/banners?all=1      → 需管理员：返回全部条目（KV 为空时回退内置清单，供后台接管编辑）
 *
 * POST /api/banners            → 需管理员
 *   { action:'upsert', item:{...} }                 新增 / 按 id 更新
 *   { action:'delete', id:'xxx' }                   删除
 *   { action:'toggle', id:'xxx', enabled:false }    启用 / 停用
 *   { action:'reorder', ids:['a','b','c'] }         按给定顺序重排 order
 *   { action:'seed' }                               把内置横幅导入为可管理条目
 *   { action:'reset' }                              清空 KV（回退主站内置兜底）
 *   { items:[...] }                                 整表覆盖
 *
 * 字段：id / title / sub / href / position(hero|top|launch|bottom) / form(strip|card|chip)
 *       enabled / order / closable / source(builtin|admin) / updatedAt
 */

import { isAdmin, json, fail, preflight, readBody, str, genId } from './_utils.js';

const KV_KEY = 'site:banners:v1';
const MAX_ITEMS = 60;
const POSITIONS = ['hero', 'top', 'launch', 'bottom'];
const FORMS = ['strip', 'card', 'chip'];

/** 内置兜底横幅（与主站内置清单保持一致，便于后台首次接管时可见可改） */
export const BUILTIN_BANNERS = [
  {
    id: 'builtin-launch-a320',
    title: '新上架 · 空客 A320 系列综合研究报告',
    sub: '约 3.5 万字，¥5 一次购买长期可读，含唯一追踪码',
    href: '/pay/a320.html',
    position: 'launch',
    form: 'strip',
    enabled: true,
    order: 10,
    closable: true,
    source: 'builtin'
  },
  {
    id: 'builtin-update-20260827',
    title: '一封信 & AI 机型故事上线',
    sub: '点顶栏信封读作者告别信，详情页可听 AI 拟人故事；作者最后一次更新，我们寒假再见（2026.8.27）',
    href: '',
    position: 'top',
    form: 'strip',
    enabled: true,
    order: 20,
    closable: true,
    source: 'builtin'
  },
  {
    id: 'builtin-activity-737',
    title: '限时 ¥5 · 深度研读解锁',
    sub: '737 / A320 研读报告同价 ¥5，爱发电支付后券码长期可读',
    href: '/activity.html',
    position: 'bottom',
    form: 'chip',
    enabled: true,
    order: 30,
    closable: true,
    source: 'builtin'
  }
];

function bool(v, dflt) {
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return dflt;
}

function safeHref(v) {
  const s = str(v, 500);
  if (!s) return '';
  if (/^\//.test(s)) return s;
  if (/^https:\/\//i.test(s)) return s;
  return '';
}

function normId(v, idx) {
  const s = str(v, 64).replace(/[^a-zA-Z0-9_\-:.]/g, '');
  return s || ('b' + Date.now().toString(36) + '-' + idx);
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
    href: safeHref(r.href),
    position: POSITIONS.indexOf(posRaw) >= 0 ? posRaw : 'top',
    form: FORMS.indexOf(formRaw) >= 0 ? formRaw : 'strip',
    enabled: bool(r.enabled, true),
    order: Number.isFinite(orderNum) ? Math.round(orderNum) : 100,
    closable: bool(r.closable, true),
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
  const store = await kvGet(env);
  const hasKv = !!(store.items && store.items.length);
  const base = hasKv ? store.items : BUILTIN_BANNERS.map(function (b, i) { return normalize(b, i); });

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

  const items = base.filter(function (b) { return b.enabled; });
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
  if (!env || !env.NEWS_KV) return fail('服务端未绑定 NEWS_KV，无法保存横幅', 503, request);

  const body = await readBody(request);
  const store = await kvGet(env);
  let items = store.items && store.items.length ? store.items.slice() : [];
  const action = str(body.action, 16);

  if (action === 'seed') {
    // 把内置清单导入为可管理条目（已有条目按 id 去重保留）
    const existing = {};
    items.forEach(function (it) { existing[it.id] = true; });
    BUILTIN_BANNERS.forEach(function (b, i) {
      if (existing[b.id]) return;
      const n = normalize(b, i);
      n.source = 'builtin';
      items.push(n);
    });
  } else if (action === 'reset') {
    items = [];
  } else if (action === 'upsert') {
    const n = normalize(body.item, items.length);
    n.updatedAt = Date.now();
    if (!n.id || !body.item || !str(body.item.id, 64)) n.id = genId('banner');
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
    if (hit < 0) return fail('横幅不存在', 404, request);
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
    return json({ ok: true, items: BUILTIN_BANNERS.map(function (b, i) { return normalize(b, i); }), count: BUILTIN_BANNERS.length, source: 'builtin' }, 200, request);
  }
  await kvPut(env, items);
  return json({ ok: true, items: items, count: items.length, source: 'kv' }, 200, request);
}
