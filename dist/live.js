import {
  shiftDate,
  rankCandidates,
  scheduleFor,
  stepDays,
  FIRST_BAR,
  TARGET_WEIGHT,
  MIN_AVG_VOL_20,
  isStarStock,
  isBeijingStock,
} from './logic.js';

const poolUrl = 'https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls';
const quoteUrl = 'https://qt.gtimg.cn/q=';
const financeUrl = 'https://datacenter.eastmoney.com/securities/api/data/get';
const dividendUrl = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const POOL_CACHE = 'dividend-index-pool-v1';

const compactDate = (text) => (/^\d{8}/.test(text ?? '') ? text.slice(0, 4) + '-' + text.slice(4, 6) + '-' + text.slice(6, 8) : null);
const numeric = (v) => (v === '' || v == null || v === '-' || !Number.isFinite(Number(v)) ? null : Number(v));
const makeUrl = (base, params) => base + '?' + new URLSearchParams(params);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function currentCutoff(now) {
  const sh = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(sh.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = [parts.year, parts.month, parts.day].join('-');
  return { today, cutoff: Number(parts.hour) >= 17 ? today : stepDays(today, -1) };
}

async function request(url, format = 'json', source = '数据源', timeout = 8000) {
  let problem;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeout),
        credentials: url.startsWith('./') ? 'same-origin' : 'omit',
      });
      if (!response.ok) throw new Error(String(response.status));
      if (format === 'gbk') return new TextDecoder('gbk').decode(await response.arrayBuffer());
      return await response[format]();
    } catch (error) {
      problem = error;
      if (!attempt) await wait(350);
    }
  }
  throw new Error(source + '暂时不可用', { cause: problem });
}

function readXls(data) {
  const lib = globalThis.XLSX;
  if (!lib) throw new Error('成分股文件解析器尚未加载');
  if (data.byteLength < 1024 || data.byteLength > 1_000_000) throw new Error('成分文件大小异常');
  const work = lib.read(data, { type: 'array' });
  const rows = lib.utils.sheet_to_json(work.Sheets[work.SheetNames[0]], { header: 1, raw: false });
  const date = compactDate(rows[1]?.[0]);
  const stocks = rows
    .slice(1)
    .filter((r) => r[1] === '000922')
    .map((r) => ({
      code: String(r[4]).padStart(6, '0'),
      name: r[5],
      market: r[7]?.includes('上海') ? 'sh' : r[7]?.includes('深圳') ? 'sz' : r[7]?.includes('北京') ? 'bj' : null,
    }));
  if (
    !date ||
    stocks.length !== 100 ||
    new Set(stocks.map((r) => r.code)).size !== 100 ||
    stocks.some((r) => !/^\d{6}$/.test(r.code) || !r.name || !r.market)
  ) {
    throw new Error('成分文件校验未通过');
  }
  return { date, stocks };
}

const dailyFields = ['open', 'high', 'low', 'close', 'volume'];

function browserDaily(symbol, through, count) {
  if (!/^(sh|sz|bj)\d{6}$/.test(symbol) || !Number.isInteger(count) || count < 1 || count > 70) {
    return Promise.reject(new Error('个股代码或日线条数无效'));
  }
  if (typeof document === 'undefined') {
    return Promise.reject(new Error('非浏览器环境'));
  }
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.title = '个股日线';
    frame.setAttribute('sandbox', 'allow-scripts');
    const url =
      'https://quotes.sina.cn/cn/api/jsonp_v2.php/dividendQuote/CN_MarketDataService.getKLineData?symbol=' +
      symbol +
      '&amp;scale=240&amp;ma=no&amp;datalen=' +
      count;
    frame.srcdoc =
      '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
      '<script>function dividendQuote(rows){parent.postMessage(rows,"*")}</' +
      'script>' +
      '<script src="' +
      url +
      '"></' +
      'script>';
    function finish(rows) {
      clearTimeout(timeout);
      removeEventListener('message', message);
      frame.remove();
      if (!Array.isArray(rows) || !rows.length || rows.length > 70) {
        reject(new Error(symbol + ' 个股日线暂时不可用'));
        return;
      }
      resolve(
        rows
          .filter(
            (r) =>
              r &&
              /^\d{4}-\d{2}-\d{2}$/.test(r.day) &&
              r.day <= through &&
              dailyFields.every((key) => Number.isFinite(Number(r[key]))) &&
              Number(r.close) > 0 &&
              Number(r.volume) > 0
          )
          .map((r) => Object.fromEntries([['day', r.day], ...dailyFields.map((key) => [key, Number(r[key])])]))
      );
    }
    const message = (e) => {
      if (e.source === frame.contentWindow && e.origin === 'null') finish(e.data);
    };
    const timeout = setTimeout(() => finish(null), 6500);
    addEventListener('message', message);
    document.body.append(frame);
  });
}

