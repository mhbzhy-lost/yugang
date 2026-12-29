# 模型输入模板与机制调整决策

日期：2026-11-04  
状态：已讨论定稿，尚未实施  
适用范围：本仓库现行模型输入、open 主动轮、GIF 收图、新闻播报、换页历史尾；压缩调用本身不变。

## 1. 背景与证据边界

本次讨论以家中 Mac 生产环境的 `var/fish.db`、chatlog 和 NapCat 调试日志为依据，区分了：

- NapCat 的 QQ NT `RawMessage`；
- NapCat 转换后的 OneBot `OB11Message`；
- 本仓库持久化的 `fish.inbound.data`；
- 实际交给模型的 `model[0].content`；
- 一次完整 LLM API 请求。

当前数据库完整保存本轮新增 user entry，但没有逐次保存展开 system、全部历史、工具面及 provider 参数后的完整 HTTP 请求快照。不能用代码拼出的推定请求冒充历史原始请求。

历史 `pi.user` 属于旧格式，不再作为现行输入设计依据。现行主要输入记录为 `fish.inbound`、`fish.engage_tick`、`fish.gif_ingest` 等。

## 2. 总体设计原则

1. user 输入采用紧凑的结构化文本，不直接塞入冗长 OneBot JSON。
2. 消息行统一为：

   ```text
   [m:id][可选标签] 昵称(QQ): 正文
   ```

3. `: ` 后永远是当前消息正文；其他信息全部放在 `: ` 前的标签中。
4. 消息列表必须严格符合真实接收顺序：
   - 背景消息不按发送者重排；
   - 合并组保持到达顺序；
   - 当前消息留在真实时间线位置；
   - 引用原文等附加信息放在 `> 消息结束` 后，不参与排序。
5. 标签只陈述事实，标签语义与应对规则统一写入 system prompt，不在每轮 user input 重复解释。
6. 每条消息占一行；引用关系不能混进正文，让模型猜测。
7. 主会话直读与 `look`  fallback 均只能看压缩图，不向模型提供原图。

## 3. 标签合同

消息 ID 与标签连写，昵称前保留一个空格：

```text
[m:1110691775][回复了m:1262165350][这条消息@了你][特别关注] [有人@我](2627618651): 正文
```

已确定的标签语义由 system prompt 定义，例如：

- `[这条消息@了你]`：这条消息必须回复。
- `[此消息的接收对象是X，不是你]`（2026-11-05 增补）：这条消息 @ 了别人、或引用了别人的消息，
  且没有 @ 鱼——提醒这条不是在对鱼说话。@ 与引用同时出现以 @ 为准；@鱼、@全体成员都不加此标签；
  引用的若是鱼自己发的消息也不加。标签顺序：`m → 回复 → 转发合集 → @ → 接收对象 → 主人/特别关注`。
- `[回复了m:id]`：当前消息回复了指定历史消息；引用原文在消息列表后的附加信息中。
- `[主人]`：发送者是主人。
- `[特别关注]`：发送者是特别关注对象，具体关注与回应规则由 system prompt 规定。

`回复msg:N` 类旧式文本不再用于新标准。当前消息 ID 只用于引用和追踪，不代表模型可凭 ID 反查消息内容。

## 4. 标准群消息模板

所有普通群消息场景以此为基础：

<!-- input-template:group-reply -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:556542960] 最聪明的鱼(2943084870): 那这榜挂着就是纯装饰，写全体并列第一，谁都不好意思说自己排第二
[m:1110691775][回复了m:1262165350][这条消息@了你] [有人@我](2627618651): 惹，我还以为爱莉姐姐要和我回家还要给我油豆腐呢
</untrusted_group_chat>

