---
name: yugang-prompt-eval
description: Use when evaluating, auditing, inspecting, or analyzing 鱼缸's initial session prompts, system prompt routing, token budget, cross-layer instruction conflicts, or persona/scene coordination before or after prompt changes. 触发词：prompt 评估、prompt 审计、提示词评估、提示词审查、prompt 观测、初始会话 prompt、指令冲突、人格配合、prompt 瘦身、prompt-eval、prompt:inspect。
---

# 鱼缸 Prompt 质量评估流程

以真实同源构造链路（`npm run prompt:inspect`）为唯一观测事实源，按「L1 同源构造诊断 → L2 跨层语义与信噪比审查 → L3 线上真实状态与坏例对照（按需）」三步产出可量化、可横向对比的评估报告。

## 硬边界与避坑

- **严格只读，评估与修改分离**：评估全程绝不修改 `prompt/`、`src/` 或写入 `var/fish.db`。禁止在评估中「顺手修掉小问题」——先交完整报告与靶点清单，修改另行决策。
- **必须走同源观测，禁止只 `cat` 单文件拍脑袋**：单读磁盘 `prompt/*.md` 看不见 `pi-durable`/`pi-ai` 消息重排错位、动态 section 顺序、工具面暴露与真实占比。未运行 `npm run prompt:inspect` 不得下「结构健康」结论。
- **线上评估走 macmini，不看本地旧 `var/`**：纯代码与静态路由评估在本地仓库跑；涉及某群真实记忆快照、`watched` 或近期发言表现时，必须通过 `home-connect` MCP 的 `home_exec(target="mac")` 在 macmini `~/yugang` 容器内只读执行，且每条 `docker compose exec -T` 带 `</dev/null`。

## 标准执行步骤（3 步）

1. **L1 同源路由矩阵与机械守卫**（必跑，本地只读）：

   ```bash
   npm run prompts
   npm run prompt:inspect -- --matrix --all-personas
   node --test test/prompts.test.ts test/scene.test.ts test/prompt-inspect.test.ts
   ```

   重点记录：各路由总字数与 `~Tok`、前导 `leadingContent`、P0/P1 诊断码、以及三层/同源守卫测试通过情况。

2. **L2 真实送模全文与跨层冲突审查**（必跑，本地只读；更多参数见 `node scripts/inspect-prompt.ts --help`）：

   ```bash
   npm run prompt:inspect -- --full
   npm run prompt:inspect -- --kind private --full
   npm run prompt:inspect -- --uncensored --section conduct
   npm run prompt:inspect -- --with-watched --with-memory --with-memory-recall
   # 抽样高反差人格与场合的配合（避免只审默认人格漏掉人格书冲突）：
   npm run prompt:inspect -- --persona 凯尔希 --kind private --section persona
   npm run prompt:inspect -- --persona 爱莉希雅 --section persona
   ```

   **基于拼装后的真实全文**（而非孤立单文件）逐项排查：
   - **构造与缓存**：检查 `rawMessages` 顺序、`leadingContent`、`watched` 与 `memory` 相对位置；
   - **跨层语义冲突**：同一条拼好链路内是否存在互相打架的规则（重点查 `runtime`（`agents/speaker/system.md`）× `people` × `conduct/group-*` × `anti_cliche` × 单文件 `prompt/personas/<名>.md` × `group_profile` × `ops`（私聊）× eager 工具 `TOOL.md`，核查标点、篇幅、私聊尺度与群聊纪律是否打架；零 `scene` 层、零多文件子目录人格）；
   - **信噪比与体量配比**：核对 `persona` 占比与基础协议/工具目录/无关常驻段（如群聊 `<ops>`）体量，标出可删减的「模型已知常识」或重复约束。

3. **L3 线上真实状态与发言坏例抽样**（按需：评估线上效果或排查群聊怪话时执行，严格只读）：

   > **只读校准红线**：严禁直连写线上库或用读写连接打开线上 `var/fish.db`；若需离线校准，先将线上库拷贝为本地只读副本，再用 `--db <path>` 配合 `--list-chats` / `--calibrate` 只读核对。

   ```bash
   # 容器内只读查看会话清单 / 水合观测 / 落盘 prompt 校准
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/inspect-prompt.ts --list-chats </dev/null
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/inspect-prompt.ts --from-db --chat <chatKey> </dev/null
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/inspect-prompt.ts --calibrate --chat <chatKey> </dev/null
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/ops.ts digest --days 1 </dev/null
   # 线上人格表现、前置底噪、节流触发与上下文深度衰减一键审计（可加 --group / --days / --think HH:MM）
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node .agents/skills/persona-crafting/scripts/persona-audit.mjs </dev/null

   # 本地对线上拷回的只读副本执行校准（支持 --chat <chatKey> 或 --conv <id>）
   npm run prompt:inspect -- --db /path/to/fish.db.copy --list-chats
   npm run prompt:inspect -- --db /path/to/fish.db.copy --calibrate --chat <chatKey>
   node .agents/skills/persona-crafting/scripts/persona-audit.mjs --db /path/to/fish.db.copy --day YYYY-MM-DD
   ```

   对照线上近期发言核查：**确定性违例**（零出口、Markdown/列表、多话题未拆分或引用错位）与**语义坏例**（多无关话题揉成一条、无 `@` 第二人称对号入座、OOC/抢戏），沉淀为下一轮修改的验收用例。

