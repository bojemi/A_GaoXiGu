# Codex CLI 执行提示词：审阅并合并高股息策略 PR #1

你现在位于云端工作区 `/workspace/A_GaoXiGu`。请严格按本文件执行，并先完整阅读同目录的 `PR1_REVIEW_DECISION.md`。同时阅读仓库的 `STRATEGY_SPEC.md`、`README.md`、`AI_HANDOFF.md`、相关源代码、测试和 GitHub Actions workflows。

**重要：** `PR1_REVIEW_DECISION.md` 是用户批准的决策和权限边界；本文件是执行步骤。不得扩大用户授权。用户授权在安全审阅通过后合并 PR #1，但没有授权线上部署，也没有授权本轮反向推导排名公式。

## A. 执行目标

1. 将这两份 MD 文档加入现有 PR #1，使决策依据与执行要求进入版本控制。
2. 对 PR #1 做一次独立、完整的代码审阅和本地验收。
3. 如所有条件满足且合并不会触发线上发布，则合并 PR #1 到 `main`。
4. 确保策略规范、代码、README、AI_HANDOFF 和 UI 对原始规则、实现假设、排名 proxy 的描述一致。
5. 保留后续反向验证所需的清晰研究边界，但本轮不开展反向推导。
6. 最终报告实际执行结果、commit SHA、PR 状态、测试结果和剩余问题。

## B. 安全与工作区规则

- 仓库：`bojemi/A_GaoXiGu`；预期 PR：`https://github.com/bojemi/A_GaoXiGu/pull/1`。
- 预期 head 分支：`codex/align-original-high-dividend`；预期原始 head SHA：`e425e3a8278d7f0cc5276cb1de70b9c3551c2f2e`。执行时必须重新查询；如果远端已有新提交，基于最新状态审阅，不得强制覆盖。
- 不要运行 `git reset --hard`、`git clean -fd`、`git push --force`，不要丢弃任何用户更改。
- 不要打印、复制或写入任何 token、cookie、密钥、环境变量秘密或 `~/.codex/auth.json` 内容。
- 不得删除远端 PR 分支。
- 不得直接向 `main` 手工 push；只能通过审阅后合并 PR。
- 不得推送 `gh-pages`、`data-snapshots`，不得更新真实行情数据或生产快照。
- 不得手动触发 GitHub Actions，不得运行生产发布脚本。
- 不得修改或伪造历史回测结果，不得为了贴近原站收益而调参。
- 不要在本轮开展原始排名模型反向推导、拟合权重或宣称找到原始公式。

## C. 第一步：确认 Git 与 PR 状态

执行并记录：

```bash
pwd
git status --short --branch
git fetch origin --prune
git branch -vv
gh pr view 1 --repo bojemi/A_GaoXiGu --json number,title,state,isDraft,baseRefName,headRefName,headRefOid,url,mergeable,reviewDecision
gh pr checks 1 --repo bojemi/A_GaoXiGu
```

- 确认当前工作目录为 `/workspace/A_GaoXiGu`。
- 确认工作区没有未知的未提交修改。如果存在，先识别来源并保留；不要覆盖。
- 确认 PR #1 仍 OPEN、base 为 `main`、head 为预期分支。
- 如果 PR 已合并，跳过合并动作，转到合并后核验；如果 PR 已关闭或 head/base 改变，先调查并报告，不要创建另一个 PR。
- 如果 GitHub 没有 CI checks，不能把“无 checks”写成 CI 通过；应以本地测试结果作为验收证据，并明确说明。

## D. 第二步：将两份文档加入现有 PR

确认处于 PR head 分支后：

```bash
git add PR1_REVIEW_DECISION.md CODEX_EXECUTION_PROMPT.md
git diff --cached --check
git diff --cached --stat
```

如果文件有内容变化，提交一个单独的文档提交，例如：

```bash
git commit -m "docs: record PR review decision and execution plan"
git push origin HEAD:codex/align-original-high-dividend
```

如果文件已在 PR 中且无变化，不要制造空提交。推送后重新读取 PR 的 head SHA 和完整 diff。

