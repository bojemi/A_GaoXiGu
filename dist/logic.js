export const formatNum = (value, digits = 2) =>
  Number.isFinite(value)
    ? Number(value).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : '—';

export const formatPct = (value, plus = false) =>
  Number.isFinite(value) ? (plus && value > 0 ? '+' : '') + formatNum(value * 100) + '%' : '—';

export const formatScore = (score) => {
  if (!Number.isFinite(score)) return '—';
  const rounded = Math.round(score * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0$/, '');
};

export const HOLDING_COUNT = 10;
export const TARGET_WEIGHT = 1 / HOLDING_COUNT;
export const MIN_AVG_VOL_20 = 3_000_000;
export const FIRST_BAR = '2026-11-24';
export const INITIAL_REBALANCE_DATE = '2026-12-03';
export const ROTATION_SESSIONS = 5;

export const isStarStock = (code) => /^(688|689)/.test(String(code ?? ''));
export const isBeijingStock = (code, market) =>
  market === 'bj' || /^(92|8|43)/.test(String(code ?? ''));

export function inferMarket(code) {
  const s = String(code ?? '');
  if (s.startsWith('6')) return 'sh';
  if (/^(0|3)/.test(s)) return 'sz';
  if (/^(43|8|92)/.test(s)) return 'bj';
  return '';
}

export function formatCodeSuffix(code, market) {
  if (!code) return '';
  const m = (market || inferMarket(code)).toUpperCase();
  return m ? `${code}.${m}` : code;
}

export function stepDays(day, n) {
  return new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

// The cutoff covers completed daily bars. An observed quote does not close a session.
export function scheduleFor(days, cutoff, anchor = INITIAL_REBALANCE_DATE, observedDate) {
  const dates = [...new Set(days)].sort();
  const closeIndex = dates.findLastIndex((date) => date <= cutoff);
  const anchorIndex = dates.indexOf(anchor);
  if (anchorIndex < 0 || closeIndex < anchorIndex) return null;
  const lastIndex = anchorIndex + Math.floor((closeIndex - anchorIndex) / ROTATION_SESSIONS) * ROTATION_SESSIONS;
  const lastRebalanceDate = dates[lastIndex];
  const nextRebalanceDate = dates[lastIndex + ROTATION_SESSIONS] ?? null;
  const asOf = observedDate ?? dates[closeIndex];
  if (!dates.includes(asOf) || asOf < dates[closeIndex] || asOf > (dates[closeIndex + 1] ?? dates[closeIndex])) return null;
  return {
    asOf,
    lastRebalanceDate,
    nextRebalanceDate,
    isRebalanceDay: Boolean(observedDate && asOf === nextRebalanceDate),
  };
}

// Ignore floating-point noise at a threshold while retaining the original metric for display and ranking.
export const thresholdValue = (value) => Math.round(value * 1e12) / 1e12;

export function returnWithinRange(change) {
  const value = thresholdValue(change);
  return value > -0.17 && value < 0.20;
}

export function stopReason(change) {
  const value = thresholdValue(change);
  if (value > 0.20) return '止盈';
  if (value < -0.17) return '止损';
  return null;
}

export function rebalancePlan(held, winners, stocks, isRebalanceDay, pendingSales = [], pendingBuys = []) {
  const matches = (holding, stock) => holding.code ? holding.code === stock.code : holding.name === stock.name;
  const current = new Map(stocks.map((stock) => [stock.code, stock]));
  const sales = [];
  const kept = [];
  const alerts = [];
  const deferredSales = [];
  for (const holding of held) {
    const quote = holding.code ? current.get(holding.code) : stocks.find((stock) => stock.name === holding.name);
    const stop = stopReason(quote?.change);
    const key = holding.code ?? holding.name;
    const queued = pendingSales.includes(key);
    if (!stop && !queued && (!isRebalanceDay || winners.some((stock) => matches(holding, stock)))) {
      kept.push(holding);
      continue;
    }
    if (stop) alerts.push({ stock: quote, reason: stop });
    deferredSales.push(key);
    if (quote?.limitUp || quote?.limitDown || !(quote?.price > 0) || !Number.isFinite(quote.price)) {
      alerts.push({
        stock: quote ?? holding,
        reason: quote?.limitUp ? '涨停不卖，开板再卖' : quote?.limitDown ? '跌停，暂缓卖出' : '无有效行情，核对后再卖',
      });
      kept.push(holding);
    } else {
      sales.push(quote);
    }
  }
  const buys = [];
  const deferredBuys = [];
  const buyTargets = isRebalanceDay ? winners : pendingBuys.map((code) => current.get(code) ?? { code });
  for (const stock of buyTargets) {
    if (held.some((holding) => matches(holding, stock)) || stopReason(stock.change)) continue;
    if (stock.limitDown) {
      alerts.push({ stock, reason: '跌停不买' });
      continue;
    }
    if (stock.limitUp || !(stock.price > 0) || !Number.isFinite(stock.price)) {
      deferredBuys.push(stock.code);
      alerts.push({ stock, reason: stock.limitUp ? '涨停暂缓买入' : '无有效行情，暂缓买入' });
    } else if (kept.length + buys.length < HOLDING_COUNT) {
      buys.push(stock);
      if (!isRebalanceDay) deferredBuys.push(stock.code);
    } else if (!isRebalanceDay) {
      deferredBuys.push(stock.code);
    }
  }
  return { sales, buys, kept, alerts, deferredSales, deferredBuys };
}

/**
 * Compute percentile rank (avgRank / N) * 100 with tie-averaging.
 * asc=true: higher value gets higher rank (1..N).
 * asc=false: lower value gets higher rank (1..N).
 */
export function percentileRanks(items, getter, asc = true) {
  const n = items.length;
  if (!n) return [];
  const indexed = items.map((item, idx) => ({ idx, val: getter(item) }));
  indexed.sort((a, b) => (asc ? a.val - b.val : b.val - a.val));
  const out = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && Math.abs(indexed[j + 1].val - indexed[i].val) < 1e-10) j++;
    const avgRank = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k++) out[indexed[k].idx] = (avgRank / n) * 100;
    i = j + 1;
  }
  return out;
}

