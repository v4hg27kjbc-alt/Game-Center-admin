/**
 * /api/face-admin —— 后台「人脸管理」分区接口（feat-face-admin 实验分支）
 *
 * 数据来源与主站预览分支 functions/api/face.js 完全同源：
 *   KV（后台绑定 SMS_KV，与主站 SMS_KV 为同一 namespace 5340f1a0b56a46e594be796dec70c1a9）
 *   face:admin:v1     → 全局账号清单快照 { users:[{uid, faceCount, faces:[...], updatedAt}], updatedAt }
 *   face:u:<uid>      → 单账号记录 { uid, username, faces:[], devices:[], updatedAt, reEnroll? }
 *   face:d:<deviceId> → 设备记录（详情页用于补齐 UA / 平台 / 首次见 / 最近登录）
 *
 * 接口形态与主站 admin-list 保持一致（字段同源，可直接对照联调）：
 *   GET  /api/face-admin?action=list                 需管理员：账号 + 人脸 + 设备 + 每账号 2 张额度状态
 *   GET  /api/face-admin?action=detail&uid=&faceId=  需管理员：单张人脸详情（含绑定设备）
 *   POST /api/face-admin                             需管理员：rename | disable | enable | delete |
 *                                                    request-reenroll | cancel-reenroll
 *
 * 安全边界：
 *   - 不下发任何人脸特征描述子（descriptor），只返回白名单展示字段；
 *   - 缩略图 thumb 仅本接口（管理员）返回，主站前端接口不返回；
 *   - 全部写操作只改本账号记录中的展示/状态字段，不改动特征与设备凭据；
 *   - 删除为软删除（status=deleted），与主站 unbind 行为一致，可在主站重新录入。
 *
 * KV 不可用（如 Preview 环境未绑定 SMS_KV）时统一返回 503 + kvAvailable:false + 绑定指引，
 * 不返回伪造数据。
 */

import { isAdmin, json, fail, preflight, readBody, str, nowIso, unauthorized } from './_utils.js';

/** KV 绑定名（后台 production 已绑定 SMS_KV，与主站同一 namespace） */
const KV_NAMES = ['SMS_KV', 'NEWS_KV', 'MAINTENANCE_KV'];

const ADMIN_LIST_KEY = 'face:admin:v1';
const USER_PREFIX = 'face:u:';
const DEVICE_PREFIX = 'face:d:';

/** 每账号人脸额度（与主站 MAX_FACES 一致） */
const MAX_FACES = 2;

/** 缩略图下发上限（约 90KB，避免超大响应） */
const THUMB_MAX_CHARS = 120000;

/** 人脸状态枚举（与主站一致） */
const STATUSES = ['active', 'disabled', 'deleted'];

const KV_HINT = '后台 Preview 环境未绑定 SMS_KV。请在 Cloudflare Pages → henry126923-admincenter → Settings → Functions → KV namespace bindings 的 Preview 环境绑定变量名 SMS_KV、namespace 5340f1a0b56a46e594be796dec70c1a9（与主站同一 namespace），或 PATCH 项目 deployment_configs.preview.kv_namespaces 后重新部署分支预览。';

function kvOf(env) {
  for (let i = 0; i < KV_NAMES.length; i++) {
    const kv = env && env[KV_NAMES[i]];
    if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') return kv;
  }
  return null;
}

function kvFail(request) {
  return fail('KV_UNAVAILABLE', 503, request, {
    kvAvailable: false,
    hint: KV_HINT,
    boundNames: KV_NAMES
  });
}

/* ---------------- 存储读写 ---------------- */

async function readIndex(kv) {
  try {
    const raw = await kv.get(ADMIN_LIST_KEY, 'json');
    const users = raw && Array.isArray(raw.users) ? raw.users : [];
    return { users: users, updatedAt: (raw && raw.updatedAt) || '' };
  } catch (e) {
    return { users: [], updatedAt: '' };
  }
}

async function writeIndex(kv, users) {
  await kv.put(ADMIN_LIST_KEY, JSON.stringify({ users: users, updatedAt: nowIso() }));
}

async function readUser(kv, uid) {
  try {
    const raw = await kv.get(USER_PREFIX + uid, 'json');
    if (!raw || typeof raw !== 'object') return null;
    return {
      uid: raw.uid || uid,
      username: raw.username || '',
      faces: Array.isArray(raw.faces) ? raw.faces : [],
      devices: Array.isArray(raw.devices) ? raw.devices : [],
      reEnroll: (raw.reEnroll && typeof raw.reEnroll === 'object') ? raw.reEnroll : null,
      updatedAt: raw.updatedAt || ''
    };
  } catch (e) {
    return null;
  }
}

