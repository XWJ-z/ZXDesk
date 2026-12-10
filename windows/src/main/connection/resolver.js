/**
 * ZXDesk工作台 Windows 客户端
 * 文件：resolver.js
 * 职责：先系统、后 DoH 的域名解析器（WS 握手与页面代理共用一份）
 *
 * ⚠️ 中继域名（`*.fnos.net`）是 GeoDNS，且系统解析这条路在部分网络下不可用：
 * 解析不了就整条链路都进不去，而界面只会说「检查网络」，用户没办法自己救。
 * 所以系统解析不通时改问公共 DoH，并把「这次绕过了系统解析」记下来 ——
 * 页面走的是 Chromium 自己的解析，同一台电脑同样解析不了，首屏要据此先挂本机代理。
 *
 * ⛔ 只在系统解析**真的失败**时才问 DoH：系统有结果还去问，等于每次连接白花两个往返。
 */

import dns from 'node:dns/promises';

import { DOH_RESULT, dohLookup } from './doh.js';

/** 成功缓存时长，贴合中继 TTL。 */
export const OK_TTL_MS = 60_000;
/** 失败缓存时长：只防抖，不拦人重试。 */
export const FAIL_TTL_MS = 5_000;
/** 「系统解析被绕过」的有效期：只用于首屏那一次判断。 */
export const BYPASS_WINDOW_MS = 5 * 60_000;

/** IP 字面量本来就不过解析（⛔ 别为它去问 DoH）。 */
export function isIpLiteral(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (text.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(text);
}

/** 飞牛中继域名：`<fnid>.fnos.net`。 */
export function isRelayHost(host) {
  const name = String(host ?? '').toLowerCase();
  return name === 'fnos.net' || name.endsWith('.fnos.net');
}

/** 建连类失败（连不上 / 超时 / 不可达）—— 这类才值得换一批地址重试。 */
export function isConnectFailure(error) {
  let current = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const code = String(current.code || '');
    if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|EPIPE)$/.test(code)) return true;
    current = current.cause;
  }
  return false;
}

/** 系统解析的结果（`[{address, family}]`）收成地址字符串；注入点单测可换。 */
export async function systemLookup(name) {
  const list = await dns.lookup(name, { all: true });
  return (Array.isArray(list) ? list : [list]).map((row) => String(row && row.address ? row.address : row)).filter(Boolean);
}

function familyOf(address) {
  return String(address).includes(':') ? 6 : 4;
}

/** 一条解析结论：要么一批地址，要么一个待抛的异常；`expiresAt` 到了就重查。 */
class Entry {
  constructor(ips, error, expiresAt) {
    this.ips = ips;
    this.error = error;
    this.expiresAt = expiresAt;
  }
}

export class DnsResolver {
  /** @param {Function} [options.systemLookup] - `(name) => Promise<string[]>`
   *  @param {Function} [options.doh] - `(name) => Promise<{kind, ips}>`
   *  @param {Function} [options.onFallback] - 「系统不通、改走公共解析」时回调一次 */
  constructor(options = {}) {
    this.systemLookup = options.systemLookup || systemLookup;
    this.doh = options.doh || ((name) => dohLookup(name, { fetchImpl: options.fetchImpl }));
    this.now = options.now || Date.now;
    this.onFallback = options.onFallback || (() => {});
    this.okTtlMs = options.okTtlMs ?? OK_TTL_MS;
    this.failTtlMs = options.failTtlMs ?? FAIL_TTL_MS;
    this.cache = new Map();
    this.inflight = new Map();
    this.bypassedAt = 0;
  }

  /** 最近是否发生过「系统解析被绕过」（首屏据此决定要不要先挂本机代理）。 */
  bypassedRecently() {
    const at = this.bypassedAt;
    return at > 0 && this.now() - at <= BYPASS_WINDOW_MS;
  }

  /** 清缓存（换地址 / 用户点重试时用）。 */
  clear() {
    this.cache.clear();
    this.inflight.clear();
    this.bypassedAt = 0;
  }

