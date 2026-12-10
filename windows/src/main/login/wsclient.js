/**
 * ZXDesk工作台 Windows 客户端
 */

import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

import { isConnectFailure, isRelayHost } from '../connection/resolver.js';

export const OPCODE = Object.freeze({ CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa });

/** 服务端关连接 / 发送失败 —— 上层据此重连重试，别直接甩给用户。 */
export class WsClosedError extends Error {
  constructor(message = 'WebSocket 连接已断开') {
    super(message);
    this.name = 'WsClosedError';
  }
}

/**
 * 网关在 **WS 握手**阶段就回了 401 / 403 —— 十有八九是这台 NAS 开了「访问码」。
 *
 */
export class AccessCodeRequiredError extends Error {
  constructor(message = '网关要求先输入访问码', status = 0) {
    super(message);
    this.name = 'AccessCodeRequiredError';
    this.status = status;
  }
}

/** 造一个带掩码的客户端帧（客户端发出去的帧**必须**加掩码）。 */
export function encodeFrame(opcode, payload, fin = true, maskKey = crypto.randomBytes(4)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ maskKey[i % 4];
  return Buffer.concat([header, maskKey, masked]);
}

/**
 * 解一帧。
 * @returns {null|{fin:boolean, opcode:number, payload:Buffer, size:number}} `null` = 数据还不够
 */
export function decodeFrame(buffer) {
  if (!buffer || buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let len = buffer[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buffer.length < 4) return null;
    len = buffer.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('帧太大');
    len = Number(big);
    offset = 10;
  }
  let maskKey = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + len) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + len));
  if (maskKey) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
  return { fin, opcode, payload, size: offset + len };
}

