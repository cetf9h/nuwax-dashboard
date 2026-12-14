// 面板登录保护：会话 Cookie + Basic Auth 双通道，带防暴力破解节流
'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'nw_panel';
const COOKIE_TTL_MS = 7 * 24 * 3600 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hmacHex(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class PanelAuth {
  constructor(config, log) {
    this.log = log;
    this.user = String(process.env.NW_PANEL_USER || 'admin').trim() || 'admin';
    let hash = String(process.env.NW_PANEL_PASSWORD_HASH || '').trim().toLowerCase();
    const pass = String(process.env.NW_PANEL_PASSWORD || '');
    if (!hash && pass) hash = sha256(this.user + ':' + pass);
    if (!hash && config && config.panel && config.panel.pass_hash) {
      hash = String(config.panel.pass_hash).trim().toLowerCase();
    }
    this.enabled = /^[0-9a-f]{64}$/.test(hash);
    this.hash = this.enabled ? hash : '';
    this.showHint = process.env.NW_PANEL_HINT === '1';
    this._cookieKey = crypto.createHash('sha256').update('nw-panel-cookie-v1:' + (this.hash || 'none')).digest();
    this._fails = [];
  }

  verifyLogin(user, password) {
    if (!this.enabled) return { ok: true };
    const now = Date.now();
    this._fails = this._fails.filter((t) => now - t < FAIL_WINDOW_MS);
    if (this._fails.length >= FAIL_LIMIT) {
      const wait = Math.ceil((FAIL_WINDOW_MS - (now - this._fails[0])) / 60000);
      return { ok: false, error: `尝试次数过多，约 ${Math.max(wait, 1)} 分钟后再试` };
    }
    const pair = String(user || '') + ':' + String(password || '');
    let ok = false;
    if (pair.length <= 256) {
      ok = safeEq(sha256(pair), this.hash);
    }
    if (ok) {
      this._fails = [];
      return { ok: true };
    }
    this._fails.push(now);
    return { ok: false, error: '用户名或密码不对' };
  }

  issueCookie(req) {
    return this._cookie(req, Date.now() + COOKIE_TTL_MS, Math.floor(COOKIE_TTL_MS / 1000));
  }

  clearCookie(req) {
    return this._cookie(req, 0, 0);
  }

  _cookie(req, exp, maxAge) {
    const parts = [
      `${COOKIE_NAME}=${exp}.${hmacHex(this._cookieKey, String(exp))}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAge}`,
    ];
    const fwd = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    if (fwd === 'https' || (req.socket && req.socket.encrypted)) parts.push('Secure');
    return parts.join('; ');
  }

  _verifyCookie(req) {
    const raw = String(req.headers.cookie || '');
    const m = new RegExp(COOKIE_NAME + '=([0-9]+)\\.([0-9a-f]{64})').exec(raw);
    if (!m) return false;
    const exp = m[1];
    if (Date.now() > Number(exp)) return false;
    return safeEq(m[2], hmacHex(this._cookieKey, exp));
  }

  check(req, res) {
    if (!this.enabled) return true;
    if (this._verify(req) || this._verifyCookie(req)) return true;
    const accept = String(req.headers.accept || '');
    const wantsHtml = /text\/html/.test(accept) || /application\/xhtml/.test(accept);
    const isPage = (req.method === 'GET' || req.method === 'HEAD') && !/api\//.test(req.url) && wantsHtml;
    if (isPage) {
      res.writeHead(302, {
        'cache-control': 'no-store',
        location: '/login' + (this.showHint ? `?hint=1&user=${encodeURIComponent(this.user)}` : ''),
      });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    return false;
  }

  _verify(req) {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(String(req.headers.authorization || ''));
    if (!m) return false;
    let pair = '';
    try { pair = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
    if (!pair || pair.length > 256) return false;
    return safeEq(sha256(pair), this.hash);
  }
}

module.exports = PanelAuth;
