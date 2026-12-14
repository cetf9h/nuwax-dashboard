// 电源定时重启计划：支持按天（daily）或按周（weekly）定时重启 Linux 云电脑
'use strict';

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

class PowerPlan {
  constructor(keepalive, config, log) {
    this.keepalive = keepalive;
    this.config = config;
    this.log = log;
    this.lastRunDate = '';
    this.timer = null;
  }

  cfg() {
    const p = (this.config.power && this.config.power.restart_plan) || {};
    return {
      enabled: !!p.enabled,
      mode: p.mode === 'weekly' ? 'weekly' : 'daily',
      time: /^\d{2}:\d{2}$/.test(String(p.time || '')) ? p.time : '04:30',
      weekday: Number.isInteger(p.weekday) ? p.weekday : 0,
    };
  }

  status() {
    return {
      ...this.cfg(),
      last_run_date: this.lastRunDate || null,
    };
  }

  start() {
    this.stop();
    this.timer = setInterval(() => {
      this.check().catch(() => {});
    }, 30 * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async check() {
    const c = this.cfg();
    if (!c.enabled) return;
    const now = new Date();
    const today = todayStr(now);
    if (this.lastRunDate === today) return;
    if (c.mode === 'weekly' && now.getDay() !== c.weekday) return;
    const [hh, mm] = c.time.split(':').map((x) => parseInt(x, 10) || 0);
    if (now.getHours() === hh && now.getMinutes() === mm) {
      this.lastRunDate = today;
      try {
        await this.keepalive.restart(`定时计划(${c.mode} ${c.time})`);
      } catch (e) {
        this.log.error('Power', `定时重启失败：${e.message}`);
      }
    }
  }
}

module.exports = PowerPlan;
