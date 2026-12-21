# 群聊发言策略中间件（Planner）改造 Commit 范围与精准回滚手册

- **基线（改造前，`main` 已含独立 meme 修复）**：`9af23e1`（`fix(meme): 修复 say_meme 池内语义兜底并补充主动发图引导`）
- **开发分支**：`feat/engage-policy-middleware`
- **数据库兼容性**：本次改造**零 `var/fish.db` / `var/slang.db` Schema 变更**，社交场感与延迟剥图均为纯内存状态，任意层级回滚均 100% 兼容现有数据库，无需数据迁移。

---

## 一、Commit 范围明细（`9af23e1..HEAD`，按提交先后从旧到新）

| 序号 | Commit | 模块归属 | 说明 | 备注 |
| --- | --- | --- | --- | --- |
| Task 1 | `a36ec65` | 模型配置 | `feat(model): 新增 models.planner 独立角色与候选链解析` | Planner 改造主体 |
| Task 2 | `95210d3` | 热配置 | `feat(config): 为 engage 新增热生效的 policy 策略模式字段` | Planner 改造主体 |
| Task 3 | `8c82291` | Gate 必答 | `feat(gate): 将引用回复鱼直通必答并渲染回复标签` | 仅可按需单独保留 |
| Task 4 | `6a8e5c4` | 中间件核心 | `feat(engage): 新增独立群聊发言策略中间件与轻量裁判` | Planner 改造主体 |
| Task 5 | `f608f05` | 流水线接入 | `feat(runtime): 将策略中间件接入自由拍流水线并支持跳拍未读补齐` | Planner 改造主体 |
| Task 6 | `b4a3fa8` | Prompt 瘦身 | `refactor(prompt): 精简主鱼群聊开口自判引导并同步契约文档` | 与 Planner 配套 |
| Task 7 | `75609b4` | 图片延迟剥离 | `feat(rounds): 按 Planner 10 条窗口延迟剥离群聊历史图片` | 与 Planner 配套 |
| Review Fix | `71414ba` | 验收修复与提示词补强 | `fix(engage): 修复代码验收问题并补充无@追问直判规则` | Stage ③ 独立审查修复（含 `r-mxq82pqt-bd5d2c` 7 项 + 无 `@` 追问直判规则） |
| Observability | `89753ec` | Planner 决策观测三件套 | `feat(engage): 新增 Planner 决策审计日志、观测 CLI 与评估 Skill` | 与 Planner 配套（如全量回滚需先回滚本 commit，跳过中间无关的 `c8f8447` / `4cb6cff`） |

> 注：独立表情包修复 `9af23e1`、E2E 套件修复 `c8f8447`、以及本地画图 Bearer 认证 `4cb6cff` 均不在此回滚范围内。

---

## 二、三级回滚方案（按侵入度从低到高）

### 级别 1：热切换降级（零代码回滚、不重启、秒级生效）

若仅发现轻量裁判模型误判率高或延迟不理想，无需动代码，直接修改线上 `~/yugang/fish.config.json`（热加载）：

- **降级为仅场感引导（零额外模型调用）**：将 `engage.policy`（或单个群 `engage.byGroup.<群号>.policy`）改为 `"guide"`；
- **完全关闭中间件（透传恢复原自由拍）**：将 `engage.policy` 改为 `"off"`。

> 注意：若长期切 `"off"` 且发现主鱼在无 Planner 状态下话太密，建议同时把 Task 6（`b4a3fa8`）的 Prompt 瘦身回滚，或把 `freeSeconds` 调回原值。

---

### 级别 2：整包精准回滚 Planner 改造（含 Task 1–7、验收修复 `71414ba` 与观测套件 `89753ec`）

在 `main` 分支按逆序 revert（精准跳过独立的 `c8f8447` 与 `4cb6cff`），生成一个干净的回滚提交：

```bash
# 优先使用 git1，不可用时换 git
git1 revert --no-commit 89753ec 71414ba 75609b4 b4a3fa8 f608f05 6a8e5c4 8c82291 95210d3 a36ec65
npm run prompts && npm run typecheck && npm test
git1 commit -m "revert(engage): 回滚群聊发言策略中间件与 planner 改造"
```

---

### 级别 3：仅回滚 Planner 套件（含 Task 7 延迟剥图、验收修复与观测套件），单独保留「引用回复鱼直通（Task 3）」

按依赖逆序 revert（跳过 `Task 3` `8c82291` 以及独立的 `c8f8447` / `4cb6cff`）：

```bash
git1 revert --no-commit 89753ec 71414ba 75609b4 b4a3fa8 f608f05 6a8e5c4 95210d3 a36ec65
# 注意：prompt/messages.md 与 src/channel/prompt-guard.ts 在 Task 3/4 邻近行改动，
# 如有上下文冲突仅保留 message_replied_to_bot 与「这条消息回复了你」，移除 engage_policy_* 与「群聊旁听状态」即可
npm run prompts && npm run typecheck && npm test
git1 commit -m "revert(engage): 回滚 planner 中间件套件并保留引用回复直通"
```

---

## 三、回滚后的线上配置清理清单（macmini `~/yugang`）

代码回滚并部署前/后，同步检查本机配置（均为 gitignore 文件）：

1. **`fish.config.json`**：
   - 删除 `engage.policy` 及 `engage.byGroup.<群号>.policy`（不删也会被旧版作为未知键告警忽略，不会拒启，建议顺手清理）；
   - 如需要恢复旧节拍，把 `engage.byGroup.<群号>.freeSeconds` 调回原值（原线上：`174408629` = `600`，`184875934` = `600`，`659976571` = `60`）。
2. **`config/models.json`**（**必须先清理再重启**，旧版 `parseModelsConfig` 遇未知角色 `planner` 会拒启！）：
   - 删除 `models.planner`、`models.fallbacks.planner`、`models.byGroup.<群号>.planner` 与 `models.byGroup.<群号>.fallbacks.planner`。
3. **部署回滚**：
   - 走标准部署 `.agents/skills/ops/scripts/fish.sh deploy`（或停鱼离线压缩换页后重启）。