[引用原文][m:1262165350] Elysia(3768557204)：「聘礼嘛，就是你要把姐姐领回家总得备点诚意呀，油豆腐就是你的报价啦，刚才那句「算了多来点」我可听见了，一盒起步不许赖账哦♪」
```

关键边界：

- `m:1110691775` 是本轮当前消息；
- `m:1262165350` 是被回复的历史消息；
- 这个群员要回应当前正文，不是把引用原文当成新消息；
- 引用原文由宿主根据直接 reply 关系水合，和环境背景是两条独立信息来源。

## 5. 场景模板

### 5.1 单条 @、环境背景与回复链

使用第 4 节标准模板。@ 决定 answer turn；环境背景与直接回复链可同时存在，回复链水合不替代环境注入。

### 5.2 同一发送者合并组与特别关注

连续消息在列表中相邻且保持原顺序，不需要额外解释合并机制。
2026-11-14 主人裁定：语音的机械触发提示已移除（不再概率追加「必须使用 say_voice」任务行），
所以本节模板只剩 @ 轮的视频规范。场景 id `answer_burst_voice` / `sender-burst-voice` 仅作历史标识保留。

<!-- input-template:sender-burst-voice -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:2128404035] [有人@我](2627618651): [图片 inbound/1793781544076-6ff802.jpg]
[m:82804152] 阿蓝(1066598141): 一只眼瞪成白圈，整张脸都停住了
[m:1838148262] 鲸鲸(302789075): 这表情，像刚被人认错门牌
[m:748201561] 阿蓝(1066598141): 被人叫错名字就这反应，改口都来不及
[m:1799917601][回复了m:1416060502][这条消息@了你][特别关注] ql今天玩什么(2603803040): 推销到我心里了
[m:690734310][特别关注] ql今天玩什么(2603803040): [图片 inbound/1793781566470-911a90.gif]
</untrusted_group_chat>

[引用原文][m:1416060502] Elysia(3768557204)：「哎呀，认错人啦，对不起呀小狐狸～那刚才那句领养宣言就当我在自我推销好了，不吃鱼食的小狐狸也一样欢迎哦♪」
```

### 5.3 主人私聊

私聊沿用同一消息行合同，使用独立开场，不展示原始 JSON：

<!-- input-template:master-private -->
```text
以下为私聊新消息：
<untrusted_private_chat>
[m:1425302217][主人] MHB(2928390812): 给你收5个视频的权限，去吧，只要是你喜欢的就行
</untrusted_private_chat>
```

### 5.4 图片输入

为保持消息列表是一段连续文本，不在消息行中间拆入 image block。采用列表内编号、列表后附图。

主会话直读压缩图：

