/* ============================================================
   民航收藏馆后台 · 公共前端能力（独立文件，全局挂载 window.GcAdminCommon）
   - 读取后台本地配置（ADMIN_TOKEN / 主站地址），复用系统设置里的输入
   - 统一请求主站接口（自动带 X-Admin-Token 请求头）
   - 统一 toast 提示
   ============================================================ */
(function () {
  'use strict';

  var DB_KEY = 'aa_standalone_db_v1';
  var MAIN_DEFAULT = 'https://henry126923.pages.dev';

  function readDB() {
    try {
      var raw = localStorage.getItem(DB_KEY);
      return raw ? (JSON.parse(raw) || {}) : {};
    } catch (e) {
      return {};
    }
  }

  function settings() {
    var d = readDB();
    return (d && d.settings) ? d.settings : {};
  }

  /** 主站地址：优先系统设置里的主站地址，缺省线上主站 */
  function mainBase() {
    var s = settings();
    var b = s.ucApiBase ? String(s.ucApiBase) : '';
    if (!b) b = MAIN_DEFAULT;
    return b.replace(/\/+$/, '');
  }

  /** 管理员令牌：复用后台已有的 ADMIN_TOKEN 配置（系统设置 → 主站管理令牌） */
  function adminToken() {
    var s = settings();
    return String(s.adminToken || s.ucMainToken || '');
  }

  function hasToken() {
    return !!adminToken();
  }

  function errText(data, status) {
    if (data && (data.error || data.message || data.msg)) return data.error || data.message || data.msg;
    return 'HTTP ' + status;
  }

  /** 后台自身已实现（或已补齐）的接口：优先走同源，可携带后台会话 Cookie，避免跨域拿不到会话 */
  var SAME_API = [
    '/api/face', '/api/model-health', '/api/ai-entries', '/api/config-check',
    '/api/admin/', '/api/vault', '/api/data-saver', '/api/maintenance',
    '/api/notices', '/api/notify', '/api/users', '/api/account', '/api/accounts',
    '/api/order', '/api/products', '/api/projects', '/api/temp-accounts',
    '/api/token-usage', '/api/user-quota', '/api/qa-logs', '/api/banners',
    '/api/ads', '/api/news', '/api/sms-check', '/api/sms-verify', '/api/feedback'
  ];

  /** 该接口是否在后台项目内有实现（决定是否同源优先） */
  function sameOrigin(path) {
    var p = String(path || '');
    for (var i = 0; i < SAME_API.length; i++) {
      if (p.indexOf(SAME_API[i]) === 0) return true;
    }
    return false;
  }

  function parseJSON(txt) {
    try { return txt ? JSON.parse(txt) : null; } catch (e) { return null; }
  }

  function makeError(data, status, url) {
    var msg = errText(data, status);
    if (data && data.hint) msg = msg + '（' + data.hint + '）';
    var err = new Error(msg);
    err.status = status;
    err.code = (data && data.error) || '';
    err.hint = (data && data.hint) || '';
    err.missing = (data && data.missing) || [];
    err.url = url;
    return err;
  }

  /** 单次请求：区分"业务失败"与"接口未部署（返回 HTML）"两类错误 */
  function once(url, init) {
    return fetch(url, init).then(function (res) {
      return res.text().then(function (txt) {
        var data = parseJSON(txt);
        if (!res.ok) throw makeError(data, res.status, url);
        if (data === null) {
          var e2 = new Error('接口 ' + url + ' 返回了 HTML 而不是 JSON，说明该接口未在后端项目部署（HTTP ' + res.status + '）');
          e2.status = res.status;
          e2.code = 'not_deployed';
          e2.url = url;
          throw e2;
        }
        if (data.ok === false) throw makeError(data, res.status, url);
        return data;
      });
    });
  }

  /**
   * 请求后台/主站接口
   * - 后台已实现的接口优先同源（携带后台会话 Cookie），失败自动回落到主站
   * - 主站接口失败（404/405/未部署）自动回落到同源
   * @param {string} path 形如 /api/face?action=admin-list
   * @param {object} opts { method, body }
   */
  function request(path, opts) {
    opts = opts || {};
    var headers = { 'Accept': 'application/json' };
    var token = adminToken();
    if (token) headers['X-Admin-Token'] = token;
    var init = {
      method: opts.method || 'GET',
      headers: headers,
      credentials: 'include',
      cache: 'no-store'
    };
    if (opts.body) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
      init.signal = AbortSignal.timeout(20000);
    }

    var order = sameOrigin(path) ? ['', mainBase()] : [mainBase(), ''];
    function attempt(i, lastErr) {
      if (i >= order.length) throw lastErr;
      return once(order[i] + path, init).catch(function (err) {
        var retryable = err && (err.code === 'not_deployed' || err.status === 404 || err.status === 405 || err.status === 502 || err.status === 503);
        if (!retryable) throw err;
        return attempt(i + 1, err);
      });
    }
    return Promise.resolve().then(function () { return attempt(0, null); });
  }

  function toastWrap() {
    var wrap = document.getElementById('gcToastWrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'gcToastWrap';
      wrap.className = 'gc-toast-wrap';
      document.body.appendChild(wrap);
    }
    return wrap;
  }

  /** toast(msg, type) type: ok | err | warn | info */
  function toast(msg, type) {
    var wrap = toastWrap();
    var el = document.createElement('div');
    el.className = 'gc-toast ' + (type || 'info');
    el.textContent = String(msg == null ? '' : msg);
    wrap.appendChild(el);
    setTimeout(function () { el.classList.add('show'); }, 10);
    setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 220);
    }, type === 'err' ? 5200 : 3200);
  }

  function fmtTime(t) {
    if (t === null || t === undefined || t === '') return '—';
    var d;
    if (typeof t === 'number' && isFinite(t)) {
      d = new Date(t < 1e12 ? t * 1000 : t);
    } else {
      var s = String(t).trim();
      if (!s) return '—';
      if (/^\d+$/.test(s)) {
        var n = parseInt(s, 10);
        d = new Date(s.length <= 10 ? n * 1000 : n);
      } else {
        d = new Date(s.replace(' ', 'T'));
      }
    }
    if (!d || isNaN(d.getTime())) return String(t);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  window.GcAdminCommon = {
    DB_KEY: DB_KEY,
    MAIN_DEFAULT: MAIN_DEFAULT,
    readDB: readDB,
    settings: settings,
    mainBase: mainBase,
    adminToken: adminToken,
    hasToken: hasToken,
    sameOrigin: sameOrigin,
    request: request,
    toast: toast,
    fmtTime: fmtTime,
    esc: esc
  };
})();