async function dailyDelta(symbol, through, count) {
  try {
    const direct = await browserDaily(symbol, through, count);
    if (direct.length) return direct;
  } catch {
    /* Continue through the website's backup route. */
  }
  const { bars } = await request('./api/market/daily/' + symbol + '/' + through + '/' + count, 'json', symbol + ' 个股日线', 11000);
  if (!Array.isArray(bars) || !bars.length) throw new Error(symbol + ' 个股日线暂时不可用');
  return bars;
}

async function getQuotes(pool) {
  const responses = await limited(batches(pool, 25), 4, async (group) => {
    return request(quoteUrl + group.map((r) => r.market + r.code).join(','), 'gbk', '腾讯快照');
  });
  if (responses.some((r) => r.error)) throw new Error('股票名称和交易状态暂不可用');
  const quotes = new Map();
  for (const response of responses) {
    for (const match of response.matchAll(/v_(?:sh|sz|bj)(\d{6})="([^"]*)"/g)) {
      quotes.set(match[1], match[2].split('~'));
    }
  }
  return quotes;
}

async function loadIndustryFallback() {
  try {
    const data = await fetch('./industries.json', { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : {}));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

async function getIndustries(pool) {
  const result = new Map();
  if (!pool.length) return result;
  const responses = await limited(batches(pool, 20), 4, async (group) => {
    const body = await request(
      makeUrl(financeUrl, {
        type: 'RPT_F10_BASIC_ORGINFO',
        sty: 'SECURITY_CODE,BOARD_NAME_LEVEL,EM2016',
        filter: `(SECUCODE in (${quotedCodes(group, (r) => r.code + '.' + r.market.toUpperCase())}))`,
        p: 1,
        ps: 50,
        source: 'HSF10',
        client: 'PC',
      }),
      'json',
      '东方财富行业'
    );
    return Array.isArray(body.result?.data) ? body.result.data : [];
  });
  for (const group of responses) {
    if (group?.error || !Array.isArray(group)) continue;
    for (const row of group) {
      const raw = row.BOARD_NAME_LEVEL || row.EM2016 || '';
      const parts = raw.split('-').filter(Boolean);
      if (row.SECURITY_CODE && parts.length) {
        result.set(row.SECURITY_CODE, parts.slice(0, 2).join('-'));
      }
    }
  }
  return result;
}

async function getShares(pool, date, after) {
  const yearStart = shiftDate(date, -12);
  const responses = await limited(batches(pool, 15), 4, async (group) => {
    const body = await request(
      makeUrl(financeUrl, {
        type: 'RPT_F10_EH_EQUITY',
        sty: 'SECURITY_CODE,END_DATE,NOTICE_DATE,TOTAL_SHARES',
        filter: `(SECUCODE in (${quotedCodes(group, (r) => r.code + '.' + r.market.toUpperCase())}))(END_DATE>='${yearStart}')(END_DATE<='${date}')${after ? `(END_DATE>'${after}')` : ''}`,
        p: 1,
        ps: 220,
        sr: -1,
        st: 'END_DATE',
        source: 'HSF10',
        client: 'PC',
      }),
      'json',
      '东方财富股本'
    );
    if (!body.result && (String(body.code) === '9201' || /无相关数据/.test(body.message ?? ''))) return [];
    if (!Array.isArray(body.result?.data) || body.result.pages > 1) throw new Error('股本数据未完整返回');
    return body.result.data;
  });
  if (responses.some((r) => r.error)) throw new Error('股本批次未完整返回');
  const result = new Map();
  for (const r of responses.flat()) {
    if (!result.has(r.SECURITY_CODE) && numeric(r.TOTAL_SHARES) > 0) {
      result.set(r.SECURITY_CODE, {
        total: numeric(r.TOTAL_SHARES),
        effective: r.END_DATE?.slice(0, 10) ?? null,
        announced: r.NOTICE_DATE?.slice(0, 10) ?? null,
        source: '东方财富',
      });
    }
  }
  return result;
}

function adjustedSeries(bars, events) {
  const distributions = new Map();
  for (const event of events?.values() ?? []) {
    const list = distributions.get(event.ex) ?? [];
    list.push(event);
    distributions.set(event.ex, list);
  }
  const adjusted = [];
  const refs = [];
  for (const [i, bar] of bars.entries()) {
    const close = Number(bar.close);
    if (i === 0) {
      adjusted.push(close);
      refs.push(null);
      continue;
    }
    const prev = Number(bars[i - 1].close);
    let reference = prev;
    for (const event of distributions.get(bar.day) ?? []) reference = (reference - event.amount) / (1 + event.bonus);
    const effRef = reference > 0 ? reference : prev;
    refs.push(effRef);
    adjusted.push((adjusted[i - 1] * close) / effRef);
  }
  return { adjusted, refs };
}

function changes20(bars, events) {
  const { adjusted } = adjustedSeries(bars, events);
  return bars.map((_, i) => (i >= 20 ? adjusted[i] / adjusted[i - 20] - 1 : null));
}

async function limited(items, count, work, onTick) {
  const out = new Array(items.length);
  let next = 0,
    done = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await work(items[i]);
      } catch (err) {
        out[i] = { error: err };
      }
      onTick?.(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(count, items.length) }, run));
  return out;
}

