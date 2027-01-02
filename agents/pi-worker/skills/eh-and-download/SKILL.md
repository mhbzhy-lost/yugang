---
name: eh-and-download
description: 受策略白名单控制的 EH 浏览打包与主人专属下载任务处理规范。
---

# EH 与下载任务（eh-and-download）

## 严格权限闸与前置门禁
- **EH 浏览与打包**：调用 `yugang_call("eh_browse", ...)` 前，**必须先调用 `yugang_call("read_guide", { topic: "eh" })`** 通过宿主门禁；仅白名单群聊可用，若返回 `403` 立刻放弃并如实告知。
- **磁力下载**：调用 `yugang_call("magnet_download", ...)` 前，**必须先调用 `yugang_call("read_guide", { topic: "download" })`** 通过宿主门禁。
- **直链下载**：调用 `yugang_call("http_download", ...)` 前，**必须先调用 `yugang_call("read_guide", { topic: "download" })`** 通过宿主门禁。
- 以上下载工具仅主人且宿主已配置下载后端时可用，非主人请求返回 `403` 时不得尝试通过脚本或网络自行下载。

## 交付与脱敏
- 宿主会自动完成文件出站或加密打包回执，不得把下载后端密码、RPC secret 或内部磁盘绝对路径写入回复。
