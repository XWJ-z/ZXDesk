/**
 * core/reward.js —— 「助力」那一块（关于页左卡 ＋ 右栏的助力名单）
 *
 * 功能：给「关于」这一屏出三块 HTML —— `rewardCardHtml()` 是左边的助力码卡，
 *      `donorsPanelHtml()` 是右边那张助力名单（名单是悬浮胶囊），`altPayHtml()` 是两张收款小码。
 *      `bindRewardTilt()` 给名单舞台挂「鼠标移动时胶囊跟着倾」的动效。两端写的是同一份。
 *
 * ⭐ 助力名单（`DONORS`）：**每次发版手动补**，新的写在**最前面**（时间倒序）。
 *      只记昵称 ＋ 可选一句 ＋ 日期，⛔ 不记真实姓名/联系方式，⛔ 不写没收到过的名字。
 *
 * @author zx
 * @date   2026-12-10
 * @since 0.9.11
 */

import { esc } from './dom.js';
import { QR_DIR } from './qr.js';

/**
 * 品牌图标的目录（绝对路径，从本模块自身的 URL 反推）—— 与二维码分开存，
 * 免得「二维码」和「谁的图标」混在一个夹子里。
 * @type {string}
 */
const SPONSOR_DIR = new URL('../assets/sponsors/', import.meta.url).pathname;

/** 助力名单 —— 新的一律补在**最后**（按时间升序显示，先来的排前面）；face 是表情、meta 是金额那半句、at 是日期（都可选）。 @type {Array.<{name: string, face?: string, meta?: string, at?: string}>} */
export const DONORS = [
  { name: '在线铁驭不会梦见bt-7274', meta: '打赏 1 元', at: '2026-12-10' },
  { name: '好困好困好困', meta: '打赏 6.66 元', at: '2026-12-10' },
  { name: '清零', meta: '打赏 1 元', at: '2026-12-07' },
];

/** 品牌 / 团队赞助名单 —— 比 `DONORS` 多两个可选字段：`logo`（`assets/sponsors/` 下的文件名）与 `note`（整行说明）。 @type {Array.<{name: string, logo?: string, face?: string, meta?: string, note?: string, at?: string}>} */
export const SPONSORS = [
  {
    name: 'AI 开发工作台',
    logo: 'ai-dev-workbench.png',
    meta: '本项目的开发工具',
    note: '本项目使用飞牛应用 - AI 开发工作台 开发！AI 开发工作台把飞牛 NAS 变成 7×24 小时在线的专业开发工具，前往 Q 群：1130746302 咨询。',
    at: '2026-12',
  },
];

/**
 * 功能：按时间**升序**给出某份名单（先来的排在前面，名次也就是「第几位」）。
 *      名次就是这张表的顺序，⛔ 别在模板里再排一次。
 * @param {Array.<{name: string, at?: string}>} list - 要排的名单（`DONORS` / `SPONSORS`）
 * @returns {Array.<{name: string, at?: string}>} 排好序的名单
 */
function sortedByTime(list) {
  return [...list].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
}

/**
 * 功能：渲染一份名单的列表行（每行可悬停 / 可键盘聚焦）；空名单给一行虚线提示，⛔ 不许空白块。
 *      两张名单（助力 / 品牌赞助）共用这一份行模板 —— ⛔ 别各写一遍。
 * @param {Array.<{name: string, face?: string, meta?: string, at?: string}>} list - 已排好序的名单
 * @param {string} emptyText - 空名单时那一行字
 * @returns {string} `<li>` 列表项
 */
function rowsHtml(list, emptyText, logoDir) {
  if (!list.length) {
    return `<li class="rw-donor is-empty">${esc(emptyText)}</li>`;
  }
  return list
    .map((d, i) => {
      // 品牌行用图标（有 `logo` 时），个人行用表情 —— 两种都住同一行模板
      const mark =
        d.logo && logoDir
          ? `<img class="rw-logo" src="${logoDir}${esc(d.logo)}" alt="" loading="lazy" />`
          : `<span class="rw-face" aria-hidden="true">${esc(d.face || '🙂')}</span>`;
      return `<li class="rw-donor" tabindex="0">
        <span class="rw-rank" aria-hidden="true">${i + 1}</span>
        ${mark}
        <span class="rw-main">
          <span class="rw-name">${esc(d.name)}</span>
          <span class="rw-meta">${[d.meta, d.at].filter(Boolean).map((x) => esc(x)).join(' · ')}</span>
        </span>
        <span class="rw-go" aria-hidden="true">♥</span>
        ${d.note ? `<span class="rw-note">${esc(d.note)}</span>` : ''}
      </li>`;
    })
    .join('');
}

/**
 * 功能：渲染「感谢名单」（个人助力）的列表行。
 * @returns {string} `<li>` 列表项
 */
function donorsHtml() {
  return rowsHtml(sortedByTime(DONORS), '虚位以待 —— 助力时备注昵称，下一个名字就会出现在这里', '');
}

/**
 * 功能：渲染「品牌赞助名单」的列表行（有 `logo` 的用图标，说明另起一行）。
 * @returns {string} `<li>` 列表项
 */
function sponsorsHtml() {
  return rowsHtml(sortedByTime(SPONSORS), '品牌 / 团队愿意一起把它做得更好 —— 名字会写在这里', SPONSOR_DIR);
}

/**
 * 功能：左侧「助力」卡（助力码 ＋ 金句 ＋ 扫码提示 ＋ 不助力也照用的那句）。
 * @returns {string} 卡片 HTML
 */
export function rewardCardHtml() {
  return `<section class="rw-card">
      <h3 class="rw-title"><span aria-hidden="true">♥</span> 助力 ZX</h3>
      <p class="rw-lead">
        帮你把散在 NAS 里的账号、日程、资产管明白 —— 这件事想一直免费做下去。<br />
        愿意的话，用一杯咖啡的钱助力它变得更好 ☕
      </p>
      <figure class="rw-qr">
        <img src="${QR_DIR}reward.png" alt="微信助力码" loading="lazy" />
      </figure>
      <p class="rw-motto">「你的数据，永远留在自己手里」</p>
      <p class="rw-hint">微信扫一扫 · 金额随意</p>
      <p class="rw-note">不助力也完全不影响使用，感谢每一位用户。</p>
    </section>`;
}

/**
 * 功能：右侧「感谢名单」卡 —— 列表由 `bindRewardTilt()` 挂「跟随鼠标的轻微倾斜」。
 * @param {string} groupNo - 交流群群号（由 `about.js` 传，群号仍只有那一份）
 * @returns {string} 卡片 HTML
 */
export function donorsPanelHtml(groupNo) {
  const count = DONORS.length;
  return `<section class="rw-sec rw-donor-card">
      <h4 class="rw-h">
        <span class="rw-h-ico" aria-hidden="true">✿</span> 感谢名单
        <small>${count ? `已收录 ${count} 位 · 按时间排序` : '虚位以待'}</small>
        <span class="rw-h-tip" aria-hidden="true">移动鼠标可互动</span>
      </h4>
      <div class="rw-stage">
        <ol class="rw-donor-list">${donorsHtml()}</ol>
      </div>
      <p class="rw-tip">名单随版本手动收录：助力时备注昵称，下一版就会出现在这里；不助力也永久免费使用 ❤</p>
      <p class="rw-tip">纯属个人自愿，不影响任何功能，也与飞牛官方无关。交流群 QQ ${esc(groupNo)}。</p>
    </section>`;
}

/**
 * 功能：右侧「品牌赞助名单」卡 —— 与「感谢名单」并列的第二张名单（个人助力 / 品牌赞助分开记）。
 * @param {string} groupNo - 交流群群号（由 `about.js` 传，群号仍只有那一份）
 * @returns {string} 卡片 HTML
 */
export function sponsorsPanelHtml(groupNo) {
  const count = SPONSORS.length;
  return `<section class="rw-sec rw-sponsor-card">
      <h4 class="rw-h">
        <span class="rw-h-ico" aria-hidden="true">❖</span> 品牌赞助名单
        <small>${count ? `已收录 ${count} 家 · 按时间排序` : '虚位以待'}</small>
      </h4>
      <div class="rw-stage">
        <ol class="rw-donor-list">${sponsorsHtml()}</ol>
      </div>
      <p class="rw-tip">品牌 / 团队愿意一起把这个数据管家做下去：进交流群 QQ ${esc(groupNo)} 或直接找作者，名字会写在这里。</p>
    </section>`;
}

/**
 * 功能：两张收款小码（支付宝 / 微信支付）—— 「助力码之外还想用别的」那一小块。
 * @returns {string} 一块 HTML
 */
export function altPayHtml() {
  return `<section class="rw-sec">
      <h4 class="rw-h">也可以用</h4>
      <div class="rw-qrs">
        <figure class="rw-qr-sm">
          <img src="${QR_DIR}alipay.png" alt="支付宝收款码" loading="lazy" />
          <figcaption>支付宝</figcaption>
        </figure>
        <figure class="rw-qr-sm">
          <img src="${QR_DIR}wechat.png" alt="微信支付收款码" loading="lazy" />
          <figcaption>微信支付</figcaption>
        </figure>
      </div>
      <p class="rw-tip">纯属个人自愿，不影响任何功能，也与飞牛官方无关。</p>
    </section>`;
}

/**
 * 功能：给名单舞台挂「鼠标移动 ⇒ 胶囊轻微倾斜」的动效（重复调用安全）。
 *
 * 说明：只在悬停/移动时算，离开回正；`prefers-reduced-motion` 下整条跳过（不做假动效）。
 * @param {?Element} root - 屏正文 / 抽屉正文的根节点（里面可能有多个 `.rw-stage`）
 * @returns {void}
 */
export function bindRewardTilt(root) {
  if (!root) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  root.querySelectorAll('.rw-stage').forEach((stage) => {
    if (stage.__zxTilt) return;
    stage.__zxTilt = true;
    const caps = stage.querySelector('.rw-donor-list');
    let raf = 0;
    const apply = (rx, ry) => {
      if (caps) caps.style.transform = `rotateX(${rx}deg) rotateY(${ry}deg)`;
    };
    stage.addEventListener('mousemove', (ev) => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const r = stage.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const px = (ev.clientX - r.left) / r.width - 0.5;
        const py = (ev.clientY - r.top) / r.height - 0.5;
        apply((-py * 14).toFixed(2), (px * 18).toFixed(2));
      });
    });
    stage.addEventListener('mouseleave', () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      apply(0, 0);
    });
  });
}
