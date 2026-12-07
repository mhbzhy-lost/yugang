#!/usr/bin/env bash
# 等价可重入的 ComfyUI 一键安装、启停与验收脚本入口。
# 锁清单：scripts/comfyui/manifest.json；自研节点与补丁由独立仓 mhbzhy-lost/yugang-comfyui-nodes 提供。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST_FILE="${SCRIPT_DIR}/manifest.json"
MANIFEST_TOOL="${SCRIPT_DIR}/lib/manifest_tool.py"

unset PYTHONPATH
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=10}"

usage() {
  cat <<'EOF'
Usage: setup.sh <subcommand> [options]

Subcommands:
  install   Idempotently install/sync ComfyUI, custom nodes, yugang nodes/patches, venv, and extra_model_paths.yaml
  start     Start ComfyUI with lossless flags (--highvram, no --fast / --use-sage-attention) and run online verify
  stop      Gracefully stop ComfyUI managed under --root (supports --wait-idle)
  restart   Stop and start ComfyUI under --root
  verify    Run offline and/or online verification against manifest.json

Common options:
  --root <dir>                 Installation root (default: $HOME/comfyui)
  --proxy <url>                HTTP/HTTPS proxy URL for git/uv/curl (auto-adds localhost to NO_PROXY)
  --models-dir <dir>           Existing models root to map into extra_model_paths.yaml (repeatable)
  --model-path <key>=<dir>     Explicit model key leaf path mapping (repeatable, e.g. model_patches=/path)
  --listen <addr>              Bind host for start (default: 0.0.0.0)
  --port <num>                 Bind port for start/verify (default: 8188)
  --url <url>                  Target URL for verify (default: http://127.0.0.1:<port>)
  --tags-dir <dir>             Path to yugang src/tools/tags for LoRA inventory check in verify
  --extra-args "<args>"        Extra ComfyUI launch flags (forbidden flags are rejected)
  --force-deps                 Force reinstall Python dependencies even if fingerprint matches
  --re-resolve                 Ignore requirements.lock.txt and re-resolve from requirements.txt
  --skip-optional              Skip optional custom nodes (e.g. autocomplete+++)
  --allow-running              Allow install while ComfyUI under --root is running
  --allow-missing-models       Treat missing model files as warning in verify
  --offline                    Only run offline checks in verify
  --wait-idle                  Wait for ComfyUI queue to drain before stop/restart
  --dry-run                    Print planned actions for install without mutating disk or calling network tools
  -h, --help                   Show this help
EOF
}

log() {
  printf '[comfyui-setup] %s\n' "$*"
}

die() {
  printf '[comfyui-setup] ERROR: %s\n' "$*" >&2
  exit 1
}

configure_proxy() {
  local proxy_url="$1"
  if [[ -z "${proxy_url}" ]]; then
    return 0
  fi
  export http_proxy="${proxy_url}"
  export https_proxy="${proxy_url}"
  export HTTP_PROXY="${proxy_url}"
  export HTTPS_PROXY="${proxy_url}"
  local cur="${NO_PROXY:-${no_proxy:-}}"
  local item
  for item in 127.0.0.1 localhost ::1; do
    case ",${cur}," in
      *",${item},"*) ;;
      *) cur="${cur:+${cur},}${item}" ;;
    esac
  done
  export NO_PROXY="${cur}"
  export no_proxy="${cur}"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

find_uv() {
  if command -v uv >/dev/null 2>&1; then
    command -v uv
    return 0
  fi
  if [[ -x "${HOME}/.local/bin/uv" ]]; then
    printf '%s\n' "${HOME}/.local/bin/uv"
    return 0
  fi
  return 1
}

ensure_uv() {
  local want_ver="$1"
  local bin=""
  if bin="$(find_uv)"; then
    printf '%s\n' "${bin}"
    return 0
  fi
  log "uv not found; installing uv ${want_ver} into ~/.local/bin ..."
  curl -LsSf "https://astral.sh/uv/${want_ver}/install.sh" | sh
  if bin="$(find_uv)"; then
    printf '%s\n' "${bin}"
    return 0
  fi
  die "uv installation completed but binary not found in PATH or ~/.local/bin/uv"
}

