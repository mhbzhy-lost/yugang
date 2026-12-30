#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_FILE="$REPO_ROOT/ocr-server/main.swift"
BUILD_DIR="$REPO_ROOT/ocr-server/.build"
BIN_FILE="$BUILD_DIR/yugang-ocr"
VAR_DIR="$REPO_ROOT/var"
PID_FILE="$VAR_DIR/ocr-service.pid"
LOG_FILE="$VAR_DIR/ocr-service.log"
PLIST_PATH="$HOME/Library/LaunchAgents/com.yugang.ocr.plist"
PLIST_LABEL="com.yugang.ocr"

load_env() {
  if [[ -f "$REPO_ROOT/.env" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$REPO_ROOT/.env"
    set +a
  fi
}

cmd_build() {
  mkdir -p "$BUILD_DIR"
  echo "[ocr-service] compiling $SRC_FILE -> $BIN_FILE"
  swiftc -O \
    -framework Foundation \
    -framework Vision \
    -framework ImageIO \
    -framework CoreGraphics \
    "$SRC_FILE" -o "$BIN_FILE"
  echo "[ocr-service] build ok"
}

is_ocr_pid() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [[ "$cmd" == *"yugang-ocr"* ]]
}

cmd_start() {
  load_env
  if [[ ! -x "$BIN_FILE" ]]; then
    cmd_build
  fi
  if [[ -f "$PID_FILE" ]]; then
    local existing_pid
    existing_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if is_ocr_pid "$existing_pid"; then
      echo "[ocr-service] already running (pid $existing_pid)"
      return 0
    fi
    rm -f "$PID_FILE"
  fi
  mkdir -p "$VAR_DIR"
  local port="${OCR_PORT:-19345}"
  OCR_PORT="$port" OCR_TOKEN="${OCR_TOKEN:-}" nohup "$BIN_FILE" >>"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_FILE"
  sleep 0.5
  if ! is_ocr_pid "$pid"; then
    rm -f "$PID_FILE"
    echo "[ocr-service] failed to start; see $LOG_FILE" >&2
    exit 1
  fi
  echo "[ocr-service] started (pid $pid, 127.0.0.1:$port)"
}

cmd_stop() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if is_ocr_pid "$pid"; then
      kill "$pid" 2>/dev/null || true
      for _ in {1..20}; do
        is_ocr_pid "$pid" || break
        sleep 0.1
      done
      if is_ocr_pid "$pid"; then
        kill -9 "$pid" 2>/dev/null || true
      fi
      rm -f "$PID_FILE"
      echo "[ocr-service] stopped"
    else
      rm -f "$PID_FILE"
      echo "[ocr-service] stale pid ignored ($pid)"
    fi
  else
    echo "[ocr-service] not running"
  fi
}

cmd_status() {
  load_env
  local port="${OCR_PORT:-19345}"
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if is_ocr_pid "$pid"; then
      echo "[ocr-service] running (pid $pid, 127.0.0.1:$port)"
    else
      rm -f "$PID_FILE"
      echo "[ocr-service] stopped"
    fi
  else
    echo "[ocr-service] stopped"
  fi
  curl --noproxy '*' -sf "http://127.0.0.1:${port}/health" || true
  echo ""
}

cmd_health() {
  load_env
  local port="${OCR_PORT:-19345}"
  curl --noproxy '*' -sf "http://127.0.0.1:${port}/health"
  echo ""
}

