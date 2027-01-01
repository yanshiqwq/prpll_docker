/**
 * PrimeNet (mersenne.org) 账户信息抓取模块
 *
 * 数据源（均为公开接口，无需登录）：
 *   - POST /assignments/  -> JSON：当前分配（权威，PrimeNet 服务器视角）
 *   - GET  /report_ll/    -> HTML：历史 LL 结果
 *   - GET  /report_prp/   -> HTML：历史 PRP 结果
 *
 * 带内存缓存（默认 10 分钟 TTL）与失败降级：抓取失败时返回上次成功的数据
 * 并标记 stale，不会让页面空白。
 */
'use strict';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const BASE = 'https://www.mersenne.org';
const TIMEOUT_MS = 20000;
const TTL_MS = 10 * 60 * 1000;
const MAX_RETRIES = 2; // 网络错误 / 5xx 重试次数（4xx 不重试）

let username = '';
function setUsername(u) {
  if (u && username !== u) {
    clearCache();
    username = u;
  }
}

const cache = {
  data: null,
  fetchedAt: 0,
  lastError: null,
  inflight: null,
  generation: 0, // 每次 clearCache 递增；in-flight 完成时若代际不匹配则丢弃结果
};

async function fetchText(url, opts = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const attempt = async (retry) => {
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || 'GET',
        headers: {
          'User-Agent': UA,
          'Accept': '*/*',
          ...(opts.headers || {}),
        },
        body: opts.body,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      // 超时 / 网络中断：可重试（AbortError/TypeError 等）
      if (retry > 0) {
        await sleep(500 * (MAX_RETRIES - retry + 1));
        return attempt(retry - 1);
      }
      throw e;
    }
    if (!res.ok) {
      // 服务器 5xx 可重试；4xx（如 404）不重试
      if (retry > 0 && res.status >= 500) {
        await sleep(500 * (MAX_RETRIES - retry + 1));
        return attempt(retry - 1);
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    // 按响应头声明的编码解码；mersenne.org 未声明时默认 latin-1
    const ct = res.headers.get('content-type') || '';
    const charset = /charset=([\w-]+)/i.exec(ct);
    if (charset && /^utf-?8$/i.test(charset[1])) return buf.toString('utf8');
    return buf.toString('latin1');
  };
  return attempt(MAX_RETRIES);
}

/** 供其他模块使用的公共抓取（默认 latin-1 解码，适合 mersenne.org 页面/JSON） */
async function fetchPublicText(url) {
  return fetchText(url);
}

/** 解析 v5 server 的 key=value 响应（AutoPrimeNet 同款格式） */
function parseV5(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    if (line === '==END==') break;
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).replace(/\r$/, '');
  }
  return out;
}

/**
 * 取消 PrimeNet 上的分配（t=au）
 * 与 AutoPrimeNet 的 assignment_unreserve 相同协议：
 * GET https://v5.mersenne.org/v5server/?px=GIMPS&v=0.95&t=au&g=<ComputerGUID>&k=<AID>&ss=19191919&sh=ABCD...
 */
async function unreserveByAid(aid, guid) {
  if (!guid) {
    return { ok: false, error: 'prime.ini 缺少 ComputerGUID，无法取消 PrimeNet 分配' };
  }
  if (!/^[0-9A-F]{32}$/i.test(String(aid || ''))) {
    return { ok: false, error: '任务缺少有效的 AID（分配键），无法同步取消 PrimeNet' };
  }
  const params = new URLSearchParams({
    px: 'GIMPS',
    v: '0.95',
    t: 'au',
    g: guid,
    k: aid,
    ss: '19191919',
    sh: 'ABCDABCDABCDABCDABCDABCDABCDABCD',
  });
  try {
    const text = await fetchText(`https://v5.mersenne.org/v5server/?${params}`);
    const resp = parseV5(text);
    if (resp.pnErrorResult == null) {
      return {
        ok: false,
        error: 'PrimeNet 响应缺少 pnErrorResult 字段',
        detail: (resp.pnErrorDetail || '').trim(),
      };
    }
    const rc = parseInt(resp.pnErrorResult, 10);
    const ok = rc === 0 || rc === 43; // 43 = 无效分配键（该分配已不存在，视为成功）
    return {
      ok,
      rc,
      detail: (resp.pnErrorDetail || '').trim(),
      message: ok ? 'PrimeNet 分配已取消' : `PrimeNet 返回错误 ${rc}：${(resp.pnErrorDetail || '').trim()}`,
    };
  } catch (e) {
    return { ok: false, error: 'PrimeNet 取消请求失败：' + String(e.message || e) };
  }
}