## 5 维健康判据与处置

| 维度 | 健康判据 | 异常处置 |
| --- | --- | --- |
| 构造同构与缓存稳定性 | `P0 === 0`，无 `baseline_displaced` / `system_content_precedes_sections`，易变 section（`watched`）不排在冻结 `memory` 前 | 调整 `src/fish/` section 注册或将前导 entry 迁为普通 section |
| 分层边界与零指令冲突 | `runtime`（`agents/speaker/system.md`）管极简协议、单文件 `prompt/personas/<名>.md` 管人格与输出风格、`conduct/group-*` 管群聊尺度、`anti_cliche` 管去模板腔（零 `scene` 层）；拼好后的单链全文零自相矛盾 | 遵守单一权威源，拆清边界并禁止写「优先于」 |
| 信噪比与体量配比 | 群聊无无关段（如 `<ops>`），核心 `persona` 不被海量协议淹没，只保留私有约束而非通用常识 | 路由分流无关 section、合并重复规则、用极简正反例替代反复吼叫 |
| 群聊行为与话题切分 | 窗口内无关话题拆条或取舍、带 `quoteMsgId` 仅回该条、无指向性误认、无零出口 | 精调 `agents/speaker/system.md` / `prompt/personas/<名>.md` 并记录坏例作为回归基线 |
| 安全与工具面隔离 | 私聊零 `memory`、群聊不暴露主人专属工具面、`npm run prompts` 与守卫单测全绿 | 补齐工具面按场合/权限过滤与守卫断言 |

## 常见偷懒借口（Red Flags — 出现即违规）

| 借口 | 为什么不行 |
| --- | --- |
| 「时间紧，直接 `cat prompt/*.md` 看完给结论就行」 | 看不到 `pi-durable`/`pi-ai` 拼装错位、工具面暴露与真实占比，必然漏报 P0/P1 |
| 「纯只读评估不改代码，不用跑守卫测试」 | 必须用真实命令验证 `test/prompts.test.ts` / `test/prompt-inspect.test.ts` 当前是否已绿 |
| 「这几行问题很明显，顺手改掉省一轮」 | 评估阶段严禁写文件；未确认基线与优先级就改会破坏前后对比 |
| 「本地有 `var/fish.db`，直接本地跑 `--from-db`」 | 本地 `var/` 是旧副本，线上状态必须经 `home_exec(target="mac")` 读容器 |

## 固定输出模板

每次评估按以下骨架输出，确保不同轮次可直接横向对比：

```markdown
## 鱼缸 Prompt 评估报告（YYYY-MM-DD｜范围：<本地全路由 / 线上 chatKey>）

### 1. 路由矩阵与体量底盘
（直接摘录 `npm run prompt:inspect -- --matrix --all-personas` 核心行：路由 / 总字数 / ~Tok / 前导 / P0 / P1；并列出默认群聊与私聊各段占比，特别标出 `persona` 占比与 Eager 工具字数）

### 2. 构造与缓存诊断（同源脚本实测）
- **P0**：<按 diagnostic code 列出；无则写「无」>
- **P1**：<按 diagnostic code 列出；无则写「无」>
- **守卫验证**：`npm run prompts`（通过/失败）、`test/prompt-inspect.test.ts` 与 `test/prompts.test.ts` 单测（X/Y 通过）

### 3. 跨层指令冲突与信噪比审查
- **语义冲突**：<标明具体路由链路与冲突双方 `file:line`；无则写「未发现」>
- **层级越界 / 冗余膨胀**：<无关路由注入、重复约束、可删常识；无则写「未发现」>

### 4. 线上行为表现与典型坏例（仅执行 L3 时填写，否则写「本次为离线静态/同源评估，未抽样线上原话簿」）
- **确定性违例**：<零出口 / Markdown / 拆条与引用命中>
- **语义坏例**：<串话 / 指向误认 / OOC 抽样摘要>

### 5. 优化建议与验收靶点（按优先级 P0 → P1 → P2）
1. <动作 + 涉及文件 + 预期前后指标变化>
```