async function getMarketDates(cutoff, today) {
  const { days, source } = await request('./api/market/calendar/' + today, 'json', 'A 股交易日历', 11000);
  const start = [FIRST_BAR, stepDays(cutoff, -25)].sort().at(-1);
  const dated = days.filter((day) => day >= start);
  const schedule = scheduleFor(dated, cutoff, today);
  if (!schedule || schedule.asOf < stepDays(cutoff, -12)) throw new Error('无法确认最近的交易日及调仓日');
  return { schedule, marketDays: dated.filter((day) => day <= cutoff), calendarSource: source };
}

function poolCache(readonlyPool) {
  let past = [];
  try {
    past = JSON.parse(localStorage.getItem(POOL_CACHE)) ?? [];
    if (!Array.isArray(past)) past = [];
    past = [readonlyPool, ...past.filter((x) => x?.date !== readonlyPool.date)]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 12);
    localStorage.setItem(POOL_CACHE, JSON.stringify(past));
  } catch {
    /* a browser can disallow storage */
  }
  return [readonlyPool, ...past.filter((x) => x?.date !== readonlyPool.date)].filter((x) => x?.stocks?.length === 100);
}

function batches(items, size = 16) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

function quotedCodes(rows, toCode = (row) => row.code) {
  return rows.map((row) => '"' + toCode(row) + '"').join(',');
}

async function getDividends(pool, date, after) {
  const yearStart = Number(date.slice(0, 4)) - 2 + '-01-01';
  const groups = batches(pool, 20);
  const responses = await limited(groups, 4, async (group) => {
    const params = {
      reportName: 'RPT_SHAREBONUS_DET',
      columns:
        'SECURITY_CODE,REPORT_DATE,PRETAX_BONUS_RMB,BONUS_IT_RATIO,BONUS_RATIO,IT_RATIO,EX_DIVIDEND_DATE,PLAN_NOTICE_DATE,NOTICE_DATE,EQUITY_RECORD_DATE,ASSIGN_PROGRESS',
      filter: `(SECURITY_CODE in (${quotedCodes(group)}))(REPORT_DATE>='${yearStart}')(EX_DIVIDEND_DATE<='${date}')${after ? `(EX_DIVIDEND_DATE>'${after}')` : ''}`,
      pageSize: 150,
    };
    const body = await request(makeUrl(dividendUrl, params), 'json', '东方财富分红');
    if (body.code === 9201 || String(body.code) === '9201') return [];
    if (!Array.isArray(body.result?.data) || body.result.pages > 1) throw new Error('分红数据未完整返回');
    return body.result.data;
  });
  if (responses.some((x) => x.error)) throw new Error('分红批次未完整返回');
  const result = new Map();
  for (const row of responses.flat()) {
    const ex = row.EX_DIVIDEND_DATE?.slice(0, 10);
    if (row.ASSIGN_PROGRESS !== '实施分配' || !row.REPORT_DATE || !(ex >= yearStart && ex <= date)) continue;
    const year = row.REPORT_DATE.slice(0, 4);
    const entries = result.get(row.SECURITY_CODE) ?? new Map();
    const amount = Number(row.PRETAX_BONUS_RMB ?? 0) / 10;
    const bonus = Number(row.BONUS_IT_RATIO ?? Number(row.BONUS_RATIO ?? 0) + Number(row.IT_RATIO ?? 0)) / 10;
    entries.set([ex, year, amount, bonus].join(','), {
      ex,
      year,
      amount,
      bonus,
      reportPeriod: row.REPORT_DATE.slice(0, 10),
      planNotice: row.PLAN_NOTICE_DATE?.slice(0, 10) ?? null,
      notice: row.NOTICE_DATE?.slice(0, 10) ?? null,
      record: row.EQUITY_RECORD_DATE?.slice(0, 10) ?? null,
    });
    result.set(row.SECURITY_CODE, entries);
  }
  return result;
}

async function getFinances(pool, date, after) {
  const responses = await limited(batches(pool, 15), 4, async (group) => {
    const yearStart = shiftDate(date, -24);
    const data = await request(
      makeUrl(financeUrl, {
        type: 'RPT_F10_FINANCE_MAINFINADATA',
        sty: 'SECURITY_CODE,REPORT_DATE,NOTICE_DATE,PARENTNETPROFIT,KCFJCXSYJLR,DJD_DEDUCTDPNP_YOY',
        filter: `(SECUCODE in (${quotedCodes(group, (r) => r.code + '.' + r.market.toUpperCase())}))(REPORT_DATE>='${yearStart}')(NOTICE_DATE<='${date}')${after ? `(NOTICE_DATE>'${after}')` : ''}`,
        p: 1,
        ps: 180,
        sr: -1,
        st: 'REPORT_DATE',
        source: 'HSF10',
        client: 'PC',
        v: '1',
      }),
      'json',
      '东方财富财报'
    );
    if (!data.result && (String(data.code) === '9201' || /无相关数据/.test(data.message ?? ''))) return [];
    if (!Array.isArray(data.result?.data) || data.result.pages > 1) throw new Error('财报数据未完整返回');
    return data.result.data;
  });
  if (responses.some((x) => x.error)) throw new Error('财报批次未完整返回');
  const result = new Map();
  for (const row of responses.flat()) {
    if (!row.NOTICE_DATE || row.NOTICE_DATE.slice(0, 10) > date) continue;
    const rows = result.get(row.SECURITY_CODE) ?? new Map();
    rows.set(row.REPORT_DATE.slice(0, 10), row);
    result.set(row.SECURITY_CODE, rows);
  }
  return result;
}

