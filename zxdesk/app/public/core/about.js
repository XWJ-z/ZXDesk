/**
 * core/about.js —— 「关于我们」与「联系与反馈」两份内容
 *
 * 功能：电脑版「设置 / 刷新」上面那两颗按钮打开的弹窗、手机版「更多」里那两张卡打开的
 * 底部抽屉，**共用这一份内容** —— 链接、平台介绍、二维码路径都只写在这里，
 * 两端各写一份必然漂（平台状态改了忘改一边，界面就自相矛盾）。
 *
 * @author zx
 * @date   2026-10-27
 * @since 0.9.11
 */

import { esc } from './dom.js';
import { QR_DIR } from './qr.js';
// ⭐ 赞赏（左卡 ＋ 名单 ＋ 两张小码）单独一份：文案与名单只在 `core/reward.js` 里维护
import { altPayHtml, donorsPanelHtml, rewardCardHtml, sponsorsPanelHtml } from './reward.js';

/** 二维码图片所在目录 —— 唯一一份在 `core/qr.js`（关于页与赞赏共用，⛔ 别在这里再算一遍）。 */
export { QR_DIR };

/**
 * 对外链接 —— 产品自己的公开地址（官网 / 开源仓库 / 安装包）。
 * @type {{site: string, github: string, pan: string}}
 */
export const LINKS = Object.freeze({
  site: 'https://zxdesk.xwjznh.cn/',
  github: 'https://github.com/XWJ-z/ZXDesk',
  pan: 'https://pan.baidu.com/s/1vJ5lUMSYJ7TXbFOptu44_g?pwd=c6fr',
});

/** 交流群群号（QQ）—— 与二维码图片是同一件事的两种入口。 @type {string} */
export const GROUP_NO = '793792797';

/**
 * 各端一句话介绍。
 * @type {Array.<{name: string, state: string, note: string}>}
 */
const PLATFORMS = [
  {
    name: '飞牛 fnOS',
    state: '已上线',
    note: '原生应用，在飞牛应用中心搜「zx一站式数据管家」装。数据、账号、备份全在这台 NAS 里。',
  },
  {
    name: 'Windows',
    state: '已上线',
    note: 'Windows桌面应用，登录连接飞牛NAS使用，后续还将支持离线使用。',
  },
  {
    name: '安卓',
    state: '已上线',
    note: '安卓应用，登录连接飞牛NAS使用，后续还将支持离线使用、自动任务识别与记账。',
  },
  {
    name: 'Edge 扩展',
    state: '可用',
    note: 'Edge浏览器扩展程序，收藏夹常驻侧边栏，方便使用。',
  },
  { name: '鸿蒙', state: '规划中', note: '鸿蒙app开发中，请耐心等待。' },
];

/**
 * 功能：渲染「关于我们」的正文（两端共用同一份 HTML）。
 *
 * 说明：版式是**两栏**：上面一条应用信息头（名字 ＋ 一句话 ＋ 三枚小徽章），
 *      下面左栏是赞赏码卡、右栏是赞赏名单与各平台 / 下载入口。
 *      ⭐ 动效（名单胶囊跟着鼠标倾）由宿主在打开弹层后调 `bindRewardTilt()` 挂。
 *
 * @returns {string} 正文 HTML
 */
