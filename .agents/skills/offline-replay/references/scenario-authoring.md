# 离线回放场景编写手册（`scenario.json` 完整契约）

> 隶属 [yugang-offline-replay](../SKILL.md)。权威实现：`scripts/itbed/driver.ts`（场景解析与驱动）、`scripts/itbed/faux/napcat.ts`（`/inject` 协议）、`scripts/itbed/assert.ts`（断言引擎）。

## 1. 顶层字段

| 字段 | 类型 | 必填 | 默认值 / 约束 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | `string` | 是 | 非空 | 场景可读名，出现在报告与结果 JSON |
| `model` | `string` | 否 | `"faux"` | `"faux"` \| `"real"` \| `"<provider>/<model>"`；CLI `--model` 可覆盖 |
| `fauxDraw` | `boolean` | 否 | `false` | 为 `true` 时拉起本地 faux ComfyUI + faux local-draw-llm；当 CLI 同时透传 `--comfy-url` 与 `--local-draw-llm-url`（且未显式传 `--faux-draw`）时自动抑制 |
| `groups` | `string[]` | 否 | `["424242"]` | 注入进 `GROUPS` 与 faux NapCat 的测试群号列表 |
| `masterQq` | `string` | 否 | `"1000002"` | 注入进 `MASTER_QQ` 与 faux NapCat 的主人 QQ 号 |
| `timeoutMs` | `number` | 否 | `180000` | 单场景总预算（毫秒），正整数 `>=1000`，硬上限 `600000`；CLI `--timeout-ms` 覆盖 |
| `configOverride` | `object` | 否 | `{}` | 深合并到沙盒 `runtime/fish.config.json`（如 `privateWhitelist`、`chatDraw.allowedGroups`、`engage.freeBrowsePerHour`、`memeCooldownMinutes`） |
| `toolPolicy` | `object` | 否 | 全 `real` | `{ "default": "real" \| "mock", "mock"?: string[], "real"?: string[] }`；同工具不得同时出现在 `mock` 与 `real`。主鱼常用真工具名：`say_words`、`say_media`、`say_meme`、`react`、`look`、`dispatch_draw` |
| `memesDir` | `string` | 否 | 无 | 表情包源目录（相对仓库根或绝对路径，须为真实目录且含普通文件 `index.json`）；拷入 sandbox `var/media/memes`；CLI `--memes-dir` 覆盖 |
| `assetsDir` | `string` | 否 | `scripts/itbed/faux/assets` | faux NapCat `/assets/*` 注入图片静态目录；CLI `--assets-dir` 覆盖 |
| `steps` | `Step[]` | 否 | `[]` | 按序执行的注入与等待步骤 |
| `expects` | `Expect[]` | 否 | `[]` | 全部步骤结束后执行的断言清单 |

## 2. `steps[]` 时序与同步字段

每个步骤至少提供 `inject`、`awaitMs`、`awaitIdle`、`clockMs` 四者之一：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `atMs` | `number` (`>=0`) | 相对 `ready` 时刻（`t0`）的绝对锚点时间（毫秒）；缺省顺延上一步游标 |
| `clockMs` | `number` (`>=0`) | 调用控制面 `POST /clock` 拨动回放时钟（仅影响 `roundNow` / `engage` / `style-hint`） |
| `inject` | `object` | 原样 `POST` 到 faux NapCat `/inject`（字段见 §3） |
| `awaitMs` | `number` (`>=0`) | 本步注入后静等毫秒数（模拟连续快打：前几步只设 `awaitMs: 1000..1500`、不设 `awaitIdle`，最后一步再设 `awaitIdle: true`） |
| `awaitIdle` | `boolean` | 轮询控制面 `GET /idle` 直到连续两次确认空闲（覆盖：会话忙态、在途异步任务、`debouncer`、`engageNext`、`outbox`、`privateBacklog`） |
| `idleTimeoutMs` | `number` (`>=100`) | 本步 `awaitIdle` 超时上限（缺省取剩余场景预算，上限 `120000`；多轮真图建议显式设 `180000`） |

## 3. `inject` 快捷字段（faux NapCat `/inject`）

快捷字段按 `reply → at → image/gif → card → forward → text` 自动拼装 OneBot v11 消息段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `kind` | `"group" \| "private" \| "recall"` | 缺省 `"group"`；私聊用 `"private"`；撤回用 `"recall"` |
| `groupId` | `number` | 群号（缺省取 `groups[0]`） |
| `userId` | `number` | 发送者 QQ 号（主人须与顶层 `masterQq` 一致，如 `1000002`；白名单好友须在 `configOverride.privateWhitelist` 中声明） |
| `nickname` | `string` | 展示昵称（缺省按内置花名册回退） |
| `messageId` | `number` | 指定消息 ID（缺省自增 `900000001+`） |
| `text` | `string` | 文本内容（机械命令如 `"/chat-draw"`、`"/new"`、`"/切换人格 猫娘"` 直接写在这里） |
| `at` | `string[]` | `@` 目标数组，支持 `"bot"`、`"all"` 或 QQ 号字符串 |
| `quote` | `number` | 回复引用指定 `messageId`（faux `get_msg` 自动水合历史注入与鱼发出的消息） |
| `image` | `string` | 注入静态图文件名（对应 `assetsDir` 下文件，如 `"test.jpg"`） |
| `gif` | `boolean` | 配合 `image` 标为动图场景 |
| `imageFromLastOutbound` | `boolean \| object` | 取本会话鱼最近一次发出的图片回传给鱼：`true` 原样字节回传；对象 `{ jpegQuality?: number, resize?: number, filename?: string }` 做有损 JPEG 重编码/缩放（用于验证同图 dHash 识别） |
| `card` | `{ title, desc, url }` | 注入卡片段 |
| `forward` | `Array<{ name, text?, image? }>` | 注入合并转发段 |
| `replyForward` | `string` | 引用转发节点 ID |
| `segments` | `object[]` | 原始 OneBot 消息段数组（给出后忽略上述快捷字段） |
| `raw` | `object` | 最高优先级，整帧原始 OneBot 事件透传 |

