/**
 * /api/face-config —— 扫脸登录阈值总控（后台面板用）
 *
 * 数据：KV 绑定 NEWS_KV，键 site:face:v1（与主站 /api/face 读写同一份配置）
 * 作用：老板可在后台自行调节"重合度通过线"（默认 60%）与各维度基础阈值，保存后主站扫脸即时生效。
 *
 * GET  /api/face-config           需管理员：返回当前阈值配置
 * POST /api/face-config           需管理员：{ passPercent: 60, dims: { 128: {threshold:0.62}, 1024: {threshold:0.55} } }
 *   action=reset 恢复默认
 */

import { isAdmin, json, fail, preflight, readBody, nowIso } from './_utils.js';

const KV_KEY = 'site:face:v1';

const DEFAULT_CFG = {
  passPercent: 60,
  dims: {
    '128': { threshold: 0.62 },
    '1024': { threshold: 0.55 }
  }
};

function clamp(n, min, max, dft) {
  const v = Number(n);
  if (!Number.isFinite(v)) return dft;
  return Math.min(max, Math.max(min, v));
}

function normalize(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const rd = raw.dims && typeof raw.dims === 'object' ? raw.dims : {};
  const d128 = rd['128'] || rd[128] || {};
  const d1024 = rd['1024'] || rd[1024] || {};
  return {
    passPercent: Math.round(clamp(raw.passPercent, 30, 99, DEFAULT_CFG.passPercent)),
    dims: {
      '128': { threshold: Number(clamp(d128.threshold, 0.3, 0.95, DEFAULT_CFG.dims['128'].threshold).toFixed(4)) },
      '1024': { threshold: Number(clamp(d1024.threshold, 0.3, 0.95, DEFAULT_CFG.dims['1024'].threshold).toFixed(4)) }
    },
    updatedAt: nowIso()
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return preflight(request);

  if (!(await isAdmin(request, env))) return fail('未授权：请先登录后台', 401, request);

  const kv = env && env.NEWS_KV;
  if (!kv) return fail('服务端未绑定 NEWS_KV，无法读写扫脸配置', 503, request);

  if (request.method === 'GET') {
    let cfg = null;
    try {
      cfg = await kv.get(KV_KEY, 'json');
    } catch (e) {}
    return json({ ok: true, config: cfg ? normalize(cfg) : normalize({}), stored: !!cfg }, 200, request);
  }

  if (request.method === 'POST') {
    const body = await readBody(request);
    if (body && body.action === 'reset') {
      try {
        await kv.delete(KV_KEY);
      } catch (e) {}
      return json({ ok: true, reset: true, config: normalize({}) }, 200, request);
    }
    const cfg = normalize(body);
    try {
      await kv.put(KV_KEY, JSON.stringify(cfg));
    } catch (e) {
      return fail('写入 KV 失败：' + (e && e.message ? e.message : e), 500, request);
    }
    return json({ ok: true, config: cfg }, 200, request);
  }

  return fail('不支持的请求方法', 405, request);
}
