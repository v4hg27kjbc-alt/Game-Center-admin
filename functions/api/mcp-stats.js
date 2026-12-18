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
 *
 * 实现说明：统一走 D1 batch（单次往返、串行执行），避免同请求内并发 D1 查询造成长时间挂起。
 */
import { isAdmin, json, fail, preflight } from './_utils.js';

const SQL_TOTAL_COPY = 'SELECT COUNT(*) AS c FROM mcp_copy_log';
const SQL_TOTAL_CONN = 'SELECT COUNT(*) AS c FROM mcp_conn_log';
const SQL_EVENTS = "SELECT event, COUNT(*) AS c FROM mcp_copy_log GROUP BY event";
const SQL_BY_WHERE = "SELECT where_from AS w, COUNT(*) AS c FROM mcp_copy_log WHERE event='copy' GROUP BY where_from ORDER BY c DESC";
const SQL_BY_ITEM = "SELECT item, COUNT(*) AS c FROM mcp_copy_log WHERE event='copy' GROUP BY item ORDER BY c DESC LIMIT 10";
const SQL_RECENT_COPY = 'SELECT created_at, event, where_from, item, country FROM mcp_copy_log ORDER BY id DESC LIMIT 15';
const SQL_CONNECTS = "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE kind='connect' AND status='success'";
const SQL_FAILS = "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE status='fail'";
const SQL_CALLS = "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE kind='call'";
const SQL_CALL_FAILS = "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE kind='call' AND status='fail'";
const SQL_CLIENTS = "SELECT client_name, MAX(client_version) AS client_version, COUNT(*) AS connects, MAX(created_at) AS last_at, MAX(country) AS country FROM mcp_conn_log WHERE kind='connect' AND status='success' GROUP BY client_name ORDER BY connects DESC, last_at DESC LIMIT 20";
const SQL_ACCOUNTS = "SELECT session_key, MAX(client_name) AS client_name, MAX(token_label) AS token_label, MAX(user_id) AS user_id, MAX(country) AS country, MIN(created_at) AS first_at, MAX(created_at) AS last_at, SUM(CASE WHEN kind='connect' THEN 1 ELSE 0 END) AS connects, SUM(CASE WHEN kind='call' THEN 1 ELSE 0 END) AS calls, SUM(CASE WHEN status='fail' THEN 1 ELSE 0 END) AS fails, MAX(token_fp) AS token_fp FROM mcp_conn_log GROUP BY session_key ORDER BY last_at DESC LIMIT 20";
const SQL_RECENT_CONN = 'SELECT created_at, kind, method, status, client_name, client_version, token_label, user_id, country, ip_hash, duration_ms, error FROM mcp_conn_log ORDER BY id DESC LIMIT 25';
const SQL_TODAY = "SELECT COUNT(*) AS c FROM mcp_conn_log WHERE substr(created_at,1,10) = date('now','+8 hours')";
const SQL_LAST_OK = "SELECT created_at, client_name, method FROM mcp_conn_log WHERE status='success' ORDER BY id DESC LIMIT 1";

function rowsAt(batch, i) {
  const r = (batch && batch[i]) || null;
  return (r && r.results) || [];
}
function one(batch, i) {
  const r = rowsAt(batch, i);
  return r[0] ? r[0].c : 0;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return preflight();
  if (!(await isAdmin(request, env))) return fail('未授权', 401);
  if (request.method !== 'GET') return fail('仅支持 GET', 405);

  if (!env.MUSEUM_DB) {
    return json({ ok: true, available: false, message: '未绑定 MUSEUM_DB：请在后台 Pages 项目绑定主站同名 D1 数据库后重新部署。' });
  }

  const db = env.MUSEUM_DB;

  /* 表存在性检查：先只查计数，缺表则明确提示 */
  try {
    await db.prepare(SQL_TOTAL_COPY).first();
    await db.prepare(SQL_TOTAL_CONN).first();
  } catch (e) {
    return json({ ok: true, available: false, message: '统计表尚未就绪：需要先产生一次接入或复制事件后再刷新。' });
  }

  let batch;
  const t0 = Date.now();
  try {
    batch = await db.batch([
      db.prepare(SQL_EVENTS),
      db.prepare(SQL_BY_WHERE),
      db.prepare(SQL_BY_ITEM),
      db.prepare(SQL_RECENT_COPY),
      db.prepare(SQL_CONNECTS),
      db.prepare(SQL_FAILS),
      db.prepare(SQL_CALLS),
      db.prepare(SQL_CALL_FAILS),
      db.prepare(SQL_CLIENTS),
      db.prepare(SQL_ACCOUNTS),
      db.prepare(SQL_RECENT_CONN),
      db.prepare(SQL_TODAY),
      db.prepare(SQL_LAST_OK),
    ]);
  } catch (e) {
    return json({ ok: false, available: false, message: '统计查询失败：' + (e && e.message ? e.message : '未知错误') }, 500);
  }

  const events = rowsAt(batch, 0);
  const pick = (rows, key, val) => {
    const hit = (rows || []).find((r) => r[key] === val);
    return hit ? hit.c : 0;
  };
  const byWhere = rowsAt(batch, 1);
  const byItem = rowsAt(batch, 2);
  const clients = rowsAt(batch, 8);
  const accounts = rowsAt(batch, 9);
  const lastRow = rowsAt(batch, 12);

  return json({
    ok: true,
    available: true,
    generatedAt: new Date().toISOString(),
    queryMs: Date.now() - t0,
    copy: {
      views: pick(events, 'event', 'view'),
      copies: pick(events, 'event', 'copy'),
      byWhere: byWhere.map((r) => ({ where: r.w || '未知', count: r.c })),
      byItem: byItem.map((r) => ({ item: r.item || '未标注', count: r.c })),
      recent: rowsAt(batch, 3),
    },
    conn: {
      connects: one(batch, 4),
      fails: one(batch, 5),
      calls: one(batch, 6),
      callFails: one(batch, 7),
      today: one(batch, 11),
      clients: clients.map((r) => ({
        client: r.client_name || '未知客户端',
        version: r.client_version || '',
        connects: r.connects,
        lastAt: r.last_at,
        country: r.country || '未知',
      })),
      accounts: accounts,
      recent: rowsAt(batch, 10),
      lastSuccess: lastRow[0] || null,
    },
  });
}
