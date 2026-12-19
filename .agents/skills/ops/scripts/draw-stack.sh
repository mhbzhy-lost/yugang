#!/bin/bash
# 远程管理 Native Ubuntu (ubuntu-5090d) 上的鱼缸画图共存栈：ComfyUI (NORMAL_VRAM + DynamicVRAM) + Magnitude (Qwen4)。
# 启动顺序硬约束：1) 清场所有占显存进程 -> 2) 启动并 1 步全分辨率预热 ComfyUI 占住 ~14-15 GB 真实峰值缓存池 -> 3) 再加载 Magnitude。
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
MAGNITUDE_MODEL="${DRAW_STACK_MAGNITUDE_MODEL:-local:export-q4_k_m:6ed055872c16}"
MAGNITUDE_VRAM_MAX="${DRAW_STACK_MAGNITUDE_VRAM_MAX:-15GiB}"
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
      ~/.magnitude/bin/magnitude memory show 2>&1 || true
      echo "=== SHIM (8895) ==="
      systemctl is-active magnitude-openai-shim.service 2>/dev/null || echo "shim=inactive"
      grep -E "^DEFAULT_MODEL" ~/magnitude_openai_shim.py 2>/dev/null || true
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

      echo '[2/3] Starting ComfyUI (NORMAL_VRAM, 16 GiB private CUDA floor) and running 1-step full-res (1248x1664 + 1.4x) VRAM warmup...'
      nohup env COMFY_VRAM_FLOOR_GB="${COMFY_VRAM_FLOOR_GB:-16}" ~/comfyui/.venv/bin/python ~/comfyui/ComfyUI/main.py --listen 0.0.0.0 --port 8188 > ~/comfyui/comfyui.log 2>&1 < /dev/null &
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
# 1-step Stage 1 (1248x1664) + 1.4x upscale + 1-step Stage 2a + VAEDecode:
# warms ComfyUI's PyTorch CUDA caching allocator to its true ~14-15 GB peak pool.
wf = {
  '1': {'class_type': 'UNETLoader', 'inputs': {'unet_name': os.environ['WARMUP_UNET'], 'weight_dtype': 'default'}},
  '2': {'class_type': 'CLIPLoader', 'inputs': {'clip_name': 'qwen_3_06b_base.safetensors', 'type': 'stable_diffusion', 'device': 'default'}},
  '3': {'class_type': 'VAELoader', 'inputs': {'vae_name': 'qwen_image_vae.safetensors'}},
  '4': {'class_type': 'CLIPTextEncode', 'inputs': {'text': '1girl', 'clip': ['2', 0]}},
  '5': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'bad', 'clip': ['2', 0]}},
  '6': {'class_type': 'EmptySD3LatentImage', 'inputs': {'width': 1248, 'height': 1664, 'batch_size': 1}},
  '7': {'class_type': 'KSampler', 'inputs': {'model': ['1', 0], 'positive': ['4', 0], 'negative': ['5', 0], 'latent_image': ['6', 0], 'seed': 1, 'steps': 1, 'cfg': 4.5, 'sampler_name': 'dpmpp_2m', 'scheduler': 'sgm_uniform', 'denoise': 1}},
  '8': {'class_type': 'VAEDecode', 'inputs': {'samples': ['7', 0], 'vae': ['3', 0]}},
  '90': {'class_type': 'UpscaleModelLoader', 'inputs': {'model_name': '4x-AnimeSharp.safetensors'}},
  '91': {'class_type': 'ImageUpscaleWithModel', 'inputs': {'upscale_model': ['90', 0], 'image': ['8', 0]}},
  '92': {'class_type': 'ImageScaleBy', 'inputs': {'image': ['91', 0], 'upscale_method': 'lanczos', 'scale_by': 0.35}},
  '70': {'class_type': 'VAEEncode', 'inputs': {'pixels': ['92', 0], 'vae': ['3', 0]}},
  '72': {'class_type': 'KSampler', 'inputs': {'model': ['1', 0], 'positive': ['4', 0], 'negative': ['5', 0], 'latent_image': ['70', 0], 'seed': 2, 'steps': 1, 'cfg': 3.0, 'sampler_name': 'dpmpp_2m', 'scheduler': 'sgm_uniform', 'denoise': 0.32}},
  '73': {'class_type': 'VAEDecode', 'inputs': {'samples': ['72', 0], 'vae': ['3', 0]}},
  '9': {'class_type': 'PreviewImage', 'inputs': {'images': ['73', 0]}},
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
            print('ComfyUI full-res 1-step warmup complete')
            break
    time.sleep(0.3)
PYEOF
      nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader

      echo '[3/3] Ensuring Magnitude serve, setting VRAM cap ($MAGNITUDE_VRAM_MAX), syncing shim (8895) & loading Q4 ($MAGNITUDE_MODEL)...'
      if ! ~/.magnitude/bin/magnitude status 2>&1 | grep -qE 'Runtime[[:space:]]+Ready'; then
        nohup env http_proxy=http://127.0.0.1:7897 https_proxy=http://127.0.0.1:7897 ~/.magnitude/bin/magnitude serve > /tmp/magnitude_serve.log 2>&1 < /dev/null &
        for i in \$(seq 1 20); do
          if ~/.magnitude/bin/magnitude status 2>&1 | grep -qE 'Runtime[[:space:]]+Ready'; then
            echo \"Magnitude ready (\${i}s)\"
            break
          fi
          sleep 1
        done
      fi
      ~/.magnitude/bin/magnitude memory set --vram-max '$MAGNITUDE_VRAM_MAX'
      SHIM_MODEL='$MAGNITUDE_MODEL' python3 - << 'PYSHIM'
import os, pathlib, re
p = pathlib.Path.home() / 'magnitude_openai_shim.py'
if p.exists():
    q = chr(34)
    txt = p.read_text(encoding='utf-8')
    pat = r'^DEFAULT_MODEL\s*=\s*' + q + r'[^' + q + r']*' + q
    rep = 'DEFAULT_MODEL = ' + q + os.environ['SHIM_MODEL'] + q
    new_txt, n = re.subn(pat, rep, txt, count=1, flags=re.M)
    if n == 1 and new_txt != txt:
        p.write_text(new_txt, encoding='utf-8')
        print('Synced shim DEFAULT_MODEL -> ' + os.environ['SHIM_MODEL'])
PYSHIM
      sudo systemctl restart magnitude-openai-shim.service 2>/dev/null || true
      ~/.magnitude/bin/magnitude models load '$MAGNITUDE_MODEL' 2>&1 || true
      echo 'Done (Magnitude loads asynchronously; run draw-stack.sh status in ~20s to confirm Ready).'
    "
    ;;

  help|--help|-h)
    cat <<'EOF'
用法：draw-stack.sh <start|status|stop>
  start   清场占显存进程 → 启动并 1 步全分辨率预热 ComfyUI (NORMAL_VRAM, 16 GiB 私有显存底线) → 设 Magnitude 显存上限 15GiB、同步 8895 shim 并加载 Q4 (Export Q4_K_M, 64K)
  status  查看 ubuntu-5090d 显存分布、ComfyUI、Magnitude 与 8895 shim 状态
  stop    卸载 Magnitude 模型并停止 ComfyUI，释放整卡显存
EOF
    ;;
  *)
    echo "未知子命令：$CMD（支持 start / status / stop）" >&2
    exit 2
    ;;
esac
