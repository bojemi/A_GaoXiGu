import {
  formatNum,
  formatPct,
  formatScore,
  buildDiagnosticRows,
  parseHoldings,
  formatCodeSuffix,
  inferMarket,
  TARGET_WEIGHT,
  HOLDING_COUNT,
  rebalancePlan,
} from './logic.js';

const q = (sel) => document.querySelector(sel);
const all = (sel) => [...document.querySelectorAll(sel)];

let db = null;
let live = null;
let industriesMap = {};
let showCandidates = false;
let showFullPool = false;
let sortKey = null;
let sortDir = -1;
let chartRange = '2021';

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function formatBeijingStamp(iso, fallbackDate) {
  if (!iso) return fallbackDate ? `${fallbackDate} 15:00:00` : '—';
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]}`;
  return String(iso).slice(0, 19).replace('T', ' ');
}

function currentStocks() {
  const raw = live?.stocks?.length ? live.stocks : db?.snapshotReplay?.stocks ?? [];
  return raw.map((s) => ({
    ...s,
    market: s.market || inferMarket(s.code),
    industry: s.industry || industriesMap[s.code] || '',
  }));
}

function buildDirectory() {
  const map = new Map();
  const add = (rows) => {
    for (const r of rows ?? []) {
      if (!r?.code) continue;
      if (!map.has(r.code)) {
        map.set(r.code, {
          code: r.code,
          name: r.name,
          market: r.market || inferMarket(r.code),
          price: r.price,
          change: r.change,
          limitUp: r.limitUp,
          limitDown: r.limitDown,
        });
      }
    }
  };
  add(currentStocks());
  add(db?.snapshot);
  add(db?.snapshotReplay?.stocks);
  if (db?.history) {
    for (const list of Object.values(db.history)) add(list);
  }
  // Built-in common high-dividend A-shares fallback for rebalance input convenience
  const extras = [
    ['601088', '中国神华', 'sh'],
    ['600900', '长江电力', 'sh'],
    ['600036', '招商银行', 'sh'],
    ['601398', '工商银行', 'sh'],
    ['601939', '建设银行', 'sh'],
    ['601288', '农业银行', 'sh'],
    ['601988', '中国银行', 'sh'],
    ['601328', '交通银行', 'sh'],
    ['601857', '中国石油', 'sh'],
    ['600028', '中国石化', 'sh'],
    ['600938', '中国海油', 'sh'],
    ['601225', '陕西煤业', 'sh'],
    ['600188', '兖矿能源', 'sh'],
    ['601699', '潞安环能', 'sh'],
    ['600985', '淮北矿业', 'sh'],
    ['601006', '大秦铁路', 'sh'],
    ['000333', '美的集团', 'sz'],
    ['000651', '格力电器', 'sz'],
  ];
  for (const [code, name, market] of extras) {
    if (!map.has(code)) map.set(code, { code, name, market });
  }
  return [...map.values()];
}

function renderTable() {
  const { winners, diagnostic, all: allRows } = buildDiagnosticRows(currentStocks(), 'fit');
  const toggleBtn = q('#toggle-candidates');
  const fullPoolWrap = q('#full-pool-wrap');
  const notice = q('#diagnostic-notice');
  const countPill = q('#count-pill');

  toggleBtn.setAttribute('aria-pressed', String(showCandidates));
  toggleBtn.textContent = showCandidates ? `只看入选（${winners.length}只）` : '查看全部候选';
  fullPoolWrap.hidden = !showCandidates;
  notice.hidden = !showCandidates;

  if (!showCandidates) {
    countPill.textContent = `当前入选：${winners.length} 只`;
  } else if (showFullPool) {
    countPill.textContent = `入选 / 全部：${winners.length} / ${allRows.length} 只`;
  } else {
    countPill.textContent = `入选 / 候选：${winners.length} / ${diagnostic.length} 只`;
  }

  for (const th of all('th.col-diag')) th.hidden = !showCandidates;

  let displayRows = !showCandidates ? [...winners] : showFullPool ? [...allRows] : [...diagnostic];

  if (sortKey) {
    displayRows.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (!Number.isFinite(av) && !Number.isFinite(bv)) return a.code.localeCompare(b.code);
      if (!Number.isFinite(av)) return 1;
      if (!Number.isFinite(bv)) return -1;
      return (av - bv) * sortDir || a.code.localeCompare(b.code);
    });
  }

  for (const btn of all('.sort-btn')) {
    const th = btn.closest('th');
    if (btn.dataset.sort === sortKey) {
      th.setAttribute('aria-sort', sortDir > 0 ? 'ascending' : 'descending');
      btn.querySelector('.sort-arrows').textContent = sortDir > 0 ? '↑' : '↓';
    } else {
      th.removeAttribute('aria-sort');
      btn.querySelector('.sort-arrows').textContent = '⇅';
    }
  }

  const tbody = q('#stock-tbody');
  tbody.replaceChildren();
  const colSpan = showCandidates ? 15 : 13;

  if (!displayRows.length) {
    const tr = el('tr');
    const td = el('td', '当前无符合筛选条件的股票（建议保持空仓观望）', 'empty-cell');
    td.colSpan = colSpan;
    tr.append(td);
    tbody.append(tr);
    return;
  }

  displayRows.forEach((s, idx) => {
    const tr = el('tr', null, s.diagStatus === '未入选' ? 'row-rejected' : '');

    // 1. 序号
    tr.append(el('td', String(idx + 1), 'col-center text-muted'));

    // 2. 名称 -> 爱问财
    const nameTd = el('td', null, 'col-left');
    const nameLink = el('a', s.name, 'stock-link');
    nameLink.href = `https://www.iwencai.com/unifiedwap/result?w=${encodeURIComponent(s.code)}`;
    nameLink.target = '_blank';
    nameLink.rel = 'noopener';
    nameTd.append(nameLink);
    if (s.limitUp) nameTd.append(el('span', '涨停不卖', 'limit-badge up'));
    if (s.limitDown) nameTd.append(el('span', '跌停不买', 'limit-badge down'));
    tr.append(nameTd);

    // 3. 代码 -> 雪球
    const codeTd = el('td', null, 'col-left');
    const marketUpper = (s.market || inferMarket(s.code) || 'sh').toUpperCase();
    const codeLink = el('a', s.code, 'code-link');
    codeLink.href = `https://xueqiu.com/S/${marketUpper}${s.code}`;
    codeLink.target = '_blank';
    codeLink.rel = 'noopener';
    codeTd.append(codeLink);
    tr.append(codeTd);

    // 4 & 5. 状态 + 未入选原因 (仅展开候选时显示)
    if (showCandidates) {
      const stTd = el('td', null, 'col-center');
      stTd.append(el('span', s.diagStatus, 'status-badge ' + (s.diagStatus === '入选' ? 'pass' : 'fail')));
      tr.append(stTd);

      const rsTd = el('td', null, 'col-left');
      if (s.diagReason) {
        const box = el('span', null, 'reason-cell');
        box.append(el('span', '!', 'reason-icon'), el('span', s.diagReason));
        rsTd.append(box);
      } else {
        rsTd.textContent = '—';
        rsTd.classList.add('text-muted');
      }
      tr.append(rsTd);
    }

    // 6. 评分
    const scoreTd = el('td', null, 'col-center');
    if (Number.isFinite(s.score)) scoreTd.append(el('span', formatScore(s.score), 'score-pill'));
    else {
      scoreTd.textContent = '—';
      scoreTd.classList.add('text-muted');
    }
    tr.append(scoreTd);

    // 7. 现价
    tr.append(el('td', formatNum(s.price)));

    // 8. 涨跌幅 (红涨绿跌)
    const dayClass = Number.isFinite(s.dayChange) ? (s.dayChange > 0 ? 'text-up' : s.dayChange < 0 ? 'text-down' : '') : 'text-muted';
    tr.append(el('td', formatPct(s.dayChange, true), dayClass));

    // 9. 20日涨跌幅 (红涨绿跌)
    const c20Class = Number.isFinite(s.change) ? (s.change > 0 ? 'text-up' : s.change < 0 ? 'text-down' : '') : 'text-muted';
    tr.append(el('td', formatPct(s.change, true), c20Class));

    // 10. 扣非净利润同比增长率
    const gClass = Number.isFinite(s.growth) ? (s.growth > 0 ? 'text-up' : s.growth < 0 ? 'text-down' : '') : 'text-muted';
    tr.append(el('td', formatPct(s.growth, true), gClass));

    // 11. 股息率
    const yText = Number.isFinite(s.yield) ? formatNum(s.yield) + '%' : '—';
    tr.append(el('td', yText, Number.isFinite(s.yield) && s.yield > 4.9 ? 'text-up' : ''));

    // 12. 市盈率TTM
    tr.append(el('td', formatNum(s.pe)));

    // 13. 静态市盈率
    tr.append(el('td', formatNum(s.staticPE)));

    // 14. 总市值(亿)
    tr.append(el('td', formatNum(s.cap)));

    // 15. 行业
    tr.append(el('td', s.industry || '—', 'col-left text-muted'));

    tbody.append(tr);
  });
}

