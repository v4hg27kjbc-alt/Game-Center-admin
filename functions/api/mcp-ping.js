/**
 * /api/mcp-ping —— 后台「豆包配置」卡片的联通自检
 *
 * GET /api/mcp-ping   需管理员
 * 用后台已配置的 MCP_TOKENS 对主站 /mcp 发起一次 initialize 握手，
 * 返回是否联通、耗时、服务端信息、使用的 token 标签与账号（不含 token 明文）。
 */
import { isAdmin, json, fail, preflight } from './_utils.js';

const ENDPOINT = 'https://henry126923.pages.dev/mcp';

function tokensOf(env) {
  try {
    const raw = env.MCP_TOKENS || '';
    if (!raw) return [];
    const obj = JSON.parse(raw);
    return Object.keys(obj).map((k) => ({ token: k, meta: obj[k] || {} }));
  } catch (e) {
    return [];
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return preflight();
  if (!(await isAdmin(request, env))) return fail('未授权', 401);

  const list = tokensOf(env);
  if (!list.length) {
    return json({ ok: false, available: false, message: '未配置 MCP_TOKENS，无法自检。' }, 200);
  }
  const t = list[0];
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: '豆包办公', version: '后台联通自检' },
    },
  };

  const t0 = Date.now();
  try {
    const resp = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + t.token,
        'User-Agent': 'Doubao-Connector-SelfCheck/1.0',
      },
      body: JSON.stringify(body),
    });
    const ms = Date.now() - t0;
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (e1) {
      const line = String(text).split('\n').find((x) => x.indexOf('data:') === 0);
      if (line) {
        try { parsed = JSON.parse(line.slice(5).trim()); } catch (e2) { parsed = null; }
      }
    }
    const result = (parsed && parsed.result) || null;
    const serverInfo = (result && result.serverInfo) || null;
    return json({
      ok: resp.ok && !!serverInfo,
      available: true,
      httpStatus: resp.status,
      ms,
      endpoint: ENDPOINT,
      protocol: (result && result.protocolVersion) || '',
      serverInfo,
      tokenLabel: t.meta.note || '',
      user: t.meta.user_id || '',
      message: resp.ok ? (serverInfo ? '' : '握手返回异常：未取到 serverInfo') : ('握手失败：HTTP ' + resp.status),
    }, 200);
  } catch (e) {
    return json({ ok: false, available: true, ms: Date.now() - t0, message: '握手异常：' + (e && e.message ? e.message : '网络错误') }, 200);
  }
}
