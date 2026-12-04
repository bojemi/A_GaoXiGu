# 红利研究台

A 股高股息周四轮动研究和展示。线上使用 GitHub Actions 取数并发布到 GitHub Pages。访问网页可查看最新发布的信号、回测、选股名单和调仓试算。[打开红利研究台](https://bojemi.github.io/A_GaoXiGu/)

## 当前策略和回测

- 目标组合最多 5 只，每只占总资产的 20%，剩余仓位留现金。即使名单相同，调仓试算也会重新计算目标仓位。
- 线上盘中快照按工作流实际取得的最新有效报价筛选，方便周四 14:30 人工判断是否调仓。报价时间和有效报价数量显示在页面上。近 5 日均量包含当天累计成交量，不向剩余交易时间外推。
- 历史回测用周四前一交易日的收盘数据选股，在开市周四按收盘价模拟成交。周四休市时跳过。股息税、交易费用和滑点计入回测。
- 回测区间为 2016-12-02 至 2026-12-02，共 492 个调仓日。累计收益 448.10%，年化 18.55%，最大回撤 16.09%。历史股池使用按披露日启用的中证红利成分代理，排序权重和部分筛选口径为复现推定。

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

用 Python 3.12 运行。当前 Codex 云工作区的输入位于 `/workspace/scratch`。数据目录包含 `full/stock_cache/`、`five/`、`original/early-dividends.json` 和两条指数全收益序列。

```sh
python -m pip install -r requirements.txt
DIVIDEND_RESEARCH_DATA_DIR=/workspace/scratch python scratch/original/report.py
```

报告会写入 `reports/`，同时更新 `dist/` 的历史数据。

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

## 使用 Gemini 接手

1. 在 Gemini 当前会话连接 GitHub，选择 `bojemi/A_GaoXiGu`，然后粘贴 [Gemini 交接提示词](AI_HANDOFF.md)。
2. 让 Gemini 从 GitHub 读取 `main`、`gh-pages`、`data-snapshots` 和最新 Actions 运行记录。项目文件和数据恢复均可直接从 GitHub 获取。
3. 在本次接入有相应权限时，Gemini 可按你的具体任务提交修改、开 PR 或触发工作流。如果当前接入只能读取，可以先让它给出可审阅的补丁，再由你或具备权限的开发环境应用。发布后的核对依据是 GitHub Actions 运行记录和公网实际显示的内容。

## 交接状态

截至 2026-12-04，已验证可只从 GitHub 下载源码和数据后复算十年结果。已用 14:30 模拟报价验证盘中逻辑，并用 2026-12-04 真实行情验证手动工作流和 Pages 发布，当次取得 100/100 只有效报价。交易时段定时配置已发布，非盘中跳过已验证，首次真实开市时段的自动增量链路及周四 14:30 的数据与发布延迟仍待核对。

[复制给 Gemini 的完整提示词](https://raw.githubusercontent.com/bojemi/A_GaoXiGu/main/AI_HANDOFF.md)