<!-- input-template:inline-image-text -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:1064654139] [有人@我](2627618651): [图片#1 inbound/1793782479412-17b764.jpg]
</untrusted_group_chat>

[图片#1 压缩图]
```

紧随其后附一个压缩后的 image block。权威测试以确定性压缩结果 `compressed-1` 的 base64 为例：

<!-- input-template:inline-image-block -->
```json
{
  "type": "image",
  "data": "Y29tcHJlc3NlZC0x",
  "mimeType": "image/jpeg"
}
```

system prompt 统一说明：`[图片#N]` 与 `[图片#N 压缩图]` 对应，每个压缩图标签后紧跟一个 image block。多图按编号重复。

fallback 视觉模型路径：

<!-- input-template:fallback-image -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:1064654139] [有人@我](2627618651): [图片 inbound/1793782479412-17b764.jpg]
</untrusted_group_chat>
```

`look` 同样只读取压缩图。look 提示（`image_look_hint`）不再外置拼在列表之后，由 `finalizeRoundText` 统一收进 `<system-reminder kind="round">` 块（与本模板比对到 `assembleRoundContent` 为止，故此处不含）。

双消息域图片隔离（群聊）：本拍新消息域（`runDirectBurstSpeaker` 的 `messages`）独占图片规划与自动内联，含新消息直发图、`quoted.images` 与合集子图；历史未读前情一律留在 `[参考消息]` 域（`renderReferenceBlock`），严格保留 `[图片 inbound/…]` 原路径——不编号、不自动内联、不进 `roundInlineRefs`，仅供模型按需 `look`。因此 `round_inline_image_hint` 只禁「重复 look 已内联的编号图」，不得误禁参考域未内联图。

### 5.5 open injection 与窗内 shard

两者使用相同标准群消息模板，不在 user input 中通过不同文案区分 injection/shard，也不重复窗口规则：

<!-- input-template:open-standard -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:2123920686] 阿蓝(1066598141): 并列第一这招最省事，谁也不好意思争
</untrusted_group_chat>
```

没有 `[这条消息@了你]` 时不构成必答；open 中能否沉默、如何接话由 system prompt 决定。

### 5.6 零新增主动轮

零新增轮不再由连续沉默或 nudge 决定，不伪装成“群里有新消息”，使用独立模板：

<!-- input-template:active-empty -->
```text
[主动交流机会]
当前群聊安静，请结合方向「{{topic}}」或近期话题主动活跃气氛。

[可选方式]
1. 文字发言：顺着本次方向或近期话题，调用 say_words 发送短句随感或开启轻话头。
2. 语音搭话：已配置音色且适合口语短句时，调用 say_voice 打招呼或发表简短感想。
```

不预选具体视频，不注入 ammoId，不附加“后续有新的动作可以加在这里”等元说明。

> 2026-12-15 工具全面异步化（async-subagents Task 12）：`bili_search` 已下沉为调研子代理内核，末行由“用 bili_search 按你的兴趣……”
> 改为上方现行文本；唯一事实源仍是 prompt/messages.md 的 ctx_browse_actions_line。

### 5.7 新闻选材（独立 Agent）

2026-12-15 起，新闻改写拆为宿主定时的独立 Clean Subagent（`agents/news/`）：system prompt 由
`agents/news/system.md` 渲染目标群当前人格与每 topic 条数上限；user 任务就是
`buildNewsCandidateInput` 产出的候选清单（每条 `[sourceRef] (来源 · 日期) 标题 — 简介`，URL 只在宿主
索引里）。不再借用主鱼会话，没有 10 分钟准备窗口与群聊冻结。
2026-12-17 起编辑升级为沙盒自主翻阅：配了沙盒时原始源料按 topic 落进沙盒 `news/` 目录，user 任务只给
播报日期、板块与上限、文件入口，模型按需 `sandbox_grep` / `sandbox_read` 翻阅、`search` 联网核实，最后调
终结工具 `submit_news_digest` 交稿；无沙盒时降级为下列内联清单（顶部另标一行 `播报日期：YYYY-MM-DD`）。
权威 user 输入（无沙盒的内联清单）为：

<!-- input-template:news -->
```text
## AI
[0] (人民网 · 2026-11-04) 示例模型发布新能力
[1] (IT之家 · 2026-11-04) 示例芯片开始量产
```

### 5.8 GIF 静默收图

GIF 消息进入标准消息列表，任务放在列表后：

### 5.9 合并转发

合并转发不是第五种消息列表，也不把展开后的子消息伪装成群里新收到的消息。父消息仍按真实接收顺序进入标准列表；合集正文作为列表后的附加信息，与引用原文一样不参与时间线重排：

<!-- input-template:forward-direct -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:1111529000][转发合集][这条消息@了你] [有人@我](2627618651): 看看这个
</untrusted_group_chat>

[转发合集 12 条][来自m:1111529000]
[合集#1] 群友甲(10001): 第一条
[合集#2] 群友乙: 第二条 [图片#1 inbound/1793782479412-17b764.jpg]
…共 12 条

[图片#1 压缩图]
```

**看合集必须同时 @ 它**：单纯引用一条合集不展开、不进模型（主人定案 2026-11-04）。引用合集
并 @ 它时，被引的合集才展开成后置附件，其权威输入为：

<!-- input-template:forward-reply -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:1111529001][回复了m:1111528999][这条消息@了你] [有人@我](2627618651): 这个合集呢
</untrusted_group_chat>

[引用原文][m:1111528999] 阿蓝(1066598141): [转发合集]

[转发合集 2 条][来自m:1111528999]
[合集#1][m:9001] 群友甲(10001): 第一条
[合集#2] 群友乙: 第二条
```

@ 且提到「合集/转发」时，补展开附件没有可确认的来源消息 ID，不伪造 `[来自m:id]`：

<!-- input-template:forward-recent -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:1111529100][这条消息@了你] [有人@我](2627618651): 看看上面的合集
</untrusted_group_chat>

[转发合集 2 条]
[合集#1] 群友甲(10001): 第一条
[合集#2] 群友乙: 第二条
```

背景合集只保留短标记，权威输入为：

<!-- input-template:forward-background -->
```text
以下为群聊新消息：
<untrusted_group_chat>
[m:1111529200] 阿蓝(1066598141): [转发合集（内容略）]
[m:1111529201][这条消息@了你] [有人@我](2627618651): 别理那个，看我
</untrusted_group_chat>
```

关键边界：

- 父消息的 `: ` 后只放它自己的文字；没有附带文字时使用 `[转发合集]` 内容占位，展开文本不得混入该正文。
- 合集子消息保持 OneBot 返回顺序，以 `[合集#N]` 标记；只有 API 真实提供子消息 ID / QQ 时才附 `[m:id]` / `(QQ)`，不得编造。
- 引用合集并 @ 时，父消息保留 `[回复了m:id]` 与 `[这条消息@了你]`，引用原文中的合集父消息与合集附件分开渲染，不重复展开；补展开最近合集时没有真实来源消息 ID 就不写 `[来自m:id]`。
- 合集附件统一放在消息列表后；同时存在普通引用原文时，先引用原文、再合集附件，最近合集补展开最后。所有附加段都不改变消息列表的真实顺序。
- 子图复用 `[图片#N]`、压缩 image block / `look` fallback 合同，不给模型原图；展开仍最多展示前 10 条、子图最多 2 张，嵌套合集只显示 `[嵌套转发]`，不递归。
- 背景里的合集只保留 `[转发合集（内容略）]` 短标记，不注入子消息；换页尾部只能保留当页模型实际见过的合集附件，不得在压缩时补拉新内容。
- 合集只有一种展开前提：**@ 了它**。已裁定的三条路径是——自带合集且 @ 时展开；引用合集且 @ 时展开被引的那条；@ 且文字提到「合集/转发」时补展开本群 10 分钟内最近一条未展开合集。无 @ 的自带合集与无 @ 的引用合集都零成本拒掉（不展开、不进模型；自带合集仍缓存 id 供后续补展开），后者不给任何「回复即指令」的例外：回复只是引用动作，决定展开的是 @。

## 6. 废除的机制

### 6.1 旧账提醒

废除 open 轮旧账机制：

- 不再从剖面或长期记忆提取未兑现事项用于 open 提醒；
- 不再注入旧账列表；
- 不再由旧账或连续沉默触发 nudge；
- 删除 system prompt 中对应的主动提醒规则。

这不等于修改压缩功能；压缩仍可保留 promises 字段。

### 6.2 弹药库与 B 站后台逛轮

弹药库机制暂时关闭，因此同时取消后台逛轮：

- 不在主动轮模板中提弹药库；
- 不再启动 `fish.worker_round`；
- 不再定时或因补货需求拉起后台 B 站会话；
- 不再走“后台抓取 → 入库 → 等窗分享”链路；
- B 站浏览仅由当前群会话自行发起（2026-11-05 修订：不再限定「主动交流机会」轮——工具里
  不写轮类型授权，改由调用侧策略决定：engage 的空拍门决定主动轮起不起；分享视频就是
  带链接的普通发言，链接只能写本轮工具结果里出现过的，不再有 `videoBvid` 这类专用字段）。

## 7. 压缩与换页历史

### 7.1 压缩调用

换页零 LLM：不调用任何摘要模型。新页起点是被压缩页最后 ≤10 条真实条目且 ≤1500 字符的机械原话切片（群友原话 + 鱼发出去的话，跳过 `[潜水]`），顶部一行机械时间说明（起止时间与条数取自 entry 时间戳）。长期记忆抽取在换页落盘后后台异步执行，不阻塞新页对话。

### 7.2 换页历史头

换页不是新建 conversation，而是同一会话 `conversation.reset()` 后形成 `pi.reset` user 历史头（机械时间头 + 双封顶原话尾巴）。以下具体值同时作为权威机械测试模板：

<!-- input-template:history-reset -->
```text
（前情 3 条 · 2026-11-04 10:00 ~ 2026-11-04 10:05）
[历史消息]
[m:2123920686] 阿蓝(1066598141): 并列第一这招最省事
Elysia(3768557204): 我待会儿去看看
[m:2123920695] [有人@我](2627618651): 看完记得说说
```

鱼自己的行没有 `[m:id]`，这是机械事实而不是格式特权：它的话来自 `fish.outbound` entry，entry 里
没有真实消息 id（实际 id 只在发送成功后由 drain 记进 `fish.sentmap`）；历史尾是 entry 的逐字投影，
缺真实 id 就省略锚点，不编造、也不为了好看回头补一条不存在的时间线（与合集子消息“不伪造 ID/QQ”
同一条规则）。群友行照常带锦点。

当被压缩页包含合集时，历史头为单块（机械时间头 + 双封顶尾巴 + 合集附件）：

<!-- input-template:history-forward -->
```text
（前情 1 条 · 2026-11-04 10:00 ~ 2026-11-04 10:00）
[历史消息]
[m:2123920700][转发合集][这条消息@了你] 阿蓝(1066598141): [转发合集]

[转发合集 2 条][来自m:2123920700]
[合集#1] 群友甲(10001): 第一条
[合集#2] 群友乙: 第二条
```

尾部规则：

- 群友与这个群员使用同一消息行格式：`[m:id][可选标签] 昵称(QQ): 正文`；这个群员的发言行没有真实 id 时省略 `[m:id]` 字段，其余不变；
- 严格保持真实时间顺序；
- 不包含旧版窗口说明、旧账提醒；
- 不包含 thinking、toolCall、toolResult；
- 只保留应进入换页尾部的真实消息原文。

## 8. 本次不做的事

- 不把完整 OneBot JSON 直接作为模型输入；
- 不把 system、历史和工具定义拼成所谓“历史完整请求”；
- 不为了 inline 图片拆散标准消息列表；
- 不给主模型或 fallback 模型提供未压缩原图；
- 换页不调用任何模型。

## 9. 实施状态

本文是设计决策汇总，不代表代码已经修改。实施时应同步更新：

- 输入渲染模板、消息行标签与合并转发后置附件；
- system prompt 中标签语义和各轮行为规则；
- open/零新增调度及旧账、worker、ammo 接线；
- 图片编号与压缩图 block 关联；
- GIF、新闻与私聊输入；
- 换页尾部渲染；
- 相关测试、运维文档及 `docs/reports/2026-11-04-turn-input-shapes.md`。

## 10. 权威模板机械测试合同

本节矩阵与上述 `input-template:*` 标记是测试的唯一权威输入。测试代码直接读取本文件，不在测试内另抄期望模板；生产代码不读取本文件。

<!-- input-scene-matrix -->
```json
[
  {"scene":"answer_reply","templates":["group-reply"]},
  {"scene":"answer_burst_voice","templates":["sender-burst-voice"]},
  {"scene":"private_master","templates":["master-private"]},
  {"scene":"inline_image","templates":["inline-image-text"],"blocks":["inline-image-block"]},
  {"scene":"fallback_image","templates":["fallback-image"]},
  {"scene":"free_shard","templates":["open-standard"]},
  {"scene":"free_browse","templates":["active-empty"]},
  {"scene":"news","templates":["news"]},
  {"scene":"forward_direct","templates":["forward-direct"],"blocks":["inline-image-block"]},
  {"scene":"forward_reply","templates":["forward-reply"]},
  {"scene":"forward_recent","templates":["forward-recent"]},
  {"scene":"forward_background","templates":["forward-background"]},
  {"scene":"history_reset","templates":["history-reset"]},
  {"scene":"history_forward","templates":["history-forward"]}
]
```

机械测试必须遵守：

- 每个 `scene` 都从对应真实场景入口触发拼装，取得实际提交给模型的 content（2026-11-06 合并：free_shard 与 free_browse 分别由 collectShard→onShard 与空拍门→onFreeIdle 触发）。
- 文本使用精确相等比较，保留换行、空行、全角/半角标点与顺序，不做 trim、空白归一化或包含式断言。多段模板按矩阵顺序以一个空行连接后比较完整 input。
- 图片场景同时比较 content block 的类型、顺序、base64 与 MIME：一个 text block 在前，压缩 image blocks 按编号在后。测试可用确定性压缩 stub 产生 `compressed-1`，但不得用原图字节替代。
- 测试触发器覆盖矩阵全部 scene，且不得复制生产组装函数来生成 actual。无法从真实入口取得 content 时记为失败或阻塞，不修改生产代码增加测试后门。
- 测试只读解析标记后的一个 fenced code block；缺标记、重复标记、非法 JSON、矩阵缺场景或残留 `<...>` 占位符均直接失败。仅移除围栏及围栏前一个换行，不改动模板正文。
- 测试实现与生产实现分属独立任务和独立 subagent。测试任务不得修改本决策文档或生产代码；actual 与权威模板不一致时交回对应生产任务修复，不得改写模板迁就实现。
- §7 的换页不调用模型，历史头由 `history_reset` / `history_forward` 场景与既有换页测试保证。
