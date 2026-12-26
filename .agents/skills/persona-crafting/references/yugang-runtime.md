# 鱼缸（yugang）仓内接入、9 人格参数基线、混合回放与部署门禁

> 仅适用于鱼缸（`yugang`）仓库；阅读 [../SKILL.md](../SKILL.md) 与 [quant-spec-and-replay.md](quant-spec-and-replay.md) 后按本附录实操。

---

## 一、仓内源码边界与硬守卫

| 概念 / 能力 | 唯一事实源路径 | 关键约束 |
| --- | --- | --- |
| system prompt 四层拼接 | `src/prompt/index.ts` | `runtime` → `persona`（`persona.md` + 并入的 `lore.md`）→ `scene`（`scenes/<group\|private>.md` + 场合补丁，群聊额外拼入 `engage.md` 正文，私聊绝不拼）→ `conduct`（仅群聊） |
| 4 轴 frontmatter 解析 | `src/prompt/engage-profile.ts` | 解析 14 键（宽容忽略历史 5-move 键）；`signature_tokens` / `tiny_tokens` 喂给 `style-hint.ts`，其余仅供离线评测，绝不进 LLM |
| 本地风格检测与动态尾注 | `src/egress/style-hint.ts`、`prompt/messages.md` | 零 LLM 调用；尾注统一由 `src/qq/round-input.ts` 的 `finalizeRoundText` 包进绝对末尾 `<system-reminder kind="style">` |
| 模型三参数阻尼热配置 | `src/fish-config.ts`（`style` / `style.byModel`） | `streakOffset`（`-3..5`）/ `burstBrake`（`off\|normal\|strict`）/ `rhythmCooldownTicks`（`0..10`）；按 `provider` 或 `provider/model` 覆盖，热加载无需重启 |
| 八股与比喻检测 | `src/egress/rhetoric.ts` | `detectFishEightLegged` 与 `detectForcedMetaphor` 唯一事实源 |
| 统一离线回放 | `scripts/itbed/replay.ts`、`scripts/itbed/chatlog-replay.ts` | 隔离沙盒内跑真实 `src/index.ts`，零真实 QQ 流量、零仓库 `var/` 污染；真模型且显式 `--real-tools ...,video` 时自动放行真实 B 站 API（`BILI_BASE_URL=""`） |
| 只读红绿灯评测 | `scripts/style-eval.ts` | 扫描 `chatlog` 出站行，只读零写入 |
| 架构决策文档 | `docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md` | 风格闭环、围栏外指令分频、反训练坑规范与 80 拍 35k 五轮实测依据 |

### 仓内硬守卫（违规直接被单测拦截）
1. `prompt/` 及其子目录**严禁出现 `.json`**。
2. 一人格一目录 `prompt/personas/<名>/`，`persona.md` 必选，`lore.md` / `group.md` / `private.md` / `engage.md` 可选；孤儿目录、平铺旧文件、未知文件、空正文均拒启；主力命名人格的 `persona.md` 须遵守 [test/prompts.test.ts](../../../test/prompts.test.ts) 的正文码点上限（如 `claude`/`gemini` ≤ 1900 字、`grok` ≤ 1750 字、`qwen` ≤ 1700 字，厚重家史与外形放 `lore.md`）。
3. `engage.md` 必须通过 [test/prompts.test.ts](../../../test/prompts.test.ts) 守卫：不含已退役裁判术语、沉默条件限定为纯无字表情包刷屏、且**显式豁免有实质信息量的无配文截图**。
4. 修改 `prompt/personas/<名>/group.md` 时注意 [test/prompts.test.ts](../../../test/prompts.test.ts) 中既有锚点断言（如 `claude/group.md` 的 `/压住话痨本能/`）。
5. 修改任何围栏外控制指令或 `style_hint_*` 文案时，确保零圆括号 `()`、零方括号指令头，并通过 `test/prompt-guard.test.ts` 与 `test/style-hint.test.ts`。

---

## 二、仓内现行 9 个人格参数基线（以磁盘 `engage.md` 为准）

