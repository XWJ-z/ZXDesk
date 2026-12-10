/**
 * ZXDesk工作台 Windows 客户端
 * 文件：node-fetch.js
 * 职责：`net.fetch` 走不通时的本机解析请求（FNID 解析这类「只差解析」的调用）
 *
 * ⚠️ `net.fetch` 用的是 Chromium 的解析，客户端改不了。系统 DNS 解析不了 `5ddd.com` 时，
 * 「FNID 找不到设备」其实是解析不通 —— 这里用 Node 的 `https.request` ＋ 我们的解析器重发一次。
 * ⛔ 只在网络类错误上兜底：4xx / 5xx 是服务端的答案，换个通道重发没有意义。
 */

/**
 * ⚠️ `node:http` 用**动态** import：测试进程只要静态 import 它，收尾就会抛
 * `WebAssembly.instantiate(): Out of memory`（与用例无关，空文件也这样）。
 * 生产路径不受影响 —— 只有真的走到兜底才加载。
 */

/** 网络类失败：解析不了 / 连不上 / 超时。这类换通道重试一次是值得的。 */
export function looksLikeNetworkError(error) {
  let current = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const code = String(current.code || '');
    if (/^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) {
      return true;
    }
    if (/fetch failed|network|connect/i.test(String(current.message || ''))) return true;
    current = current.cause;
  }
  return false;
}

function setCookieList(raw) {
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

/** 发一条 HTTP(S) 请求，解析走 [dns]（系统不通时它自己会改问公共 DoH）。
 *  @param {object} [init] - 只要 `method` / `headers` / `body`
 *  @returns {Promise<{ok:boolean, status:number, text:Function, headers:object}>} */
export async function nodeFetch(url, init = {}, dns = null, timeoutMs = 15_000) {
  const parsed = new URL(String(url));
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`不支持的协议：${parsed.protocol}`);
  const secure = parsed.protocol === 'https:';
  const transport = await import(secure ? 'node:https' : 'node:http');
  return new Promise((resolve, reject) => {
    const body = init.body == null ? null : Buffer.from(String(init.body), 'utf8');
    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) {
      if (value != null) headers[key] = String(value);
    }
    if (body) headers['Content-Length'] = String(body.length);

    const options = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (secure ? 443 : 80),
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: String(init.method || 'GET').toUpperCase(),
      headers,
    };
    if (secure) options.servername = parsed.hostname;
    if (dns && typeof dns.lookup === 'function' && !/^[\d.]+$|:/.test(parsed.hostname)) {
      options.lookup = dns.lookup.bind(dns);
    }

    const request = transport.request(options, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const status = Number(response.statusCode || 0);
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: {
            get: (name) => response.headers[String(name).toLowerCase()] ?? null,
            getSetCookie: () => setCookieList(response.headers['set-cookie']),
          },
          text: async () => Buffer.concat(chunks).toString('utf8'),
        });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(timeoutMs, () => {
      const error = new Error('请求超时');
      error.code = 'ETIMEDOUT';
      request.destroy(error);
    });
    if (body) request.write(body);
    request.end();
  });
}

/** 先走 `net.fetch`，网络类失败才用本机解析重发一次。
 *  @param {Function} options.netFetch - `(input, init) => Promise<Response>`
 *  @param {object} [options.dns] - `DnsResolver` */

export function createResilientFetch({ netFetch, dns = null, log = () => {} }) {
  return async (input, init) => {
    try {
      return await netFetch(input, init);
    } catch (error) {
      const target = typeof input === 'string' ? input : String(input?.url || '');
      if (!dns || !/^https?:\/\//i.test(target) || !looksLikeNetworkError(error)) throw error;
      log(`网络请求失败（${error.code || error.message}），改用本机解析重试`);
      return nodeFetch(target, init, dns);
    }
  };
}
