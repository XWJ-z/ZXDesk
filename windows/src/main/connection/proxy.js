/**
 * ZXDesk工作台 Windows 客户端
 * 文件：proxy.js
 * 职责：本机 HTTP 代理（只绑回环），让 Chromium 用我们解析出来的地址
 *
 * ⚠️ Chromium 的解析走系统 DNS，客户端改不了；系统解析不了 `*.fnos.net` 时页面永远打不开。
 * 唯一能「把页面也接到我们解析的 IP 上」的办法，就是起一个本机代理再让分区走它。
 * ⛔ 只绑 `127.0.0.1`：绑 `0.0.0.0` 等于给同一个网络里的所有人开一个开放代理。
 */

import net from 'node:net';

export const PROXY_HOST = '127.0.0.1';

/** 连接与空闲上限：够慢速网络建连，又不至于把半死连接攒起来。 */
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_CONNECTIONS = 64;
/** 头部上限，挡住把无限长的一行当请求发过来的情况。 */
const MAX_HEAD = 32 * 1024;

export class LocalProxy {
  /**
   * @param {object} options
   * @param {Function} options.resolveList - `(host) => Promise<string[]>`
   * @param {Function} [options.log] - 一行日志（⛔ 不记路径与查询串）
   */
  constructor(options = {}) {
    this.resolveList = options.resolveList;
    this.log = options.log || (() => {});
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.server = null;
    this.port = 0;
    this.live = new Set();
  }

  get running() {
    return Boolean(this.server) && this.port > 0;
  }