function updateHeaderStatus() {
  const pill = q('#update-time-pill');
  const rotation = q('#rotation-status');
  const schedule = live?.schedule;
  rotation.textContent = schedule?.lastRebalanceDate
    ? `最近一轮 ${schedule.lastRebalanceDate} · ${schedule.isRebalanceDay ? '报价为调仓日 · ' : ''}下一轮 ${schedule.nextRebalanceDate ?? '待交易日历确认'}`
    : '调仓日期待最新快照确认';
  if (!live) {
    pill.textContent = '数据更新时间：本地回测快照';
    return;
  }
  const stamp = formatBeijingStamp(live.quoteTime, live.date);
  pill.textContent = `数据更新时间：${stamp}`;
  const modeLabel =
    live.mode === 'manual-quote'
      ? '盘中实时报价'
      : live.mode === 'close-quote'
        ? '收盘报价定格'
        : '收盘完整日线';
  const cov = live.quoteCount ? ` · 有效覆盖 ${live.quoteCount}/${live.stocks?.length ?? 100} 只` : '';
  pill.title = `${modeLabel}${cov}`;
}

function formatStockTag(s) {
  const suffix = formatCodeSuffix(s.code, s.market);
  return s.name && suffix ? `${s.name}(${suffix})` : s.name || suffix;
}

