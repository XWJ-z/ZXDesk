/**
 * 域名解析兜底：DoH 三态、先系统后 DoH、中继连不上时的强制重查。
 *
 * 现场：系统解析不了 `*.fnos.net` 时，登录与页面整条链路都进不去，界面只会说「检查网络」。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DOH_RESULT, dohLookup, parseDohIps } from '../src/main/connection/doh.js';
import { createResilientFetch, looksLikeNetworkError } from '../src/main/connection/node-fetch.js';
import { DnsResolver, isIpLiteral, isRelayHost } from '../src/main/connection/resolver.js';

const dnsJson = (answers) => ({ Status: 0, Answer: answers });

const answer = (type, data) => ({ name: 'my-nas.fnos.net', type, TTL: 60, data });

/** 依 URL 里的 type 参数回不同记录；未命中的端点回 5xx（= 路通但没数据）。 */
function fakeFetch({ a = [], aaaa = [], fail = [] } = {}) {
  return async (url) => {
    const text = String(url);
    if (fail.some((part) => text.includes(part))) throw Object.assign(new Error('network'), { code: 'ENETUNREACH' });
    const type = text.includes('type=AAAA') ? 28 : 1;
    const rows = type === 28 ? aaaa : a;
    return { ok: true, text: async () => JSON.stringify(dnsJson(rows.map((ip) => answer(type, ip)))) };
  };
}

// ---------------------------------------------------------------- DoH 本身

test('只取指定类型的记录：A 查询不会拿回 AAAA 地址', () => {
  const body = JSON.stringify(dnsJson([answer(1, '203.0.113.7'), answer(28, '2001:db8::7')]));
  assert.deepEqual(parseDohIps(body, 1), ['203.0.113.7']);
  assert.deepEqual(parseDohIps(body, 28), ['2001:db8::7']);
});

test('坏 JSON / 缺 Answer 一律当没有记录', () => {
  assert.deepEqual(parseDohIps('不是 JSON', 1), []);
  assert.deepEqual(parseDohIps(JSON.stringify({ Status: 0 }), 1), []);
  assert.deepEqual(parseDohIps('', 1), []);
});

test('A 没记录、AAAA 有：仍然算查到', async () => {
  const result = await dohLookup('my-nas.fnos.net', { fetchImpl: fakeFetch({ aaaa: ['2001:db8::7'] }) });
  assert.equal(result.kind, DOH_RESULT.FOUND);
  assert.deepEqual(result.ips, ['2001:db8::7']);
});

test('第一个端点不通 ⇒ 换下一个（端点顺序就是兜底顺序）', async () => {
  const fetchImpl = async (url) => {
    if (String(url).startsWith('https://223.5.5.5')) throw new Error('blocked');
    return { ok: true, text: async () => JSON.stringify(dnsJson([answer(1, '198.51.100.9')])) };
  };
  const result = await dohLookup('my-nas.fnos.net', { fetchImpl });
  assert.equal(result.kind, DOH_RESULT.FOUND);
  assert.deepEqual(result.ips, ['198.51.100.9']);
});

test('所有端点都不通 ⇒ unreachable（不是 no-record）', async () => {
  const result = await dohLookup('my-nas.fnos.net', { fetchImpl: fakeFetch({ fail: ['223.5.5.5', '1.12.12.12', 'alidns'] }) });
  assert.equal(result.kind, DOH_RESULT.UNREACHABLE);
});

test('端点回 4xx / 5xx ⇒ 算路通但没有记录', async () => {
  const result = await dohLookup('my-nas.fnos.net', { fetchImpl: async () => ({ ok: false, status: 403, text: async () => '' }) });
  assert.equal(result.kind, DOH_RESULT.NO_RECORD);
});

test('空域名 / 没有 fetch ⇒ unreachable，不发请求', async () => {
  let called = 0;
  const result = await dohLookup('', {
    fetchImpl: async () => {
      called += 1;
      return { ok: true, text: async () => '' };
    },
  });
  assert.equal(result.kind, DOH_RESULT.UNREACHABLE);
  assert.equal(called, 0);
});

// ---------------------------------------------------------------- 解析器

test('系统解析有结果就不问 DoH（⛔ 不白花两个往返）', async () => {
  let dohCalls = 0;
  const resolver = new DnsResolver({
    systemLookup: async () => ['192.0.2.10'],
    doh: async () => {
      dohCalls += 1;
      return { kind: DOH_RESULT.FOUND, ips: ['198.51.100.9'] };
    },
  });
  assert.deepEqual(await resolver.resolveList('my-nas.fnos.net'), ['192.0.2.10']);
  assert.equal(dohCalls, 0);
});

test('系统解析不通 ⇒ 改走 DoH，并记下「绕过了系统解析」', async () => {
  let fallback = 0;
  const resolver = new DnsResolver({
    systemLookup: async () => {
      throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    },
    doh: async () => ({ kind: DOH_RESULT.FOUND, ips: ['198.51.100.9'] }),
    onFallback: () => {
      fallback += 1;
    },
  });
  assert.deepEqual(await resolver.resolveList('my-nas.fnos.net'), ['198.51.100.9']);
  assert.equal(fallback, 1, '要通知一次，页面才知道该挂代理');
  assert.equal(resolver.bypassedRecently(), true);
});

test('系统与 DoH 都查不到 ⇒ 抛 dns_failed（带上原始异常）', async () => {
  const resolver = new DnsResolver({
    systemLookup: async () => {
      throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    },
    doh: async () => ({ kind: DOH_RESULT.NO_RECORD }),
  });
  await assert.rejects(
    () => resolver.resolveList('my-nas.fnos.net'),
    (error) => error.code === 'dns_failed' && error.cause instanceof Error,
  );
  assert.equal(resolver.bypassedRecently(), false, '没查到不能算「绕过」');
});