export function aboutBodyHtml() {
  const plats = PLATFORMS.map(
    (p) => `<li>
          <span class="about-pname">${esc(p.name)}</span>
          <span class="about-pstate${p.state === '规划中' ? ' off' : ''}">${esc(p.state)}</span>
          <span class="about-pnote">${esc(p.note)}</span>
        </li>`,
  ).join('');

  return `<div class="about">
      <div class="ab-head">
        <span class="ab-logo" aria-hidden="true">ZX</span>
        <div class="ab-id">
          <h3 class="ab-name">zx一站式数据管家</h3>
          <p class="ab-slogan">
            zx一站式数据管家是装在自己 NAS 上的私有化数据工作台：任务、收藏夹、密码库、课表、记账、资产都在一台机器里。
            每个账号一份数据、互不可见，不注册云端账号，也没有会员和订阅。
          </p>
        </div>
        <ul class="ab-badges">
          <li>永久免费</li>
          <li>数据只在本机</li>
          <li>不联网上传</li>
        </ul>
      </div>

      <div class="ab-notice">
        <h4>开发者致歉与维护说明</h4>
        <p>
          由于近期个人身体抱恙且精力受限，本软件将暂时进入低频维护状态（仅修复严重 Bug，暂缓新功能开发）。此前收到的许多优秀建议，暂时无力实现，在此向大家深表歉意。感谢大家一直以来的喜欢与包容。
        </p>
      </div>

      <div class="ab-grid">
        <aside class="ab-left">
          ${rewardCardHtml()}

          <h4 class="about-h">各平台</h4>
          <ul class="about-plats">${plats}</ul>
        </aside>

        <div class="ab-main">
          ${donorsPanelHtml(GROUP_NO)}
          ${sponsorsPanelHtml(GROUP_NO)}

          <h4 class="about-h">下载与源码</h4>
          <div class="about-links">
            <a class="about-link" href="${esc(LINKS.site)}" target="_blank" rel="noopener noreferrer">
              <span class="about-lk-main">项目官网<small>功能介绍、使用教程与更新记录</small></span>
              <span class="about-lk-go" aria-hidden="true">↗</span>
            </a>
            <a class="about-link" href="${esc(LINKS.github)}" target="_blank" rel="noopener noreferrer">
              <span class="about-lk-main">开源地址<small>GitHub · 源码、提交记录与 issue</small></span>
              <span class="about-lk-go" aria-hidden="true">↗</span>
            </a>
            <a class="about-link" href="${esc(LINKS.pan)}" target="_blank" rel="noopener noreferrer">
              <span class="about-lk-main">百度网盘下载<small>四端安装包 · 提取码 c6fr</small></span>
              <span class="about-lk-go" aria-hidden="true">↗</span>
            </a>
          </div>

          ${altPayHtml()}
        </div>
      </div>
    </div>`;
}

/**
 * 功能：单张二维码卡片（`group` = 交流群，`form` = 问题收集表）—— 给**实验室顶部三入口**用。
 *      弹窗里就一块二维码 ＋ 一句说明。这里**只导出这一块**，因为群号与图片路径只有本文件一份
 *      （⛔ 两端各写一份必然漂：换群号时忘改一边，界面就自相矛盾）。
 *      ⚠️ 二维码图片仍是本地 PNG，路径走 `QR_DIR`（理由见文件头：MIME 表只认 .png/.svg）。
 * @param {'group'|'form'} kind - 要哪一张
 * @returns {string} 一块 `<figure>` 的 HTML
 */
export function qrBlockHtml(kind) {
  const isGroup = kind !== 'form';
  const src = `${QR_DIR}${isGroup ? 'community.png' : 'form.png'}`;
  const cap = isGroup ? `zx一站式数据管家交流群 · ${GROUP_NO}` : '问题收集表（腾讯问卷）';
  const alt = isGroup ? 'zx一站式数据管家交流群二维码' : '问题收集表二维码';
  return `<figure class="about-qr about-qr-wide">
      <img src="${src}" alt="${alt}" loading="lazy" />
      <figcaption>${esc(cap)}</figcaption>
    </figure>`;
}

/**
 * 功能：渲染「联系与反馈」的正文（两端共用同一份 HTML）。
 *
 * 说明：⚠️ 两块二维码**上下排**，不并排 —— 群卡片是竖长的、问卷是方的，并排会把群卡片
 *      压成一条缝（二维码小到扫不出来）。形状差得多的东西不要硬塞进同一行。
 *
 * @returns {string} 正文 HTML
 */
export function contactBodyHtml() {
  return `<div class="about">
      <h4 class="about-h">交流群</h4>
      <p class="about-note">
        有问题先进群问，更新与踩坑也在群里说。QQ 群号 <b>${esc(GROUP_NO)}</b> —— 也可以在 QQ 里直接搜这个号。
      </p>
      <figure class="about-qr about-qr-wide">
        <img src="${QR_DIR}community.png" alt="zx一站式数据管家交流群二维码" loading="lazy" />
        <figcaption>zx一站式数据管家交流群 · ${esc(GROUP_NO)}</figcaption>
      </figure>

      <h4 class="about-h">问题反馈</h4>
      <p class="about-note">遇到问题、或者想提需求，扫这个码填一下，我会看。</p>
      <figure class="about-qr about-qr-wide">
        <img src="${QR_DIR}form.png" alt="问题收集表二维码" loading="lazy" />
        <figcaption>问题收集表（腾讯问卷）</figcaption>
      </figure>

      <p class="about-note about-tip">
        报问题时把版本号一起写上（设置 →「版本数据」里能看到），再配一张截图 —— 能省好几轮来回。
      </p>
    </div>`;
}
