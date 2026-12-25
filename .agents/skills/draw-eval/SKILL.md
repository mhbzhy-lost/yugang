---
name: yugang-draw-eval
description: Use when tuning, benchmarking, or comparing 鱼缸's local draw models, prompt guides, ComfyUI workflows, samplers, CFG, quality tags, or upscalers (Anima V8 / Q35 or new backends) with controlled blind A/B evaluation. 触发词：画图评测、画图调优、底模调参、工作流消融、放大器对比、采样器测试、双盲出图评测、draw-eval、anima38b-eval。
---

# 鱼缸画图管线调优与双盲评测规程（`yugang-draw-eval`）

对 `anima3.8b`（V8）、`anima3.8b-q35`（Q35）或新接入底模的 **Prompt 指南 / 工作流参数 / 采样器 / 质量词 / 放大器** 执行严格控制变量与双盲实证调优。核心原则：**任何改动未经同种子双盲验证与未见 Held-Out 复核，一律不得写入生产文件。**

---

## 硬边界（绝不妥协）

1. **严格单变量隔离 + 组合协同门禁**：
   - 每次消融只动 **1 个变量**（例如只换采样器、只改负向词、或只换指南）。**禁止**把前缀、负向、CFG、采样器混在同一次 run 里“顺手一起测”。
   - 所有工作流参数/质量词/放大器消融**必须**加 `--replay-prompts-from <baselineDir>`，锁定一字不差的 prompt 与确定性三阶段种子（Stage 1 / Stage 2a / FaceDetailer）。
   - 多项单轴胜出项合并时，**必须**额外跑 `Combo vs 最强单项` 盲评确认正向叠加，不得假设 1+1=2。
2. **严格隔离双轨双盲（禁止主代理带答案看图拍板）**：
   - **轨道 1（高分辨视觉盲评）**：先 `compare --blind-only`（自动 `stripPngTextChunks` 剥元数据 + 随机左右翻转 + 生成隔离的 `blind-manifest.json` 与 `blind-map.json`），再派发**独立盲评子代理**只读 `blind-manifest.json` 与 `blind-ab/PAIR_XX_{L,R}.png`（`MediaResolution: "high"`；测放大器/修脸时必须做 1:1 切片与 3×–6× 最近邻放大），**严禁盲评子代理触碰 `blind-map.json` 或 `results.json`**。全部打分落盘后再由主代理读 `blind-map.json` 解封算净胜率。
   - **轨道 2（本机校准 VLM 位置互换）**：跑 `compare`（不带 `--blind-only`）执行正序 `(A,B)` + 反序 `(B,A)` 一致性投票，抵消位置偏置。
3. **跨底模冻结防污染**：
   - 调底模 B 时，**实验阶段一律通过 `--guide-file` / CLI override / 临时脚本在内存中覆写**，严禁提前改生产 `agents/` 或 `src/`。
   - 开工前记录兄弟底模与共享文件（`agents/local-draw/system.md`、`retry.md`、兄弟底模指南区块、`src/tools/draw/backends/<sibling>/`）的 `sha256sum`；晋级后复核字节级零漂移。
   - **禁止跨编码器移植经验**：单编码器（如 V8 仅 0.6B，需全要素进 `prompt` tag）与双编码器（如 Q35 `0.6B + Qwen3.5 4B`，`prompt` 保持短核心 tag、`description` 放手写自然语言，且 `Description:` 在末尾，**严禁**对 Q35 用 `--suffix-override`）必须各自独立建模与验证。
4. **放大器双位置物理分离（严禁互推）**：
   - **位置 B（HD 末尾纯像素超分，如 `single-hd` 节点 `95–97`，后面无扩散）**：放大器振铃与锯齿 100% 裸露，必须锁同一成图跑纯超分 + 1:1 640×640 切片 + 3×–6× 最近邻放大盲排。
   - **位置 A（Stage 1→2a 重绘前，后面有 `VAEEncode` + 低 `denoise` 扩散）**：扩散会洗掉部分振铃同时二次平滑柔型超分，**与位置 B 排序往往相反**；必须跑端到端扩散成图盲评，禁止仅凭纯超分切片结论直接改 Stage 2a。

