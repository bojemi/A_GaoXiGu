# 红利研究台

A 股高股息轮动研究和展示。线上使用 GitHub Actions 取数并发布到 GitHub Pages。访问网页可查看最新发布的信号、回测、选股名单和调仓试算。[打开红利研究台](https://bojemi.github.io/A_GaoXiGu/)

## 当前策略和回测

[策略规范](STRATEGY_SPEC.md) 记录原始资料明确的规则、项目计算假设和未公开参数。

- **原始规则。** 中证红利（000922）成分股，排除 ST / *ST、科创板和停牌或无有效成交标的。股息率 > 4.9%，PE < 21，单季扣非同比 > 10%，成交量 > 300 万，20 日涨跌幅严格介于 -17% 和 +20%。每 5 个真实交易日轮动，最多 10 只，每只目标 10%，不足部分留现金。名单内继续持有，名单外卖出。涨停开板后再卖，跌停不买。20 日涨幅超 20% 止盈，跌幅超 17% 止损。
- **项目计算。** 使用 20 日均量、最新可用财年已实施分红、正 PE TTM 和正同比基数，额外排除北交所。实时和主回测沿用股息率 35%、PE TTM 30%、总市值 25%、低股价 10% 的分位加权代理模型。原站列出股息率、PE、总市值等因素，具体权重未公开。截图拟合、当日成交量和过去 12 个月分红属于 `scratch/full/screen.py` 的研究实验。
- **线上更新。** 北京时间交易日 09:30–11:30、13:00–15:00 每 10 分钟更新报价，15:15 定格收盘报价，18:45 更新完整日线。盘中均量包含当日累计成交量。实时轮动以 2026-12-03 为接续起点，使用交易所日历计数，随完整日线推进锚点。
- **当前本地回测（2026-12-05更新）。** 2016-12-02 至 2026-12-02 共 486 个调仓日，计股息税、交易费及滑点，累计 +256.36%、年化 13.55%、最大回撤 -13.00%（谷底 2024-09-13）。2021–2026 对标区间累计 +153.99%、年化 17.09%、最大回撤 -13.00%。本次将未成交卖单跨轮保留至可成交，并已同步更新 `dist/data.json`、历史候选数据和 `dist/backtest.xlsx`。
- **上一版结果（历史对照）。** 十年累计 +258.33%、年化 13.61%；2021–2026 累计 +155.40%、年化 17.20%。这些数字已被本次修正后的回测替代。
- **原站参考。** 果仁回测 2021-01-04 至 2026-12-01，累计 +213.52%、年化约 21.33%（模块数据 21.35%）、最大回撤 14.2%。自 2024-06-07 起的原站实盘跟踪累计 +22.58%、年化约 8.8%。与本地复算的差异可能涉及未公开的排名公式、数据及回测口径。[原始策略网页](https://www.qisisay.com/convert/stock-dividend)

[回测 Excel](dist/backtest.xlsx)

## 项目入口

| 位置 | 内容 |
| --- | --- |
| `main` | 前端和策略源码、GitHub workflow、回测脚本 |
| `gh-pages` | Pages 实际发布的 HTML、JavaScript 和 `pages-snapshot.json` |
| `data-snapshots` | 运行用的 `live-inputs.json`、可独立恢复的回测输入、行情核对数据库及校验文件 |
| `dist/live.js` | 日线增量取数、盘中报价筛选和排名 |
| `worker/index.js` | 交易日历及个股日线请求处理，GitHub runner 在进程内调用行情路由 |
| `scripts/update-pages.mjs` | GitHub runner 入口，计算并提交校验后的快照 |
| `.github/workflows/pages-update.yml` | 定时和手动触发、提交数据分支、触发 Pages 分支构建 |

仓库及其分支目前公开。工作流通过 GitHub 提供的权限更新分支。旧版 Sites、D1 及 Codex 云工作区只用于历史保留或本地查询，GitHub 线上更新可以独立运行。

## 本地预览

当前公开页的模板在 `gh-pages` 分支。从仓库根目录运行，打开 http://localhost:8000 。

```sh
git fetch origin gh-pages
git worktree add --detach ../A_GaoXiGu-pages FETCH_HEAD
python -m http.server 8000 --directory ../A_GaoXiGu-pages
```

## 重算历史回测

用 Python 3.12 运行。回测输入不随 `main` 分支提交，先按下文从 `data-snapshots` 恢复 `scratch/` 数据目录，再将 `DIVIDEND_RESEARCH_DATA_DIR` 指向该目录。数据包含 `full/stock_cache/`、`five/`、`original/early-dividends.json` 和两条指数全收益序列。

```sh
python -m pip install -r requirements.txt
DIVIDEND_RESEARCH_DATA_DIR=/path/to/restored/scratch python scratch/original/report.py
```

报告会写入 `reports/`，同时更新 `dist/` 的历史数据。只需在终端核对结果时，可用同样的环境变量运行 `python scratch/original/run.py`。

## 测试

```sh
node --test tests/*.test.mjs
python -B -m unittest discover -s tests
```

Python 测试使用现有回测依赖和合成输入，可独立于历史数据包运行。

## 从 GitHub 恢复回测数据

克隆 `bojemi/A_GaoXiGu` 后，可另外下载数据分支并校验文件。[2026-12-04 数据快照](https://github.com/bojemi/A_GaoXiGu/tree/data-snapshots/2026-12-04)

两个压缩包分别用于复算和日常核对。

- `backtest-inputs-2026-12-04.zip` 解压后提供完整的 `scratch/` 回测输入与历史股池。
- `market-audit-2026-12-04.zip` 含 269 只证券的行情、分红、财报和股本数据、SQLite 数据库、按代码的 CSV 及数据口径。行情收盘截至 2026-12-04。
- `SHA256SUMS.txt` 用于校验下载文件。

在新云工作区的仓库目录内，可以按以下步骤恢复和复算。

```sh
gh repo clone bojemi/A_GaoXiGu restored -- --depth 1 --single-branch --branch data-snapshots
(cd restored/2026-12-04 && sha256sum -c SHA256SUMS.txt)
python -m zipfile -e restored/2026-12-04/backtest-inputs-2026-12-04.zip restored
python -m pip install -r requirements.txt
DIVIDEND_RESEARCH_DATA_DIR=restored/scratch python scratch/original/report.py
```

## 更新信号

- **定时**。北京时间开市日 **09:30–11:30、13:00–15:00** 每 10 分钟触发。工作流按实际开始时间和交易日历校验，午休、休市或排队跨出交易时段时跳过。
- **手动**。网页点「前往更新数据」，在 GitHub Actions 点 **Run workflow**。持有仓库写权限的用户可运行。开市日 09:30 后以实际运行时的最新有效当日报价重算，休市和开盘前使用最近可用的收盘信号。只想检查数据源时可勾选 `probe_only`。
- **数据和发布**。历史日线及已披露基本面数据按增量获取，当日报价每次重新获取。盘中快照和完整日线分别保存。校验通过后才写入分支并请求 Pages 构建，失败时继续展示上次成功发布的快照。

[GitHub Actions](https://github.com/bojemi/A_GaoXiGu/actions/workflows/pages-update.yml)

## 让其他 AI 通过 GitHub 接手

1. 在所选 AI 的当前会话连接 GitHub，选择 `bojemi/A_GaoXiGu`，然后粘贴 [通用 AI 交接提示词](AI_HANDOFF.md)。
2. 让 AI 从 GitHub 读取 `main`、`gh-pages`、`data-snapshots` 和最新 Actions 运行记录。项目文件和数据恢复均可直接从 GitHub 获取。
3. 在本次接入有相应权限时，AI 可按你的具体任务提交修改、开 PR 或触发工作流。如果当前接入只能读取，可以先让它给出可审阅的补丁，再由你或具备权限的开发环境应用。发布后的核对依据是 GitHub Actions 运行记录和公网实际显示的内容。

## 交接状态

截至 2026-12-04，已验证可只从 GitHub 下载源码和数据后复算十年结果。已用 14:30 模拟报价验证盘中逻辑，并用 2026-12-04 真实行情验证手动工作流和 Pages 发布，当次取得 100/100 只有效报价。交易时段定时配置已发布，非盘中跳过已验证，首次真实开市时段的自动增量链路及调仓日约 14:30 的数据与发布延迟仍待核对。

[复制通用交接提示词](https://raw.githubusercontent.com/bojemi/A_GaoXiGu/main/AI_HANDOFF.md)
