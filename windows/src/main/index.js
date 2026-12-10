/**
 * ZXDesk工作台 Windows 客户端
 */

import {
  BrowserWindow,
  Menu,
  Tray,
  WebContentsView,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { applyCookies, applyGatewayCookies, clearCookies } from './browser/cookies.js';
import { SessionProxy } from './browser/proxy.js';
import { RemoteView } from './browser/view.js';
import { createResilientFetch } from './connection/node-fetch.js';
import { DnsResolver } from './connection/resolver.js';
import { LocalProxy } from './connection/proxy.js';
import { Controller } from './controller.js';
import { runDiagnose } from './diagnose.js';
import { registerIpc } from './ipc.js';
import { createBootSequence } from './boot.js';
import { Logger } from './log.js';
import { DEFAULT_NOTICE_URL, NoticeService } from './notice.js';
import { AccountStore } from './store/accounts.js';
import { CredentialStore } from './store/credentials.js';
import { GatewayCookieStore } from './store/gateway.js';
import { dataFiles, resolveDataDir } from './store/paths.js';
import { PrefsStore } from './store/prefs.js';
import { SecureStore } from './store/secure.js';
import { SessionStore } from './store/session.js';
import { shortcutNeedsRepair, shortcutOperation, shortcutOptions, shortcutPaths } from './store/shortcuts.js';
import { TofuStore } from './store/tofuStore.js';
import { describeCertificate } from './tls/cert.js';
import { DEFAULT_API_URL } from './update/client.js';
import { createNetTransport } from './update/net-transport.js';
import { UpdateService, packageTypeOf } from './update/service.js';

const REMOTE_PARTITION = 'persist:zxdesk';
const SMOKE_TIMEOUT_MS = 15_000;

/**
 * 版本检测接口。默认线上正式地址；`ZXDESK_UPDATE_URL` 只用于联调与自检，
 * 指向本地假接口时不必重新打包。
 */
const UPDATE_API_URL = String(process.env.ZXDESK_UPDATE_URL || DEFAULT_API_URL).trim();
const UPDATE_CHANNEL = process.env.ZXDESK_UPDATE_CHANNEL === 'beta' ? 'beta' : 'stable';

/** 公告接口（Windows 专属）。同样可用环境变量指向本地假接口做联调。 */
const NOTICE_API_URL = String(process.env.ZXDESK_NOTICE_URL || DEFAULT_NOTICE_URL).trim();

const here = path.dirname(fileURLToPath(import.meta.url));
const shellDir = path.join(here, '..', 'shell');
const shellIndex = path.join(shellDir, 'index.html');
const shellBase = new URL(`file://${shellDir.replace(/\\/g, '/')}/`).href;
const iconPath = path.join(shellDir, 'assets', 'icon.ico');

const argv = process.argv.slice(1);
const isDiagnose = argv.includes('--diagnose');
const isSmoke = argv.includes('--smoke');

app.setName('ZXDesk');

// ---------------------------------------------------------------- ② 绿色路径

const isPackaged = app.isPackaged;
const exeDir = path.dirname(app.getPath('exe'));
const devDir = path.join(app.getAppPath(), '.dev-data');
const localAppData = process.env.LOCALAPPDATA || app.getPath('appData');

const dataPaths = resolveDataDir({ isPackaged, exeDir, devDir, localAppData, env: process.env });
const files = dataFiles(dataPaths.dir);
const logger = new Logger(files.bootLog);

logger.info(`启动：${app.getName()} ${app.getVersion()}（Electron ${process.versions.electron}）`);
logger.info(
  `数据目录：${dataPaths.dir}（${dataPaths.mode}${dataPaths.install ? `，安装版 ${dataPaths.install.version || ''}` : ''}）`,
);
if (dataPaths.warning) logger.warn(dataPaths.warning);

// `app.setPath` 必须在 ready 之前；任一失败只影响该子路径，不阻断启动
for (const [key, value] of [
  ['userData', path.join(dataPaths.dir, 'profile')],
  ['sessionData', path.join(dataPaths.dir, 'profile')],
  ['crashDumps', path.join(dataPaths.dir, 'crashes')],
  ['logs', path.join(dataPaths.dir, 'logs')],
]) {
  try {
    fs.mkdirSync(value, { recursive: true });
    app.setPath(key, value);
  } catch (e) {
    logger.warn(`setPath(${key}) 失败：${e.message}`);
  }
}

// ---------------------------------------------------------------- ③ 单实例

const singleInstanceOk = app.requestSingleInstanceLock();
if (!singleInstanceOk && !isDiagnose) {
  logger.warn('已有实例在运行，本次启动退出并把已有窗口拉到前台');
  app.quit();
}

// ---------------------------------------------------------------- 全局兜底

let fatalShown = false;
function fatal(where, error) {
  logger.error(`${where} 出错`, error);
  if (fatalShown || isDiagnose) return;
  fatalShown = true;
  try {
    dialog.showErrorBox(
      'ZXDesk 出错了',
      `${where}：${error?.message || error}\n\n日志：${files.bootLog}\n请把日志与这张截图一起发回。`,
    );
  } catch {
    // 对话框弹不出来（无 GUI 环境）就只留日志 —— 但不静默退出
  }
  app.exit(1);
}

/**
 * 调一个「可能是异步、也可能同步」的主进程动作，并把异常收进日志。
 *
 */
function fire(action, label) {
  try {
    const result = action();
    if (result && typeof result.then === 'function') {
      result.catch((error) => logger.error(label, error));
    }
  } catch (error) {
    logger.error(label, error);
  }
}

process.on('uncaughtException', (error) => fatal('未捕获异常', error));
process.on('unhandledRejection', (reason) =>
  fatal('未处理的 Promise 拒绝', reason instanceof Error ? reason : new Error(String(reason))),
);

// ---------------------------------------------------------------- 运行时句柄

let mainWindow = null;
let controller = null;
let remoteView = null;
let prefs = null;
let tray = null;
/** 解析器与「页面走本机代理」的桥（系统 DNS 解析不了域名时的兜底）。 */
let dns = null;
let sessionProxy = null;
/** 「关闭到托盘」时点 X 只隐藏；真退出前必须把它置 true，否则 app.quit() 会被 close 拦住。 */
let isQuitting = false;

/**
 * 读偏好（窗口尺寸 / 上次地址 / 设备 id）。
 * **必须在 createWindow() 之前**：`createWindow()` 第一行就是 `prefs.get().window`。
 */
function initPrefs() {
  prefs = new PrefsStore(files.prefs, (m) => logger.warn(m));
  logger.info(`偏好已加载（设备 id 已就绪，窗口 ${prefs.get().window.width}x${prefs.get().window.height}）`);
  return prefs;
}

/**
 * 公告历史窗口（单例）。
 *
 */
let noticeWin = null;

function openNoticeWindow() {
  if (noticeWin && !noticeWin.isDestroyed()) {
    if (noticeWin.isMinimized()) noticeWin.restore();
    noticeWin.show();
    noticeWin.focus();
    return;
  }
  noticeWin = new BrowserWindow({
    width: 560,
    height: 680,
    minWidth: 420,
    minHeight: 420,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: false,
    show: false,
    title: '公告',
    backgroundColor: '#F5F7FB',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(shellDir, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });

  const wc = noticeWin.webContents;
  wc.on('will-navigate', (event, url) => {
    if (!url.startsWith(shellBase)) {
      event.preventDefault();
      logger.warn(`公告窗口尝试导航到 ${url}，已阻止`);
    }
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());

  noticeWin.once('ready-to-show', () => noticeWin.show());
  noticeWin.on('closed', () => {
    noticeWin = null;
    // 看过就标已读：窗口只有「关闭」与「全部标为已读」两个出口
    controller?.markNoticesRead();
    logger.info('公告窗口已关闭，公告标为已读');
  });

  noticeWin.loadFile(path.join(shellDir, 'notice.html'));
  logger.info('公告窗口已打开');
}

/**
 * 信息窗口（单例）：许可协议 / 打赏与支持 / 更新日志。
 *
 */
let infoWin = null;

/** 窗口尺寸与标题；正文文件由 `readInfoDoc` 按 kind 拼死（⛔ 不做通用路径读）。 */
const INFO_DOCS = Object.freeze({
  eula: { title: '许可协议', width: 680, height: 760 },
  donate: { title: '打赏与支持', width: 620, height: 640 },
  releases: { title: '更新日志', width: 640, height: 720 },
});

function openInfoWindow(doc) {
  const meta = INFO_DOCS[doc];
  if (!meta) return;

  if (infoWin && !infoWin.isDestroyed()) {
    // 同一窗口换内容：直接重新加载，不叠第二个窗
    infoWin.setTitle(meta.title);
    infoWin.loadFile(path.join(shellDir, 'info.html'), { query: { doc } });
    infoWin.show();
    infoWin.focus();
    return;
  }

  infoWin = new BrowserWindow({
    width: meta.width,
    height: meta.height,
    minWidth: 460,
    minHeight: 420,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: false,
    show: false,
    title: meta.title,
    backgroundColor: '#F5F7FB',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(shellDir, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });

  const wc = infoWin.webContents;
  wc.on('will-navigate', (event, url) => {
    if (!url.startsWith(shellBase)) {
      event.preventDefault();
      logger.warn(`信息窗口尝试导航到 ${url}，已阻止`);
    }
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());

  infoWin.once('ready-to-show', () => infoWin.show());
  infoWin.on('closed', () => {
    infoWin = null;
    logger.info('信息窗口已关闭');
  });

  infoWin.loadFile(path.join(shellDir, 'info.html'), { query: { doc } });
  logger.info(`信息窗口已打开：${doc}`);
}

/**
 * 信息窗口的正文来源（DTO 只给文本 / 结构化数据，⛔ 不给路径）。
 *
 */
async function readInfoDoc(kind) {
  if (kind === 'eula') {
    const file = path.join(shellDir, 'assets', 'eula.txt');
    return { ok: true, kind, text: await fs.promises.readFile(file, 'utf8') };
  }
  if (kind === 'releases') {
    const file = path.join(shellDir, 'assets', 'releases.json');
    const raw = await fs.promises.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    return { ok: true, kind, releases: Array.isArray(parsed.releases) ? parsed.releases : [] };
  }
  return { ok: false, error: '未登记的文档' };
}

/**
 * 检查更新窗口（单例）。
 *
 */
let updateWin = null;

function openUpdateWindow() {
  if (updateWin && !updateWin.isDestroyed()) {
    if (updateWin.isMinimized()) updateWin.restore();
    updateWin.show();
    updateWin.focus();
    return;
  }
  updateWin = new BrowserWindow({
    width: 560,
    height: 640,
    resizable: false,
    minimizable: false,
    maximizable: false,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: true,
    show: false,
    title: '检查更新',
    backgroundColor: '#F5F7FB',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(shellDir, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });

  const wc = updateWin.webContents;
  wc.on('will-navigate', (event, url) => {
    if (!url.startsWith(shellBase)) {
      event.preventDefault();
      logger.warn(`更新窗口尝试导航到 ${url}，已阻止`);
    }
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());

  updateWin.once('ready-to-show', () => updateWin.show());
  updateWin.on('closed', () => {
    updateWin = null;
    // 关窗不等于放弃更新：下载在主进程继续，下次打开窗口能看到最新进度
    logger.info('更新窗口已关闭');
  });

  updateWin.loadFile(path.join(shellDir, 'update.html'));
  logger.info('更新窗口已打开');
}

/**
 * 打开已校验的更新包。
 * - 安装包（.exe）：交给系统运行安装向导（由用户自己点「下一步」，⛔ 不静默安装）；
 */
async function openDownloadedPackage(filePath) {
  try {
    if (packageTypeOf(path.basename(filePath)) === 'installer') {
      // 安装向导会先把本程序关掉（安装包里调的 taskkill，见 build/installer.nsi 的
      // CloseRunningApp）—— 关之前先把窗口最小化，别让向导被我们挡在后面、
      // 用户以为「点了立即安装没反应」。
      try {
        mainWindow?.minimize?.();
      } catch {
        /* 窗口可能已经销毁，忽略 */
      }
      const message = await shell.openPath(filePath);
      return { ok: !message, message: message || '' };
    }
    shell.showItemInFolder(filePath);
    return { ok: true };
  } catch (e) {
    logger.error('打开更新包失败', e);
    return { ok: false, message: e.message || String(e) };
  }
}

function buildController() {
  const secure = new SecureStore({ safeStorage, logger: (m) => logger.warn(m) });
  const sessions = new SessionStore(secure, files.session, (m) => logger.warn(m));
  const credentials = new CredentialStore(secure, files.credential, (m) => logger.warn(m));
  const accounts = new AccountStore(files.accounts, (m) => logger.warn(m));
  const gatewayCookies = new GatewayCookieStore(secure, files.gateway, (m) => logger.warn(m));
  const tofu = new TofuStore(files.tofu, (m) => logger.warn(m));

  // 更新服务：网络走 `net.fetch` / `net.request`（Chromium 网络栈，系统 CA 与代理都生效）
  const updater = new UpdateService({
    currentVersion: app.getVersion(),
    apiUrl: UPDATE_API_URL,
    channel: UPDATE_CHANNEL,
    dir: path.join(dataPaths.dir, 'updates'),
    fetchImpl: (input, init) => net.fetch(input, init),
    transport: createNetTransport(net),
    log: (level, message) => (level === 'warn' ? logger.warn(message) : logger.info(message)),
    // 检查/下载是异步的：此刻 controller 一定已经建好（构造期间不会触发回调）
    onState: () => controller?.push(),
  });

  // 公告：启动先读缓存（菜单立刻有内容），网络回来再刷新
  const notices = new NoticeService({
    apiUrl: NOTICE_API_URL,
    fetchImpl: (input, init) => net.fetch(input, init),
    file: files.notices,
    readIds: prefs.get().noticeReadIds,
    log: (level, message) => (level === 'warn' ? logger.warn(message) : logger.info(message)),
    onState: () => controller?.push(),
  });
  const cachedNotices = notices.loadCache();
  if (cachedNotices) logger.info(`公告缓存已载入：${cachedNotices} 条`);

  remoteView = new RemoteView({
    // session 一定要一起注入：RemoteView.session 在视图未建时要靠它拿 `persist:zxdesk` 分区
    electron: { WebContentsView, shell, session },
    win: mainWindow,
    partition: REMOTE_PARTITION,
    logger,
    onProbe: (page) => {
      fire(() => controller?.onProbe(page), '探针处理失败');
    },
    // 页面 401 要跳登录页：先静默续会话（返回 true = 拦下这次导航）
    onLoginRedirect: () => Boolean(controller?.onLoginPageBlocked()),
    /**
     * 子资源 401：网页先弹「登录已过期」红气泡、几百毫秒后才跳登录页。
     */
    onUnauthorized: () => Boolean(controller?.onLoginPageBlocked()),
    /**
     * 网页会话（`zxdesk_sid`）被下发：立刻存一份。
     * ZXDesk 账号的登录是页面里的 XHR，成功后不整页导航 ⇒ 没有 `did-finish-load` ⇒
     */
    onWebSession: () => fire(() => controller?.captureWebSession(), '保存网页会话失败'),
    onLoadFail: (info) => {
      // 解析不了域名时先把页面改走本机代理；处理与文案都在 controller（那边才知道当前屏幕）
      fire(() => controller?.onPageLoadFail(info), '页面加载失败处理失败');
    },
    onTitleChange: () => {
      // 页面标题不带连接信息（那是网页自己的 title）；窗口标题统一由 updateWindowTitle 维护
      updateWindowTitle(controller?.getState());
    },
    // 远程视图有焦点时壳收不到 keydown ⇒ 快捷键在主进程截完再转成动作
    onShortcut: (name) => {
      const map = { reload: 'toolbar.reload', back: 'toolbar.back', forward: 'toolbar.forward' };
      fire(() => controller?.action(map[name]), '快捷键动作失败');
    },
  });

  /**
   * 解析层：WS 握手、FNID 之外的连接都用这一份。
   * ⚠️ 系统解析不通时改问公共 DoH —— 中继域名（`*.fnos.net`）解析不了，整条登录链都进不去。
   */
  dns = new DnsResolver({
    fetchImpl: (input, init) => net.fetch(input, init),
    /**
     * ⭐ 一发现系统解析不通就**立刻**把页面改走本机代理：
     * 登录里换会话票据（`POST /app/ticket`）用的是分区 `session.fetch`，
     * 它跟页面一样走 Chromium 的解析 —— 等到进浏览才挂代理，认领那一步已经失败了。
     */
    onFallback: () => {
      logger.info('解析：系统解析不通，改用公共解析');
      fire(async () => {
        const ok = await sessionProxy?.enable();
        if (ok) logger.info('页面已改走本机代理（同一份公共解析）');
      }, '挂本机代理失败');
    },
  });
  /**
   * 页面走的是 Chromium 自己的解析，客户端改不了 —— 只能整个改走本机代理，
   * 由代理用上面那份解析器连目标。
   */
  sessionProxy = new SessionProxy({
    proxy: new LocalProxy({ resolveList: (host) => dns.resolveList(host), log: (m) => logger.info(m) }),
    // 默认会话（FNID / 公告 / 更新）与远程视图分区都要挂，否则页面仍走系统解析
    sessions: () => [session.defaultSession, remoteView.session],
    log: (m) => logger.info(m),
  });

  controller = new Controller({
    prefs,
    sessions,
    credentials,
    accounts,
    gatewayCookies,
    tofu,
    view: remoteView,
    dns,
    sessionProxy,
    logger,
    updater,
    notices,
    openUpdateWindow,
    openNoticeWindow,
    setProgress: (value) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(value);
      } catch {
        /* 窗口不在时忽略 */
      }
    },
    revealPackage: openDownloadedPackage,
    // 网盘兜底：地址只来自版本清单（client.js 已校验 http/https），这里只负责交给系统浏览器
    openExternal: async (url) => {
      try {
        await shell.openExternal(String(url));
        return { ok: true };
      } catch (error) {
        logger.warn(`打开网盘地址失败：${error.message}`);
        return { ok: false, message: '打不开浏览器，请手动复制地址访问。' };
      }
    },
    // `/app/ticket` 与 FNID 解析走 `net.fetch`（Chromium 网络栈，系统 CA 与代理生效）。
    // 它用的是**默认 session**：分区的访问码 Cookie 与 TOFU 判定都不在它身上 ——
    // 所以探网关必须用下面的 `probeFetcher`，不能图省事共用这一个。
    // 解析不了时（Chromium 那边我们改不了）用本机解析重发一次，别把「解析失败」说成「FNID 不存在」。
    fetcher: createResilientFetch({ netFetch: (input, init) => net.fetch(input, init), dns, log: (m) => logger.warn(m) }),
    /**
     * 探网关专用的 fetch：**绑远程视图那个分区**（`persist:zxdesk`）。
     *
     */
    probeFetcher:
      typeof remoteView.session?.fetch === 'function'
        ? (input, init) => remoteView.session.fetch(input, init)
        : undefined,
    cookies: {
      partition: REMOTE_PARTITION,
      apply: (fnSession, target) => applyCookies(fnSession, target, remoteView.session.cookies, (m) => logger.warn(m)),
      /**
       * 回注网关凭据（访问码 Cookie）。分区不落会话级 Cookie，所以必须每次启动自己写回去，
       */
      applyGateway: (list, target) =>
        applyGatewayCookies(list, target, remoteView.session.cookies, (m) => logger.warn(m)),
      // 传 **Session**（不是 session.cookies）：Electron 的 Cookies 没有 clear()
      clear: () => clearCookies(remoteView.session, (m) => logger.warn(m)),
      // 捕获 ZXDesk 网页会话（zxdesk_sid）用；只取名字匹配的那条由 controller 过滤
      get: async (url) => {
        try {
          return await remoteView.session.cookies.get({ url });
        } catch {
          return [];
        }
      },
      /**
       * 远程视图分区里的 Cookie 头（`name=value; …`）。
       * 用途只有一个：开了「访问码」的 NAS 上，原生 WS 握手与原生探测要带上过访问码时种下的凭据
       */
      header: async (url) => {
        try {
          const list = await remoteView.session.cookies.get({ url });
          return list
            .filter((cookie) => cookie?.name && cookie?.value)
            .map((cookie) => `${cookie.name}=${cookie.value}`)
            .join('; ');
        } catch {
          return '';
        }
      },
      // 回注网页会话（参数由 cookies.webSessionSpec 校验 host 后给出）
      setSpec: async (spec) => remoteView.session.cookies.set(spec),
      // 写完数一下分区里到底有几条（只回名字，⛔ 不回值）
      names: async (url) => {
        try {
          const list = await remoteView.session.cookies.get({ url });
          return list.map((c) => c.name);
        } catch {
          return [];
        }
      },
    },
    notify: (state) => {
      // Windows 规范：连接身份（哪台设备、哪条链路）属于标题栏，不属于菜单栏
      updateWindowTitle(state);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('zxdesk:state', state);
      // 公告 / 更新窗口订阅同一份状态：已读、下载进度都要立刻反映到它们自己的界面上
      if (noticeWin && !noticeWin.isDestroyed()) noticeWin.webContents.send('zxdesk:state', state);
      if (updateWin && !updateWin.isDestroyed()) updateWin.webContents.send('zxdesk:state', state);
    },
  });
  controller.logPath = files.bootLog;
  return controller;
}

// ---------------------------------------------------------------- ④ 壳窗口

/**
 * 窗口标题：`ZXDesk 工作台` 或 `ZXDesk 工作台 — <主机> · <链路>`。
 *
 */
function updateWindowTitle(state) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const browsing = state?.browsing || {};
  const identity = [browsing.host, browsing.linkLabel].filter(Boolean).join(' · ');
  const title = identity ? `ZXDesk 工作台 — ${identity}` : 'ZXDesk 工作台';
  try {
    if (mainWindow.getTitle() !== title) mainWindow.setTitle(title);
  } catch {
    /* 窗口正在销毁：忽略 */
  }
}

function createWindow({ smoke = false } = {}) {
  // 护栏：以后谁再把顺序调乱，日志里会是一句人话，而不是 null.get
  if (!prefs) throw new Error('启动顺序错误：prefs 未初始化（应在 createWindow 之前调 initPrefs）');
  const remembered = prefs.get().window;
  mainWindow = new BrowserWindow({
    width: remembered.width,
    height: remembered.height,
    x: remembered.x ?? undefined,
    y: remembered.y ?? undefined,
    minWidth: 1100,
    minHeight: 720,
    show: false,
    center: true,
    title: 'ZXDesk 工作台',
    backgroundColor: '#F5F7FB',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(shellDir, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);
  logger.info(`壳窗口创建：${remembered.width}x${remembered.height}`);

  const wc = mainWindow.webContents;
  // 壳不允许离开本地页面
  wc.on('will-navigate', (event, url) => {
    if (!url.startsWith(shellBase)) {
      event.preventDefault();
      logger.warn(`壳尝试导航到 ${url}，已阻止`);
    }
  });
  wc.on('will-attach-webview', (event) => {
    event.preventDefault();
    logger.warn('阻止了 webview 挂载');
  });

  mainWindow.once('ready-to-show', () => {
    if (smoke) {
      logger.info('冒烟模式：窗口保持隐藏');
      return;
    }
    if (remembered.maximized) mainWindow.maximize();
    mainWindow.show();
    logger.info('壳窗口已显示');
  });

  const saveBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const maximized = mainWindow.isMaximized();
    const bounds = mainWindow.getNormalBounds?.() || mainWindow.getBounds();
    prefs?.setWindow({ ...bounds, maximized });
  };

  // 冒烟模式不记窗口尺寸（别把用户的窗口记忆改成一个隐藏窗口的尺寸）
  if (!smoke) {
    mainWindow.on('resize', debounce(saveBounds, 400));
    mainWindow.on('move', debounce(saveBounds, 400));
  }
  for (const event of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    mainWindow.on(event, () => remoteView?.layout?.());
  }
  mainWindow.on('close', saveBounds);
  // 回到前台（切回窗口 / 从托盘恢复）探一次会话：15 秒防抖在 controller 里，
  // 探活只诊断、不重建页面；真正重连由页面 401 或探针 invalid token 触发。
  mainWindow.on('focus', () => fire(() => controller?.onForeground(), '回前台探活失败'));
  // 「关闭到托盘」：点 X 只隐藏（真退出要先把 isQuitting 置 true）
  mainWindow.on('close', (event) => {
    if (isQuitting || !prefs?.get().closeToTray) return;
    event.preventDefault();
    mainWindow.hide();
    // 主窗口收进托盘时，公告窗口也一起收起来，别留一个孤零零的窗口
    if (noticeWin && !noticeWin.isDestroyed()) noticeWin.hide();
    ensureTray();
    logger.info('已隐藏到托盘（「关闭到托盘」开着；托盘菜单可退出）');
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 页面**不在这里**加载：必须先 buildController（RemoteView 要拿到窗口）再 load，
  return mainWindow;
}

function debounce(fn, ms) {
  let timer = null;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

// ---------------------------------------------------------------- 远程视图的会话策略

function configureRemoteSession() {
  const remoteSession = session.fromPartition(REMOTE_PARTITION);

  // 自签证书 TOFU：判定与展示都在 Controller（与原生 WS 共用一份规则）
  remoteSession.setCertificateVerifyProc((request, callback) => {
    try {
      if (request.verificationResult === 'net::OK') return callback(-3); // 交给 Chromium 的结论
      const info = describeCertificate(request.certificate?.data || '');
      logger.info(`证书校验：${request.hostname} ${info.subject}（errorCode=${request.errorCode}）`);
      controller
        .requestTrust(request.hostname, {
          subject: info.subject,
          subjectText: info.subject,
          fingerprint256: info.fingerprint256,
        })
        .then((trusted) => callback(trusted ? 0 : -2))
        .catch((e) => {
          logger.error('证书判定失败', e);
          callback(-2);
        });
    } catch (e) {
      logger.error('证书校验异常', e);
      callback(-2);
    }
  });

  // 权限：剪贴板写入 / 定位放行（仅当前 NAS 源），通知 / 麦克风 / 摄像头拒绝
  const allowed = new Set(['clipboard-sanitized-write', 'clipboard-write', 'geolocation']);
  const isCurrentOrigin = (url) => {
    try {
      const base = controller?.entry?.baseUrl;
      if (!base || !url) return false;
      return new URL(url).hostname === new URL(base).hostname;
    } catch {
      return false;
    }
  };

  remoteSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    if (!allowed.has(permission)) return false;
    return isCurrentOrigin(requestingOrigin);
  });

  remoteSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (!allowed.has(permission)) return callback(false);
    return callback(isCurrentOrigin(details?.requestingUrl || ''));
  });

  // 下载：交给系统「另存为」（不自己选路径，也不静默存到某个目录）
  remoteSession.on('will-download', (_event, item) => {
    // 不 setSavePath ⇒ Chromium 会弹「另存为」；这里只补个标题，⛔ 不静默存到某个目录
    try {
      item.setSaveDialogOptions?.({ title: '保存文件' });
    } catch {
      /* 旧版本没有这个方法就算了 */
    }
    logger.info(`开始下载：${item.getFilename()}（${item.getTotalBytes()} 字节）`);
    item.once('done', (_e, state) => logger.info(`下载结束：${state}`));
  });

  return remoteSession;
}

// ---------------------------------------------------------------- ⑤ 生命周期

app.whenReady().then(async () => {
  logger.info('app ready');
  try {
    if (isDiagnose) {
      const code = runDiagnose({
        app,
        paths: dataPaths,
        logger,
        singleInstanceOk,
        safeStorageOk: await isSafeStorageAvailable(),
      });
      app.exit(code);
      return;
    }

    if (!singleInstanceOk) return;

    // 系统从睡眠回来后网络常常刚恢复：与「窗口获得焦点」走同一条静默探活
    powerMonitor.on('resume', () => fire(() => controller?.onForeground(), '系统唤醒探活失败'));

    await bootUi({ smoke: isSmoke });
  } catch (e) {
    fatal('启动阶段', e);
  }
});

/**
 * 真实启动路径（正常启动与 `--smoke` **走同一条**，只是冒烟不显示窗口、不连 NAS、跑完退出）。
 *
 */
async function bootUi({ smoke = false } = {}) {
  logger.info(smoke ? '启动（冒烟模式，不联网）' : '启动（正常模式）');
  const sequence = createBootSequence({
    configureSession: configureRemoteSession,
    initPrefs,
    createWindow: () => createWindow({ smoke }),
    buildController,
    registerIpc: () =>
      registerIpc(ipcMain, {
        controller,
        get window() {
          return mainWindow;
        },
        logger,
        isTrustedSender: (event) => String(event.senderFrame?.url || '').startsWith(shellBase),
        copyText: async (text) => {
          clipboard.writeText(text);
          return true;
        },
        readDoc: (kind) => readInfoDoc(kind),
        onMenu: (which) => showMenu(which),
      }),
    attachHandlers: () => attachShellHandlers({ smoke }),
    loadShell: async () => {
      logger.info(`加载壳页面（${smoke ? '冒烟' : '正常'}）`);
      await mainWindow.loadFile(shellIndex);
    },
  });
  await sequence();

  // 绿色包经常被「解压到下载目录 → 再挪到常用位置」，快捷方式里的绝对路径就过期了。
  // 放在界面起来之后做：失败也不影响使用。
  repairShortcutsIfMoved();
}

/** 壳页面事件：正常模式等加载完再启动状态机；冒烟模式加载完就打印 SMOKE OK 并退出。 */
function attachShellHandlers({ smoke = false } = {}) {
  const wc = mainWindow.webContents;

  if (smoke) {
    const timer = setTimeout(() => {
      console.error(`SMOKE FAIL: ${SMOKE_TIMEOUT_MS / 1000} 秒内没有加载完成`);
      logger.error('冒烟测试超时');
      app.exit(1);
    }, SMOKE_TIMEOUT_MS);

    wc.once('did-fail-load', (_event, code, description) => {
      clearTimeout(timer);
      console.error(`SMOKE FAIL: ${code} ${description}`);
      logger.error(`冒烟测试失败：${code} ${description}`);
      app.exit(1);
    });

    wc.once('did-finish-load', () => {
      clearTimeout(timer);
      console.log('SMOKE OK');
      logger.info('冒烟测试通过：壳已加载，进程即将退出');
      app.exit(0);
    });
    return;
  }

  wc.once('did-finish-load', async () => {
    logger.info('壳加载完成');
    try {
      await controller.boot();
      logger.info('状态机就绪');
    } catch (e) {
      logger.error('初始化失败', e);
      controller.notifyError('初始化失败', e.message || String(e));
    }
  });
  wc.once('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    logger.error(`壳加载失败：${code} ${description} ${url}`);
    // 壳本身没加载起来 ⇒ 没有界面可以显示提示，只能交给系统错误框
    try {
      dialog.showErrorBox(
        'ZXDesk 界面没加载起来',
        `请重启应用；一直这样请把日志发回：${files.bootLog}\n（${code} ${description}）`,
      );
    } catch {
      /* 无 GUI 环境：日志里已经有了 */
    }
  });
}

// ---------------------------------------------------------------- 托盘 / 快捷方式 / 开机自启

function shortcutDirs() {
  return shortcutPaths({ desktopDir: app.getPath('desktop'), appDataDir: app.getPath('appData') });
}

function shortcutArgs() {
  // 图标必须指 **exe 自己**（`iconIndex: 0`）：`iconPath` 是
  // `…\\resources\\app.asar\\src\\shell\\assets\\icon.ico` —— asar 里的**虚拟路径**，
  // Windows 外壳读不到，快捷方式就显示成白纸。exe 的图标是 build/apply-icon.js 用 resedit 写进去的。
  return shortcutOptions({ exePath: process.execPath, cwd: exeDir, iconPath: process.execPath, iconIndex: 0 });
}

/** 启动文件夹里有没有我们的 .lnk（勾选态**实时读**，不缓存）。 */
function isAutoStartEnabled() {
  try {
    return fs.existsSync(shortcutDirs().startup);
  } catch {
    return false;
  }
}

/**
 * 移动目录后的快捷方式自愈。
 *
 */
function repairShortcutsIfMoved() {
  if (!app.isPackaged) return; // 开发态的 exe 是 electron 二进制，别写坏
  const dirs = shortcutDirs();
  const expected = shortcutArgs();
  const targets = [
    ['桌面', dirs.desktop],
    ['开机自启', dirs.startup],
  ];
  for (const [label, file] of targets) {
    try {
      if (!fs.existsSync(file)) continue;
      let existing = null;
      try {
        existing = shell.readShortcutLink(file);
      } catch (e) {
        logger.warn(`读不出${label}快捷方式（当作需要重建）：${e.message}`);
      }
      if (!shortcutNeedsRepair(existing, expected)) continue;
      const ok = shell.writeShortcutLink(file, 'update', expected);
      if (ok) logger.info(`快捷方式自愈：${label} .lnk 指向旧路径，已更新到 ${process.execPath}`);
      else logger.warn(`快捷方式自愈失败：${label}（writeShortcutLink 返回 false）`);
    } catch (e) {
      logger.error(`快捷方式自愈异常：${label}`, e);
    }
  }
}

/** 托盘：图标用现成的 icon.ico，菜单只有「显示主窗口 / 退出」。 */
function ensureTray() {
  if (tray && !tray.isDestroyed?.()) return tray;
  try {
    const image = nativeImage.createFromPath(iconPath);
    tray = new Tray(image.isEmpty?.() ? nativeImage.createEmpty() : image);
    tray.setToolTip('ZXDesk 工作台');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主窗口', click: () => showMainWindow() },
        { type: 'separator' },
        { label: '退出 ZXDesk', click: () => quitApp() },
      ]),
    );
    tray.on('double-click', () => showMainWindow());
    logger.info('托盘图标已创建');
  } catch (e) {
    logger.error('创建托盘图标失败（不影响主窗口使用）', e);
    tray = null;
  }
  return tray;
}

