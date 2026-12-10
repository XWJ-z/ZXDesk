/**
 * ZXDesk工作台 Windows 客户端
 * 文件：proxy.js
 * 职责：把本机代理挂到 Electron 会话上（页面走我们解析出来的地址）
 */

/** ⚠️ Chromium 只认自己的解析，只能让它整个走本机代理。
 * 已建好的连接不会重走代理：要 `closeAllConnections()` 再重载，
 * 否则订阅（含 WebSocket）还挂在旧连接上。 */

export class SessionProxy {
  /** @param {object} options.proxy - `LocalProxy`（有 `start` / `stop` / `running`）
   *  @param {Function} options.sessions - 返回会话数组（视图可能重建，所以每次现取） */
  constructor(options = {}) {
    this.proxy = options.proxy;
    this.sessions = options.sessions || (() => []);
    this.log = options.log || (() => {});
    this.active = false;
    this.port = 0;
  }

  get enabled() {
    return this.active;
  }

  /** 起代理并让所有会话走它。返回是否已生效（失败就维持直连，绝不半挂）。 */
  async enable() {
    if (this.active) return true;
    let port;
    try {
      port = await this.proxy.start();
    } catch (error) {
      this.log(`本机代理起不来：${error && error.message ? error.message : error}`);
      return false;
    }
    if (!port) return false;
    const rules = `http=127.0.0.1:${port};https=127.0.0.1:${port}`;
    const list = this.list();
    const applied = [];
    for (const target of list) {
      try {
        await target.setProxy({ proxyRules: rules });
        applied.push(target);
      } catch (error) {
        this.log(`代理挂不上（${rules}）：${error && error.message ? error.message : error}`);
      }
    }
    if (!applied.length) {
      this.proxy.stop();
      return false;
    }
    for (const target of applied) closeConnections(target);
    this.active = true;
    this.port = port;
    this.log(`页面已改走本机代理 ${rules}`);
    return true;
  }

  /** 拆掉代理并停监听。可以重复调用。 */
  async disable() {
    if (this.active) {
      for (const target of this.list()) {
        try {
          await target.setProxy({ mode: 'direct' });
          closeConnections(target);
        } catch {
          /* 会话可能已销毁 */
        }
      }
      this.active = false;
      this.log('页面已恢复直连');
    }
    this.port = 0;
    try {
      this.proxy.stop();
    } catch {
      /* 已停 */
    }
  }

  list() {
    let list;
    try {
      list = this.sessions() || [];
    } catch {
      /* 取不到会话就当没有：下面回空数组，调用方按「挂不上」处理 */
    }
    return (list || []).filter((item) => item && typeof item.setProxy === 'function');
  }
}

function closeConnections(session) {
  try {
    if (typeof session.closeAllConnections === 'function') session.closeAllConnections();
  } catch {
    /* 没有这个方法就交给下一次导航 */
  }
}
