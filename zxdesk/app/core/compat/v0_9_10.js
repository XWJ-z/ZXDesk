'use strict';
/**
 * v0_9_10.js —— 老数据目录结构搬进 `files/` / `logs/` / `db-bak/`
 *
 * 功能：把摊在数据目录上的协作附件、聊天图片、AI 记录、自动备份，搬进各自子目录。
 * 只改位置、⛔ 不删内容；目标同名已存在时跳过并记下来，⛔ 绝不覆盖。
 *
 * @author zx
 * @date 2026-11-24
 * @since 0.9.11
 * 相关：docs/公共/架构文档/02-存储层与数据模型.md
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../paths.js');

/** 自动备份 / 手工快照的文件名（`zxdesk.db.bak-v…` 与 JSON 后端的 `zxdesk.json.bak-…`） */
const BACKUP_RE = /^zxdesk(-ledger|-lab)?\.(db|json)\.bak-/;

/**
 * 功能：把 `src` 目录里的条目搬进 `dst` —— 目标不存在就整体搬，已存在就逐项合并。
 * @param {string} src - 源目录
 * @param {string} dst - 目标目录
 * @param {Object} report - 结果报告（`moved` / `skipped` / `errors`）
 * @returns {void}
 */
function moveDir(src, dst, report) {
  if (!paths.isDir(src)) return;
  if (!fs.existsSync(dst)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    report.moved.push(`${src} → ${dst}`);
    return;
  }
  for (const name of fs.readdirSync(src)) {
    const from = path.join(src, name);
    const to = path.join(dst, name);
    if (fs.existsSync(to)) {
      report.skipped.push(`${from}（目标已有同名项，未覆盖）`);
      continue;
    }
    fs.renameSync(from, to);
    report.moved.push(`${from} → ${to}`);
  }
  // 只删「已经空了」的源目录；非空（含被跳过的项）就留着
  try {
    fs.rmdirSync(src);
  } catch (_e) {
    /* 还有未搬走的东西 ⇒ 保留 */
  }
}

/**
 * 功能：把 `dir` 根上名字命中 `re` 的**文件**搬进 `dstDir`（子目录不搬）。
 * @param {string} dir - 源目录
 * @param {RegExp} re - 文件名判定
 * @param {string} dstDir - 目标目录
 * @param {Object} report - 结果报告
 * @returns {void}
 */
function moveFiles(dir, re, dstDir, report) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_e) {
    return;
  }
  const hit = names.filter((n) => re.test(n));
  if (!hit.length) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of hit) {
    const from = path.join(dir, name);
    const to = path.join(dstDir, name);
    try {
      if (!fs.statSync(from).isFile()) continue;
    } catch (_e) {
      continue;
    }
    if (fs.existsSync(to)) {
      report.skipped.push(`${from}（目标已有同名项，未覆盖）`);
      continue;
    }
    try {
      fs.renameSync(from, to);
      report.moved.push(`${from} → ${to}`);
    } catch (e) {
      report.errors.push(`${from}：${(e && e.message) || e}`);
    }
  }
}

/**
 * 功能：把老结构一次性搬成新结构（幂等：老位置不在就什么都不做）。
 * @param {string} dataDir - 数据目录
 * @param {Function} [log] - 日志函数 `(level, msg) => void`
 * @returns {{moved: Array.<string>, skipped: Array.<string>, errors: Array.<string>}} 搬迁报告
 */
function migrate(dataDir, log) {
  const d = path.resolve(dataDir);
  const report = { moved: [], skipped: [], errors: [] };
  const step = (label, fn) => {
    try {
      fn();
    } catch (e) {
      report.errors.push(`${label}：${(e && e.message) || e}`);
    }
  };

  // ⚠️ 目标一律用**绝对的新结构路径**，⛔ 不用 `layoutOf()` 的返回值：
  //    它带「新不在、老还在 ⇒ 用老的」回退，搬运途中会把源当成目标（结果一条都搬不走）。
  step('自动备份', () => moveFiles(d, BACKUP_RE, path.join(d, paths.SUB.autoBackup), report));
  step('协作附件', () => moveDir(path.join(d, paths.LEGACY.teamwork), path.join(d, paths.SUB.teamwork), report));
  step('聊天图片', () => moveDir(path.join(d, paths.LEGACY.chat), path.join(d, paths.SUB.chat), report));
  step('AI 记录', () => moveFiles(d, /^ai-\d+\.log$/, path.join(d, paths.SUB.logs), report));
  // 实验室库的默认附件根：`<数据目录>/lab/secrets` → `<数据目录>/files/lab/secrets`
  step('加密信息附件', () =>
    moveDir(path.join(d, 'lab', 'secrets'), path.join(d, paths.SUB.files, 'lab', 'secrets'), report),
  );

  if (typeof log === 'function') {
    if (report.moved.length) {
      log('info', `数据目录整理：已搬 ${report.moved.length} 项进 files/ · logs/ · db-bak/`);
    }
    for (const s of report.skipped) log('warn', `数据目录整理跳过：${s}`);
    for (const e of report.errors) log('warn', `数据目录整理失败：${e}`);
    if (!report.moved.length && !report.skipped.length && !report.errors.length) {
      log('info', '数据目录整理：已是新结构，无需搬迁');
    }
  }
  return report;
}

module.exports = { migrate, moveDir, moveFiles, BACKUP_RE };
