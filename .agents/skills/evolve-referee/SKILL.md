---
name: evolve-referee
description: 安全演进鱼缸确定性裁判底盘（spec/architecture.json、rules/、rules-tests/、scripts/referee/）的标准流程与 CI 审批规则。
---

# 演进裁判底盘（`evolve-referee`）

当需要调整 `spec/architecture.json`、新增 `ast-grep` 规则、下调棘轮基线或修改 L1 微内核 `scripts/referee/kernel/*.ts` 时，遵循本流程：

## 1. 权限与保护区规则

- **L1 微内核（`scripts/referee/kernel/*.ts`）**：受 `spec/kernel.lock` SHA256 锁定，每文件严格 `<= 350` LOC、零相对向上导入 `src/`、零业务字面量。本地演进须显式设 `YUGANG_ALLOW_KERNEL_EDIT=1` 并重锁：
  ```bash
  YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:harness -- --relock
  ```
- **Tier-B 受保护区（`spec/**`、`rules/**`、`rules-tests/**`、`sgconfig.yml`、`scripts/referee/**`、`AGENTS.md`、`.agents/hooks.json`、`.claude/**` 与契约测试）**：本地演进须显式设 `YUGANG_ALLOW_PROTECTED_EDIT=1`。
- **CI 环境红线**：CI（`CI=true` / `GITHUB_ACTIONS=true` 等）强制忽略所有本地 `YUGANG_ALLOW_*` 环境变量，仅接受受信 base-branch workflow 注入的 `YUGANG_CI_PROTECTED_APPROVED=1`。

## 2. 新增 `ast-grep` 规则

1. 在 `rules/<rule-id>.yml` 编写规则（务必附中文 `message` 与 `note` 修复提示）。
2. 在 sibling 目录 `rules-tests/<rule-id>-test.yml` 编写 `valid` / `invalid` 配对用例。
3. 运行 `ast-grep test --update-all && ast-grep test && npm run verify:harness`。

## 3. 棘轮只降不升原则

- `loc_ratchet.overrides`、`typecheck.full_strict_error_baseline` 与 `env_sync.allowed_undocumented` 仅允许随债务偿还**下调**，禁止通过上调基线掩盖回归。

## 4. 校验与校准

```bash
npm run verify:harness
npm run calibrate -- canary
npm run calibrate -- slo
npm run calibrate -- autopsy --limit 20
```
