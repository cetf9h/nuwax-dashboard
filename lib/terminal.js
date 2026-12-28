// 云电脑自定义命令执行：复用 Nuwax 终端 WebSocket 通道（/computer/terminal/{cId}/ws）
// 终端由 ttyd 提供（二进制帧协议：0x30 输出 / 0x30 输入 / 0x31 尺寸），
// 这里通过带标记的命令脚本采集 stdout+stderr 与退出码，非交互执行（stdin=/dev/null）。
'use strict';

const crypto = require('crypto');
const WebSocketClient = require('./websocket');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const CONNECT_TIMEOUT_MS = 12000;
const START_TIMEOUT_MS = 15000;
const SYNC_TIMEOUT_MS = 10000;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 300000;
const MAX_COMMAND_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const COMMAND_CHUNK_BYTES = 800;
const MAX_PRE_BUFFER = 512 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeCommand(command) {
  if (typeof command !== 'string') throw new Error('命令必须是字符串');
  if (command.includes('\u0000')) throw new Error('命令不能包含 NUL 字符');
  const cmd = command.replace(/\r\n?/g, '\n');
  if (!cmd.trim()) throw new Error('请输入要执行的命令');
  const bytes = Buffer.byteLength(cmd, 'utf8');
  if (bytes > MAX_COMMAND_BYTES) throw new Error(`命令过长（最多 ${Math.round(MAX_COMMAND_BYTES / 1024)} KB）`);
  return cmd;
}

function parseTimeout(timeoutMs) {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(n)));
}

function octalEscape(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i++) out += '\\' + buf[i].toString(8).padStart(3, '0');
  return out;
}

