# 红利研究台

A 股高股息轮动策略。开市周四调仓，按前一交易日收盘数据选股。最多持有 5 只，每只目标为总资产的 20%，不足部分留现金。名单相同也重新计算目标仓位。

## 项目维护和数据位置

| 位置 | 内容 |
| --- | --- |
| 此 GitHub 仓库 | 网站前端、Worker、数据库迁移、回测脚本和网站运行所需的历史信号及增量起点 |
| Codex 云工作区 `/workspace/scratch` | 可重跑十年回测的原始输入和数据源缓存 |
| Codex 云工作区 `/workspace/高股息研究/行情与基本面数据` | 截至 2026-12-04 的核对数据库及按代码导出的日线、分红、财报和股本数据 |
| 网站 D1 数据库 | 登录后点「获取最新数据」生成的行情与信号快照 |
| GitHub 私有数据分支 `data-snapshots` | 可独立恢复的回测数据和行情核对数据快照，附 SHA-256 校验文件 |

`dist/backtest.xlsx` 是 2016-12-02 至 2026-12-02 的周四回测明细。历史股池采用按披露日启用的中证红利成分代理，回测计入股息税、交易费用和滑点。

线上网站通过 Sites 运行。GitHub 用于日常开发，网站版本通过 Sites 发布流程部署。

https://dividend-research-7794.famedsquid64.chatgpt.site

## 本地预览

在仓库根目录运行以下命令，浏览器打开 http://localhost:8000。静态预览可查看历史信号和回测。线上增量取数和写入需要 Sites 上的 Worker 和 D1。

```sh
python -m http.server 8000 --directory dist
```

用 Node.js 生成 Sites 构建文件。

```sh
node worker/build.mjs build
```

## 重算历史回测

在当前 Codex 云工作区用 Python 3.12 运行。数据目录包含 `full/stock_cache/`、`five/`、`original/early-dividends.json` 和两条指数全收益序列。

```sh
python -m pip install -r requirements.txt
DIVIDEND_RESEARCH_DATA_DIR=/workspace/scratch python scratch/original/report.py
```

报告会写入 `reports/`，同时更新 `dist/` 的历史数据。

## 更换 Codex 账号或工作区

在新工作区连接仍有权限访问此私有仓库的 GitHub 账号，添加 `bojemi/A_GaoXiGu`。仓库里保留源码，完整数据可从数据快照下载。[2026-12-04 数据快照](https://github.com/bojemi/A_GaoXiGu/tree/data-snapshots/2026-12-04)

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

如需在另一账号重新发布网站，可用仓库的 Worker 源码创建新 Sites 项目，换用新项目的托管 ID 并应用 D1 迁移。当前站点的地址、访问权限和运行数据库由原 Sites 项目管理。较新的运行快照可从网站「下载本轮数据」导出。

## GitHub 自动更新

公开展示页为 https://bojemi.github.io/A_GaoXiGu/。GitHub 在北京时间 A 股交易日 09:30–11:30 和 13:00–15:00，每 10 分钟运行一次 `Update dividend dashboard`。定时与手动运行均用实际运行时的最新有效报价重新选股。休市或延迟到交易时段外时，定时任务跳过。也可从仓库的 Actions 页面选择 Run workflow。若只想检查数据源，可勾选 `probe_only`。

输入快照保存到 `data-snapshots` 分支。信号通过校验后才进入发布步骤。数据源或计算失败时，Pages 继续展示上一次发布的快照。

### 手动查看当日报价

在 Pages 点击「前往更新数据」，再选 Run workflow。开市日北京时间 09:30 后，手动任务以运行时取得的最新有效报价重新筛选。公开页标注报价时间和覆盖数量。近 5 日均量包含当日累计成交量，不对剩余交易时间外推。财报和分红用已经披露的数据。同日行情尚不可用时保留已发布结果。

盘中快照不写入已收盘的日线序列。历史回测仍按原收盘口径处理。