## E. 第三步：独立审阅 PR 完整 diff

使用 `gh pr diff 1 --repo bojemi/A_GaoXiGu`、`gh pr view 1 --json files` 和本地代码逐项检查。不要只依赖 PR 描述或前一次助手总结。

重点审查：

1. `STRATEGY_SPEC.md` 是否准确区分原始资料明确规则、实现假设、未公开参数。
2. `dist/logic.js`、`dist/live.js`、`worker/index.js`、`scripts/update-pages.mjs` 的五个真实交易日周期是否在正常周、节假日周、补班交易日、盘中报价、收盘快照、上传验证场景下都正确。
3. 调仓锚点是否持久化正确：刷新不应重复推进或重置周期；只有完成的调仓日才推进锚点。
4. 是否仍残留“固定星期四调仓”、旧的“5只×20%”或“原始评分权重已知”等错误描述。
5. 是否正确落实最多 10 只、每只 10%、不足 10 只保留现金；持仓在非调仓日保持不动。
6. 止盈止损边界是否严格对应 20 日涨幅 >20% 和跌幅 <-17%；阈值边界附近浮点处理是否合理。
7. 涨停不卖、开板后再卖；跌停不买。项目额外的涨停买入、跌停卖出延后成交假设必须明确标注为实现假设。
8. 实时信号与主回测的股息率、成交量、财务数据时点等计算口径是否一致；研究实验脚本是否明确隔离。
9. 现有四因子 35/30/25/10 只能标为 proxy。不得将其写成原站权重，不得用单日 6 只股票样本声称排名模型已经复刻。
10. 回测输出是否真实由脚本生成；原站公开回测与本地独立复算必须分开，不得混淆收益率或数据日期。
11. `dist/backtest.xlsx`、候选 JSON 和 `dist/data.json` 的变更是否来自可验证的本地回测输出；不得删除历史数据或改写原始行情。
12. `worker/build.mjs`、`.github/workflows/pages-update.yml` 的变更是否合理，有无引入不必要依赖、权限扩大或危险执行路径。
13. 检查秘密泄露、外部下载脚本、命令注入、未经校验的上传参数、XSS、危险 HTML 和不必要依赖。

发现问题时：在 PR head 分支做最小修复，补充或更新测试，重新运行全部测试，再提交并推送同一 PR。不要为了合并而隐藏失败。

## F. 第四步：运行完整验收

至少执行：

```bash
node --test tests/*.test.mjs
python -B -m unittest discover -s tests
node --check dist/logic.js
node --check dist/live.js
node --check dist/app.js
node --check worker/index.js
node --check worker/build.mjs
node --check scripts/update-pages.mjs
rm -rf /tmp/A_GaoXiGu-worker-build
node worker/build.mjs /tmp/A_GaoXiGu-worker-build
node --check /tmp/A_GaoXiGu-worker-build/server/worker/index.js
node --check /tmp/A_GaoXiGu-worker-build/server/dist/logic.js
git diff --check
```

还要检查：

```bash
grep -RniE '最多 5 只|5只.*20%|1:1|REBALANCE_WEEKDAY|nextThursday|周四.*调仓' \
  README.md AI_HANDOFF.md STRATEGY_SPEC.md dist worker scripts scratch tests || true
```

搜索结果应逐项人工判断，不能因为 grep 有命中就机械替换代码注释或历史说明。

如果历史回测输入已存在，且 PR 更新了回测输出，核对输入 SHA-256、复算脚本和输出数据；不要从网络下载来历不明的行情数据，也不要更改数据分支。若没有输入文件，说明历史回测不能在本轮复现，不要伪称已验证。

## G. 第五步：检查合并是否会发布线上

在合并前检查全部：

```bash
find .github/workflows -maxdepth 1 -type f -print
for f in .github/workflows/*; do echo "===== $f ====="; sed -n '1,260p' "$f"; done
```

检查所有 workflow 的 `on:` 触发条件、Pages build、`gh-pages` push、生产数据提交和发布步骤。

