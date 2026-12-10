'use strict';
/**
 * paths.js —— 数据目录里各子目录的单一出处
 *
 * 功能：附件 / 聊天图片 / AI 记录 / 自动备份的落点收在一处，业务只从这里取路径。
 * 新结构由 `core/compat/` 从老结构搬来；这里保留回退（新不在、老还在 ⇒ 用老），不丢数据。
 *
 * @author zx
 * @date 2026-11-24
 * @since 0.9.11
 * 相关：docs/公共/架构文档/02-存储层与数据模型.md
 */

const fs = require('node:fs');
const path = require('node:path');

/** 新结构里的子目录名（相对数据目录） @type {Object.<string, string>} */
const SUB = {
  files: 'files',
  teamwork: path.join('files', 'teamwork'),
  chat: path.join('files', 'teamwork-chat'),
  logs: 'logs',
  autoBackup: 'db-bak',
  manualBackup: 'backup',
};

/** 老结构里的位置（只在回退时用；搬迁由 `core/compat/` 负责） @type {Object.<string, string>} */
const LEGACY = {
  teamwork: 'teamwork',
  chat: 'teamwork-chat',
};

/** AI 记录文件名（老结构里就在数据目录根，判据与 `core/logs.js` 的白名单同一份） */
const AI_LOG_RE = /^ai-\d+\.log$/;

/**
 * 功能：判断某个路径是不是存在的目录。
 * @param {string} p - 绝对路径
 * @returns {boolean} 是目录返回 true
 */
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (_e) {
    return false;
  }
}

/**
 * 功能：新位置在就用新的，否则老位置还在就用老的，都不在用新位置（首次创建走这条）。
 * @param {string} next - 新结构路径
 * @param {?string} prev - 老结构路径
 * @returns {string} 生效路径
 */
function pick(next, prev) {
  if (isDir(next)) return next;
  if (prev && isDir(prev)) return prev;
  return next;
}

/**
 * 功能：日志目录 —— 新结构是 `logs/`；老结构的日志摊在数据目录根，迁移没跑成时仍读那里。
 * @param {string} d - 数据目录
 * @returns {string} 生效的日志目录
 */
function pickLogs(d) {
  const next = path.join(d, SUB.logs);
  if (isDir(next)) return next;
  try {
    if (fs.readdirSync(d).some((f) => AI_LOG_RE.test(f))) return d;
  } catch (_e) {
    /* 目录还读不了（首次启动）⇒ 按新结构算 */
  }
  return next;
}

/**
 * 功能：算出这份数据目录的目录布局（自动备份与迁移快照恒指新结构）。
 * @param {string} dataDir - 数据目录
 * @returns {{dataDir: string, filesDir: string, teamworkDir: string, chatDir: string,
 *   logsDir: string, autoBackupDir: string, manualBackupDir: string}} 各目录绝对路径
 */
function layoutOf(dataDir) {
  const d = path.resolve(dataDir);
  const at = (rel) => path.join(d, rel);
  return {
    dataDir: d,
    filesDir: at(SUB.files),
    teamworkDir: pick(at(SUB.teamwork), at(LEGACY.teamwork)),
    chatDir: pick(at(SUB.chat), at(LEGACY.chat)),
    logsDir: pickLogs(d),
    // 自动备份与迁移快照只往新结构写：老文件留在根上不碍事，迁移失败时功能也照常
    autoBackupDir: at(SUB.autoBackup),
    manualBackupDir: at(SUB.manualBackup),
  };
}

/**
 * 功能：某个模块的默认附件根（新结构 `files/[<库>/]<模块>/`），老结构回退到 `[<库>/]<模块>/`。
 * @param {string} dataDir - 数据目录
 * @param {string} dbName - 库名（`'main'` 或分库名）
 * @param {string} moduleName - 模块名
 * @returns {string} 绝对路径
 */
function moduleFilesRoot(dataDir, dbName, moduleName) {
  const d = path.resolve(dataDir);
  const cur = dbName === 'main' ? path.join(d, SUB.files, moduleName) : path.join(d, SUB.files, dbName, moduleName);
  const prev = dbName === 'main' ? path.join(d, moduleName) : path.join(d, dbName, moduleName);
  return pick(cur, prev);
}

module.exports = { SUB, LEGACY, isDir, pick, layoutOf, moduleFilesRoot };