function destroyTray() {
  try {
    tray?.destroy?.();
  } catch {
    /* 已销毁 */
  }
  tray = null;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** 真退出（托盘菜单 / 设置菜单都走这里）。 */
function quitApp() {
  isQuitting = true;
  destroyTray();
  app.quit();
}

/** 设置里的三项系统集成：开关状态实时读。 */
function settingsMenuTemplate() {
  const packaged = app.isPackaged;
  const dirs = shortcutDirs();
  return [
    {
      label: '创建桌面快捷方式',
      enabled: packaged,
      click: () => createDesktopShortcut(),
    },
    {
      label: packaged ? '开机自启' : '开机自启（开发态不可用）',
      type: 'checkbox',
      checked: packaged && isAutoStartEnabled(),
      enabled: packaged,
      click: (item) => setAutoStart(item.checked),
    },
    { type: 'separator' },
    {
      label: '自动登录',
      type: 'checkbox',
      checked: prefs?.get().autoLogin !== false,
      click: (item) => {
        prefs.patch({ autoLogin: Boolean(item.checked) });
        logger.info(`自动登录：${item.checked ? '开' : '关'}`);
      },
    },
    {
      label: '关闭到托盘',
      type: 'checkbox',
      checked: prefs?.get().closeToTray === true,
      click: (item) => {
        prefs.patch({ closeToTray: Boolean(item.checked) });
        logger.info(`关闭到托盘：${item.checked ? '开' : '关'}`);
        if (item.checked) ensureTray();
        else {
          // 关掉时如果窗口是隐藏的，先拉出来再销毁托盘，别让用户找不回来
          if (mainWindow && !mainWindow.isVisible()) showMainWindow();
          destroyTray();
        }
      },
    },
    {
      label: '启动时检查更新',
      type: 'checkbox',
      checked: prefs?.get().updateAutoCheck !== false,
      click: (item) => {
        prefs.patch({ updateAutoCheck: Boolean(item.checked) });
        logger.info(`启动时检查更新：${item.checked ? '开' : '关'}`);
      },
    },
    { type: 'separator' },
    { label: '打开启动文件夹', click: () => openStartupFolder(dirs.startupDir) },
    { label: '退出 ZXDesk', click: () => quitApp() },
  ];
}

/**
 * 打开启动文件夹（设置菜单里那一项）。
 *
 */
function openStartupFolder(startupDir) {
  try {
    if (!fs.existsSync(startupDir)) {
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: '启动文件夹不存在',
        message: '还没创建过开机自启的快捷方式，所以启动文件夹里没有东西',
        detail: startupDir,
        buttons: ['好'],
      });
      return;
    }
    const err = shell.openPath(startupDir);
    Promise.resolve(err).then((message) => {
      if (!message) return; // 空字符串 = 成功
      logger.warn(`打开启动文件夹失败：${message}`);
      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '打不开启动文件夹',
        message: message,
        detail: startupDir,
        buttons: ['好'],
      });
    });
  } catch (e) {
    logger.error('打开启动文件夹异常', e);
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '打不开启动文件夹',
      message: e.message,
      detail: startupDir,
      buttons: ['好'],
    });
  }
}