---

## 标准 6 步执行配方

### Step 0 · 环境确认、兄弟底模冻结与干跑

在 5090D 本机直接连 `http://127.0.0.1:8188`（ComfyUI）与 `http://127.0.0.1:8895`（本地 Q8 LLM/VLM）；若在远端主机操作请按 `home-connect` / `linux-gpu-modes` 先确认 `MODE: draw`。

```bash
# 1. 记录不动产 SHA-256 冻结指纹（示例：调 Q35 时锁死 V8 与共享层）
sha256sum agents/local-draw/system.md agents/local-draw/retry.md
awk '/^## DeltaMix 3\.8B V8/{f=1} f{print}' agents/draw-model-guides.md | sha256sum

# 2. 零 GPU 预检（确认后端能力过滤、种子补丁与模板契约正常）
node scripts/experiments/anima38b-eval.ts run \
  --arm dry-check --backend anima3.8b-q35 --suite dev --dry-run
```

### Step 1 · 基线建档与故障画像

```bash
# 跑完整 Dev 基线（单种子快速摸底）
node scripts/experiments/anima38b-eval.ts run \
  --arm <prefix>-baseline --backend <backendId> --suite dev --seeds 1

# 导出匿名单组图，派独立视觉裁判做故障画像（只针对高频真病灶设计后续消融）
node scripts/experiments/anima38b-eval.ts blind-single \
  --dir var/experiments/anima38b/<prefix>-baseline \
  --out var/experiments/anima38b/blind-<prefix>-baseline
```

### Step 2 · 单轴消融（一次只动 1 个旋钮）

- **Prompt / 指南轴**（先 `--llm-only` 秒级刷满 Layer 1 lint，再出图；保留 `test/draw-models.test.ts` 与 `test/prompts.test.ts` 的正则与行首前缀契约）：
  ```bash
  node scripts/experiments/anima38b-eval.ts run \
    --arm <prefix>-guide-v1 --backend <backendId> --suite dev --seeds 1 \
    --guide-file var/experiments/anima38b/candidates/<guide>.md --llm-only
  # Layer 1 过关后去掉 --llm-only 正式出图并导出盲对
  node scripts/experiments/anima38b-eval.ts compare --blind-only \
    --a var/experiments/anima38b/<prefix>-baseline \
    --b var/experiments/anima38b/<prefix>-guide-v1 \
    --out var/experiments/anima38b/cmp-<prefix>-guide-v1
  ```
- **工作流参数 / 质量词 / 采样器轴**（必带 `--replay-prompts-from`，快筛可先跑 5–6 个压力用例如 `C03,C04,C05,C06,C07,C10`，胜出后再补齐其余 Dev）：
  ```bash
  # 例：单测负向词（只传 --neg-override，不同时改前缀/采样器/CFG）
  node scripts/experiments/anima38b-eval.ts run \
    --arm <prefix>-W-neg --backend <backendId> --suite dev \
    --cases C03,C04,C05,C06,C07,C10 --seeds 1 \
    --replay-prompts-from var/experiments/anima38b/<prefix>-baseline \
    --neg-override "<candidate negative>"

  # 例：单测采样器/调度器（只传 --sampler/--scheduler）
  node scripts/experiments/anima38b-eval.ts run \
    --arm <prefix>-W-sampler --backend <backendId> --suite dev \
    --cases C03,C04,C05,C06,C07,C10 --seeds 1 \
    --replay-prompts-from var/experiments/anima38b/<prefix>-baseline \
    --sampler <name> --scheduler <sched>
  ```
  - Q35 质量词只能放**前缀**（`--prefix-override`，落 0.6B 槽）或负向槽（`--neg-override`）；**禁止**对 Q35 用 `--suffix-override`。
  - CLI 未暴露的节点改动（如换放大器、改潜空间放大、单阶段直出对照），写临时实验脚本在内存中修改 `buildDrawGraph(resolved).graph` 并调用 `postPatchSeeds(graph, seed)`，同样锁死 `results.json` 原 prompt 与种子。