function reportedFinancials(fin) {
  if (!fin?.size) return { growth: null, earnings: null, annualNet: null, base: null };
  const recent = [...fin.keys()].sort().at(-1),
    row = fin.get(recent);
  const year = Number(recent.slice(0, 4)),
    part = recent.slice(4);
  const old = fin.get(year - 1 + part),
    oldAnnual = fin.get(year - 1 + '-12-31');
  const net = numeric(row.PARENTNETPROFIT),
    ytd = numeric(old?.PARENTNETPROFIT),
    annual = numeric(oldAnnual?.PARENTNETPROFIT);
  const earnings = part === '-12-31' ? net : [net, ytd, annual].every(Number.isFinite) ? net + annual - ytd : null;
  const latestAnnualKey = [...fin.keys()].filter((day) => day.endsWith('-12-31')).sort().at(-1);
  const annualNet = latestAnnualKey ? numeric(fin.get(latestAnnualKey)?.PARENTNETPROFIT) : null;
  const before = { '-03-31': null, '-06-30': '-03-31', '-09-30': '-06-30', '-12-31': '-09-30' }[part];
  const oldBefore = before ? numeric(fin.get(year - 1 + before)?.KCFJCXSYJLR) : 0;
  const newBefore = before ? numeric(fin.get(year + before)?.KCFJCXSYJLR) : 0;
  const oldYtd = numeric(old?.KCFJCXSYJLR),
    newYtd = numeric(row.KCFJCXSYJLR);
  const base = [oldYtd, oldBefore].every(Number.isFinite) ? oldYtd - oldBefore : null;
  const actual = [newYtd, newBefore].every(Number.isFinite) ? newYtd - newBefore : null;
  return { base, earnings, annualNet, growth: base > 0 && actual != null ? actual / base - 1 : null };
}

function getYield(events, close, year, through) {
  let amount = 0,
    split = 1;
  for (const e of [...(events?.values() ?? [])].sort((a, b) => b.ex.localeCompare(a.ex))) {
    if (e.ex > through) continue;
    if (e.year === year) amount += e.amount / split;
    split *= 1 + e.bonus;
  }
  return (100 * amount) / close;
}

function detectLimits(code, market, price, prevRef, tick) {
  const upTick = numeric(tick?.[47]);
  const downTick = numeric(tick?.[48]);
  if (upTick > 0 && downTick > 0 && Number.isFinite(price)) {
    return {
      limitUp: price >= upTick - 1e-4,
      limitDown: price <= downTick + 1e-4,
      limitUpPrice: upTick,
      limitDownPrice: downTick,
    };
  }
  if (!Number.isFinite(price) || !Number.isFinite(prevRef) || prevRef <= 0) {
    return { limitUp: false, limitDown: false, limitUpPrice: null, limitDownPrice: null };
  }
  const rate = isBeijingStock(code, market) ? 0.30 : /^(300|301|688|689)/.test(code) ? 0.20 : 0.10;
  const upPrice = Math.round(prevRef * (1 + rate) * 100) / 100;
  const downPrice = Math.round(prevRef * (1 - rate) * 100) / 100;
  return {
    limitUp: price >= upPrice - 1e-4,
    limitDown: price <= downPrice + 1e-4,
    limitUpPrice: upPrice,
    limitDownPrice: downPrice,
  };
}