function renderRebalance(event) {
  event?.preventDefault();
  const inputText = q('#holdings-input').value.trim();
  const capital = q('#capital-input').valueAsNumber;
  try {
    localStorage.setItem('gx_holdings', inputText);
    localStorage.setItem('gx_capital', q('#capital-input').value);
  } catch { /* ignore */ }

  const stocks = currentStocks();
  const { winners } = buildDiagnosticRows(stocks, 'fit');
  const directory = buildDirectory();
  const held = parseHoldings(inputText, directory);
  const heldCodes = new Set(held.map((h) => h.code).filter(Boolean));
  const signalDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date());
  const isCurrent = live?.date === signalDay;
  const isRebalanceDay = isCurrent && live.schedule?.isRebalanceDay === true;
  const cycle = isRebalanceDay ? live.schedule.nextRebalanceDate : live?.schedule?.lastRebalanceDate;
  let pendingSales = [];
  let pendingBuys = [];
  try {
    const sales = JSON.parse(localStorage.getItem('gx_pending_sales'));
    const buys = JSON.parse(localStorage.getItem('gx_pending_buys'));
    if (Array.isArray(sales)) pendingSales = sales;
    if (cycle && buys?.cycle === cycle && Array.isArray(buys.codes)) pendingBuys = buys.codes;
  } catch { /* ignore */ }
  const { buys: swapIn, sales: swapOut, kept, alerts, deferredSales, deferredBuys } = rebalancePlan(
    held, winners, isCurrent ? stocks : [], isRebalanceDay, isCurrent ? pendingSales : [], isCurrent ? pendingBuys : []
  );
  if (isCurrent) {
    try {
      localStorage.setItem('gx_pending_sales', JSON.stringify(deferredSales));
      localStorage.setItem('gx_pending_buys', JSON.stringify({ cycle, codes: deferredBuys }));
    } catch { /* ignore */ }
  }

  q('#swap-in-text').textContent = swapIn.length ? swapIn.map(formatStockTag).join('、') : '无';
  q('#swap-out-text').textContent = swapOut.length ? swapOut.map(formatStockTag).join('、') : '无';
  const keepLine = q('#keep-line');
  if (kept.length) {
    keepLine.hidden = false;
    q('#keep-text').textContent = kept.map(formatStockTag).join('、');
  } else {
    keepLine.hidden = true;
  }

  const alertsBox = q('#rebalance-alerts');
  if (alerts.length) {
    alertsBox.hidden = false;
    alertsBox.replaceChildren(...alerts.map(({ stock, reason }) => el('div', `${formatStockTag(stock)} · ${reason}`)));
  } else {
    alertsBox.hidden = true;
  }

  // Equal-weight 10% capital allocation calculator
  const allocBox = q('#allocation-box');
  if (Number.isFinite(capital) && capital > 0 && winners.length > 0) {
    const targetAmt = capital * TARGET_WEIGHT;
    const table = el('table', null, 'allocation-table');
    const thead = table.createTHead();
    const hr = thead.insertRow();
    for (const h of ['目标标的', '现价', '目标权重', '目标金额', '建议整手股数', '预计买入金额', '实盘提示']) {
      hr.append(el('th', h));
    }
    const tb = table.createTBody();
    let totalSpent = 0;
    for (const w of winners) {
      const tr = tb.insertRow();
      const lots = !w.limitDown && !w.limitUp && Number.isFinite(w.price) && w.price > 0 ? Math.floor(targetAmt / w.price / 100) * 100 : 0;
      const spent = lots * (w.price || 0);
      totalSpent += spent;
      const tip = w.limitDown
        ? '跌停不买'
        : w.limitUp
          ? '涨停暂缓买入'
          : swapIn.some((stock) => stock.code === w.code)
            ? '新调入'
            : heldCodes.has(w.code)
              ? '保留 · 核对仓位'
              : isRebalanceDay ? '候选 · 暂无可用仓位' : '非调仓日候选';
      tr.append(
        el('td', formatStockTag(w)),
        el('td', formatNum(w.price)),
        el('td', `${Math.round(TARGET_WEIGHT * 100)}%`),
        el('td', '¥' + formatNum(targetAmt)),
        el('td', lots.toLocaleString('zh-CN') + ' 股'),
        el('td', '¥' + formatNum(spent)),
        el('td', tip)
      );
    }
    const cashLeft = Math.max(0, capital - totalSpent);
    const cashPct = (cashLeft / capital) * 100;
    const summary = el(
      'p',
      `候选仓位试算 · 入选 ${winners.length} / ${HOLDING_COUNT} 只 · 预计持仓 ¥${formatNum(totalSpent)} · 预计留现 ¥${formatNum(cashLeft)}（占比 ${formatNum(cashPct, 1)}%）`,
      'allocation-summary'
    );
    allocBox.replaceChildren(table, summary);
    allocBox.hidden = false;
  } else {
    allocBox.hidden = true;
  }

  q('#rebalance-output').hidden = false;
  q('#rebalance-done').hidden = false;
}