## 4. `expects[]` 断言 DSL

每个断言对象格式：

```json
{
  "kind": "outbound | log | tool | none",
  "desc": "人类可读断言说明",
  "match": "子串 | { regex, flags? } | { field, ... } | { fields: { ... } }",
  "afterMs": 0,
  "withinMs": 60000,
  "count": 1,
  "minIntervalMs": 6000
}
```

### `kind` 说明
- `outbound`：匹配 `outbound.jsonl`（每行结构 `{ at, action, params, echo, messageId }`，`at` 精确归属时间）。
- `log`：匹配 `logs/fish.log`（约 ±250ms 轮询归属时间）。
- `tool`：匹配 `tool-calls.jsonl`（仅主鱼工具面；每行含 `tool`, `mode`, `ok`, `durationMs`, `argsSummary`, `resultSummary`, `chatKey`, `conversationId`）。
- `none`：窗口内 `outbound` **与** `log` 均不得命中 `match`（不写 `match` 则任何条目都算违例；不受 `tool` 条目影响；**禁止**与 `count` / `minIntervalMs` 同时使用）。

### `match` 四种形态
1. **文本子串**：`"私聊合并"` 或 `"\"type\":\"image\""`（对原始行文本做 `includes`）。
2. **正则**：`{ "regex": "\"type\":\"image\"", "flags": "i" }`。
3. **单字段点路径**（用于 JSONL 行 `outbound` / `tool`）：`{ "field": "action", "equals": "send_private_msg" }`，支持条件：`equals`、`contains`、`regex`（+ `flags`）、`exists`（boolean）、`min`、`max`。
4. **多字段 AND**：`{ "fields": { "tool": "dispatch_draw", "mode": "real", "ok": true } }`（简写值等价 `equals`，也可写条件对象如 `{ "min": 1 }`）。

### 时间窗口与计数
- 窗口为 `[afterMs ?? 0, withinMs ?? ∞)`（毫秒，相对 `ready`）。
- `outbound` / `log` / `tool` 必须提供 `match` 或 `count` 至少其一。
- `count`：要求命中条数**精确等于**该值；不给 `count` 时要求命中 `>= 1`。
- `minIntervalMs`：要求命中条目按时间排序后相邻间隔均 `>= minIntervalMs`（用于验证 outbox 配速）。

## 5. 防假绿断言速查

| 被测能力 | 易犯的假绿写法 | 推荐的防假绿断言组合 |
| --- | --- | --- |
| `/chat-draw` 真实出图 | 只查 `tool: dispatch_draw ok: true`（后台 10s 超时跳过也会 PASS） | `tool` 查 `dispatch_draw` (`mode: "real", ok: true`) **+** `outbound` 查 `"type":"image"` |
| 私聊忙时攒批合并 | 只查 `outbound: send_private_msg`（旧版丢消息仅回第 1 条也会 PASS）；或只连发 2 条（第 1 条立刻开跑、忙时仅攒 1 条，`entries.length === 1` 不会打合并日志） | 连续快发 **≥3 条**（首条立刻开跑，忙时至少攒 2 条），配合 `log` 查 `"私聊合并"` **+** `none` 禁现 `"正在忙，稍等一下再叫我"`（`prompt/messages/human-commands.jsonc` `busy_reply` 字面） |
| 表情包预判 + 同图指纹 | 只查 `say_meme` 被调过 | `tool` 查 `say_meme` + `outbound` 查 `"type":"image"` + `log` 按精确 `count` 查 `"meme-suggest 命中"` / `"meme-suggest 跳过"` / `"同图命中"` |

## 6. 本地校验新场景

写完 JSON 后先做零成本语法校验与纯逻辑自测，再跑真实回放：

```bash
# 1. 验证驱动器与断言引擎自测通过
npm run itbed:self-test

# 2. 用 parseScenario 快速校验新场景 JSON 合法性（不拉进程）
node -e 'import { readFileSync } from "node:fs"; import { parseScenario } from "./scripts/itbed/driver.ts"; console.log(parseScenario(JSON.parse(readFileSync(process.argv[1], "utf8")), process.argv[1]).name, "OK");' scripts/itbed/scenarios-real/my-new.json

# 3. 跑实测并保留现场核查 outbound.jsonl / tool-calls.jsonl / logs/fish.log
npm run replay -- scripts/itbed/scenarios-real/my-new.json --keep-sandbox
```