async function writeUser(kv, rec) {
  rec.updatedAt = nowIso();
  await kv.put(USER_PREFIX + rec.uid, JSON.stringify(rec));
}

async function readDevice(kv, deviceId) {
  if (!deviceId) return null;
  try {
    const raw = await kv.get(DEVICE_PREFIX + deviceId, 'json');
    return raw && typeof raw === 'object' ? raw : null;
  } catch (e) { return null; }
}

/** 同步全局清单中该账号的摘要条目（与主站 touchAdminIndex 结构一致，额外带 reEnroll 标记） */
async function touchIndexOne(kv, rec) {
  try {
    const idx = await readIndex(kv);
    const list = idx.users.slice();
    const live = rec.faces.filter(f => f.status !== 'deleted');
    const entry = {
      uid: rec.uid,
      username: rec.username || '',
      faceCount: live.length,
      faces: live.map(f => ({
        faceId: f.faceId,
        label: f.label || '',
        createdAt: f.createdAt || '',
        status: f.status || 'active',
        hasThumb: !!f.thumb
      })),
      reEnrollAt: (rec.reEnroll && rec.reEnroll.status === 'pending') ? (rec.reEnroll.requestedAt || '') : '',
      updatedAt: nowIso()
    };
    const i = list.findIndex(x => x && x.uid === rec.uid);
    if (i >= 0) list[i] = entry; else list.push(entry);
    await writeIndex(kv, list);
  } catch (e) { /* 清单同步失败不影响主流程 */ }
}

/** 从清单移除账号条目（账号已无任何记录时使用；当前仅软删除，不触发） */
async function removeIndexOne(kv, uid) {
  try {
    const idx = await readIndex(kv);
    const list = idx.users.filter(x => x && x.uid !== uid);
    if (list.length !== idx.users.length) await writeIndex(kv, list);
  } catch (e) {}
}

/* ---------------- 视图组装（白名单，绝不下发描述子） ---------------- */

function isoOrEmpty(v) { return str(v, 40); }

function faceView(f, devMap) {
  const src = (f && typeof f === 'object') ? f : {};
  const dev = (src.device && typeof src.device === 'object') ? src.device : null;
  let device = null;
  if (dev || (src.deviceId)) {
    const deviceId = str((dev && dev.deviceId) || src.deviceId, 120);
    const live = (deviceId && devMap) ? devMap[deviceId] : null;
    device = {
      deviceId: deviceId,
      ua: str((dev && dev.ua) || (live && live.ua), 300),
      platform: str((dev && dev.platform) || (live && live.platform), 60),
      createdAt: isoOrEmpty((dev && dev.createdAt) || (live && live.firstSeenAt)),
      firstSeenAt: isoOrEmpty(live && live.firstSeenAt),
      lastLoginAt: isoOrEmpty(live && live.lastLoginAt),
      loginCount: Number((live && live.loginCount) || 0) || 0,
      trusted: !!(live && live.trusted),
      status: str((live && live.status) || 'active', 20)
    };
  }
  const thumb = str(src.thumb, THUMB_MAX_CHARS);
  return {
    faceId: str(src.faceId, 120),
    label: str(src.label, 40),
    thumb: thumb,
    hasThumb: !!thumb,
    createdAt: isoOrEmpty(src.createdAt),
    updatedAt: isoOrEmpty(src.updatedAt),
    status: STATUSES.indexOf(str(src.status, 20)) >= 0 ? str(src.status, 20) : 'active',
    version: Number(src.version || 0) || 0,
    source: str(src.source, 40),
    device: device
  };
}

function deviceView(d) {
  const src = (d && typeof d === 'object') ? d : {};
  return {
    deviceId: str(src.deviceId, 120),
    ua: str(src.ua, 300),
    platform: str(src.platform, 60),
    firstSeenAt: isoOrEmpty(src.firstSeenAt),
    lastLoginAt: isoOrEmpty(src.lastLoginAt),
    loginCount: Number(src.loginCount || 0) || 0,
    trusted: !!src.trusted,
    verifyMethod: str(src.verifyMethod, 40),
    verifiedAt: isoOrEmpty(src.verifiedAt),
    status: str(src.status, 20)
  };
}

