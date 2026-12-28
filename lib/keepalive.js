// Linux 云电脑保活与电源管理模块（基于 Nuwax 官方 /api/computer/pod/* 接口）
// 机制：
//   1. 每轮巡检先调 GET /api/computer/pod/vnc-status 查询容器在线状态
//   2. 发送 POST /api/computer/pod/keepalive 刷新活跃心跳，防止云电脑闲置回收/休眠
//   3. 发现云电脑未就绪/休眠/停机时，自动调 POST /api/computer/pod/ensure 拉起自愈
//   4. 电源管理：支持手动或定时 POST /api/computer/pod/restart 重启 Linux 云电脑
'use strict';

class KeepAlive {
  constructor(auth, api, config, log, notifier) {
    this.auth = auth;
    this.api = api;
    this.config = config;
    this.log = log;
    this.notifier = notifier || { event: async () => {} };

    const k = config.keepalive || {};
    this.enabled = k.enabled !== false;
    this.refreshSec = Math.max(60, parseInt(k.refreshSec || '300', 10));
    this.cId = String(k.cId || '').trim();
    this.topic = String(k.topic || '').trim();
    this.appStage = String(k.appStage || '').trim();
    this.agentId = String(k.agentId || '').trim();
    this.agentLookupAt = 0;

    this.state = 'off'; // off / waiting_cid / starting / online / healing / error
    this.vncInfo = null;
    this.lastBeatAt = null;
    this.lastError = '';
    this.cycles = 0;
    this.healCount = 0;
    this.stopped = true;
    this.timer = null;
    this.busy = false;
    this.restartingUntil = 0;
  }

  podParams() {
    const p = { cId: this.cId };
    if (this.appStage) p.appStage = this.appStage;
    return p;
  }

  target() {
    return {
      cId: this.cId,
      topic: this.topic,
      appStage: this.appStage,
      agentId: this.agentId,
    };
  }

  // 应用目标会话（不做启动/tick，供账号切换时恢复该账号自己的绑定目标）
  applyTarget(target = {}) {
    const prevCid = this.cId;
    this.cId = String(target.cId || '').trim();
    this.topic = String(target.topic || '').trim();
    this.appStage = String(target.appStage || '').trim();
    this.agentId = String(target.agentId || '').trim();
    this.config.keepalive = {
      ...(this.config.keepalive || {}),
      cId: this.cId,
      topic: this.topic,
      appStage: this.appStage,
      agentId: this.agentId,
    };
    this.lastError = '';
    this.vncInfo = null;
    if (prevCid !== this.cId) {
      this.cycles = 0;
      this.healCount = 0;
      this.lastBeatAt = null;
    }
    if (this.auth && typeof this.auth.setActiveTarget === 'function') {
      this.auth.setActiveTarget(this.target());
    }
    this.auth.saveConfig();
    return this.status();
  }

  desktopUrl() {
    const base = this.api.baseUrl();
    if (!this.cId) return base;
    // 与 Nuwax 前端 VncPreview 一致的 noVNC 直连地址
    const params = new URLSearchParams({
      resize: 'scale',
      autoconnect: 'true',
      reconnect: 'true',
      reconnect_delay: '500',
    });
    return `${base}/computer/desktop/${encodeURIComponent(this.cId)}/vnc.html?${params.toString()}`;
  }

  consoleUrl() {
    const base = this.api.baseUrl();
    if (this.cId && this.agentId) {
      return `${base}/home/chat/${encodeURIComponent(this.cId)}/${encodeURIComponent(this.agentId)}`;
    }
    return `${base}/home`;
  }

  status() {
    return {
      enabled: this.enabled,
      state: this.state,
      refresh_sec: this.refreshSec,
      cid: this.cId || null,
      topic: this.topic || null,
      agent_id: this.agentId || null,
      app_stage: this.appStage || '',
      vnc_info: this.vncInfo,
      desktop_url: this.desktopUrl(),
      console_url: this.consoleUrl(),
      last_beat_at: this.lastBeatAt,
      last_beat_text: this.lastBeatAt ? humanAgo(this.lastBeatAt) : null,
      cycles: this.cycles,
      healed: this.healCount,
      last_error: this.lastError || null,
    };
  }

  // 更新目标保活 cId
  setTarget(cId, topic = '', appStage = '', agentId = '') {
    this.applyTarget({ cId, topic, appStage, agentId });
    this.log.info('KeepAlive', `已设置保活目标云电脑 cId=${this.cId || '(空)'}${this.topic ? `（${this.topic}）` : ''}`);
    if (this.enabled && this.auth.token && this.cId) {
      this.start();
    }
    return this.status();
  }

  toggle() {
    this.enabled = !this.enabled;
    this.config.keepalive = { ...(this.config.keepalive || {}), enabled: this.enabled };
    this.auth.saveConfig();
    if (this.enabled) this.start();
    else this.stop(true);
    return { enabled: this.enabled };
  }

  updateInterval(sec) {
    this.refreshSec = Math.max(60, parseInt(sec || '300', 10));
    this.config.keepalive = { ...(this.config.keepalive || {}), refreshSec: this.refreshSec };
    this.auth.saveConfig();
    if (!this.stopped && this.enabled) this.start();
  }