export function getTradeMetrics(member, date, tick, events, shares, daily, industry = '') {
  const name = tick?.[1] ?? member.name;
  if (isStarStock(member.code)) return { ...member, name, industry, reason: '科创板', passed: false };
  if (isBeijingStock(member.code, member.market)) return { ...member, name, industry, reason: '北交所', passed: false };
  if (/ST/i.test(name)) return { ...member, name, industry, reason: 'ST', passed: false };
  const bars = daily.filter((row) => row.day <= date);
  const last = bars.at(-1);
  if (last?.day !== date) return { ...member, name, industry, reason: '信号日无成交', passed: false };
  const avgDailyVol20 =
    bars.length >= 20 ? bars.slice(-20).reduce((sum, row) => sum + Number(row.volume), 0) / 20 : null;
  const price = Number(last.close);
  const shareCount = shares?.total;
  const cap = shareCount ? (shareCount * price) / 1e8 : null;
  const { adjusted, refs } = adjustedSeries(bars, events);
  const change = bars.length >= 21 ? adjusted.at(-1) / adjusted[adjusted.length - 21] - 1 : null;
  const prevRef = refs.at(-1);
  const tickPct = numeric(tick?.[32]);
  const tickPrevClose = numeric(tick?.[4]);
  const dayChange =
    tickPct != null
      ? tickPct / 100
      : tickPrevClose > 0
        ? price / tickPrevClose - 1
        : prevRef > 0
          ? price / prevRef - 1
          : null;
  const limits = detectLimits(member.code, member.market, price, tickPrevClose > 0 ? tickPrevClose : prevRef, tick);
  const tickStaticPE = numeric(tick?.[52]);
  const reasons = [];
  if (avgDailyVol20 != null && avgDailyVol20 <= MIN_AVG_VOL_20) reasons.push('近20日均量');
  if (change != null && !(change > -0.17 && change < 0.20)) reasons.push('20 日涨跌');
  const ready = change != null && cap > 0 && avgDailyVol20 > 0;
  if (!ready) reasons.push('行情指标不全');
  return {
    ...member,
    name,
    price,
    dayChange,
    volume: avgDailyVol20,
    avgDailyVol20,
    cap,
    change,
    industry,
    limitUp: limits.limitUp,
    limitDown: limits.limitDown,
    tickStaticPE,
    reasons,
    ready,
    reason: reasons.join(' · '),
    passed: false,
  };
}

export function addFinance(stock, finance, events, date) {
  const { tickStaticPE, ...cleanStock } = stock;
  if (!cleanStock.ready) return cleanStock;
  const { base, earnings, annualNet, growth } = reportedFinancials(finance);
  const fiscalYear = [...(finance?.keys() ?? [])].filter((day) => day.endsWith('-12-31')).sort().at(-1)?.slice(0, 4);
  const divYield = fiscalYear ? getYield(events, cleanStock.price, fiscalYear, date) : null;
  const pe = earnings ? (cleanStock.cap * 1e8) / earnings : null;
  const staticPE = annualNet ? (cleanStock.cap * 1e8) / annualNet : tickStaticPE ?? null;
  const reasons = [...cleanStock.reasons];
  if (growth == null) reasons.push(base != null && base <= 0 ? '扣非同比基数' : '扣非同比数据缺失');
  else if (growth <= 0.10) reasons.push('单季扣非同比');
  if (pe == null) reasons.push('市盈率数据缺失');
  else if (!(pe > 0 && pe < 21)) reasons.push('市盈率');
  if (divYield == null) reasons.push('财年股息率数据缺失');
  else if (divYield <= 4.9) reasons.push('股息率');
  return {
    ...cleanStock,
    pe,
    staticPE,
    growth,
    yield: divYield,
    fiscalYear,
    reason: reasons.join(' · '),
    passed: reasons.length === 0,
  };
}

function riskExits(stocks, schedule, daily, dividends) {
  if (schedule.provisional) return [];
  const { winners } = rankCandidates(stocks, 'fit');
  return winners.flatMap((stock) => {
    const bars = daily.get(stock.code);
    if (!bars?.length) return [];
    const changes = changes20(bars, dividends.get(stock.code));
    for (let i = 20; i < bars.length; i++) {
      if (bars[i].day < schedule.tradeDate) continue;
      const change = changes[i];
      if (change > 0.20 || change < -0.17) {
        return [{ code: stock.code, date: bars[i].day, change, reason: change > 0.20 ? '止盈' : '止损' }];
      }
    }
    return [];
  });
}

function shareObservation(tick, record) {
  if (record) return record;
  const total = numeric(tick[73]);
  return total > 0 ? { total, effective: null, announced: null, quoteDate: compactDate(tick[30]), source: '腾讯快照' } : null;
}

const baselineFile = './market-baseline.json';
const baselineDate = '2026-12-04';

function snapshotUsable(candidate, end) {
  return (
    candidate?.inputs?.schema === 2 &&
    candidate.inputs.asOf <= end &&
    Array.isArray(candidate.inputs.stocks) &&
    candidate.inputs.stocks.length === 100
  );
}

