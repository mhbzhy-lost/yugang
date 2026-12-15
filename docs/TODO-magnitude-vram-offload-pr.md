# TODO：向 Magnitude 贡献运行时显存主动卸载 / 动态上限 PR

- **创建日期**：2026-12-14
- **上游仓库**：`magnitudedev/magnitude`（Rust 推理引擎全开源：`inference/engine`、`inference/seismic`、`inference/service`、`cli`）
- **关联 Issue**：
  - 本需求：[#578](https://github.com/magnitudedev/magnitude/issues/578)（运行时 API/CLI 主动将显存卸载至内存/硬盘，含动态 VRAM 上限与 sleep/wake）
  - 互补 Issue：[#388](https://github.com/magnitudedev/magnitude/issues/388)（启动静态内存预留）、[#551](https://github.com/magnitudedev/magnitude/issues/551)（冷会话 KV/`other_cache` 卸载到内存）、[#260](https://github.com/magnitudedev/magnitude/issues/260)（SSD 分层前缀缓存）

---

## 1. 背景与实测痛点（RTX 5090 D 32 GB + Magnitude `0.3.29` + ComfyUI `0.44.0`）

- Magnitude 运行 `Qwen3.8-Flash-Next` IQ3_S（64K 上下文）时，空闲常驻 `~30.7–31.6 GB` 显存（`committed` ~9.5–11 GB + `other_cache` ~3–4 GB + 弹性 `Experts` ~18 GB），仅余 `~400–570 MiB`。
- **被动退让不可用**：
  - 空闲无聊天请求时，外部把剩余显存压到 `67 MiB` 持续 35 秒，Magnitude 不会主动缩容；
  - 有请求时每次巡检（~1.5 s）也只按需退让 ~500–750 MiB，ComfyUI 申请 7–10 GB 模型权重会直接 `torch.OutOfMemoryError`，且即使循环缓慢挤占也要 25–30 秒（比直接 DynamicVRAM 流式画图还慢）。
- **`magnitude models stop` 的缺点**：会销毁 worker 并丢弃全部 KV/prefix cache，恢复时需重新加载模型并冷重算长上下文 prefill。

---

## 2. 建议分两期提 PR

### 阶段一（优先、改动最小）：运行时动态 VRAM 上限（Dynamic VRAM Cap）

目标：画图前把 Magnitude 显存压到指定水位（如 16–20 GB，释放 10–14 GB 给 ComfyUI），全程保持 Magnitude 在线且**不丢 KV**；画完清除上限，1–3 秒内自动把专家槽弹回满血。

- **已知现成锚点**（来自 `0.3.29` 二进制符号与运行日志）：
  - `inference/engine/executor/src/domain/mod.rs` & `magnitude_scheduler::owner`：`SizingFigures` 中**已有 `cap: Option<u64>` 字段**（当前恒为 `None`）。
  - 弹性 `Experts` bank 的缩容/扩容路径（`magnitude_executor::experts::bank::resize`）已经成熟，单次释放仅需 ~10 ms。
- **大致实现方向**：
  1. **Engine / Scheduler**：允许运行时更新设备 `cap: Option<u64>`；当 `cap` 下调时**立刻主动触发一次调度缩容**（不再等待下一个聊天请求到达），支持可选 `wait=true` 等待缩容落位后返回当前已占/可用显存（或回报触达 `committed` 下限）。
  2. **Service HTTP API**：在 `inference/service/server` 暴露设置/查询/清除 VRAM cap 的端点（例如 `POST /api/.../memory/cap`）。
  3. **CLI**：在 `cli/` 增加 `magnitude memory cap <bytes|auto>`（或 `reserve <bytes>`）。
  4. **本机联动**：在 `ubuntu-5090d` 给 ComfyUI 加一层轻代理或钩子——收到 `/prompt` 先调 `cap` 等水位就绪再放行画图，队列空且闲置 N 秒后调 ComfyUI `/free` 并清空 `cap`（ComfyUI 启动已配置 `--disable-smart-memory`）。

### 阶段二（进阶、完全释放 32 GB 显存）：`sleep` / `wake`（卸载至内存与硬盘）

目标：类似 vLLM `/sleep` & `/wake_up`，支持把常驻权重、专家与 `prefix_cache`（KV/`other_cache`）整体迁出显存到主机内存（Level 1）或落盘 SSD（Level 2），释放 ~100% 显存的同时保住热 KV，唤醒后免冷加载与长上下文重算。

- **已知现成锚点**：
  - `inference/engine/executor/src/domain/mod.rs` 已有 `parked idle optional component to host RAM during synchronous reclaim` 机制。
  - `inference/engine/scheduler/src/prefix_cache.rs` 管理前缀缓存状态。
- **大致实现方向**：
  1. 为驻留层（常驻权重 + `other_cache`/`committed` KV 状态）补齐 `park_to_host` / `restore_from_host` 路径（可与 `#551` 共享机制）。
  2. 在 `tier=disk` 时复用或扩展序列化落盘（可与 `#260` 协同），支持内存紧张机器。
  3. 增加 `magnitude models sleep [--tier ram|disk]` / `wake` 及对应 HTTP API，支持收到新推理请求时自动 `wake`。

---

## 3. 开干前检查清单

1. 先查看 [#578](https://github.com/magnitudedev/magnitude/issues/578)、[#388](https://github.com/magnitudedev/magnitude/issues/388)、[#551](https://github.com/magnitudedev/magnitude/issues/551) 是否有作者回复或设计约束。
2. Clone `magnitudedev/magnitude`，先读根目录与 `inference/` 下的 `CONTRIBUTING.md` / `AGENTS.md`，核实 `SizingFigures.cap` 的当前读写位置。
3. 在 `ubuntu-5090d`（真 5090 D Linux）上按 `rust-toolchain.toml` 编译并做端到端实测（对比：无 `cap` 流式画图 vs `cap` 退让后常驻显存画图耗时、Magnitude 并发回复延迟与恢复耗时）。
