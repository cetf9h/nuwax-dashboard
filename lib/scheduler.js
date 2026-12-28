// 每日登录积分调度器：定时刷新登录态与积分，跟踪每日登录赠送（1000 活动积分）
'use strict';

const fs = require('fs');
const path = require('path');

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function emptyState() {
  return { lastDate: '', lastDelta: null, lastActivity: null, lastTotal: null, lastAt: null, lastMsg: '' };
}

class Scheduler {
  constructor(auth, api, config, log, notifier, dataDir) {
    this.auth = auth;
    this.api = api;
    this.config = config;
    this.log = log;
    this.notifier = notifier || { event: async () => {} };
    this.stateFile = path.join(dataDir, 'daily-state.json');

    this._states = {};
    this._legacyState = null;
    this.loadStateFile();
    Object.defineProperty(this, 'state', {
      configurable: true,
      get: () => this.activeState(),
      set: (v) => {
        this._states[this.activeKey()] = v;
      },
    });
    this.running = false;
    this.nextRunAt = null;
    this.dailyTimer = null;
    this.pollTimer = null;
  }

  loadStateFile() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (raw && raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
        this._states = raw.accounts;
      } else if (raw && typeof raw === 'object' && Object.keys(raw).length) {
        // 兼容旧版单一账号的扁平状态
        this._legacyState = raw;
      }
    } catch {
      // 保持空状态
    }
  }

  activeKey() {
    return (this.auth && this.auth.activeId) || 'default';
  }

  activeState() {
    const key = this.activeKey();
    if (!this._states[key]) {
      this._states[key] = this._legacyState ? { ...emptyState(), ...this._legacyState } : emptyState();
      if (this._legacyState) {
        this._legacyState = null;
        this.saveState();
      }
    }
    return this._states[key];
  }

  saveState() {
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify({ accounts: this._states }, null, 2));
    } catch {}
  }

  cfg() {
    const p = this.config.points || {};
    return {
      claimTime: p.claim_time || '08:05',
      catchupOnStart: p.catchup_on_start !== false,
      dailyRelogin: p.daily_relogin !== false,
      pollMinutes: Math.max(5, parseInt(p.poll_minutes || '10', 10)),
    };
  }

  status() {
    const c = this.cfg();
    return {
      claim_time: c.claimTime,
      catchup_on_start: c.catchupOnStart,
      daily_relogin: c.dailyRelogin,
      poll_minutes: c.pollMinutes,
      done_today: this.state.lastDate === todayStr(),
      last_date: this.state.lastDate || null,
      last_at: this.state.lastAt || null,
      last_delta: this.state.lastDelta,
      last_msg: this.state.lastMsg || null,
      next_run: this.nextRunAt ? this.nextRunAt.toLocaleString('zh-CN', { hour12: false }) : null,
      running: this.running,
    };
  }

  start() {
    this.stop();
    if (!this.auth.token) return;

    const c = this.cfg();
    // 定期刷新积分余额与登录用户信息
    this.api.getLoginInfo().catch(() => {});
    this.api.refreshCredits().catch(() => {});
    this.pollTimer = setInterval(() => {
      if (!this.auth.token) return;
      this.api.refreshCredits().catch(() => {});
    }, c.pollMinutes * 60 * 1000);
    if (this.pollTimer.unref) this.pollTimer.unref();

    // 每日定时检查（每分钟核对一次本地时间 HH:MM）
    this.computeNextRun();
    this.dailyTimer = setInterval(() => {
      this.checkDaily().catch(() => {});
    }, 30 * 1000);
    if (this.dailyTimer.unref) this.dailyTimer.unref();

    // 启动补领检查
    if (c.catchupOnStart && this.state.lastDate !== todayStr()) {
      const [hh, mm] = c.claimTime.split(':').map((x) => parseInt(x, 10) || 0);
      const now = new Date();
      if (now.getHours() > hh || (now.getHours() === hh && now.getMinutes() >= mm)) {
        this.runDaily('启动补领').catch(() => {});
      }
    }
  }

  stop() {
    if (this.dailyTimer) { clearInterval(this.dailyTimer); this.dailyTimer = null; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
  }

  computeNextRun() {
    const c = this.cfg();
    const [hh, mm] = c.claimTime.split(':').map((x) => parseInt(x, 10) || 0);
    const d = new Date();
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() <= Date.now() || this.state.lastDate === todayStr()) {
      d.setDate(d.getDate() + 1);
    }
    this.nextRunAt = d;
  }

  async checkDaily() {
    if (!this.auth.token || this.running) return;
    const today = todayStr();
    if (this.state.lastDate === today) return;
    const c = this.cfg();
    const [hh, mm] = c.claimTime.split(':').map((x) => parseInt(x, 10) || 0);
    const now = new Date();
    if (now.getHours() > hh || (now.getHours() === hh && now.getMinutes() >= mm)) {
      await this.runDaily('定时');
    }
  }

  // 执行每日登录积分触发流程：
  // 1) 记录触发前积分；2) 若允许且保存了账号密码（且服务端未开验证码）则执行一次正常登录，否则调用 getLoginInfo 激活当日会话；
  // 3) 刷新 /api/credit/summary 核对活动积分增量并记录。
  async runDaily(source = '手动') {
    if (this.running) return { ok: false, error: '每日登录积分检查正在执行中' };
    if (!this.auth.token) return { ok: false, error: '尚未登录' };
    this.running = true;
    const stateKey = this.activeKey();
    try {
      const before = await this.api.refreshCredits();
      const beforeAct = before.activity ?? null;
      const beforeTotal = before.total ?? null;

      let modeNote = '活跃会话刷新（getLoginInfo）';
      const c = this.cfg();
      const a = this.config.auth || {};
      const justLoggedIn = this.auth.lastTokenMtime && (Date.now() - this.auth.lastTokenMtime < 60 * 1000);
      if (c.dailyRelogin && a.account && a.passwordEnc && !justLoggedIn) {
        try {
          await this.auth.reloginSaved();
          modeNote = '每日重新登录触发';
        } catch (e) {
          this.log.warn('Scheduler', `自动重登未执行，降级为会话刷新：${e.message}`);
          await this.api.getLoginInfo();
        }
      } else {
        await this.api.getLoginInfo();
      }

      await new Promise((r) => setTimeout(r, 1500));
      const after = await this.api.refreshCredits();
      const deltaAct = (beforeAct !== null && after.activity !== null) ? (after.activity - beforeAct) : null;
      const deltaTotal = (beforeTotal !== null && after.total !== null) ? (after.total - beforeTotal) : null;
      const delta = deltaAct !== null ? deltaAct : deltaTotal;

      const msg = delta !== null && delta > 0
        ? `已通过「${modeNote}」到账 +${delta} 积分（当前总积分 ${after.total ?? '-'}，活动积分 ${after.activity ?? '-'}）`
        : `已完成「${modeNote}」（当前总积分 ${after.total ?? '-'}，活动积分 ${after.activity ?? '-'}，今日可能已入账）`;

      this._states[stateKey] = {
        lastDate: todayStr(),
        lastAt: new Date().toISOString(),
        lastDelta: delta,
        lastActivity: after.activity,
        lastTotal: after.total,
        lastMsg: msg,
      };
      this.saveState();
      this.computeNextRun();
      this.log.info('Scheduler', `[${source}] ${msg}`);
      this.notifier.event('daily_credit', 'Nuwax 每日登录积分', msg, 30).catch(() => {});
      return { ok: true, message: msg, delta, credits: after };
    } catch (e) {
      this.log.error('Scheduler', `[${source}] 每日登录积分触发失败：${e.message}`);
      this.notifier.event('daily_credit_fail', 'Nuwax 每日登录积分失败', e.message, 60).catch(() => {});
      return { ok: false, error: e.message };
    } finally {
      this.running = false;
    }
  }
}

module.exports = Scheduler;