/** 握手里的 `Sec-WebSocket-Accept`：base64(sha1(key + 固定 GUID))。 */
export function acceptKey(clientKey) {
  return crypto.createHash('sha1').update(clientKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

/** 造握手请求（导出给测试断言 Header 里有 Cookie）。 */
export function handshakeRequest({ path, host, port, key, cookie }) {
  const hostHeader = defaultPort(port) ? host : `${host}:${port}`;
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${hostHeader}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ];
  if (cookie) lines.push(`Cookie: ${cookie}`);
  return lines.join('\r\n') + '\r\n\r\n';
}

function defaultPort(port) {
  return port === 443 || port === 80;
}

/** 解析握手响应头（返回 {status, headers}）；数据不全返回 null。 */
export function parseHandshakeResponse(text) {
  const end = text.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const head = text.slice(0, end).split('\r\n');
  const statusLine = head.shift() || '';
  const status = Number(statusLine.split(' ')[1] || 0);
  const headers = {};
  for (const line of head) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return { status, headers, headLength: end + 4 };
}

/**
 * 一条到飞牛的 WS RPC 连接。
 * @param {object} options
 */
export class WsClient {
  constructor({ url, cookie = null, timeoutMs = 20000, onSelfSigned = null, dns = null }) {
    this.url = url;
    this.cookie = cookie;
    this.timeoutMs = timeoutMs;
    this.onSelfSigned = onSelfSigned;
    /** `DnsResolver`：握手建连用它解析（系统不通时走公共解析）。没注入就走 Node 默认解析。 */
    this.dns = dns;
    this.dnsRetried = false;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.handshakeDone = false;
    this.connected = false;
    this.closed = false;
    this.messages = [];
    this.waiters = [];
    this.fragments = [];
  }

  get isConnected() {
    return this.connected;
  }

  /** 本次握手要带的 Cookie：值或取值函数都接受（⛔ 不要缓存，访问码过后要换新的）。 */
  cookieValue() {
    try {
      const value = typeof this.cookie === 'function' ? this.cookie() : this.cookie;
      return String(value || '').trim() || null;
    } catch {
      return null;
    }
  }

  async connect() {
    if (this.connected) return;
    try {
      await this.open();
    } catch (error) {
      // 中继域名解析到了却连不上（GeoDNS 给了不可达的节点）：换一批地址再试一次
      if (!(await this.retryWithFreshDns(error))) throw error;
    }
  }

  /**
   * 建连失败时，若是中继域名且属于「连不上 / 超时」，强制重查一次解析再试一遍。
   * @returns {Promise<boolean>} 是否已经用新地址重试成功
   */
  async retryWithFreshDns(error) {
    if (this.dnsRetried) return false;
    if (!this.dns || typeof this.dns.refreshIfChanged !== 'function') return false;
    const host = hostOf(this.url);
    if (!host || !isRelayHost(host) || !isConnectFailure(error)) return false;
    let fresh;
    try {
      fresh = await this.dns.refreshIfChanged(host);
    } catch {
      /* 重查失败当没有新地址，按原失败路径报错 */
    }
    if (!Array.isArray(fresh) || !fresh.length) return false;
    this.dnsRetried = true;
    await this.open(fresh);
    return true;
  }

  /**
   * @param {string[]|null} [addresses] - 直接用这批地址建连（跳过解析）；TLS 的 SNI 仍是原域名
   */
  async open(addresses = null) {
    // 重试时要把上一次失败的收尾状态清掉，否则 write() 会因为 `closed` 直接吞掉帧
    this.closed = false;
    this.connected = false;
    this.handshakeDone = false;
    this.buffer = Buffer.alloc(0);
    const parsed = new URL(this.url);
    const secure = parsed.protocol === 'wss:';
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;
    const key = crypto.randomBytes(16).toString('base64');
    const request = handshakeRequest({
      path: (parsed.pathname || '/') + (parsed.search || ''),
      host: parsed.hostname,
      port,
      key,
      cookie: this.cookieValue(),
    });

    await new Promise((resolve, reject) => {
      const options = { host, port, servername: net.isIP(host) ? undefined : host };
      if (Array.isArray(addresses) && addresses.length) options.host = String(addresses[0]);
      if (this.dns && typeof this.dns.lookup === 'function' && !net.isIP(host)) options.lookup = this.dns.lookup.bind(this.dns);
      const socket = secure ? tls.connect({ ...options, rejectUnauthorized: false }) : net.connect(options);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        this.connected = false;
        try {
          socket.destroy();
        } catch {
          /* 已断 */
        }
        reject(err);
      };
      socket.once('error', (err) => fail(new WsClosedError(`连不上 ${host}:${port}（${err.code || err.message}）`)));
      socket.setTimeout(this.timeoutMs, () => fail(new WsClosedError(`连接 ${host}:${port} 超时`)));
      socket.once(secure ? 'secureConnect' : 'connect', async () => {
        if (secure && this.onSelfSigned) {
          const cert = socket.getPeerCertificate();
          const authorized = socket.authorized;
          if (!authorized && !cert?.raw) return fail(new WsClosedError('服务器没有提供证书'));
          if (!authorized) {
            let ok;
            try {
              ok = await this.onSelfSigned(host, {
                subject: cert.subject || {},
                subjectText: formatSubject(cert.subject || {}),
                fingerprint256: cert.fingerprint256 || '',
                raw: cert.raw,
              });
            } catch (e) {
              return fail(new WsClosedError(`证书确认失败：${e.message}`));
            }
            if (!ok) return fail(new WsClosedError('证书未被信任'));
          }
        }
        socket.write(request);
      });
      socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.handshakeDone) {
          const parsedHead = parseHandshakeResponse(this.buffer.toString('latin1'));
          if (!parsedHead) return;
          this.buffer = this.buffer.subarray(parsedHead.headLength);
          if (parsedHead.status === 401 || parsedHead.status === 403) {
            return fail(new AccessCodeRequiredError(`网关要求先输入访问码（HTTP ${parsedHead.status}）`, parsedHead.status));
          }
          if (parsedHead.status !== 101) {
            return fail(new WsClosedError(`握手被拒（HTTP ${parsedHead.status}）`));
          }
          if (parsedHead.headers['sec-websocket-accept'] !== acceptKey(key)) {
            return fail(new WsClosedError('握手校验失败（Sec-WebSocket-Accept 不匹配）'));
          }
          this.handshakeDone = true;
          this.connected = true;
          socket.setTimeout(0);
          settled = true;
          resolve();
          this.drain();
          return;
        }
        this.drain();
      });
      socket.on('close', () => {
        this.connected = false;
        this.closed = true;
        const err = new WsClosedError();
        for (const waiter of this.waiters.splice(0)) waiter.reject(err);
      });
      this.socket = socket;
    });
  }

  drain() {
    while (this.buffer.length) {
      let frame;
      try {
        frame = decodeFrame(this.buffer);
      } catch (e) {
        this.close();
        const err = new WsClosedError(`帧解析失败：${e.message}`);
        for (const waiter of this.waiters.splice(0)) waiter.reject(err);
        return;
      }
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.size);
      if (frame.opcode === OPCODE.PING) {
        this.write(encodeFrame(OPCODE.PONG, frame.payload));
        continue;
      }
      if (frame.opcode === OPCODE.PONG) continue;
      if (frame.opcode === OPCODE.CLOSE) {
        this.connected = false;
        const err = new WsClosedError();
        for (const waiter of this.waiters.splice(0)) waiter.reject(err);
        this.close();
        return;
      }
      if (frame.opcode === OPCODE.CONT) {
        this.fragments.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          this.push(full.toString('utf8'));
        }
        continue;
      }
      if (!frame.fin) {
        this.fragments = [frame.payload];
        continue;
      }
      this.push(frame.payload.toString('utf8'));
    }
  }

  push(text) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(text);
    else this.messages.push(text);
  }

  next(timeoutMs = this.timeoutMs) {
    if (this.messages.length) return Promise.resolve(this.messages.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve: null, reject: null };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new WsClosedError(`服务器 ${Math.round(timeoutMs / 1000)} 秒没有响应`));
      }, timeoutMs);
      waiter.resolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      waiter.reject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push(waiter);
    });
  }

  /** 发出去不管回包（心跳用）。回包会进队列，被 `call` 按 reqid 丢掉。 */
  send(text) {
    return this.write(encodeFrame(OPCODE.TEXT, text));
  }

  write(frame) {
    if (!this.socket || this.closed) return false;
    try {
      this.socket.write(frame);
      return true;
    } catch {
      this.connected = false;
      return false;
    }
  }

  /** 发一条请求并按 reqid 等回包（顺序发、顺序收）。 */
  async call(text, expectReqId) {
    if (!this.connected || !this.send(text)) throw new WsClosedError();
    for (;;) {
      const raw = await this.next();
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      if (String(parsed.reqid) === String(expectReqId)) return parsed;
    }
  }

  close() {
    this.closed = true;
    this.connected = false;
    try {
      this.socket?.end();
      this.socket?.destroy();
    } catch {
      /* 已断 */
    }
    this.socket = null;
    const err = new WsClosedError();
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
  }
}

/** 地址里的主机名（去掉 IPv6 方括号、转小写）；坏地址返回空串。 */
function hostOf(url) {
  try {
    return new URL(String(url ?? '')).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

/** 证书 subject 拼成 `CN=fnOS,O=fnOS` 形式（TOFU 判定用字符串，不依赖顺序）。 */
export function formatSubject(subject) {
  const keys = ['CN', 'O', 'OU', 'C', 'L', 'ST', 'emailAddress'];
  return keys.filter((k) => subject?.[k]).map((k) => `${k}=${subject[k]}`).join(',');
}
