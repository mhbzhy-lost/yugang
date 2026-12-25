# 鱼缸（Yugang）Room 1 脱敏外部功能域地图与 Non-Goals 候选清单

- **日期**：2026-12-25
- **隔离状态**：已通过 Spec Sanitization Gate（零遗留源码片段、零内部路径/类名/私有符号、零内部实现暗示）
- **来源**：Room 1 只读黑盒盘点（`/home/mhbzhy/yugang`）

---

## 1. 全量外部功能域地图与垂直切片建议

| 域 | 外部输入 → 可观测输出 | 建议切片 |
| --- | --- | --- |
| **A. OneBot/NapCat 接入** | WS 反向连接事件（`message` / `notice` / `meta_event`）→ 心跳、指数退避重连 | **Slice 1** |
| **B. 规则闸与路由** | 群消息 / 私聊 / `/` 指令 → 放行、静默、合并计时（@ 必答 15s 静默合并；非 @ 自由拍 60s；宵禁 02:00–09:00） | **Slice 1** |
| **C. 会话与人格** | 一群一 Conversation；`/人格`、`/new`、`/help`、`/meta` 切换；9 个人格（默认 / 凯尔希 / 爱莉希雅 / 鲸鱼娘 / 长征机 / claude / gemini / grok / qwen） | **Slice 1** |
| **D. `pi-durable` 编排与出口** | 模型显式调用 `say_words` / `say_media` / `say_meme` / `say_voice` → outbox 两阶段入队 → 群消息；正文 / thinking / 工具结果永不出境；每轮发言次数上限 | **Slice 1** |
| **E. 配置与模型路由** | `fish.config.json`（热）+ `config/models.json` + `config/auth.json` + `.env` → 启动校验、角色兜底链、共享熔断 | **Slice 1** |
| **F. 换页压缩与长期记忆** | 累计 token 达阈值 → 剖面卡片 + 尾部原文换页；长期记忆待审 → `/记忆` 主人审批；头部快照注入 | **Slice 1（换页）/ Slice 2（长期记忆）** |
| **G. 私聊与多平台** | QQ 私聊只认 `MASTER_QQ`；微信（`MASTER_WECHAT` / `WECHAT_GROUPS`，`npm run wechat` 登录） | Slice 2 |
| **H. 语音 / ASR / 入站媒体** | 入站语音 → 转写占位；入站图片 / 视频 / 动图登记到会话媒体目录 | Slice 2 |
| **I. 提醒 / 表情回应 / 历史回溯 / 看图** | `remind`、`react`（QQ 小表情）、`recall_messages`、`look` | Slice 2 |
| **J. 联网检索 / 视频 / 调研派单** | `dispatch_research`（含 EH 模式）、`video`（B 站卡片）、搜索白名单链接 | Slice 2 |
| **K. `/coding` 直通编程助手** | `/coding <问题>` → 沙盒五件套 + 搜索 + 浏览器 → 流式首段早发 + Markdown 卡片 + 状态表情；`/coding new` | Slice 2 |
| **L. QQ 消息截图** | `/截图` / `screenshot_messages` → renderer sidecar PNG（440 宽，≤15 条，群冷却） | Slice 3 |
| **M. 画图（本地 ComfyUI / 云端远程 / GIF）** | `/draw`、`/draw-direct`、`dispatch_draw`、`drawRemote` 4 通道；11 底模 1:1 管线；角色卡 LoRA | Slice 3（可再拆） |
| **N. 表情包库 / 梗百科** | `say_meme` 检索、`dispatch_meme_ingest`、`slang` 定时同步、`npm run memes` / `slang` | Slice 3 |
| **O. 新闻播报** | 每日 `news.at` → 独立子代理 → 多板块多条消息 | Slice 3 |
| **P. 浏览器 sidecar** | `browserEnabled` → 隔离 Chromium 截图 / ARIA 快照 | Slice 3 |
| **Q. `/关注` 特别关注** | `/关注` / `/取消关注` / `/关注列表`（仅主人、仅群聊） | Slice 2 |
| **R. 运维 CLI 与回放** | `doctor` / `ping` / `quota` / `creds` / `token` / `start` / `deploy` / `compact:all` / `replay` / `e2e` | **Slice 1（基础）**/ 后续（回放） |

---

## 2. 外部接口与运维契约摘要

