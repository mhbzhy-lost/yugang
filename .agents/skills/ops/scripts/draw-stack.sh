#!/bin/bash
# 远程管理 Native Ubuntu (ubuntu-5090d) 上的鱼缸画图共存栈：ComfyUI (--highvram) + Magnitude (Qwen4)。
# 启动顺序硬约束：1) 清场所有占显存进程 -> 2) 启动并 1 步预热 ComfyUI 占住 ~9.3 GB 真实权重 -> 3) 再加载 Magnitude。
# 若先开 Magnitude，它会看到 31 GB 空卡直接吃满 30.4 GB，导致 ComfyUI 首图 OOM。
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

CONNECT="$(find_connect)" || { echo "找不到 home-connect 的 connect.sh（可设置 HOME_CONNECT）" >&2; exit 1; }
MAGNITUDE_MODEL="${DRAW_STACK_MAGNITUDE_MODEL:-local:qwen4-35b-a3b-heretic-q6_k:b639caf9a4f9}"
WARMUP_UNET="${DRAW_STACK_WARMUP_UNET:-DeltaMix 3.8B V8.safetensors}"

run_linux() {
  "$CONNECT" linux sh "$1"
}

CMD="${1:-status}"
case "$CMD" in
  status)
    run_linux '
      echo "=== GPU MEMORY ==="
      nvidia-smi --query-gpu=memory.used,memory.free,memory.total --format=csv,noheader
      nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader || true
      echo "=== COMFYUI (8188) ==="
      curl -sS -m 5 http://127.0.0.1:8188/system_stats | head -c 180 || echo "comfyui=down"
      echo ""
      echo "=== MAGNITUDE ==="
      ~/.magnitude/bin/magnitude status 2>&1 | head -n 7 || echo "magnitude=down"
      echo "=== SHIM (8895) ==="
      systemctl is-active magnitude-openai-shim.service 2>/dev/null || echo "shim=inactive"
    '
    ;;

  stop)
    run_linux '
      set -e
      ~/.magnitude/bin/magnitude models stop 2>&1 || true
      PIDS=$(ps -eo pid,comm,args | awk "$2==\"python\" && index(\$0, \"ComfyUI/main.py\")>0 {print \$1}")
      if [ -n "$PIDS" ]; then kill $PIDS 2>/dev/null || true; sleep 2; fi
      GPU_PIDS=$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null | awk "NF{print \$1}" | sort -u)
      for p in $GPU_PIDS; do
        COMM=$(ps -p "$p" -o comm= 2>/dev/null || true)
        case "$COMM" in
          magnitude-infer|llama-server|python|python3) kill "$p" 2>/dev/null || true ;;
        esac
      done
      sleep 2
      nvidia-smi --query-gpu=memory.used,memory.free,memory.total --format=csv,noheader
    '
    ;;

  start)
    run_linux "
      set -e
      echo '[1/3] Clearing GPU compute processes...'
      ~/.magnitude/bin/magnitude models stop 2>&1 || true
      COMFY_PIDS=\$(ps -eo pid,comm,args | awk '\$2==\"python\" && index(\$0, \"ComfyUI/main.py\")>0 {print \$1}')
      if [ -n \"\$COMFY_PIDS\" ]; then kill \$COMFY_PIDS 2>/dev/null || true; sleep 2; fi
      GPU_PIDS=\$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null | awk 'NF{print \$1}' | sort -u)
      for p in \$GPU_PIDS; do
        COMM=\$(ps -p \"\$p\" -o comm= 2>/dev/null || true)
        case \"\$COMM\" in
          llama-server|python|python3) kill \"\$p\" 2>/dev/null || true ;;
        esac
      done
      sleep 2
      nvidia-smi --query-gpu=memory.used,memory.free,memory.total --format=csv,noheader

      echo '[2/3] Starting ComfyUI (--highvram) and running 1-step VRAM warmup...'
      nohup ~/comfyui/.venv/bin/python ~/comfyui/ComfyUI/main.py --listen 0.0.0.0 --port 8188 --highvram > ~/comfyui/comfyui.log 2>&1 &
      echo \$! > ~/comfyui/comfyui.pid
      for i in \$(seq 1 30); do
        if curl -s http://127.0.0.1:8188/system_stats | grep -q comfyui_version; then
          echo \"ComfyUI ready (\${i}s)\"
          break
        fi
        sleep 1
      done

      WARMUP_UNET='$WARMUP_UNET' python3 - << 'PYEOF'
