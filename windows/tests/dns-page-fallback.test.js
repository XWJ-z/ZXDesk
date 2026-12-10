/**
 * 页面解析兜底：本机代理（真 socket）、会话代理桥、打不开页面时的处置。
 *
 * 现场：中继域名的系统解析不了，页面一屏只留「页面没有加载出来」；
 * 地址上没有 ZXDesk 时页面正文只有 `Not Found`，用户不知道是应用没起来。
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';

import { SessionProxy } from '../src/main/browser/proxy.js';
import { GATEWAY_PAGE, classifyGatewayBody, classifyProbeResult, isNotFoundPage } from '../src/main/connection/gateway.js';
import { LocalProxy } from '../src/main/connection/proxy.js';
import { Controller } from '../src/main/controller.js';
import { SavedSession } from '../src/main/store/session.js';

// ---------------------------------------------------------------- 本机代理（真 socket）

/** 收什么写什么，另带一个固定回包，用来判断「隧道真的通了」。 */
function startTargetServer(reply) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      if (reply) {
        socket.once('data', () => socket.end(reply));
        return;
      }
      socket.on('data', (chunk) => socket.write(chunk));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** 收下一块数据（每次调用只取第一块：这几次交互的边界都是确定的）。 */
function readOnce(socket, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('等回包超时'));
    }, timeoutMs);
    const onData = (chunk) => {
      cleanup();
      resolve(chunk.toString('latin1'));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    socket.on('data', onData);
    socket.once('error', onError);
  });
}