test('IP 字面量不过解析、也不问 DoH', async () => {
  let dohCalls = 0;
  const resolver = new DnsResolver({
    systemLookup: async () => {
      throw new Error('不该走到这里');
    },
    doh: async () => {
      dohCalls += 1;
      return { kind: DOH_RESULT.FOUND, ips: [] };
    },
  });
  assert.deepEqual(await resolver.resolveList('192.0.2.10'), ['192.0.2.10']);
  assert.deepEqual(await resolver.resolveList('2001:db8::7'), ['2001:db8::7']);
  assert.equal(dohCalls, 0);
  assert.equal(isIpLiteral('my-nas.fnos.net'), false);
});

test('同一域名并发解析只查一次', async () => {
  let calls = 0;
  const resolver = new DnsResolver({
    systemLookup: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return ['192.0.2.10'];
    },
    doh: async () => ({ kind: DOH_RESULT.FOUND, ips: [] }),
  });
  const [first, second] = await Promise.all([resolver.resolveList('my-nas.fnos.net'), resolver.resolveList('my-nas.fnos.net')]);
  assert.deepEqual(first, ['192.0.2.10']);
  assert.deepEqual(second, ['192.0.2.10']);
  assert.equal(calls, 1);
});

test('强制重查跳过系统解析：地址变了就返回新地址', async () => {
  const resolver = new DnsResolver({
    systemLookup: async () => ['203.0.113.7'],
    // ⚠️ 若重查还走系统解析，这里永远是 null —— 兜底就形同虚设
    doh: async () => ({ kind: DOH_RESULT.FOUND, ips: ['198.51.100.9'] }),
  });
  await resolver.resolveList('my-nas.fnos.net');
  assert.deepEqual(await resolver.refreshIfChanged('my-nas.fnos.net'), ['198.51.100.9']);
});

test('强制重查还是同一批地址 ⇒ 返回 null（重试没有意义）', async () => {
  const resolver = new DnsResolver({
    systemLookup: async () => ['203.0.113.7'],
    doh: async () => ({ kind: DOH_RESULT.FOUND, ips: ['203.0.113.7'] }),
  });
  await resolver.resolveList('my-nas.fnos.net');
  assert.equal(await resolver.refreshIfChanged('my-nas.fnos.net'), null);
});

test('lookup 兼容 Node 回调：all=true 回数组，否则回第一个地址', async () => {
  const resolver = new DnsResolver({
    systemLookup: async () => ['192.0.2.10', '2001:db8::7'],
    doh: async () => ({ kind: DOH_RESULT.FOUND, ips: [] }),
  });
  const all = await new Promise((resolve, reject) => {
    resolver.lookup('my-nas.fnos.net', { all: true }, (error, list) => (error ? reject(error) : resolve(list)));
  });
  assert.equal(all.length, 2);
  assert.equal(all[0].address, '192.0.2.10');
  assert.equal(all[1].family, 6);

  const one = await new Promise((resolve, reject) => {
    resolver.lookup('my-nas.fnos.net', {}, (error, address, family) => (error ? reject(error) : resolve({ address, family })));
  });
  assert.equal(one.address, '192.0.2.10');
  assert.equal(one.family, 4);
});

test('中继域名判定', () => {
  assert.equal(isRelayHost('my-nas.fnos.net'), true);
  assert.equal(isRelayHost('FNOS.NET'), true);
  assert.equal(isRelayHost('my-nas.example.com'), false);
  assert.equal(isRelayHost('notfnos.net'), false);
});

// ---------------------------------------------------------------- net.fetch 兜底

test('网络类失败才值得换通道：解析 / 建连 / 超时算，4xx 不算', () => {
  assert.equal(looksLikeNetworkError(Object.assign(new Error('x'), { code: 'ENOTFOUND' })), true);
  assert.equal(looksLikeNetworkError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), true);
  assert.equal(looksLikeNetworkError(new TypeError('fetch failed')), true);
  assert.equal(looksLikeNetworkError(new Error('HTTP 500')), false);
  // 包装过的也算（undici 会把真原因挂在 cause 上）
  const wrapped = new Error('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) });
  assert.equal(looksLikeNetworkError(wrapped), true);
});

test('兜底只在「有解析器 + http 地址 + 网络类失败」时发生', async () => {
  let calls = 0;
  const dns = { lookup: () => {} };
  const failing = createResilientFetch({
    netFetch: async () => {
      calls += 1;
      throw Object.assign(new Error('fetch failed'), { code: 'ENOTFOUND' });
    },
    dns,
    log: () => {},
  });
  // 非 http 地址：原样抛，不发第二条请求
  await assert.rejects(() => failing('file:///x'), /fetch failed/);
  assert.equal(calls, 1);

  // 没有解析器：原样抛
  const noDns = createResilientFetch({ netFetch: async () => { throw new Error('fetch failed'); } });
  await assert.rejects(() => noDns('https://5ddd.com/api/v1/fn/con'), /fetch failed/);

  // 不是网络类失败：原样抛
  const httpError = createResilientFetch({
    netFetch: async () => {
      throw new Error('HTTP 503');
    },
    dns,
  });
  await assert.rejects(() => httpError('https://5ddd.com/api/v1/fn/con'), /HTTP 503/);
});

test('网络正常时兜底不参与（原响应原样返回）', async () => {
  const expected = { ok: true, status: 200 };
  const fetchImpl = createResilientFetch({
    netFetch: async () => expected,
    dns: { lookup: () => {} },
  });
  assert.equal(await fetchImpl('https://5ddd.com/api/v1/fn/con'), expected);
});