import json, os, time, urllib.request
wf = {
  '1': {'class_type': 'UNETLoader', 'inputs': {'unet_name': os.environ['WARMUP_UNET'], 'weight_dtype': 'default'}},
  '2': {'class_type': 'CLIPLoader', 'inputs': {'clip_name': 'qwen_3_06b_base.safetensors', 'type': 'stable_diffusion', 'device': 'default'}},
  '3': {'class_type': 'VAELoader', 'inputs': {'vae_name': 'qwen_image_vae.safetensors'}},
  '4': {'class_type': 'CLIPTextEncode', 'inputs': {'text': '1girl', 'clip': ['2', 0]}},
  '5': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'bad', 'clip': ['2', 0]}},
  '6': {'class_type': 'EmptySD3LatentImage', 'inputs': {'width': 512, 'height': 512, 'batch_size': 1}},
  '7': {'class_type': 'KSampler', 'inputs': {'model': ['1', 0], 'positive': ['4', 0], 'negative': ['5', 0], 'latent_image': ['6', 0], 'seed': 1, 'steps': 1, 'cfg': 4.5, 'sampler_name': 'dpmpp_2m', 'scheduler': 'sgm_uniform', 'denoise': 1}},
  '8': {'class_type': 'VAEDecode', 'inputs': {'samples': ['7', 0], 'vae': ['3', 0]}},
  '9': {'class_type': 'PreviewImage', 'inputs': {'images': ['8', 0]}},
}
req = urllib.request.Request('http://127.0.0.1:8188/prompt', data=json.dumps({'prompt': wf}).encode(), headers={'Content-Type': 'application/json'})
pid = json.loads(urllib.request.urlopen(req, timeout=30).read().decode())['prompt_id']
while True:
    h = json.loads(urllib.request.urlopen(f'http://127.0.0.1:8188/history/{pid}', timeout=10).read().decode())
    if pid in h:
        st = h[pid].get('status', {})
        if st.get('status_str') == 'error':
            raise RuntimeError(json.dumps(st)[:400])
        if st.get('completed'):
            print('ComfyUI 1-step warmup complete')
            break
    time.sleep(0.3)
PYEOF
      nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader

      echo '[3/3] Ensuring Magnitude serve + shim (8895) and loading $MAGNITUDE_MODEL...'
      if ! ~/.magnitude/bin/magnitude status >/dev/null 2>&1; then
        nohup env http_proxy=http://127.0.0.1:7897 https_proxy=http://127.0.0.1:7897 ~/.magnitude/bin/magnitude serve > /tmp/magnitude_serve.log 2>&1 &
        sleep 5
      fi
      sudo systemctl start magnitude-openai-shim.service 2>/dev/null || true
      ~/.magnitude/bin/magnitude models load '$MAGNITUDE_MODEL' 2>&1 || true
      echo 'Done (Magnitude loads asynchronously; run draw-stack.sh status in ~20s to confirm Ready).'
    "
    ;;

  help|--help|-h)
    cat <<'EOF'
用法：draw-stack.sh <start|status|stop>
  start   清场占显存进程 → 启动并 1 步预热 ComfyUI (--highvram) 占住 ~9.3GB → 再加载 Magnitude (Qwen4)
  status  查看 ubuntu-5090d 显存分布、ComfyUI、Magnitude 与 8895 shim 状态
  stop    卸载 Magnitude 模型并停止 ComfyUI，释放整卡显存
EOF
    ;;
  *)
    echo "未知子命令：$CMD（支持 start / status / stop）" >&2
    exit 2
    ;;
esac