/**
 * Project research proxy. The source weights and complete formula are unpublished.
 * 35% dividend_rate_rank (asc) + 30% pe_ttm_rank (asc) + 25% cap_rank (asc) + 10% price_rank (desc)
 * followed by percentile rank conversion of the weighted total score (ties averaged).
 */
export function rankCandidates(rows, model = 'fit') {
  const list = Array.isArray(rows) ? rows : [];
  const eligible = [];
  const ineligible = [];
  for (const item of list) {
    const canRank =
      item.passed &&
      (model === 'yield'
        ? Number.isFinite(item.yield)
        : [item.yield, item.pe, item.cap, item.price].every(Number.isFinite));
    if (canRank) eligible.push({ ...item, ranking: null, score: null });
    else ineligible.push({ ...item, ranking: null, score: null });
  }

  let scoredEligible = eligible;
  if (eligible.length > 0) {
    if (model === 'yield') {
      const yRanks = percentileRanks(eligible, (r) => r.yield, true);
      scoredEligible = eligible
        .map((r, i) => ({
          ...r,
          ranking: r.yield,
          score: Math.round(yRanks[i] * 100) / 100,
        }))
        .sort((a, b) => b.score - a.score || b.yield - a.yield || a.code.localeCompare(b.code));
    } else {
      const rYield = percentileRanks(eligible, (r) => r.yield, true);
      const rPe = percentileRanks(eligible, (r) => r.pe, true);
      const rCap = percentileRanks(eligible, (r) => r.cap, true);
      const rPrice = percentileRanks(eligible, (r) => r.price, false);
      const withRaw = eligible.map((r, i) => ({
        ...r,
        ranking: 0.35 * rYield[i] + 0.30 * rPe[i] + 0.25 * rCap[i] + 0.10 * rPrice[i],
      }));
      const finalPct = percentileRanks(withRaw, (r) => r.ranking, true);
      scoredEligible = withRaw
        .map((r, i) => ({
          ...r,
          score: Math.round(finalPct[i] * 100) / 100,
        }))
        .sort((a, b) => b.score - a.score || b.ranking - a.ranking || a.code.localeCompare(b.code));
    }
  }

  ineligible.sort((a, b) => (b.yield ?? -Infinity) - (a.yield ?? -Infinity) || a.code.localeCompare(b.code));
  const winners = scoredEligible.slice(0, HOLDING_COUNT);
  return { winners, ranked: [...scoredEligible, ...ineligible] };
}