is_valid_git_repo() {
  local dir="$1"
  [[ -d "${dir}/.git" ]] && git -C "${dir}" rev-parse --verify HEAD >/dev/null 2>&1
}

# 幂等同步单个 git 仓库到精确 40 位 SHA。
# 参数：$1=repo_url  $2=dest_dir  $3=sha  $4=optional_patch_script_path
sync_git_repo() {
  local url="$1"
  local dest="$2"
  local sha="$3"
  local patch_script="${4:-}"

  mkdir -p "$(dirname "${dest}")"

  if [[ -e "${dest}" ]] && ! is_valid_git_repo "${dest}"; then
    log "Removing incomplete clone at ${dest}"
    rm -rf "${dest}"
  fi

  if [[ ! -d "${dest}" ]]; then
    local tmp_dir="${dest}.tmp-clone-$$"
    rm -rf "${tmp_dir}"
    log "Cloning ${url} -> ${dest}"
    if ! git clone "${url}" "${tmp_dir}"; then
      rm -rf "${tmp_dir}"
      return 1
    fi
    if ! git -C "${tmp_dir}" checkout --detach "${sha}"; then
      git -C "${tmp_dir}" fetch --all --tags
      git -C "${tmp_dir}" checkout --detach "${sha}"
    fi
    mv "${tmp_dir}" "${dest}"
  else
    local cur_url=""
    cur_url="$(git -C "${dest}" remote get-url origin 2>/dev/null || true)"
    if [[ "${cur_url}" != "${url}" ]]; then
      log "Updating origin URL for ${dest}: ${cur_url} -> ${url}"
      git -C "${dest}" remote set-url origin "${url}"
    fi

    local cur_sha=""
    cur_sha="$(git -C "${dest}" rev-parse HEAD)"

    if [[ -n "${patch_script}" ]]; then
      if [[ "${cur_sha}" == "${sha}" ]] && python3 "${patch_script}" "${dest}" --check >/dev/null 2>&1; then
        log "Already synced & patched: ${dest} @ ${sha:0:8}"
        return 0
      fi
      log "Resetting patched repo ${dest} to ${sha:0:8} before re-applying patch"
      if ! git -C "${dest}" cat-file -e "${sha}^{commit}" 2>/dev/null; then
        git -C "${dest}" fetch --all --tags
      fi
      git -C "${dest}" reset --hard "${sha}"
      git -C "${dest}" clean -fd
    else
      # 仅检查已跟踪文件是否脏改，忽略 ComfyUI 运行期产生的 untracked 文件
      if ! git -C "${dest}" diff --quiet HEAD; then
        die "Refusing to overwrite dirty tracked files in ${dest} (commit or clean manually)"
      fi
      if [[ "${cur_sha}" == "${sha}" ]]; then
        log "Already synced: ${dest} @ ${sha:0:8}"
        return 0
      fi
      if ! git -C "${dest}" cat-file -e "${sha}^{commit}" 2>/dev/null; then
        git -C "${dest}" fetch --all --tags
      fi
      git -C "${dest}" checkout --detach "${sha}"
    fi
  fi

  if [[ -n "${patch_script}" ]]; then
    log "Applying patch ${patch_script} to ${dest}"
    python3 "${patch_script}" "${dest}"
  fi
}

sync_yugang_nodes_repo() {
  local ssh_url="$1"
  local https_url="$2"
  local dest="$3"
  local sha="$4"
  local override="${YUGANG_NODES_REPO:-}"
  if [[ -n "${override}" ]]; then
    sync_git_repo "${override}" "${dest}" "${sha}"
    return 0
  fi
  if sync_git_repo "${ssh_url}" "${dest}" "${sha}"; then
    return 0
  fi
  log "SSH sync failed for yugang-comfyui-nodes, trying HTTPS fallback: ${https_url}"
  sync_git_repo "${https_url}" "${dest}" "${sha}"
}

