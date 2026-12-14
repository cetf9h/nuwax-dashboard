// 鉴权模块：支持「账号密码登录」与「手动粘贴 ACCESS_TOKEN」双通道
// 凭据落盘 data/token.txt（0600），密码经 AES-256-GCM 加密存 data/config.json
'use strict';

const fs = require('fs');
const path = require('path');

class Auth {
  constructor(config, log, login, notifier) {
    this.config = config;
    this.log = log;
    this.login = login;
    this.notifier = notifier || { event: async () => {} };
    this.token = null;
    this.expireAtMs = null;
    this.userInfo = null;
    this.listeners = [];
    this.lastTokenMtime = 0;
    this.timer = null;
    this.error = null;
    this.lastCheck = 0;
    this.relogging = false;
  }

  onToken(fn) {
    this.listeners.push(fn);
  }

  tokenPath() {
    return this.login ? this.login.tokenPath() : path.join(this.config._file, '..', 'token.txt');
  }

  saveConfig() {
    try {
      const clean = { ...this.config };
      delete clean._file;
      fs.writeFileSync(this.config._file, JSON.stringify(clean, null, 2));
    } catch (e) {
      this.log.error('Auth', `配置落盘失败: ${e.message}`);
    }
  }

  maskAccount(acc) {
    if (!acc) return '';
    if (/^\d{11}$/.test(acc)) return acc.slice(0, 3) + '****' + acc.slice(7);
    if (acc.includes('@')) {
      const [u, d] = acc.split('@');
      return (u.length > 2 ? u.slice(0, 2) + '***' : u + '***') + '@' + d;
    }
    return acc.length > 4 ? acc.slice(0, 2) + '***' + acc.slice(-1) : acc;
  }

  parseExpiry(token, expireDate) {
    if (expireDate) {
      const ms = Date.parse(String(expireDate).replace(' ', 'T'));
      if (!Number.isNaN(ms) && ms > Date.now() - 86400000) return ms;
      const num = Number(expireDate);
      if (!Number.isNaN(num) && num > 1e12) return num;
      if (!Number.isNaN(num) && num > 1e9) return num * 1000;
    }
    // 尝试按 JWT 解析 exp 字段
    try {
      const parts = String(token || '').split('.');
      if (parts.length === 3) {
        const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (p && p.exp) return p.exp * 1000;
      }
    } catch {}
    return null;
  }

