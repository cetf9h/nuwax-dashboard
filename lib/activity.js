// 云电脑定时活动计划：按「间隔 + 随机偏移」在保活云电脑会话中定时执行
// 自动生成的无害只读命令（模拟人工使用）和/或用户自定义命令。
'use strict';

const crypto = require('crypto');

const DEFAULT_INTERVAL_SEC = 180;
const DEFAULT_JITTER_SEC = 30;
const DEFAULT_TIMEOUT_SEC = 30;
const MIN_INTERVAL_SEC = 30;
const MAX_INTERVAL_SEC = 86400;
const MAX_JITTER_SEC = 3600;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 300;
const MAX_COMMAND_CHARS = 8000;

// 只读、无副作用的活动命令池（不会修改文件/配置/服务状态）
const ACTIVITY_COMMANDS = [
  'pwd',
  'ls',
  'ls -la',
  'ls -la /home/user',
  'ls -ld /tmp',
  'ls -la ~',
  'id',
  'whoami',
  'hostname',
  'date',
  'uptime',
  'uname -a',
  'df -h',
  'free -m',
  'ps -ef | head -20',
  'cat /etc/os-release',
  'echo "$HOME"',
  'echo "$SHELL"',
  'cd /home/user && pwd',
  'cd /home/user && ls -la',
  'w',
];

function toInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function previewCommand(command) {
  return String(command || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function timeText(d) {
  return d ? d.toLocaleString('zh-CN', { hour12: false }) : null;
}

class ActivityPlan {
  constructor(terminal, keepalive, config, log) {
    this.terminal = terminal;
    this.keepalive = keepalive;
    this.config = config;
    this.log = log;
    this.timer = null;
    this.nextRunAt = null;
    this.running = false;
    this.lastRun = null;
  }

  normalize(a = {}) {
    const mode = ['activity', 'custom', 'both'].includes(a.mode) ? a.mode : 'activity';
    let command = typeof a.command === 'string' ? a.command.replace(/\u0000/g, '') : '';
    if (command.length > MAX_COMMAND_CHARS) command = command.slice(0, MAX_COMMAND_CHARS);
    return {
      enabled: !!a.enabled,
      interval_sec: toInt(a.interval_sec, DEFAULT_INTERVAL_SEC, MIN_INTERVAL_SEC, MAX_INTERVAL_SEC),
      jitter_sec: toInt(a.jitter_sec, DEFAULT_JITTER_SEC, 0, MAX_JITTER_SEC),
      timeout_sec: toInt(a.timeout_sec, DEFAULT_TIMEOUT_SEC, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC),
      mode,
      command,
    };
  }

  cfg() {
    return this.normalize(this.config.activity || {});
  }

  status() {
    const c = this.cfg();
    return {
      enabled: c.enabled,
      interval_sec: c.interval_sec,
      jitter_sec: c.jitter_sec,
      timeout_sec: c.timeout_sec,
      mode: c.mode,
      command: c.command,
      running: this.running,
      next_run: timeText(this.nextRunAt),
      next_run_at: this.nextRunAt ? this.nextRunAt.toISOString() : null,
      next_delay_sec: this.nextRunAt ? Math.max(0, Math.round((this.nextRunAt.getTime() - Date.now()) / 1000)) : null,
      last_run: this.lastRun,
    };
  }

  reset() {
    this.lastRun = null;
  }

  setConfig(patch = {}) {
    const before = this.cfg();
    const next = this.normalize({ ...before, ...(patch || {}) });
    this.config.activity = {
      ...(this.config.activity || {}),
      enabled: next.enabled,
      interval_sec: next.interval_sec,
      jitter_sec: next.jitter_sec,
      timeout_sec: next.timeout_sec,
      mode: next.mode,
      command: next.command,
    };
    const timingChanged =
      before.enabled !== next.enabled ||
      before.interval_sec !== next.interval_sec ||
      before.jitter_sec !== next.jitter_sec;
    if (!next.enabled) {
      this.stop();
    } else if (timingChanged || !this.timer) {
      this.reschedule();
    }
    return this.status();
  }

  start() {
    this.stop();
    const c = this.cfg();
    if (!c.enabled) return;
    if (!this.terminal.api || !this.terminal.api.token) return;
    this.reschedule();
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
  }

  // 下次延迟 = 间隔 + [-jitter, +jitter] 内的随机偏移，最小 5 秒
  nextDelaySec(c = this.cfg()) {
    const jitter = c.jitter_sec > 0 ? crypto.randomInt(0, c.jitter_sec * 2 + 1) - c.jitter_sec : 0;
    return Math.max(5, c.interval_sec + jitter);
  }

  reschedule() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
    const c = this.cfg();
    if (!c.enabled) return;
    if (!this.terminal.api || !this.terminal.api.token) return;
    const delaySec = this.nextDelaySec(c);
    this.nextRunAt = new Date(Date.now() + delaySec * 1000);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextRunAt = null;
      this.runOnce('定时')
        .catch(() => {})
        .finally(() => {
          if (this.cfg().enabled && this.terminal.api && this.terminal.api.token) this.reschedule();
        });
    }, delaySec * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  // 随机挑选 2~4 条只读命令，按随机顺序拼成多行脚本
  generateActivityCommand() {
    const pool = ACTIVITY_COMMANDS.slice();
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const count = 2 + crypto.randomInt(0, 3);
    return pool.slice(0, count).join('\n');
  }

  buildCommand(c) {
    const parts = [];
    if (c.mode === 'activity' || c.mode === 'both') {
      parts.push(this.generateActivityCommand());
    }
    if (c.mode === 'custom' || c.mode === 'both') {
      const cmd = String(c.command || '').replace(/\r\n?/g, '\n').trim();
      if (cmd) parts.push(cmd);
      else if (c.mode === 'custom') throw new Error('未填写定时自定义命令');
    }
    if (!parts.length) throw new Error('定时任务没有可执行的命令');
    return parts.join('\n');
  }

  async runOnce(source = '定时') {
    if (this.running) {
      const c = this.cfg();
      return {
        cid: (this.keepalive && this.keepalive.cId) || null,
        command: c.mode === 'custom' ? c.command : '',
        started_at: new Date().toISOString(),
        timeout_ms: c.timeout_sec * 1000,
        ok: false,
        exit_code: null,
        output: '',
        truncated: false,
        timed_out: false,
        error: '定时活动任务正在执行中',
        duration_ms: 0,
      };
    }
    this.running = true;
    const c = this.cfg();
    const started = Date.now();
    let command = '';
    try {
      command = this.buildCommand(c);
      const result = await this.terminal.exec(command, { timeoutMs: c.timeout_sec * 1000 });
      this.lastRun = {
        at: new Date().toISOString(),
        source,
        ok: !!result.ok,
        exit_code: result.exit_code == null ? null : result.exit_code,
        timed_out: !!result.timed_out,
        error: result.error || null,
        command: previewCommand(command),
        duration_ms: result.duration_ms,
        output_bytes: Buffer.byteLength(result.output || '', 'utf8'),
        truncated: !!result.truncated,
      };
      const tag = result.ok ? '成功' : result.timed_out ? '超时' : '结束';
      this.log[result.ok ? 'info' : 'warn'](
        'Activity',
        `[${source}] 云电脑定时任务${tag}（退出码 ${result.exit_code == null ? '-' : result.exit_code}，` +
          `耗时 ${result.duration_ms}ms）：${previewCommand(command)}`,
      );
      return result;
    } catch (e) {
      const result = {
        cid: (this.keepalive && this.keepalive.cId) || null,
        command: command || (c.mode === 'custom' ? c.command : ''),
        started_at: new Date(started).toISOString(),
        timeout_ms: c.timeout_sec * 1000,
        ok: false,
        exit_code: null,
        output: '',
        truncated: false,
        timed_out: false,
        error: e.message,
        duration_ms: Date.now() - started,
      };
      this.lastRun = {
        at: new Date().toISOString(),
        source,
        ok: false,
        exit_code: null,
        timed_out: false,
        error: e.message,
        command: previewCommand(result.command),
        duration_ms: result.duration_ms,
        output_bytes: 0,
        truncated: false,
      };
      this.log.warn('Activity', `[${source}] 云电脑定时任务执行失败：${e.message}`);
      return result;
    } finally {
      this.running = false;
    }
  }
}

module.exports = ActivityPlan;