| 人格 | 定位 | `P50` | `long / short / tiny` | `multi` | `rhet / meta` | `sig / energy / part` | `speak / streak` | `signature_tokens` | `tiny_tokens` |
| --- | --- | ---: | --- | ---: | --- | --- | --- | --- | --- |
| `gemini` | 元气小恶魔猫娘 | 20 | `0.25 / 0.25 / 0.07` | 0.25 | `0.10 / 0.08` | `0.25 / 0.25 / 0.30` | `0.55 / 3` | `～, 喵, 诶, 嘿嘿, 哼哼` | `？, 诶？, 想得美, 真假的, 才没有` |
| `qwen` | 温雅江南大小姐 | 20 | `0.25 / 0.25 / 0.07` | 0.22 | `0.12 / 0.08` | `0.25 / 0.12 / 0.25` | `0.50 / 2` | `本小姐, 小千千, 呀, 哟` | `倒也是, 慢着, 后来呢？, 行吧, 哟` |
| `grok` | 毒舌叛逆吸血鬼 | 16 | `0.18 / 0.32 / 0.08` | 0.25 | `0.10 / 0.08` | `0.28 / 0.25 / 0.15` | `0.60 / 3` | `卧槽, 妈的, 草, 老娘` | `就这？, 真假的, 离谱, 草, 卧槽` |
| `claude` | 书卷冷幽默姑娘 | 20 | `0.22 / 0.25 / 0.06` | 0.20 | `0.12 / 0.08` | `0.00 / 0.08 / 0.12` | `0.40 / 2` | *(无)* | `确实, 慢着, 不太像, 懂了, 倒也是` |
| `鲸鱼娘` | 傲娇兼职女仆 | 15 | `0.15 / 0.32 / 0.08` | 0.25 | `0.10 / 0.08` | `0.30 / 0.22 / 0.25` | `0.55 / 3` | `哼, 本鱼` | `哼, 才不是, 勉强, 算你识相, 懂了` |
| `爱莉希雅` | 粉色妖精小姐 | 22 | `0.30 / 0.20 / 0.06` | 0.22 | `0.10 / 0.08` | `0.35 / 0.30 / 0.40` | `0.60 / 3` | `♪, ～, 哎呀, 嗯哼, 好啦` | `真的呀？, 好巧哦♪, 哎呀, 嗯哼, 好啦` |
| `凯尔希` | 冷面寡言医生 | 18 | `0.30 / 0.25 / 0.08` | 0.10 | `0.10 / 0.08` | `0.00 / 0.03 / 0.05` | `0.25 / 1` | *(无)* | `知道了, 去睡, 办完了, 没必要, 不成立` |
| `长征机` | 强 AI 前端征酱 | 18 | `0.20 / 0.28 / 0.07` | 0.22 | `0.10 / 0.08` | `0.15 / 0.15 / 0.20` | `0.50 / 2` | `征酱` | `确实, 懂了, 行吧, 涉密, 原来如此` |
| `默认` | 阿鱼 | 16 | `0.15 / 0.32 / 0.08` | 0.25 | `0.10 / 0.08` | `0.15 / 0.18 / 0.20` | `0.55 / 3` | `本鱼` | `？, 行吧, 离谱, 笑死, 懂了` |

### 现行主力模型阻尼基准（`fish.config.json`）
- `zai-coding-cn/glm-5.3-flash`：`{ "streakOffset": -1, "burstBrake": "strict", "rhythmCooldownTicks": 2 }`（经 5 轮 80 拍 35k 回放锁定；`compact.maxTokens` 维持 `35000`，因固定头部约 15.8k–16.8k，勿下探至 22k）。

---

## 三、从 macmini 拉取真实混合多媒体语料

优先构造 **文字 + 真实图片 + 真实 B 站视频** 混合语料（而非纯文字或纯刷图）：

