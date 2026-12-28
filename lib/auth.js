// 鉴权模块：支持多 Nuwax 账号保存与切换、账号密码登录、手动粘贴 Token
// 账号与凭据落盘 data/accounts.json（0600）；兼容旧版 data/token.txt 与 config.auth。
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function emptyTarget() {
  return { cId: '', topic: '', appStage: '', agentId: '' };
}

function normalizeTarget(t) {
  const x = t || {};
  return {
    cId: String(x.cId || '').trim(),
    topic: String(x.topic || '').trim(),
    appStage: String(x.appStage || '').trim(),
    agentId: String(x.agentId || '').trim(),
  };
}

function normalizeUserInfo(info) {
  if (!info || typeof info !== 'object') return null;
  return {
    id: info.id ?? info.userId ?? null,
    userName: info.userName || info.username || '',
    nickName: info.nickName || info.nickname || '',
    email: info.email || '',
    phone: info.phone || '',
  };
}

function displayName(info) {
  if (!info) return '';
  return info.nickName || info.userName || info.email || info.phone || '';
}

class Auth {
  constructor(config, log, login, notifier) {
    this.config = config;
    this.log = log;
    this.login = login;
    this.notifier = notifier || { event: async () => {} };
    this.accounts = [];
    this.activeId = '';
    this.token = null;
    this.expireAtMs = null;
    this.userInfo = null;
    this.listeners = [];
    this.lastTokenMtime = 0;
    this.timer = null;
    this.error = null;
    this.lastCheck = 0;
    this.relogging = false;
    this.freshChecked = new Map();
    const configFile = this.config._file || path.join(process.cwd(), 'data', 'config.json');
    this.accountsFile = path.join(path.dirname(configFile), 'accounts.json');
  }

  onToken(fn) {
    this.listeners.push(fn);
  }

  notifyToken(token) {
    for (const fn of this.listeners) {
      try {
        fn(token || null);
      } catch (e) {
        this.log.error('Auth', `Token 回调异常: ${e.message}`);
      }
    }
  }