function accountView(rec, indexEntry) {
  const devMap = {};
  (rec.devices || []).forEach(d => { if (d && d.deviceId) devMap[String(d.deviceId)] = d; });
  // 账号记录里的设备是精简快照，这里只做设备列表展示；人脸绑定设备详情走 readDevice 补齐
  const faces = rec.faces.map(f => faceView(f, devMap));
  const live = faces.filter(f => f.status !== 'deleted');
  const rotated = faces.filter(f => f.status === 'deleted');
  return {
    uid: rec.uid,
    username: rec.username || (indexEntry && indexEntry.username) || '',
    maxFaces: MAX_FACES,
    faceCount: live.length,
    slotsLeft: Math.max(0, MAX_FACES - live.length),
    full: live.length >= MAX_FACES,
    activeCount: live.filter(f => f.status === 'active').length,
    disabledCount: live.filter(f => f.status === 'disabled').length,
    deletedCount: rotated.length,
    faces: live,
    rotatedFaces: rotated,
    devices: (rec.devices || []).map(deviceView),
    reEnroll: (rec.reEnroll && rec.reEnroll.status === 'pending') ? {
      status: 'pending',
      requestedAt: isoOrEmpty(rec.reEnroll.requestedAt),
      requestedBy: str(rec.reEnroll.requestedBy, 40),
      note: str(rec.reEnroll.note, 200)
    } : null,
    updatedAt: isoOrEmpty(rec.updatedAt || (indexEntry && indexEntry.updatedAt))
  };
}

/* ---------------- 参数校验 ---------------- */

function findFace(rec, faceId) {
  const id = str(faceId, 120);
  if (!id) return null;
  for (let i = 0; i < rec.faces.length; i++) {
    if (rec.faces[i] && String(rec.faces[i].faceId) === id) return rec.faces[i];
  }
  return null;
}

function cleanLabel(v) {
  const s = str(v, 24).replace(/[\r\n\t]/g, ' ');
  return s;
}

/* ---------------- 主处理 ---------------- */