/**
 * Build the project candidate diagnostic pool:
 * - Passed stocks (sorted by 4-factor score desc)
 * - Single-factor failed stocks (passed market/liquidity/20d-return/positive-PE prefilters,
 *   failing only one of PE TTM >= 21, yield <= 4.9%, or quarterly deducted YoY <= 10%)
 * Also returns the full annotated constituent list for the optional "展开全部 100 只成分股" toggle.
 */
export function buildDiagnosticRows(rows, model = 'fit') {
  const { winners, ranked } = rankCandidates(rows, model);
  const winnerSet = new Set(winners.map((r) => r.code));
  const passedRows = [];
  const singlePe = [];
  const singleYield = [];
  const singleGrowth = [];
  const excludedRows = [];

  for (const r of ranked) {
    if (r.passed && winnerSet.has(r.code)) {
      passedRows.push({ ...r, diagStatus: '入选', diagReason: '', diagCategory: 'passed', inDiagnostic: true });
      continue;
    }
    if (r.passed && !winnerSet.has(r.code)) {
      passedRows.push({
        ...r,
        diagStatus: '未入选',
        diagReason: `综合评分排名第 ${passedRows.length + 1} 名（超出前 ${HOLDING_COUNT} 只）`,
        diagCategory: 'rank',
        inDiagnostic: true,
      });
      continue;
    }

    const preReasons = [];
    if (isStarStock(r.code)) preReasons.push('科创板排除');
    if (isBeijingStock(r.code, r.market)) preReasons.push('北交所排除');
    if (/ST/i.test(r.name ?? '')) preReasons.push('ST股排除');
    if (!Number.isFinite(r.price) || r.reason === '信号日无成交' || r.reason === '暂无有效当日报价') {
      preReasons.push(r.reason === '暂无有效当日报价' ? '暂无有效当日报价' : '停牌/无成交');
    }
    if (Number.isFinite(r.volume) && r.volume <= MIN_AVG_VOL_20) {
      preReasons.push(`近20日均量 ${formatNum(r.volume / 10000, 1)}万股 ≤ 300万股`);
    }
    if (Number.isFinite(r.change) && !returnWithinRange(r.change)) {
      preReasons.push(
        thresholdValue(r.change) >= 0.20
          ? `20日涨跌幅 ${formatPct(r.change, true)} ≥ +20.00%`
          : `20日涨跌幅 ${formatPct(r.change, true)} ≤ -17.00%`
      );
    }
    if (Number.isFinite(r.pe) && r.pe <= 0) {
      preReasons.push(`市盈率TTM ${formatNum(r.pe)} ≤ 0`);
    }

    const coreFails = [];
    if (Number.isFinite(r.pe) && thresholdValue(r.pe) >= 21) {
      coreFails.push({ key: 'pe', text: `市盈率TTM ${formatNum(r.pe)} ≥ 21.00` });
    }
    if (Number.isFinite(r.yield) && thresholdValue(r.yield) <= 4.9) {
      coreFails.push({ key: 'yield', text: `股息率 ${formatNum(r.yield)}% ≤ 4.90%` });
    }
    if (!Number.isFinite(r.growth) || thresholdValue(r.growth) <= 0.10) {
      coreFails.push({
        key: 'growth',
        text: Number.isFinite(r.growth)
          ? `扣非单季同比 ${formatNum(r.growth * 100)}% ≤ 10.00%`
          : '扣非单季同比基数≤0或缺失',
      });
    }

    const hasRequiredMetrics =
      Number.isFinite(r.price) &&
      Number.isFinite(r.volume) &&
      Number.isFinite(r.change) &&
      Number.isFinite(r.pe) &&
      Number.isFinite(r.yield);

    if (preReasons.length === 0 && hasRequiredMetrics && coreFails.length === 1) {
      const fail = coreFails[0];
      const item = {
        ...r,
        diagStatus: '未入选',
        diagReason: fail.text,
        diagCategory: fail.key,
        inDiagnostic: true,
      };
      if (fail.key === 'pe') singlePe.push(item);
      else if (fail.key === 'yield') singleYield.push(item);
      else singleGrowth.push(item);
    } else {
      const fullReasons = [...preReasons, ...coreFails.map((f) => f.text)];
      if (!fullReasons.length) fullReasons.push(r.reason || '数据缺失');
      excludedRows.push({
        ...r,
        diagStatus: '未入选',
        diagReason: fullReasons.join('；'),
        diagCategory: 'prefilter',
        inDiagnostic: false,
      });
    }
  }

  singlePe.sort((a, b) => (a.pe ?? Infinity) - (b.pe ?? Infinity) || a.code.localeCompare(b.code));
  singleYield.sort((a, b) => (b.yield ?? -Infinity) - (a.yield ?? -Infinity) || a.code.localeCompare(b.code));
  singleGrowth.sort((a, b) => (b.growth ?? -Infinity) - (a.growth ?? -Infinity) || a.code.localeCompare(b.code));

  const diagnostic = [...passedRows, ...singlePe, ...singleYield, ...singleGrowth];
  const all = [...diagnostic, ...excludedRows];
  return { winners, diagnostic, all };
}

