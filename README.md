# 红利研究台

A 股高股息轮动策略。开市周四调仓，按前一交易日收盘数据选股。最多持有 5 只，每只目标为总资产的 20%，不足部分留现金。名单相同也重新计算目标仓位。

## 项目维护和数据位置

| 位置 | 内容 |
| --- | --- |
| 此 GitHub 仓库 | 网站前端、Worker、数据库迁移、回测脚本和网站运行所需的历史信号及增量起点 |
| Codex 云工作区 `/workspace/scratch` | 可重跑十年回测的原始输入和数据源缓存 |
| Codex 云工作区 `/workspace/高股息研究/行情与基本面数据` | 截至 2026-12-04 的核对数据库及按代码导出的日线、分红、财报和股本数据 |
| 网站 D1 数据库 | 登录后点「获取最新数据」生成的行情与信号快照 |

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

在 Codex 云工作区用 Python 3.12 运行。数据目录需要包含 `full/stock_cache/`、`five/`、`original/early-dividends.json` 和两条指数全收益序列。本地可从 Codex 项目包取出这些输入，使用同一变量指定数据目录。

```sh
python -m pip install -r requirements.txt
DIVIDEND_RESEARCH_DATA_DIR=/workspace/scratch python scratch/original/report.py
```

报告会写入 `reports/`，同时更新 `dist/` 的历史数据。