- **OneBot/NapCat（v11 WS 反向连接）**：
  - 消费事件：`message`（群/私聊，含 text / at / reply / image / record / video / face / 合并转发 / file）、`notice`（群成员增减、管理员变更、群名变更、禁言、戳一戳、撤回、精华）、`meta_event`（心跳）。
  - 调用动作：`send_group_msg` / `send_private_msg`、`set_msg_emoji_like`、`send_poke`、`get_msg`、`get_group_member_list`、`get_login_info`、`get_status`、`get_record`、`get_file` / `get_group_file_url`、`upload_group_file` / `upload_private_file`、群相册列表。
- **外部配置契约**：
  - `.env`：`ONEBOT_WS_URL`、`ONEBOT_TOKEN`、`MASTER_QQ`、`GROUPS`、`PROTOCOL_QQ`、`MASTER_WECHAT`、`WECHAT_GROUPS`、`COMFYUI_URL`、`BYPASS_GROUPS`、`DRAW_GROUPS`、`RENDERER_URL`、`RENDERER_TOKEN`、`SANDBOX_URL`、`TZ=Asia/Shanghai`、`NO_PROXY`。
  - `config/models.json`：角色表（`main` / `vision` / `drawer` / `browser` / `wan_image` / `embedding` / `coding` / `asr`）、`fallbacks`、`byGroup`、四协议。
  - `config/auth.json`（0600 凭据）、`config/cliproxyapi.yaml`、`fish.config.json`（热配置）。
- **Docker Compose 拓扑（7 服务）**：`fish`、`sixty`、`dailyhot`、 `cliproxyapi`、`sandbox`、`renderer`、`browser`；持久数据 `var/fish.db`（单进程写）、`var/sandbox/<chatDir>/`、`var/media/`、`var/usage/<day>/`。

---

## 3. Non-Goals 候选清单（待用户拍板）

- **[NG-01] 废弃兼容配置键**：`engage.policy` / `planner` 角色残留与 `_xxx` 注释键 → 建议：新系统只认正式键，未知键告警。
- **[NG-02] 旧全局媒体目录 7 天只读回退**：旧路径素材回退 → 建议：砍掉，只认会话沙盒目录。
- **[NG-03] 已退场能力残留**：`ammo.dailyBudget` / 旧 `now` / `bili_video` → 建议：砍掉。
- **[NG-04] `weeklyGroupId` 周报**：配置键存在但无活跃外部行为 → 建议：砍掉或后置。
- **[NG-05] 微信平台分支**：`MASTER_WECHAT` / `WECHAT_GROUPS` / `npm run wechat` → 建议：Slice 2+ 或砍掉。
- **[NG-06] `voiceHotFix`**：补丁式语音热修配置 → 建议：简化并入 `voices`。
- **[NG-07] 画图双轨开关**：`drawBackend` 与 `drawMainBackend`、`/draw` 与 `/draw-direct` → 建议：Slice 3 统一收敛。
- **[NG-08] `BYPASS_GROUPS` / `DRAW_GROUPS`**：群级旁路白名单叠加在 `GROUPS` 上 → 待确认用途。
- **[NG-09] 双套并行模块与文档冲突**：旧仓入站闸/合并/自由拍/宵禁存在双套实现，且发言上限存在 `3` vs `6` 冲突 → 建议：新系统唯一实现并由用户明确上限。
- **[NG-10] `experiments/` 与 `docs/TODO-*`**：实验性产物 → 建议：砍掉。
- **[NG-11] `/关看图` `/开看图` `/chat-draw` 与 `chatDraw` 双轨** → 建议：合并。
- **[NG-12] `/eh` `/avscan` 与 `dispatch_research(mode=eh)` 重叠** → 建议：合并。
- **[NG-13] 沙盒双地址来源** → 建议：统一为单配置源。
- **[NG-14] `privateWhitelist` 与“私聊只认主人”叠加** → 建议：保留并明确文档化。

---

## 4. 首批 `spec/vectors/` 核心黑盒测试场景建议

① 闸判定表（发送者身份 × @ × 引用 × 宵禁 × 平台） · ② 合并 / 自由拍时序 · ③ `/` 命令 → 回执文案向量 · ④ 出站策略接受/拒绝表 · ⑤ 配置加载成功/告警/拒启表 · ⑥ 模型角色解析与兜底链 · ⑦ 换页触发与降级 · ⑧ 会话工具面矩阵 · ⑨ outbox 崩溃恢复 · ⑩ 媒体路径围栏接受/拒绝表。