async function latestBaseline(asOf) {
  const stored = await fetch(archiveApi + '/base', { cache: 'no-store', signal: AbortSignal.timeout(7000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (snapshotUsable(stored, asOf) && stored.inputs.asOf >= baselineDate) return stored;
  const bundled = await fetch(baselineFile, { signal: AbortSignal.timeout(7000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (snapshotUsable(bundled, asOf)) return bundled;
  return snapshotUsable(stored, asOf) ? stored : null;
}

function uniqueRows(rows, key) {
  return [...new Map(rows.map((row) => [key(row), row])).values()];
}

function asTradeBar(row) {
  return Object.fromEntries([['day', row[0]], ...dailyFields.map((key, index) => [key, row[index + 1]])]);
}

async function datedChanges(pool, prior, through, watermark, fetchChanges) {
  const full = pool.filter((r) => !prior.has(r.code));
  const incremental = pool.filter((r) => prior.has(r.code) && (!watermark || watermark < through));
  const [fullRows, deltaRows] = await Promise.all([
    full.length ? fetchChanges(full, through) : new Map(),
    incremental.length ? fetchChanges(incremental, through, watermark) : new Map(),
  ]);
  return new Map([...fullRows, ...deltaRows]);
}

export async function latestSignal(progress = () => {}, now = new Date()) {
  const { cutoff, today } = currentCutoff(now);
  const { schedule, marketDays, calendarSource } = await getMarketDates(cutoff, today);
  const { asOf } = schedule;
  const date = asOf;
  const base = (await latestBaseline(asOf))?.inputs;
  const prior = new Map((base?.stocks ?? []).map((r) => [r.code, r]));
  let pool;
  if (base?.poolCheckedThrough === asOf) {
    pool = { date: base.poolDate, stocks: base.stocks.map(({ code, name, market }) => ({ code, name, market })) };
  } else {
    const latest = await request(poolUrl, 'arrayBuffer', '中证指数成分').then(readXls);
    const previous = base
      ? { date: base.poolDate, stocks: base.stocks.map(({ code, name, market }) => ({ code, name, market })) }
      : null;
    const archived = [...poolCache(latest), ...(previous ? [previous] : [])]
      .filter((p) => p.date <= date && p.date >= stepDays(date, -12))
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    pool = archived ?? latest;
  }
  if (pool.date < stepDays(date, -12) || pool.date > stepDays(date, 12)) throw new Error('成分文件日期与信号日相隔过长');
  const pricePool = pool.stocks.filter((r) => !prior.get(r.code)?.daily?.length || prior.get(r.code).quoteThrough < asOf);
  const missingIndustryPool = pool.stocks.filter((r) => !prior.get(r.code)?.industry);
  progress(pricePool.length ? '补取 ' + pricePool.length + ' 只成分股的新增日线…' : '日线已覆盖 ' + asOf + '，核对新增披露…');
  const [dividends, quotes, finances, shares, prices, fetchedIndustries, fallbackIndustries] = await Promise.all([
    datedChanges(pool.stocks, prior, asOf, base?.dividendsThrough, getDividends),
    pricePool.length ? getQuotes(pricePool) : new Map(),
    datedChanges(pool.stocks, prior, asOf, base?.financialsThrough, getFinances),
    datedChanges(pool.stocks, prior, date, base?.sharesThrough, getShares),
    limited(
      pricePool,
      10,
      (r) => {
        const previous = prior.get(r.code);
        const count = previous?.daily?.length
          ? Math.max(1, Math.min(70, Math.round((Date.parse(asOf) - Date.parse(previous.quoteThrough)) / 86400000)))
          : 70;
        return dailyDelta(r.market + r.code, asOf, Math.min(70, count + Number(today > asOf)));
      },
      (n) => {
        if (n % 10 === 0 || n === pricePool.length) progress('补取新增日线 ' + n + ' / ' + pricePool.length);
      }
    ),
    missingIndustryPool.length ? getIndustries(missingIndustryPool).catch(() => new Map()) : new Map(),
    loadIndustryFallback(),
  ]);
  const problem = prices.find((r) => r.error);
  if (problem) throw new Error(problem.error.message + '，未保存本次不完整数据');
  const priceDelta = new Map(pricePool.map((r, i) => [r.code, prices[i]]));
  const daily = new Map();
  const distributionRows = new Map();
  const inputs = {
    schema: 2,
    asOf,
    poolDate: pool.date,
    poolCheckedThrough: asOf,
    financialsThrough: asOf,
    dividendsThrough: asOf,
    sharesThrough: [base?.sharesThrough ?? date, date].sort().at(-1),
    marketDays,
    calendarSource,
    addedBars: 0,
    stocks: [],
  };
  const rawStocks = pool.stocks.map((r) => {
    const previous = prior.get(r.code);
    const oldBars = previous?.daily ?? [];
    const newer = (priceDelta.get(r.code) ?? []).filter((bar) => bar.day > (previous?.quoteThrough ?? ''));
    inputs.addedBars += newer.length;
    const merged = uniqueRows(
      [...oldBars, ...newer.map((bar) => [bar.day, ...dailyFields.map((key) => bar[key])])],
      (row) => row[0]
    )
      .filter((row) => row[0] <= asOf)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-70);
    const bars = merged.map(asTradeBar);
    daily.set(r.code, bars);
    const allDividends = uniqueRows(
      [...(previous?.dividends ?? []), ...(dividends.get(r.code)?.values() ?? [])],
      (e) => [e.ex, e.year, e.amount, e.bonus].join(',')
    ).filter((e) => e.ex >= shiftDate(asOf, -36));
    const events = new Map(allDividends.map((e, i) => [i, e]));
    distributionRows.set(r.code, events);
    const allFinance = uniqueRows(
      [...(previous?.financials ?? []), ...(finances.get(r.code)?.values() ?? [])],
      (f) => f.REPORT_DATE + '|' + f.NOTICE_DATE
    )
      .filter((f) => f.REPORT_DATE.slice(0, 10) >= shiftDate(asOf, -27))
      .sort((a, b) => a.NOTICE_DATE.localeCompare(b.NOTICE_DATE))
      .slice(-16);
    const finance = new Map(
      allFinance.filter((f) => f.NOTICE_DATE.slice(0, 10) <= date).map((f) => [f.REPORT_DATE.slice(0, 10), f])
    );
    const tick = quotes.get(r.code) ?? [];
    if (priceDelta.has(r.code) && compactDate(tick[30]) === asOf && Number(tick[6]) > 0 && bars.at(-1)?.day !== asOf) {
      throw new Error(r.code + ' 的新增收盘日线暂未返回');
    }
    const quoteName = tick[1] ?? previous?.quoteName ?? r.name;
    const industry = previous?.industry || fetchedIndustries.get(r.code) || fallbackIndustries[r.code] || '';
    const candidates = [shares.get(r.code), previous?.shares]
      .filter(Boolean)
      .filter((item) => !item.effective || item.effective <= date);
    const observation =
      candidates.sort((a, b) => (b.effective ?? '').localeCompare(a.effective ?? ''))[0] ?? shareObservation(tick, null);
    inputs.stocks.push({
      ...r,
      quoteName,
      industry,
      quoteThrough: asOf,
      daily: merged,
      dividends: allDividends,
      financials: allFinance,
      shares: observation,
    });
    const metrics = getTradeMetrics(r, date, [null, quoteName], events, observation, bars, industry);
    return addFinance(metrics, finance, events, date);
  });
  if (![...daily.values()].some((bars) => bars.at(-1)?.day === schedule.asOf)) {
    throw new Error(asOf + ' 的收盘行情暂未更新');
  }
  const { ranked: stocks } = rankCandidates(rawStocks, 'fit');
  const exits = riskExits(stocks, schedule, daily, distributionRows);
  const shanghaiStamp = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
    .format(now)
    .replace(' ', 'T') + '+08:00';
  return {
    signal: {
      date,
      tradeDate: schedule.tradeDate,
      poolDate: pool.date,
      poolProxy: pool.date !== date,
      stocks,
      schedule,
      exits,
      addedBars: inputs.addedBars,
      mode: 'close-daily',
      quoteTime: shanghaiStamp,
      quoteCount: stocks.filter((s) => Number.isFinite(s.price)).length,
    },
    inputs,
  };
}

// Intraday & post-close quote snapshots are kept separate from completed daily history.
export async function intradaySignal(closed, now = new Date()) {
  const { today } = currentCutoff(now);
  const hhmm = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  const { days } = await request('./api/market/calendar/' + today, 'json', 'A 股交易日历', 11000);
  if (!days.includes(today) || hhmm < '09:30') return closed.signal;
  const inputs = closed.inputs;
  const pool = inputs.stocks;
  const missingIndustryPool = pool.filter((r) => !r.industry);
  const [quotes, dividends, finances, shares, fetchedIndustries, fallbackIndustries] = await Promise.all([
    getQuotes(pool),
    inputs.dividendsThrough < today ? getDividends(pool, today, inputs.dividendsThrough) : new Map(),
    inputs.financialsThrough < today ? getFinances(pool, today, inputs.financialsThrough) : new Map(),
    inputs.sharesThrough < today ? getShares(pool, today, inputs.sharesThrough) : new Map(),
    missingIndustryPool.length ? getIndustries(missingIndustryPool).catch(() => new Map()) : new Map(),
    loadIndustryFallback(),
  ]);
  const sessionTime = hhmm >= '15:00' ? '15:00' : hhmm >= '11:30' && hhmm < '13:00' ? '11:30' : hhmm;
  const freshness = Date.parse(today + 'T' + sessionTime + ':00+08:00') - 5 * 60000;
  const received = Date.now();
  const stamps = [];
  const rawStocks = pool.map((row) => {
    const { code, name, market } = row;
    const industry = row.industry || fetchedIndustries.get(code) || fallbackIndustries[code] || '';
    const tick = quotes.get(code) ?? [];
    const price = numeric(tick[3]),
      lots = numeric(tick[6]),
      stamp = tick[30] ?? '';
    const quoteTime = /^\d{14}$/.test(stamp)
      ? today + 'T' + stamp.slice(8, 10) + ':' + stamp.slice(10, 12) + ':' + stamp.slice(12, 14) + '+08:00'
      : null;
    const timestamp = Date.parse(quoteTime);
    if (compactDate(stamp) !== today || !(timestamp >= freshness && timestamp <= received + 60000) || !(price > 0 && lots > 0)) {
      return { code, name, market, industry, passed: false, reason: '暂无有效当日报价' };
    }
    stamps.push(quoteTime);
    const events = new Map(
      uniqueRows([...row.dividends, ...(dividends.get(code)?.values() ?? [])], (e) => [e.ex, e.year, e.amount, e.bonus].join(',')).map(
        (e, i) => [i, e]
      )
    );
    const finance = new Map(
      uniqueRows([...row.financials, ...(finances.get(code)?.values() ?? [])], (f) => f.REPORT_DATE + '|' + f.NOTICE_DATE)
        .filter((f) => f.NOTICE_DATE.slice(0, 10) <= today)
        .sort((a, b) => a.NOTICE_DATE.localeCompare(b.NOTICE_DATE))
        .map((f) => [f.REPORT_DATE.slice(0, 10), f])
    );
    const observation = shares.get(code) ?? shareObservation(tick, null) ?? row.shares;
    const volume = lots * 100;
    const daily = row.daily.filter((bar) => bar[0] < today).map(asTradeBar);
    daily.push({ day: today, close: price, volume });
    const metrics = getTradeMetrics({ code, name, market }, today, tick, events, observation, daily, industry);
    return { ...addFinance(metrics, finance, events, today), quoteTime, intradayVolume: volume };
  });
  if (!stamps.length) throw new Error('没有取得有效的当日报价，保留上次发布的信号');
  stamps.sort();
  const { ranked: stocks } = rankCandidates(rawStocks, 'fit');
  const nextThursday = days.find((day) => day >= today && new Date(day + 'T00:00:00Z').getUTCDay() === 4);
  return {
    ...closed.signal,
    stocks,
    tradeDate: nextThursday ?? null,
    date: today,
    exits: [],
    mode: hhmm >= '15:00' ? 'close-quote' : 'manual-quote',
    quoteTime: stamps.at(-1),
    quoteCount: stamps.length,
    schedule: { ...closed.signal.schedule, asOf: today },
  };
}

const archiveApi = './api/live-data';
async function readCloud(payload) {
  const options = payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {};
  const response = await fetch(archiveApi + '/latest', {
    ...options,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error ?? '网站云端存储暂不可用');
  return body.signal;
}

function describeSignal(signal) {
  const { winners } = rankCandidates(signal.stocks, 'fit');
  const count = winners.length - (signal.exits?.length ?? 0);
  const cash = Math.round(100 * (1 - count * TARGET_WEIGHT));
  return (
    signal.date +
    ' 信号 · ' +
    count +
    ' 只目标股（每只 10%） · 目标留现 ' +
    cash +
    '%' +
    (signal.schedule ? ' · 行情截至 ' + signal.schedule.asOf : '') +
    (signal.exits?.length ? ' · ' + signal.exits.length + ' 只触发退出' : '') +
    (signal.poolProxy ? ' · 成分代理 ' + signal.poolDate : '')
  );
}

const savedTime = (iso) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));

export function wireLive(handle) {
  const strip = document.querySelector('#live-status');
  if (!strip) return;
  const status = strip.querySelector('[role=status]');
  const button = strip.querySelector('button');
  const download = strip.querySelector('#live-download');
  let persisted = null;
  let seed = null;

  function show(signal, selected = false) {
    handle(signal, selected);
    if (download) {
      download.hidden = !signal.archiveDate;
      if (signal.archiveDate) download.href = archiveApi + '?date=' + encodeURIComponent(signal.archiveDate);
    }
  }
  const refresh = async () => {
    button.disabled = true;
    strip.dataset.state = 'working';
    status.textContent = '正在获取最新收盘数据…';
    try {
      const payload = await latestSignal((s) => {
        status.textContent = s;
      });
      status.textContent = '正在将行情和筛选输入保存到云端…';
      const saved = await readCloud(payload);
      if (!saved?.cloudSavedAt) throw new Error('未收到云端保存确认');
      persisted = saved;
      show(saved, true);
      strip.dataset.state = 'ready';
      status.textContent =
        describeSignal(saved) + ' · 新增日线 ' + saved.addedBars + ' 条 · 已保存 ' + savedTime(saved.cloudSavedAt);
    } catch (error) {
      strip.dataset.state = 'error';
      status.textContent =
        '本次更新未完成。' +
        error.message +
        (persisted ? '。当前显示上次云端保存的信号。' : seed ? '。当前显示初始收盘快照。' : '。仍可查看历史回测。');
    } finally {
      button.disabled = false;
    }
  };
  button.addEventListener('click', refresh);
  const seedRequest = fetch('./initial-signal.json')
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  readCloud()
    .then((signal) => {
      if (!signal) return false;
      persisted = signal;
      show(signal);
      strip.dataset.state = 'ready';
      status.textContent = describeSignal(signal) + ' · 云端上次保存 ' + savedTime(signal.cloudSavedAt);
      return true;
    })
    .catch(() => false)
    .then(async (loaded) => {
      if (loaded) return;
      seed = await seedRequest;
      if (seed?.stocks?.length === 100) show({ ...seed, cached: true });
      strip.dataset.state = 'ready';
      status.textContent = seed ? '初始收盘快照 · ' + seed.date + ' · 点击获取最新数据并保存到云端。' : '点击获取最新数据并保存到云端。';
    })
    .finally(() => {
      button.disabled = false;
    });
}
