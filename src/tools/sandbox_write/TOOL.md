---
name: sandbox_write
description: 在当前会话沙盒工作区内创建或覆盖写入文本文件（如 Python 计算脚本或输入数据）。
---

在当前会话专属的沙盒工作区里写入文本文件，供 `sandbox_exec` 执行或 `sandbox_read`/`sandbox_edit` 后续处理：
- `path` 必须是沙盒工作区内的相对路径（自动创建不存在的子目录，禁止绝对路径、`..` 与符号链接）。
- 适合把较长的 Python 脚本先写盘再执行 `python3 script.py`，避免命令行引号转义出错。
- 受单文件大小与单会话工作区总配额限制。
