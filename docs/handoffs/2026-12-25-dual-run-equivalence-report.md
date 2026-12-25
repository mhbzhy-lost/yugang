# 新旧双跑等价验证报告（Clean-Room Dual-Run Equivalence Report）

- **日期**：2026-12-25
- **验证方式**：在隔离临时脚本中离线双跑旧仓与净室新仓的真实导出逻辑，比对外部可观测黑盒输出；本报告已脱敏，不含任何旧仓源码片段或旧仓内部路径。
- **总场景数**：12
- **统计摘要**：`EQUIVALENT` **10** / `INTENTIONAL_NON_GOAL` **0** / `DIVERGENCE` **2**

---

## 总览表

| 场景 ID | 域 | 输入摘要 | 旧仓可观测结果 | 新仓可观测结果 | 裁决 |
| --- | --- | --- | --- | --- | --- |
| S01 | 私聊门闸 | 主人 `10001`、白名单 `10002`、陌生人 `99999` | 主人放行(`private`)，白名单放行(`friend_private`)，陌生人拒绝(`stranger_private`) | 主人放行(`private`, `isMaster:true`)，白名单放行(`private`, `isWhitelistedFriend:true`)，陌生人拒绝(`stranger_private`) | `EQUIVALENT` |
| S02 | 群白名单 `GROUPS` | 未配置 / 空串 / 在名单 `@` / 不在名单 `@` / 在名单无 `@` 合集 / 在名单普通群聊 | 未配置拒、空串放行、在名单 `@` 放行、不在名单拒、无 `@` 合集拒、普通群聊放行(`free_pass`) | 未配置拒(`groups_unconfigured`)、空串放行、在名单 `@` 放行、不在名单拒(`group_not_whitelisted`)、无 `@` 合集拒(`forward_unmentioned`)、普通群聊放行(`free_beat`) | `EQUIVALENT` |
| S03 | 15s 合并窗与宵禁 | 合并窗口时长；`Asia/Shanghai` 01:59 / 02:00 / 08:59 / 09:00 | 合并窗 `15000ms`；宵禁 `[2, 9)`：`false / true / true / false` | 合并窗 `15000ms`（`14999ms` 0 批、`15000ms` 1 批）；宵禁 `[2, 9)`：`false / true / true / false` | `EQUIVALENT` |
| S04 | 出站校验与 6 次上限 | Markdown 标题/加粗、疑似 `sk-...` 密钥、重复文本、正常文本、第 7 次发言 | 标题拒(`markdown`)、加粗拒(`markdown`)、密钥拒(`secret`)、重复拒(`duplicate`)、正常放行(`null`) | 每轮上限 `6`，第 7 次拒；标题/加粗拒、密钥拒、重复拒、正常放行(`ok:true`) | `EQUIVALENT` |
| S05 | `/人格` 与 `/new` 回执 | 好友私聊 `/new`、`/查询可用人格`、`/人格`、`/人格 <名>`、`/压缩`；群聊 `/new`；主人私聊 `/new` | 好友私聊允许 `/new` 与人格命令，禁止 `/压缩` | 好友私聊返回 `new_session` / 人格回执、静默忽略 `/压缩`；群聊 `/new` 返回私聊专用提示；私聊 `/new` 返回已清空回执 | `EQUIVALENT` |
| S06 | 配置非法 JSON 沿用与凭据键拒绝 | 先读合法 `sendPacingSeconds: 9`，再写入非法 JSON `{broken`；传入 `drawRemote.apiKey` | 合法读取为 `9`；底层无状态解析遇非法 JSON 报 1 条问题并退回缺省 `6`；检出凭据样键名 `apiKey` | 合法读取为 `9`；热配置管理器遇非法 JSON 记 1 条告警并沿用旧值 `9`；`drawRemote` 因含 `apiKey` 整块拒绝并告警 | `EQUIVALENT` |
| S07 | `models.json` `byGroup` 与互斥 | `"123456"`、`"private"`、`"qq:group:123456"`、`"123456#alice"`、`"wechat:room1"`、`byGroup.embedding` | 裸群号与 `"private"` 通过；`qq:` 前缀与 `#` 后缀拒绝；`"wechat:room1"` 通过 | 裸群号与 `"private"` 通过；`qq:` 前缀与 `#` 后缀拒绝；`byGroup.embedding` 拒绝；**`"wechat:room1"` 仍通过** | `DIVERGENCE` |
| S08 | 共享熔断 401 / 429 | `Error("HTTP 401 Unauthorized")` 与 `Error("HTTP 429 Too Many Requests")`，冷却 180s，瞬态阈值 2 | 401 单次即 `open`；429 第 1 次 `closed`、第 2 次 `open`、`+180s` 转 `half_open` | 401 单次即 `open`；429 第 1 次 `closed`、第 2 次 `open`、`+180s` 转 `half_open` | `EQUIVALENT` |
| S09 | 换页 100k 阈值与 50 条机械降级 | 默认阈值、`99999` vs `100000` token、65 条历史条目 | 默认阈值 `100000`；机械降级尾部保留 `50` 条 | 默认阈值 `100000`（`99999` 不触发、`100000` 触发）；渲染尾部保留最近 `50` 条（含第 16 条、不含第 15 条） | `EQUIVALENT` |
| S10 | SSRF 私网拦截 | `127.0.0.1`、`localhost`、`10.0.0.1`、`169.254.169.254`、`192.168.1.1`、`[::1]`、`0x7f000001`、`0177.0.0.1`、`file:///etc/passwd`、`https://example.com/news` | 9 个危险/私网/非 HTTP URL 全部 `BLOCK`，公网 `https://example.com/news` 为 `ALLOW` | 9 个危险/私网/非 HTTP URL 全部 `BLOCK`，公网 `https://example.com/news` 为 `ALLOW` | `EQUIVALENT` |
| S11 | 新闻 60 字与 3s 排槽 | 摘要长度常量、板块间隔常量、80 字超长摘要输入 | 上限 `60` 字、间隔 `3000ms`；80 字摘要校验**直接拒绝**(`ok:false`) | 上限 `60` 码点、间隔 `3000ms`；80 字摘要**静默截断**至 60 码点后装配放行 | `DIVERGENCE` |
| S12 | Compose 7 服务拓扑 | 对比两边 `compose.yaml` 服务列表与网络定义 | 7 服务：`fish`, `sixty`, `dailyhot`, `cliproxyapi`, `sandbox`, `renderer`, `browser`；2 网络：`default`, `sandbox-net` | 7 服务与 2 网络完全一致；且显式声明了 `sixty`/`dailyhot`/`cliproxyapi` 的 `networks: [default]` | `EQUIVALENT` |