  tokenPath() {
    return this.login ? this.login.tokenPath() : path.join(path.dirname(this.accountsFile), 'token.txt');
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

  loadAccounts() {
    try {
      if (!fs.existsSync(this.accountsFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8'));
      if (!raw || !Array.isArray(raw.accounts)) return;
      this.accounts = raw.accounts
        .filter((p) => p && typeof p === 'object' && p.id)
        .map((p) => ({
          id: String(p.id),
          account: String(p.account || ''),
          passwordEnc: String(p.passwordEnc || ''),
          source: String(p.source || ''),
          expireDate: String(p.expireDate || ''),
          token: String(p.token || ''),
          userId: p.userId ?? (p.userInfo && p.userInfo.id) ?? null,
          userInfo: normalizeUserInfo(p.userInfo),
          target: normalizeTarget(p.target),
          createdAt: p.createdAt || '',
          updatedAt: p.updatedAt || '',
        }));
      this.activeId = String(raw.activeId || '');
      if (!this.accounts.some((p) => p.id === this.activeId)) this.activeId = '';
    } catch (e) {
      this.log.warn('Auth', `读取多账号存储失败：${e.message}`);
    }
  }

  saveAccounts() {
    try {
      fs.mkdirSync(path.dirname(this.accountsFile), { recursive: true });
      const data = { activeId: this.activeId, accounts: this.accounts };
      fs.writeFileSync(this.accountsFile, JSON.stringify(data, null, 2), { mode: 0o600 });
      try { fs.chmodSync(this.accountsFile, 0o600); } catch {}
    } catch (e) {
      this.log.error('Auth', `账号文件落盘失败：${e.message}`);
    }
  }

  readTokenFile() {
    try {
      const tp = this.tokenPath();
      if (!tp || !fs.existsSync(tp)) return '';
      return fs.readFileSync(tp, 'utf8').trim().split(/\r?\n/)[0].trim();
    } catch {
      return '';
    }
  }

  writeTokenFile(token) {
    const tp = this.tokenPath();
    try {
      if (!token) {
        try { fs.unlinkSync(tp); } catch {}
        this.lastTokenMtime = 0;
        return;
      }
      fs.mkdirSync(path.dirname(tp), { recursive: true });
      fs.writeFileSync(tp, token + '\n', { mode: 0o600 });
      try { fs.chmodSync(tp, 0o600); } catch {}
      this.lastTokenMtime = fs.statSync(tp).mtimeMs;
    } catch (e) {
      this.log.warn('Auth', `token.txt 同步失败：${e.message}`);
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

  expiryTextFor(expireAtMs, hasToken) {
    if (!expireAtMs) return hasToken ? '由服务端管理' : '未知';
    const d = new Date(expireAtMs);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  expiryText() {
    return this.expiryTextFor(this.expireAtMs, !!this.token);
  }

  activeProfile() {
    return this.accounts.find((p) => p.id === this.activeId) || null;
  }

  targetOf(profile) {
    return normalizeTarget((profile && profile.target) || emptyTarget());
  }

  setStateFromProfile(profile) {
    this.token = profile && profile.token ? profile.token : null;
    this.expireAtMs = this.token ? this.parseExpiry(this.token, profile.expireDate) : null;
    this.userInfo = (profile && profile.userInfo) || null;
  }

  makeAccountId(info, account, token) {
    const uid = info && (info.id ?? info.userId);
    if (uid !== undefined && uid !== null && String(uid) !== '') return `u${uid}`;
    if (account) {
      return 'a' + crypto.createHash('sha256').update(String(account).trim().toLowerCase()).digest('hex').slice(0, 12);
    }
    if (token) {
      return 't' + crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
    }
    return 'a' + crypto.randomBytes(6).toString('hex');
  }

  findProfile({ id, userId, account, token } = {}) {
    if (id) {
      const p = this.accounts.find((x) => x.id === id);
      if (p) return p;
    }
    if (userId !== undefined && userId !== null && String(userId) !== '') {
      const p = this.accounts.find(
        (x) => x.userId !== null && x.userId !== undefined && String(x.userId) === String(userId),
      );
      if (p) return p;
    }
    if (account) {
      const key = String(account).trim().toLowerCase();
      const p = this.accounts.find((x) => String(x.account || '').trim().toLowerCase() === key);
      if (p) return p;
    }
    if (token) {
      const p = this.accounts.find((x) => x.token === token);
      if (p) return p;
    }
    return null;
  }

  upsertProfile(data = {}) {
    const info = data.userInfo !== undefined ? normalizeUserInfo(data.userInfo) : null;
    const userId = data.userId !== undefined ? data.userId : info ? info.id : undefined;
    let profile = this.findProfile({
      id: data.id,
      userId,
      account: data.account,
      token: data.token,
    });
    if (!profile) {
      profile = {
        id: data.id || this.makeAccountId(info, data.account, data.token),
        account: '',
        passwordEnc: '',
        source: '',
        expireDate: '',
        token: '',
        userId: null,
        userInfo: null,
        target: emptyTarget(),
        createdAt: new Date().toISOString(),
      };
      this.accounts.push(profile);
    }
    if (data.account !== undefined) profile.account = String(data.account || '').trim();
    if (data.passwordEnc !== undefined) profile.passwordEnc = String(data.passwordEnc || '');
    if (data.source !== undefined) profile.source = String(data.source || '');
    if (data.expireDate !== undefined) profile.expireDate = String(data.expireDate || '');
    if (data.token !== undefined) profile.token = String(data.token || '');
    if (data.userInfo !== undefined && info !== null) profile.userInfo = info;
    if (userId !== undefined) profile.userId = userId;
    if (!profile.account && profile.userInfo) {
      profile.account = profile.userInfo.phone || profile.userInfo.email || profile.userInfo.userName || '';
    }
    profile.updatedAt = new Date().toISOString();
    this.activeId = profile.id;
    this.setStateFromProfile(profile);
    this.saveAccounts();
    this.writeTokenFile(profile.token);
    this.log.info(
      'Auth',
      `已保存账号：${this.maskAccount(profile.account || profile.id)}（来源 ${profile.source || '-'}，共 ${this.accounts.length} 个账号）`,
    );
    this.notifyToken(profile.token || null);
    return profile;
  }

  accountSummaries() {
    return this.accounts.map((p) => {
      const exp = this.parseExpiry(p.token, p.expireDate);
      return {
        id: p.id,
        active: p.id === this.activeId,
        ok: !!p.token,
        user_name: displayName(p.userInfo),
        account_masked: this.maskAccount(p.account || ''),
        source: p.source || '',
        has_password: !!p.passwordEnc,
        expires_text: this.expiryTextFor(exp, !!p.token),
        days_left: exp ? Math.max(0, (exp - Date.now()) / 86400000).toFixed(1) : null,
      };
    });
  }

  status() {
    const a = this.config.auth || {};
    const p = this.activeProfile();
    const info = this.userInfo || (p && p.userInfo) || null;
    const expiresAt = p ? this.parseExpiry(p.token, p.expireDate) : null;
    const daysLeft = expiresAt ? Math.max(0, (expiresAt - Date.now()) / 86400000).toFixed(1) : null;
    return {
      ok: !!this.token,
      active_account_id: p ? p.id : null,
      user_name: displayName(info),
      user_id: (info && info.id) ?? (p && p.userId) ?? null,
      expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
      expires_text: this.expiryTextFor(expiresAt, !!this.token),
      days_left: daysLeft,
      source: this.token ? (p && p.source) || 'token-file' : 'none',
      account_masked: this.maskAccount(
        (p && p.account) || (info && (info.phone || info.email || info.userName)) || '',
      ),
      has_password: !!(p && p.passwordEnc),
      auto_relogin: a.autoRelogin !== false,
      relogin_days: a.reloginDays || 3,
      error: this.error,
      account_count: this.accounts.length,
      accounts: this.accountSummaries(),
    };
  }

  migrateLegacy() {
    const a = this.config.auth || {};
    const tok = this.readTokenFile();
    if (!tok && !a.account && !a.passwordEnc) return false;
    const account = String(a.account || '').trim();
    const id = this.makeAccountId(null, account, tok);
    const profile = {
      id,
      account,
      passwordEnc: String(a.passwordEnc || ''),
      source: a.source || (tok ? 'token-file' : ''),
      expireDate: a.expireDate || '',
      token: tok,
      userId: null,
      userInfo: null,
      target: normalizeTarget(this.config.keepalive || {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.accounts = [profile];
    this.activeId = id;
    // 保留全局自动续期设置，清理旧版单账号敏感字段（已迁移到 accounts.json）
    this.config.auth = { ...a, account: '', passwordEnc: '', source: '', expireDate: '' };
    this.saveConfig();
    this.saveAccounts();
    this.log.info('Auth', `已迁移旧版单账号凭据到多账号存储（${this.maskAccount(account) || 'Token'}）`);
    return true;
  }

  async init() {
    this.loadAccounts();
    if (!this.accounts.length) this.migrateLegacy();
    if (this.accounts.length && !this.activeProfile()) {
      this.activeId = this.accounts[0].id;
      this.saveAccounts();
    }
    const p = this.activeProfile();
    if (p) {
      this.setStateFromProfile(p);
      if (p.token) {
        this.error = null;
        this.writeTokenFile(p.token);
        this.log.info(
          'Auth',
          `已加载账号 ${this.maskAccount(p.account || p.id)}（来源 ${p.source || '-'}，有效期 ${this.expiryText()}，共 ${this.accounts.length} 个账号）`,
        );
        this.notifyToken(p.token);
      } else {
        this.writeTokenFile('');
        this.error = '当前账号尚未登录，请重新登录或粘贴 Token';
        this.log.warn('Auth', this.error);
      }
    } else {
      this.token = null;
      this.expireAtMs = null;
      this.userInfo = null;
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
    const p = this.activeProfile();
    if (!p) {
      this.upsertProfile({ token, source, expireDate });
      return;
    }
    p.token = token;
    if (source) p.source = source;
    if (expireDate) p.expireDate = expireDate;
    p.updatedAt = new Date().toISOString();
    this.setStateFromProfile(p);
    this.error = null;
    this.saveAccounts();
    this.writeTokenFile(token);
    this.log.info('Auth', `Token 已更新（来源 ${p.source || '-'}）`);
    this.notifyToken(token);
  }

  setUserInfo(info) {
    if (!info || typeof info !== 'object') return;
    this.userInfo = info;
    const p = this.activeProfile();
    if (p) {
      const norm = normalizeUserInfo(info);
      p.userInfo = { ...(p.userInfo || {}), ...norm };
      if (norm.id !== null && norm.id !== undefined) p.userId = norm.id;
      if (!p.account) p.account = norm.phone || norm.email || norm.userName || '';
      p.updatedAt = new Date().toISOString();
      this.saveAccounts();
    }
    this.error = null;
  }

  markInvalid(reason) {
    this.error = reason || '登录态已失效（401），请重新登录或更新 Token';
    this.log.error('Auth', this.error);
    this.notifier.event('auth_invalid', 'Nuwax 凭据失效', this.error, 60).catch(() => {});
  }

  // 通道 1：账号密码登录（支持人工完成官方阿里云人机验证后传入 captchaVerifyParam）
  async loginAndStore(account, password, opts = {}) {
    if (!this.login) throw new Error('登录模块未初始化');
    const acc = String(account).trim();
    const r = await this.login.loginByPassword(acc, password, opts.captchaVerifyParam || '');
    let info = null;
    if (typeof opts.verifyFn === 'function') {
      try {
        info = await opts.verifyFn(r.token);
      } catch (e) {
        this.log.warn('Auth', `登录后获取用户信息失败：${e.message}`);
      }
    }
    const userId = info ? (info.id ?? info.userId) : undefined;
    const existing = this.findProfile({ account: acc, userId, token: r.token });
    const remember = opts.remember !== false;
    const passwordEnc = remember
      ? this.login.encryptPassword(password)
      : (existing && existing.passwordEnc) || '';
    this.upsertProfile({
      account: acc,
      passwordEnc,
      source: 'password-login',
      expireDate: r.expireDate || '',
      token: r.token,
      userInfo: info,
      userId,
    });
    this.error = null;
    return { ok: true, ...this.status() };
  }

  // 通道 2：手动粘贴 ACCESS_TOKEN / ticket
  async importToken(rawToken, verifyFn) {
    let tok = String(rawToken || '').trim();
    tok = tok.replace(/^Bearer\s+/i, '').replace(/^ticket=/i, '').trim();
    if (!tok || tok.length < 16) throw new Error('Token 格式无效或过短');

    let info = null;
    if (typeof verifyFn === 'function') info = await verifyFn(tok);
    const userId = info ? (info.id ?? info.userId) : undefined;
    const account = info ? info.phone || info.email || info.userName || '' : '';
    const existing = this.findProfile({ userId, account, token: tok });
    this.upsertProfile({
      account: (existing && existing.account) || account,
      source: 'manual-token',
      expireDate: '',
      token: tok,
      userInfo: info,
      userId,
      passwordEnc: existing ? existing.passwordEnc : undefined,
    });
    this.error = null;
    return { ok: true, ...this.status() };
  }

  // 用当前账号已保存的账号密码重登
  async reloginSaved(opts = {}) {
    const p = this.activeProfile();
    if (!p || !p.account || !p.passwordEnc) throw new Error('当前账号未保存账号密码，请先用账号密码登录');
    if (this.relogging) throw new Error('重登进行中');
    this.relogging = true;
    try {
      const tenant = await this.login.getTenantConfig().catch(() => ({ openCaptcha: false }));
      if (tenant.openCaptcha) {
        throw new Error('服务端已开启人机验证，无法自动重登，请在面板手动完成验证或粘贴 Token');
      }
      const password = this.login.decryptPassword(p.passwordEnc);
      return await this.loginAndStore(p.account, password, {
        remember: false,
        captchaVerifyParam: '',
        verifyFn: opts.verifyFn,
      });
    } finally {
      this.relogging = false;
    }
  }

  // 每 6 小时检查一次当前账号过期时间；若剩余不足 reloginDays 且服务端无验证码则自动重登续期
  async ensureFresh() {
    const a = this.config.auth || {};
    const p = this.activeProfile();
    if (!p || !p.token || a.autoRelogin === false || !p.account || !p.passwordEnc) return;
    const now = Date.now();
    const last = this.freshChecked.get(p.id) || 0;
    if (now - last < 6 * 3600 * 1000) return;
    this.freshChecked.set(p.id, now);
    const exp = this.parseExpiry(p.token, p.expireDate);
    if (!exp) return;
    const daysLeft = (exp - now) / 86400000;
    if (daysLeft > Number(a.reloginDays || 3)) return;
    try {
      await this.reloginSaved();
      this.log.info('Auth', `账号 ${this.maskAccount(p.account || p.id)} 凭据临近过期，已自动重登续期`);
    } catch (e) {
      this.log.warn('Auth', `自动续期未执行：${e.message}`);
      this.notifier.event('auth_renew_fail', 'Nuwax 自动续期提醒', e.message, 360).catch(() => {});
    }
  }

  switchAccount(id) {
    const key = String(id || '');
    const p = this.accounts.find((x) => x.id === key);
    if (!p) throw new Error('账号不存在');
    if (this.activeId === p.id) return { ok: true, ...this.status() };
    this.activeId = p.id;
    this.setStateFromProfile(p);
    this.error = p.token ? null : '当前账号尚未登录，请重新登录或粘贴 Token';
    this.saveAccounts();
    this.writeTokenFile(p.token || '');
    this.log.info('Auth', `已切换账号：${this.maskAccount(p.account || p.id)}`);
    this.notifyToken(p.token || null);
    return { ok: true, ...this.status() };
  }

  clearLogin() {
    const p = this.activeProfile();
    if (p) {
      this.accounts = this.accounts.filter((x) => x.id !== p.id);
      this.log.info('Auth', `已删除账号：${this.maskAccount(p.account || p.id)}`);
      this.freshChecked.delete(p.id);
    }
    const next = this.accounts[0] || null;
    if (next) {
      this.activeId = next.id;
      this.setStateFromProfile(next);
      this.error = next.token ? null : '当前账号尚未登录，请重新登录或粘贴 Token';
      this.saveAccounts();
      this.writeTokenFile(next.token || '');
      this.notifyToken(next.token || null);
    } else {
      this.activeId = '';
      this.token = null;
      this.expireAtMs = null;
      this.userInfo = null;
      this.error = '已清除登录凭据，请重新登录或粘贴 Token';
      this.saveAccounts();
      this.writeTokenFile('');
      this.log.info('Auth', '已清除登录凭据');
      this.notifyToken(null);
    }
    return { ok: true, ...this.status() };
  }

  activeTarget() {
    return this.targetOf(this.activeProfile());
  }

  setActiveTarget(target) {
    const p = this.activeProfile();
    if (!p) return;
    p.target = normalizeTarget(target);
    p.updatedAt = new Date().toISOString();
    this.saveAccounts();
  }

  async pollTokenFile() {
    const tp = this.tokenPath();
    if (!tp || !fs.existsSync(tp)) return;
    const mtime = fs.statSync(tp).mtimeMs;
    if (mtime <= this.lastTokenMtime) return;
    const tok = fs.readFileSync(tp, 'utf8').trim().split(/\r?\n/)[0].trim();
    if (!tok) return;
    this.lastTokenMtime = mtime;
    const p = this.activeProfile();
    if (p) {
      p.token = tok;
      if (!p.source) p.source = 'token-file';
      p.expireDate = '';
      p.updatedAt = new Date().toISOString();
      this.setStateFromProfile(p);
      this.error = null;
      this.saveAccounts();
    } else {
      const id = this.makeAccountId(null, '', tok);
      const profile = {
        id,
        account: '',
        passwordEnc: '',
        source: 'token-file',
        expireDate: '',
        token: tok,
        userId: null,
        userInfo: null,
        target: emptyTarget(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.accounts.push(profile);
      this.activeId = id;
      this.setStateFromProfile(profile);
      this.error = null;
      this.saveAccounts();
    }
    this.log.info('Auth', '检测到 token.txt 更新，正在重新加载…');
    this.notifyToken(tok);
  }
}

module.exports = Auth;