cmd_smoke() {
  local image_path="${1:-}"
  if [[ ! -x "$BIN_FILE" ]]; then
    cmd_build
  fi

  _SMOKE_TMP_DIR="$(mktemp -d)"
  local tmp_dir="$_SMOKE_TMP_DIR"
  local smoke_token="smoke-token-$(date +%s)-$$"
  local port
  port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  _SMOKE_PID=""

  cleanup() {
    if [[ -n "${_SMOKE_PID:-}" ]] && kill -0 "$_SMOKE_PID" 2>/dev/null; then
      kill "$_SMOKE_PID" 2>/dev/null || true
      wait "$_SMOKE_PID" 2>/dev/null || true
    fi
    if [[ -n "${_SMOKE_TMP_DIR:-}" ]]; then
      rm -rf "$_SMOKE_TMP_DIR"
    fi
  }
  trap cleanup EXIT

  OCR_PORT="$port" OCR_TOKEN="$smoke_token" "$BIN_FILE" >"$tmp_dir/ocr.log" 2>&1 &
  _SMOKE_PID=$!

  local ready=0
  for _ in {1..30}; do
    if curl --noproxy '*' -sf "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.1
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "[smoke] server failed to become healthy" >&2
    cat "$tmp_dir/ocr.log" >&2 || true
    exit 1
  fi

  # Generate golden fixture images if no explicit image_path given
  local pure_png="$tmp_dir/pure.png"
  local mixed_png="$tmp_dir/mixed.png"
  if [[ -z "$image_path" ]]; then
    cat >"$tmp_dir/gen.swift" <<'SWIFT'
import AppKit
import CoreGraphics
import Foundation

func writeTextImage(path: String, withColorBlock: Bool) {
    let w = 900
    let h = withColorBlock ? 1000 : 620
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { exit(1) }

    ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
    let gfx = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = gfx

    let lines = [
        "系统架构设计评审会议纪要（2026年12月30日）",
        "第一项：宿主机原生 Vision 极速 OCR 服务仅监听本地回环地址。",
        "第二项：严格校验请求头长度与固定 Content-Length，拒绝分块传输。",
        "第三项：入站图片落盘后异步预热，静态表情包与动图直接标记跳过。",
        "第四项：群聊路由器基于结构化引用读取图内文字摘要，防止正文伪造。",
        "第五项：高置信纯文字截图免除 base64 内联，正文放在围栏内部。",
        "第六项：低置信度图片或包含人脸与彩色配图时，必须保留原图输入。",
        "第七项：主会话随时可以调用 look 工具回看原图，作为安全逃生阀。",
        "第八项：全部 OCR 异常、超时或未配置时静默降级，保证系统可用性。"
    ]
    let font = NSFont(name: "PingFang SC", size: 22) ?? NSFont.systemFont(ofSize: 22)
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: NSColor.black
    ]

    for (i, line) in lines.enumerated() {
        let y = CGFloat(h - 70 - i * 54)
        (line as NSString).draw(at: NSPoint(x: 42, y: y), withAttributes: attrs)
    }

    if withColorBlock {
        NSColor(calibratedRed: 0.92, green: 0.22, blue: 0.18, alpha: 1.0).setFill()
        NSBezierPath(rect: NSRect(x: 42, y: 60, width: 390, height: 320)).fill()
        NSColor(calibratedRed: 0.12, green: 0.56, blue: 0.95, alpha: 1.0).setFill()
        NSBezierPath(ovalIn: NSRect(x: 470, y: 60, width: 360, height: 320)).fill()
        NSColor(calibratedRed: 0.96, green: 0.80, blue: 0.12, alpha: 1.0).setFill()
        NSBezierPath(rect: NSRect(x: 240, y: 120, width: 280, height: 200)).fill()
    }

    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
    try! png.write(to: URL(fileURLWithPath: path))
}

let args = CommandLine.arguments
writeTextImage(path: args[1], withColorBlock: false)
writeTextImage(path: args[2], withColorBlock: true)
SWIFT
    swift "$tmp_dir/gen.swift" "$pure_png" "$mixed_png"
  fi

  python3 - "$port" "$smoke_token" "$image_path" "$pure_png" "$mixed_png" <<'PY'
import concurrent.futures
import json
import socket
import sys
import time
import urllib.error
import urllib.request

port = int(sys.argv[1])
token = sys.argv[2]
custom_img = sys.argv[3]
pure_png = sys.argv[4]
mixed_png = sys.argv[5]
base = f"http://127.0.0.1:{port}"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def raw_request(payload: bytes, delay_after_half: float = 0.0) -> str:
    s = socket.create_connection(("127.0.0.1", port), timeout=6)
    try:
        if delay_after_half > 0:
            s.sendall(payload)
            time.sleep(delay_after_half)
        else:
            s.sendall(payload)
        chunks = []
        while True:
            data = s.recv(4096)
            if not data:
                break
            chunks.append(data)
        return b"".join(chunks).decode("utf-8", errors="replace")
    finally:
        s.close()

def status_code(resp: str) -> int:
    first = resp.split("\r\n", 1)[0]
    parts = first.split(" ")
    return int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0

# 1. /health
with opener.open(f"{base}/health", timeout=3) as r:
    assert r.status == 200
    h = json.loads(r.read().decode())
    assert h.get("ok") is True and h.get("authConfigured") is True, h
print("[smoke] 1/5 health OK:", h)

# 2. 401 auth checks
for label, hdr in [("no token", {}), ("wrong token", {"Authorization": "Bearer wrong"})]:
    req = urllib.request.Request(f"{base}/ocr", data=b"abc", headers=hdr, method="POST")
    try:
        opener.open(req, timeout=3)
        raise AssertionError(f"expected 401 for {label}")
    except urllib.error.HTTPError as e:
        assert e.code == 401, f"{label}: got {e.code}"
print("[smoke] 2/5 auth 401 OK")

# 3. Raw TCP protocol boundary checks (411, 413, 408)
r411 = raw_request(b"POST /ocr HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n")
assert status_code(r411) == 411, f"expected 411, got {r411!r}"

big_hdr = b"X-Big: " + b"A" * 17000 + b"\r\n"
r413 = raw_request(b"POST /ocr HTTP/1.1\r\nHost: 127.0.0.1\r\n" + big_hdr + b"Content-Length: 1\r\n\r\n")
assert status_code(r413) == 413, f"expected 413, got {r413!r}"