function renderBacktestMetrics() {
  if (!db) return;
  const c21 = db.compare2021?.main;
  const c10 = db.full10y?.main;
  if (c21) {
    q('#local-2021-period').textContent = `${c21.start.replace(/-/g, '/')} – ${c21.end.replace(/-/g, '/')}`;
    q('#local-2021-ret').textContent = formatPct(c21.totalReturn, true);
    q('#local-2021-cagr').textContent = formatPct(c21.cagr);
    q('#local-2021-dd').textContent = formatPct(c21.maxDrawdown);
    q('#local-2021-trough').textContent = c21.troughDate.replace(/-/g, '/');
  }
  if (c10) {
    q('#local-10y-period').textContent = `${c10.start.replace(/-/g, '/')} – ${c10.end.replace(/-/g, '/')}`;
    q('#local-10y-ret').textContent = formatPct(c10.totalReturn, true);
    q('#local-10y-cagr').textContent = formatPct(c10.cagr);
    q('#local-10y-dd').textContent = formatPct(c10.maxDrawdown);
    q('#local-10y-trough').textContent = c10.troughDate.replace(/-/g, '/');
  }
}

function drawSvgChart() {
  if (!db?.daily?.length) return;
  const svg = q('#nav-svg');
  const startDate = chartRange === '2021' ? '2021-01-01' : db.daily[0][0];
  const rows = db.daily.filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r[0]) && r[0] >= startDate);
  if (rows.length < 2) return;

  const baseMain = rows[0][1];
  const baseBench = rows[0][4];
  const points = rows.map((r) => ({
    date: r[0],
    main: r[1] / baseMain,
    bench: r[4] / baseBench,
  }));

  // Compute max drawdown trough on displayed range
  let peak = -Infinity;
  let maxDd = 0;
  let troughIdx = 0;
  points.forEach((p, i) => {
    if (p.main > peak) peak = p.main;
    const dd = p.main / peak - 1;
    if (dd < maxDd) {
      maxDd = dd;
      troughIdx = i;
    }
  });

  const W = 920;
  const H = 300;
  const pad = { top: 20, right: 20, bottom: 32, left: 52 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const allVals = points.flatMap((p) => [p.main, p.bench]);
  const minV = Math.min(0.95, ...allVals);
  const maxV = Math.max(1.1, ...allVals);
  const span = maxV - minV || 1;
  const yMin = Math.max(0, Math.floor((minV - span * 0.05) * 10) / 10);
  const yMax = Math.ceil((maxV + span * 0.08) * 10) / 10;

  const xAt = (i) => pad.left + (plotW * i) / (points.length - 1);
  const yAt = (v) => pad.top + plotH - (plotH * (v - yMin)) / (yMax - yMin || 1);

  const mainPath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(p.main).toFixed(1)}`).join(' ');
  const areaPath = `${mainPath} L${xAt(points.length - 1).toFixed(1)},${(pad.top + plotH).toFixed(1)} L${pad.left.toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;
  const benchPath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(p.bench).toFixed(1)}`).join(' ');

  const yTicks = 5;
  let gridHtml = '';
  for (let i = 0; i <= yTicks; i++) {
    const val = yMin + ((yMax - yMin) * i) / yTicks;
    const y = yAt(val).toFixed(1);
    gridHtml += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#e2e8f0" stroke-width="1"/>`;
    gridHtml += `<text x="${pad.left - 8}" y="${Number(y) + 4}" text-anchor="end" fill="#64748b" font-size="11">${val.toFixed(2)}</text>`;
  }

  const xTicks = 6;
  let xLabelsHtml = '';
  for (let i = 0; i < xTicks; i++) {
    const idx = Math.round(((points.length - 1) * i) / (xTicks - 1));
    const x = xAt(idx).toFixed(1);
    const anchor = i === 0 ? 'start' : i === xTicks - 1 ? 'end' : 'middle';
    xLabelsHtml += `<text x="${x}" y="${H - 8}" text-anchor="${anchor}" fill="#64748b" font-size="11">${points[idx].date.slice(0, 7)}</text>`;
  }

  const tx = xAt(troughIdx);
  const ty = yAt(points[troughIdx].main);
  const troughLabelX = tx > W * 0.72 ? tx - 10 : tx + 10;
  const troughAnchor = tx > W * 0.72 ? 'end' : 'start';

  svg.innerHTML = `
    <defs>
      <linearGradient id="navBlueGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.28"/>
        <stop offset="100%" stop-color="#3b82f6" stop-opacity="0.02"/>
      </linearGradient>
    </defs>
    ${gridHtml}
    ${xLabelsHtml}
    <path d="${areaPath}" fill="url(#navBlueGrad)"/>
    <path d="${benchPath}" fill="none" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="4 3"/>
    <path d="${mainPath}" fill="none" stroke="#2563eb" stroke-width="2.2" stroke-linejoin="round"/>
    <circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="4.5" fill="#dc2626" stroke="#fff" stroke-width="1.5"/>
    <text x="${troughLabelX.toFixed(1)}" y="${Math.max(pad.top + 12, ty - 8).toFixed(1)}" text-anchor="${troughAnchor}" fill="#dc2626" font-size="11" font-weight="600">
      谷底 ${points[troughIdx].date} (${formatPct(maxDd)})
    </text>
    <line id="svg-crosshair" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + plotH}" stroke="#64748b" stroke-width="1" stroke-dasharray="3 3" visibility="hidden"/>
    <circle id="svg-hover-dot" cx="0" cy="0" r="4" fill="#2563eb" stroke="#fff" stroke-width="1.5" visibility="hidden"/>
    <rect id="svg-hit" x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="transparent"/>
  `;

  q('#chart-subtitle').textContent = `${points[0].date} 至 ${points.at(-1).date} · 区间起点 = 1.00`;

  const hit = svg.querySelector('#svg-hit');
  const cross = svg.querySelector('#svg-crosshair');
  const dot = svg.querySelector('#svg-hover-dot');
  const tooltip = q('#svg-tooltip');
  const wrap = q('#svg-chart-wrap');

  const moveHover = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (relX - pad.left) / plotW));
    const idx = Math.round(ratio * (points.length - 1));
    const pt = points[idx];
    const cx = xAt(idx);
    const cy = yAt(pt.main);
    cross.setAttribute('x1', cx.toFixed(1));
    cross.setAttribute('x2', cx.toFixed(1));
    cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', cx.toFixed(1));
    dot.setAttribute('cy', cy.toFixed(1));
    dot.setAttribute('visibility', 'visible');

    tooltip.replaceChildren(
      el('strong', pt.date),
      el('div', `高股息 5日轮动：${pt.main.toFixed(3)} (${formatPct(pt.main - 1, true)})`),
      el('div', `中证红利全收益：${pt.bench.toFixed(3)} (${formatPct(pt.bench - 1, true)})`)
    );
    tooltip.hidden = false;
    const pxX = (cx / W) * wrap.clientWidth;
    const tipW = tooltip.offsetWidth || 190;
    const left = pxX > wrap.clientWidth * 0.62 ? Math.max(6, pxX - tipW - 12) : Math.min(wrap.clientWidth - tipW - 6, pxX + 12);
    tooltip.style.left = `${left}px`;
  };

  hit.addEventListener('pointermove', (e) => moveHover(e.clientX));
  hit.addEventListener('pointerleave', () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  });
}