/** 从 HTML 中解析符合期望表头的表格，返回行对象数组 */
function parseTable(html, expectHeaders) {
  const tables = [];
  const tableRe = /<table[^>]*>([\s\S]*?)<\/table>/g;
  let m;
  while ((m = tableRe.exec(html))) tables.push(m[1]);

  const clean = (s) => {
    // 优先取 title 属性（如 <td title="2026-07-27 17:15:30">2026-07-27</td>）
    const titleM = /title="([^"]+)"/.exec(s);
    if (titleM) return titleM[1].trim();
    return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  };
  const norm = (s) => clean(s).toLowerCase().replace(/[^a-z]/g, '');
  const expect = expectHeaders.map(norm);

  const records = [];
  for (const t of tables) {
    const rows = [...t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((x) => x[1]);
    if (!rows.length) continue;
    const headerCells = [...rows[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) => clean(c[1]));
    const headers = headerCells.map(norm);
    if (!expect.every((h) => headers.includes(h))) continue;
    records.push(...rows.slice(1).map((r) => {
      const cells = [...r.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map((c, i) => {
        const stamp = headers[i] === 'datefound' && /\btitle="(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)"/.exec(c[1]);
        return stamp ? stamp[1] : clean(c[2]);
      });
      const row = {};
      headers.forEach((h, i) => {
        row[h] = cells[i] != null ? cells[i] : '';
      });
      return row;
    }));
  }
  return records;
}

/** 抓取当前分配（JSON） */
async function fetchAssignments(u) {
  const body = new URLSearchParams({
    username: u,
    f: 'j',
    exp_lo: '2',
    exp_hi: '999999999',
  }).toString();
  const text = await fetchText(`${BASE}/assignments/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = JSON.parse(text);
  return {
    assignments: Array.isArray(json.results) ? json.results : [],
    primeNetTime: json.timestamp || null,
  };
}

/** 抓取历史 LL / PRP 结果（HTML 表格 -> 统一记录） */
async function fetchResults(u) {
  const common = 'user_name=' + encodeURIComponent(u) + '&ver=1&unv=1&bad=1&fac=1';
  async function report(kind, lo = 2, hi = 1999999973) {
    const range = lo === 2 && hi === 1999999973 ? '' : '&exp_lo=' + lo + '&exp_hi=' + hi;
    const html = await fetchText(BASE + '/report_' + kind + '/?' + common + range);
    const input = html.match(/<input\b[^>]*\bname="user_name"[^>]*>/i)?.[0];
    const selected = input?.match(/\bvalue="([^"]*)"/i)?.[1];
    if (selected?.toLowerCase() !== u.toLowerCase()) throw new Error(kind + ' 用户筛选未生效');
    // PrimeNet marks truncated groups with 1000*. Split disjoint exponent ranges.
    if (/\b1000\*/.test(html)) {
      if (lo >= hi || range && !html.includes('name="exp_lo" value="' + lo + '"')) {
        throw new Error(kind + ' 报表被截断');
      }
      const mid = Math.floor((lo + hi) / 2);
      return [...await report(kind, lo, mid), ...await report(kind, mid + 1, hi)];
    }
    const rows = parseTable(html, ['Exponent', 'User name', 'Computer name', 'Residue', 'Software', 'Date found']);
    if (!rows.length && !/<\/form>\s*<\/article>/i.test(html)) throw new Error(kind + ' 报表格式异常');
    if (rows.some(r => r.username.toLowerCase() !== u.toLowerCase() || !/^\d+$/.test(r.exponent.replace(/\s/g,'')))) {
      throw new Error(kind + ' 报表包含不匹配的记录');
    }
    return rows;
  }
  const [llRows, prpRows] = await Promise.all([report('ll'), report('prp')]);

  const toRecord = (row, type) => {
    const dateCell = row.datefound || '';
    const date = /^\d{4}-\d{2}-\d{2}/.exec(dateCell)?.[0] || null;
    // 生成可排序时间戳：带完整时间用其时间，仅有日期按当天 00:00:00 处理（仅用于排序），
    // 并标记 dateOnly 供前端显示 --:--:-- 占位，避免展示成默认的 00:00 UTC 换算时间
    let dateTs = null;
    let dateOnly = false;
    const dt = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(dateCell);
    if (dt) {
      const [, d, hh = '00', mm = '00', ss = '00'] = dt;
      dateOnly = dt[2] == null;
      dateTs = new Date(`${d}T${hh}:${mm}:${ss}Z`).toISOString();
    }
    return {
      type,
      exponent: parseInt(String(row.exponent || '').replace(/\s+/g, ''), 10) || null,
      user: row.username || null,
      computer: row.computername || null,
      residue: row.residue || null,
      software: row.software || null,
      date,
      dateTs,
      dateOnly,
    };
  };

  return [...llRows.map((r) => toRecord(r, 'LL')), ...prpRows.map((r) => toRecord(r, 'PRP'))];
}

function summarize(results, assignments) {
  const byType = { LL: 0, PRP: 0 };
  const byYear = {};
  const computers = new Set();
  for (const r of results) {
    if (r.type === 'LL' || r.type === 'PRP') byType[r.type]++;
    if (r.date) byYear[r.date.slice(0, 4)] = (byYear[r.date.slice(0, 4)] || 0) + 1;
    if (r.computer) computers.add(r.computer);
  }
  const sorted = [...results].sort((a, b) => (b.dateTs || '').localeCompare(a.dateTs || ''));
  return {
    total: results.length,
    ll: byType.LL,
    prp: byType.PRP,
    assignments: assignments.length,
    byYear,
    computers: [...computers],
    lastResult: sorted[0] ? { exponent: sorted[0].exponent, type: sorted[0].type, date: sorted[0].date } : null,
  };
}

async function fetchAll(u) {
  const [{ assignments, primeNetTime }, results] = await Promise.all([
    fetchAssignments(u),
    fetchResults(u),
  ]);
  const summary = summarize(results, assignments);
  const comps = new Set(assignments.map((a) => a.compid).filter(Boolean));
  summary.activeComputers = [...comps];
  return { username: u, assignments, results, summary, primeNetTime };
}

/** 获取账户数据；force=true 时忽略缓存重新抓取 */
async function getMersenne(force = false) {
  if (!username) {
    return { ok: false, error: '未在 prime.ini 中找到用户名（username）', fetchedAt: null };
  }
  const now = Date.now();
  if (!force && cache.data && now - cache.fetchedAt < TTL_MS) {
    return { ok: true, ...cache.data, cached: true, fetchedAt: cache.fetchedAt };
  }
  if (cache.inflight) return cache.inflight;

  const gen = cache.generation;
  cache.inflight = (async () => {
    try {
      const data = await fetchAll(username);
      // clearCache 之后完成的旧请求不应回填缓存（避免显示已取消/旧分配）
      if (gen !== cache.generation) {
        return { ok: false, error: '数据已失效，已忽略过期抓取结果', stale: true, fetchedAt: null };
      }
      cache.data = data;
      cache.fetchedAt = Date.now();
      cache.lastError = null;
      return { ok: true, ...data, cached: false, fetchedAt: cache.fetchedAt };
    } catch (e) {
      cache.lastError = String(e.message || e);
      if (cache.data && gen === cache.generation) {
        return {
          ok: false,
          error: cache.lastError,
          stale: true,
          ...cache.data,
          fetchedAt: cache.fetchedAt,
        };
      }
      return { ok: false, error: cache.lastError, stale: false, fetchedAt: null };
    } finally {
      if (gen === cache.generation) cache.inflight = null;
    }
  })();
  return cache.inflight;
}

/** 清除抓取缓存（取消/导入分配后调用，让下次读取立即反映最新状态） */
function clearCache() {
  cache.data = null;
  cache.fetchedAt = 0;
  cache.lastError = null;
  cache.inflight = null;
  cache.generation++;
}

module.exports = { setUsername, getMersenne, unreserveByAid, fetchPublicText, clearCache };