function createDesktopShortcut() {
  if (!app.isPackaged) {
    logger.warn('开发态不创建快捷方式（target 会指向 electron 二进制）');
    return;
  }
  const file = shortcutDirs().desktop;
  try {
    const ok = shell.writeShortcutLink(file, shortcutOperation(fs.existsSync(file)), shortcutArgs());
    if (ok) {
      logger.info(`桌面快捷方式已创建：${file}`);
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: '已创建',
        message: '已在桌面创建快捷方式',
        detail: file,
        buttons: ['好'],
      });
    } else {
      logger.error(`创建快捷方式失败：${file}`);
      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '创建失败',
        message: '创建快捷方式失败（返回 false）',
        detail: `路径：${file}\n如果被安全软件拦了，请允许后再试一次。`,
        buttons: ['好'],
      });
    }
  } catch (e) {
    logger.error('创建快捷方式异常', e);
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '创建失败',
      message: '创建快捷方式时出错',
      detail: `${e.message}\n\n路径：${file}`,
      buttons: ['好'],
    });
  }
}

/** 开机自启 = 启动文件夹里放/删 .lnk（⛔ 不写注册表）。 */
function setAutoStart(enabled) {
  if (!app.isPackaged) {
    logger.warn('开发态不改开机自启');
    return;
  }
  const file = shortcutDirs().startup;
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const ok = shell.writeShortcutLink(file, shortcutOperation(fs.existsSync(file)), shortcutArgs());
      logger.info(`开机自启：${ok ? '已开' : '开失败'}（${file}）`);
      if (!ok) {
        dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: '开机自启设置失败',
          message: '写入启动文件夹失败（返回 false）',
          detail: file,
          buttons: ['好'],
        });
      }
    } else {
      fs.rmSync(file, { force: true });
      logger.info(`开机自启：已关（${file}）`);
    }
  } catch (e) {
    logger.error('设置开机自启失败', e);
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '开机自启设置失败',
      message: e.message,
      detail: file,
      buttons: ['好'],
    });
  }
}

