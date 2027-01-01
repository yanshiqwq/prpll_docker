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
    isCert,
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
    this.chartIndexes = new Map();
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS prp_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,             -- epoch 毫秒
        worker INTEGER NOT NULL,
        exponent INTEGER NOT NULL,
        iteration INTEGER NOT NULL,
        is_cert INTEGER NOT NULL DEFAULT 0,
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
    if (!this.db.prepare('PRAGMA table_info(import_cursor)').all().some(c => c.name === 'identity')) {
      this.db.exec('ALTER TABLE import_cursor ADD COLUMN identity TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(prp_points)').all().some(c => c.name === 'is_cert')) {
      // Legacy PRP rows used iteration / exponent; CERT used its squaring count.
      this.db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE prp_points ADD COLUMN is_cert INTEGER NOT NULL DEFAULT 0;
        UPDATE prp_points SET is_cert=1 WHERE abs(percent - 100.0 * iteration / exponent) > 0.000001;
        COMMIT;`);
    }
    return this;
  }

  /** 获取某文件的导入游标；不存在返回 null */
  getCursor(file) {
    if (!this.db) return null;
    const row = this.db.prepare('SELECT offset, size, identity FROM import_cursor WHERE file = ?').get(file);
    return row || null;
  }

  /** 更新（或插入）导入游标 */
  setCursor(file, offset, size, identity) {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO import_cursor(file, offset, size, updated_at, identity) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(file) DO UPDATE SET offset = excluded.offset, size = excluded.size, updated_at = excluded.updated_at, identity = excluded.identity`
      )
      .run(file, offset, size, Date.now(), identity);
  }

  // Build once from raw samples. A downsampled overview cannot distinguish
  // an idle GPU from a long interval between two display points.
  chartIndex(worker) {
    let index = this.chartIndexes.get(worker);
    if (!index) {
      index = { last: -1, lastSpeed: null, order: [], gaps: [], edges: [] };
      this.chartIndexes.set(worker, index);
    }
    const rows = this.db.prepare(
      'SELECT ts, exponent, iters_per_sec, percent FROM prp_points WHERE worker=? AND ts>? AND is_cert=0 ORDER BY ts, id'
    );
    rows.setReturnArrays(true);
    for (const row of rows.iterate(worker, index.last)) {
      const [ts, exp, speed] = row;
      if (exp !== index.order.at(-1)) index.order.push(exp);
      if (speed != null) {
        const previous = index.lastSpeed;
        if (previous && ts - previous[0] > 30 * 60000) {
          index.gaps.push([previous[0], ts]);
          index.edges.push(previous, row);
        }
        index.lastSpeed = row;
      }
      index.last = ts;
    }
    return index;
  }

  chartMetadata(worker) {
    const index = this.chartIndex(worker);
    return { order: index.order.slice(), gaps: index.gaps.slice() };
  }

  /** 批量写入进度点 */
  insertPoints(rows) {
    if (!this.db || !rows.length) return;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO prp_points(ts, worker, exponent, iteration, percent, us_per_iter, iters_per_sec, is_cert)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        const result = stmt.run(r.ts, r.worker, r.exponent, r.iteration, r.percent, r.usPerIter, r.itersPerSec, r.isCert ? 1 : 0);
        // Backfills may close a historical gap or change the task order.
        if (result.changes && r.ts <= this.chartIndexes.get(r.worker)?.last) this.chartIndexes.delete(r.worker);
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
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch (e) {
      if (e.code === 'ENOENT') return 0;
      throw e;
    }
    try {
      const { size, dev, ino } = fs.fstatSync(fd);
      const cursor = this.getCursor(file);
      // Verify continuity even if a rotated or rewritten log has the same size.
      const identityAt = offset => {
        const tail = Buffer.alloc(Math.min(128, offset));
        if (tail.length && fs.readSync(fd, tail, 0, tail.length, offset - tail.length) !== tail.length) return null;
        return [dev, ino, tail.toString('base64')].join(':');
      };
      let pos = !forceFull && cursor?.identity && size >= cursor.size &&
        identityAt(cursor.offset) === cursor.identity ? cursor.offset : 0;
      if (pos === size && cursor?.size === size && !forceFull) return 0;
      let complete = pos;
      let total = 0;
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
      this.setCursor(file, complete, size, identityAt(complete));
      return total;
    } finally {
      fs.closeSync(fd);
    }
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
    const typeFilter = opts.excludeCert ? ' AND is_cert=0' : '';
    sql += typeFilter;
    const args = [worker];
    if (exponent != null) {
      sql += ` AND exponent = ?`;
      args.push(exponent);
    }
    const field = metric === 'speed' ? 'iters_per_sec' : 'percent';
    // Two indexed seeks keep crossing segments even for an empty detail window.
    if (opts.neighbors && sinceMs != null && untilMs != null) {
      const result = this.queryPoints({ ...opts, neighbors: false }, metric);
      const edge = (op, order, time) => this.db.prepare(
        sql + ' AND ' + field + ' IS NOT NULL AND ts ' + op + ' ? ORDER BY ts ' + order + ' LIMIT 1'
      ).get(...args, time);
      const before = edge('<', 'DESC', sinceMs);
      const after = edge('>', 'ASC', untilMs);
      if (before) result.unshift([before.ts, before[field], before.exponent]);
      if (after) result.push([after.ts, after[field], after.exponent]);
      return result;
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
    if (limit < 4 || (exponent != null && !opts.excludeCert)) return out;

    // A short CERT may fall between two evenly spaced samples. Use indexed
    // seeks for its endpoints, avoiding a GROUP BY over the entire history.
    const next = this.db.prepare('SELECT exponent FROM prp_points WHERE worker=? AND exponent>? ORDER BY exponent LIMIT 1');
    const bounds = 'SELECT ts, exponent, percent, iters_per_sec FROM prp_points ' +
      'WHERE worker=? AND exponent=? AND ts BETWEEN ? AND ?' + typeFilter + ' AND ' + field + ' IS NOT NULL ORDER BY ts ';
    const begin = this.db.prepare(bounds + 'ASC LIMIT 1');
    const end = this.db.prepare(bounds + 'DESC LIMIT 1');
    const key = p => p[0] + '/' + p[2];
    const anchors = new Map([out[0], out.at(-1)].map(p => [key(p),p]));
    let exp = 0;
    while (exponent == null && (exp = next.get(worker, exp)?.exponent) != null && anchors.size < limit) {
      const params = [worker, exp, first.ts, last.ts];
      const a = begin.get(...params);
      if (!a) continue;
      const b = end.get(...params);
      const pair = [tuple(a),tuple(b)];
      if (anchors.size + pair.filter(p => !anchors.has(key(p))).length > limit) continue;
      for (const p of pair) anchors.set(key(p), p);
    }
    // Keep exact measurements bracketing outages in both series, including
    // single-exponent detail queries. Task endpoints have first priority.
    if (opts.excludeCert) {
      for (const [ts, exp, speed, percent] of this.chartIndex(worker).edges) {
        if (anchors.size >= limit || ts > last.ts) break;
        if (ts < first.ts || (exponent != null && exp !== exponent)) continue;
        const value = metric === 'speed' ? speed : percent;
        if (value != null) anchors.set(key([ts, value, exp]), [ts, value, exp]);
      }
    }
    const remaining = out.filter(p => !anchors.has(key(p)));
    const budget = limit - anchors.size;
    const extra = budget < 2 ? remaining.slice(0, budget) : this.sample(remaining, budget);
    return [...anchors.values(), ...extra].sort((a,b) => a[0] - b[0]);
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