copy_yugang_node_dir() {
  local src_dir="$1"
  local dst_dir="$2"
  if [[ ! -d "${src_dir}" ]]; then
    die "Missing yugang node source directory: ${src_dir}"
  fi
  local parent
  parent="$(dirname "${dst_dir}")"
  local base
  base="$(basename "${dst_dir}")"
  local tmp_dst="${parent}/.tmp-${base}-$$"
  rm -rf "${tmp_dst}"
  cp -a "${src_dir}" "${tmp_dst}"
  find "${tmp_dst}" -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true
  if [[ -L "${dst_dir}" || -e "${dst_dir}" ]]; then
    rm -rf "${dst_dir}"
  fi
  mv "${tmp_dst}" "${dst_dir}"
  if [[ -L "${dst_dir}" ]]; then
    die "yugang node destination must not be a symlink: ${dst_dir}"
  fi
}

is_root_comfy_running() {
  local root="$1"
  local pid_file="${root}/comfyui.pid"
  if [[ ! -f "${pid_file}" ]]; then
    return 1
  fi
  local pid
  pid="$(cat "${pid_file}" 2>/dev/null || true)"
  if [[ -z "${pid}" ]] || ! kill -0 "${pid}" 2>/dev/null; then
    return 1
  fi
  if [[ -r "/proc/${pid}/cmdline" ]]; then
    if tr '\0' ' ' < "/proc/${pid}/cmdline" | grep -Fq "${root}/ComfyUI/main.py"; then
      return 0
    fi
    return 1
  fi
  return 0
}

is_port_busy() {
  local port="$1"
  python3 - "$port" <<'PY'
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(0.5)
try:
    busy = (s.connect_ex(("127.0.0.1", port)) == 0)
finally:
    s.close()
sys.exit(0 if busy else 1)
PY
}

ensure_venv() {
  local uv_bin="$1"
  local root="$2"
  local py_ver="$3"
  local venv_dir="${root}/.venv"
  local vpy="${venv_dir}/bin/python"

  if [[ -x "${vpy}" ]]; then
    local cur_ver
    cur_ver="$("${vpy}" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || true)"
    if [[ "${cur_ver}" == "${py_ver}" ]]; then
      log "Reusing existing Python ${cur_ver} venv at ${venv_dir}"
      return 0
    fi
    log "Recreating venv (found Python '${cur_ver}', expected '${py_ver}')"
    "${uv_bin}" venv --clear --python "${py_ver}" "${venv_dir}"
    return 0
  fi
  log "Creating Python ${py_ver} venv at ${venv_dir}"
  "${uv_bin}" venv --python "${py_ver}" "${venv_dir}"
}