/** 帮助菜单里的公告条目：有未读就把条数写进菜单文字。 */
function noticeMenuLabel() {
  const unread = controller?.getState()?.notices?.unread || 0;
  return unread > 0 ? `公告（${unread} 条未读）` : '公告';
}

/** 「帮助 → 检查更新」是否要标「有新版本」：菜单是点开时现构建的，读的是最新状态。 */
function hasUpdate() {
  const updater = controller?.getState()?.update;
  return Boolean(updater && updater.available && !updater.skipped);
}

/**
 * 顶栏文字菜单（文件 / 查看 / 工具 / 帮助）。
 *
 */
function showMenu(which) {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const act = (type) => () => fire(() => controller?.action(type), `菜单动作失败：${type}`);
  const zoom = (delta) => {
    try {
      const wc = remoteView?.webContents;
      if (!wc) return;
      if (delta === 0) wc.setZoomLevel(0);
      else wc.setZoomLevel(Math.max(-3, Math.min(3, (wc.getZoomLevel?.() || 0) + delta)));
    } catch (e) {
      logger.error('缩放失败', e);
    }
  };

  const state = controller?.getState() || {};
  const connected = state.screen === 'browsing' || state.screen === 'access';
  const openInfo = (doc) => () => fire(() => openInfoWindow(doc), `打开${INFO_DOCS[doc]?.title || '信息'}失败`);
  const openLogDir = () => shell.openPath(path.dirname(files.bootLog)).catch((e) => logger.error('打开日志目录失败', e));

  /** 「切换账号」菜单项：直接打开弹窗（不再是子菜单列表 —— 列表在弹窗里，且能在那里新增账号）。 */
  const openAccounts = () => fire(() => controller?.openAccounts(), '打开切换账号失败');

  const helpItems = [
    {
      // 菜单是点开时现构建的，所以未读条数能实时读到
      label: noticeMenuLabel(),
      click: () => fire(() => controller?.openNotice(), '打开公告失败'),
    },
    { type: 'separator' },
    { label: '许可协议…', click: openInfo('eula') },
    { label: '更新日志…', click: openInfo('releases') },
    { label: '打赏与支持…', click: openInfo('donate') },
    { type: 'separator' },
    {
      label: '复制诊断',
      click: () => {
        clipboard.writeText(controller?.diagnosticsText() || '');
        logger.info('诊断信息已复制');
      },
    },
    {
      label: `关于 ZXDesk（${app.getVersion()}）`,
      click: () =>
        dialog.showMessageBox(win, {
          type: 'info',
          title: '关于 ZXDesk',
          message: `ZXDesk 工作台 ${app.getVersion()}`,
          detail: `Electron ${process.versions.electron}\nChromium ${process.versions.chrome}\nNode ${process.versions.node}\n\n数据目录：${dataPaths.dir}`,
          buttons: ['好'],
        }),
    },
  ];

  const templates = {
    // ── 文件(F)：连接、账号、退出 ──
    file: [
      { label: '连接信息…', enabled: connected, click: act('panel.open') },
      { label: '换个地址…', click: act('panel.changeAddress') },
      { type: 'separator' },
      { label: '切换账号…', click: openAccounts },
      { type: 'separator' },
      { label: '退出登录…', enabled: connected, click: act('panel.logout') },
      { type: 'separator' },
      { label: '退出', role: 'quit' },
    ],
    // ── 查看(V)：导航与缩放（Windows 应用的「视图」菜单同款） ──
    view: [
      { label: '刷新 (F5 / Ctrl+R)', enabled: connected, click: act('toolbar.reload') },
      { type: 'separator' },
      { label: '后退 (Alt+←)', enabled: Boolean(remoteView?.canGoBack?.()), click: act('toolbar.back') },
      { label: '前进 (Alt+→)', enabled: Boolean(remoteView?.canGoForward?.()), click: act('toolbar.forward') },
      { type: 'separator' },
      { label: '放大', click: () => zoom(0.5) },
      { label: '缩小', click: () => zoom(-0.5) },
      { label: '重置缩放', click: () => zoom(0) },
    ],
    // ── 工具(T)：设置、日志、更新 ──
    tools: [
      { label: '设置', submenu: settingsMenuTemplate() },
      { type: 'separator' },
      { label: '打开日志目录', click: openLogDir },
      { type: 'separator' },
      {
        // DSH 同款：有新版本就在菜单项上标出来（浏览网页时没有提示条，这里是唯一信号）
        label: `检查更新${hasUpdate() ? '（有新版本）' : ''}…`,
        click: () => fire(() => controller?.openUpdate(), '检查更新失败'),
      },
    ],
    help: helpItems,
  };

  const raw = templates[which];
  if (!raw) return;
  const template = typeof raw === 'function' ? raw() : raw;
  Menu.buildFromTemplate(template).popup({ window: win });
}

app.on('second-instance', () => {
  logger.info('第二个实例启动，聚焦已有窗口');
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => {
  if (!isQuitting && prefs?.get().closeToTray) {
    logger.info('窗口都关了，但「关闭到托盘」开着 —— 进程留在托盘');
    return;
  }
  logger.info('所有窗口已关闭，退出');
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  try {
    controller?.flow?.close?.();
  } catch {
    /* 退出时失败无需处理 */
  }
  // 本机代理只监听回环，进程退出即失效；这里显式停一次，免得端口留在半开状态
  try {
    sessionProxy?.proxy?.stop?.();
  } catch {
    /* 退出时失败无需处理 */
  }
});

async function isSafeStorageAvailable() {
  try {
    if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') return await safeStorage.isAsyncEncryptionAvailable();
    return Boolean(safeStorage.isEncryptionAvailable?.());
  } catch {
    return false;
  }
}