r408 = raw_request(b"POST /ocr HTTP/1.1\r\nHost: 127.0.0.1\r\n", delay_after_half=2.4)
assert status_code(r408) == 408, f"expected 408, got {r408!r}"

# Slow drip header attack (1 byte every 0.25s > 2s total deadline) must still return 408
s_drip = socket.create_connection(("127.0.0.1", port), timeout=6)
try:
    drip_payload = b"POST /ocr HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: 1234567890"
    for b in drip_payload:
        try:
            s_drip.sendall(bytes([b]))
        except OSError:
            break
        time.sleep(0.25)
    drip_chunks = []
    while True:
        try:
            d = s_drip.recv(4096)
        except OSError:
            break
        if not d:
            break
        drip_chunks.append(d)
    r408_drip = b"".join(drip_chunks).decode("utf-8", errors="replace")
    assert status_code(r408_drip) == 408, f"expected 408 on slow drip, got {r408_drip!r}"
finally:
    s_drip.close()
print("[smoke] 3/5 boundary 411/413/408+slow-drip OK")

def call_ocr(path: str):
    with open(path, "rb") as f:
        data = f.read()
    req = urllib.request.Request(
        f"{base}/ocr",
        data=data,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(data)),
        },
        method="POST",
    )
    with opener.open(req, timeout=15) as r:
        assert r.status == 200
        return json.loads(r.read().decode())

# 4. Golden OCR checks
if custom_img:
    res = call_ocr(custom_img)
    print("[smoke] 4/5 custom image OCR:", json.dumps(res, ensure_ascii=False))
    stress_img = custom_img
else:
    pure = call_ocr(pure_png)
    mixed = call_ocr(mixed_png)
    print(f"[smoke] 4/5 pure: chars={pure['charCount']} lines={pure['lineCount']} faces={pure['faceCount']} conf={pure['meanConfidence']:.3f} visual={pure['nonTextVisualRatio']:.3f} cov={pure['textCoverage']:.3f} ms={pure['durationMs']}")
    print(f"[smoke] 4/5 mixed: chars={mixed['charCount']} lines={mixed['lineCount']} faces={mixed['faceCount']} conf={mixed['meanConfidence']:.3f} visual={mixed['nonTextVisualRatio']:.3f} cov={mixed['textCoverage']:.3f} ms={mixed['durationMs']}")
    assert pure["charCount"] >= 80, pure
    assert pure["lineCount"] >= 6, pure
    assert pure["faceCount"] == 0, pure
    assert pure["meanConfidence"] >= 0.72, pure
    assert pure["nonTextVisualRatio"] <= 0.18, pure
    assert mixed["nonTextVisualRatio"] > 0.18, mixed
    stress_img = pure_png

# 5. Concurrent load + /health latency < 200ms
with open(stress_img, "rb") as f:
    stress_bytes = f.read()

def hit_ocr(_):
    req = urllib.request.Request(
        f"{base}/ocr",
        data=stress_bytes,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(stress_bytes)),
        },
        method="POST",
    )
    try:
        with opener.open(req, timeout=15) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code

with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
    futs = [pool.submit(hit_ocr, i) for i in range(16)]
    time.sleep(0.05)
    t0 = time.monotonic()
    with opener.open(f"{base}/health", timeout=1) as hr:
        elapsed_ms = (time.monotonic() - t0) * 1000
        assert hr.status == 200
        assert elapsed_ms < 200, f"/health too slow under load: {elapsed_ms:.1f}ms"
    codes = [f.result() for f in futs]

assert all(c in (200, 429) for c in codes), codes
assert any(c == 200 for c in codes), codes
print(f"[smoke] 5/5 concurrent OK (health={elapsed_ms:.1f}ms, codes={sorted(set(codes))})")
PY
}

cmd_install_launchd() {
  if [[ ! -x "$BIN_FILE" ]]; then
    cmd_build
  fi
  mkdir -p "$(dirname "$PLIST_PATH")" "$VAR_DIR"
  cat >"$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>set -a; [ -f '${REPO_ROOT}/.env' ] &amp;&amp; source '${REPO_ROOT}/.env'; set +a; exec '${BIN_FILE}'</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
EOF
  launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  launchctl load "$PLIST_PATH"
  echo "[ocr-service] installed launchd plist: $PLIST_PATH"
}

cmd_uninstall_launchd() {
  if [[ -f "$PLIST_PATH" ]]; then
    launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
    rm -f "$PLIST_PATH"
    echo "[ocr-service] uninstalled launchd plist"
  else
    echo "[ocr-service] plist not found"
  fi
}

case "${1:-}" in
  build) cmd_build ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  health) cmd_health ;;
  smoke) shift; cmd_smoke "${1:-}" ;;
  --install-launchd) cmd_install_launchd ;;
  --uninstall-launchd) cmd_uninstall_launchd ;;
  *)
    echo "Usage: $0 {build|start|stop|status|health|smoke [image-path]|--install-launchd|--uninstall-launchd}" >&2
    exit 1
    ;;
esac