  start() {
    this.stop(false);
    if (!this.enabled) {
      this.state = 'off';
      return;
    }
    if (!this.auth.token) {
      this.state = 'off';
      return;
    }
    this.stopped = false;
    this.state = this.cId ? 'starting' : 'waiting_cid';
    this.tick().catch(() => {});
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.refreshSec * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop(userOff = false) {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (userOff) {
      this.state = 'off';
      this.log.info('KeepAlive', '保活已手动暂停');
    }
  }

  // 解析 vnc-status 判断容器是否处于运行中（Nuwax 真实字段为蛇形：vnc_ready / novnc_ready / uptime_seconds / container_id）
  isPodOnline(vncData) {
    if (!vncData) return false;
    if (typeof vncData === 'boolean') return vncData;
    if (
      vncData.vnc_ready === true ||
      vncData.novnc_ready === true ||
      vncData.ready === true ||
      vncData.running === true ||
      vncData.vncReady === true ||
      vncData.alive === true
    ) return true;
    const st = String(vncData.status || vncData.podStatus || vncData.state || '').toLowerCase();
    if (['running', 'ready', 'online', 'active', 'started', 'ok'].includes(st)) return true;
    if (vncData.vncUrl || vncData.novncUrl || vncData.wsUrl) return true;
    return false;
  }

  // 判断容器是否已创建但仍在冷启动中（有 container_id 但 vnc_ready=false）
  isPodBooting(vncData) {
    return !!(vncData && vncData.container_id && !this.isPodOnline(vncData));
  }

  // 未手动指定 cId 时，自动尝试发现最近一个会话 cId（优先包含「保活」「云电脑」字样的会话）
  async autoDiscoverCidIfEmpty() {
    if (this.cId) return true;
    try {
      const list = await this.api.listConversations();
      if (!list.length) {
        this.state = 'waiting_cid';
        this.lastError = '尚未发现云电脑会话，请在 Nuwax 创建一个任务后在此选择 cId';
        return false;
      }
      const preferred = list.find((x) => /保活|云电脑|linux|keepalive/i.test(x.topic)) || list[0];
      this.cId = preferred.cId;
      this.topic = preferred.topic;
      this.agentId = String(preferred.agentId || '');
      this.config.keepalive = {
        ...(this.config.keepalive || {}),
        cId: this.cId,
        topic: this.topic,
        agentId: this.agentId,
      };
      if (this.auth && typeof this.auth.setActiveTarget === 'function') {
        this.auth.setActiveTarget(this.target());
      }
      this.auth.saveConfig();
      this.log.info('KeepAlive', `已自动绑定云电脑会话 cId=${this.cId}（${this.topic}）`);
      return true;
    } catch (e) {
      this.lastError = `自动获取会话列表失败：${e.message}`;
      return false;
    }
  }

  // 补全会话 agentId（用于打开 Nuwax 控制台页面；仅缺失时查询，失败冷却 5 分钟）
  async ensureAgentId() {
    if (!this.auth.token || !this.cId || this.agentId) return !!this.agentId;
    const now = Date.now();
    if (now - this.agentLookupAt < 5 * 60 * 1000) return false;
    this.agentLookupAt = now;
    try {
      const list = await this.api.listConversations();
      const found = list.find((x) => x.cId === this.cId);
      if (!found) return false;
      if (found.agentId) this.agentId = String(found.agentId);
      if (!this.topic && found.topic) this.topic = found.topic;
      this.config.keepalive = {
        ...(this.config.keepalive || {}),
        cId: this.cId,
        topic: this.topic,
        agentId: this.agentId,
      };
      if (this.auth && typeof this.auth.setActiveTarget === 'function') {
        this.auth.setActiveTarget(this.target());
      }
      this.auth.saveConfig();
      if (this.agentId) {
        this.log.info('KeepAlive', `已补全会话信息（cId=${this.cId}，agentId=${this.agentId}）`);
      }
      return !!this.agentId;
    } catch (e) {
      this.log.warn('KeepAlive', `补全会话 agentId 失败：${e.message}`);
      return false;
    }
  }

  clearSession() {
    this.stop(false);
    this.state = 'off';
    this.vncInfo = null;
    this.lastError = '';
  }

  // 单轮保活巡检：查状态 → 发 keepalive 心跳 → 掉线自动 ensure 拉起
  async tick() {
    if (this.busy) return { ok: false, error: '巡检进行中' };
    if (!this.auth.token) return { ok: false, error: '未登录' };
    this.busy = true;
    try {
      const hasCid = await this.autoDiscoverCidIfEmpty();
      if (!hasCid) return { ok: false, error: this.lastError };
      if (!this.agentId) await this.ensureAgentId();

      if (Date.now() < this.restartingUntil) {
        this.log.info('KeepAlive', `云电脑重启保护窗口内，跳过本轮检测（cId=${this.cId}）`);
        return { ok: true, skipped: true };
      }

      const wasError = this.state === 'error';

      // 1) 查询 vnc-status
      let vncData = null;
      let vncOnline = false;
      let vncBooting = false;
      try {
        const vRes = await this.api.req('GET', '/api/computer/pod/vnc-status', { params: this.podParams() });
        vncData = vRes.data;
        this.vncInfo = vncData;
        vncOnline = this.isPodOnline(vncData);
        vncBooting = this.isPodBooting(vncData);
      } catch (e) {
        // 401 或本地网络不通时直接中断本轮，不误判为「云电脑未启动」也不盲目调 ensure
        if (e.status === 401 || e.isNetwork) throw e;
        this.log.warn('KeepAlive', `vnc-status 查询异常：${e.message}`);
      }

      // 2) 如果容器不存在或已停机（非正在冷启动中），执行 ensure 拉起
      if (!vncOnline && !vncBooting) {
        this.state = 'healing';
        this.log.warn('KeepAlive', `检测到云电脑未启动（cId=${this.cId}），正在自动 ensure 拉起…`);
        await this.api.req('POST', '/api/computer/pod/ensure', { params: this.podParams(), timeoutMs: 30000 });
        this.healCount++;
        this.log.info('KeepAlive', `云电脑已触发自动拉起（累计自愈 ${this.healCount} 次）`);
        this.notifier.event('pod_heal', 'Linux 云电脑已自动拉起', `会话 cId=${this.cId}（${this.topic || '未命名'}）检测到未启动/休眠，已调用 ensure 拉起。`).catch(() => {});
      } else if (vncBooting) {
        this.log.info('KeepAlive', `云电脑容器已存在但 VNC 仍在启动中（container=${vncData.container_id.slice(0, 8)}），发送保活心跳等待就绪`);
      }

      // 3) 发送官方 keepalive 心跳
      await this.api.req('POST', '/api/computer/pod/keepalive', { params: this.podParams(), timeoutMs: 20000 });
      this.cycles++;
      this.lastBeatAt = new Date().toISOString();
      this.lastError = '';

      // 4) 若刚才刚拉起或处于启动中，补查一次 vnc-status 获取最新状态
      if (!vncOnline) {
        try {
          const vRes2 = await this.api.req('GET', '/api/computer/pod/vnc-status', { params: this.podParams() });
          this.vncInfo = vRes2.data;
          vncOnline = this.isPodOnline(vRes2.data);
          vncBooting = this.isPodBooting(vRes2.data);
        } catch {}
      }

      this.state = vncOnline ? 'online' : (vncBooting ? 'starting' : 'online');

      if (wasError || this.cycles === 1 || this.cycles % 6 === 0 || !vncOnline) {
        const upSec = this.vncInfo && typeof this.vncInfo.uptime_seconds === 'number' ? `，容器运行时长 ${Math.floor(this.vncInfo.uptime_seconds / 60)} 分` : '';
        const prefix = wasError ? '保活已恢复正常' : '保活心跳正常';
        this.log.info('KeepAlive', `${prefix}（第 ${this.cycles} 轮，cId=${this.cId}，VNC ${vncOnline ? '已就绪' : '启动中'}${upSec}）`);
      }
      return { ok: true, cycles: this.cycles, state: this.state };
    } catch (e) {
      this.state = 'error';
      this.lastError = e.message;
      this.log.error('KeepAlive', `保活异常（cId=${this.cId || '-'}）：${e.message}`);
      this.notifier.event('pod_error', 'Linux 云电脑保活异常', `cId=${this.cId || '-'}\n错误：${e.message}`).catch(() => {});
      return { ok: false, error: e.message };
    } finally {
      this.busy = false;
    }
  }

  // 手动立即拉起云电脑
  async ensureNow() {
    if (!this.cId) throw new Error('请先选择或填写要保活的云电脑 cId');
    this.log.info('KeepAlive', `手动触发 ensure 拉起云电脑（cId=${this.cId}）`);
    const r = await this.api.req('POST', '/api/computer/pod/ensure', { params: this.podParams(), timeoutMs: 30000 });
    this.healCount++;
    await this.tick();
    return { ok: true, data: r.data };
  }

  // 重启 Linux 云电脑
  async restart(reason = '手动') {
    if (!this.cId) throw new Error('请先选择或填写要重启的云电脑 cId');
    this.log.warn('Power', `正在执行云电脑重启（来源：${reason}，cId=${this.cId}）…`);
    this.restartingUntil = Date.now() + 90 * 1000;
    const r = await this.api.req('POST', '/api/computer/pod/restart', { params: this.podParams(), timeoutMs: 30000 });
    this.log.info('Power', `已下发云电脑重启指令（cId=${this.cId}，90 秒内跳过掉线误报）`);
    this.notifier.event('pod_restart', 'Linux 云电脑已重启', `来源：${reason}\ncId=${this.cId}（${this.topic || '未命名'}）`, 5).catch(() => {});
    return { ok: true, data: r.data };
  }
}

function humanAgo(iso) {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  return `${Math.floor(s / 3600)}小时前`;
}

module.exports = KeepAlive;
