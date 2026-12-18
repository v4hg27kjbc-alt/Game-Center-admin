/**
 * /api/mcp-stats —— 后台「MCP 接入」页的复制与联通监控接口
 *
 * GET /api/mcp-stats   需管理员
 * 返回：
 *   copy  ：引导页浏览（view）、配置复制（copy）总数与来源分布、最近记录
 *   conn  ：initialize 联通成功/失败、工具调用次数、客户端分布、账号（谁联通的）明细、最近记录
 *   available：是否已绑定 MUSEUM_DB 且表已就绪
 *
 * 数据来源（主站同库 D1 MUSEUM_DB）：
 *   mcp_copy_log —— POST /api/mcp-event 写入（复制 / 引导页浏览）
 *   mcp_conn_log —— 主站 /mcp 每次握手或调用写入（只存 token 指纹，不存明文）
 */
import { isAdmin, json, fail, preflight } from './_utils.js';

async function all(env, sql, params = []) {
  const stmt = env.MUSEUM_DB.prepare(sql);
  const bound = params.length ? stmt.bind(...params) : stmt;
  const res = await bound.all();
  return (res && res.results) || [];
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return preflight();
  if (!(await isAdmin(request, env))) return fail('未授权', 401);
  if (request.method !== 'GET') return fail('仅支持 GET', 405);

  if (!env.MUSEUM_DB) {
    return json({ ok: true, available: false, message: '未绑定 MUSEUM_DB：请在后台 Pages 项目绑定主站同名 D1 数据库后重新部署。' });
  }

  let copyRows = [];
  let connRows = [];
  try {
    copyRows = await all(env, 'SELECT COUNT(*) AS c FROM mcp_copy_log');
  } catch (e) {
    return json({ ok: true, available: false, message: '统计表尚未创建：先让主站产生一次访问/复制事件，或执行 mcp_copy_log 建表语句。' });
  }
  try {
    connRows = await all(env, 'SELECT COUNT(*) AS c FROM mcp_conn_log');
  } catch (e) {
    return json({ ok: true, available: false, message: '统计表尚未创建：mcp_conn_log 不存在。' });
  }

  try {
    const [events, byWhere, byItem, recentCopy] = await Promise.all([
      all(env, "SELECT event, COUNT(*) AS c FROM mcp_copy_log GROUP BY event"),
      all(env, "SELECT where_from AS w, COUNT(*) AS c FROM mcp_copy_log WHERE event='copy' GROUP BY where_from ORDER BY c DESC"),
      all(env, "SELECT item, COUNT(*) AS c FROM mcp_copy_log WHERE event='copy' GROUP BY item ORDER BY c DESC LIMIT 10"),
      all(env, "SELECT created_at, event, where_from, item, country FROM mcp_copy_log ORDER BY id DESC LIMIT 15"),
    ]);
    const pick = (rows, key, val) => {
      const hit = (rows || []).find((r) => r[key] === val);
      return hit ? hit.c : 0;
    };
    const views = pick(events, 'event', 'view');
    const copies = pick(events, 'event', 'copy');

    const [connects, connectFails, calls, callFails, clients, accounts, recentConn, todayRow, lastRow] = await Promise.all([
      all(env, "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE kind='connect' AND status='success'"),
      all(env, "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE status='fail'"),
      all(env, "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE kind='call'"),
      all(env, "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE kind='call' AND status='fail'"),
      all(env, `SELECT client_name, MAX(client_version) AS client_version, COUNT(*) AS connects,
                       MAX(created_at) AS last_at, MAX(country) AS country
                FROM mcp_conn_log WHERE kind='connect' AND status='success'
                GROUP BY client_name ORDER BY connects DESC, last_at DESC LIMIT 20`),
      all(env, `SELECT session_key, MAX(client_name) AS client_name, MAX(token_label) AS token_label,
                       MAX(user_id) AS user_id, MAX(country) AS country,
                       MIN(created_at) AS first_at, MAX(created_at) AS last_at,
                       SUM(CASE WHEN kind='connect' THEN 1 ELSE 0 END) AS connects,
                       SUM(CASE WHEN kind='call' THEN 1 ELSE 0 END) AS calls,
                       SUM(CASE WHEN status='fail' THEN 1 ELSE 0 END) AS fails,
                       MAX(token_fp) AS token_fp
                FROM mcp_conn_log GROUP BY session_key
                ORDER BY last_at DESC LIMIT 20`),
      all(env, `SELECT created_at, kind, method, status, client_name, client_version, token_label, user_id,
                       country, ip_hash, duration_ms, error
                FROM mcp_conn_log ORDER BY id DESC LIMIT 25`),
      all(env, "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE date(created_at)=date('now')"),
      all(env, "SELECT created_at, client_name, method FROM mcp_conn_log WHERE status='success' ORDER BY id DESC LIMIT 1"),
    ]);

    return json({
      ok: true,
      available: true,
      generatedAt: new Date().toISOString(),
      copy: {
        views,
        copies,
        byWhere: byWhere.map((r) => ({ where: r.w || '未知', count: r.c })),
        byItem: byItem.map((r) => ({ item: r.item || '未标注', count: r.c })),
        recent: recentCopy,
      },
      conn: {
        connects: connects[0] ? connects[0].c : 0,
        fails: connectFails[0] ? connectFails[0].c : 0,
        calls: calls[0] ? calls[0].c : 0,
        callFails: callFails[0] ? callFails[0].c : 0,
        today: todayRow[0] ? todayRow[0].c : 0,
        clients,
        accounts,
        recent: recentConn,
        lastSuccess: lastRow[0] || null,
      },
    });
  } catch (e) {
    return json({ ok: false, available: false, message: '统计查询失败：' + (e && e.message ? e.message : '未知错误') }, 500);
  }
}