- 如果合并到 `main` 会因 `push`、`pull_request` 或其他事件立即触发线上发布，停止合并并向用户报告。
- **特别注意：schedule 并不代表没有发布。** 当前 `pages-update.yml` 每个工作日定时执行；合并后下一次成功的 schedule 会使用 `main` 新代码，把 `index.html`、`app.js`、`logic.js`、`data.json`、`backtest.xlsx`、`candidates/` 等文件推送到 `gh-pages`，再请求 Pages 构建。这是由合并引入的延迟线上发布。
- 用户目前授权审阅和合并 PR，但没有单独明确授权这次延迟线上发布。必须在合并前停止并向用户说明该副作用，等待用户明确同意；不得自行把合并授权解释为线上发布授权。
- 不要手动 dispatch 工作流，不要以任何方式 push 到 `gh-pages` 或 `data-snapshots`。
- 不要调用部署命令、Pages build API 或发布脚本。

## H. 第六步：合并 PR #1

只有 B–G 全部满足才可合并。用户已授权审阅并合并本 PR，但由于合并后的下一次 schedule 会发布线上页面，必须先取得用户对该延迟发布的明确同意。没有这项同意时，保持 PR OPEN，不得合并。

先确认：

```bash
gh pr view 1 --repo bojemi/A_GaoXiGu --json state,baseRefName,headRefName,headRefOid,mergeable
```

然后使用 GitHub CLI 合并，不要直接 push main：

```bash
gh pr merge 1 --repo bojemi/A_GaoXiGu --merge --delete-branch=false
```

如果仓库不允许 merge commit，查看仓库策略并选择允许的非破坏性合并方式（优先尊重仓库既有约定）；若必须更改保护规则或权限，停止并报告，不要自行修改仓库设置。

如果合并失败，保持 PR 状态，不要尝试绕过保护规则。记录 GitHub 返回的准确原因。

## I. 第七步：合并后核验

若合并成功：

```bash
git fetch origin --prune
git checkout main
git pull --ff-only origin main
git status --short --branch
git log -5 --oneline --decorate
gh pr view 1 --repo bojemi/A_GaoXiGu --json state,mergedAt,mergeCommit,url
```

确认：

- PR #1 状态为 MERGED。
- `PR1_REVIEW_DECISION.md` 和 `CODEX_EXECUTION_PROMPT.md` 已进入 main。
- `STRATEGY_SPEC.md` 与代码和文档一致。
- 本地 main 工作区干净。
- 本轮没有运行线上 workflow，没有向 `gh-pages` 或 `data-snapshots` 推送。

如果合并未成功，保持在可审计状态并说明原因，不要自行创建新 PR。

## J. 本轮明确禁止开展的工作

- 不推导原始网页隐藏的排名公式。
- 不根据 2026-12-04 单日排名拟合权重。
- 不尝试把当前 proxy 改成猜测的“更像原站”的算法。
- 不修改生产策略参数以追求更高收益。
- 不更新线上网站、生产快照、`gh-pages` 或 `data-snapshots`。
- 不创建自动化监控任务。

本轮仅把策略基础和 PR 决策落地。排名反向验证由用户在下一轮明确启动。

## K. 最终汇报格式

执行结束后，用中文简洁但完整地报告：

1. PR #1 审阅结论；是否合并；PR URL；merge commit SHA。
2. 两份 MD 文档是否已提交并进入 main。
3. 本轮实际修改的其他文件（若有）。
4. Node、Python、语法检查、Worker build、diff check 的逐项结果。
5. 是否有 GitHub CI checks；若无，明确说明。
6. 是否确认合并会在下一次工作日 schedule 后更新 gh-pages；是否取得用户明确发布授权；是否确认本轮未触发生产发布。
7. `main` 当前 SHA 和工作区是否干净。
8. 仍未解决的策略参数，尤其排名公式、因子权重、股息率窗口、成交量窗口等。
9. 明确声明：本轮没有开展排名模型反向验证，等待用户下一步指示。

不要只说“完成”。每一项必须基于实际命令结果，不得虚构 commit、测试、合并或部署状态。