async function fetchSnapshot(bustCache = false) {
  const url = bustCache ? `./pages-snapshot.json?t=${Date.now()}` : './pages-snapshot.json';
  const res = await fetch(url, { cache: bustCache ? 'no-store' : 'default' });
  if (!res.ok) throw new Error('快照加载失败');
  return res.json();
}

// Event listeners
q('#toggle-candidates').addEventListener('click', () => {
  showCandidates = !showCandidates;
  if (!showCandidates) {
    showFullPool = false;
    q('#toggle-full-pool').checked = false;
  }
  renderTable();
});

q('#toggle-full-pool').addEventListener('change', (e) => {
  showFullPool = e.target.checked;
  renderTable();
});

for (const btn of all('.sort-btn')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.sort;
    if (sortKey === key) sortDir *= -1;
    else {
      sortKey = key;
      sortDir = -1;
    }
    renderTable();
  });
}

q('#refresh-snapshot').addEventListener('click', async () => {
  const btn = q('#refresh-snapshot');
  btn.classList.add('spinning');
  btn.disabled = true;
  try {
    live = await fetchSnapshot(true);
    updateHeaderStatus();
    renderTable();
    if (!q('#rebalance-output').hidden) renderRebalance();
  } catch (err) {
    console.error(err);
  } finally {
    btn.classList.remove('spinning');
    btn.disabled = false;
  }
});

