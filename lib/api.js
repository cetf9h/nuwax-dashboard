// Nuwax 平台 API 客户端：用户信息、积分余额、会话/沙箱列表
'use strict';

const DEFAULT_BASE = 'https://agent.nuwax.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

class Api {
  constructor(auth, config, log) {
    this.auth = auth;
    this.config = config;
    this.log = log;
    this.token = null;
    this.creditSnap = {
      total: null,
      subscription: null,
      addon: null,
      activity: null,
      daily_gift: null,
      updated_at: null,
      error: null,
    };
    this.conversations = [];
  }

  bindToken(token) {
    if (this.token !== token) {
      this.creditSnap = {
        total: null,
        subscription: null,
        addon: null,
        activity: null,
        daily_gift: null,
        updated_at: null,
        error: null,
      };
      this.conversations = [];
    }
    this.token = token;
  }

  baseUrl() {
    return String((this.config && this.config.api_base) || DEFAULT_BASE).replace(/\/+$/, '');
  }

  creditsSnapshot() {
    return { ...this.creditSnap };
  }

  async req(method, pathname, { params, body, timeoutMs = 15000, tokenOverride } = {}) {
    const tok = tokenOverride || this.token;
    if (!tok) throw new Error('无会话凭据，请先登录或粘贴 Token');

    const base = this.baseUrl();
    const url = new URL(pathname.startsWith('http') ? pathname : base + pathname);
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }

    const headers = {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      Authorization: `Bearer ${tok}`,
      Cookie: `ticket=${encodeURIComponent(tok)}`,
      Origin: base,
      Referer: `${base}/`,
      Connection: 'close',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    // 瞬时网络抖动（如 DNS 波动、连接复用失效、短暂断网）自动重试 2 次
    let res;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        res = await fetch(url.toString(), {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        break;
      } catch (e) {
        const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
        const causeCode = (e.cause && (e.cause.code || e.cause.errno)) || '';
        const causeMsg = (e.cause && e.cause.message) || '';
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, attempt * 2000));
          continue;
        }
        const detail = isTimeout
          ? `请求超时（${Math.round(timeoutMs / 1000)}s）：${pathname}`
          : `网络错误：${causeCode || causeMsg || e.message}`;
        const err = new Error(detail);
        err.isNetwork = true;
        throw err;
      }
    }

    if (res.status === 401) {
      if (!tokenOverride && this.auth) this.auth.markInvalid('会话已失效（HTTP 401），请重新登录或更新 Token');
      const err = new Error('会话已失效（401）');
      err.status = 401;
      throw err;
    }

    const text = await res.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error(`${pathname} 响应非 JSON（HTTP ${res.status}）`);
    }

    if (!res.ok) {
      throw new Error(`${pathname} HTTP ${res.status}: ${(j && (j.message || j.msg)) || '请求失败'}`);
    }

    // Nuwax 成功码为 "0000"（部分子接口可能为 0 / 200 / success===true）
    const okCode = j.code === '0000' || j.code === 0 || j.code === '0' || j.code === 200 || j.success === true;
    if (!okCode) {
      const codeStr = String(j.code || j.displayCode || '');
      if (codeStr === '4010' || codeStr === '401' || /未登录|token.*无效|登录.*过期/i.test(String(j.message || ''))) {
        if (!tokenOverride && this.auth) this.auth.markInvalid(`会话已失效（${j.message || codeStr}）`);
        const err = new Error(`会话已失效（${j.message || codeStr}）`);
        err.status = 401;
        throw err;
      }
      const err = new Error(j.message || j.msg || `接口返回错误 code=${codeStr}`);
      err.code = codeStr;
      throw err;
    }

    return j;
  }

  // 获取当前登录用户信息（也用于校验 Token 有效性与触发每日活跃登录态）
  async getLoginInfo(tokenOverride) {
    const j = await this.req('GET', '/api/user/getLoginInfo', { tokenOverride });
    const info = j.data || {};
    if (!tokenOverride && this.auth) this.auth.setUserInfo(info);
    return info;
  }

  // 刷新积分摘要（总积分 / 订阅积分 / 增购积分 / 活动积分 / 每日登录赠送额度）
  async refreshCredits() {
    try {
      const j = await this.req('GET', '/api/credit/summary');
      const d = j.data || {};
      const pick = (...keys) => {
        for (const k of keys) {
          if (d[k] !== undefined && d[k] !== null) return Number(d[k]);
        }
        return null;
      };
      this.creditSnap = {
        total: pick('totalCredit', 'totalCredits', 'availableCredit', 'total'),
        subscription: pick('subscriptionCredit', 'subscriptionCredits', 'planCredit'),
        addon: pick('addonCredit', 'purchasedCredit', 'extraCredit', 'rechargeCredit', 'purchaseCredit'),
        activity: pick('activityCredit', 'activityCredits', 'giftCredit'),
        daily_gift: pick('dailyGiftCredit', 'dailyLoginCredit', 'dailyGift'),
        updated_at: new Date().toISOString(),
        error: null,
      };
      // 如果 total 为空但分项有值，自动求和
      if (this.creditSnap.total === null && (this.creditSnap.activity !== null || this.creditSnap.subscription !== null)) {
        this.creditSnap.total = (this.creditSnap.subscription || 0) + (this.creditSnap.addon || 0) + (this.creditSnap.activity || 0);
      }
      this.log.info(
        'Credits',
        `积分已刷新：总计 ${this.creditSnap.total ?? '-'}（活动积分 ${this.creditSnap.activity ?? '-'}${this.creditSnap.daily_gift ? `，每日登录送 ${this.creditSnap.daily_gift}` : ''}）`,
      );
      return { ok: true, ...this.creditSnap };
    } catch (e) {
      this.creditSnap.error = e.message;
      this.creditSnap.updated_at = new Date().toISOString();
      this.log.warn('Credits', `积分刷新失败: ${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  // 拉取当前账号的会话列表（每个云电脑任务对应一个 cId）
  async listConversations() {
    const j = await this.req('POST', '/api/agent/conversation/list', {
      body: { archivedFilter: 'exclude', limit: 30 },
    });
    const raw = Array.isArray(j.data) ? j.data : (j.data && (j.data.list || j.data.records || j.data.items)) || [];
    const list = raw.map((item) => ({
      cId: String(item.id || item.conversationId || item.cId || ''),
      topic: item.topic || item.title || item.name || `会话 #${item.id || ''}`,
      agentId: item.agentId || null,
      sandboxId: item.sandboxServerId || item.sandboxId || null,
      updatedAt: item.modified || item.updated || item.created || '',
    })).filter((x) => x.cId);
    this.conversations = list;
    return list;
  }

  // 获取沙箱列表（可选辅助信息）
  async listSandboxes() {
    const j = await this.req('GET', '/api/sandbox/config/list');
    return Array.isArray(j.data) ? j.data : (j.data && j.data.list) || [];
  }
}

module.exports = Api;