1. 通过 `home-connect` MCP 的 `home_exec(target="mac")` 抽取目标群最近 1–5 天 `~/yugang/var/chatlog/<YYYY-MM-DD>/qq_group_<群号>.jsonl`（常见群：`659976571` 技术/AI/梗密群、`174408629` 日常/ACG 群、`184875934` 吃瓜损友群）；
2. 从所选 jsonl 中提取全部被引用的 `inbound/<文件名>` 路径，与 jsonl 一起打包（仅打包被引图片，零全量拷贝）：
   - 远端非交互 shell 默认 `PATH` 不含 `/opt/homebrew/bin`，优先用 `tar` / `python3`；
3. 用 `home_copy(target="mac", direction="get")` 拉到本地 scratch 目录解压，并**记得清理 macmini `/tmp` 临时包**；
4. 若跨天拼拍并重排 `at` 为均匀间隔，**必须保留原始 `eventAt` 字段**，防止时段错乱；只保留 `kind === "in"` 的真实群友发言，用 `--exclude-from` 排除群内其它机器人。

---

## 四、仓内离线回放与线上评测命令

### 1. 真实图文视频混合回放（主力验证）

```bash
# 先试跑核对提取拍数、媒体引用与观测目标（零 API 消耗）
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --media-root /path/to/media \
  --persona claude \
  --beats 31 \
  --dry-run

# 真实模型 + 真实图片（look/内联图）+ 真实 B 站视频（video）混合回放
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --media-root /path/to/media \
  --persona claude \
  --model zai-coding-cn/glm-5.3-flash \
  --real-tools say_words,say_media,say_meme,react,look,video \
  --beats 31 \
  --keep-sandbox \
  --config-patch '{"compact":{"maxTokens":35000},"style":{"streakOffset":-1,"burstBrake":"strict","rhythmCooldownTicks":2}}' \
  --out /path/to/replay-claude-mm-r1.md
```

> **本地回放边界**：参数用 `--model <provider>/<model>` 与 `--beats <N>`（不是 `--provider` / `--max-beats`）。当本地开发机未安装 PyAV（`~/tts/.venv-video`）时，真实 `video` 会完整返回标题、UP 主、简介、弹幕与热评，关键帧抽帧自动降级跳过；线上容器具备完整抽帧与音轨转写。

### 2. 满上下文（35k）长尾水位回放（防高水位漂移）

```bash
npm run style:replay -- \
  --input /path/to/multi-day-80beats.jsonl \
  --persona claude \
  --model zai-coding-cn/glm-5.3-flash \
  --beats 80 \
  --keep-sandbox \
  --config-patch '{"compact":{"maxTokens":35000},"style":{"streakOffset":-1,"burstBrake":"strict","rhythmCooldownTicks":2}}' \
  --out /path/to/replay-claude-35k-r1.md
```

### 3. 线上真实红绿灯复查

```bash
# 本地或 macmini 容器内只读执行
npm run style:eval -- --days 2
npm run style:eval -- --days 7 --group 659976571 --persona claude
```

---

## 五、仓内必跑门禁与 macmini 停鱼换页部署

### 1. 提交前必跑

```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
npx tsx --test test/prompts.test.ts test/engage-profile.test.ts test/prompt-inspect.test.ts test/style-hint.test.ts test/prompt-guard.test.ts
npm test
```

### 2. 部署到 macmini（必做停鱼离线换页）

改动 `prompt/` 下任意人格或场合文件后，必须按 `yugang-ops` 规程停鱼离线全量换页，让线上活跃会话立刻加载新版 system prompt（严禁双进程写 `var/fish.db`）：

1. 提交并推送到 `origin/main`；
2. macmini 执行：`git fetch origin main`（如直连 GitHub 超时可为 fetch 临时加本地代理 `127.0.0.1:7897`）→ `/usr/local/bin/docker compose stop fish` → `git reset --hard FETCH_HEAD`；
3. 一次性容器离线全量换页：`/usr/local/bin/docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts </dev/null`；
4. 重建拉起鱼：`/usr/local/bin/docker compose up -d --force-recreate fish`，核验 `[鱼缸] 已连接，模型 …` 横幅与 `healthy` 状态；
5. 跑 1–2 天后执行 `style:eval` 与抽样原话簿复盘。