q('#rebalance-form').addEventListener('submit', renderRebalance);

for (const tab of all('.chart-tab')) {
  tab.addEventListener('click', () => {
    chartRange = tab.dataset.range;
    for (const other of all('.chart-tab')) {
      const isCur = other === tab;
      other.classList.toggle('active', isCur);
      other.setAttribute('aria-pressed', String(isCur));
    }
    drawSvgChart();
  });
}

// Restore saved rebalance inputs
try {
  q('#holdings-input').value = localStorage.getItem('gx_holdings') ?? '';
  q('#capital-input').value = localStorage.getItem('gx_capital') ?? '';
} catch { /* ignore */ }

async function start() {
  const [dataRes, indRes, snapRes] = await Promise.allSettled([
    fetch('./data.json').then((r) => (r.ok ? r.json() : null)),
    fetch('./industries.json').then((r) => (r.ok ? r.json() : {})),
    fetchSnapshot(false),
  ]);
  if (dataRes.status === 'fulfilled' && dataRes.value) db = dataRes.value;
  if (indRes.status === 'fulfilled' && indRes.value) industriesMap = indRes.value;
  if (snapRes.status === 'fulfilled' && snapRes.value) live = snapRes.value;

  if (!db && !live) {
    q('#load-error').textContent = '数据加载失败，请刷新页面重试。';
    q('#load-error').hidden = false;
    return;
  }

  updateHeaderStatus();
  renderTable();
  renderBacktestMetrics();
  drawSvgChart();

  if (q('#holdings-input').value.trim()) renderRebalance();
}

start().catch((err) => {
  console.error(err);
  q('#load-error').textContent = '页面初始化失败，请刷新重试。';
  q('#load-error').hidden = false;
});