export async function onRequest(context) {
  const { request, env } = context;
  const pre = preflight(request);
  if (pre) return pre;

  const ok = await isAdmin(request, env);
  if (!ok) return unauthorized(request);

  const kv = kvOf(env);
  if (!kv) return kvFail(request);

  const url = new URL(request.url);
  const action = str(url.searchParams.get('action'), 40).toLowerCase() || 'list';

  try {
    /* ===== 列表 ===== */
    if (request.method === 'GET' && action === 'list') {
      const idx = await readIndex(kv);
      const uids = [];
      (idx.users || []).forEach(u => { if (u && u.uid && uids.indexOf(String(u.uid)) < 0) uids.push(String(u.uid)); });

      // 清单缺失/为空时用前缀扫描兜底，避免「已有数据但后台空白」
      if (!uids.length) {
        try {
          const listed = await kv.list({ prefix: USER_PREFIX, limit: 1000 });
          (listed.keys || []).forEach(k => {
            const uid = String(k.name || '').slice(USER_PREFIX.length);
            if (uid && uids.indexOf(uid) < 0) uids.push(uid);
          });
        } catch (e) { /* 扫描失败忽略，返回空列表 */ }
      }

      const idxMap = {};
      (idx.users || []).forEach(u => { if (u && u.uid) idxMap[String(u.uid)] = u; });

      const accounts = [];
      for (let i = 0; i < uids.length; i++) {
        const rec = await readUser(kv, uids[i]);
        if (!rec) continue;
        accounts.push(accountView(rec, idxMap[uids[i]]));
      }

      // 排序：有重新录入请求的优先，其次人脸数多的优先，最后按最近更新
      accounts.sort((a, b) => {
        const ra = a.reEnroll ? 1 : 0;
        const rb = b.reEnroll ? 1 : 0;
        if (ra !== rb) return rb - ra;
        if (a.faceCount !== b.faceCount) return b.faceCount - a.faceCount;
        return String(b.updatedAt).localeCompare(String(a.updatedAt));
      });

      const totalFaces = accounts.reduce((n, a) => n + a.faceCount, 0);
      const fullAccounts = accounts.filter(a => a.full).length;
      const pendingReEnroll = accounts.filter(a => a.reEnroll).length;

      return json({
        ok: true,
        kind: 'face',
        kvAvailable: true,
        source: 'kv',
        kvKey: ADMIN_LIST_KEY,
        maxFaces: MAX_FACES,
        totalAccounts: accounts.length,
        totalFaces: totalFaces,
        fullAccounts: fullAccounts,
        pendingReEnroll: pendingReEnroll,
        accounts: accounts,
        updatedAt: idx.updatedAt || ''
      }, 200, request);
    }

    /* ===== 单张详情 ===== */
    if (request.method === 'GET' && action === 'detail') {
      const uid = str(url.searchParams.get('uid'), 120);
      const faceId = str(url.searchParams.get('faceId'), 120);
      if (!uid) return fail('缺少 uid', 400, request);
      const rec = await readUser(kv, uid);
      if (!rec) return fail('账号人脸记录不存在', 404, request);
      const face = findFace(rec, faceId);
      if (!face) return fail('人脸记录不存在', 404, request);

      const devMap = {};
      (rec.devices || []).forEach(d => { if (d && d.deviceId) devMap[String(d.deviceId)] = d; });
      const view = faceView(face, devMap);
      const deviceId = (view.device && view.device.deviceId) || '';
      const liveDev = await readDevice(kv, deviceId);

      return json({
        ok: true,
        kind: 'face',
        kvAvailable: true,
        uid: rec.uid,
        username: rec.username || '',
        maxFaces: MAX_FACES,
        face: view,
        device: liveDev ? deviceView(liveDev) : (view.device || null),
        accountDevices: (rec.devices || []).map(deviceView),
        updatedAt: isoOrEmpty(rec.updatedAt)
      }, 200, request);
    }

    /* ===== 写操作 ===== */
    if (request.method === 'POST') {
      const body = await readBody(request);
      const op = str(body.action || url.searchParams.get('action'), 40).toLowerCase();
      const uid = str(body.uid, 120);
      if (!uid) return fail('缺少 uid', 400, request);

      const rec = await readUser(kv, uid);
      if (!rec) return fail('账号人脸记录不存在', 404, request);

      const face = body.faceId ? findFace(rec, body.faceId) : null;

      if (op === 'rename') {
        if (!face) return fail('人脸记录不存在', 404, request);
        const label = cleanLabel(body.label);
        if (!label) return fail('名称不能为空', 400, request);
        if (face.status === 'deleted') return fail('该人脸已删除，无法更名', 400, request);
        face.label = label;
        face.updatedAt = nowIso();
        await writeUser(kv, rec);
        await touchIndexOne(kv, rec);
        return json({ ok: true, action: op, uid: uid, faceId: face.faceId, label: label, account: accountView(rec, null) }, 200, request);
      }

      if (op === 'disable' || op === 'enable') {
        if (!face) return fail('人脸记录不存在', 404, request);
        if (face.status === 'deleted') return fail('该人脸已删除，无法切换状态', 400, request);
        face.status = (op === 'disable') ? 'disabled' : 'active';
        face.updatedAt = nowIso();
        await writeUser(kv, rec);
        await touchIndexOne(kv, rec);
        return json({ ok: true, action: op, uid: uid, faceId: face.faceId, status: face.status, account: accountView(rec, null) }, 200, request);
      }

      if (op === 'delete') {
        if (!face) return fail('人脸记录不存在', 404, request);
        if (face.status === 'deleted') return fail('该人脸已是删除状态', 400, request);
        // 软删除：与主站 unbind 一致，仅标记状态；同时清除缩略图，避免残留采集照片
        face.status = 'deleted';
        face.thumb = '';
        face.updatedAt = nowIso();
        await writeUser(kv, rec);
        await touchIndexOne(kv, rec);
        return json({ ok: true, action: op, uid: uid, faceId: face.faceId, account: accountView(rec, null) }, 200, request);
      }

      if (op === 'restore') {
        if (!face) return fail('人脸记录不存在', 404, request);
        if (face.status !== 'deleted') return fail('该人脸未处于删除状态', 400, request);
        const live = rec.faces.filter(f => f.status !== 'deleted');
        if (live.length >= MAX_FACES) return fail('该账号人脸额度已满（上限 ' + MAX_FACES + ' 张），无法恢复', 400, request);
        face.status = 'active';
        face.updatedAt = nowIso();
        await writeUser(kv, rec);
        await touchIndexOne(kv, rec);
        return json({ ok: true, action: op, uid: uid, faceId: face.faceId, account: accountView(rec, null) }, 200, request);
      }

      if (op === 'request-reenroll') {
        const note = str(body.note, 200);
        rec.reEnroll = {
          status: 'pending',
          requestedAt: nowIso(),
          requestedBy: str(body.operator, 40) || 'admin',
          note: note,
          faceId: face ? face.faceId : (str(body.faceId, 120) || '')
        };
        await writeUser(kv, rec);
        await touchIndexOne(kv, rec);
        return json({ ok: true, action: op, uid: uid, reEnroll: rec.reEnroll, account: accountView(rec, null) }, 200, request);
      }

      if (op === 'cancel-reenroll') {
        rec.reEnroll = { status: 'cancelled', requestedAt: nowIso(), requestedBy: str(body.operator, 40) || 'admin', note: '' };
        await writeUser(kv, rec);
        await touchIndexOne(kv, rec);
        return json({ ok: true, action: op, uid: uid, reEnroll: null, account: accountView(rec, null) }, 200, request);
      }

      return fail('未知操作：' + (op || '（空）'), 400, request);
    }

    return fail('不支持的请求方法或 action', 405, request);
  } catch (e) {
    return fail('人脸管理接口异常：' + (e && e.message ? e.message : '未知错误'), 500, request);
  }
}
