/**
 * /api/mcp-admin —— 后台「MCP 接入」管理接口
 *
 * 作用：让站长在独立后台即可看到 MCP 端点的启用状态、可用工具与 Resources，
 *       并一键复制完整 token 与三端配置片段（管理员登录后才可读）。
 *
 * GET  /api/mcp-admin           需管理员：返回端点、tool 清单、resources、tokens（完整值，供复制）
 * POST /api/mcp-admin           需管理员：{ action:'rotate', note? } 生成新 token 并写入无效列表说明（本地工具执行轮换）
 *
 * 环境变量：MCP_TOKENS（与主站 Pages 项目同值，JSON：{ "<token>": { user_id, scopes, note } }）
 * 说明：token 轮换涉及主站 Pages 环境变量写入，需 Cloudflare API Token 权限，故后台只读展示 + 复制；
 *       轮换由站长在后台点击「如何轮换」查看步骤，或用维护脚本执行。
 */
import { isAdmin, json, fail, preflight, readBody } from './_utils.js';

const ENDPOINT = 'https://henry126923.pages.dev/mcp';
const GUIDE = 'https://henry126923.pages.dev/mcp-guide';

const READ_TOOLS = [
  ['museum_whoami', 'identity', '自检：返回当前连接身份与已授权范围'],
  ['museum_list_aircraft', 'read:public', '按分类/航司/国家筛选馆藏机型，支持排序与分页'],
  ['museum_get_aircraft', 'read:public', '按机型 id 取完整档案：参数、历史、技术、趣闻、运营航司'],
  ['museum_search_aircraft', 'read:public', '机型/制造商/关键词模糊检索'],
  ['museum_leaderboard', 'read:public', '速度/航程/载客量排行榜'],
  ['museum_random_aircraft', 'read:public', '随机返回一架馆藏机型'],
  ['museum_list_airlines', 'read:public', '航司索引（编码与名称）'],
  ['museum_list_documents', 'read:public', '可调阅文档清单'],
  ['museum_list_announcements', 'read:public', '站点公告列表'],
  ['museum_get_learning_progress', 'read:private', '当前用户学习进度与掌握度'],
  ['museum_get_quiz_wrongbook', 'read:private', 'Quiz 错题本与成绩汇总'],
  ['museum_get_achievements', 'read:private', '成就解锁进度'],
  ['museum_list_favorites', 'read:private', '收藏机型列表'],
  ['museum_list_orders', 'read:private', '订单列表（只读，无资金操作）'],
  ['museum_get_order', 'read:private', '按订单号查详情与明细（只读）'],
];

const RESOURCES = [
  ['museum://aircraft/index', '馆藏机型总索引（含关键参数表）'],
  ['museum://aircraft/{id}', '单机型完整 Markdown 档案'],
  ['museum://docs/{slug}', '文档正文（site-intro / mcp-integration 等）'],
  ['museum://announcements/{id}', '公告正文'],
];

function parseTokens(env) {
  try {
    const raw = env.MCP_TOKENS || '';
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function snippets(token) {
  const t = token || '<YOUR_TOKEN>';
  return {
    workbuddy: JSON.stringify({
      mcpServers: { museum: { type: 'streamableHttp', url: ENDPOINT, headers: { Authorization: 'Bearer ' + t }, timeout: 60 } },
    }, null, 2),
    qwen: 'qwen mcp add museum --transport http ' + ENDPOINT + ' --header "Authorization: Bearer ' + t + '"',
    doubao: '名称：museum\n连接器类型：Streamable HTTP / HTTP\n服务地址：' + ENDPOINT + '\n请求头：Authorization: Bearer ' + t,
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return preflight();
  if (!(await isAdmin(request, env))) return fail('未授权', 401);

  if (request.method === 'GET') {
    const map = parseTokens(env);
    const tokens = Object.keys(map).map((k) => ({
      token: k,
      masked: k.slice(0, 6) + '…' + k.slice(-4),
      user_id: (map[k] && map[k].user_id) || 'owner',
      scopes: (map[k] && map[k].scopes) || [],
      note: (map[k] && map[k].note) || '',
    }));
    const first = tokens[0] ? tokens[0].token : '';
    return json({
      ok: true,
      endpoint: ENDPOINT,
      guide: GUIDE,
      transport: 'Streamable HTTP（无状态，POST 单条 JSON-RPC；不提供长连接 SSE 下行）',
      auth: 'Authorization: Bearer <token>；缺失或错误返回 HTTP 401',
      status: tokens.length ? 'enabled' : 'no_token',
      tools: READ_TOOLS.map(([name, scope, desc]) => ({ name, scope, desc })),
      resources: RESOURCES.map(([uri, desc]) => ({ uri, desc })),
      tokens,
      snippets: tokens.length ? snippets(first) : snippets(''),
      rotation: '轮换步骤：①本地执行 temp/mcp-work 下的轮换脚本生成新 token；②在 Cloudflare Pages 项目 henry126923 的环境变量 MCP_TOKENS 覆盖为新 JSON；③重新部署；④旧 token 立即失效，各客户端替换后重连。',
      banner: { href: '/mcp-guide', managedAt: '后台「横幅管理」页 builtin-mcpbanner' },
    });
  }

  if (request.method === 'POST') {
    const body = await readBody(request);
    if (!body || body.action !== 'rotate') return fail('不支持的操作');
    return json({
      ok: false,
      message: '轮换需写入主站 Pages 环境变量，后台无 Cloudflare 写权限。请按页面「如何轮换」步骤，用站长本地脚本执行。',
    }, 400);
  }

  return fail('方法不允许', 405);
}