### Step 3 · 独立双盲评审与量化晋级门禁

1. **派发独立盲评子代理**（多组可并行；大组按 5–6 对切分并发）：
   - 仅告知 `cmp-*/blind-manifest.json` 路径与 `blind-ab/PAIR_XX_{L,R}.png`（`MediaResolution: "high"`）。
   - 强制输出统一表格：`pairId | Winner (LEFT/RIGHT/TIE) | Left Score (0-100) | Right Score (0-100) | Decisive Visual Difference` + 2–3 条取证笔记。
   - **细粒度任务**（FaceDetailer / 放大器）：额外要求输出 1:1 原生局部切片或 3×–6× 最近邻放大对照（检查眼部高光、发丝、红光环振铃、蕾丝、水彩透明感与窗外浅景深虚化）。
2. **解封与门禁判定**（主代理读 `blind-map.json` 计算净胜率 `(Wins_B - Wins_A) / validN` 与均分差）：
   - **硬门禁**：视觉盲评净胜率 **≥ +15%**、均分为正、且**零严重回归**（无新增崩手/多指/叠道具/瞳色漂移/构图伪影）。未达标直接淘汰，绝不“看着还行顺手带上”。

### Step 4 · 协同验证 + 未见 Held-Out 终检

```bash
# 1. 多项单轴胜出合并前，先跑 Combo vs 最强单项（防负向抵消）
# 2. 对唯一候选组合跑未见 Held-Out（--seeds 2）+ 补齐完整 Dev
node scripts/experiments/anima38b-eval.ts run \
  --arm <prefix>-ho-base --backend <backendId> --suite heldout --seeds 2
node scripts/experiments/anima38b-eval.ts run \
  --arm <prefix>-ho-cand --backend <backendId> --suite heldout --seeds 2 \
  --replay-prompts-from var/experiments/anima38b/<prefix>-ho-base <winning flags>

# 3. 双轨终审：导出盲对给独立视觉裁判 + 跑本机校准 VLM 位置互换 compare
node scripts/experiments/anima38b-eval.ts compare \
  --a var/experiments/anima38b/<prefix>-ho-base \
  --b var/experiments/anima38b/<prefix>-ho-cand \
  --out var/experiments/anima38b/cmp-<prefix>-vlm-ho
```

> **归因核查**：若 Held-Out 某图在基线与候选都出现离奇语义错误（如多轮改图突然长出兽耳），先查 `ho-base/results.json` 的真实 `args.description` 排除 LLM 偶发幻觉被回放继承，避免误伤工作流归因。

### Step 5 · 生产晋级、三档真机冒烟与全链路守卫

仅把通过全部门禁的改动原子落盘：
1. **代码与模板同步**：
   - 指南更新：`agents/draw-model-guides.md` 对应 `## <底模 key>` + `test/draw-models.test.ts` + `test/prompts.test.ts`。
   - 工作流更新：`src/tools/draw/backends/<id>/{single,single-fast,single-hd}.json`（注意三档拓扑差异：如 Q35 `single-hd` **不挂 `901 PatchSageAttention`**，`single-fast` **无 `FaceDetailer`**）+ 同目录 `index.ts` 契约校验 + `test/draw-backends-*.test.ts`。
   - 若引入新模型/放大器文件：同步更新 **`scripts/comfyui/manifest.json`**（`requiredModels` 保持 ASCII 字典序），否则 `test/comfyui-setup.test.ts` 必挂。
