// Nuwax 保活控制台主服务（零第三方依赖 Node.js HTTP Server）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const Log = require('./lib/log');
const PanelAuth = require('./lib/panelauth');
const Notifier = require('./lib/notify');
const SysMon = require('./lib/sysmon');
const Login = require('./lib/login');
const Auth = require('./lib/auth');
const Api = require('./lib/api');
const KeepAlive = require('./lib/keepalive');
const PodTerminal = require('./lib/terminal');
const ActivityPlan = require('./lib/activity');
const Scheduler = require('./lib/scheduler');
const PowerPlan = require('./lib/power');

const DATA_DIR = path.resolve(process.env.NW_DATA_DIR || path.join(__dirname, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const DEFAULT_CONFIG = {
  port: Number(process.env.PORT || 8591),
  api_base: process.env.NW_API_BASE || 'https://agent.nuwax.com',
  auth: {
    account: '',
    passwordEnc: '',
    source: '',
    expireDate: '',
    autoRelogin: true,
    reloginDays: 3,
  },
  keepalive: {
    enabled: true,
    refreshSec: 300,
    cId: '',
    topic: '',
    appStage: '',
  },
  activity: {
    enabled: false,
    interval_sec: 180,
    jitter_sec: 30,
    timeout_sec: 30,
    mode: 'activity',
    command: '',
  },
  points: {
    claim_time: '08:05',
    catchup_on_start: true,
    daily_relogin: true,
    poll_minutes: 10,
  },
  power: {
    restart_plan: {
      enabled: false,
      mode: 'daily',
      time: '04:30',
      weekday: 0,
    },
  },
  notify: {
    enabled: false,
    wecomWebhook: '',
    cooldownMin: 30,
  },
};

function loadConfig() {
  let saved = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...saved,
    auth: { ...DEFAULT_CONFIG.auth, ...(saved.auth || {}) },
    keepalive: { ...DEFAULT_CONFIG.keepalive, ...(saved.keepalive || {}) },
    activity: { ...DEFAULT_CONFIG.activity, ...(saved.activity || {}) },
    points: { ...DEFAULT_CONFIG.points, ...(saved.points || {}) },
    power: { restart_plan: { ...DEFAULT_CONFIG.power.restart_plan, ...((saved.power && saved.power.restart_plan) || {}) } },
    notify: { ...DEFAULT_CONFIG.notify, ...(saved.notify || {}) },
    _file: CONFIG_FILE,
  };
  if (!fs.existsSync(CONFIG_FILE)) {
    const clean = { ...merged };
    delete clean._file;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(clean, null, 2));
  }
  return merged;
}

const config = loadConfig();
const log = new Log(DATA_DIR);
const panelAuth = new PanelAuth(config, log);
const notifier = new Notifier(config, log);
const sysmon = new SysMon();
const login = new Login(DATA_DIR, config, log);
const auth = new Auth(config, log, login, notifier);
const api = new Api(auth, config, log);
const keepalive = new KeepAlive(auth, api, config, log, notifier);
const terminal = new PodTerminal(api, keepalive, config, log, notifier);
const activity = new ActivityPlan(terminal, keepalive, config, log);
const scheduler = new Scheduler(auth, api, config, log, notifier, DATA_DIR);
const powerPlan = new PowerPlan(keepalive, config, log);

// Token 就绪或刷新时联动各业务模块
auth.onToken((tok) => {
  api.bindToken(tok);
  keepalive.stop(false);
  const target = typeof auth.activeTarget === 'function' ? auth.activeTarget() : keepalive.target();
  keepalive.applyTarget(target);
  if (!tok) {
    keepalive.clearSession();
    activity.stop();
    scheduler.stop();
    return;
  }
  keepalive.start();
  activity.start();
  scheduler.start();
  keepalive.ensureAgentId().catch(() => {});
});

