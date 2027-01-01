/**
 * 任务队列管理模块
 *
 * 直接操作 data/ 下的 worktodo-*.txt / certwork-*.txt，
 * 与 AutoPrimeNet 共用同名的 `.lck` 锁文件，避免并发写冲突。
 *
 * 功能：
 *   - 暂停：把任务行从队列移到 .monitor-queue.json 的 paused 列表
 *   - 恢复：加回队列末尾
 *   - 取消：从队列移除（可选同步取消 PrimeNet 分配，t=au）
 *   - 添加：追加手动输入的任务行
 *   - 导入：把 PrimeNet 上已分配但本地缺失的任务补齐到队列
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const mersenne = require('./mersenne');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const STATE_FILE = '.monitor-queue.json';
// Only used under the state lock. Renaming this file is the commit point.
const STAGED_QUEUE = '.monitor-queue.staged';
const LOCK_WAIT_MS = 20000;
const DOCKER_SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
const PRPLL_CONTAINER = process.env.PRPLL_CONTAINER || '';

function dataPath(...parts) {
  return path.join(DATA_DIR, ...parts);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- Docker API（发送 SIGINT 给 PRPLL）

function dockerApi(method, apiPath, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: DOCKER_SOCKET,
        path: apiPath,
        method,
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Docker API 超时'));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 找到 prpll 容器名：优先环境变量，否则按 compose label 查询 */
async function targetContainer() {
  const label = ['com.docker.compose.service=prpll'];
  if (process.env.PRPLL_PROJECT) label.push('com.docker.compose.project=' + process.env.PRPLL_PROJECT);
  const filters = encodeURIComponent(JSON.stringify({ label }));
  const r = await dockerApi('GET', '/containers/json?all=1&filters=' + filters, 1500);
  if (r.status !== 200) throw new Error('Docker API ' + r.status);
  const list = JSON.parse(r.body).filter(c => !PRPLL_CONTAINER ||
    c.Names.includes('/' + PRPLL_CONTAINER.replace(/^\//, '')) || c.Id === PRPLL_CONTAINER);
  if (list.length !== 1 || !list[0].Id) throw new Error('无法唯一确定 PRPLL 容器，未发送信号');
  return list[0];
}

async function findPrpllContainer() {
  const c = await targetContainer();
  if (c.State !== 'running') throw new Error('PRPLL 容器未运行');
  return c.Id;
}

async function containerState(id) {
  const r = await dockerApi('GET', '/containers/' + encodeURIComponent(id) + '/json', 2000);
  if (r.status !== 200) throw new Error('无法确认容器状态');
  return JSON.parse(r.body).State;
}

async function stopWorker() {
  try {
    const container = await findPrpllContainer();
    const before = await containerState(container);
    if (!before.Running || !before.StartedAt) throw new Error('无法确认运行会话');
    const r = await dockerApi('POST', '/containers/' + encodeURIComponent(container) + '/kill?signal=SIGINT');
    if (![200, 204].includes(r.status)) throw new Error('发送停止信号失败 HTTP ' + r.status);
    const deadline = Date.now() + 90000;
    do {
      const after = await containerState(container);
      if (after.Running === false || after.StartedAt && after.StartedAt !== before.StartedAt) {
        return { ok: true, container, note: '已确认原 PRPLL 会话退出' };
      }
      await sleep(1000);
    } while (Date.now() < deadline);
    throw new Error('停止信号已发送，未确认原会话退出');
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------- 文件锁（与 AutoPrimeNet 兼容）

async function withLock(filePath, fn) {
  const lockFile = filePath + '.lck';
  const start = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.closeSync(fd);
      try {
        return await fn();
      } finally {
        try {
          fs.unlinkSync(lockFile);
        } catch (e) {
          /* 忽略 */
        }
      }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - start > LOCK_WAIT_MS) {
        throw new Error(`无法获取文件锁 ${lockFile}（AutoPrimeNet 可能正在操作队列，请稍后重试）`);
      }
      await sleep(250);
    }
  }
}

// ---------------------------------------------------------------- 状态文件

// Same-directory replacement prevents truncated queue/state files on write failure.
function atomicWrite(file, text, beforeCommit) {
  const tmp = beforeCommit ? dataPath(STAGED_QUEUE) : file + '.' + process.pid + '.tmp';
  let recorded = false;
  try {
    const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
    fs.writeFileSync(tmp, text, { flush: true, mode });
    if (beforeCommit) {
      beforeCommit();
      recorded = true;
    }
    fs.renameSync(tmp, file);
  } finally {
    // Failed queue replacement must leave its staging file in place, even
    // when there is no space to write a rollback record.
    if (!recorded) {
      try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
}

function readState(recover = false) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(dataPath(STATE_FILE), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { paused: [] };
    throw e;
  }
  if (!Array.isArray(state.paused)) throw new Error('暂停列表格式错误');
  // A move commits at the atomic queue rename. Recover an interrupted final
  // state write without replaying an append or deleting a different AID.
  if (state.pending) {
    const { item, resuming, staged, nextInode } = state.pending;
    const tmp = dataPath(STAGED_QUEUE);
    // For new transactions, the queue itself can be consumed or replaced
    // any number of times after commit. Only our own rename removes tmp.
    const file = dataPath(item.file);
    const committed = staged ? !fs.existsSync(tmp) :
      fs.existsSync(file) && fs.statSync(file).ino === nextInode;
    if (committed) {
      state.paused = state.paused.filter(p => p.line !== item.line);
      if (!resuming) state.paused.push(item);
    }
    delete state.pending;
    if (recover) {
      writeState(state);
      if (staged && !committed) fs.unlinkSync(tmp);
    }
  }
  return state;
}

function writeState(state) {
  atomicWrite(dataPath(STATE_FILE), JSON.stringify(state, null, 2));
}

function moveTask(state, item, lines) {
  const resuming = state.paused.some(p => p.line === item.line);
  writeLines(dataPath(item.file), lines, () => {
    writeState({ ...state, pending: { item, resuming, staged: true } });
  });
  // A pending record is already durable. Finish cleanup on the next mutation
  // if the disk fills between the two renames.
  try { writeState(readState()); } catch (e) { console.warn('暂停状态待恢复', e.message); }
}

/** 状态文件读写加锁，避免并发暂停/恢复互相覆盖 */
function withStateLock(fn) {
  return withLock(dataPath(STATE_FILE), () => {
    // Finish a previous interrupted transaction before changing the queue
    // inode again. If recovery cannot be persisted, leave both files alone.
    readState(true);
    return fn();
  });
}

// ---------------------------------------------------------------- 任务行解析

const LINE_RE = /^([A-Za-z]+)=([^,]+),([^,]+),([^,]+),(\d+),(-?\d+)(?:,([^,]*))?(?:,([^,]*))?(?:,([^,]*))?(?:,([^,]*))?(?:,([^,]*))?/;

function parseLine(text) {
  const line = String(text).trim();
  const m = LINE_RE.exec(line);
  if (!m) return null;
  return {
    line,
    type: m[1].toUpperCase(),
    aid: m[2],
    k: parseFloat(m[3]),
    b: parseFloat(m[4]),
    exponent: parseInt(m[5], 10),
    c: parseInt(m[6], 10),
    bits: m[7] != null && m[7] !== '' ? parseFloat(m[7]) : null,
  };
}

function listWorkfiles() {
  let files;
  try {
    files = fs.readdirSync(DATA_DIR);
  } catch (e) {
    return [];
  }
  return files
    .filter((f) => /^(worktodo|certwork)(-\d+)?\.txt$/.test(f))
    .sort();
}

function getComputerGuid() {
  return getIniValue('ComputerGUID');
}

function getIniValue(key) {
  try {
    const text = fs.readFileSync(dataPath('prime.ini'), 'utf8');
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm').exec(text);
    return m ? m[1].trim() : null;
  } catch (e) {
    return null;
  }
}

function readLines(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return text.split('\n').filter((l) => l.trim().length > 0);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function writeLines(filePath, lines, beforeCommit) {
  atomicWrite(filePath, lines.join('\n') + (lines.length ? '\n' : ''), beforeCommit);
}

/** 所有队列文件中的任务（含解析信息） */
function listAllTasks() {
  const files = listWorkfiles();
  const tasks = [];
  for (const file of files) {
    const lines = readLines(dataPath(file));
    lines.forEach((line, i) => {
      const parsed = parseLine(line);
      if (parsed) tasks.push({ file, lineNo: i + 1, ...parsed });
    });
  }
  return tasks;
}

// ---------------------------------------------------------------- 暂停 / 恢复 / 取消

function findTask(exponent) {
  const tasks = listAllTasks();
  return tasks.find((t) => t.exponent === exponent) || null;
}

function withoutTask(task) {
  const lines = readLines(dataPath(task.file));
  const matches = listAllTasks().filter(t => t.exponent === task.exponent);
  if (matches.length !== 1 || matches[0].file !== task.file || matches[0].line !== task.line) {
    throw new Error('任务不存在、重复或已变化，请刷新');
  }
  const index = lines.findIndex(l => l.trim() === task.line);
  if (index < 0) throw new Error('任务已变化');
  lines.splice(index, 1);
  return lines;
}

function appendLineToFile(file, line) {
  const filePath = dataPath(file);
  const lines = readLines(filePath);
  lines.push(line);
  writeLines(filePath, lines);
}

async function pauseTask(exponent, immediate = false) {
  const task = findTask(exponent);
  if (!task) return { ok: false, error: `队列中未找到指数 ${exponent}` };

  try {
    await withLock(dataPath(task.file), () =>
      withStateLock(() => {
        const state = readState();
        if (state.paused.some((p) => p.exponent === exponent)) {
          throw new Error(`指数 ${exponent} 已在暂停列表中`);
        }
        const item = { line: task.line, file: task.file, exponent, type: task.type, pausedAt: new Date().toISOString() };
        moveTask(state, item, withoutTask(task));
      })
    );
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  const prpll = immediate ? await stopWorker() : null;
  return { ok: true, exponent, action: 'paused', prpll };
}

async function resumeTask(exponent) {
  const item = readState().paused.find((p) => p.exponent === exponent);
  if (!item) return { ok: false, error: `指数 ${exponent} 不在暂停列表中` };

  try {
    await withLock(dataPath(item.file), () =>
      withStateLock(() => {
        const state = readState();
        const idx = state.paused.findIndex((p) => p.exponent === exponent);
        if (idx < 0) throw new Error(`指数 ${exponent} 不在暂停列表中`);
        if (findTask(exponent) || state.paused[idx].line !== item.line || state.paused[idx].file !== item.file) {
          throw new Error('任务已存在或已变化，请刷新');
        }
        moveTask(state, item, [...readLines(dataPath(item.file)), item.line]);
      })
    );
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  return { ok: true, exponent, action: 'resumed' };
}

async function cancelTask(exponent, unreserve = false, immediate = false) {
  const state = readState();
  const pausedIdx = state.paused.findIndex((p) => p.exponent === exponent);
  const task = findTask(exponent);
  const line = (task && task.line) || (pausedIdx >= 0 ? state.paused[pausedIdx].line : null);
  const file = (task && task.file) || (pausedIdx >= 0 ? state.paused[pausedIdx].file : null);
  if (!line) return { ok: false, error: `队列与暂停列表中都未找到指数 ${exponent}` };

  if (listAllTasks().filter(t => t.exponent === exponent).length +
      state.paused.filter(t => t.exponent === exponent).length !== 1) {
    return { ok: false, error: '同指数任务不唯一，未取消' };
  }
  const parsed = parseLine(line);

  // 先取消 PrimeNet 分配，成功后才删除本地任务行，避免留下"僵尸分配"
  let primeNet = null;
  if (unreserve) {
    await withStateLock(() => {}); // persist pending state before external cancellation
    primeNet = await mersenne.unreserveByAid(parsed.aid, getComputerGuid());
    // 取消成功后清掉 PrimeNet 抓取缓存，避免面板继续显示旧分配
    if (primeNet && primeNet.ok) mersenne.clearCache();
    if (primeNet && !primeNet.ok) {
      return {
        ok: false,
        exponent,
        action: 'cancelled',
        primeNet,
        error: primeNet.error || primeNet.message || 'PrimeNet 取消失败，本地任务未删除',
      };
    }
  }

  // 本地删除（队列行 + 暂停列表项），全程持锁
  try {
    await withLock(dataPath(file), () =>
      withStateLock(() => {
        if (task) writeLines(dataPath(file), withoutTask(task));
        const st = readState();
        const idx = st.paused.findIndex((p) => p.exponent === exponent);
        if (!task && (idx < 0 || st.paused[idx].line !== line)) throw new Error('暂停任务已变化');
        if (!task && idx >= 0) {
          st.paused.splice(idx, 1);
          writeState(st);
        }
      })
    );
  } catch (e) {
    return { ok: false, exponent, action: 'cancelled', primeNet, error: String(e.message || e) };
  }

  // 立即生效：发 SIGINT（PRPLL 保存检查点退出，Docker 自动重启），等待停止确认
  const prpll = immediate ? await stopWorker() : null;
  return { ok: true, exponent, action: 'cancelled', primeNet, prpll };
}

// ---------------------------------------------------------------- 添加

async function addTasks(rawLines) {
  const lines = Array.isArray(rawLines) ? rawLines : [rawLines];
  const cleaned = lines
    .flatMap((l) => String(l).split('\n'))
    .map((l) => l.trim())
    .filter(Boolean);

  const added = [];
  const invalid = [];
  // Keep the same lock order as pause/resume. Recheck all queues after acquiring
  // the shared state lock, including earlier entries of this same submission.
  for (const file of ['worktodo-0.txt', 'certwork-0.txt']) {
    const batch = cleaned.filter(l => (parseLine(l)?.type === 'CERT') === file.startsWith('cert'));
    if (!batch.length) continue;
    await withLock(dataPath(file), () => withStateLock(() => {
      const seen = new Set([...listAllTasks(), ...readState().paused].map(t => t.exponent));
      const lines = [];
      for (const line of batch) {
        const parsed = parseLine(line);
        if (!parsed || seen.has(parsed.exponent)) {
          invalid.push(parsed ? line + '（指数已存在）' : line);
          continue;
        }
        seen.add(parsed.exponent);
        lines.push(line);
      }
      if (lines.length) appendLineToFile(file, lines.join('\n'));
      added.push(...lines);
    }));
  }
  return { ok: true, added, invalid };
}

// ---------------------------------------------------------------- 一键导入 PrimeNet 分配

/** 从 AutoPrimeNet 日志全量解析 AID -> 指数 映射 */
function buildAidMap() {
  const map = new Map();
  const logPath = dataPath('autoprimenet.log');
  const text = (() => {
    try {
      const st = fs.statSync(logPath);
      const maxBytes = 16 * 1024 * 1024;
      if (st.size > maxBytes) {
        const fd = fs.openSync(logPath, 'r');
        const buf = Buffer.alloc(maxBytes);
        const read = fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        fs.closeSync(fd);
        return buf.toString('utf8', 0, read).slice(buf.toString('utf8', 0, read).indexOf('\n') + 1);
      }
      return fs.readFileSync(logPath, 'utf8');
    } catch (e) {
      return '';
    }
  })();

  for (const m of text.matchAll(/Got assignment ([0-9A-F]{32}):\s*\w+\s*M(\d+)/g)) {
    map.set(parseInt(m[2], 10), m[1]);
  }
  // 现有队列行也补一份
  for (const t of listAllTasks()) {
    if (t.aid && /^[0-9A-F]{32}$/i.test(t.aid)) map.set(t.exponent, t.aid.toUpperCase());
  }
  return map;
}

async function fetchFactoredBits(exponent) {
  const url = `https://www.mersenne.org/report_exponent_simple/?exp_lo=${exponent}&exp_hi=${exponent}&faclim=1&json=1`;
  const text = await mersenne.fetchPublicText(url);
  const json = JSON.parse(text);
  const r = json.results && json.results[0];
  return r && r.no_factor_to_bits != null ? r.no_factor_to_bits : null;
}

/** 并发执行异步任务（限制并发数） */
async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 获取 PrimeNet 上可导入（本地队列中不存在）的任务候选，不写入文件 */
async function getImportCandidates() {
  const username = getIniValue('username') || getIniValue('user_name');
  if (!username) {
    return { ok: false, error: 'prime.ini 中未找到用户名（username），无法获取 PrimeNet 分配' };
  }
  mersenne.setUsername(username);
  const mdata = await mersenne.getMersenne(false);
  const assignments = (mdata && mdata.assignments) || [];
  if (!mdata || (!mdata.ok && !assignments.length)) {
    return { ok: false, error: '无法获取 PrimeNet 分配：' + (mdata && mdata.error ? mdata.error : '无数据') };
  }

  const existing = new Set(listAllTasks().map((t) => t.exponent));
  const state = readState();
  state.paused.forEach((p) => existing.add(p.exponent));

  const aidMap = buildAidMap();
  const typeMap = { PRP: 'PRP', 'PRP-D': 'PRPDC' };
  const candidates = [];

  const eligible = assignments.filter((a) => {
    const exp = a.exponent;
    return exp && !existing.has(exp) && typeMap[a.work_type] && aidMap.get(exp);
  });
  // 试除位数逐个抓取较慢，限制并发数为 4
  await mapWithConcurrency(eligible, 4, async (a) => {
    const exp = a.exponent;
    const type = typeMap[a.work_type];
    const aid = aidMap.get(exp);
    let bits = null;
    try {
      bits = await fetchFactoredBits(exp);
    } catch (e) {
      return;
    }
    if (bits == null) return;
    candidates.push({
      exponent: exp,
      type,
      aid,
      bits,
      line: `${type}=${aid},1,2,${exp},-1,${bits},0`,
    });
  });
  candidates.sort((a, b) => a.exponent - b.exponent);
  return { ok: true, candidates, totalAssignments: assignments.length };
}

/** 导入所选候选；selectedExponents 为空数组/未提供时导入全部候选 */
async function importFromPrimeNet(selectedExponents) {
  const prep = await getImportCandidates();
  if (!prep.ok) return prep;

  const selected = new Set(
    (Array.isArray(selectedExponents) ? selectedExponents : []).map((e) => parseInt(e, 10))
  );
  const toImport = selected.size
    ? prep.candidates.filter((c) => selected.has(c.exponent))
    : prep.candidates;

  const result = await addTasks(toImport.map(c => c.line));
  const added = toImport.filter(c => result.added.includes(c.line));
  return { ok: true, added, candidates: prep.candidates, totalAssignments: prep.totalAssignments };
}

// ---------------------------------------------------------------- 汇总

function getTasksSummary() {
  const state = readState();
  const files = [];
  for (const file of listWorkfiles()) {
    const lines = readLines(dataPath(file));
    files.push({
      file,
      lines: lines
        .map((line, i) => ({ lineNo: i + 1, line, ...(parseLine(line) || {}) }))
        .filter((l) => l.type),
    });
  }
  return {
    ok: true,
    files,
    paused: state.paused.map((p) => ({ ...p, lineNo: null })),
    stateFile: STATE_FILE,
  };
}

// Only report a definite stop when the target is unambiguous.
async function prpllState() {
  try {
    return (await targetContainer()).State;
  } catch {
    return null;
  }
}

module.exports = {
  prpllState,
  getTasksSummary,
  pauseTask,
  resumeTask,
  cancelTask,
  addTasks,
  getImportCandidates,
  importFromPrimeNet,
};