export function parseHoldings(text, directory) {
  const byCode = new Map();
  const byName = new Map();
  for (const row of directory) {
    if (!row) continue;
    if (row.code && !byCode.has(row.code)) byCode.set(row.code, row);
    if (row.name && !byName.has(row.name)) byName.set(row.name, row);
  }
  const found = new Map();
  for (const rawToken of String(text ?? '').split(/[\s,，、;；]+/u).filter(Boolean)) {
    // Support formats: "凤凰传媒", "601928", "601928.SH", "sh601928", "凤凰传媒(601928.SH)"
    const parenCode = rawToken.match(/\((\d{6})(?:\.(?:sh|sz|bj))?\)$/i)?.[1];
    const cleanName = rawToken.replace(/\([^)]*\)$/, '').trim();
    const directCode = rawToken.match(/^(?:sh|sz|bj)?(\d{6})(?:\.(?:sh|sz|bj))?$/i)?.[1];
    const code = parenCode ?? directCode ?? null;
    const match = (code && byCode.get(code)) ?? byName.get(cleanName) ?? byName.get(rawToken);
    const stock = match
      ? { ...match, market: match.market || inferMarket(match.code) }
      : { code, name: cleanName || rawToken, market: code ? inferMarket(code) : '' };
    const key = stock.code ?? stock.name;
    if (!found.has(key)) found.set(key, stock);
  }
  return [...found.values()];
}

export function shiftDate(value, months) {
  const [year, month, day] = value.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(last, day))).toISOString().slice(0, 10);
}

export function taxFor(buy, sell, cash) {
  if (!buy || !sell || sell <= buy || !Number.isFinite(cash) || cash < 0) return null;
  const rate = sell > shiftDate(buy, 12) ? 0 : sell > shiftDate(buy, 1) ? 0.1 : 0.2;
  const tax = Math.round(cash * rate * 100) / 100;
  return { rate, tax, net: Math.round((cash - tax) * 100) / 100 };
}
