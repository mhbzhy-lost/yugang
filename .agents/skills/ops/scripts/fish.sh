#!/bin/bash
# 远程操作 macmini（macmini）上的鱼 —— 鱼的唯一生产现场。
# 本地 var/ 是迁移前旧副本，不要在本地起鱼；一切运维走本脚本。
set -euo pipefail
find_connect() {
  local cand
  for cand in \
    "${HOME_CONNECT:-}" \
    "$HOME/.gemini/config/plugins/home-connect/scripts/connect.sh" \
    "$HOME/harness-config/plugins/home-connect/scripts/connect.sh" \
    "$HOME/.agents/skills/home-connect/scripts/connect.sh"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

if [ -n "${HOME_MAC_CONNECT:-}" ] && [ -z "${HOME_CONNECT:-}" ]; then
  # 历史覆盖入口直接接受 --；不把统一入口的 mac 子命令加给它。
  CONNECT="$HOME_MAC_CONNECT"
  CONNECT_MODE=direct
  [ -x "$CONNECT" ] || { echo "找不到 home-connect 的 connect.sh：$CONNECT"; exit 1; }
else
  CONNECT="$(find_connect)" || { echo "找不到 home-connect 的 connect.sh（可设置 HOME_CONNECT）" >&2; exit 1; }
  CONNECT_MODE=unified
fi
remote() {
  if [ "$CONNECT_MODE" = direct ]; then exec "$CONNECT" -- "$@"; fi
  exec "$CONNECT" mac sh "$1"
}
PREFIX='export PATH=/opt/homebrew/bin:$PATH; cd ~/yugang &&'
DC='cd ~/yugang && /usr/local/bin/docker compose'
IN_FISH="$DC exec -T fish"
CMD="${1:-status}"
[ $# -gt 0 ] && shift || true

case "$CMD" in
  status)            remote "$IN_FISH node scripts/ops.ts status </dev/null 2>&1" ;;
  digest)            remote "$IN_FISH node scripts/ops.ts digest $* </dev/null 2>&1" ;;
  usage)             remote "$IN_FISH node scripts/ops.ts usage $* </dev/null 2>&1" ;;
  probe)             remote "$IN_FISH node scripts/ops.ts probe </dev/null 2>&1" ;;
  ping)              remote "$IN_FISH node scripts/ping.ts </dev/null 2>&1" ;;
  quota)             remote "$IN_FISH node scripts/quota.ts $* </dev/null 2>&1" ;;
  log)               N="${1:-40}"; remote "$DC logs --tail $N fish 2>&1" ;;
  ps)                remote "$DC ps 2>&1" ;;
  deploy)
    NO_COMPACT=0
    for arg in "$@"; do
      if [ "$arg" = "--no-compact" ]; then
        NO_COMPACT=1
      fi
    done
    if [ "$NO_COMPACT" = "1" ]; then
      remote "cd ~/yugang && set -a && [ -f .env ] && . ./.env; set +a && git -c http.version=HTTP/1.1 fetch origin main && /usr/local/bin/docker compose stop fish && git reset --hard FETCH_HEAD && /usr/local/bin/docker compose up -d --force-recreate fish 2>&1"
    else
      remote "cd ~/yugang && set -a && [ -f .env ] && . ./.env; set +a && git -c http.version=HTTP/1.1 fetch origin main && /usr/local/bin/docker compose stop fish && git reset --hard FETCH_HEAD && /usr/local/bin/docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts </dev/null && /usr/local/bin/docker compose up -d --force-recreate fish 2>&1"
    fi
    ;;
  compact)
    ALLOW_LIVE=0
    for arg in "$@"; do
      if [ "$arg" = "--dry-run" ] || [ "$arg" = "--force" ]; then
        ALLOW_LIVE=1
      fi
    done
    if [ "$ALLOW_LIVE" = "1" ]; then
      remote "$DC run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts $* </dev/null 2>&1"
    else
      remote "cd ~/yugang && if /usr/local/bin/docker compose ps --status running --services fish | grep -qx fish; then echo '检测到 yugang-fish 容器正在运行：离线压缩必须先停鱼（docker compose stop fish），或加 --dry-run 只读预演' >&2; exit 1; fi && /usr/local/bin/docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts $* </dev/null 2>&1"
    fi
    ;;
  memes)             remote "$IN_FISH node scripts/memes.ts status </dev/null 2>&1" ;;
  memory)
    MEM_ARGS=""
    for arg in "$@"; do
      case "$arg" in
        --delete|--delete-person|--clear-profile|--promote|--promote-person|--approve|--reject|--force)
          echo "拒绝执行：记忆写库操作（$arg）严禁对活鱼执行（--force 也不行）。标准停鱼流程：" >&2
          echo "  $DC stop fish" >&2
          echo "  cp var/fish.db var/fish.db.bak-\$(date +%Y%m%d-%H%M%S)" >&2
          echo "  $DC run --rm --no-deps -T fish node scripts/memory.ts $arg ... </dev/null" >&2
          echo "  $DC up -d fish" >&2
          exit 1
          ;;
      esac
      MEM_ARGS="$MEM_ARGS $(printf '%q' "$arg")"
    done
    remote "$IN_FISH node scripts/memory.ts$MEM_ARGS </dev/null 2>&1"
    ;;
  browser)           remote "$IN_FISH node scripts/ops.ts browser $* </dev/null 2>&1" ;;
  help|--help|-h)
    cat <<'EOF'
用法：fish.sh <子命令> [参数]   —— 全部在 macmini 的 ~/yugang 下执行（Node 脚本在 yugang-fish 容器内执行）
  status    数据目录/幂等表/原话簿概况
  digest [日期] [群号]   复盘某天某个群聊了什么
  usage [日期]           当天用量
  probe     QQ 侧验收（连 OneBot、报身份和群）
  ping      模型角色表、byGroup 概览 + models.main 连通性与用量
  quota [provider] [--json]   查 DeepSeek / ZAI 剩余额度与余额（容器内执行）
  log [N]   鱼日志尾部（默认 40 行）
  ps        容器栈状态（docker compose ps）
  deploy [--no-compact]  标准部署：fetch → 停鱼 → reset → 离线全量压缩换页 → 重建拉起鱼（--no-compact 紧急跳过压缩）
  compact [参数]         在一次性容器内运行离线全量压缩（scripts/compact-all.ts；仅在停鱼后或加 --dry-run 使用）
  memes     表情包库状态
  memory [参数]   记忆只读巡检（--profiles/--memories/--pending/--report/--warm-vectors/--persona/--chat/--json）；
                  写库参数（--delete/--delete-person/--clear-profile/--promote/--promote-person/--approve/--reject/--force）
                  一律拦截并打印停鱼写库模板，绝不对活鱼放行
  browser [参数]   隔离浏览器审计查询（--days/--chat/--persona/--run/--limit）
  其它任意命令原样透传，如：fish.sh docker compose ps
EOF
    ;;
  *)                 remote "$PREFIX $CMD $* 2>&1" ;;
esac
