#!/usr/bin/env bash
# macOS native QQ (NapCat) 定时/手动重启恢复脚本（鱼内置 OneBot WS 自动重连，默认不重启鱼容器）。
#
# 用法：
#   bash scripts/qq-restart.sh                     # 立即重启 QQ + 等 3001 就绪
#   bash scripts/qq-restart.sh --restart-fish      # 重启 QQ 后顺带重启 fish 容器（手动兜底）
#   bash scripts/qq-restart.sh --scheduled         # 供 launchd 每日 05:00 调用：距上次成功重启 <44h 自动跳过（稳定每 48 小时执行一次）
#   bash scripts/qq-restart.sh --install-launchd   # 在当前 macOS 用户下安装/更新每日 05:00 的 LaunchAgent（com.yugang.qq-restart）
#   bash scripts/qq-restart.sh --uninstall-launchd # 卸载 com.yugang.qq-restart LaunchAgent
#
# 可选环境变量覆盖：
#   QQ_LAUNCHD_LABEL      默认 com.yugang.qq-native
#   SCHED_LAUNCHD_LABEL   默认 com.yugang.qq-restart
#   ONEBOT_WS_PORT        默认 3001
#   FISH_SERVICE          默认 fish（仅传 --restart-fish 时生效）
#   MIN_INTERVAL_HOURS    默认 44（配合每日 05:00 触发实现无漂移每 48 小时重启）
#   WS_WAIT_SECONDS       默认 60
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${YUGANG_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
DATA_HOME="${YUGANG_HOME:-$REPO_ROOT/var}"
STAMP_FILE="$DATA_HOME/qq-restart.stamp"
LOG_FILE="$DATA_HOME/qq-restart.log"

UID_NUM="$(id -u)"
QQ_LABEL="${QQ_LAUNCHD_LABEL:-com.yugang.qq-native}"
SCHED_LABEL="${SCHED_LAUNCHD_LABEL:-com.yugang.qq-restart}"
PLIST_PATH="$HOME/Library/LaunchAgents/${SCHED_LABEL}.plist"
WS_PORT="${ONEBOT_WS_PORT:-3001}"
FISH_SERVICE="${FISH_SERVICE:-fish}"
RESTART_FISH=0
MIN_INTERVAL_HOURS="${MIN_INTERVAL_HOURS:-44}"
WS_WAIT_SECONDS="${WS_WAIT_SECONDS:-60}"

log() {
  printf '[%s] [qq-restart] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

install_launchd() {
  mkdir -p "$HOME/Library/LaunchAgents" "$DATA_HOME"
  local script_abs="$REPO_ROOT/scripts/qq-restart.sh"
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SCHED_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${script_abs}</string>
    <string>--scheduled</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}</string>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>5</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
EOF
  /usr/bin/plutil -lint "$PLIST_PATH" >/dev/null
  launchctl bootout "gui/${UID_NUM}/${SCHED_LABEL}" 2>/dev/null || true
  launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
  log "installed LaunchAgent gui/${UID_NUM}/${SCHED_LABEL} (daily 05:00, >=${MIN_INTERVAL_HOURS}h guard => every 48h)"
  launchctl print "gui/${UID_NUM}/${SCHED_LABEL}" | grep -E "state =|path =|program =|Hour|Minute" || true
}

uninstall_launchd() {
  launchctl bootout "gui/${UID_NUM}/${SCHED_LABEL}" 2>/dev/null || true
  rm -f "$PLIST_PATH"
  log "uninstalled LaunchAgent gui/${UID_NUM}/${SCHED_LABEL}"
}

should_skip_scheduled() {
  if [[ ! -f "$STAMP_FILE" ]]; then
    return 1
  fi
  local last_ts now_ts elapsed min_sec
  last_ts="$(tr -dc '0-9' < "$STAMP_FILE" || true)"
  if [[ -z "$last_ts" ]]; then
    return 1
  fi
  now_ts="$(date +%s)"
  elapsed=$((now_ts - last_ts))
  min_sec=$((MIN_INTERVAL_HOURS * 3600))
  if (( elapsed < min_sec )); then
    log "skip scheduled restart: last restart was $((elapsed / 3600))h ago (< ${MIN_INTERVAL_HOURS}h)"
    return 0
  fi
  return 1
}

do_restart() {
  mkdir -p "$DATA_HOME"
  log "kickstarting gui/${UID_NUM}/${QQ_LABEL}..."
  launchctl kickstart -k "gui/${UID_NUM}/${QQ_LABEL}"

  local waited=0
  local ready=0
  while (( waited < WS_WAIT_SECONDS )); do
    sleep 2
    waited=$((waited + 2))
    if nc -z 127.0.0.1 "$WS_PORT" 2>/dev/null; then
      ready=1
      log "OneBot WS 127.0.0.1:${WS_PORT} ready after ${waited}s"
      break
    fi
  done

  if (( ready == 0 )); then
    log "WARN: 127.0.0.1:${WS_PORT} not listening after ${WS_WAIT_SECONDS}s (QQ login may require manual QR scan)"
    return 1
  fi

  if (( RESTART_FISH == 1 )) && [[ -n "$FISH_SERVICE" ]]; then
    log "restarting docker compose service '${FISH_SERVICE}' to reconnect OneBot WS..."
    (cd "$REPO_ROOT" && docker compose restart "$FISH_SERVICE")
    log "docker compose service '${FISH_SERVICE}' restarted"
  fi

  date +%s > "$STAMP_FILE"
  log "restart complete (fish will auto-reconnect WS within 30s); stamp updated at $STAMP_FILE"
}

MODE="force"
for arg in "$@"; do
  case "$arg" in
    --install-launchd)   MODE="install" ;;
    --uninstall-launchd) MODE="uninstall" ;;
    --scheduled)         MODE="scheduled" ;;
    --force)             MODE="force" ;;
    --restart-fish)      RESTART_FISH=1 ;;
    *)
      echo "Usage: $0 [--force|--scheduled|--install-launchd|--uninstall-launchd] [--restart-fish]" >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  install)
    install_launchd
    ;;
  uninstall)
    uninstall_launchd
    ;;
  scheduled)
    if should_skip_scheduled; then
      exit 0
    fi
    do_restart
    ;;
  force)
    do_restart
    ;;
esac
