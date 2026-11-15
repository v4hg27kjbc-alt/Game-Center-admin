/**
 * 航空快讯定时刷新端点（可被任意外部定时器 / 手动调用）
 *
 * 用途：本账号的 CF API Token 无 Workers 部署权限，worker/news-cron.js（Cron Trigger）
 *      无法上线；Pages Functions 也不支持 scheduled handler。
 *      因此提供一个带密钥的 HTTP 端点，由外部定时器（cron-job.org / UptimeRobot /
 *      快捷指令 / 管理端按钮）定时 GET 一次，即可完成抓取并写回 KV。
 *
 * 调用：GET|POST /api/news-cron?key=<NEWS_CRON_KEY>
 *      鉴权：?key= 或请求头 X-Trigger-Key，与环境变量 NEWS_CRON_KEY（未配置时回退 ADMIN_TOKEN）比对
 *      返回：{ ok, count, updatedAt, sources:[{name,ok,count,attempts,error}], errors }
 *
 * 与 /api/news 的关系：/api/news 读缓存并在过期时用 waitUntil 懒刷新（可能被 isolate 回收）；
 * 本端点同步执行，返回前一定写完 KV，是最可靠的刷新通道。
 */

import { preflight, json, fail, errText, isAdmin } from './_utils.js';
import { runNewsRefresh, readNewsCache, NEWS_MAX_AGE_MS } from './_lib/news-fetch.js';

export async function onRequestOptions({ request }) {
  return preflight(request);
}

async function keyOk(request, env) {
  const u = new URL(request.url);
  const given = u.searchParams.get('key') || request.headers.get('X-Trigger-Key') || '';
  const expect = env.NEWS_CRON_KEY || '';
  if (expect && given && given === expect) return true;
  // 兜底：允许后台管理员令牌 / 管理员会话
  try {
    return !!(await isAdmin(request, env));
  } catch (e) {
    return false;
  }
}

async function handle(context) {
  const { request, env } = context;
  try {
    if (!env.NEWS_KV) return fail('服务端未配置 KV 绑定（NEWS_KV）', 500, request);
    if (!(await keyOk(request, env))) return fail('未授权：缺少或错误的 key', 401, request);

    const before = await readNewsCache(env);
    const startedAt = Date.now();
    const result = await runNewsRefresh(env, 'cron-endpoint');
    const ms = Date.now() - startedAt;

    return json({
      ok: !!result.ok,
      count: result.count || 0,
      updatedAt: result.updatedAt || '',
      source: result.source || '',
      previousUpdatedAt: (before && before.updatedAt) || '',
      maxAgeHours: Math.round(NEWS_MAX_AGE_MS / 3600000),
      elapsedMs: ms,
      sources: result.sources || [],
      errors: result.errors || []
    }, 200, request);
  } catch (err) {
    return fail('刷新失败：' + errText(err), 500, request);
  }
}

export async function onRequestGet(context) { return handle(context); }
export async function onRequestPost(context) { return handle(context); }
