// 机器状态：CPU / 内存 / 运行时长（本机或容器自身状态）
'use strict';

const os = require('os');

class SysMon {
  constructor() {
    this._last = cpuSnapshot();
  }

  snapshot() {
    const now = cpuSnapshot();
    const idleDelta = now.idle - this._last.idle;
    const totalDelta = now.total - this._last.total;
    this._last = now;
    const cpuPct = totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0;
    const totalGb = os.totalmem() / 1024 ** 3;
    const freeGb = os.freemem() / 1024 ** 3;
    const usedGb = Math.max(0, totalGb - freeGb);
    return {
      scope: 'local',
      cpu_pct: Math.min(100, Math.max(0, cpuPct)),
      mem_total_gb: +totalGb.toFixed(1),
      mem_used_gb: +usedGb.toFixed(1),
      mem_pct: totalGb > 0 ? Math.round((usedGb / totalGb) * 100) : 0,
      uptime_text: humanDur(os.uptime() * 1000),
      process_uptime_text: humanDur(process.uptime() * 1000),
      platform: `${os.type()} ${os.release()}`,
      hostname: os.hostname(),
    };
  }
}

function cpuSnapshot() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.idle + c.times.user + c.times.nice + c.times.sys + c.times.irq;
  }
  return { idle, total };
}

function humanDur(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分${s % 60}秒`;
}

module.exports = SysMon;
