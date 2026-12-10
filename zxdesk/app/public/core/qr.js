/**
 * core/qr.js —— 二维码图片目录（唯一一份）
 *
 * 功能：从本模块自身的 URL 反推 `assets/qr/` 的**绝对路径**。关于页（`core/about.js`）
 *      与赞赏（`core/reward.js`）都从这里取 —— 两端 / 两个文件各算一份就是「同一批图片、
 *      两种写法」，换目录时只能改到一半。
 *
 * 说明：⚠️ 必须是绝对路径：电脑版页面在 `/`、手机版在 `/mobile/`，相对路径会指到两个地方；
 *      MIME 表也只认 `.png` / `.svg`，别的类型浏览器会下载而不是显示。
 *
 * @author zx
 * @date   2026-12-10
 * @since 0.9.11
 */

/** @type {string} */
export const QR_DIR = new URL('../assets/qr/', import.meta.url).pathname;