function sanitizeOutput(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function previewCommand(command) {
  return String(command || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function buildTerminalUrl(baseUrl, cId) {
  const base = new URL(baseUrl);
  const wsProto = base.protocol === 'https:' ? 'wss:' : base.protocol === 'http:' ? 'ws:' : '';
  if (!wsProto) throw new Error(`不支持的 Nuwax 服务地址协议：${base.protocol}`);
  const prefix = base.pathname.replace(/\/+$/, '');
  return new URL(`${wsProto}//${base.host}${prefix}/computer/terminal/${encodeURIComponent(cId)}/ws`);
}

// 流式扫描 RUN 标记与 END 标记，避免大输出占满内存
function createCapture(runMarkerBuf, endMarkerBuf) {
  let state = 'run'; // run -> capture -> after
  let tail = Buffer.alloc(0);
  let after = Buffer.alloc(0);
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  let settled = false;
  let resolveFn;
  let rejectFn;
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const pushOut = (buf) => {
    if (!buf.length) return;
    if (bytes >= MAX_OUTPUT_BYTES) {
      truncated = true;
      return;
    }
    const take = Math.min(buf.length, MAX_OUTPUT_BYTES - bytes);
    chunks.push(Buffer.from(buf.subarray(0, take)));
    bytes += take;
    if (take < buf.length) truncated = true;
  };

  const snapshot = () => {
    const parts = chunks.slice();
    if (tail.length && state !== 'run') parts.push(tail);
    return sanitizeOutput(Buffer.concat(parts).toString('utf8'));
  };

  const finish = (exitCode) => {
    if (settled) return;
    settled = true;
    resolveFn({
      exit_code: exitCode,
      output: sanitizeOutput(Buffer.concat(chunks).toString('utf8')),
      truncated,
    });
  };

  const tryExit = () => {
    const m = /^:(-?\d+)\r?\n/.exec(after.toString('latin1'));
    if (m) finish(Number(m[1]));
  };

  const feed = (chunk) => {
    if (settled || !chunk || !chunk.length) return;
    if (state === 'run') {
      const combined = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const idx = combined.indexOf(runMarkerBuf);
      if (idx < 0) {
        const keep = Math.min(combined.length, runMarkerBuf.length - 1);
        tail = keep ? Buffer.from(combined.subarray(combined.length - keep)) : Buffer.alloc(0);
        return;
      }
      state = 'capture';
      tail = Buffer.alloc(0);
      feed(combined.subarray(idx + runMarkerBuf.length));
      return;
    }
    if (state === 'capture') {
      const combined = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const idx = combined.indexOf(endMarkerBuf);
      if (idx < 0) {
        const keep = Math.min(combined.length, endMarkerBuf.length - 1);
        const emitLen = combined.length - keep;
        if (emitLen > 0) pushOut(combined.subarray(0, emitLen));
        tail = keep ? Buffer.from(combined.subarray(emitLen)) : Buffer.alloc(0);
        return;
      }
      pushOut(combined.subarray(0, idx));
      tail = Buffer.alloc(0);
      state = 'after';
      after = Buffer.from(combined.subarray(idx + endMarkerBuf.length));
      tryExit();
      return;
    }
    after = Buffer.concat([after, chunk]);
    if (after.length > 1024) after = after.subarray(after.length - 1024);
    tryExit();
  };

  const fail = (err) => {
    if (settled) return;
    settled = true;
    rejectFn(err);
  };

  return {
    feed,
    snapshot,
    promise,
    fail,
    isSettled: () => settled,
    snapshotTruncated: () => truncated,
  };
}

function waitWithTimeout(promise, ms, label, onTimeout) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const err = new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`);
      err.timed_out = true;
      if (onTimeout) onTimeout(err);
      reject(err);
    }, ms);
    if (timer.unref) timer.unref();
    promise.then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

class PodTerminal {
  constructor(api, keepalive, config, log, notifier) {
    this.api = api;
    this.keepalive = keepalive;
    this.config = config;
    this.log = log;
    this.notifier = notifier || { event: async () => {} };
    this.lastResult = null;
    this.active = 0;
  }

  resolveCid() {
    const cId = String((this.keepalive && this.keepalive.cId) || '').trim();
    if (!cId) throw new Error('请先选择或填写保活的云电脑会话 cId');
    if (!/^\d+$/.test(cId)) throw new Error('保活目标 cId 必须为数字会话 ID');
    return cId;
  }

  status() {
    const last = this.lastResult;
    return {
      cid: (this.keepalive && this.keepalive.cId) || null,
      running: this.active,
      last: last
        ? {
            ok: last.ok,
            cid: last.cid,
            command: previewCommand(last.command),
            exit_code: last.exit_code,
            timed_out: last.timed_out,
            truncated: last.truncated,
            error: last.error || null,
            started_at: last.started_at,
            duration_ms: last.duration_ms,
            output_bytes: Buffer.byteLength(last.output || '', 'utf8'),
          }
        : null,
    };
  }

  getLastResult() {
    return this.lastResult;
  }

  reset() {
    this.lastResult = null;
  }

  recordResult(result) {
    this.lastResult = result;
    const tag = result.ok ? '成功' : result.timed_out ? '超时' : '结束（非零退出码）';
    const msg =
      `自定义命令${tag}（cId=${result.cid}，退出码 ${result.exit_code == null ? '-' : result.exit_code}，` +
      `耗时 ${result.duration_ms}ms，输出 ${Buffer.byteLength(result.output || '', 'utf8')} 字节` +
      `${result.truncated ? '，已截断' : ''}）：${previewCommand(result.command)}`;
    if (result.ok) this.log.info('Command', msg);
    else this.log.warn('Command', `${msg}${result.error ? `；${result.error}` : ''}`);
  }

  async exec(command, { timeoutMs } = {}) {
    const cmd = normalizeCommand(command);
    const cId = this.resolveCid();
    const token = this.api.token || '';
    if (!token) throw new Error('未登录 Nuwax，请先登录或粘贴 ACCESS_TOKEN');
    const timeout = parseTimeout(timeoutMs);
    const startedAt = Date.now();
    const markerToken = crypto.randomBytes(8).toString('hex');
    const startMarker = `__NWSTART_${markerToken}__`;
    const syncMarker = `__NWSYNC_${markerToken}__`;
    const runMarker = `__NWRUN_${markerToken}__`;
    const endMarker = `__NWEND_${markerToken}__`;
    const tmpFile = `/tmp/.nw_cmd_${markerToken}`;
    const baseResult = {
      cid: cId,
      command: cmd,
      started_at: new Date(startedAt).toISOString(),
      timeout_ms: timeout,
    };

    this.active++;
    this.log.info('Command', `开始执行自定义命令（cId=${cId}，超时 ${Math.round(timeout / 1000)}s）：${previewCommand(cmd)}`);

    let ws = null;
    let connected = false;
    let capture = null;
    let captureFeed = null;
    let captureSnapshot = () => '';
    let outputBuf = Buffer.alloc(0);
    let wake = null;
    let closedError = null;

    try {
      const base = new URL(this.api.baseUrl());
      const wsUrl = buildTerminalUrl(base, cId);
      ws = new WebSocketClient(wsUrl, {
        connectTimeoutMs: CONNECT_TIMEOUT_MS,
        protocols: ['tty'],
        headers: {
          'User-Agent': UA,
          Origin: base.origin,
          Referer: base.origin + '/',
          Authorization: `Bearer ${token}`,
          Cookie: `ticket=${encodeURIComponent(token)}`,
        },
      });

      const notify = () => {
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
      };
      ws.on('message', ({ data }) => {
        if (!data || data.length < 2 || data[0] !== 0x30) return;
        const chunk = data.subarray(1);
        if (!chunk.length) return;
        if (captureFeed) {
          captureFeed(chunk);
          return;
        }
        outputBuf = outputBuf.length ? Buffer.concat([outputBuf, chunk]) : chunk;
        if (outputBuf.length > MAX_PRE_BUFFER) {
          outputBuf = outputBuf.subarray(outputBuf.length - 64 * 1024);
        }
        notify();
      });
      ws.on('close', (info) => {
        const err = new Error(info && info.reason ? `云电脑终端连接已关闭：${info.reason}` : '云电脑终端连接已关闭');
        if (!closedError) closedError = err;
        if (capture && !capture.isSettled()) {
          err.output = capture.snapshot();
          err.truncated = capture.snapshotTruncated();
          capture.fail(err);
        }
        notify();
      });
      ws.on('error', (err) => {
        if (!closedError) closedError = err;
        if (capture && !capture.isSettled()) {
          err.output = capture.snapshot();
          err.truncated = capture.snapshotTruncated();
          capture.fail(err);
        }
        notify();
      });

      const waitForMarker = async (marker, ms, label) => {
        const markerBuf = Buffer.from(marker, 'utf8');
        const deadline = Date.now() + ms;
        for (;;) {
          if (outputBuf.length) {
            const idx = outputBuf.indexOf(markerBuf);
            if (idx >= 0) {
              outputBuf = outputBuf.subarray(idx + markerBuf.length);
              return;
            }
          }
          if (closedError) throw closedError;
          const remain = deadline - Date.now();
          if (remain <= 0) throw new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`);
          await new Promise((resolve, reject) => {
            let done = false;
            const timer = setTimeout(() => {
              if (done) return;
              done = true;
              if (wake === onWake) wake = null;
              reject(new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`));
            }, remain);
            if (timer.unref) timer.unref();
            const onWake = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve();
            };
            wake = onWake;
          });
        }
      };

      const sendInput = (text) => {
        ws.send(Buffer.concat([Buffer.from([0x30]), Buffer.from(text, 'utf8')]), { binary: true });
      };

      await ws.connect();
      connected = true;

      // 1) ttyd 首条消息（JSON_DATA / resize 初始化），随后关闭回显并清空提示符
      ws.send(
        Buffer.from(JSON.stringify({ AuthToken: '', columns: 200, rows: 50 }), 'utf8'),
        { binary: true },
      );
      await sleep(120);
      sendInput(`stty -echo 2>/dev/null; PS1=''; PROMPT_COMMAND=''; printf '${startMarker}'\r`);
      await waitForMarker(startMarker, START_TIMEOUT_MS, '等待云电脑终端就绪');

      // 2) 将命令按短行写入临时脚本（避免 PTY 行缓冲溢出），逐行等待同步标记
      const cmdBuf = Buffer.from(cmd, 'utf8');
      const chunks = [];
      for (let i = 0; i < cmdBuf.length; i += COMMAND_CHUNK_BYTES) {
        chunks.push(octalEscape(cmdBuf.subarray(i, i + COMMAND_CHUNK_BYTES)));
      }
      for (let i = 0; i < chunks.length; i++) {
        const redirect = i === 0 ? '>' : '>>';
        const line = `printf '%b' '${chunks[i]}' ${redirect} ${tmpFile}; printf '${syncMarker}'`;
        sendInput(line + '\r');
        await waitForMarker(syncMarker, SYNC_TIMEOUT_MS, `写入命令片段 ${i + 1}/${chunks.length}`);
      }

      // 3) 执行脚本，流式采集 RUN 与 END 标记之间的输出
      capture = createCapture(Buffer.from(runMarker, 'utf8'), Buffer.from(endMarker, 'utf8'));
      captureFeed = capture.feed;
      captureSnapshot = capture.snapshot;
      if (outputBuf.length) {
        const leftover = outputBuf;
        outputBuf = Buffer.alloc(0);
        captureFeed(leftover);
      }
      const finalLine =
        `printf '${runMarker}'; bash ${tmpFile} </dev/null; __nw_rc=$?; rm -f ${tmpFile}; ` +
        `stty echo 2>/dev/null; printf '${endMarker}:%s\\n' "$__nw_rc"`;
      sendInput(finalLine + '\r');

      let capRes;
      try {
        capRes = await waitWithTimeout(capture.promise, timeout, '命令执行', (err) => {
          err.output = capture.snapshot();
          err.truncated = capture.snapshotTruncated();
        });
      } catch (e) {
        if (e.output === undefined) e.output = capture.snapshot();
        if (e.truncated === undefined) e.truncated = capture.snapshotTruncated();
        throw e;
      }

      const result = {
        ...baseResult,
        ok: capRes.exit_code === 0,
        exit_code: capRes.exit_code,
        output: capRes.output,
        truncated: capRes.truncated,
        timed_out: false,
        error: null,
        duration_ms: Date.now() - startedAt,
      };
      this.recordResult(result);
      return result;
    } catch (e) {
      if (!connected) {
        const err = new Error(`无法连接云电脑终端（cId=${cId}）：${e.message}`);
        err.status = e.status;
        this.log.warn('Command', err.message);
        throw err;
      }
      const outputText = e.output !== undefined ? e.output : capture ? capture.snapshot() : '';
      const truncated = e.truncated !== undefined ? e.truncated : capture ? capture.snapshotTruncated() : false;
      const result = {
        ...baseResult,
        ok: false,
        exit_code: null,
        output: outputText,
        truncated: !!truncated,
        timed_out: !!e.timed_out,
        error: e.message,
        duration_ms: Date.now() - startedAt,
      };
      this.recordResult(result);
      return result;
    } finally {
      this.active = Math.max(0, this.active - 1);
      try {
        if (ws) ws.close();
      } catch {}
    }
  }
}

module.exports = PodTerminal;