install_python_deps() {
  local uv_bin="$1"
  local root="$2"
  local pytorch_index="$3"
  local pytorch_pkgs="$4"
  local sam2_repo="$5"
  local sam2_sha="$6"
  local opencv_pref="$7"
  local no_build_iso="$8"
  local lock_rel="$9"
  local force_deps="${10}"
  local re_resolve="${11}"
  local skip_optional="${12}"

  local vpy="${root}/.venv/bin/python"
  local lock_path=""
  if [[ -n "${lock_rel}" && -f "${SCRIPT_DIR}/${lock_rel}" && "${re_resolve}" != "1" ]]; then
    lock_path="${SCRIPT_DIR}/${lock_rel}"
  fi

  local fp_args=(--manifest "${MANIFEST_FILE}" --root "${root}")
  [[ -n "${lock_path}" ]] && fp_args+=(--lock-file "${lock_path}")
  [[ "${skip_optional}" == "1" ]] && fp_args+=(--skip-optional)
  local want_fp
  want_fp="$(python3 "${MANIFEST_TOOL}" fingerprint "${fp_args[@]}")"
  local stamp_file="${root}/.install-stamp.json"

  if [[ "${force_deps}" != "1" && -f "${stamp_file}" ]]; then
    local cur_fp=""
    cur_fp="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("fingerprint",""))' "${stamp_file}" 2>/dev/null || true)"
    if [[ "${cur_fp}" == "${want_fp}" ]]; then
      if "${vpy}" -c 'import torch, cv2; assert torch.__version__.endswith("+cu130")' >/dev/null 2>&1; then
        log "Python dependencies fingerprint matched (${want_fp:0:12}); skipping install"
        return 0
      fi
    fi
  fi

  if [[ -n "${lock_path}" ]]; then
    if ! "${vpy}" -c 'import torch, setuptools' >/dev/null 2>&1; then
      log "Pre-installing PyTorch cu130 suite before --no-build-isolation sync"
      # shellcheck disable=SC2086
      "${uv_bin}" pip install \
        --python "${vpy}" \
        --index-url "${pytorch_index}" \
        --extra-index-url https://pypi.org/simple \
        --index-strategy unsafe-best-match \
        ${pytorch_pkgs}
    fi
    log "Syncing locked Python dependencies via uv pip sync (${lock_path})"
    SAM2_BUILD_CUDA=0 "${uv_bin}" pip sync \
      --python "${vpy}" \
      --index-url "${pytorch_index}" \
      --extra-index-url https://pypi.org/simple \
      --index-strategy unsafe-best-match \
      --no-build-isolation \
      "${lock_path}"
    local cv_ver
    cv_ver="$(grep -E "^${opencv_pref}==" "${lock_path}" | head -n 1 || true)"
    if [[ -n "${cv_ver}" ]]; then
      "${uv_bin}" pip install --python "${vpy}" --no-deps --reinstall-package "${opencv_pref}" "${cv_ver}"
    fi
  else
    log "Installing PyTorch cu130 suite into ${root}/.venv"
    # shellcheck disable=SC2086
    "${uv_bin}" pip install \
      --python "${vpy}" \
      --index-url "${pytorch_index}" \
      --extra-index-url https://pypi.org/simple \
      --index-strategy unsafe-best-match \
      ${pytorch_pkgs}

    # 构建一次性解析所需的合并 requirements 与 constraints（钉死 torch cu130 与 sam2 SHA）
    local tmp_dir="${root}/.tmp-pip-$$"
    mkdir -p "${tmp_dir}"

    local constraints="${tmp_dir}/constraints.txt"
    : > "${constraints}"
    local pkg
    for pkg in ${pytorch_pkgs}; do
      printf '%s\n' "${pkg}" >> "${constraints}"
    done

    local merged_req="${tmp_dir}/merged-requirements.txt"
    : > "${merged_req}"
    local req_files=("${root}/ComfyUI/requirements.txt")
    local d
    for d in "${root}/ComfyUI/custom_nodes"/*; do
      if [[ -d "${d}" && -f "${d}/requirements.txt" ]]; then
        req_files+=("${d}/requirements.txt")
      fi
    done

    python3 - "${sam2_repo}" "${sam2_sha}" "${merged_req}" "${req_files[@]}" <<'PY'
import sys
from pathlib import Path
sam2_repo, sam2_sha, out_file = sys.argv[1], sys.argv[2], Path(sys.argv[3])
req_paths = [Path(p) for p in sys.argv[4:]]
lines = []
for rp in req_paths:
    for raw in rp.read_text(encoding="utf-8").splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        if "github.com/facebookresearch/sam2" in s:
            lines.append(f"sam-2 @ git+{sam2_repo}@{sam2_sha}")
            continue
        lines.append(s)
out_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

    log "Resolving and installing all ComfyUI + custom_node requirements in one pass"
    SAM2_BUILD_CUDA=0 "${uv_bin}" pip install \
      --python "${vpy}" \
      --index-url "${pytorch_index}" \
      --extra-index-url https://pypi.org/simple \
      --index-strategy unsafe-best-match \
      --constraint "${constraints}" \
      --no-build-isolation-package "${no_build_iso}" \
      -r "${merged_req}"

    log "Reinstalling ${opencv_pref} cleanly to avoid cv2 file clobbering"
    "${uv_bin}" pip install \
      --python "${vpy}" \
      --reinstall-package "${opencv_pref}" \
      --constraint "${constraints}" \
      "${opencv_pref}"
    rm -rf "${tmp_dir}"
  fi

  log "Checking dependency consistency (uv pip check) & cv2/torch/comfy_kitchen"
  "${uv_bin}" pip check --python "${vpy}"
  "${vpy}" -c 'import cv2, torch; assert torch.__version__ == "2.11.0+cu130", torch.__version__'
  (cd "${root}/ComfyUI" && PYTHONPATH="${root}/ComfyUI" "${vpy}" "${MANIFEST_TOOL}" check-kitchen-cuda)

  python3 - "${stamp_file}" "${want_fp}" <<'PY'
import json, sys, time
from pathlib import Path
Path(sys.argv[1]).write_text(
    json.dumps({"fingerprint": sys.argv[2], "updatedAt": int(time.time())}, indent=2) + "\n",
    encoding="utf-8",
)
PY
}

cmd_install() {
  local root="${HOME}/comfyui"
  local proxy=""
  local force_deps="0"
  local re_resolve="0"
  local skip_optional="0"
  local allow_running="0"
  local dry_run="0"
  local models_dirs=()
  local model_paths=()

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --root) root="$2"; shift 2 ;;
      --proxy) proxy="$2"; shift 2 ;;
      --models-dir) models_dirs+=("$2"); shift 2 ;;
      --model-path) model_paths+=("$2"); shift 2 ;;
      --force-deps) force_deps="1"; shift ;;
      --re-resolve) re_resolve="1"; shift ;;
      --skip-optional) skip_optional="1"; shift ;;
      --allow-running) allow_running="1"; shift ;;
      --dry-run) dry_run="1"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown install option: $1" ;;
    esac
  done

  local meta
  meta="$(python3 "${MANIFEST_TOOL}" dump-plan --manifest "${MANIFEST_FILE}" --kind meta)"
  local py_ver uv_ver pt_idx pt_pkgs comfy_repo comfy_sha yn_ssh yn_https yn_sha yn_dirs
  local def_listen def_port def_args sam2_repo sam2_sha opencv_pref no_build_iso lock_rel
  IFS='|' read -r py_ver uv_ver pt_idx pt_pkgs comfy_repo comfy_sha yn_ssh yn_https yn_sha yn_dirs \
    def_listen def_port def_args sam2_repo sam2_sha opencv_pref no_build_iso lock_rel <<< "${meta}"

  if [[ "${dry_run}" == "1" ]]; then
    log "[dry-run] root=${root}"
    log "[dry-run] python=${py_ver}, uv=${uv_ver}, pytorch=${pt_pkgs} (${pt_idx})"
    log "[dry-run] comfyui=${comfy_repo}@${comfy_sha}"
    log "[dry-run] yugangNodes=${yn_ssh}@${yn_sha} dirs=(${yn_dirs})"
    log "[dry-run] launch=--listen ${def_listen} --port ${def_port} ${def_args}"
    log "[dry-run] customNodes:"
    python3 "${MANIFEST_TOOL}" dump-plan --manifest "${MANIFEST_FILE}" --kind nodes | while IFS='|' read -r n_name n_repo n_sha n_req n_patch n_opt; do
      [[ "${skip_optional}" == "1" && "${n_opt}" == "1" ]] && continue
      log "[dry-run]   - ${n_name} @ ${n_sha} (patch=${n_patch:-none}, optional=${n_opt})"
    done
    return 0
  fi

  configure_proxy "${proxy}"

  if [[ "${allow_running}" != "1" ]] && is_root_comfy_running "${root}"; then
    die "ComfyUI under ${root} is currently running; stop it first or pass --allow-running"
  fi

  mkdir -p "${root}/logs"
  local uv_bin
  uv_bin="$(ensure_uv "${uv_ver}")"

  # 1. 先同步独立自研节点与补丁仓库（供后续补丁插件校验/打补丁）
  sync_yugang_nodes_repo "${yn_ssh}" "${yn_https}" "${root}/.yugang-nodes" "${yn_sha}"

  # 2. 同步 ComfyUI 主体
  sync_git_repo "${comfy_repo}" "${root}/ComfyUI" "${comfy_sha}"

  # 3. 同步外部 custom_nodes（按 name 建目录；带 patchedBy 的用系统 python3 校验/打补丁）
  mkdir -p "${root}/ComfyUI/custom_nodes"
  while IFS='|' read -r n_name n_repo n_sha n_req n_patch n_opt; do
    if [[ "${skip_optional}" == "1" && "${n_opt}" == "1" ]]; then
      log "Skipping optional node: ${n_name}"
      continue
    fi
    local patch_abs=""
    if [[ -n "${n_patch}" ]]; then
      patch_abs="${root}/.yugang-nodes/${n_patch}"
    fi
    sync_git_repo "${n_repo}" "${root}/ComfyUI/custom_nodes/${n_name}" "${n_sha}" "${patch_abs}"
  done < <(python3 "${MANIFEST_TOOL}" dump-plan --manifest "${MANIFEST_FILE}" --kind nodes)

  # 4. 实体原子拷贝自研节点（严禁软链，保证 rs_runtime.py 的 parent.parent 寻址）
  local yd
  for yd in ${yn_dirs}; do
    log "Syncing yugang custom node (real copy): ${yd}"
    copy_yugang_node_dir "${root}/.yugang-nodes/nodes/${yd}" "${root}/ComfyUI/custom_nodes/${yd}"
  done

  # 5. 幂等建单一虚拟环境 & 安装依赖
  ensure_venv "${uv_bin}" "${root}" "${py_ver}"
  install_python_deps "${uv_bin}" "${root}" "${pt_idx}" "${pt_pkgs}" \
    "${sam2_repo}" "${sam2_sha}" "${opencv_pref}" "${no_build_iso}" "${lock_rel}" \
    "${force_deps}" "${re_resolve}" "${skip_optional}"

  # 6. 生成 extra_model_paths.yaml（若传入了目录参数）
  if [[ ${#models_dirs[@]} -gt 0 || ${#model_paths[@]} -gt 0 ]]; then
    local ren_args=(--manifest "${MANIFEST_FILE}" --out "${root}/ComfyUI/extra_model_paths.yaml")
    local md mp
    for md in "${models_dirs[@]}"; do ren_args+=(--models-dir "${md}"); done
    for mp in "${model_paths[@]}"; do ren_args+=(--model-path "${mp}"); done
    python3 "${MANIFEST_TOOL}" render-extra-paths "${ren_args[@]}"
  fi

  # 7. 离线收口验收
  local off_args=(--manifest "${MANIFEST_FILE}" --root "${root}" --uv-bin "${uv_bin}")
  [[ "${skip_optional}" == "1" ]] && off_args+=(--skip-optional)
  if [[ -n "${lock_rel}" && -f "${SCRIPT_DIR}/${lock_rel}" && "${re_resolve}" != "1" ]]; then
    off_args+=(--lock-file "${SCRIPT_DIR}/${lock_rel}")
  fi
  python3 "${MANIFEST_TOOL}" verify-offline "${off_args[@]}"
  log "Install completed cleanly at ${root}"
}

cmd_start() {
  local root="${HOME}/comfyui"
  local listen=""
  local port=""
  local extra_args=""
  local tags_dir=""
  local allow_missing_models="0"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --root) root="$2"; shift 2 ;;
      --listen) listen="$2"; shift 2 ;;
      --port) port="$2"; shift 2 ;;
      --extra-args) extra_args="$2"; shift 2 ;;
      --tags-dir) tags_dir="$2"; shift 2 ;;
      --allow-missing-models) allow_missing_models="1"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown start option: $1" ;;
    esac
  done

  local meta
  meta="$(python3 "${MANIFEST_TOOL}" dump-plan --manifest "${MANIFEST_FILE}" --kind meta)"
  local _a _b _c _d _e _f _g _h _i _j def_listen def_port def_args _rest
  IFS='|' read -r _a _b _c _d _e _f _g _h _i _j def_listen def_port def_args _rest <<< "${meta}"
  listen="${listen:-${def_listen}}"
  port="${port:-${def_port}}"

  local launch_argv=(--listen "${listen}" --port "${port}")
  local tok
  for tok in ${def_args}; do launch_argv+=("${tok}"); done
  if [[ -n "${extra_args}" ]]; then
    for tok in ${extra_args}; do launch_argv+=("${tok}"); done
  fi

  python3 "${MANIFEST_TOOL}" check-launch-args --manifest "${MANIFEST_FILE}" -- "${launch_argv[@]}"

  if is_root_comfy_running "${root}"; then
    local running_pid
    running_pid="$(cat "${root}/comfyui.pid")"
    log "ComfyUI under ${root} is already running (PID=${running_pid})"
    return 0
  fi

  if is_port_busy "${port}"; then
    die "Port ${port} is already occupied by another process; stop it first before starting ${root}"
  fi

  local vpy="${root}/.venv/bin/python"
  local main_py="${root}/ComfyUI/main.py"
  [[ -x "${vpy}" ]] || die "Venv python missing: ${vpy} (run install first)"
  [[ -f "${main_py}" ]] || die "ComfyUI main.py missing: ${main_py}"

  mkdir -p "${root}/logs"
  local log_file="${root}/logs/comfyui.log"
  local pid_file="${root}/comfyui.pid"

  log "Starting ${main_py} on ${listen}:${port} ..."
  python3 - "${root}/ComfyUI" "${vpy}" "${main_py}" "${log_file}" "${pid_file}" "${launch_argv[@]}" <<'PY'
import os, subprocess, sys
cwd, vpy, main_py, log_file, pid_file = sys.argv[1:6]
argv = [vpy, main_py, *sys.argv[6:]]
with open(log_file, "ab") as lf, open(os.devnull, "rb") as dn:
    proc = subprocess.Popen(
        argv,
        cwd=cwd,
        stdin=dn,
        stdout=lf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
with open(pid_file, "w", encoding="utf-8") as pf:
    pf.write(f"{proc.pid}\n")
PY

  local new_pid
  new_pid="$(cat "${pid_file}")"
  local ready="0"
  local i
  for i in $(seq 1 60); do
    if ! kill -0 "${new_pid}" 2>/dev/null; then
      tail -n 40 "${log_file}" >&2 || true
      rm -f "${pid_file}"
      die "ComfyUI process ${new_pid} exited prematurely"
    fi
    if python3 - "http://127.0.0.1:${port}/system_stats" "${root}" <<'PY' >/dev/null 2>&1
import json, os, sys, urllib.request
from pathlib import Path
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open(sys.argv[1], timeout=1.5) as r:
    data = json.loads(r.read().decode("utf-8"))
argv = data.get("system", {}).get("argv", [])
root = str(Path(sys.argv[2]).resolve())
assert argv and str(Path(argv[0]).resolve()).startswith(root + os.sep)
PY
    then
      ready="1"
      break
    fi
    sleep 0.5
  done

  if [[ "${ready}" != "1" ]]; then
    tail -n 40 "${log_file}" >&2 || true
    die "ComfyUI failed to become ready on 127.0.0.1:${port} within 30s"
  fi

  log "ComfyUI ready (PID=${new_pid}, log=${log_file}); running online verification ..."
  local on_args=(--manifest "${MANIFEST_FILE}" --url "http://127.0.0.1:${port}" --root "${root}")
  [[ -n "${tags_dir}" ]] && on_args+=(--tags-dir "${tags_dir}")
  [[ "${allow_missing_models}" == "1" ]] && on_args+=(--allow-missing-models)
  python3 "${MANIFEST_TOOL}" verify-online "${on_args[@]}"
}

cmd_stop() {
  local root="${HOME}/comfyui"
  local wait_idle="0"
  local port="8188"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --root) root="$2"; shift 2 ;;
      --port) port="$2"; shift 2 ;;
      --wait-idle) wait_idle="1"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown stop option: $1" ;;
    esac
  done

  local pid_file="${root}/comfyui.pid"
  if [[ ! -f "${pid_file}" ]]; then
    log "No pid file at ${pid_file}; nothing to stop"
    return 0
  fi
  local pid
  pid="$(cat "${pid_file}" 2>/dev/null || true)"
  if [[ -z "${pid}" ]] || ! kill -0 "${pid}" 2>/dev/null; then
    rm -f "${pid_file}"
    log "Process ${pid:-unknown} not running; cleaned stale pid file"
    return 0
  fi

  if [[ -r "/proc/${pid}/cmdline" ]]; then
    if ! tr '\0' ' ' < "/proc/${pid}/cmdline" | grep -Fq "${root}/ComfyUI/main.py"; then
      rm -f "${pid_file}"
      die "PID ${pid} does not belong to ${root}/ComfyUI/main.py; refusing to kill"
    fi
  fi

  if [[ "${wait_idle}" == "1" ]]; then
    log "Waiting for ComfyUI queue on 127.0.0.1:${port} to become idle ..."
    local w
    for w in $(seq 1 120); do
      if python3 - "http://127.0.0.1:${port}/queue" <<'PY' >/dev/null 2>&1
import json, sys, urllib.request
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open(sys.argv[1], timeout=2.0) as r:
    q = json.loads(r.read().decode("utf-8"))
assert not q.get("queue_running") and not q.get("queue_pending")
PY
      then
        break
      fi
      sleep 1
    done
  fi

  local pgid=""
  pgid="$(ps -o pgid= -p "${pid}" 2>/dev/null | tr -d ' ' || true)"
  log "Stopping ComfyUI PID=${pid} (pgid=${pgid:-none})"
  if [[ -n "${pgid}" && "${pgid}" != "0" ]]; then
    kill -TERM -- "-${pgid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
  else
    kill -TERM "${pid}" 2>/dev/null || true
  fi

  local i
  for i in $(seq 1 30); do
    if ! kill -0 "${pid}" 2>/dev/null; then
      rm -f "${pid_file}"
      log "Stopped cleanly"
      return 0
    fi
    sleep 0.5
  done

  log "Process ${pid} did not exit after SIGTERM; sending SIGKILL"
  if [[ -n "${pgid}" && "${pgid}" != "0" ]]; then
    kill -KILL -- "-${pgid}" 2>/dev/null || kill -KILL "${pid}" 2>/dev/null || true
  else
    kill -KILL "${pid}" 2>/dev/null || true
  fi
  rm -f "${pid_file}"
}

cmd_verify() {
  local root="${HOME}/comfyui"
  local url=""
  local port="8188"
  local tags_dir=""
  local offline="0"
  local skip_optional="0"
  local allow_missing_models="0"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --root) root="$2"; shift 2 ;;
      --url) url="$2"; shift 2 ;;
      --port) port="$2"; shift 2 ;;
      --tags-dir) tags_dir="$2"; shift 2 ;;
      --offline) offline="1"; shift ;;
      --skip-optional) skip_optional="1"; shift ;;
      --allow-missing-models) allow_missing_models="1"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown verify option: $1" ;;
    esac
  done

  local uv_bin=""
  uv_bin="$(find_uv || true)"
  local off_args=(--manifest "${MANIFEST_FILE}" --root "${root}")
  [[ "${skip_optional}" == "1" ]] && off_args+=(--skip-optional)
  [[ -n "${uv_bin}" ]] && off_args+=(--uv-bin "${uv_bin}")
  if [[ -f "${SCRIPT_DIR}/requirements.lock.txt" ]]; then
    off_args+=(--lock-file "${SCRIPT_DIR}/requirements.lock.txt")
  fi
  python3 "${MANIFEST_TOOL}" verify-offline "${off_args[@]}"

  if [[ "${offline}" == "1" ]]; then
    return 0
  fi

  url="${url:-http://127.0.0.1:${port}}"
  local on_args=(--manifest "${MANIFEST_FILE}" --url "${url}" --root "${root}")
  [[ -n "${tags_dir}" ]] && on_args+=(--tags-dir "${tags_dir}")
  [[ "${allow_missing_models}" == "1" ]] && on_args+=(--allow-missing-models)
  python3 "${MANIFEST_TOOL}" verify-online "${on_args[@]}"
}

main() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 0
  fi
  local sub="$1"
  shift
  case "${sub}" in
    install) cmd_install "$@" ;;
    start) cmd_start "$@" ;;
    stop) cmd_stop "$@" ;;
    restart)
      cmd_stop "$@"
      cmd_start "$@"
      ;;
    verify) cmd_verify "$@" ;;
    -h|--help|help) usage ;;
    *) die "Unknown subcommand: ${sub} (run with --help)" ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi
