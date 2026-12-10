/**
 * core/seen-version.js —— 「这一版的关于页看过没有」
 *
 * 功能：`shouldShowAbout(version, storage)` 判断启动时要不要自动落到「关于我们」，
 *      并把这一版记下来 —— 同一版本后续打开不再打扰。两端共用这一条判据。
 *
 * 说明：⭐ 用途是「更新后的第一次打开，让助力名单被看见」；
 *      记录按浏览器存（localStorage）：换设备 / 清缓存会再看一次，不可怕。
 *      ⚠️ 读写失败（隐私模式 / 没有 storage）一律**不跳** —— 宁可不弹，也不要每次打开都跳。
 *
 * @author zx
 * @date   2026-12-10
 * @since 0.9.11
 */

/** @type {string} */
export const SEEN_KEY = 'zx.about.seen';

/**
 * 功能：判断这一版是否还没看过；未看过则记下（下次同版本不再返回 true）。
 * @param {?string} version - 当前版本号（含打包轮次，如 `0.9.11-010`）；空值一律不跳
 * @param {?{getItem: Function, setItem: Function}} storage - 默认 `localStorage`（测试可注入）
 * @returns {boolean} 要不要自动进「关于我们」
 */
export function shouldShowAbout(version, storage) {
  if (!version) return false;
  const box = storage || (typeof localStorage === 'undefined' ? null : localStorage);
  if (!box) return false;
  let seen;
  try {
    seen = box.getItem(SEEN_KEY);
  } catch (_e) {
    return false;
  }
  if (seen === version) return false;
  try {
    box.setItem(SEEN_KEY, version);
  } catch (_e) {
    return false;
  }
  return true;
}
