// 极简零依赖 WebSocket 客户端（RFC 6455）
// 仅实现本项目需要的文本/二进制帧、ping/pong 与 close 控制帧，
// 用于经由 Nuwax 终端代理（/computer/terminal/{cId}/ws）执行命令。
'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

class WebSocketClient extends EventEmitter {
  constructor(url, { headers = {}, protocols = [], connectTimeoutMs = 10000 } = {}) {
    super();
    this.url = url instanceof URL ? url : new URL(url);
    this.headers = headers || {};
    this.protocols = Array.isArray(protocols) ? protocols : [];
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.fragmentBytes = 0;
    this.opened = false;
    this.closed = false;
    this.closeSent = false;
    this.closeInfo = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const isTls = this.url.protocol === 'wss:';
      if (isTls || this.url.protocol === 'ws:') {
        // 继续
      } else {
        reject(new Error(`不支持的 WebSocket 协议：${this.url.protocol}`));
        return;
      }

      const key = crypto.randomBytes(16).toString('base64');
      const headers = {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...this.headers,
      };
      if (this.protocols.length) headers['Sec-WebSocket-Protocol'] = this.protocols.join(', ');

      let settled = false;
      let timer = null;
      let req = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (req) {
          req.removeListener('upgrade', onUpgrade);
          req.removeListener('response', onResponse);
          req.removeListener('error', onError);
          req.removeListener('timeout', onTimeout);
        }
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { if (req) req.destroy(); } catch {}
        reject(err);
      };
      const onError = (err) => fail(new Error(`WebSocket 连接失败：${err.message}`));
      const onTimeout = () => fail(new Error(`WebSocket 连接超时（${Math.round(this.connectTimeoutMs / 1000)}s）`));
      const onUpgrade = (res, socket, head) => {
        if (settled) {
          try { socket.destroy(); } catch {}
          return;
        }
        const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
        if (res.statusCode !== 101 || String(res.headers['sec-websocket-accept'] || '') !== accept) {
          try { socket.destroy(); } catch {}
          fail(new Error(`WebSocket 握手失败（HTTP ${res.statusCode}，Sec-WebSocket-Accept 校验不通过）`));
          return;
        }
        settled = true;
        cleanup();
        this.socket = socket;
        this.opened = true;
        try { socket.setNoDelay(true); } catch {}
        socket.setTimeout(0);
        socket.on('data', (chunk) => this._onData(chunk));
        socket.on('error', (err) => {
          this._emitError(err);
        });
        socket.on('end', () => {
          // 服务端关闭 TCP 写端；等 close 事件统一处理
        });
        socket.on('close', () => this._onSocketClose());
        if (head && head.length) this._onData(head);
        this.emit('open');
        resolve();
      };
      const onResponse = (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          if (size < 4096) {
            chunks.push(c);
            size += c.length;
          }
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks)
            .toString('utf8')
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 300);
          const err = new Error(`WebSocket 握手失败（HTTP ${res.statusCode}）：${body || '请求被拒绝'}`);
          err.status = res.statusCode;
          fail(err);
        });
        res.on('error', () => {});
      };

      const options = {
        protocol: isTls ? 'https:' : 'http:',
        hostname: this.url.hostname,
        port: this.url.port || (isTls ? 443 : 80),
        path: (this.url.pathname || '/') + (this.url.search || ''),
        method: 'GET',
        headers,
        agent: false,
      };
      req = (isTls ? https : http).request(options);
      req.on('upgrade', onUpgrade);
      req.on('response', onResponse);
      req.on('error', onError);
      req.on('timeout', onTimeout);
      timer = setTimeout(() => fail(new Error(`WebSocket 连接超时（${Math.round(this.connectTimeoutMs / 1000)}s）`)), this.connectTimeoutMs);
      if (timer.unref) timer.unref();
      req.end();
    });
  }

  _emitError(err) {
    // 只有存在 error 监听器时才 emit，避免 EventEmitter 抛未捕获异常
    if (this.listenerCount('error') > 0) this.emit('error', err);
  }

  send(data, { binary = true } = {}) {
    if (!this.socket || !this.opened || this.closed) throw new Error('WebSocket 未连接');
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    this._sendFrame(binary ? 0x2 : 0x1, payload);
  }

  sendPing(payload = Buffer.alloc(0)) {
    this._sendFrame(0x9, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)));
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      masked[i] = payload[i] ^ mask[i & 3];
    }
    try {
      this.socket.write(Buffer.concat([header, mask, masked]));
    } catch (e) {
      this._emitError(e);
    }
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      this._parse();
    } catch (e) {
      this._emitError(e);
      this.destroy();
    }
  }

  _parse() {
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) throw new Error('WebSocket 帧过大');
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_MESSAGE_BYTES) throw new Error('WebSocket 帧过大');
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + len) return;
      let payload = this.buffer.subarray(offset, offset + len);
      if (masked && mask) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        // 复制一份，避免持有整个接收缓冲区
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(offset + len);

      if (opcode === 0x8) {
        // close
        let code = 1005;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString('utf8');
        } else if (payload.length === 1) {
          code = payload[0];
        }
        if (!this.closeSent) this._sendCloseFrame(code === 1005 ? 1000 : code);
        this._finishClose({ code, reason });
        return;
      }
      if (opcode === 0x9) {
        // ping -> pong
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        // pong，忽略
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode !== 0) throw new Error('WebSocket 分片顺序异常');
        if (fin) {
          this.emit('message', { binary: opcode === 0x2, data: payload });
        } else {
          this.fragments = [payload];
          this.fragmentBytes = payload.length;
          this.fragmentOpcode = opcode;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (this.fragmentOpcode === 0) throw new Error('WebSocket 收到意外的续帧');
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_MESSAGE_BYTES) throw new Error('WebSocket 分片消息过大');
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentBytes = 0;
          this.fragmentOpcode = 0;
          this.emit('message', { binary: op === 0x2, data: full });
        }
        continue;
      }
      // 未知 opcode，忽略
    }
  }

  _sendCloseFrame(code = 1000, reason = '') {
    if (this.closeSent) return;
    this.closeSent = true;
    let payload = Buffer.alloc(0);
    if (code) {
      const r = Buffer.from(String(reason || ''), 'utf8');
      payload = Buffer.allocUnsafe(2 + Math.min(r.length, 123));
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2, 0, Math.min(r.length, 123));
    }
    this._sendFrame(0x8, payload);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this._sendCloseFrame(code, reason);
    try { if (this.socket) this.socket.end(); } catch {}
    const t = setTimeout(() => this.destroy(), 500);
    if (t.unref) t.unref();
  }

  destroy() {
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
    }
    this._finishClose(this.closeInfo || { code: 1006, reason: '连接已销毁' });
  }

  _finishClose(info) {
    if (this.closed) return;
    this.closed = true;
    this.opened = false;
    this.closeInfo = info;
    try { if (this.socket) this.socket.end(); } catch {}
    this.emit('close', info);
  }

  _onSocketClose() {
    this._finishClose(this.closeInfo || { code: 1006, reason: '连接已断开' });
  }
}

module.exports = WebSocketClient;