  /** 起代理，返回系统分配的端口；起不来说明端口被占 / 权限问题，由上层静默降级。 */
  async start() {
    if (this.server) return this.port;
    const server = net.createServer((client) => this.accept(client));
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, PROXY_HOST);
    });
    server.on('error', (error) => this.log(`代理监听出错：${error.message}`));
    this.server = server;
    const address = server.address();
    this.port = address && typeof address === 'object' ? address.port : 0;
    this.log(`代理监听 ${PROXY_HOST}:${this.port}`);
    return this.port;
  }

  /** 停服务：关监听、断掉所有存活连接、释放端口。可以重复调用。 */
  stop() {
    const server = this.server;
    this.server = null;
    this.port = 0;
    for (const socket of this.live) {
      try {
        socket.destroy();
      } catch {
        /* 已断 */
      }
    }
    this.live.clear();
    try {
      server?.close();
    } catch {
      /* 已关 */
    }
  }

  accept(client) {
    if (this.live.size >= this.maxConnections) {
      respond(client, '502 Bad Gateway');
      return;
    }
    this.live.add(client);
    client.setTimeout(this.idleTimeoutMs);
    client.on('error', () => {});
    client.once('close', () => this.live.delete(client));
    this.readHead(client)
      .then((head) => (head ? this.route(client, head) : null))
      .catch(() => respond(client, '400 Bad Request'));
  }

  /** 读到空行为止；超上限 / 提前断开返回 `null`。 */
  readHead(client) {
    return new Promise((resolve) => {
      let buffer = Buffer.alloc(0);
      const done = (value) => {
        client.removeListener('data', onData);
        client.removeListener('error', onError);
        client.removeListener('close', onClose);
        resolve(value);
      };
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) {
          if (buffer.length > MAX_HEAD) done(null);
          return;
        }
        client.pause();
        done({ head: buffer.subarray(0, end).toString('latin1'), rest: buffer.subarray(end + 4) });
      };
      const onError = () => done(null);
      const onClose = () => done(null);
      client.on('data', onData);
      client.on('error', onError);
      client.on('close', onClose);
    });
  }

  route(client, { head, rest }) {
    const requestLine = String(head).split('\r\n')[0].trim();
    const parts = requestLine.split(/\s+/);
    if (parts.length < 3) {
      respond(client, '400 Bad Request');
      return null;
    }
    const method = parts[0];
    const target = parts[1];
    if (method.toUpperCase() === 'CONNECT') return this.tunnel(client, rest, target);
    return this.forward(client, { head, rest, method, target });
  }

  /** `CONNECT host:port`：建一条裸隧道，之后双向照抄字节。 */
  async tunnel(client, rest, target) {
    const split = splitTarget(target);
    const upstream = split ? await this.connect(split.host, split.port) : null;
    if (!upstream) {
      respond(client, '502 Bad Gateway');
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n', () => {
      if (rest && rest.length) upstream.write(rest);
      client.resume();
      client.pipe(upstream);
      upstream.pipe(client);
      // ⚠️ 任何一端断开都要把另一端一起收掉：只靠 pipe 的话，
      // 浏览器关掉连接后到目标那条 socket 会一直挂着（积压 + 服务器侧连接泄漏）。
      const teardown = () => {
        destroyQuietly(upstream);
        destroyQuietly(client);
      };
      client.once('close', teardown);
      upstream.once('close', teardown);
    });
  }

  /** 普通请求：把绝对 URI 改写成 origin-form 再转发，响应原样回写。 */
  async forward(client, { head, rest, method, target }) {
    let url;
    try {
      url = new URL(target);
    } catch {
      respond(client, '400 Bad Request');
      return;
    }
    const port = url.port ? Number(url.port) : 80;
    const upstream = await this.connect(url.hostname, port);
    if (!upstream) {
      respond(client, '502 Bad Gateway');
      return;
    }
    const path = `${url.pathname || '/'}${url.search || ''}`;
    const lines = String(head).split('\r\n').slice(1);
    const kept = [];
    for (const line of lines) {
      const lower = line.toLowerCase();
      // 逐跳头不能往下游带；连接语义统一收成 close，收完这一轮就断
      if (!line.trim()) continue;
      if (lower.startsWith('proxy-connection:') || lower.startsWith('connection:')) continue;
      kept.push(line);
    }
    const rewritten = `${method} ${path} HTTP/1.1\r\n${kept.join('\r\n')}\r\nConnection: close\r\n\r\n`;
    upstream.write(rewritten);
    if (rest && rest.length) upstream.write(rest);
    client.resume();
    upstream.pipe(client);
    upstream.once('close', () => {
      try {
        client.end();
      } catch {
        /* 已断 */
      }
    });
    // 同一件事：浏览器先断时，别把上游留着
    client.once('close', () => destroyQuietly(upstream));
  }

  /** 解析后逐 IP 试连 —— GeoDNS 常给一串，第一个不通不代表都不可达。 */
  async connect(host, port) {
    let ips;
    try {
      ips = await this.resolveList(host);
    } catch (error) {
      this.log(`解析失败 ${host}:${port}${error && error.code ? `（${error.code}）` : ''}`);
      return null;
    }
    if (!Array.isArray(ips) || !ips.length) {
      this.log(`解析失败 ${host}:${port}`);
      return null;
    }
    for (const ip of ips) {
      const socket = await connectOne(ip, port, this.connectTimeoutMs);
      if (socket) {
        this.log(`已连接 ${host}:${port}`);
        return socket;
      }
    }
    this.log(`连不上 ${host}:${port}`);
    return null;
  }
}

function connectOne(ip, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      socket.setTimeout(0);
      if (ok) {
        socket.on('error', () => {});
        resolve(socket);
      } else {
        try {
          socket.destroy();
        } catch {
          /* 已断 */
        }
        resolve(null);
      }
    };
    const onConnect = () => finish(true);
    const onError = () => finish(false);
    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

function splitTarget(target) {
  const text = String(target ?? '').trim();
  if (!text) return null;
  const idx = text.lastIndexOf(':');
  if (idx <= 0) return { host: text.replace(/^\[|\]$/g, ''), port: 443 };
  const host = text.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(text.slice(idx + 1));
  if (!host) return null;
  return { host, port: Number.isFinite(port) && port > 0 ? port : 443 };
}

function destroyQuietly(socket) {
  try {
    socket.destroy();
  } catch {
    /* 已断 */
  }
}

function respond(client, status) {
  try {
    client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  } catch {
    try {
      client.destroy();
    } catch {
      /* 已断 */
    }
  }
}