---

## 偏差与补充观察明细

### 真实偏差（`DIVERGENCE`，共 2 项）

1. **S07 — `models.byGroup` 仍放行非 QQ 平台键（`wechat:room1`）**
   - **现象**：净室规格 `NG-05` 已明确仅支持 QQ 单平台、不实现微信分支；但双跑中净室校验器与旧仓一样接受了 `"wechat:room1"` 作为合法 `byGroup` 键。
   - **影响**：低风险（配置卫生偏差），不会影响 QQ 主链路，但与 `NG-05` 声明的净室收敛口径存在轻微不一致。建议后续如严格执行单平台收敛，可收紧该校验规则。

2. **S11 — 新闻摘要超过 60 字时的处理策略不同（拒绝 vs 截断）**
   - **现象**：面对 80 字超长摘要，旧仓返回校验失败（拒绝该摘要，提示 `summary 须为 1–60 字且不含链接`），而净室实现直接按 60 个 Unicode 码点截断并装配输出。
   - **影响**：中风险（外部可观测输出差异）。若上游模型生成超长摘要，净室会发出被截断的句子而非触发拒绝/重试；需确认是否保留“静默截断”作为容错改进，还是对齐旧仓的“严格拒绝”。

### 非偏差补充观察

- **S06**：旧仓底层读取函数为无状态解析，非法 JSON 时单次调用回退缺省值 `6` 并上报问题（由外层热重载器沿用旧值）；净室热配置管理器自身维护状态，非法 JSON 时直接保留上一次有效值 `9` 并记告警，最终对外热重载行为等价。
- **S08**：对于 `Error("HTTP 401 Unauthorized")` 与 `Error("HTTP 429 Too Many Requests")`，新旧两仓的状态转移完全一致；额外测试纯对象 `{ status: 401, message: "Unauthorized" }`（message 中不含数字 `401`）时，净室能直接按 `status` 字段识别为 `hard_trip`（单次即熔断），比仅依赖消息文本匹配的旧分类更稳健。
- **S12**：净室拓扑校验器提示旧仓 `sixty`/`dailyhot`/`cliproxyapi` 未显式写 `networks: [default]`，但 Docker Compose 默认会将未声明网络的服务加入 `default` 网络，运行时拓扑等价。
