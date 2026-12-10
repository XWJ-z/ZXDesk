/**
 * ZXDesk工作台 Windows 客户端
 * 文件：doh.js
 * 职责：公共 DoH（JSON 接口）查询 —— 系统解析不通时的那条备用解析
 *
 * 只做一件事：问「这个域名有哪些地址」，三种结论分开给（⛔ 不合并成「没查到」）：
 * `found`（查到了）、`no-record`（解析服务通了但没有这个记录）、`unreachable`（一个解析服务都没通）。
 * 上层据此决定「换个网络」还是「这个域名确实不存在」。
 */

/** 两个 IP 端点按顺序试，先通先算；域名端点放最后（系统 DNS 全挂时它也解析不了，只作补充）。 */
export const DOH_ENDPOINTS = ['https://223.5.5.5/resolve', 'https://1.12.12.12/resolve', 'https://dns.alidns.com/resolve'];

/** `application/dns-json` 的 `type` 值：A = 1，AAAA = 28。 */
export const DOH_TYPE = Object.freeze({ A: 1, AAAA: 28 });

/** 单个端点的等待上限。 */
export const DOH_TIMEOUT_MS = 1500;
/** 一整轮（A ＋ AAAA × 全部端点）的总预算，超了按已有结果收尾。 */
export const DOH_BUDGET_MS = 3000;

export const DOH_RESULT = Object.freeze({ FOUND: 'found', NO_RECORD: 'no-record', UNREACHABLE: 'unreachable' });

/** 从 DoH 的 JSON 里挑出指定类型的记录（`Answer[].data`）。坏 JSON / 缺字段一律当没有。 */
export function parseDohIps(body, typeCode) {
  let root;
  try {
    root = JSON.parse(String(body ?? ''));
  } catch {
    return [];
  }
  const answers = root && typeof root === 'object' && Array.isArray(root.Answer) ? root.Answer : [];
  const out = [];
  for (const row of answers) {
    if (!row || typeof row !== 'object') continue;
    if (Number(row.type) !== Number(typeCode)) continue;
    const data = typeof row.data === 'string' ? row.data.trim() : '';
    if (data) out.push(data);
  }
  return out;
}

/** 查一次 [host]：先 A，没有结果再 AAAA。
 *  @param {object} [options] - `fetchImpl` / `now` / `endpoints` / `timeoutMs` / `budgetMs`
 *  @returns {Promise<{kind:string, ips?:string[]}>} 三态之一，见 `DOH_RESULT` */
export async function dohLookup(host, options = {}) {
  const name = String(host ?? '').trim();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const endpoints = options.endpoints || DOH_ENDPOINTS;
  const timeoutMs = options.timeoutMs ?? DOH_TIMEOUT_MS;
  const budgetMs = options.budgetMs ?? DOH_BUDGET_MS;
  if (!name || typeof fetchImpl !== 'function') return { kind: DOH_RESULT.UNREACHABLE };

  const deadline = now() + budgetMs;
  let reachable = false;
  for (const [typeCode, typeName] of [
    [DOH_TYPE.A, 'A'],
    [DOH_TYPE.AAAA, 'AAAA'],
  ]) {
    for (const base of endpoints) {
      // 总预算快用完时不能让最后一个端点还按整份超时去等
      const remaining = deadline - now();
      if (remaining <= 0) return conclude(reachable);
      const result = await query({ base, name, typeCode, typeName, fetchImpl, timeoutMs: Math.min(timeoutMs, remaining) });
      if (result.kind === DOH_RESULT.FOUND) return result;
      if (result.kind === DOH_RESULT.NO_RECORD) reachable = true;
    }
  }
  return conclude(reachable);
}

function conclude(reachable) {
  return { kind: reachable ? DOH_RESULT.NO_RECORD : DOH_RESULT.UNREACHABLE };
}

/**
 * 打一个端点。**任何** HTTP 响应都算「网络可达」—— 4xx / 5xx 也证明路是通的。
 * @returns {Promise<{kind:string, ips?:string[]}>}
 */
async function query({ base, name, typeCode, typeName, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${base}?name=${encodeURIComponent(name)}&type=${typeName}`, {
      method: 'GET',
      headers: { accept: 'application/dns-json' },
      signal: controller.signal,
    });
    if (!response || !response.ok) return { kind: DOH_RESULT.NO_RECORD };
    const ips = parseDohIps(await response.text(), typeCode);
    return ips.length ? { kind: DOH_RESULT.FOUND, ips } : { kind: DOH_RESULT.NO_RECORD };
  } catch {
    // 端点不通（超时 / 被拦 / 证书不对）：交给下一个端点
    return { kind: DOH_RESULT.UNREACHABLE };
  } finally {
    clearTimeout(timer);
  }
}
