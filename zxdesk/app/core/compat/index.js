'use strict';
/**
 * compat —— 后端兼容层：每个文件对应一次结构变更，只做「老结构 → 新结构」
 *
 * 功能：`runAll()` 按版本顺序跑目录结构迁移；新装（根上没有老结构）只扫一遍、什么都不搬。
 * ⛔ 这个目录只放兼容代码，不放业务逻辑：业务读路径一律走 `core/paths.js`。
 *
 * @author zx
 * @date 2026-11-24
 * @since 0.9.11
 * 相关：docs/公共/架构文档/02-存储层与数据模型.md
 */

const v0_9_10 = require('./v0_9_10.js');

/**
 * 功能：依次跑全部兼容迁移，返回每段的报告（供启动日志与测试断言）。
 * @param {string} dataDir - 数据目录
 * @param {Function} [log] - 日志函数 `(level, msg) => void`
 * @returns {{v0_9_10: Object}} 各版本的搬迁报告
 */
function runAll(dataDir, log) {
  return { v0_9_10: v0_9_10.migrate(dataDir, log) };
}

module.exports = { runAll };