// 生成云电脑临时访问链接（调用 Nuwax 官方桌面分享接口，拿到 sk 后可直接打开 noVNC，无需浏览器另行登录 Nuwax）
let desktopShareCache = { key: '', url: '', expireAt: 0 };
async function desktopOpenUrl() {
  const cId = keepalive.cId;
  const base = api.baseUrl();
  if (!cId) return `${base}/home`;
  const fallback = keepalive.desktopUrl();
  if (!/^\d+$/.test(cId) || !api.token) return fallback;
  const cacheKey = `${auth.activeId || ''}:${cId}:${base}`;
  if (
    desktopShareCache.key === cacheKey &&
    desktopShareCache.url &&
    Date.now() < desktopShareCache.expireAt - 5 * 60 * 1000
  ) {
    return desktopShareCache.url;
  }
  try {
    const expireSeconds = 24 * 3600;
    const content = `/computer/desktop/${encodeURIComponent(cId)}/vnc.html?resize=scale&autoconnect=true&reconnect=true&reconnect_delay=500`;
    const r = await api.req('POST', '/api/agent/conversation/share', {
      body: { conversationId: Number(cId), type: 'DESKTOP', content, expireSeconds },
      timeoutMs: 15000,
    });
    const d = r.data || {};
    const shareKey = d.shareKey || d.key || '';
    if (!shareKey) throw new Error('Nuwax 未返回桌面分享标识');
    const url = `${base}${content}&sk=${encodeURIComponent(shareKey)}`;
    desktopShareCache = { key: cacheKey, url, expireAt: Date.now() + expireSeconds * 1000 };
    log.info('KeepAlive', `已生成云电脑临时访问链接（有效期 ${Math.round(expireSeconds / 3600)} 小时）`);
    return url;
  } catch (e) {
    log.warn('KeepAlive', `生成云电脑临时访问链接失败，回退为直连地址：${e.message}`);
    return fallback;
  }
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('请求体过大'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendFile(res, filePath, contentType) {
  try {
    const buf = fs.readFileSync(filePath);
    res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache' });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;

  // ---------- 公开路径（面板登录页与登录提交接口） ----------
  if (req.method === 'GET' && pathname === '/login') {
    if (!panelAuth.enabled || panelAuth._verifyCookie(req)) {
      res.writeHead(302, { location: '/' });
      res.end();
      return;
    }
    sendFile(res, path.join(__dirname, 'public', 'login.html'), 'text/html; charset=utf-8');
    return;
  }

  if (req.method === 'POST' && pathname === '/api/panel/login') {
    try {
      const body = await readJsonBody(req);
      const r = panelAuth.verifyLogin(body.user, body.password);
      if (!r.ok) {
        log.warn('PanelAuth', `面板登录失败：${r.error}`);
        return sendJson(res, 401, { ok: false, error: r.error });
      }
      log.info('PanelAuth', '面板登录成功（会话 Cookie 已签发，7 天有效）');
      return sendJson(res, 200, { ok: true }, { 'set-cookie': panelAuth.issueCookie(req) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/panel/logout') {
    log.info('PanelAuth', '已退出面板登录');
    return sendJson(res, 200, { ok: true }, { 'set-cookie': panelAuth.clearCookie(req) });
  }

  // ---------- 面板门禁检查 ----------
  if (!panelAuth.check(req, res)) return;

  // ---------- 静态页面 ----------
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    sendFile(res, path.join(__dirname, 'public', 'index.html'), 'text/html; charset=utf-8');
    return;
  }

  // ---------- 控制台 API ----------
  try {
    if (req.method === 'GET' && pathname === '/api/status') {
      if (keepalive.cId && !keepalive.agentId) keepalive.ensureAgentId().catch(() => {});
      return sendJson(res, 200, {
        ok: true,
        api_base: api.baseUrl(),
        panel_auth_enabled: panelAuth.enabled,
        panel_user: panelAuth.enabled ? panelAuth.user : null,
        auth: auth.status(),
        credits: api.creditsSnapshot(),
        scheduler: scheduler.status(),
        keepalive: keepalive.status(),
        terminal: terminal.status(),
        activity: activity.status(),
        power: powerPlan.status(),
        notify: {
          enabled: !!(config.notify && config.notify.enabled),
          has_webhook: !!(config.notify && config.notify.wecomWebhook),
          cooldown_min: (config.notify && config.notify.cooldownMin) || 30,
        },
        sys: sysmon.snapshot(),
      });
    }

    if (req.method === 'GET' && pathname === '/api/logs') {
      const limit = Math.min(500, Math.max(10, parseInt(u.searchParams.get('limit') || '150', 10)));
      return sendJson(res, 200, { ok: true, logs: log.tail(limit) });
    }

    // 获取 Nuwax 租户配置（供前端判断是否需展示官方 AliyunCaptcha 人工验证框）
    if (req.method === 'GET' && pathname === '/api/auth/tenant-config') {
      const cfg = await login.getTenantConfig();
      return sendJson(res, 200, { ok: true, data: cfg });
    }

    // 账号密码登录（若服务端开启验证码，captchaVerifyParam 由用户在前端手动过验后传入）
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      try {
        const r = await auth.loginAndStore(body.account, body.password, {
          remember: body.remember !== false,
          captchaVerifyParam: body.captchaVerifyParam || '',
          verifyFn: (tok) => api.getLoginInfo(tok),
        });
        await api.refreshCredits().catch(() => {});
        terminal.reset();
        activity.reset();
        return sendJson(res, 200, { ok: true, auth: auth.status(), data: r });
      } catch (e) {
        log.error('Login', `登录失败（${body.account || '-'}）：${e.message}`);
        return sendJson(res, 400, { ok: false, error: e.message, needCaptcha: !!e.needCaptcha });
      }
    }

    // 手动粘贴 ACCESS_TOKEN / ticket
    if (req.method === 'POST' && pathname === '/api/auth/token') {
      const body = await readJsonBody(req);
      const r = await auth.importToken(body.token, (tok) => api.getLoginInfo(tok));
      await api.refreshCredits().catch(() => {});
      terminal.reset();
      activity.reset();
      return sendJson(res, 200, { ok: true, auth: auth.status(), data: r });
    }

    // 立即使用已保存账号密码重登
    if (req.method === 'POST' && pathname === '/api/auth/relogin') {
      const r = await auth.reloginSaved({ verifyFn: (tok) => api.getLoginInfo(tok) });
      await api.refreshCredits().catch(() => {});
      return sendJson(res, 200, { ok: true, auth: auth.status(), data: r });
    }

    // 删除当前账号（若仍有其它已保存账号则自动切换到下一个）
    if (req.method === 'POST' && pathname === '/api/auth/clear') {
      const r = auth.clearLogin();
      terminal.reset();
      activity.reset();
      return sendJson(res, 200, { ok: true, auth: r });
    }

    // 切换已保存的 Nuwax 账号
    if (req.method === 'POST' && pathname === '/api/accounts/switch') {
      const body = await readJsonBody(req);
      if (auth.activeId && typeof auth.setActiveTarget === 'function') {
        auth.setActiveTarget(keepalive.target());
      }
      const r = auth.switchAccount(body.id);
      terminal.reset();
      activity.reset();
      return sendJson(res, 200, {
        ok: true,
        auth: r,
        keepalive: keepalive.status(),
        terminal: terminal.status(),
        activity: activity.status(),
      });
    }

    // 拉取 Nuwax 会话列表（用于选择保活目标 cId）
    if (req.method === 'GET' && pathname === '/api/conversations') {
      const list = await api.listConversations();
      return sendJson(res, 200, { ok: true, list });
    }

    // 保活控制
    if (req.method === 'POST' && pathname === '/api/keepalive/toggle') {
      return sendJson(res, 200, { ok: true, ...keepalive.toggle(), keepalive: keepalive.status() });
    }

    if (req.method === 'POST' && pathname === '/api/keepalive/now') {
      const r = await keepalive.tick();
      return sendJson(res, r.ok ? 200 : 400, { ...r, keepalive: keepalive.status() });
    }

    if (req.method === 'POST' && pathname === '/api/keepalive/ensure') {
      const r = await keepalive.ensureNow();
      return sendJson(res, 200, { ...r, keepalive: keepalive.status() });
    }

    if (req.method === 'POST' && pathname === '/api/keepalive/select') {
      const body = await readJsonBody(req);
      const st = keepalive.setTarget(body.cId, body.topic || '', body.appStage || '', body.agentId || '');
      return sendJson(res, 200, { ok: true, keepalive: st });
    }

    // 在保活目标云电脑会话中执行自定义命令（经 Nuwax 终端通道）
    if (req.method === 'POST' && pathname === '/api/keepalive/exec') {
      const body = await readJsonBody(req, 128 * 1024);
      try {
        const result = await terminal.exec(body.command, { timeoutMs: body.timeoutMs });
        return sendJson(res, 200, { ok: true, result });
      } catch (e) {
        return sendJson(res, e.status || 400, { ok: false, error: e.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/keepalive/exec/last') {
      return sendJson(res, 200, { ok: true, result: terminal.getLastResult() });
    }

    // 打开云电脑：302 跳转到带临时 sk 的 noVNC 地址
    if (req.method === 'GET' && pathname === '/api/keepalive/desktop') {
      const url = await desktopOpenUrl();
      res.writeHead(302, { location: url, 'cache-control': 'no-store' });
      res.end();
      return;
    }

    // 定时活动任务：立即执行一次
    if (req.method === 'POST' && pathname === '/api/activity/run-now') {
      const r = await activity.runOnce('面板手动');
      return sendJson(res, 200, { ok: true, result: r, activity: activity.status() });
    }

    // 电源管理：重启云电脑
    if (req.method === 'POST' && pathname === '/api/power/restart') {
      const r = await keepalive.restart('面板手动');
      return sendJson(res, 200, { ...r, keepalive: keepalive.status() });
    }

    // 积分刷新与每日登录积分立即触发
    if (req.method === 'POST' && pathname === '/api/credits/refresh') {
      const r = await api.refreshCredits();
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (req.method === 'POST' && pathname === '/api/credits/daily-now') {
      const r = await scheduler.runDaily('面板手动');
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    // 保存全局设置
    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      if (body.api_base && /^https?:\/\//i.test(String(body.api_base).trim())) {
        config.api_base = String(body.api_base).trim().replace(/\/+$/, '');
      }
      if (body.keepalive) {
        if (body.keepalive.refreshSec !== undefined) keepalive.updateInterval(body.keepalive.refreshSec);
        if (body.keepalive.cId !== undefined) {
          keepalive.setTarget(
            body.keepalive.cId,
            body.keepalive.topic ?? keepalive.topic,
            body.keepalive.appStage ?? keepalive.appStage,
            body.keepalive.agentId ?? keepalive.agentId,
          );
        }
      }
      if (body.activity && typeof body.activity === 'object') {
        activity.setConfig(body.activity);
      }
      if (body.points) {
        if (/^\d{2}:\d{2}$/.test(String(body.points.claim_time || ''))) config.points.claim_time = body.points.claim_time;
        if (body.points.catchup_on_start !== undefined) config.points.catchup_on_start = !!body.points.catchup_on_start;
        if (body.points.daily_relogin !== undefined) config.points.daily_relogin = !!body.points.daily_relogin;
        if (body.points.poll_minutes !== undefined) config.points.poll_minutes = Math.max(5, parseInt(body.points.poll_minutes, 10) || 10);
        scheduler.computeNextRun();
      }
      if (body.auth) {
        if (body.auth.autoRelogin !== undefined) config.auth.autoRelogin = !!body.auth.autoRelogin;
        if (body.auth.reloginDays !== undefined) config.auth.reloginDays = Math.max(1, parseInt(body.auth.reloginDays, 10) || 3);
      }
      if (body.power && body.power.restart_plan) {
        const rp = body.power.restart_plan;
        config.power.restart_plan = {
          enabled: !!rp.enabled,
          mode: rp.mode === 'weekly' ? 'weekly' : 'daily',
          time: /^\d{2}:\d{2}$/.test(String(rp.time || '')) ? rp.time : '04:30',
          weekday: Math.min(6, Math.max(0, parseInt(rp.weekday || '0', 10) || 0)),
        };
      }
      if (body.notify) {
        if (body.notify.enabled !== undefined) config.notify.enabled = !!body.notify.enabled;
        if (body.notify.wecomWebhook !== undefined) config.notify.wecomWebhook = String(body.notify.wecomWebhook).trim();
        if (body.notify.cooldownMin !== undefined) config.notify.cooldownMin = Math.max(1, parseInt(body.notify.cooldownMin, 10) || 30);
      }
      auth.saveConfig();
      log.info('Config', '配置已保存并生效');
      return sendJson(res, 200, { ok: true });
    }

    // 测试企微通知
    if (req.method === 'POST' && pathname === '/api/notify/test') {
      const r = await notifier.send('测试通知', `Nuwax 保活控制台连接正常（${new Date().toLocaleString('zh-CN', { hour12: false })}）`);
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    return sendJson(res, 404, { ok: false, error: '接口不存在' });
  } catch (e) {
    return sendJson(res, e.status || 500, { ok: false, error: e.message });
  }
});

const HOST = process.env.NW_HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || config.port || 8591);

(async () => {
  await auth.init();
  powerPlan.start();
  server.listen(PORT, HOST, () => {
    const label = HOST === '0.0.0.0' ? '127.0.0.1（已监听全部网卡）' : HOST;
    log.info('System', `nuwax-dashboard 已就绪: http://${label}:${PORT}`);
    if (panelAuth.enabled) {
      log.info('System', `面板登录保护已开启（Basic Auth，用户 ${panelAuth.user}）`);
    } else {
      log.warn('System', '未启用面板登录保护（公网暴露前请在 .env 设置 NW_PANEL_PASSWORD）');
    }
  });
})();

process.on('SIGTERM', () => {
  log.info('System', '收到 SIGTERM，正在优雅关闭…');
  keepalive.stop(false);
  activity.stop();
  scheduler.stop();
  powerPlan.stop();
  server.close(() => process.exit(0));
});
