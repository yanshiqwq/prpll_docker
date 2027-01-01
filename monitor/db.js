/**
 * SQLite 持久化层（Node 24 内置 node:sqlite，零 npm 依赖）
 *
 * 职责：
 *  1. 将 PRPLL(gpuowl-*.log) 解析出的进度/速度点持久化，避免日志滚动或
 *     尾部读取窗口（8MB）导致的历史数据丢失。
 *  2. 首次运行时回溯导入当前日志中已有的全部历史点。
 *  3. 提供按时间范围 / 指数查询历史点的接口。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { GPUOWL_PROGRESS_RE, GPUOWL_CERT_PROGRESS_RE, parseGpuowlTs } = require('./gpuowl-parse');

/** 解析单行进度日志 -> 进度点（行格式不合法时返回 null） */
function parseProgressLine(line, worker) {
  let p = GPUOWL_PROGRESS_RE.exec(line);
  let isCert = false;
  if (!p) {
    p = GPUOWL_CERT_PROGRESS_RE.exec(line);
    isCert = !!p;
  }
  if (!p) return null;
  const exp = parseInt(p[3], 10);
  const iteration = parseInt(p[4], 10);
  const total = isCert ? parseInt(p[5], 10) : 0;
  const us = parseInt(isCert ? p[7] : p[6], 10);
  const ts = parseGpuowlTs(`${p[1]} ${p[2]}`);
  if (ts == null || !exp || !iteration) return null;
  return {
    ts,
    worker,
    exponent: exp,
    iteration,
    percent: total > 0 ? (iteration / total) * 100 : (iteration / exp) * 100,
    usPerIter: us > 0 ? us : null,
    itersPerSec: us > 0 ? 1e6 / us : null,
  };
}

class HistoryDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
  }

  /** 打开数据库并建表（幂等） */
  init() {
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    } catch (e) { /* 已存在 */ }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS prp_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,             -- epoch 毫秒
        worker INTEGER NOT NULL,
        exponent INTEGER NOT NULL,
        iteration INTEGER NOT NULL,
        percent REAL,
        us_per_iter INTEGER,
        iters_per_sec REAL
      );
      CREATE INDEX IF NOT EXISTS idx_prp_points_ts ON prp_points(ts);
      CREATE INDEX IF NOT EXISTS idx_prp_points_worker_ts ON prp_points(worker, ts);
      CREATE INDEX IF NOT EXISTS idx_worker_exp_ts ON prp_points(worker, exponent, ts);
      CREATE INDEX IF NOT EXISTS idx_prp_points_exp_ts ON prp_points(exponent, ts);
      -- 幂等导入：同一点重复扫描时跳过（解析器升级后可安全全量回扫）
      CREATE UNIQUE INDEX IF NOT EXISTS idx_prp_points_unique ON prp_points(ts, worker, exponent, iteration);

      -- 每个日志文件的增量导入游标：记录已处理的字节偏移
      CREATE TABLE IF NOT EXISTS import_cursor (
        file TEXT PRIMARY KEY,
        offset INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    return this;
  }

  /** 获取某文件的导入游标；不存在返回 null */
  getCursor(file) {
    if (!this.db) return null;
    const row = this.db.prepare('SELECT offset, size FROM import_cursor WHERE file = ?').get(file);
    return row || null;
  }

  /** 更新（或插入）导入游标 */
  setCursor(file, offset, size) {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO import_cursor(file, offset, size, updated_at) VALUES(?, ?, ?, ?)
         ON CONFLICT(file) DO UPDATE SET offset = excluded.offset, size = excluded.size, updated_at = excluded.updated_at`
      )
      .run(file, offset, size, Date.now());
  }

  /** 批量写入进度点 */
  insertPoints(rows) {
    if (!this.db || !rows.length) return;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO prp_points(ts, worker, exponent, iteration, percent, us_per_iter, iters_per_sec)
       VALUES(?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        stmt.run(r.ts, r.worker, r.exponent, r.iteration, r.percent, r.usPerIter, r.itersPerSec);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * 增量导入某个 gpuowl 日志文件。
   * 只在文件增大时解析新增字节；文件被截断/轮转时从开头重新扫描。
   * @param {boolean} [forceFull] 为 true 时强制全量扫描（忽略游标，用于初次回溯导入）
   * @returns 本次导入的点数
   */
  importLog(file, worker, forceFull = false) {
    if (!this.db) return 0;
    const filePath = path.join(this.dataDir || '', file);
    let size;
    try {
      size = fs.statSync(filePath).size;
    } catch (e) {
      return 0; // 文件不存在
    }
    const cursor = this.getCursor(file);
    let pos = !forceFull && cursor && size >= cursor.size ? cursor.offset : 0;
    if (pos === size && cursor?.size === size) return 0;
    const fd = fs.openSync(filePath, 'r');
    let complete = pos;
    let total = 0;
    try {
      const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, size - pos));
      let pending = Buffer.alloc(0);
      while (pos < size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) break; // Truncated during the read. Retry next poll.
        pos += n;
        const bytes = pending.length ? Buffer.concat([pending, buf.subarray(0, n)]) : buf.subarray(0, n);
        const end = bytes.lastIndexOf(10) + 1;
        pending = Buffer.from(bytes.subarray(end));
        if (!end) continue;
        const rows = [];
        for (const line of bytes.toString('utf8', 0, end).split('\n')) {
          const row = parseProgressLine(line, worker);
          if (row) rows.push(row);
        }
        this.insertPoints(rows);
        total += rows.length;
        complete = pos - pending.length;
      }
    } finally {
      fs.closeSync(fd);
    }
    this.setCursor(file, complete, size);
    return total;
  }

  /** 是否已初始化（存在任意已导入的进度点） */
  isInitialized() {
    if (!this.db) return false;
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM prp_points').get();
    return row && row.c > 0;
  }

  /** 遍历 dataDir 下所有 gpuowl-*.log，执行一次全量回溯导入（忽略游标） */
  fullImportAll() {
    if (!this.db) return { files: 0, points: 0 };
    let files = 0;
    let points = 0;
    let logs;
    try {
      logs = fs.readdirSync(this.dataDir || '.').filter((f) => /^gpuowl-(\d+)\.log$/.test(f)).sort();
    } catch (e) {
      return { files: 0, points: 0 };
    }
    for (const f of logs) {
      const m = /^gpuowl-(\d+)\.log$/.exec(f);
      const worker = parseInt(m[1], 10);
      try {
        const n = this.importLog(f, worker, true);
        if (n > 0) files++;
        points += n;
      } catch (e) {
        console.error(`[db] 全量导入 ${f} 失败:`, e.message);
      }
    }
    return { files, points };
  }

  /**
   * 查询历史点。
   * @param {object} opts { worker, exponent?, sinceMs?, untilMs?, limit? }
   * @returns Array<[tsEpoch, value, exponent]>（value 为 percent 或 iters_per_sec）
   */
  queryPoints(opts, metric) {
    if (!this.db) return [];
    const { worker = 0, exponent = null, sinceMs = null, untilMs = null, limit = 600 } = opts;
    let sql = `SELECT ts, exponent, percent, iters_per_sec FROM prp_points WHERE worker = ?`;
    const args = [worker];
    if (exponent != null) {
      sql += ` AND exponent = ?`;
      args.push(exponent);
    }
    // Keep one indexed lower bound. With two ts >= constraints SQLite
    // can restart every sample at the start of the whole time window.
    const lower = args.length;
    sql += ' AND ts >= ?';
    args.push(sinceMs ?? Number.MIN_SAFE_INTEGER);
    if (untilMs != null) {
      sql += ` AND ts <= ?`;
      args.push(untilMs);
    }
    const field = metric === 'speed' ? 'iters_per_sec' : 'percent';
    sql += ' AND ' + field + ' IS NOT NULL';
    const asc = sql + ' ORDER BY ts ASC LIMIT ?';
    const points = this.db.prepare(asc).all(...args, limit + 1);
    const tuple = r => [r.ts, r[field], r.exponent];
    if (points.length <= limit) return points.map(tuple);
    // Seek by indexed time across the entire requested interval. Never build
    // a JS array containing the full history just to draw a 600-point chart.
    const first = points[0];
    const last = this.db.prepare(sql + ' ORDER BY ts DESC LIMIT 1').get(...args);
    const seek = this.db.prepare(sql + ' ORDER BY ts ASC LIMIT 1');
    const out = [tuple(first)];
    for (let i = 1; i < limit - 1; i++) {
      const ts = first.ts + Math.round(i * (last.ts - first.ts) / (limit - 1));
      if (ts <= out.at(-1)[0]) continue;
      args[lower] = ts;
      const hit = seek.get(...args);
      if (hit && hit.ts < last.ts) out.push(tuple(hit));
    }
    if (limit > 1) out.push(tuple(last));
    return out;
  }

  /** 等距采样，最多 limit 点，保留首尾 */
  sample(points, limit) {
    if (points.length <= limit || limit < 2) return points;
    const step = (points.length - 1) / (limit - 1);
    const out = [];
    for (let i = 0; i < limit; i++) {
      out.push(points[Math.round(i * step)]);
    }
    out[limit - 1] = points[points.length - 1];
    return out;
  }

  /** 数据范围统计（用于校验/日志） */
  stats() {
    if (!this.db) return null;
    const row = this.db.prepare('SELECT COUNT(*) AS count, MIN(ts) AS minTs, MAX(ts) AS maxTs FROM prp_points').get();
    return row;
  }

  close() {
    if (this.db) {
      try { this.db.close(); } catch (e) { /* ignore */ }
      this.db = null;
    }
  }
}

/** 创建并初始化历史数据库实例 */
function createHistoryDB(dbPath, dataDir) {
  const h = new HistoryDB(dbPath);
  h.dataDir = dataDir || path.dirname(dbPath);
  h.init();
  return h;
}

module.exports = { createHistoryDB };