  /**
   * 解析成一批地址；解析不了抛错（`code = 'dns_failed'`）。
   * @param {string} host
   * @returns {Promise<string[]>}
   */
  async resolveList(host) {
    const name = String(host ?? '').trim();
    if (!name) throw dnsFailure(name, '主机名为空');
    if (isIpLiteral(name)) return [name];

    const entry = this.cached(name);
    if (entry) return this.orThrow(entry);

    const running = this.inflight.get(name);
    if (running) return running;
    const task = this.resolve(name).then((result) => {
      this.cache.set(name, result);
      this.inflight.delete(name);
      return this.orThrow(result);
    }, (error) => {
      this.inflight.delete(name);
      this.cache.set(name, new Entry([], error, this.now() + this.failTtlMs));
      throw error;
    });
    this.inflight.set(name, task);
    return task;
  }

  /**
   * 连不上时强制重查一次，绕过成功缓存（直接问公共解析）。
   * @returns {Promise<string[]|null>} 有**不同**的地址才返回，否则 `null`
   */
  async refreshIfChanged(host) {
    const name = String(host ?? '').trim();
    if (!name || isIpLiteral(name)) return null;
    const previous = this.cache.get(name);
    const entry = await this.fromDoh(name, previous ? previous.error : null, false);
    this.cache.set(name, entry);
    if (entry.error) return null;
    const before = previous && previous.ips ? previous.ips : [];
    return sameList(entry.ips, before) ? null : entry.ips;
  }

  /** Node `dns.lookup` 兼容签名，可直接给 `net.connect` / `tls.connect` 的 `lookup` 选项。
   *  @param {object|Function} options - `all: true` 时回数组 */
  lookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : options || {};
    const done = typeof options === 'function' ? options : callback;
    if (typeof done !== 'function') return;
    this.resolveList(hostname).then(
      (ips) => {
        if (!ips.length) {
          done(dnsFailure(hostname, '没有可用地址'));
          return;
        }
        if (opts.all) {
          done(null, ips.map((address) => ({ address, family: familyOf(address) })));
          return;
        }
        done(null, ips[0], familyOf(ips[0]));
      },
      (error) => done(error),
    );
  }

  cached(name) {
    const entry = this.cache.get(name);
    if (!entry) return null;
    return entry.expiresAt > this.now() ? entry : null;
  }

  async resolve(name) {
    let systemError = null;
    let fromSystem = [];
    try {
      fromSystem = await this.systemLookup(name);
    } catch (e) {
      systemError = e;
    }
    if (Array.isArray(fromSystem) && fromSystem.length) {
      return new Entry(fromSystem.map(String), null, this.now() + this.okTtlMs);
    }
    return this.fromDoh(name, systemError, true);
  }

  async fromDoh(name, systemFailure, notify) {
    let result;
    try {
      result = await this.doh(name);
    } catch {
      result = { kind: DOH_RESULT.UNREACHABLE };
    }
    const kind = result && result.kind;
    const ips = kind === DOH_RESULT.FOUND && Array.isArray(result.ips) ? result.ips.map(String).filter(Boolean) : [];
    if (ips.length) {
      if (notify) {
        this.bypassedAt = this.now();
        this.onFallback(name);
      }
      return new Entry(ips, null, this.now() + this.okTtlMs);
    }
    // 中继没记录 / DoH 都到不了：都归到「解析不了」，由上层按人话给
    const failure = dnsFailure(name, '没有解析结果');
    if (systemFailure) failure.cause = systemFailure;
    return new Entry([], failure, this.now() + this.failTtlMs);
  }

  orThrow(entry) {
    if (entry.error) throw entry.error;
    return entry.ips;
  }
}

function sameList(a, b) {
  const left = (a || []).slice().sort();
  const right = (b || []).slice().sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function dnsFailure(name, reason) {
  const error = new Error(`解析不了 ${name}：${reason}`);
  error.code = 'dns_failed';
  return error;
}