2. **真机三档端到端冒烟**：在真实 ComfyUI 上用 `buildDrawGraph` 对 `single-fast`、`single`、`single-hd` 各跑 1 张真实出图，验证零节点/缺模/运行报错。
3. **机械与冻结验收**：
   ```bash
   npm run typecheck && npm run prompts
   node --test test/draw-backends-*.test.ts test/draw-workflow-json.test.ts \
     test/draw-models.test.ts test/prompts.test.ts test/comfyui-setup.test.ts test/anima38b-eval.test.ts
   # 复核兄弟底模与共享层 SHA-256 零漂移
   git diff <baseCommit> -- agents/ src/tools/draw/backends/<sibling>/
   ```
4. **代码审查收口**：走 `code-review` MCP 审查全部变更文件（排除无关未跟踪文件），修清全部 Verified 缺陷后按 `type(scope): 中文祈使句` 分逻辑提交。

---

## 常见借口反制（Red Flags）

| 脑中闪过的念头 | 为什么会翻车 | 正确做法 |
| --- | --- | --- |
| “时间紧，质量词 + 采样器 + 放大器一起改了测一轮” | 只要其中 1 项拖后腿（如 `res_multistep` -33%、`W3b` 瞳色漂移），会把真胜出项的收益吃掉或带病上线 | 严格单轴消融 + 组合后跑 `Combo vs 单项冠军` |
| “我自己打开原图看一眼就知道哪个好，不用导盲对” | 带标签看图确认偏误极强，且 PNG 元数据泄露参数 | 必须 `compare --blind-only` + 隔离视觉裁判 + 本机 VLM 位置互换 |
| “V8 指南写得这么好，直接照抄给 Q35 用” | 单编码器（0.6B）与双编码器（0.6B+4B）需求相反，照抄在 Q35 上实测惨败（3W/8L，-45.5%） | 按编码器架构独立设计，先测原版基线再微创验证 |
| “放大器做个 1:1 纯超分切片对比就能决定 Stage 2a 用谁” | 纯像素终放与进 VAE+`denoise=0.32` 扩散物理相反（`2x-AnimeSharpV4_RCAN` 切片 79 分但进 Stage 2a 0-4 输给 `4x-AnimeSharp`） | 位置 B（HD 末尾）测纯超分切片；位置 A（Stage 2a）必测端到端扩散 |
| “Dev 赢了 9/11，省点 GPU 不跑 Held-Out 了” | Dev 过拟合或 LoRA 交互回归（如负面词 `blurry` 破坏角色 LoRA 浅景深）只有未见 Held-Out 抓得出来 | 最终组合必过 `heldout --seeds 2` 双盲 + VLM 门禁 |
| “只改了工作流 JSON 里一个放大器名字，不用动 manifest 和冒烟” | `test/comfyui-setup.test.ts` 与 `validateAnimaQ35Template` 会直接拦截，且未验证 `spandrel` 兼容性 | 同步更新 `index.ts`、`scripts/comfyui/manifest.json`、单测并跑三档真机冒烟 |

## 常用 CLI 速查

| 场景 | 命令核心参数 |
| --- | --- |
| 零 GPU 预检 | `run --arm <name> --backend <id> --suite dev\|heldout --dry-run` |
| 仅测 Prompt & Lint | `run --arm <name> --backend <id> --guide-file <md> --llm-only` |
| 锁 Prompt 测工作流单变量 | `run --arm <name> --backend <id> --replay-prompts-from <baseDir> [--prefix-override\|--neg-override\|--sampler\|--scheduler\|--cfg\|--face-prompt-mode]` |
| 仅导出盲测包（给独立视觉裁判） | `compare --blind-only --a <baseDir> --b <candDir> --out <outDir>` |
| 导出盲测包 + 本机 VLM 位置互换 | `compare --a <baseDir> --b <candDir> --out <outDir>` |
| 单组匿名故障画像 | `blind-single --dir <armDir> --out <outDir>` |
