/* GIMPS 监控中心前端逻辑 */
'use strict';

(() => {
  const $ = (sel) => document.querySelector(sel);
  const POLL_MS = 5000;
  const LOG_LINES = 300;
  const DAY_MS = 24 * 3600 * 1000;
  const MAX_SNAPSHOT = 2000; // 日志快照保留的最大行数（防止长时间运行内存膨胀）

  let statusData = null;
  let historyKey = null;
  let lastHealth = null;
  let lastPrpllRunning = null;
  let apnNextCheckTs = null;
  let prpllFileSig = null;
  let mersenneData = null;
  let mersenneLoaded = false;
  let histTypeFilter = 'ALL';
  let tasksData = null;
  let taskRequest = 0;
  let taskViewKey = '';
  let cancelTarget = null;
  let pauseTarget = null;
  let pendingCancel = null;
  let chartRange = 'cur'; // 'cur' | '3h' | '24h' | '7d' | 'all'
  let importCandidates = [];
  let seenPrimeExps = new Set(); // 已触发过素数弹窗的指数，避免重复
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  // 写接口访问令牌：从 localStorage('gimps_token') 或 URL ?token= 读取。
  // 未配置时仅影响需要鉴权的 POST 写接口（后端未设 MONITOR_TOKEN 时无需 token）。
  const AUTH_TOKEN = (() => {
    try {
      return (
        localStorage.getItem('gimps_token') ||
        new URLSearchParams(location.search).get('token') ||
        ''
      );
    } catch (e) {
      return '';
    }
  })();
  if (AUTH_TOKEN) {
    // 全局拦截：所有 POST 请求自动携带 x-auth-token 头
    const origFetch = window.fetch;
    window.fetch = (url, opts = {}) => {
      if (!opts || opts.method === 'POST' || opts.method === 'PATCH' || opts.method === 'DELETE') {
        const headers = new Headers(opts.headers || {});
        headers.set('x-auth-token', AUTH_TOKEN);
        opts = { ...opts, headers };
      }
      return origFetch(url, opts);
    };
  }

  // ---------------------------------------------------------------- 工具函数
  const pad = (n, w = 2) => String(n).padStart(w, '0');

  function fmtClock(ts) {
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtDateTime(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtClock(ts)}`;
  }

  /** PrimeNet 返回的 UTC 时间字符串 -> 本地时间显示 */
  function fmtLocal(utc) {
    if (!utc) return '—';
    const d = new Date(String(utc).replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? String(utc) : fmtDateTime(d.getTime());
  }

  /** 历史完成时间显示：仅日期的记录用 --:--:-- 占位（避免显示默认的 00:00 UTC 换算时间） */
  function fmtHistoryDate(r) {
    if (r.dateOnly && r.date) return `${r.date} --:--:--`;
    if (r.dateTs) return fmtLocal(r.dateTs.slice(0, 19));
    return r.date || '—';
  }

  function fmtNum(n) {
    if (n == null || Number.isNaN(n)) return '—';
    return Number(n).toLocaleString('zh-CN');
  }

  function fmtNumCompact(n) {
    if (n == null || Number.isNaN(n)) return '—';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  }

  function fmtDur(sec) {
    if (sec == null || Number.isNaN(sec)) return '—';
    sec = Math.max(0, Math.round(sec));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const parts = [];
    if (d) parts.push(`${d}天`);
    if (h) parts.push(`${h}小时`);
    if (m) parts.push(`${m}分`);
    if (s && !d && !h) parts.push(`${s}秒`);
    return parts.join(' ') || '0秒';
  }

  function esc(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** 转义正则特殊字符，用于关键词高亮 */
  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** 字节数 -> 人类可读 */
  function fmtBytes(n) {
    if (n == null || Number.isNaN(n)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n, i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return (i ? v.toFixed(1) : v.toFixed(0)) + ' ' + units[i];
  }

  function setBadge(el, status, text) {
    el.className = 'badge ' + (status || 'neutral');
    el.textContent = text;
  }

  function kvRow(icon, k, v, extraClass = '') {
    return `<div class="kv"><div class="k"><mdui-icon name="${icon}"></mdui-icon>${k}</div><div class="v ${extraClass}">${v}</div></div>`;
  }

  function workTypeLabel(t) {
    const map = {
      PRP: 'PRP',
      'PRP-D': 'PRP 双检',
      PRPDC: 'PRP 双检',
      LL: 'LL',
      'LL-D': 'LL 双检',
      LLDC: 'LL 双检',
      CERT: '证书验证',
      Cert: '证书验证',
      'PRP-3': 'PRP',
      TF: '试除',
      'P-1': 'P-1',
      'P+1': 'P+1',
      ECM: 'ECM',
    };
    return map[t] || t || '?';
  }

  /** AID 缩略显示（省略号），悬浮显示完整值 */
  function aidHtml(aid) {
    if (!aid || !/^[0-9A-F]{32}$/i.test(aid)) return '';
    return ` · <span class="aid" title="${esc(aid)}">${esc(aid.slice(0, 8))}…</span>`;
  }

  function workTypeClass(t) {
    if (t === 'PRP-D' || t === 'PRPDC' || t === 'LL-D' || t === 'LLDC') return 'dc';
    if (t === 'CERT') return 'cert';
    return '';
  }

  // ---------------------------------------------------------------- 主题
  function applyTheme(theme) {
    const root = document.documentElement;
    root.classList.remove('mdui-theme-auto', 'mdui-theme-light', 'mdui-theme-dark');
    root.classList.add(`mdui-theme-${theme}`);
    if (window.mdui && mdui.setTheme) mdui.setTheme(theme);
    $('#themeBtn').icon = theme === 'dark' ? 'light_mode' : theme === 'light' ? 'dark_mode' : 'brightness_auto';
  }

  function initTheme() {
    const saved = localStorage.getItem('monitor-theme') || 'auto';
    applyTheme(saved);
    $('#themeBtn').addEventListener('click', () => {
      const order = ['auto', 'light', 'dark'];
      const cur = localStorage.getItem('monitor-theme') || 'auto';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      localStorage.setItem('monitor-theme', next);
      applyTheme(next);
      if (window.mdui && mdui.snackbar) {
        mdui.snackbar({ message: `主题已切换为：${next === 'auto' ? '跟随系统' : next === 'dark' ? '深色' : '浅色'}` });
      }
    });
    if (window.mdui && mdui.setColorScheme) {
      mdui.setColorScheme('#1e88e5');
    }
  }

  // ---------------------------------------------------------------- 时钟与刷新
  /** 下次签到倒计时文本（未设置时返回占位） */
  function countdownText(ts) {
    if (ts == null || Number.isNaN(ts)) return '…';
    const remain = Math.max(0, (ts - Date.now()) / 1000);
    return fmtDur(remain) + (remain > 0 ? ' 后' : '');
  }

  function initClock() {
    const tick = () => {
      $('#clock').textContent = fmtClock(Date.now());
      if (apnNextCheckTs != null && $('#apnNextCheck')) {
        $('#apnNextCheck').textContent = countdownText(apnNextCheckTs);
        $('#apnNextCheck').title = fmtDateTime(apnNextCheckTs);
      }
    };
    tick();
    setInterval(tick, 1000);
  }

  // ---------------------------------------------------------------- 状态渲染
  async function loadStatus(manual = false) {
    try {
      const range = chartRange;
      const res = await fetch('/api/status?range=' + range, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = await res.json();
      if (range !== chartRange) return;
      statusData = next;
      if ($('#mainTabs').value === 'tasks') loadTasks();
      renderAll();
      if (manual && window.mdui && mdui.snackbar) {
        mdui.snackbar({ message: `已刷新（${fmtClock(statusData.generatedAt)}）` });
      }
    } catch (e) {
      $('#healthBadge').className = 'health-badge error';
      $('#healthBadge').textContent = '后端连接失败';
      if (manual && window.mdui && mdui.snackbar) {
        mdui.snackbar({ message: '刷新失败：' + e.message });
      }
    }
  }

  function renderAll() {
    const s = statusData;
    if (!s) return;

    // 健康徽标
    const healthMap = { ok: '运行正常', warning: '存在警告', error: '服务离线' };
    $('#healthBadge').className = 'health-badge ' + (s.health || 'ok');
    $('#healthBadge').textContent = healthMap[s.health] || s.health;
    $('#dataDir').textContent = s.dataDir;

    renderPrpll(s.prpll);
    renderApn(s.apn, s.prime);
    renderQueue(s.queue);
    renderResults(s.results);
    renderFiles(s.storage);
    drawCharts(s.prpll);
    // Both requests can finish first. Avoid rebuilding the table on unrelated polls.
    const key = JSON.stringify([s.prime?.computerId, s.prime?.cpuBrand, s.historyLocal, s.assignedAt, s.elapsed]);
    if (key !== historyKey) {
      historyKey = key;
      renderMersenne();
    }

    // 梅森素数检测：出现 status=P 的新结果即触发全屏弹窗
    const primeHits = [...(s.results || []), ...(s.historyLocal || [])].filter(
      (r) => String(r.status || '').toUpperCase() === 'P'
    );
    for (const r of primeHits) {
      if (r.exponent && !seenPrimeExps.has(r.exponent)) {
        seenPrimeExps.add(r.exponent);
        triggerPrimeOverlay(r.exponent);
      }
    }

    // 状态变化提醒
    if (lastHealth && lastHealth !== s.health && window.mdui && mdui.snackbar) {
      const msg =
        s.health === 'ok'
          ? '监控状态恢复正常'
          : s.health === 'warning'
            ? '监控出现警告：请检查 PRPLL / AutoPrimeNet'
            : '监控异常：PRPLL 或 AutoPrimeNet 已离线';
      mdui.snackbar({ message: msg });
    }
    lastHealth = s.health;

    const prpllRunning = s.prpll.workers.some((w) => w.running);
    if (lastPrpllRunning === false && prpllRunning && window.mdui && mdui.snackbar) {
      mdui.snackbar({ message: 'PRPLL 已恢复计算' });
    }
    lastPrpllRunning = prpllRunning;
  }

  // ---- PRPLL ----
  function renderPrpll(prpll) {
    setBadge($('#prpllStatus'), prpll.status, statusLabel(prpll.status));
    $('#prpllStatus').title = prpll.statusNote || '';

    const box = $('#prpllWorkers');
    if (!prpll.workers || !prpll.workers.length) {
      box.innerHTML = `<div class="empty">${esc(prpll.statusNote || '未找到日志')}</div>`;
      return;
    }

    box.innerHTML = prpll.workers.map((w) => workerBlock(w)).join('');

    // 日志选择器（多 worker 时显示）
    const select = $('#prpllLogSelect');
    const files = prpll.files || [];
    const sig = files.map((f) => f.name).join('|');
    if (files.length > 1) {
      if (sig !== prpllFileSig) {
        const current = select.value && files.some((f) => f.name === select.value) ? select.value : files[0].name;
        select.innerHTML = files
          .map((f) => `<mdui-menu-item value="${esc(f.name)}">${esc(f.name)}</mdui-menu-item>`)
          .join('');
        select.value = current;
        prpllFileSig = sig;
      }
      select.classList.remove('hidden');
    } else {
      prpllFileSig = null;
      select.classList.add('hidden');
    }
  }

  function statusLabel(status) {
    return status === 'running' ? '运行中' : status === 'warning' ? '警告' : status === 'stopped' ? '已停止' : '未知';
  }

  function workerBlock(w) {
    const running = w.status === 'running';
    const pct = w.percent != null ? w.percent : null;
    const rows = [];

    if (w.exponent) {
      rows.push(
        `<div class="worker-head">
          <span class="worker-title">Worker ${w.worker} · M<span class="exp">${fmtNum(w.exponent)}</span></span>
          <span class="worker-note">${esc(w.statusNote || '')}</span>
        </div>
        <div class="progress-row">
          <mdui-linear-progress value="${(pct != null ? pct : 0) / 100}"></mdui-linear-progress>
          <span class="progress-pct">${pct != null ? pct.toFixed(2) : '0.00'}%</span>
        </div>`
      );
      rows.push(
        `<div class="kv-list kv-list--2">
          ${kvRow('pin', '迭代进度', `<b>${fmtNum(w.iteration)}</b> / ${fmtNum(w.total || w.exponent)}`)}
          ${kvRow('timer', '预计完成', w.etaSec != null ? `<span class="timer">${fmtDur(w.etaSec)}</span><br><small style="font-weight:400">${fmtDateTime(w.etaAt)}</small>` : '—')}
          ${kvRow('bolt', '计算速度', w.itersPerSec != null ? `${w.itersPerSec.toFixed(1)} 迭代/秒` : '—')}
          ${kvRow('hourglass_top', '单次迭代', w.usPerIter != null ? `${fmtNum(w.usPerIter)} µs` : '—')}
          ${kvRow('trending_up', '每日进度', w.percentPerDay != null ? `${w.percentPerDay.toFixed(2)}%/天` : '—')}
          ${kvRow('data_object', 'FFT', esc(w.fft || '—'))}
          ${kvRow('verified', '最近校验', w.lastOk ? `迭代 ${fmtNum(w.lastOk.iteration)}<br><small style="font-weight:400">${esc(w.lastOk.at || '')}${w.lastOk.z != null ? ' · Z=' + fmtNum(w.lastOk.z) : ''}</small>` : '—')}
          ${kvRow('key', '证明文件', w.proofPower != null ? `${fmtNum(w.proofCount || 0)} / ${Math.pow(2, w.proofPower)} 块（2^${w.proofPower}）` : '—')}
          ${kvRow('history', '本次运行', w.sessionSinceSec != null ? fmtDur(w.sessionSinceSec) : '—')}
          ${kvRow('restart_alt', '重启次数', fmtNum(w.startCount || 0))}
          ${kvRow('info', '版本', esc(w.version || '—'))}
          ${kvRow('memory', '运行环境', esc(w.device || '—'))}
        </div>`
      );
    } else {
      rows.push(`<div class="worker-head"><span class="worker-title">Worker ${w.worker}</span><span class="worker-note">${esc(w.statusNote)}</span></div>`);
      rows.push(`<div class="empty">${running ? '正在初始化 / 等待任务…' : esc(w.statusNote)}</div>`);
    }

    if (w.warningCount) {
      rows.push(
        w.warnings
          .map((x) => `<div class="warn-row ${/error|stuck|abort/i.test(x) ? 'error' : ''}">${esc(x)}</div>`)
          .join('')
      );
    }
    return `<div class="worker-block">${rows.join('')}</div>`;
  }

  // ---- AutoPrimeNet ----
  function renderApn(apn, prime) {
    setBadge($('#apnStatus'), apn.status, statusLabel(apn.status));
    $('#apnStatus').title = apn.statusNote || '';

    apnNextCheckTs = apn.nextCheck ? new Date(apn.nextCheck.replace(' ', 'T')).getTime() : null;

    let html = `<div class="kv-list kv-list--2">`;
    html += kvRow('person', 'PrimeNet 用户', esc(apn.user || '—'));
    html += kvRow('desktop_windows', '设备', esc(apn.cpuBrand || '—'));
    html += kvRow('schedule', '上次签到', esc(apn.lastCheck || '—'));
    // 重绘时直接渲染真实倒计时，避免每 5 秒刷新闪一下占位符
    html += kvRow('event_available', '下次签到', apn.nextCheck ? `<span class="timer" id="apnNextCheck" title="${esc(fmtDateTime(apnNextCheckTs))}">${countdownText(apnNextCheckTs)}</span><br><small style="font-weight:400">${esc(apn.nextCheck)}</small>` : '—');
    html += kvRow('autorenew', '检查间隔', apn.checkIntervalH ? `${apn.checkIntervalH} 小时` : '—');
    html += kvRow(
      'hourglass_bottom',
      '队列预计耗时',
      apn.queueEtaSec != null
        ? `<b>${fmtDur(apn.queueEtaSec)}</b><br><small style="font-weight:400">${fmtDateTime(apn.queueEtaAt)} 完成全部队列</small>`
        : esc(apn.queueEta || '—')
    );
    html += kvRow('analytics', '30 天滚动平均', apn.rollingAverage != null ? fmtNum(apn.rollingAverage) + ' GHz·天/天' : '—');
    html += kvRow('memory', '单次迭代', apn.msecPerIter != null ? `${apn.msecPerIter} ms` : '—');
    html += kvRow('info', '版本', esc(apn.version || '—'));
    html += kvRow('folder', '监控目录', esc(apn.watcher || '—'));
    html += `</div>`;

    if (apn.assignments && apn.assignments.length) {
      html += `<div class="sub-list list-scroll"><div class="sub-list-title">当前分配（${apn.assignments.length}）</div>`;
      for (const a of apn.assignments) {
        const typeClass = a.worktype === 'PRPDC' ? 'dc' : a.worktype === 'CERT' ? 'cert' : '';
        html += `<div class="sub-row">
          <span class="type-badge ${typeClass}">${esc(a.worktype || '?')}</span>
          <div class="main">
            <div class="t1">M${fmtNum(a.exponent)}</div>
            <div class="t2">${esc(a.doneDate || '')}${aidHtml(a.aid)}</div>
          </div>
          <div class="right">${esc(a.etaText || '—')}</div>
        </div>`;
      }
      html += `</div>`;
    }

    $('#apnBody').innerHTML = html;
  }

  // ---- 工作队列 ----
  function renderQueue(queue) {
    $('#queueSummary').textContent = queue.length ? `共 ${queue.length} 个任务` : '暂无任务';
    const box = $('#queueList');
    if (!queue.length) {
      box.innerHTML = `<div class="empty">工作队列为空</div>`;
      return;
    }
    box.innerHTML = queue
      .map((q, i) => {
        const typeClass = q.worktype === 'PRPDC' ? 'dc' : q.worktype === 'CERT' ? 'cert' : '';
        const bitsText =
          q.worktype === 'CERT'
            ? q.bits != null
              ? `验证 ${fmtNum(q.bits)} 次平方`
              : '证书验证任务'
            : q.bits != null
              ? `已试除 ${fmtNum(q.bits)} bits`
              : '';
        return `<div class="sub-row">
          <span class="type-badge ${typeClass}">${esc(q.worktypeLabel || q.worktype)}</span>
          <div class="main">
            <div class="t1">M${fmtNum(q.exponent)}</div>
            <div class="t2">${esc(q.file)}${bitsText ? ' · ' + bitsText : ''}${aidHtml(q.aid)}</div>
          </div>
          <div class="right">#${i + 1}</div>
        </div>`;
      })
      .join('');
  }

  // ---- 最近结果 ----
  function renderResults(results) {
    $('#resultsSummary').textContent = results.length ? `最近 ${results.length} 条` : '暂无结果';
    const box = $('#resultsList');
    if (!results.length) {
      box.innerHTML = `<div class="empty">暂无已完成的结果</div>`;
      return;
    }
    const statusMap = {
      C: { cls: '', text: '合数' },
      P: { cls: 'prime', text: '素数!' },
      F: { cls: 'factor', text: '因子' },
      NF: { cls: 'factor', text: '无因子' },
      LL: { cls: '', text: 'LL' },
    };
    box.innerHTML = results
      .map((r) => {
        const isCert = /^Cert/i.test(r.worktype || '');
        const st = isCert
          ? { cls: 'cert', text: '验证通过' }
          : statusMap[r.status] || { cls: '', text: r.status || '?' };
        return `<div class="sub-row">
          <span class="result-status ${st.cls}" title="${esc(st.text)}">${esc(st.text.charAt(0))}</span>
          <div class="main">
            <div class="t1">M${fmtNum(r.exponent)}</div>
            <div class="t2">${esc(r.timestamp ? fmtLocal(r.timestamp) : '')} · ${esc(workTypeLabel(r.worktype) || '')} · ${esc(r.program || '')}${r.errors != null ? ` · Gerbicz 错误 ${esc(r.errors)}` : ''}${r.squarings != null ? ` · ${fmtNum(r.squarings)} 次平方` : ''}</div>
          </div>
          <div class="right mono">${esc((isCert ? r.sha3 || '' : r.res64 || '').slice(0, 12))}</div>
        </div>`;
      })
      .join('');
  }

  // ---- 数据与磁盘 ----
  function fileIcon(name) {
    if (/gpuowl|autoprimenet|\.log$/.test(name)) return 'article';
    if (/worktodo/.test(name)) return 'playlist_play';
    if (/results/.test(name)) return 'fact_check';
    if (/prime\.ini/.test(name)) return 'settings';
    if (/config/.test(name)) return 'tune';
    return 'insert_drive_file';
  }

  function renderFiles(storage) {
    // prpll 模式只有 worktodo-{n}.txt，没有 worktodo.txt；~lock 是锁文件，均过滤
    let list = (storage || []).filter((f) => f.name !== 'worktodo.txt' && f.name !== '~lock');

    // 把分散的 *.cert 证书文件聚合为一个虚拟 "cert/" 目录，保持列表简洁
    const certs = list.filter((f) => f.type !== 'dir' && /\.cert$/i.test(f.name));
    if (certs.length) {
      list = [
        {
          name: 'cert',
          type: 'dir',
          size: certs.reduce((s, c) => s + (c.size || 0), 0),
          count: certs.length,
          mtime: Math.max(...certs.map((c) => c.mtime || 0)),
          virtual: true,
        },
        ...list.filter((f) => !(f.type !== 'dir' && /\.cert$/i.test(f.name))),
      ];
    }
    list.sort((a, b) => (b.size || 0) - (a.size || 0));

    const total = list.reduce((s, f) => s + (f.size || 0), 0);
    const dirs = list.filter((f) => f.type === 'dir');
    const files = list.filter((f) => f.type !== 'dir');
    $('#filesSummary').textContent = list.length
      ? `${dirs.length} 个目录 · ${files.length} 个文件 · 合计 ${fmtBytes(total)}`
      : '暂无数据';
    const box = $('#filesList');
    if (!list.length) {
      box.innerHTML = `<div class="empty">暂无数据</div>`;
      return;
    }
    box.innerHTML = list
      .map((f) => {
        const ageSec = f.mtime ? Math.max(0, (Date.now() - f.mtime) / 1000) : null;
        const isDir = f.type === 'dir';
        const detail = isDir
          ? `${fmtBytes(f.size)} · ${f.virtual ? `${fmtNum(f.count)} 个证书` : `${fmtNum(f.count)} 个文件`} · ${fmtDur(ageSec)} 前更新`
          : `${fmtBytes(f.size)} · ${fmtDur(ageSec)} 前更新`;
        return `<div class="sub-row file-row">
          <mdui-icon name="${isDir ? 'folder' : fileIcon(f.name)}" class="file-icon ${isDir ? 'dir' : ''}"></mdui-icon>
          <div class="main">
            <div class="t1 mono">${esc(f.name)}${isDir ? '/' : ''}</div>
            <div class="t2">${detail}</div>
          </div>
          <div class="right">${fmtClock(f.mtime)}</div>
        </div>`;
      })
      .join('');
  }

  // ---------------------------------------------------------------- 图表
  function chartRangeMs() {
    const map = { cur: Infinity, '3h': 3 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 24 * 3600e3, all: Infinity };
    return map[chartRange] != null ? map[chartRange] : Infinity;
  }

  /** 图表空状态文案：区分“任务刚开始/进度点不足”与“该范围确实无数据” */
  function chartEmptyNote(worker, points) {
    if (worker && worker.exponent != null) {
      const cur = (points || []).filter((p) => p[2] === worker.exponent).length;
      if (cur < 2) {
        const per = worker.usPerIter
          ? Math.max(1, Math.round((100000 * worker.usPerIter) / 60000))
          : null;
        const base = '当前任务刚开始，进度点不足 2 个，暂无法绘制折线（每 10 万次平方记录一个点）';
        return per ? `${base}，预计约 ${per} 分钟后出现` : base;
      }
    }
    return '该时间范围暂无数据';
  }

  // Both canvases share one absolute time window. The scrollable element is
  // only a timeline track, so high zoom never allocates a giant canvas.
  const timeline = { bounds: null, view: null, detail: null, controls: [], generation: 0 };
  function zoomWindow(bounds, view, factor, anchor) {
    const [lo, hi] = bounds;
    const [a, b] = view || bounds;
    const span = Math.max(300000, Math.round((b - a) / factor));
    if (span >= hi - lo) return null;
    const start = Math.max(lo, Math.min(hi - span, Math.round(a + anchor * (b - a - span))));
    return [start, start + span];
  }

  function initChartDrag(canvas) {
    let drag = null;
    let frame = 0;
    function pan() {
      frame = 0;
      if (!drag || !timeline.view || drag.bounds !== timeline.bounds) return;
      const [lo, hi] = drag.bounds;
      const offset = Math.round((drag.x - drag.current) * drag.span / drag.width);
      const start = Math.max(lo, Math.min(hi - drag.span, drag.start + offset));
      if (start !== timeline.view[0]) setWindow([start, start + drag.span]);
    }
    function finish(e) {
      if (!drag || (e.pointerId != null && drag.id !== e.pointerId)) return;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (e.type === 'pointerup') {
        drag.current = e.clientX;
        pan();
      }
      const id = drag.id;
      drag = null;
      timeline.dragging = false;
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      canvas.style.cursor = timeline.view ? 'grab' : 'default';
      if (timeline.pendingBounds) {
        timeline.pendingBounds = false;
        if (statusData) drawCharts(statusData.prpll);
      }
    }
    canvas.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !timeline.view || timeline.dragging) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, current: e.clientX,
        width: Math.max(1, canvas.clientWidth - 60), bounds: timeline.bounds,
        start: timeline.view[0], span: timeline.view[1] - timeline.view[0] };
      timeline.dragging = canvas;
      canvas.style.cursor = 'grabbing';
      canvas.onmouseleave?.();
    });
    canvas.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!(e.buttons & 1)) return finish(e);
      drag.current = e.clientX;
      if (!frame) frame = requestAnimationFrame(pan);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, finish);
    }
    window.addEventListener('blur', finish);
  }

  function setWindow(view, redraw = true) {
    const id = ++timeline.generation;
    clearTimeout(timeline.timer);
    timeline.request?.abort();
    timeline.preview = view ? timeline.detail || timeline.preview : null;
    timeline.view = view;
    timeline.detail = null;
    timeline.failed = false;
    if (redraw && statusData) drawCharts(statusData.prpll);
    if (!view || id !== timeline.generation) return;
    const params = new URLSearchParams({ from: view[0], to: view[1], worker: timeline.worker, neighbors: 1, buffer: 1 });
    if (chartRange === 'cur' && timeline.exponent) params.set('exponent', timeline.exponent);
    timeline.timer = setTimeout(async () => {
      if (id !== timeline.generation) return;
      timeline.request = new AbortController();
      try {
        const response = await fetch('/api/chart?' + params, { signal: timeline.request.signal, cache: 'no-store' });
        if (!response.ok) throw Error('HTTP ' + response.status);
        const data = await response.json();
        if (id === timeline.generation) timeline.detail = data;
      } catch (e) {
        if (id === timeline.generation) timeline.failed = true;
      }
      if (id === timeline.generation && statusData) {
        if (timeline.detail) timeline.preview = null;
        drawCharts(statusData.prpll);
      }
    }, 100);
  }

  function zoomTimeline(factor, anchor) {
    if (!timeline.bounds) return false;
    const view = zoomWindow(timeline.bounds, timeline.view, factor, Math.max(0, Math.min(1, anchor)));
    if (String(view) === String(timeline.view)) return false;
    setWindow(view);
    return true;
  }

  function syncTimeline() {
    const { bounds, view } = timeline;
    for (const c of timeline.controls) {
      const { rail, track } = c;
      rail.hidden = !view;
      if (!bounds || !view) continue;
      const total = bounds[1] - bounds[0];
      const span = view[1] - view[0];
      const ratio = total / span;
      rail.setAttribute('aria-label', c.label + '时间轴，' + fmtDateTime(view[0]) + ' 至 ' +
        fmtDateTime(view[1]) + (timeline.failed ? '，明细读取失败' : ''));
      track.style.width = Math.min(4000000, Math.ceil(rail.clientWidth * ratio)) + 'px';
      const max = rail.scrollWidth - rail.clientWidth;
      const target = Math.round(max * (view[0] - bounds[0]) / (total - span));
      c.expected = target;
      if (Math.abs(rail.scrollLeft - target) > 0.5) rail.scrollLeft = target;
    }
  }

  function initTimeline(canvas, label) {
    const rail = document.createElement('div');
    rail.className = 'time-rail';
    rail.tabIndex = 0;
    rail.setAttribute('aria-label', label + '时间轴，左右滚动查看');
    const track = document.createElement('div');
    rail.append(track);
    rail.hidden = true;
    canvas.parentElement.after(rail);
    const c = { rail, track, label, expected: 0 };
    timeline.controls.push(c);
    initChartDrag(canvas);
    rail.addEventListener('scroll', () => {
      if (!timeline.view || Math.abs(rail.scrollLeft - c.expected) <= 1) return;
      const [lo, hi] = timeline.bounds;
      const span = timeline.view[1] - timeline.view[0];
      const max = rail.scrollWidth - rail.clientWidth;
      if (max <= 0) return;
      const fraction = Math.min(1, Math.max(0, rail.scrollLeft / max));
      const start = Math.round(lo + fraction * (hi - lo - span));
      setWindow([start, start + span]);
    });
    const anchor = x => (x - canvas.getBoundingClientRect().left - 48) / Math.max(1, canvas.clientWidth - 60);
    canvas.addEventListener('wheel', e => {
      if (!timeline.bounds || e.ctrlKey || e.metaKey || timeline.dragging) return;
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        if (timeline.view) {
          e.preventDefault();
          rail.scrollLeft += e.deltaX || e.deltaY;
        }
        return;
      }
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 200 : 1);
      if (zoomTimeline(Math.exp(-Math.max(-1, Math.min(1, delta / 280))), anchor(e.clientX))) e.preventDefault();
    }, { passive: false });
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', label + '，加减键缩放，左右键平移');
    canvas.addEventListener('keydown', e => {
      if (['+', '=', '-'].includes(e.key)) {
        zoomTimeline(e.key === '-' ? 0.5 : 2, 0.5);
        e.preventDefault();
      } else if (timeline.view && ['ArrowLeft','ArrowRight'].includes(e.key)) {
        rail.scrollLeft += (e.key === 'ArrowLeft' ? -1 : 1) * rail.clientWidth / 4;
        e.preventDefault();
      }
    });
    let distance = 0;
    const pinch = e => {
      if (e.touches.length !== 2) { distance = 0; return; }
      const [a,b] = e.touches;
      const d = Math.hypot(a.clientX-b.clientX, a.clientY-b.clientY);
      if (distance && d) zoomTimeline(d/distance, anchor((a.clientX+b.clientX)/2));
      distance = d;
      if (e.cancelable) e.preventDefault();
    };
    for (const event of ['touchstart','touchmove','touchend','touchcancel']) {
      canvas.addEventListener(event, pinch, { passive: false });
    }
  }

  // Clip the polyline, not just its samples. Flag generated endpoints so they
  // never look like measured values or contribute to the sample average.
  function clipChartPoints(points, [start, end]) {
    const out = [];
    let lo = 0, hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid][0] < start) lo = mid + 1;
      else hi = mid;
    }
    function edge(i, t) {
      const a = points[i - 1], b = points[i];
      if (!a || !b || a[2] !== b[2] || a[0] >= t || b[0] <= t) return;
      const ratio = (t - a[0]) / (b[0] - a[0]);
      out.push([t, a[1] + (b[1] - a[1]) * ratio, a[2], true]);
    }
    edge(lo, start);
    while (lo < points.length && points[lo][0] <= end) out.push(points[lo++]);
    edge(lo, end);
    return out;
  }

  function refreshBounds(points) {
    if (timeline.dragging) {
      if (points.at(-1)?.[0] !== timeline.bounds?.[1] || points[0]?.[0] !== timeline.bounds?.[0]) {
        timeline.pendingBounds = true;
      }
      return;
    }
    const old = timeline.bounds;
    const lo = points[0]?.[0], hi = points.at(-1)?.[0];
    timeline.bounds = hi > lo ? [lo, hi] : null;
    if (!timeline.view || !old || (old[0] === lo && old[1] === hi)) return;
    const [a, b] = timeline.view;
    const span = b - a;
    if (!timeline.bounds || hi - lo <= span) return setWindow(null, false);
    // Stay pinned to live data only at the right edge. Historical views
    // keep their absolute timestamps until the rolling range overtakes them.
    const end = b === old[1] ? hi : Math.min(hi, Math.max(lo + span, b));
    if (end !== b) setWindow([end - span, end], false);
  }

  // A lightweight overlay moves independently of the canvas bitmap.
  const guides = new WeakMap();
  function chartGuide(canvas) {
    if (!guides.has(canvas)) {
      const line = document.createElement('div');
      const dot = document.createElement('span');
      line.className = 'chart-guide';
      line.setAttribute('aria-hidden', 'true');
      line.hidden = true;
      line.append(dot);
      canvas.after(line);
      guides.set(canvas, { line, dot });
    }
    return guides.get(canvas);
  }

  const hoverCharts = new Map();
  let hoverPointer = null;

  function clearHover() {
    hoverPointer = null;
    for (const show of hoverCharts.values()) show(null);
  }

  function drawCharts(prpll) {
    hoverCharts.clear();
    let worker = prpll.workers && prpll.workers[0];
    if (!worker) {
      timeline.bounds = timeline.view = null;
      syncTimeline();
      hoverPointer = null;
      for (const id of ['progress', 'speed']) {
        const canvas = $('#' + id + 'Chart');
        canvas.onmousemove = canvas.onmouseleave = null;
        chartGuide(canvas).line.hidden = true;
        $('#' + id + 'Tip').style.display = 'none';
      }
      drawEmptyChart($('#progressChart'), '暂无数据');
      drawEmptyChart($('#speedChart'), '暂无数据');
      return;
    }
    const progress = worker.history ? worker.history.progress : [];
    const speed = worker.history ? worker.history.speed : [];
    // During a CERT the status card follows the live log, while the charts stay on PRP.
    if (worker.total) worker = { ...worker, exponent: progress.at(-1)?.[2], itersPerSec: speed.at(-1)?.[1] };
    const since = Date.now() - chartRangeMs();
    let progInRange = progress.filter((p) => p[0] >= since);
    let speedInRange = speed.filter((p) => p[0] >= since);
    // “当前任务”：只显示当前正在运行的指数（不限时间）
    if (chartRange === 'cur' && worker.exponent != null) {
      progInRange = progInRange.filter((p) => p[2] === worker.exponent);
      speedInRange = speedInRange.filter((p) => p[2] === worker.exponent);
    }

    if (timeline.worker !== worker.worker || chartRange === 'cur' && timeline.exponent !== worker.exponent) {
      timeline.generation++;
      timeline.preview = timeline.view = timeline.detail = null;
    }
    timeline.worker = worker.worker;
    timeline.exponent = worker.exponent;
    refreshBounds(progInRange);
    if (timeline.view) {
      const visible = (metric, base) => {
        if (timeline.detail) return clipChartPoints(timeline.detail[metric], timeline.view);
        const preview = timeline.preview?.[metric];
        if (!preview?.length) return clipChartPoints(base, timeline.view);
        const a = preview[0][0], b = preview.at(-1)[0];
        if (a <= timeline.view[0] && b >= timeline.view[1]) return clipChartPoints(preview, timeline.view);
        return clipChartPoints([...base.filter(p => p[0] < a), ...preview,
          ...base.filter(p => p[0] > b)], timeline.view);
      };
      progInRange = visible('progress', progInRange);
      speedInRange = visible('speed', speedInRange);
    }
    syncTimeline();
    const order = worker.history?.order || progress;
    if (timeline.order !== order) {
      timeline.order = order;
      timeline.colors = chartPalette(worker.history?.order || progress.map(p => p[2]));
    }
    const gaps = worker.history?.gaps || [];
    drawLineChart($('#progressChart'), $('#progressTip'), progInRange, {
      gaps,
      yAuto: true, // 纵轴按数据范围自动缩放（限制在 0~100）
      yMin: 0,
      yMax: 100,
      yFmt: (v) => v.toFixed(0) + '%',
      valueFmt: (v) => v.toFixed(2) + '%',
      label: !timeline.view && worker.exponent ? `M${fmtNumCompact(worker.exponent)}` : '',
      emptyText: chartEmptyNote(worker, progInRange),
    });

    drawLineChart($('#speedChart'), $('#speedTip'), speedInRange, {
      gaps, speed: true,
      yAuto: true, // 纵轴按数据范围自动缩放
      yFmt: (v) => fmtNumCompact(v) + '/s',
      valueFmt: (v) => fmtNumCompact(v) + ' 迭代/秒',
      yMin: 0,
      label: !timeline.view && worker.itersPerSec != null ? `${worker.itersPerSec.toFixed(1)} 迭代/秒` : '',
      emptyText: chartEmptyNote(worker, speedInRange),
      showAvg: true,
    });
    // Recompute against fresh points on automatic refresh.
    if (hoverPointer) {
      const { canvas, clientX, clientY } = hoverPointer;
      hoverPointer = null;
      const rect = canvas.getBoundingClientRect();
      if (canvas.onmousemove && clientY >= rect.top && clientY <= rect.bottom) {
        canvas.onmousemove({ clientX, clientY });
      } else clearHover();
    }
  }

  function sizeChart(canvas, ctx) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || canvas.parentElement.clientWidth || 400;
    const h = 220;
    const width = Math.round(w * dpr), height = Math.round(h * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function drawEmptyChart(canvas, text) {
    const ctx = canvas.getContext('2d');
    const { w } = sizeChart(canvas, ctx);
    ctx.clearRect(0, 0, w, 220);
    ctx.fillStyle = cssVar('--mdui-color-on-surface-variant');
    ctx.font = '14px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(text, w / 2, 110);
  }

  function cssVar(name) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v ? `rgb(${v})` : '#888';
  }

  /** 图表多任务调色板（深浅主题下均清晰） */
  const CHART_COLORS = ['#f4511e', '#8e24aa', '#00897b', '#1e88e5', '#c0ca33', '#43a047', '#6d4c41', '#3949ab', '#d81b60', '#00acc1'];

  // Assign by exponent, independent of segment order, zoom and visible range.
  // Use the high bits so that odd exponents can reach all ten palette slots.
  function chartColor(exponent) {
    const fraction = (Math.imul(Number(exponent), 0x9e3779b1) >>> 0) / 0x100000000;
    return CHART_COLORS[Math.floor(fraction * CHART_COLORS.length)];
  }

  // Resolve collisions against the worker's full PRP order, never the viewport.
  function chartPalette(order) {
    const neighbors = new Map();
    let prev;
    for (const exp of order) {
      if (!neighbors.has(exp)) neighbors.set(exp, new Set());
      if (prev != null && prev !== exp) {
        neighbors.get(prev).add(exp);
        neighbors.get(exp).add(prev);
      }
      prev = exp;
    }
    const colors = new Map();
    for (const [exp, adjacent] of neighbors) {
      const used = new Set([...adjacent].map(e => colors.get(e)));
      const preferred = chartColor(exp);
      colors.set(exp, !used.has(preferred) ? preferred :
        CHART_COLORS.find(c => !used.has(c)) || preferred);
    }
    return colors;
  }

  /**
   * 绘制折线图，支持按任务（指数）分段、不同颜色、悬停提示。
   * @param {HTMLCanvasElement} canvas
   * @param {HTMLElement} tipEl 悬停提示容器（.chart-tip）
   * @param {Array<[number, number, number]>} points 三元组 [ts, value, exponent]
   */
  function drawLineChart(canvas, tipEl, points, opts) {
    const ctx = canvas.getContext('2d');
    canvas.onmousemove = canvas.onmouseleave = null;
    canvas.style.cursor = timeline.dragging === canvas ? 'grabbing' : timeline.view ? 'grab' : 'default';
    if (tipEl && !hoverPointer) tipEl.style.display = 'none';
    const { line, dot } = chartGuide(canvas);
    line.hidden = true;
    const windowRange = timeline.view || timeline.bounds;
    const gapOnly = windowRange && opts.gaps.some(([a,b]) => a <= windowRange[0] && b >= windowRange[1]);
    const touchesGap = windowRange && opts.gaps.some(([a,b]) => a < windowRange[1] && b > windowRange[0]);
    if (points.length < 2 && !touchesGap) {
      drawEmptyChart(canvas, timeline.view ? '该时段数据不足，请缩小或左右平移' : opts.emptyText || '暂无数据');
      if (tipEl) tipEl.style.display = 'none';
      return;
    }

    const { w, h } = sizeChart(canvas, ctx);
    const padL = 48;
    const padR = 12;
    const padT = 18;
    const padB = 26;
    const iw = w - padL - padR;
    const ih = h - padT - padB;

    // 按指数切分为连续段（同 worker 同一时刻只跑一个指数，故同指数时间上连续）
    const segments = [];
    for (const p of points) {
      const exp = p[2] != null ? p[2] : null;
      const last = segments[segments.length - 1];
      if (last && last.exponent === exp) {
        last.pts.push(p);
      } else {
        segments.push({ exponent: exp, color: timeline.colors.get(exp) || chartColor(exp), pts: [p] });
      }
    }

    line.style.top = padT + 'px';
    line.style.height = ih + 'px';
    const [t0, t1] = windowRange || [points[0][0], points.at(-1)[0]];
    const gaps = opts.gaps.filter(([a,b]) => a < t1 && b > t0);
    const inGap = time => gaps.some(([a,b]) => a < time && time < b);
    const vals = points.map((p) => p[1]);
    const dataMin = vals.length ? Math.min(...vals) : 0;
    const dataMax = vals.length ? Math.max(...vals) : 1;
    let yMin, yMax;
    if (opts.yAuto) {
      const pad = Math.max(1, (dataMax - dataMin) * 0.1);
      yMin = Math.max(opts.yMin != null ? opts.yMin : -Infinity, dataMin - pad);
      yMax = Math.min(opts.yMax != null ? opts.yMax : Infinity, dataMax + pad);
    } else {
      yMin = opts.yMin != null ? opts.yMin : Math.min(0, dataMin) * 0.9;
      yMax = opts.yMax != null ? opts.yMax : dataMax * 1.1;
    }
    if (yMax - yMin < 1e-9) {
      yMin -= 1;
      yMax += 1;
    }
    const span = Math.max(1, t1 - t0);
    const x = (t) => padL + ((t - t0) / span) * iw;
    const y = (v) => padT + (1 - (v - yMin) / (yMax - yMin || 1)) * ih;

    const gridColor = cssVar('--mdui-color-outline-variant');
    const textColor = cssVar('--mdui-color-on-surface-variant');
    const lineColor = cssVar('--mdui-color-primary');

    // 平均线：按任务（segment）分别计算，每个任务在自身时间范围内绘制
    if (opts.showAvg) {
      for (const seg of segments) {
        if (seg.pts.length < 2) continue;
        let sum = 0;
        let cnt = 0;
        for (const p of seg.pts) {
          if (!p[3] && p[1] != null) { sum += p[1]; cnt++; }
        }
        seg.avg = cnt ? sum / cnt : null;
      }
    }

    function render() {
      ctx.clearRect(0, 0, w, h);

      // 网格与坐标轴
      ctx.font = '11px sans-serif';
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      ctx.fillStyle = textColor;
      ctx.textAlign = 'right';
      const rows = 4;
      for (let i = 0; i <= rows; i++) {
        const v = yMin + ((yMax - yMin) * i) / rows;
        const yy = y(v);
        ctx.beginPath();
        ctx.moveTo(padL, yy);
        ctx.lineTo(w - padR, yy);
        ctx.stroke();
        ctx.fillText(opts.yFmt ? opts.yFmt(v) : v.toFixed(1), padL - 6, yy + 4);
      }

      const cols = Math.min(6, Math.max(3, Math.floor(iw / 90)));
      ctx.textAlign = 'center';
      for (let i = 0; i <= cols; i++) {
        const t = t0 + (span * i) / cols;
        const xx = x(t);
        ctx.beginPath();
        ctx.moveTo(xx, padT);
        ctx.lineTo(xx, h - padB);
        ctx.stroke();
        const tick = span >= 86400e3 ? fmtDateTime(t).slice(5, 10) : fmtClock(t);
        ctx.textAlign = i === cols ? 'right' : 'center';
        ctx.fillText(tick, xx, h - 8);
      }

      // Leave real outages blank on the speed chart, including its fills
      // and average lines. Preserve the axes, crosshair and progress line.
      if (opts.speed && gaps.length) {
        ctx.save();
        ctx.beginPath();
        let left = padL;
        for (const [a,b] of gaps) {
          if (x(a) > left) ctx.rect(left, 0, x(a) - left, h);
          left = x(b);
        }
        if (left < w - padR) ctx.rect(left, 0, w - padR - left, h);
        ctx.clip();
      }

      // 平均线：每个任务一条，统一用 tertiary 颜色（对比度更高），只在该任务时间范围内绘制
      const avgColor = cssVar('--mdui-color-tertiary');
      for (const seg of segments) {
        if (seg.avg == null || seg.pts.length < 2) continue;
        const x0 = x(seg.pts[0][0]);
        const x1 = x(seg.pts[seg.pts.length - 1][0]);
        const ya = y(seg.avg);
        ctx.strokeStyle = avgColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(x0, ya);
        ctx.lineTo(x1, ya);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 各任务段：数据线 + 渐变面积 + 末点
      segments.forEach((seg) => {
        if (seg.pts.length < 1) return;
        const c = seg.color;
        // 渐变面积（单段时保留，多段时也叠加半透明便于区分任务区间）
        if (seg.pts.length > 1) {
          const grad = ctx.createLinearGradient(0, padT, 0, h - padB);
          grad.addColorStop(0, hexToRgba(c, 0.16));
          grad.addColorStop(1, hexToRgba(c, 0));
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.moveTo(x(seg.pts[0][0]), h - padB);
          seg.pts.forEach((p) => ctx.lineTo(x(p[0]), y(p[1])));
          ctx.lineTo(x(seg.pts[seg.pts.length - 1][0]), h - padB);
          ctx.closePath();
          ctx.fill();
        }
        // 数据线
        ctx.strokeStyle = c;
        ctx.lineWidth = 2;
        ctx.beginPath();
        seg.pts.forEach((p, i) => (i ? ctx.lineTo(x(p[0]), y(p[1])) : ctx.moveTo(x(p[0]), y(p[1]))));
        ctx.stroke();
        // 末点
        const last = seg.pts[seg.pts.length - 1];
        if (last[3]) return;
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.arc(x(last[0]), y(last[1]), 3.5, 0, Math.PI * 2);
        ctx.fill();
      });

      if (opts.speed && gaps.length) ctx.restore();

      // 图例（左上角）：每段颜色 + M 指数
      ctx.textAlign = 'left';
      ctx.font = 'bold 11px sans-serif';
      let lx = padL;
      let ly = padT - 6;
      for (const seg of segments) {
        const name = seg.exponent != null ? `M${fmtNumCompact(seg.exponent)}` : (opts.label || '');
        if (!name) continue;
        const label = `▍${name}`;
        if (lx + ctx.measureText(label).width > w - padR - 18) {
          ctx.fillStyle = textColor;
          ctx.fillText('…', lx, ly);
          break;
        }
        ctx.fillStyle = seg.color;
        ctx.fillText(label, lx, ly);
        lx += ctx.measureText(label).width + 12;
        if (lx > w - 40) break;
      }
      // 当前速度等附加标签（右上角）
      if (opts.label && segments.length <= 1 && !opts.label.startsWith("M") && lx + ctx.measureText(opts.label).width < w - padR) {
        ctx.fillStyle = textColor;
        ctx.font = 'bold 11px sans-serif';
        const tw = ctx.measureText(opts.label).width;
        ctx.fillText(opts.label, w - padR - tw, padT - 6);
      }
    }

    /** 在按时间排序的 pts 中找最接近 targetT 的下标 */
    function nearestIdx(pts, targetT) {
      let lo = 0;
      let hi = pts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid][0] < targetT) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && Math.abs(pts[lo][0] - targetT) > Math.abs(pts[lo - 1][0] - targetT)) lo--;
      return lo;
    }

    if (points.length < 2 || (gapOnly && opts.speed)) {
      drawEmptyChart(canvas, opts.speed ? '该时段无速度采样' : '该时段无采样');
    } else render();

    if (!tipEl) return;

    // Snap once on the source chart. Only interpolate inside the matching task.
    function sample(time, source = null) {
      const gap = inGap(time);
      const seg = segments.find(s => (!source?.seg || s.exponent === source.seg.exponent) &&
        time >= s.pts[0][0] && time <= s.pts.at(-1)[0]);
      // Between different tasks there is no exponent to attach to the cursor.
      if (gap && (opts.speed || !seg)) return { seg, time, missing: true };
      if (!seg) return null;
      const pts = seg.pts;
      const i = nearestIdx(pts, time);
      const [ts, value] = pts[i];
      // If the sample budget omitted an edge, never snap across the outage.
      if (!gap && gaps.some(([a,b]) => (time <= a && ts >= b) || (time >= b && ts <= a))) {
        return { time, missing: true };
      }
      if (ts === time || (!source && !gap && !pts[i][3])) return { seg, time: ts, value, estimated: pts[i][3] };
      const [otherT, otherV] = pts[ts < time ? i + 1 : i - 1];
      return { seg, time, value: value + (otherV - value) * (time - ts) / (otherT - ts), estimated: true };
    }

    let lastHtml;
    hoverCharts.set(canvas, (source, fraction) => {
      const hit = source && (segments.includes(source.seg) ? source : sample(source.time, source));
      line.hidden = !hit;
      if (!hit) {
        tipEl.style.display = 'none';
        return;
      }
      const { seg, time, value, estimated } = hit;
      const mx = x(time);
      line.style.transform = `translateX(${mx}px)`;
      dot.hidden = !!hit.missing;
      if (!hit.missing) {
        dot.style.background = seg.color;
        dot.style.transform = `translateY(${y(value) - padT}px)`;
      }
      const name = seg?.exponent != null ? `M${fmtNumCompact(seg.exponent)}` : '';
      const text = hit.missing ? '无采样' : opts.valueFmt ? opts.valueFmt(value) : value.toFixed(2);
      const label = name ? `<span class="tip-dot" style="background:${seg.color}"></span><span>${esc(name)}</span>` : '';
      const html = `<div class="tip-title">${esc(fmtDateTime(time))}</div>` +
        `<div class="tip-row">${label}<span style="margin-left:auto;font-weight:600">${estimated ? '≈' : ''}${esc(text)}</span></div>`;
      if (html !== lastHtml) {
        tipEl.innerHTML = html;
        lastHtml = html;
      }
      tipEl.style.display = 'block';
      const left = mx + 14 + tipEl.offsetWidth > w - 4 ? mx - tipEl.offsetWidth - 14 : mx + 14;
      tipEl.style.left = Math.max(4, left) + 'px';
      tipEl.style.top = Math.max(4, Math.min(fraction * h + 12, h - tipEl.offsetHeight - 4)) + 'px';
    });
    canvas.onmouseleave = () => {
      canvas.style.cursor = timeline.dragging === canvas ? 'grabbing' : timeline.view ? 'grab' : 'default';
      clearHover();
    };
    canvas.onmousemove = ({ clientX, clientY }) => {
      if (timeline.dragging) return;
      const rect = canvas.getBoundingClientRect();
      const mx = (clientX - rect.left) * w / rect.width;
      if (mx < padL || mx > w - padR || iw <= 0) return canvas.onmouseleave();
      canvas.style.cursor = timeline.view ? 'grab' : 'crosshair';
      hoverPointer = { canvas, clientX, clientY };
      const source = sample(t0 + ((mx - padL) / iw) * span);
      for (const show of hoverCharts.values()) show(source, (clientY - rect.top) / rect.height);
    };
  }

  /** #rrggbb -> rgba() */
  function hexToRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex);
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  // ---------------------------------------------------------------- PrimeNet 账户 / 历史任务
  async function loadMersenne(force = false) {
    if (mersenneLoaded && !force && mersenneData) return;
    setBadge($('#pnStatus'), 'neutral', '加载中…');
    try {
      const url = force ? '/api/mersenne/refresh' : '/api/mersenne';
      const res = await fetch(url, { method: force ? 'POST' : 'GET', cache: 'no-store' });
      mersenneData = await res.json();
      mersenneLoaded = true;
      renderMersenne();
    } catch (e) {
      setBadge($('#pnStatus'), 'error', '请求失败');
      $('#pnBody').innerHTML = `<div class="empty">无法获取 PrimeNet 数据：${esc(e.message)}</div>`;
    }
  }

  function renderMersenne() {
    const d = mersenneData;
    if (!d) {
      renderHistoryTable();
      return;
    }

    if (d.ok) {
      setBadge($('#pnStatus'), 'ok', '已连接');
    } else if (d.stale) {
      setBadge($('#pnStatus'), 'warning', '数据过期');
    } else {
      setBadge($('#pnStatus'), 'error', '不可用');
    }

    const staleTip = $('#pnStale');
    if (!d.ok) {
      staleTip.classList.remove('hidden');
      staleTip.innerHTML = `PrimeNet 抓取失败：${esc(d.error || '未知错误')}${d.fetchedAt ? `。以下为 ${fmtDateTime(d.fetchedAt)} 的缓存数据` : ''}`;
    } else {
      staleTip.classList.add('hidden');
    }

    const fetchedAgo = d.fetchedAt ? Math.round((Date.now() - d.fetchedAt) / 1000) : null;
    const user = d.username || '—';
    const summary = { ...d.summary, byYear: {} };
    const { rows, total } = getAllHistoryRows();
    const certCount = rows.filter(r => r.type === 'CERT').length;
    summary.total = total;
    summary.lastResult = null;
    for (const r of rows) {
      const year = String(r.date || '').slice(0, 4);
      if (/^\d{4}$/.test(year)) summary.byYear[year] = (summary.byYear[year] || 0) + 1;
      if (completionTsOf(r) > (completionTsOf(summary.lastResult || {}) || 0)) summary.lastResult = r;
    }
    const activeComps = (summary.activeComputers || []).join('、') || '—';
    const allComps = (summary.computers || []).join('、') || '—';
    $('#pnBody').innerHTML = `
      <div class="kv-list kv-list--2">
        ${kvRow('person', '用户名', esc(user))}
        ${kvRow('desktop_windows', '活跃计算机', esc(activeComps))}
        ${kvRow('dns', 'PrimeNet 时间', esc(d.primeNetTime ? fmtLocal(d.primeNetTime.replace('T', ' ').slice(0, 19)) : '—'))}
        ${kvRow('update', '数据抓取时间', d.fetchedAt ? `${fmtDateTime(d.fetchedAt)}${fetchedAgo != null ? `（${fmtDur(fetchedAgo)} 前）` : ''}` : '—')}
        ${kvRow('verified', '历史结果', `${fmtNum(summary.total || 0)} 条（LL ${fmtNum(summary.ll || 0)} · PRP ${fmtNum(summary.prp || 0)}${certCount ? ' · CERT ' + fmtNum(certCount) : ''}）`)}
        ${kvRow('event', '最近完成', summary.lastResult ? `M${fmtNum(summary.lastResult.exponent)}（${esc(summary.lastResult.type)} · ${esc(fmtHistoryDate(summary.lastResult))}）` : '—')}
      </div>
    `;

    renderAssignments(d.assignments || []);

    const years = Object.entries(summary.byYear || {})
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([y, n]) => `${y} 年：${n} 条`)
      .join('<br>');
    $('#pnStatsSummary').textContent = summary.total ? `共 ${summary.total} 条结果` : '暂无结果';
    $('#pnStats').innerHTML = `
      <div class="kv-list">
        ${kvRow('fact_check', '结果总数', fmtNum(summary.total || 0))}
        ${kvRow('memory', 'LL 结果', fmtNum(summary.ll || 0))}
        ${kvRow('science', 'PRP 结果', fmtNum(summary.prp || 0))}
        ${kvRow('verified', 'CERT 结果', fmtNum(certCount || 0))}
        ${kvRow('desktop_windows', '历史计算机', esc(allComps))}
        ${kvRow('calendar_month', '按年份', years || '—')}
      </div>
    `;

    renderHistoryTable();
  }

  function renderAssignments(assignments) {
    $('#pnAssignSummary').textContent = assignments.length ? `共 ${assignments.length} 个未完成分配` : '当前无分配';
    const box = $('#pnAssignList');
    if (!assignments.length) {
      box.innerHTML = `<div class="empty">PrimeNet 当前没有分配任务</div>`;
      return;
    }
    box.innerHTML = assignments
      .slice()
      .sort((a, b) => a.exponent - b.exponent)
      .map((a) => {
        const pct = a.percent_done != null ? +a.percent_done : null;
        const bar = pct != null
          ? `<mdui-linear-progress value="${Math.min(100, Math.max(0, pct)) / 100}"></mdui-linear-progress>`
          : '';
        const etaText = a.eta_days != null && a.eta_days > 0 ? `约 ${fmtDur(a.eta_days * 86400)}` : pct != null && pct >= 99 ? '即将完成' : '—';
        return `<div class="sub-row assign-row">
          <span class="type-badge ${workTypeClass(a.work_type)}">${esc(workTypeLabel(a.work_type))}</span>
          <div class="main">
            <div class="t1">M${fmtNum(a.exponent)}</div>
            <div class="t2">分配 ${esc(fmtLocal(a.assigned))} · 更新 ${esc(fmtLocal(a.updated))}${a.expire_days != null ? ` · ${fmtNum(a.expire_days)} 天后过期` : ''}</div>
            ${pct != null ? `<div class="assign-bar">${bar}<span class="assign-pct">${pct.toFixed(1)}%</span></div>` : ''}
          </div>
          <div class="right">
            <div class="t1">${esc(fmtLocal(a.completion))}</div>
            <div class="t2">${etaText}</div>
          </div>
        </div>`;
      })
      .join('');
  }

  /** 本地计算机名（用于高亮本机完成的任务） */
  function localComputerName() {
    return (statusData && statusData.prime && statusData.prime.computerId) || null;
  }

  /** 行完成时间转 epoch（毫秒）：dateTs 一律按 UTC 解析（PRPLL 结果与 PrimeNet 时间戳均为 UTC） */
  function completionTsOf(row) {
    if (!row.dateTs) return null;
    const s = String(row.dateTs).replace(' ', 'T');
    const t = Date.parse(s.endsWith('Z') ? s : s + 'Z');
    return Number.isNaN(t) ? null : t;
  }

  /** 合并 PrimeNet 历史 + 本地 CERT 记录，并补充总耗时 / 本机标记 */
  function getAllHistoryRows() {
    const d = mersenneData;
    const base = (d && d.results) || [];
    const elapsed = (statusData && statusData.elapsed) || {};
    const assignedAt = (statusData && statusData.assignedAt) || {};
    const localName = localComputerName();

    // Exact copies can occur in both results and results_sent during upload.
    const local = new Map();
    for (const r of statusData?.historyLocal || []) {
      const key = JSON.stringify([r.exponent, r.worktype, r.timestamp, r.res64, r.sha3]);
      local.set(key, r);
    }
    const counts = new Map();
    const certRows = [];
    for (const r of local.values()) counts.set(r.exponent, (counts.get(r.exponent) || 0) + 1);
    for (const r of local.values()) {
      if (!/^Cert/i.test(r.worktype || '')) continue;
      certRows.push({
        type: 'CERT', exponent: r.exponent,
        residue: r.res64 || (r.sha3 ? 'sha3:' + r.sha3.slice(0, 16) : '—'),
        computer: localName || '本机', software: r.program || '—',
        date: r.timestamp || '', dateTs: r.timestamp || null, dateOnly: false, local: true,
        elapsedSec: counts.get(r.exponent) === 1 ? elapsed[r.exponent] ?? null : null,
      });
    }
    const primeRows = base.map(r => {
      const isLocal = !!localName && String(r.computer || '').toLowerCase() === localName.toLowerCase();
      const row = { ...r, local: isLocal, elapsedSec: null, elapsedNote: null };
      if (!isLocal || counts.get(r.exponent) !== 1) return row;
      const match = [...local.values()].find(v => v.exponent === r.exponent &&
        String(v.worktype).split('-')[0].toUpperCase() === r.type &&
        v.res64 && v.res64.toLowerCase() === String(r.residue).toLowerCase() &&
        v.timestamp?.slice(0, 10) === r.date);
      if (!match) return row;
      if (row.dateOnly) {
        row.dateTs = match.timestamp;
        row.dateOnly = false;
      }
      const done = completionTsOf(row);
      const start = assignedAt[r.exponent];
      row.elapsedSec = elapsed[r.exponent] ?? null;
      if (done && start && done > start) {
        row.elapsedSec = Math.round((done - start) / 1000);
        row.elapsedNote = '领取任务到完成任务总耗时';
      }
      return row;
    });

    const rows = [...primeRows, ...certRows];
    return { rows, total: rows.length };
  }

  /** 按当前关键词 / 类型筛选并排序的历史结果行 */
  function getHistoryRows() {
    const { rows } = getAllHistoryRows();
    const keyword = ($('#histFilter').value || '').trim().toLowerCase();
    return rows
      .filter((r) => histTypeFilter === 'ALL' || r.type === histTypeFilter)
      .filter((r) => {
        if (!keyword) return true;
        return (
          (/^m?[\d,\s]+$/i.test(keyword) &&
            String(r.exponent || '').includes(keyword.replace(/[m,\s]/gi, ''))) ||
          String(r.residue || '').toLowerCase().includes(keyword) ||
          String(r.computer || '').toLowerCase().includes(keyword) ||
          String(r.date || '').includes(keyword)
        );
      })
      .sort((a, b) => (completionTsOf(b) || 0) - (completionTsOf(a) || 0));
  }

  function renderHistoryTable() {
    const body = $('#histBody');
    const countEl = $('#histCount');
    const { total } = getAllHistoryRows();
    const rows = getHistoryRows();
    countEl.textContent = total ? `共 ${total} 条，显示 ${rows.length} 条` : '';
    if (!mersenneData) countEl.textContent = '正在加载 PrimeNet 历史，当前仅显示本地记录';
    if (!total) {
      body.innerHTML = `<tr class="empty-row"><td colspan="7">暂无数据</td></tr>`;
      return;
    }
    if (!rows.length) {
      body.innerHTML = `<tr class="empty-row"><td colspan="7">没有匹配的任务</td></tr>`;
      return;
    }
    body.innerHTML = rows
      .map(
        (r) => `<tr class="${r.local ? 'row-local' : ''}">
          <td><span class="type-badge ${workTypeClass(r.type)}">${esc(workTypeLabel(r.type))}</span></td>
          <td><a class="exp-link" href="https://www.mersenne.org/M${r.exponent}" target="_blank" rel="noopener">M${fmtNum(r.exponent)}</a></td>
          <td class="residue truncate" title="${esc(r.residue || '')}">${esc(r.residue || '—')}</td>
          <td class="truncate" title="${esc(r.computer || '')}">${esc(r.computer || '—')}${r.local && r.computer !== '本机' ? ' <span class="tag-local">本机</span>' : ''}</td>
          <td class="truncate" title="${esc(r.software || '')}">${esc(r.software || '—')}</td>
          <td class="truncate" title="${esc(fmtHistoryDate(r))}">${esc(fmtHistoryDate(r))}</td>
          <td title="${esc(r.elapsedNote || '')}">${r.elapsedSec != null ? fmtDur(r.elapsedSec) : '—'}</td>
        </tr>`
      )
      .join('');
  }

  function initMersenne() {
    $('#pnRefreshBtn').addEventListener('click', () => {
      loadMersenne(true).then(() => {
        if (window.mdui && mdui.snackbar) {
          mdui.snackbar({ message: mersenneData && mersenneData.ok ? 'PrimeNet 数据已刷新' : 'PrimeNet 刷新失败，已显示缓存' });
        }
      });
    });

    const viewport = $('#histBody').closest('.table-wrap');
    viewport.tabIndex = 0;
    viewport.setAttribute('aria-label', '历史任务，可上下左右滚动');
    const filterHistory = () => {
      renderHistoryTable();
      viewport.scrollTop = 0;
    };
    $('#histFilter').addEventListener('input', filterHistory);
    $('#histTypeFilter').addEventListener('click', (e) => {
      const chip = e.target.closest('.type-chip');
      if (!chip) return;
      document.querySelectorAll('#histTypeFilter .type-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      histTypeFilter = chip.dataset.type;
      filterHistory();
    });

    // 导出 CSV（带 BOM，Excel 可直接打开中文）
    $('#histExportBtn').addEventListener('click', () => {
      const rows = getHistoryRows();
      if (!rows.length) {
        mdui.snackbar({ message: '没有可导出的数据' });
        return;
      }
      const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const head = ['类型', '指数', 'Residue', '计算机', '软件', '完成日期', '总耗时'];
      const lines = rows.map((r) =>
        [r.type, r.exponent, r.residue, r.computer, r.software, r.dateOnly ? r.date : r.dateTs || r.date, r.elapsedSec != null ? fmtDur(r.elapsedSec) : '']
          .map(csvCell)
          .join(',')
      );
      const csv = '\ufeff' + [head.map(csvCell).join(','), ...lines].join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      a.download = `gimps-history-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
      mdui.snackbar({ message: `已导出 ${rows.length} 条记录` });
    });

    // 预取，进入页面即可见
    loadMersenne(false);
  }

  // ---------------------------------------------------------------- 任务队列管理
  async function loadTasks() {
    const id = ++taskRequest;
    try {
      const res = await fetch('/api/tasks', { cache: 'no-store' });
      const data = await res.json();
      if (id !== taskRequest) return;
      if (!data.ok) throw new Error(data.error || '队列不可用');
      const key = JSON.stringify([data, statusData?.prpll?.workers?.map(w => [w.exponent, w.running])]);
      tasksData = data;
      if (key !== taskViewKey) {
        renderTasks();
        taskViewKey = key;
      }
    } catch (e) {
      if (id !== taskRequest) return;
      taskViewKey = '';
      const box = $('#taskFiles');
      if (box) box.innerHTML = `<div class="empty">无法获取任务队列：${esc(e.message)}</div>`;
    }
  }

  function runningWorker(exp) {
    return statusData?.prpll?.workers?.find(w => w.running && w.exponent === exp);
  }

  /** 生成任务的进度/状态信息块（用于取消任务 / 取消 PrimeNet 分配对话框） */
  function taskProgressHtml(exp) {
    const w = runningWorker(exp);
    const isRunning = !!w;
    const paused = tasksData && (tasksData.paused || []).some((p) => p.exponent === exp);
    const assign = statusData && statusData.apn && statusData.apn.assignments.find((a) => a.exponent === exp);
    const q = statusData && statusData.queue && statusData.queue.find((x) => x.exponent === exp);

    const statusVal = isRunning
      ? '<span class="v ok-text">运行中</span>'
      : paused
        ? '<span class="v warn-text">已暂停</span>'
        : '<span class="v">排队中</span>';
    const typeLabel = (q && (q.worktypeLabel || q.worktype)) || (assign && assign.worktype) || null;
    const eta = assign ? assign.etaText || assign.doneDate || '—' : '—';

    let bar = '';
    const rows = [
      kvRow('play_circle', '运行状态', statusVal),
      kvRow('category', '任务类型', esc(typeLabel || '—')),
      kvRow('timer', '预计完成', esc(eta)),
    ];
    if (isRunning && w) {
      rows.push(kvRow('pin', '迭代进度', `<b>${fmtNum(w.iteration)}</b> / ${fmtNum(w.total || w.exponent)}`));
      rows.push(kvRow('bolt', '计算速度', w.itersPerSec != null ? `${w.itersPerSec.toFixed(1)} 迭代/秒` : '—'));
      if (w.percent != null) {
        bar = `<div class="progress-row dialog-bar"><mdui-linear-progress value="${Math.min(1, Math.max(0, w.percent / 100))}"></mdui-linear-progress><span class="progress-pct">${w.percent.toFixed(2)}%</span></div>`;
      }
    } else if (q) {
      const bitsText =
        q.worktype === 'CERT'
          ? q.bits != null
            ? `验证 ${fmtNum(q.bits)} 次平方`
            : '证书验证任务'
          : q.bits != null
            ? `试除位数 ${fmtNum(q.bits)} bits`
            : '';
      rows.push(kvRow('data_object', q.worktype === 'CERT' ? '验证范围' : '试除位数', `${bitsText}${aidHtml(q.aid)}`));
    }
    return `<div class="dialog-status">${bar}<div class="kv-list kv-list--2">${rows.join('')}</div></div>`;
  }

  function taskRowHtml(t, actions, running) {
    const isRunning = running && !t.pausedAt && running.has(t.exponent);
    const bitsText =
      t.type === 'CERT'
        ? t.bits != null
          ? '验证 ' + fmtNum(t.bits) + ' 次平方'
          : ''
        : t.bits != null
          ? '已试除 ' + fmtNum(t.bits) + ' bits'
          : '';
    return `<div class="sub-row task-row ${isRunning ? 'running' : ''}">
      <span class="type-badge ${workTypeClass(t.type)}">${esc(workTypeLabel(t.type))}</span>
      <div class="main">
        <div class="t1">M${fmtNum(t.exponent)}${isRunning ? '<span class="running-tag">运行中</span>' : ''}</div>
        <div class="t2">${esc(t.file || '')}${t.lineNo ? ' · 第 ' + t.lineNo + ' 行' : ''}${bitsText ? ' · ' + bitsText : ''}${aidHtml(t.aid)}</div>
      </div>
      <div class="task-actions">${actions}</div>
    </div>`;
  }

  function renderTasks() {
    const d = tasksData;
    if (!d || !d.ok) return;
    const running = new Set((statusData?.prpll?.workers || []).filter(w => w.running).map(w => w.exponent));
    const all = d.files.reduce((acc, f) => acc.concat(f.lines.map((l) => ({ ...l }))), []);
    const paused = d.paused || [];
    $('#taskCount').textContent = `队列 ${all.length} 个 · 已暂停 ${paused.length} 个`;
    $('#pausedTitle').textContent = `已暂停（${paused.length}）`;

    const filesBox = $('#taskFiles');
    if (!all.length) {
      filesBox.innerHTML = `<div class="empty">工作队列为空</div>`;
    } else {
      filesBox.innerHTML = d.files
        .map((f) => {
          const rows = f.lines
            .map((t) =>
              taskRowHtml(
                t,
                `<mdui-button-icon data-action="pause" data-exp="${t.exponent}" icon="pause" title="暂停（本地队列移除，可在暂停列表恢复）"></mdui-button-icon>
                 <mdui-button-icon data-action="cancel" data-exp="${t.exponent}" icon="delete" title="取消任务"></mdui-button-icon>`,
                running
              )
            )
            .join('');
          return `<div class="sub-list"><div class="sub-list-title">${esc(f.file)}（${f.lines.length}）</div>${rows}</div>`;
        })
        .join('');
    }

    const pausedBox = $('#taskPaused');
    if (!paused.length) {
      pausedBox.innerHTML = `<div class="empty">没有已暂停的任务</div>`;
    } else {
      pausedBox.innerHTML = paused
        .map((p) =>
          taskRowHtml(
            p,
            `<mdui-button-icon data-action="resume" data-exp="${p.exponent}" icon="play_arrow" title="恢复（加回队列末尾）"></mdui-button-icon>
             <mdui-button-icon data-action="cancel" data-exp="${p.exponent}" icon="delete" title="取消任务"></mdui-button-icon>`,
            running
          )
        )
        .join('');
    }
  }

  async function apiTask(action, payload) {
    try {
      const res = await fetch('/api/tasks/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return await res.json();
    } catch (e) {
      return { ok: false, error: '未能确认操作结果，请先检查队列再重试。' + e.message };
    }
  }

  function showTaskResult(r, okMsg) {
    if (!window.mdui || !mdui.snackbar) return;
    if (r && r.ok) {
      mdui.snackbar({ message: okMsg });
    } else {
      mdui.snackbar({ message: (r && r.error) || '操作失败' });
    }
  }

  function initTasks() {
    // 添加任务对话框
    $('#taskAddBtn').addEventListener('click', () => {
      $('#addTaskInput').value = '';
      $('#addTaskDialog').open = true;
    });
    $('#addTaskCancel').addEventListener('click', () => {
      $('#addTaskDialog').open = false;
    });
    $('#addTaskConfirm').addEventListener('click', async () => {
      const lines = ($('#addTaskInput').value || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (!lines.length) {
        mdui.snackbar({ message: '请输入至少一行任务' });
        return;
      }
      const btn = $('#addTaskConfirm');
      if (btn.loading) return;
      btn.loading = true;
      try {
        const r = await apiTask('add', { lines });
        if (!r.ok) {
          showTaskResult(r);
        } else if (r.invalid?.length) {
          const rejected = r.invalid.map(l => l.replace(/（指数已存在）$/, ''));
          $('#addTaskInput').value = rejected.join('\n');
          mdui.snackbar({ message: '已添加 ' + r.added.length + ' 个，保留 ' + rejected.length + ' 行无效或重复的任务供修改' });
        } else {
          $('#addTaskDialog').open = false;
          showTaskResult(r, '已添加 ' + r.added.length + ' 个任务');
        }
      } finally {
        btn.loading = false;
      }
      loadTasks();
    });

    // 取消任务对话框
    $('#cancelTaskCancel').addEventListener('click', () => {
      $('#cancelTaskDialog').open = false;
    });
    $('#cancelTaskConfirm').addEventListener('click', async () => {
      if (!cancelTarget) return;
      const exp = cancelTarget.exponent;
      const unreserve = $('#cancelUnreserve').checked;
      const immediate = $('#cancelImmediate').checked;
      $('#cancelTaskDialog').open = false;
      cancelTarget = null;
      if (unreserve) {
        // 不可撤销操作：二次确认，附上任务进度/状态
        pendingCancel = { exponent: exp, unreserve, immediate };
        $('#confirm2Info').innerHTML = taskProgressHtml(exp);
        $('#confirm2Dialog').open = true;
      } else {
        await doCancel(exp, unreserve, immediate);
      }
    });

    $('#confirm2Cancel').addEventListener('click', () => {
      $('#confirm2Dialog').open = false;
      pendingCancel = null;
    });
    $('#confirm2Ok').addEventListener('click', async () => {
      const p = pendingCancel;
      $('#confirm2Dialog').open = false;
      pendingCancel = null;
      if (p) await doCancel(p.exponent, p.unreserve, p.immediate);
    });

    async function doCancel(exp, unreserve, immediate) {
      const r = await apiTask('cancel', {
        exponent: exp,
        unreserve,
        immediate,
      });
      const base = `已取消 M${fmtNum(r.exponent || exp)}${immediate && r.prpll?.ok ? '（立即生效）' : ''}`;
      showTaskResult(r, base);
      if (r && r.primeNet && r.primeNet.ok) {
        mdui.snackbar({ message: '已在 PrimeNet 取消分配（服务器同步可能稍有延迟）' });
        // 刷新 PrimeNet 账户数据，让取消立即反映
        if (mersenneLoaded) loadMersenne(true);
      }
      if (r && r.primeNet && !r.primeNet.ok) {
        mdui.snackbar({ message: r.primeNet.error || r.primeNet.message || 'PrimeNet 同步取消失败' });
      }
      if (r && r.prpll && !r.prpll.ok) {
        mdui.snackbar({ message: '任务已处理，但无法中断 PRPLL：' + (r.prpll.error || '未知错误') });
      } else if (r && r.prpll && r.prpll.note && window.mdui) {
        mdui.snackbar({ message: r.prpll.note });
      }
      loadTasks();
    }

    // 暂停任务对话框
    $('#pauseTaskCancel').addEventListener('click', () => {
      $('#pauseTaskDialog').open = false;
      pauseTarget = null;
    });
    $('#pauseTaskConfirm').addEventListener('click', async () => {
      if (!pauseTarget) return;
      const exp = pauseTarget.exponent;
      const immediate = $('#pauseImmediate').checked;
      $('#pauseTaskDialog').open = false;
      pauseTarget = null;
      const r = await apiTask('pause', { exponent: exp, immediate });
      showTaskResult(r, `已暂停 M${fmtNum(exp)}${immediate && r.prpll?.ok ? '（立即生效）' : ''}，可在暂停列表恢复`);
      if (r && r.prpll && !r.prpll.ok) {
        mdui.snackbar({ message: '任务已暂停，但无法中断 PRPLL：' + (r.prpll.error || '未知错误') });
      } else if (r && r.prpll && r.prpll.note && window.mdui) {
        mdui.snackbar({ message: r.prpll.note });
      }
      loadTasks();
    });

    // 行内操作（事件委托）
    const handleAction = async (e) => {
      const btn = e.target.closest('mdui-button-icon[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const exp = parseInt(btn.dataset.exp, 10);
      if (action === 'pause') {
        pauseTarget = { exponent: exp };
        const isRunning = !!runningWorker(exp);
        $('#pauseTaskInfo').innerHTML =
          `确定暂停 <b>M${fmtNum(exp)}</b> 吗？将从工作队列移除并加入暂停列表。` +
          (isRunning ? '<br><b>该任务正在运行</b>，默认在完成当前指数后才生效。' : '<br>该任务尚未运行，暂停立即生效。');
        $('#pauseImmediateBox').classList.toggle('hidden', !isRunning);
        $('#pauseImmediate').checked = false;
        $('#pauseTaskDialog').open = true;
      } else if (action === 'resume') {
        const r = await apiTask('resume', { exponent: exp });
        showTaskResult(r, `已恢复 M${fmtNum(exp)}（加回队列末尾）`);
        loadTasks();
      } else if (action === 'cancel') {
        cancelTarget = { exponent: exp };
        const isRunning = !!runningWorker(exp);
        $('#cancelTaskInfo').innerHTML =
          `确定取消 <b>M${fmtNum(exp)}</b> 吗？将从工作队列中移除。` +
          (isRunning ? '<br><b>该任务正在运行</b>，默认在完成当前指数后才生效。' : '') +
          taskProgressHtml(exp);
        $('#cancelUnreserve').checked = true;
        $('#cancelImmediateBox').classList.toggle('hidden', !isRunning);
        $('#cancelImmediate').checked = false;
        $('#cancelTaskDialog').open = true;
      }
    };
    $('#taskFiles').addEventListener('click', handleAction);
    $('#taskPaused').addEventListener('click', handleAction);

    // ---- 导入 PrimeNet 任务（多选对话框） ----
    function syncImportChecks() {
      const checked = new Set(
        Array.from(document.querySelectorAll('#importList mdui-checkbox'))
          .filter((el) => el.checked)
          .map((el) => parseInt(el.dataset.exp, 10))
      );
      importCandidates.forEach((c) => (c._checked = checked.has(c.exponent)));
      const total = importCandidates.length;
      $('#importSelectAll').checked = total > 0 && checked.size === total;
      $('#importCount').textContent = total ? `共 ${total} 个候选，已选 ${checked.size}` : '';
      // 没有勾选任何任务时禁用"导入选中"
      $('#importConfirm').disabled = checked.size === 0;
    }

    function renderImportList() {
      const list = $('#importList');
      if (!importCandidates.length) {
        list.innerHTML = `<div class="empty">没有可导入的任务（本地队列已包含全部 PrimeNet 分配）</div>`;
        $('#importSelectAll').checked = false;
        $('#importCount').textContent = '';
        $('#importConfirm').disabled = true;
        return;
      }
      list.innerHTML = importCandidates
        .map(
          (c) => `<label class="import-item">
            <mdui-checkbox data-exp="${c.exponent}"></mdui-checkbox>
            <span class="type-badge ${workTypeClass(c.type)}">${esc(workTypeLabel(c.type))}</span>
            <span class="import-exp">M${fmtNum(c.exponent)}</span>
            <span class="import-aid" title="${esc(c.aid)}">${esc(c.aid.slice(0, 8))}…</span>
            <span class="import-bits">已试除 ${fmtNum(c.bits)} bits</span>
          </label>`
        )
        .join('');
      list.querySelectorAll('mdui-checkbox').forEach((el) => {
        const exp = parseInt(el.dataset.exp, 10);
        const c = importCandidates.find((x) => x.exponent === exp);
        if (c) el.checked = c._checked !== false;
      });
      syncImportChecks();
    }

    $('#taskImportBtn').addEventListener('click', async () => {
      // 立即弹出窗口，列表先显示"加载中"，确认按钮禁用，等候选返回后再启用
      importCandidates = [];
      $('#importTip').classList.add('hidden');
      $('#importList').innerHTML = `<div class="empty import-loading"><mdui-circular-progress></mdui-circular-progress><span>正在加载 PrimeNet 分配…</span></div>`;
      $('#importCount').textContent = '';
      $('#importConfirm').disabled = true;
      $('#importDialog').open = true;
      try {
        const r = await fetch('/api/tasks/import/candidates', { method: 'POST' }).then((x) => x.json());
        if (r && r.ok) {
          importCandidates = (r.candidates || []).map((c) => ({ ...c, _checked: true }));
          renderImportList();
        } else {
          $('#importTip').classList.remove('hidden');
          $('#importTip').innerHTML = `获取 PrimeNet 分配失败：${esc((r && r.error) || '未知错误')}`;
          $('#importList').innerHTML = `<div class="empty">加载失败</div>`;
        }
      } catch (e) {
        $('#importTip').classList.remove('hidden');
        $('#importTip').innerHTML = `获取 PrimeNet 分配失败：${esc(e.message)}`;
        $('#importList').innerHTML = `<div class="empty">加载失败</div>`;
      }
    });

    $('#importSelectAll').addEventListener('change', () => {
      const on = $('#importSelectAll').checked;
      document.querySelectorAll('#importList mdui-checkbox').forEach((el) => (el.checked = on));
      syncImportChecks();
    });
    // 反选：勾选状态取反（全选复选框与计数随之同步）
    $('#importSelectInvert').addEventListener('click', () => {
      document.querySelectorAll('#importList mdui-checkbox').forEach((el) => (el.checked = !el.checked));
      syncImportChecks();
    });
    $('#importList').addEventListener('change', syncImportChecks);
    $('#importCancel').addEventListener('click', () => {
      $('#importDialog').open = false;
    });
    $('#importConfirm').addEventListener('click', async () => {
      const btn = $('#importConfirm');
      const selected = importCandidates.filter((c) => c._checked).map((c) => c.exponent);
      if (!selected.length) {
        mdui.snackbar({ message: '请至少勾选一个任务' });
        return;
      }
      btn.loading = true;
      try {
        const r = await fetch('/api/tasks/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ exponents: selected }),
        }).then((x) => x.json());
        $('#importDialog').open = false;
        const tip = $('#taskTip');
        if (r && r.ok) {
          tip.classList.remove('hidden');
          tip.innerHTML = `导入完成：新增 ${(r.added || []).length} 个任务`;
          if (window.mdui) mdui.snackbar({ message: `已导入 ${(r.added || []).length} 个任务` });
        } else {
          tip.classList.remove('hidden');
          tip.innerHTML = `导入失败：${esc((r && r.error) || '未知错误')}`;
        }
        loadTasks();
      } catch (e) {
        if (window.mdui) mdui.snackbar({ message: '导入请求失败：' + e.message });
      } finally {
        btn.loading = false;
      }
    });

    // 懒加载：首次进入账户 / 历史 / 任务页时拉取
    $('#mainTabs').addEventListener('change', () => {
      const v = $('#mainTabs').value;
      if (v === 'tasks') loadTasks();
      if ((v === 'account' || v === 'history') && !mersenneLoaded) loadMersenne(false);
      // 打开日志页时自动滚动到底部（面板刚显示时滚动才有布局）
      if (v === 'prpll-log' && $('#prpllAutoScroll').checked) {
        const pre = $('#prpllLog');
        pre.scrollTop = pre.scrollHeight;
      }
      if (v === 'apn-log' && $('#apnAutoScroll').checked) {
        const pre = $('#apnLog');
        pre.scrollTop = pre.scrollHeight;
      }
    });
  }

  // ---------------------------------------------------------------- 日志（SSE）
  function connectLogStream(cfg) {
    const { select, filterEl, levelEl, autoEl, preEl, statusEl, btnCopy, btnClear, dlBtn, buildUrl } = cfg;
    let source = null;
    let timer = null;
    let live = false;
    let currentName = '';
    let snapshot = [];   // 完整快照行 [{level, text}]，用于过滤/高亮/复制/下载
    let curLevel = 'ALL';
    let lastText = '';

    const updateStatus = (msg) => {
      statusEl.className = 'log-status ' + (live ? 'live' : 'dead');
      statusEl.innerHTML = `<span><span class="dot"></span>${live ? '实时推送中' : '已断开，重连中…'} · ${esc(msg || '')}</span><span>${esc(currentName)}</span>`;
    };

    const render = () => {
      const keyword = filterEl.value.trim();
      const visible = snapshot.filter(l =>
        (curLevel === 'ALL' || l.level === curLevel) &&
        (!keyword || l.text.toLowerCase().includes(keyword.toLowerCase())));
      const pattern = keyword ? new RegExp('(' + escapeRegExp(keyword) + ')', 'gi') : null;
      const html = visible.map(l => {
        const text = pattern ? l.text.split(pattern).map((s,i) =>
          i % 2 ? '<mark>' + esc(s) + '</mark>' : esc(s)).join('') : esc(l.text);
        return '<span class="log-line ' + l.level + '">' + text + '</span>';
      }).join('');
      preEl.innerHTML = html || '<span class="log-line info">（无匹配行）</span>';
      lastText = visible.map(l => l.text).join('\n');
      updateStatus(visible.length === snapshot.length ? `共 ${snapshot.length} 行` : `显示 ${visible.length} / ${snapshot.length} 行`);
      if (autoEl.checked) preEl.scrollTop = preEl.scrollHeight;
    };

    const appendPlain = (lines) => {
      const frag = lines.map((l) => `<span class="log-line ${l.level}">${esc(l.text)}</span>`).join('');
      if (snapshot.length === lines.length) preEl.replaceChildren();
      preEl.insertAdjacentHTML('beforeend', frag);
      lastText = snapshot.map(l => l.text).join('\n');
      // 截断 DOM：仅保留最近 MAX_SNAPSHOT 行，防止长跑后节点无限增长（M5）
      const spans = preEl.querySelectorAll('.log-line');
      if (spans.length > MAX_SNAPSHOT) {
        const excess = spans.length - MAX_SNAPSHOT;
        for (let i = 0; i < excess; i++) {
          const first = preEl.querySelector('.log-line');
          if (first) first.remove();
          else break;
        }
      }
      preEl.scrollTop = preEl.scrollHeight;
      updateStatus(`共 ${snapshot.length} 行`);
    };

    const connect = (name) => {
      if (source) source.close();
      currentName = name;
      live = false;
      updateStatus('连接中…');

      source = new EventSource(buildUrl(name));
      source.onopen = () => {
        live = true;
        updateStatus('已连接');
      };
      source.addEventListener('snapshot', (e) => {
        const data = JSON.parse(e.data);
        if (data && data.lines) {
          snapshot = data.lines;
          render();
        }
        live = true;
      });
      source.addEventListener('lines', (e) => {
        const data = JSON.parse(e.data);
        if (data && data.lines && data.lines.length) {
          snapshot = snapshot.concat(data.lines).slice(-MAX_SNAPSHOT);
          const plain = autoEl.checked && !filterEl.value.trim() && curLevel === 'ALL';
          if (plain) appendPlain(data.lines);
          else render();
        }
      });
      source.addEventListener('rotated', () => {
        snapshot = [];
        lastText = '';
        updateStatus('日志已轮转，重新加载…');
      });
      source.addEventListener('error', () => {
        live = false;
        updateStatus('连接中断');
        // EventSource 自动重连（retry: 3000）
      });
    };

    // 选择器变化
    if (select) {
      select.addEventListener('change', () => {
        if (select.value && select.value !== currentName) connect(select.value);
      });
    }

    filterEl.addEventListener('input', render);

    // 级别筛选
    if (levelEl) {
      levelEl.addEventListener('click', (e) => {
        const chip = e.target.closest('.type-chip');
        if (!chip) return;
        levelEl.querySelectorAll('.type-chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        curLevel = chip.dataset.level;
        render();
      });
    }

    btnCopy.addEventListener('click', () => {
      if (!lastText) {
        mdui.snackbar({ message: '暂无日志内容' });
        return;
      }
      navigator.clipboard.writeText(lastText).then(
        () => mdui.snackbar({ message: '日志已复制到剪贴板' }),
        () => mdui.snackbar({ message: '复制失败' })
      );
    });

    // 下载日志
    if (dlBtn) {
      dlBtn.addEventListener('click', () => {
        if (!lastText) {
          mdui.snackbar({ message: '暂无日志内容' });
          return;
        }
        const blob = new Blob([lastText], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (currentName || 'log').replace(/[\\/:*?"<>|]/g, '_') + '.txt';
        a.click();
        URL.revokeObjectURL(a.href);
      });
    }

    btnClear.addEventListener('click', () => {
      snapshot = [];
      preEl.innerHTML = '';
      lastText = '';
      updateStatus('已清屏');
    });

    autoEl.addEventListener('change', () => {
      if (autoEl.checked) preEl.scrollTop = preEl.scrollHeight;
    });

    // 初始连接：优先用 select 中的值
    const initial = select && select.value ? select.value : buildUrl('').split('?')[0].split('/').pop();
    connect(initial);

    // 定期保活/重连兜底
    timer = setInterval(() => {
      if (!live && (!source || source.readyState === EventSource.CLOSED)) {
        connect(currentName);
      }
    }, 5000);
    window.addEventListener('beforeunload', () => {
      if (source) source.close();
      clearInterval(timer);
    });
  }

  function initLogs() {
    connectLogStream({
      select: $('#prpllLogSelect'),
      filterEl: $('#prpllFilter'),
      levelEl: $('#prpllLevels'),
      autoEl: $('#prpllAutoScroll'),
      preEl: $('#prpllLog'),
      statusEl: $('#prpllLogStatus'),
      btnCopy: $('#prpllCopyBtn'),
      btnClear: $('#prpllClearBtn'),
      dlBtn: $('#prpllDlBtn'),
      buildUrl: (name) => `/api/log-stream/${name || 'gpuowl-0.log'}?lines=${LOG_LINES}`,
    });

    connectLogStream({
      select: null,
      filterEl: $('#apnFilter'),
      levelEl: $('#apnLevels'),
      autoEl: $('#apnAutoScroll'),
      preEl: $('#apnLog'),
      statusEl: $('#apnLogStatus'),
      btnCopy: $('#apnCopyBtn'),
      btnClear: $('#apnClearBtn'),
      dlBtn: $('#apnDlBtn'),
      buildUrl: () => `/api/log-stream/autoprimenet.log?lines=${LOG_LINES}`,
    });
  }

  // ---------------------------------------------------------------- 图表时间范围 + 悬浮提示
  /** 图表时间范围切换（两个卡片共用，同步高亮） */
  function initChartRange() {
    initTimeline($('#progressChart'), '测试进度');
    initTimeline($('#speedChart'), '计算速度');
    const sync = () => {
      document.querySelectorAll('.chart-range').forEach((g) => {
        g.querySelectorAll('.type-chip').forEach((c) => {
          c.classList.toggle('active', c.dataset.range === chartRange);
        });
      });
    };
    document.querySelectorAll('.chart-range').forEach((g) => {
      g.addEventListener('click', (e) => {
        const chip = e.target.closest('.type-chip');
        if (!chip) return;
        clearTimeout(timeline.timer);
        timeline.request?.abort();
        timeline.generation++;
        timeline.preview = timeline.view = timeline.detail = timeline.bounds = null;
        syncTimeline();
        chartRange = chip.dataset.range;
        sync();
        loadStatus();
      });
    });
    sync();
  }

  /** 被截断（省略号）的元素悬浮时用 title 显示完整内容 */
  function initTooltip() {
    document.addEventListener('mouseover', (e) => {
      const target = e.target.closest(
        '.truncate, .residue, .data-table td, .sub-row .main .t1, .sub-row .main .t2, .app-title, .worker-note, .file-row .t1, .exp-link'
      );
      if (!target || target.dataset.tooltipSet) return;
      // 内容变化（innerHTML 重建）时旧元素会被替换，这里只对当前元素检查一次
      target.dataset.tooltipSet = '1';
      if (target.scrollWidth > target.clientWidth + 1 && !target.getAttribute('title')) {
        target.setAttribute('title', (target.textContent || '').trim());
      }
    });
  }

  // ---------------------------------------------------------------- 领取任务类型（WorkPreference）
  async function initWorkPref() {
    const select = $('#apnWorkPref');
    const saveBtn = $('#apnWorkPrefSave');
    const load = async () => {
      try {
        const r = await fetch('/api/settings/workpreference', { cache: 'no-store' }).then((x) => x.json());
        if (r && r.ok && r.options) {
          const def = r.defaultValue != null ? String(r.defaultValue) : '150';
          select.innerHTML = Object.entries(r.options)
            .map(([v, o]) => {
              const label = typeof o === 'string' ? o : (o && o.label) || v;
              const desc = (o && o.desc) || '';
              const isDefault = v === def;
              return (
                `<mdui-menu-item value="${v}" title="${esc(desc)}"${isDefault ? ' active' : ''}>` +
                `${esc(label)}` +
                (isDefault ? '<span slot="end-icon" class="wp-default-badge">默认</span>' : '') +
                `</mdui-menu-item>`
              );
            })
            .join('');
          select.value = r.value != null ? String(r.value) : '';
        }
      } catch (e) {
        // 静默失败，等待下次刷新重试
      }
    };
    saveBtn.addEventListener('click', async () => {
      const value = select.value;
      if (!value) {
        mdui.snackbar({ message: '请先选择任务类型' });
        return;
      }
      saveBtn.loading = true;
      try {
        const r = await fetch('/api/settings/workpreference', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: parseInt(value, 10) }),
        }).then((x) => x.json());
        if (r && r.ok) {
          mdui.snackbar({ message: `任务类型已设为：${r.label}（AutoPrimeNet 下次轮询生效）` });
          loadStatus(true);
        } else {
          mdui.snackbar({ message: (r && r.error) || '保存失败' });
        }
      } catch (e) {
        mdui.snackbar({ message: '保存失败：' + e.message });
      } finally {
        saveBtn.loading = false;
      }
    });
    await load();
  }

  // ---------------------------------------------------------------- 梅森素数发现弹窗
  const PRIME_SUBS = [
    '全宇宙第二大的秘密（第一大的还没测出来）。',
    '这比连中两次彩票头奖还难，但你的显卡真的撞上了。',
    'GIMPS 总部十二台服务器同时开了一瓶香槟。',
    '人类两百年的数学家，在你的 GPU 面前集体起立鼓掌。',
    '这一刻，欧拉、梅森、卢卡斯在数学天国同步起立。',
    '你的电费账单，终于有了一个划时代的意义。',
    '在寻找素数的无聊日子里，你亲眼见证了一个奇迹。',
    '建议立刻截图，这辈子的谈资有了。',
    '宇宙在 0.0001 秒内对你比了个大拇指。',
    '别的矿机挖币，你的显卡挖的是真理。',
  ];
  const PRIME_NOTES = [
    '注意：请勿让显卡过度兴奋，以免蓝屏。',
    '记得向 PrimeNet 提交结果，学分不能白刷。',
    '如果此刻你在吃饭，这顿饭将载入史册。',
    '请保持冷静，素数不会因为你的尖叫而改变。',
    '友情提示：别把显示器搬下楼，邻居会报警的。',
    '这是你的机器第 1 次（也可能是唯一 1 次）这么荣耀。',
    '本弹窗没有关闭按钮，因为历史没有后退键。',
    '你现在被 2147483647 个质数同时注视着。',
    '建议立刻把屏幕亮度调高，配得上这一刻。',
  ];

  function triggerPrimeOverlay(exp) {
    const digits = Math.floor(exp * Math.log10(2)) + 1;
    $('#primeExp').textContent = `M${fmtNumCompact(exp)}`;
    $('#primeFact').textContent = `M${fmtNum(exp)} = 2^${fmtNum(exp)} − 1，共 ${fmtNum(digits)} 位十进制数字，写满能绕操场一圈。`;
    $('#primeSub').textContent = pick(PRIME_SUBS);
    $('#primeNote').textContent = pick(PRIME_NOTES);
    $('#primeOverlay').classList.remove('hidden');
  }

  function initPrimeOverlay() {
    $('#primeDismiss').addEventListener('click', () => $('#primeOverlay').classList.add('hidden'));
    $('#primeOverlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) $('#primeOverlay').classList.add('hidden');
    });
  }

  // ---------------------------------------------------------------- 移动端侧滑导航
  function initDrawer() {
    const drawer = $('#navDrawer');
    const scrim = $('#drawerScrim');
    const btn = $('#drawerBtn');
    const tabs = $('#mainTabs');
    if (!drawer || !scrim || !btn || !tabs) return;

    const open = () => {
      drawer.classList.add('open');
      scrim.classList.add('show');
      drawer.setAttribute('aria-hidden', 'false');
    };
    const close = () => {
      drawer.classList.remove('open');
      scrim.classList.remove('show');
      drawer.setAttribute('aria-hidden', 'true');
    };

    btn.addEventListener('click', open);
    scrim.addEventListener('click', close);

    drawer.querySelectorAll('.nav-item').forEach((item) => {
      item.addEventListener('click', () => {
        tabs.value = item.dataset.tab;
        close();
      });
    });

    const syncActive = () => {
      const v = tabs.value;
      drawer.querySelectorAll('.nav-item').forEach((item) => {
        item.classList.toggle('active', item.dataset.tab === v);
      });
    };
    tabs.addEventListener('change', syncActive);
    syncActive();

    // 窗口拉宽到桌面尺寸时自动收起
    window.addEventListener('resize', () => {
      if (window.innerWidth > 640 && window.innerHeight > 520) close();
    });
  }

  // ---------------------------------------------------------------- 启动
  function init() {
    initTheme();
    initClock();
    initLogs();
    initMersenne();
    initTasks();
    initChartRange();
    initTooltip();
    initWorkPref();
    initPrimeOverlay();
    initDrawer();
    loadStatus();
    setInterval(() => loadStatus(false), POLL_MS);

    // 窗口大小变化时重绘图表
    const redraw = () => {
      if (statusData) drawCharts(statusData.prpll);
    };
    window.addEventListener('resize', redraw);
    if (window.ResizeObserver) {
      const obs = new ResizeObserver(() => redraw());
      document.querySelectorAll('.chart').forEach((c) => obs.observe(c));
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