test('CONNECT 隧道：握手 200 后字节双向通', async () => {
  const { server, port: targetPort } = await startTargetServer();
  const proxy = new LocalProxy({ resolveList: async (host) => [host] });
  const port = await proxy.start();
  assert.ok(port > 0, '代理要真的监听一个端口');
  const client = net.connect({ host: '127.0.0.1', port });
  await once(client, 'connect');
  client.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
  const first = await readOnce(client);
  assert.match(first, /^HTTP\/1\.1 200/);
  client.write('ping');
  const second = await readOnce(client);
  assert.equal(second, 'ping', '隧道之后照抄字节');
  client.destroy();
  proxy.stop();
  // 收尾必须**等**连接断干净：真 socket 的 server.close() 是异步的，不等就会留下一个
  // 半开的监听，测试进程收不了尾（表现为整份文件一直挂着）。
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('解析不了 ⇒ 502（不是挂住）', async () => {
  const proxy = new LocalProxy({
    resolveList: async () => {
      throw new Error('解析失败');
    },
  });
  const port = await proxy.start();
  const client = net.connect({ host: '127.0.0.1', port });
  await once(client, 'connect');
  client.write('CONNECT my-nas.fnos.net:443 HTTP/1.1\r\nHost: my-nas.fnos.net\r\n\r\n');
  const reply = await readOnce(client);
  assert.match(reply, /^HTTP\/1\.1 502/);
  client.destroy();
  proxy.stop();
});

test('普通 HTTP 请求：绝对 URI 改写成 origin-form 再转发', async () => {
  const reply = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok';
  const { server, port: targetPort } = await startTargetServer(reply);
  const proxy = new LocalProxy({ resolveList: async (host) => [host] });
  const port = await proxy.start();
  const client = net.connect({ host: '127.0.0.1', port });
  await once(client, 'connect');
  client.write(`GET http://127.0.0.1:${targetPort}/app/zxdesk/login.html HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
  const data = await readOnce(client);
  assert.match(data, /ok$/);
  client.destroy();
  proxy.stop();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('stop 之后端口释放、重复调用不抛', async () => {
  const proxy = new LocalProxy({ resolveList: async () => [] });
  const port = await proxy.start();
  proxy.stop();
  assert.equal(proxy.running, false);
  proxy.stop();
  const again = net.connect({ host: '127.0.0.1', port });
  await assert.rejects(() => once(again, 'connect'), () => true, '端口应该已经关掉');
  again.destroy();
});

// ---------------------------------------------------------------- 会话代理桥

test('会话代理：两条规则都挂上，关掉时恢复直连', async () => {
  const applied = [];
  let closed = 0;
  let stopped = 0;
  const session = {
    setProxy: async (config) => {
      applied.push(config);
    },
    closeAllConnections: () => {
      closed += 1;
    },
  };
  const bridge = new SessionProxy({
    proxy: { start: async () => 32123, stop: () => (stopped += 1) },
    sessions: () => [session],
  });
  assert.equal(await bridge.enable(), true);
  assert.equal(applied[0].proxyRules, 'http=127.0.0.1:32123;https=127.0.0.1:32123');
  assert.equal(bridge.enabled, true);
  assert.ok(closed >= 1, '旧连接要断掉，否则订阅还挂在旧地址上');

  await bridge.disable();
  assert.equal(applied.at(-1).mode, 'direct');
  assert.equal(bridge.enabled, false);
  assert.equal(stopped, 1);
});

test('会话代理：挂不上就整份撤回，不留半挂状态', async () => {
  let stopped = 0;
  const bridge = new SessionProxy({
    proxy: { start: async () => 32124, stop: () => (stopped += 1) },
    sessions: () => [
      {
        setProxy: async () => {
          throw new Error('被拒');
        },
      },
    ],
  });
  assert.equal(await bridge.enable(), false);
  assert.equal(bridge.enabled, false);
  assert.equal(stopped, 1);
});

test('会话代理：代理起不来 ⇒ false，不抛', async () => {
  const bridge = new SessionProxy({
    proxy: {
      start: async () => {
        throw new Error('端口被占');
      },
      stop: () => {},
    },
    sessions: () => [],
  });
  assert.equal(await bridge.enable(), false);
});

// ---------------------------------------------------------------- 网关「Not Found」

test('纯文本 Not Found 判成 NOT_FOUND；真网页不误判', () => {
  assert.equal(isNotFoundPage('Not Found'), true);
  assert.equal(isNotFoundPage('  404 Not Found  '), true);
  assert.equal(isNotFoundPage('<html><body>Not Found</body></html>'), false);
  assert.equal(isNotFoundPage('这个页面 Not Found 了'), false);
  assert.equal(classifyGatewayBody('Not Found'), GATEWAY_PAGE.NOT_FOUND);
  assert.equal(classifyProbeResult('NOT_FOUND'), GATEWAY_PAGE.NOT_FOUND);
  // 旧的五档契约不变
  assert.equal(classifyProbeResult('OTHER'), GATEWAY_PAGE.UNKNOWN);
  assert.equal(classifyProbeResult('APP'), GATEWAY_PAGE.APP);
});

// ---------------------------------------------------------------- 控制器处置

function makeController(options = {}) {
  const state = { reloads: 0, enables: 0, logs: [], errors: [], loadResult: options.loadResult ?? (() => false) };
  const view = {
    setContext() {},
    setVisible() {},
    ensure: () => false,
    load: async () => true,
    loadChecked: async () => state.loadResult(),
    reload: () => {
      state.reloads += 1;
    },
    goBack() {},
    goForward() {},
    canGoBack: () => false,
    canGoForward: () => false,
    currentUrl: () => 'https://my-nas.fnos.net/app/zxdesk/login.html',
  };
  const prefs = {
    value: { lastAddress: '', preferHttps: true, lastUser: '', rememberPassword: true, deviceId: 'did', window: {} },
    get() {
      return this.value;
    },
    patch(patch) {
      this.value = { ...this.value, ...patch };
      return this.value;
    },
  };
  const controller = new Controller({
    prefs,
    sessions: { load: async () => null, save: async () => true, clear() {}, has: () => false },
    credentials: { load: async () => null, save: async () => true, clear() {}, has: () => false },
    tofu: { get: () => null, put() {} },
    view,
    cookies: {
      partition: 'persist:zxdesk',
      apply: async () => ({ total: 0, ok: 0 }),
      applyGateway: async () => ({ total: 0, ok: 0 }),
      get: async () => [],
      header: async () => '',
      names: async () => [],
      clear: async () => {},
    },
    logger: (message) => state.logs.push(String(message)),
    notify: () => {},
    fetcher: async () => ({ ok: false, text: async () => '' }),
    dns: options.dns || null,
    sessionProxy: options.sessionProxy
      ? {
          enabled: false,
          enable: async () => {
            state.enables += 1;
            options.sessionProxy.enabled = true;
            return options.sessionProxy.result !== false;
          },
        }
      : null,
  });
  return { controller, state, prefs };
}

const relayEntry = () =>
  new SavedSession({
    address: 'my-nas',
    https: true,
    baseUrl: 'https://my-nas.fnos.net',
    gatewayPath: '/app/zxdesk',
    flow: 'GATEWAY',
    relayHost: 'my-nas.fnos.net',
    session: { token: 'T' },
  });

test('页面解析不了域名 ⇒ 挂本机代理并重载一次，报「正在改用公共解析」', async () => {
  const bridge = { enabled: false, result: true };
  const { controller, state } = makeController({ sessionProxy: bridge });
  await controller.enterBrowsing(relayEntry(), null);
  assert.equal(state.reloads, 0, '首屏失败不该立刻 reload');

  await controller.onPageLoadFail({
    url: 'https://my-nas.fnos.net/app/zxdesk/login.html',
    code: -105,
    description: 'ERR_NAME_NOT_RESOLVED',
    dnsFailure: true,
  });

  assert.equal(state.enables, 1, '要挂一次代理');
  assert.equal(state.reloads, 1, '挂完代理要重载一次');
  assert.match(controller.getState().browsing.error, /公共解析/);
  assert.equal(controller.getState().error.title, '正在改用公共解析…');
});

test('挂过代理还是失败 ⇒ 不再重试，改成一句能照着做的话', async () => {
  const bridge = { enabled: false, result: true };
  const { controller, state } = makeController({ sessionProxy: bridge });
  await controller.enterBrowsing(relayEntry(), null);
  await controller.onPageLoadFail({ code: -105, description: 'ERR_NAME_NOT_RESOLVED', dnsFailure: true });
  await controller.onPageLoadFail({ code: -105, description: 'ERR_NAME_NOT_RESOLVED', dnsFailure: true });

  assert.equal(state.enables, 1, '每轮只挂一次');
  assert.equal(state.reloads, 1);
  assert.match(controller.getState().browsing.error, /解析不了这个域名/);
  assert.match(controller.getState().browsing.error, /IP 地址 \/ FNID/);
});

test('代理起不来 ⇒ 不重载，直接报解析失败', async () => {
  const bridge = { enabled: false, result: false };
  const { controller, state } = makeController({ sessionProxy: bridge });
  await controller.enterBrowsing(relayEntry(), null);
  await controller.onPageLoadFail({ code: -105, description: 'ERR_NAME_NOT_RESOLVED', dnsFailure: true });

  assert.equal(state.reloads, 0);
  assert.match(controller.getState().browsing.error, /解析不了这个域名/);
});

test('不是解析问题 ⇒ 维持原来那句，不去动代理', async () => {
  const bridge = { enabled: false, result: true };
  const { controller, state } = makeController({ sessionProxy: bridge });
  await controller.enterBrowsing(relayEntry(), null);
  await controller.onPageLoadFail({ url: 'https://my-nas.fnos.net/app/zxdesk/', code: -2, description: 'ERR_FAILED' });

  assert.equal(state.enables, 0);
  assert.equal(controller.getState().browsing.error, '页面没有加载出来，检查网络后点「重试」。');
});

test('登录阶段就绕过系统解析 ⇒ 进浏览前先把代理挂上', async () => {
  const bridge = { enabled: false, result: true };
  const { controller, state } = makeController({
    sessionProxy: bridge,
    dns: { bypassedRecently: () => true },
  });
  await controller.enterBrowsing(relayEntry(), null);
  assert.equal(state.enables, 1, '首屏就该走代理，不等页面报错');
});

test('没发生绕过就不挂代理', async () => {
  const bridge = { enabled: false, result: true };
  const { controller, state } = makeController({
    sessionProxy: bridge,
    dns: { bypassedRecently: () => false },
  });
  await controller.enterBrowsing(relayEntry(), null);
  assert.equal(state.enables, 0);
});

test('页面只有 Not Found ⇒ 说清是「这个地址上没有 ZXDesk 应用」', async () => {
  const { controller } = makeController();
  await controller.enterBrowsing(relayEntry(), null);
  await controller.onProbe(GATEWAY_PAGE.NOT_FOUND);
  const state = controller.getState();
  assert.equal(state.error.title, '这个地址上没有 ZXDesk 应用');
  assert.match(state.browsing.error, /没有启动/);
  assert.match(state.browsing.error, /端口被占用/);
});
