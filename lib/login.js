// Nuwax 登录模块：租户验证码配置获取 + 账号密码登录 + 本地密码 AES-256-GCM 加密存储
// 说明：不自动绕过任何验证码；当服务端开启 AliyunCaptcha 时，由用户在前端页面手动完成官方验证后传入 captchaVerifyParam
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_BASE = 'https://agent.nuwax.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const b64 = (b) => Buffer.from(b).toString('base64');

class Login {
  constructor(dataDir, config, log) {
    this.dataDir = dataDir;
    this.config = config;
    this.log = log;
  }

  baseUrl() {
    return String((this.config && this.config.api_base) || DEFAULT_BASE).replace(/\/+$/, '');
  }

  tokenPath() {
    return path.join(this.dataDir, 'token.txt');
  }

  // 获取 Nuwax 租户公开配置（检查服务端是否要求阿里云人机验证）
  async getTenantConfig() {
    const base = this.baseUrl();
    const res = await fetch(`${base}/api/tenant/config`, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${base}/login` },
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json().catch(() => null);
    if (!j || j.code !== '0000' || !j.data) {
      throw new Error(`获取租户配置失败（HTTP ${res.status}）`);
    }
    const d = j.data;
    return {
      siteName: d.siteName || 'Nuwax',
      siteUrl: d.siteUrl || base,
      openCaptcha: Number(d.openCaptcha || 0) === 1,
      captchaSceneId: d.captchaSceneId || '',
      captchaPrefix: d.captchaPrefix || '',
      openImageCaptcha: Number(d.openImageCaptcha || 0) === 1,
      authType: d.authType || 1,
    };
  }

  // 账号密码登录：POST /api/user/passwordLogin
  // captchaVerifyParam 由前端官方 AliyunCaptcha 弹窗在用户亲自验证通过后产生（未开验证码时为空字符串）
  async loginByPassword(phoneOrEmail, password, captchaVerifyParam = '') {
    if (!phoneOrEmail || !password) throw new Error('账号或密码为空');
    const base = this.baseUrl();
    const body = {
      phoneOrEmail: String(phoneOrEmail).trim(),
      password: String(password),
      captchaVerifyParam: String(captchaVerifyParam || '').trim(),
    };
    let res;
    try {
      res = await fetch(`${base}/api/user/passwordLogin`, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: base,
          Referer: `${base}/login`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        throw new Error(`请求超时（20s）：${new URL(base).host}`);
      }
      throw new Error(`网络错误：${e.message}`);
    }

    const j = await res.json().catch(() => null);
    if (!j) throw new Error(`登录响应非 JSON（HTTP ${res.status}）`);
    if (j.code !== '0000' || !j.data) {
      const msg = j.message || j.msg || `登录失败（HTTP ${res.status}）`;
      const err = new Error(j.code ? `${msg}（code=${j.code}）` : msg);
      err.code = j.code;
      // 识别需要人工完成验证码的提示，供前端自动弹出官方验证框
      if (/captcha|验证/i.test(msg)) err.needCaptcha = true;
      throw err;
    }

    // 提取返回 Token（兼容 data.token / data.accessToken 及 Set-Cookie: ticket）
    let token = j.data.token || j.data.accessToken || '';
    if (!token && typeof res.headers.getSetCookie === 'function') {
      for (const c of res.headers.getSetCookie()) {
        const nv = c.split(';')[0];
        const idx = nv.indexOf('=');
        if (idx > 0 && nv.slice(0, idx).trim() === 'ticket') {
          token = decodeURIComponent(nv.slice(idx + 1).trim());
        }
      }
    }
    if (!token) throw new Error('登录成功但未返回 ACCESS_TOKEN');

    this.log.info('Login', `Nuwax 账号登录成功：${maskAccount(body.phoneOrEmail)}`);
    return {
      token,
      expireDate: j.data.expireDate || '',
      raw: j.data,
    };
  }

  // ---------- 本地密码加密存储（AES-256-GCM，密钥存 data/.secret） ----------
  loadSecret() {
    const f = path.join(this.dataDir, '.secret');
    try {
      return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
    } catch {
      const k = crypto.randomBytes(32);
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(f, k.toString('hex'), { mode: 0o600 });
      return k;
    }
  }

  encryptPassword(plain) {
    if (!plain) return '';
    const key = this.loadSecret();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', b64(iv), b64(ct), b64(c.getAuthTag())].join(':');
  }

  decryptPassword(blob) {
    if (!blob) return '';
    const [ver, ivB, ctB, tagB] = String(blob).split(':');
    if (ver !== 'v1') return '';
    const key = this.loadSecret();
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64'));
    d.setAuthTag(Buffer.from(tagB, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ctB, 'base64')), d.final()]).toString('utf8');
  }
}

function maskAccount(acc) {
  if (!acc) return '';
  if (/^\d{11}$/.test(acc)) return acc.slice(0, 3) + '****' + acc.slice(7);
  if (acc.includes('@')) {
    const [u, d] = acc.split('@');
    return (u.length > 2 ? u.slice(0, 2) + '***' : u + '***') + '@' + d;
  }
  return acc.length > 4 ? acc.slice(0, 2) + '***' + acc.slice(-1) : acc;
}

module.exports = Login;