  expiryText() {
    if (!this.expireAtMs) return this.token ? '由服务端管理' : '未知';
    const d = new Date(this.expireAtMs);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  status() {
    const a = this.config.auth || {};
    const daysLeft = this.expireAtMs
      ? Math.max(0, (this.expireAtMs - Date.now()) / 86400000).toFixed(1)
      : null;
    return {
      ok: !!this.token,
      user_name: (this.userInfo && (this.userInfo.nickName || this.userInfo.userName || this.userInfo.email || this.userInfo.phone)) || '',
      user_id: (this.userInfo && (this.userInfo.id || this.userInfo.userId)) || null,
      expires_at: this.expireAtMs ? new Date(this.expireAtMs).toISOString() : null,
      expires_text: this.expiryText(),
      days_left: daysLeft,
      source: this.token ? (a.source || 'token-file') : 'none',
      account_masked: this.maskAccount(a.account || ''),
      has_password: !!a.passwordEnc,
      auto_relogin: a.autoRelogin !== false,
      relogin_days: a.reloginDays || 3,
      error: this.error,
    };
  }

  async init() {
    const tp = this.tokenPath();
    if (tp && fs.existsSync(tp)) {
      const raw = fs.readFileSync(tp, 'utf8').trim();
      const tok = raw.split(/\r?\n/)[0].trim();
      if (tok) {
        this.lastTokenMtime = fs.statSync(tp).mtimeMs;
        const a = this.config.auth || {};
        this.acceptToken(tok, a.source || 'token-file', a.expireDate || '');
      }
    }
    if (!this.token) {
      this.error = '待登录：请在「🔑 凭据与登录」输入账号密码或粘贴 ACCESS_TOKEN';
      this.log.warn('Auth', this.error);
    }

    this.timer = setInterval(() => {
      this.pollTokenFile().catch(() => {});
      this.ensureFresh().catch(() => {});
    }, 60 * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  acceptToken(token, source, expireDate = '') {
    this.token = token;
    this.error = null;
    this.expireAtMs = this.parseExpiry(token, expireDate);
    this.log.info('Auth', `Token 已加载（来源 ${source}，长度 ${token.length}，有效期 ${this.expiryText()}）`);
    for (const fn of this.listeners) {
      try { fn(token); } catch (e) { this.log.error('Auth', `Token 回调异常: ${e.message}`); }
    }
  }

  setUserInfo(info) {
    if (info && typeof info === 'object') {
      this.userInfo = info;
      this.error = null;
    }
  }

  markInvalid(reason) {
    this.error = reason || '登录态已失效（401），请重新登录或更新 Token';
    this.log.error('Auth', this.error);
    this.notifier.event('auth_invalid', 'Nuwax 凭据失效', this.error, 60).catch(() => {});
  }

  // 通道 1：账号密码登录（支持人工完成官方阿里云人机验证后传入 captchaVerifyParam）
  async loginAndStore(account, password, opts = {}) {
    if (!this.login) throw new Error('登录模块未初始化');
    const remember = opts.remember !== false;
    const captchaVerifyParam = opts.captchaVerifyParam || '';
    const r = await this.login.loginByPassword(String(account).trim(), password, captchaVerifyParam);

    const tp = this.tokenPath();
    fs.mkdirSync(path.dirname(tp), { recursive: true });
    fs.writeFileSync(tp, r.token + '\n', { mode: 0o600 });
    this.lastTokenMtime = fs.statSync(tp).mtimeMs;

    const prev = this.config.auth || {};
    this.config.auth = {
      ...prev,
      source: 'password-login',
      expireDate: r.expireDate || '',
      ...(remember ? {
        account: String(account).trim(),
        passwordEnc: this.login.encryptPassword(password),
      } : {}),
    };
    this.saveConfig();

    this.acceptToken(r.token, 'password-login', r.expireDate || '');
    return { ok: true, ...this.status() };
  }

  // 通道 2：手动粘贴 ACCESS_TOKEN / ticket
  async importToken(rawToken, verifyFn) {
    let tok = String(rawToken || '').trim();
    tok = tok.replace(/^Bearer\s+/i, '').replace(/^ticket=/i, '').trim();
    if (!tok || tok.length < 16) throw new Error('Token 格式无效或过短');

    // 先校验该 Token 能否通过 /api/user/getLoginInfo
    if (typeof verifyFn === 'function') {
      const info = await verifyFn(tok);
      this.userInfo = info;
    }

    const tp = this.tokenPath();
    fs.mkdirSync(path.dirname(tp), { recursive: true });
    fs.writeFileSync(tp, tok + '\n', { mode: 0o600 });
    this.lastTokenMtime = fs.statSync(tp).mtimeMs;

    const prev = this.config.auth || {};
    this.config.auth = {
      ...prev,
      source: 'manual-token',
      expireDate: '',
    };
    this.saveConfig();

    this.acceptToken(tok, 'manual-token', '');
    return { ok: true, ...this.status() };
  }

  // 用已保存的账号密码重登（仅在服务端未开启验证码时自动执行；若服务端需要验证码则抛错提醒人工处理）
  async reloginSaved() {
    const a = this.config.auth || {};
    if (!a.account || !a.passwordEnc) throw new Error('未保存账号密码，请先用账号密码登录');
    if (this.relogging) throw new Error('重登进行中');
    this.relogging = true;
    try {
      const tenant = await this.login.getTenantConfig().catch(() => ({ openCaptcha: false }));
      if (tenant.openCaptcha) {
        throw new Error('服务端已开启人机验证，无法自动重登，请在面板手动完成验证或粘贴 Token');
      }
      const password = this.login.decryptPassword(a.passwordEnc);
      return await this.loginAndStore(a.account, password, { remember: false, captchaVerifyParam: '' });
    } finally {
      this.relogging = false;
    }
  }

  // 每 6 小时检查一次过期时间；若剩余不足 reloginDays 且服务端无验证码则自动重登续期
  async ensureFresh() {
    const now = Date.now();
    if (now - this.lastCheck < 6 * 3600 * 1000) return;
    this.lastCheck = now;
    const a = this.config.auth || {};
    if (a.autoRelogin === false || !a.account || !a.passwordEnc) return;
    if (!this.expireAtMs) return;
    const daysLeft = (this.expireAtMs - now) / 86400000;
    if (daysLeft > Number(a.reloginDays || 3)) return;
    try {
      await this.reloginSaved();
      this.log.info('Auth', '凭据临近过期，已自动重登续期');
    } catch (e) {
      this.log.warn('Auth', `自动续期未执行：${e.message}`);
      this.notifier.event('auth_renew_fail', 'Nuwax 自动续期提醒', e.message, 360).catch(() => {});
    }
  }

  async clearLogin() {
    const a = this.config.auth || {};
    try { fs.unlinkSync(this.tokenPath()); } catch {}
    this.config.auth = {
      account: '',
      passwordEnc: '',
      source: '',
      expireDate: '',
      autoRelogin: a.autoRelogin !== false,
      reloginDays: a.reloginDays || 3,
    };
    this.saveConfig();
    this.lastTokenMtime = 0;
    this.token = null;
    this.expireAtMs = null;
    this.userInfo = null;
    this.error = '已清除登录凭据，请重新登录或粘贴 Token';
    this.log.info('Auth', '已清除登录凭据');
    return { ok: true };
  }

  async pollTokenFile() {
    const tp = this.tokenPath();
    if (!tp || !fs.existsSync(tp)) return;
    const mtime = fs.statSync(tp).mtimeMs;
    if (mtime <= this.lastTokenMtime) return;
    const tok = fs.readFileSync(tp, 'utf8').trim().split(/\r?\n/)[0].trim();
    if (!tok) return;
    this.lastTokenMtime = mtime;
    this.log.info('Auth', '检测到 token.txt 更新，正在重新加载…');
    this.acceptToken(tok, 'token-file', '');
  }
}

module.exports = Auth;
