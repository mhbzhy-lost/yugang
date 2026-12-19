#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""comfy-tuner —— 手机友好的 ComfyUI 快捷调参 Web 界面与服务。

纯 Python 3.8+ 标准库实现，零外部依赖，不依赖鱼缸主进程（`src/`）。
设计场景：部署在中继服务器上，经本地回环 ``http://127.0.0.1:18188`` 调用家中 ComfyUI
（例如 ``ssh -N -R 127.0.0.1:18188:127.0.0.1:8188 <relay>``），手机浏览器直接访问 ``http://<relay>:8189``。

安全模型（全部 fail closed）：
- 口令哈希（PBKDF2-HMAC-SHA256）与会话签名密钥存放在 ``auth.json``（默认 ``/etc/comfy-tuner/auth.json``，0600），
  由同目录 ``set_password.py`` 生成；文件缺失或无效时除 ``/api/health``、``/api/me`` 外的 ``/api/*`` 一律 503。
- ``auth.json`` 按 mtime 热加载：改口令无需重启服务；旧 Cookie 因签名密钥更换而立刻失效。
- 会话为 HMAC-SHA256 签名 Cookie（HttpOnly / SameSite=Lax / 30 天），服务端不存会话表。
- 登录按来源 IP 做滑动窗口防爆破限流（5 分钟内失败 10 次即拒绝）。
- 「导入图片参数」只把 PNG 内嵌的几 KB ``prompt`` JSON 发到 ``POST /api/parse-graph``，零大图上传；「最近出图导入」经
  ``GET /api/comfy-history`` / ``GET /api/comfy-view`` 代理读取 ComfyUI，``filename`` / ``subfolder`` / ``type`` 走白名单校验（防路径穿越 / SSRF）。

运行：
    python3 server.py --host 0.0.0.0 --port 8189 \
        --comfy-url http://127.0.0.1:18188 \
        --auth-file /etc/comfy-tuner/auth.json --data-dir /var/lib/comfy-tuner

测试：
    python3 -m unittest discover -s scripts/comfy-tuner -p 'test_*.py' -v
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import http.cookies
import json
import math
import os
import re
import secrets
import socket
import ssl
import struct
import sys
import threading
import time
import typing as t
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
INDEX_HTML = os.path.join(HERE, "index.html")
PRESETS_JSON = os.path.join(HERE, "presets.json")


def load_presets(path: t.Optional[str] = None) -> t.Dict[str, t.Any]:
    """读取鱼缸 /draw 管线预设 JSON；文件缺失或非法时安全降级为空列表。"""
    target = PRESETS_JSON if path is None else path
    fallback: t.Dict[str, t.Any] = {"version": 1, "presets": []}
    try:
        with open(target, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return fallback
    if not isinstance(data, dict) or not isinstance(data.get("presets"), list):
        return fallback
    return data

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8189
DEFAULT_COMFY_URL = "http://127.0.0.1:18188"
DEFAULT_AUTH_FILE = "/etc/comfy-tuner/auth.json"
DEFAULT_DATA_DIR = "/var/lib/comfy-tuner"

COOKIE_NAME = "comfy_tuner_session"
COOKIE_MAX_AGE = 30 * 24 * 3600  # 2592000 秒 = 30 天
LOGIN_WINDOW_S = 300  # 登录失败统计窗口（秒）
LOGIN_MAX_FAILURES = 10  # 窗口内允许的最大失败次数，达到后返回 429
MAX_FAILURE_BUCKETS = 10000  # 防止 IP 表无限增长
PBKDF2_MIN_ITERATIONS = 1000
PBKDF2_MAX_ITERATIONS = 10_000_000

HISTORY_LIMIT = 60
JOB_TIMEOUT_S = 30 * 60
POLL_INTERVAL_S = 1.0
WS_READ_TIMEOUT_S = 60.0
JOB_ID_RE = re.compile(r"^[a-f0-9-]{8,64}$")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_BODY_BYTES = 256 * 1024
MAX_PASSWORD_CHARS = 1024
TERMINAL_STATUSES = ("done", "failed", "interrupted")

GRAPH_MAX_BYTES = MAX_BODY_BYTES  # 导入图 JSON 的体积上限（HTTP 层已由 _read_json 按 Content-Length 兜底）
COMFY_HISTORY_ITEMS = 20  # 「最近出图」拉取的 ComfyUI 历史条数
COMFY_HISTORY_IMAGES_MAX = 60  # 这些历史条目最多展示多少张图
COMFY_VIEW_MAX_BYTES = 48 * 1024 * 1024  # 预览代理单图上限
VIEW_TYPES = ("output", "temp")
VIEW_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")

CSP = (
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; "
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)

# 参数默认值（与 index.html 的 DEFAULTS 保持一致）
DEFAULT_PARAMS = {
    "unet_name": "oneObsessionAnima_v30.safetensors",
    "q35_mode": "",
    "positive": "",
    "negative": "",
    "sampler_name": "er_sde",
    "scheduler": "beta",
    "steps": 35,
    "cfg": 4.0,
    "shift": None,
    "width": 1056,
    "height": 1408,
    "seed": -1,
    "sage_attention": False,
    "upscaler": "none",
    "upscale_factor": 1.2,
    "upscale_steps": 24,
    "upscale_denoise": 0.38,
}

# DeltaMix 3.8B Qwen 3.5 (Q35 V3) 双编码器链路允许的模式与默认权重
Q35_MODES = (
    "Native 0.6 + q4b strong",
    "Native 0.6 + q4b base",
    "Native q4b + connector",
    "Native q4b",
    "Native only 0.6",
)
Q35_DEFAULT_QWEN35_MODEL = "qwen35_4b.safetensors"
Q35_DEFAULT_NATIVE_MODEL = "qwen_3_06b_base.safetensors"
Q35_DEFAULT_CONNECTOR = "anima_connector_only.safetensors"

# CLIP / VAE 自动匹配表（按 unet_name 子串，不区分大小写；顺序即优先级）
CLIP_VAE_FAMILIES = (
    ("qwen_image", {"clip": "qwen3vl_8b_int8_convrot.safetensors", "type": "qwen_image", "vae": "qwen_image_2.1_vae_bf16.safetensors"}),
    ("krea2", {"clip": "qwen3vl_4b_fp8_scaled.safetensors", "type": "krea2", "vae": "qwen_image_vae.safetensors"}),
)
DEFAULT_CLIP_VAE = {"clip": "qwen_3_06b_base.safetensors", "type": "stable_diffusion", "vae": "qwen_image_vae.safetensors"}

# 下拉列表置顶项（存在才置顶，不存在不影响）
PINNED_UNETS = ("oneObsessionAnima_v30.safetensors", "oneObsessionAnima_v40.safetensors", "DeltaMix 3.8 1.1 V6.safetensors")
PINNED_SAMPLERS = (
    "er_sde", "res_2s", "euler", "euler_ancestral", "dpmpp_2m", "dpmpp_2m_sde",
    "dpmpp_3m_sde", "deis", "ddim", "lcm", "uni_pc", "uni_pc_bh2",
)
PINNED_SCHEDULERS = ("beta", "normal", "simple", "sgm_uniform", "karras", "exponential", "beta57")
PINNED_UPSCALERS = (
    "4x_foolhardy_Remacri.safetensors", "4x-AnimeSharp.safetensors", "4x-UltraSharp.pth",
    "4x_NMKD-Siax_200k.pth", "RealESRGAN_x4plus_anime_6B.pth", "RealESRGAN_x4plus.pth",
)

# ComfyUI 节点 → 中文阶段名
STAGE_LABELS = {
    "1": "加载模型", "4": "挂载 Q35 Connector", "901": "挂载 SageAttention", "98": "应用 Shift",
    "2": "加载文本编码器", "3": "加载 VAE", "7": "编码正向提示词", "8": "编码负向提示词", "10": "创建潜空间",
    "11": "采样中", "14": "解码图像",
    "21": "加载放大器", "22": "模型放大", "23": "缩放", "24": "编码潜空间", "27": "二次采样", "28": "解码图像",
    "38": "保存图像",
}


def log(message: str) -> None:
    sys.stderr.write(time.strftime("[%Y-%m-%d %H:%M:%S] ") + message + "\n")
    sys.stderr.flush()


def now_ts() -> float:
    return time.time()


# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Config:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    comfy_url: str = DEFAULT_COMFY_URL
    auth_file: str = DEFAULT_AUTH_FILE
    data_dir: str = DEFAULT_DATA_DIR
    cookie_secure: bool = False
    quiet: bool = False
    verbose: bool = False


def _env_bool(name: str) -> bool:
    value = (os.environ.get(name) or "").strip().lower()
    return value in ("1", "true", "yes", "on")


def parse_args(argv: t.Optional[t.Sequence[str]] = None) -> Config:
    parser = argparse.ArgumentParser(
        prog="comfy-tuner",
        description="手机友好的 ComfyUI 快捷调参 Web 界面与服务（纯标准库，零外部依赖）",
    )
    parser.add_argument("--host", help=f"监听地址（环境变量 COMFY_TUNER_HOST，默认 {DEFAULT_HOST}）")
    parser.add_argument("--port", type=int, help=f"监听端口（环境变量 COMFY_TUNER_PORT，默认 {DEFAULT_PORT}；0 表示随机端口）")
    parser.add_argument("--comfy-url", help=f"ComfyUI 地址（环境变量 COMFY_TUNER_COMFY_URL，默认 {DEFAULT_COMFY_URL}）")
    parser.add_argument("--auth-file", help=f"口令文件路径（环境变量 COMFY_TUNER_AUTH_FILE，默认 {DEFAULT_AUTH_FILE}）")
    parser.add_argument("--data-dir", help=f"历史与图片数据目录（环境变量 COMFY_TUNER_DATA_DIR，默认 {DEFAULT_DATA_DIR}）")
    parser.add_argument("--cookie-secure", action="store_true",
                        help="会话 Cookie 追加 Secure 标记（仅在 HTTPS 反向代理之后使用；环境变量 COMFY_TUNER_COOKIE_SECURE=1）")
    parser.add_argument("--quiet", action="store_true", help="不打印请求日志")
    parser.add_argument("--verbose", action="store_true", help="打印全部请求日志（含 GET 轮询）")
    args = parser.parse_args(argv)

    def pick(flag_value: t.Any, env_name: str, default: t.Any) -> t.Any:
        if flag_value is not None:
            return flag_value
        value = os.environ.get(env_name)
        return value if value not in (None, "") else default

    host = str(pick(args.host, "COMFY_TUNER_HOST", DEFAULT_HOST))
    raw_port = pick(args.port, "COMFY_TUNER_PORT", DEFAULT_PORT)
    try:
        port = int(raw_port)
    except (TypeError, ValueError):
        parser.error(f"端口不是整数：{raw_port!r}")
    return Config(
        host=host,
        port=port,
        comfy_url=str(pick(args.comfy_url, "COMFY_TUNER_COMFY_URL", DEFAULT_COMFY_URL)).rstrip("/"),
        auth_file=str(pick(args.auth_file, "COMFY_TUNER_AUTH_FILE", DEFAULT_AUTH_FILE)),
        data_dir=str(pick(args.data_dir, "COMFY_TUNER_DATA_DIR", DEFAULT_DATA_DIR)),
        cookie_secure=args.cookie_secure or _env_bool("COMFY_TUNER_COOKIE_SECURE"),
        quiet=args.quiet,
        verbose=args.verbose,
    )


# ---------------------------------------------------------------------------
# 工作流构建（纯函数）
# ---------------------------------------------------------------------------
class WorkflowError(ValueError):
    """参数非法。API 层映射为 400 invalid_params。"""


def _reject_controls(value: str, key: str) -> None:
    if any(ord(ch) < 32 for ch in value):
        raise WorkflowError(f"{key} 不能包含控制字符")


def _as_name(params: t.Mapping[str, t.Any], key: str, default: str, max_len: int) -> str:
    """模型/枚举名：非空字符串，禁止 ``..``、反斜杠与 NUL。"""
    value = params.get(key, default)
    if value is None:
        value = default
    if not isinstance(value, str):
        raise WorkflowError(f"{key} 必须是字符串")
    value = value.strip()
    if not value:
        raise WorkflowError(f"{key} 不能为空")
    if len(value) > max_len:
        raise WorkflowError(f"{key} 过长（上限 {max_len} 字符）")
    _reject_controls(value, key)
    if ".." in value or "\\" in value:
        raise WorkflowError(f"{key} 不能包含 .. 或反斜杠")
    return value


def _as_text(params: t.Mapping[str, t.Any], key: str, max_len: int) -> str:
    value = params.get(key, "")
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise WorkflowError(f"{key} 必须是字符串")
    if len(value) > max_len:
        raise WorkflowError(f"{key} 超过 {max_len} 字上限（当前 {len(value)} 字）")
    if "\x00" in value:
        raise WorkflowError(f"{key} 不能包含 NUL 字符")
    return value


def _as_number(raw: t.Any, key: str) -> t.Union[int, float]:
    """接受 int / float / 数字字符串；拒绝 bool 与非有限值。"""
    if isinstance(raw, bool):
        raise WorkflowError(f"{key} 必须是数字")
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float):
        if not math.isfinite(raw):
            raise WorkflowError(f"{key} 必须是有限数字")
        return raw
    if isinstance(raw, str):
        text = raw.strip()
        try:
            return int(text)
        except ValueError:
            try:
                value = float(text)
            except ValueError:
                raise WorkflowError(f"{key} 不是合法数字：{raw!r}")
            if not math.isfinite(value):
                raise WorkflowError(f"{key} 必须是有限数字")
            return value
    raise WorkflowError(f"{key} 必须是数字")


def _as_int(params: t.Mapping[str, t.Any], key: str, default: int, low: int, high: int) -> int:
    raw = params.get(key, default)
    if raw is None:
        raw = default
    value = _as_number(raw, key)
    if isinstance(value, float):
        if not value.is_integer():
            raise WorkflowError(f"{key} 必须是整数")
        value = int(value)
    if not low <= value <= high:
        raise WorkflowError(f"{key} 必须在 {low}..{high} 之间（当前 {value}）")
    return value


def _as_float(params: t.Mapping[str, t.Any], key: str, default: float, low: float, high: float) -> float:
    raw = params.get(key, default)
    if raw is None:
        raw = default
    if isinstance(raw, str) and not raw.strip():
        raw = default
    value = float(_as_number(raw, key))
    if not low <= value <= high:
        raise WorkflowError(f"{key} 必须在 {low}..{high} 之间（当前 {value}）")
    return value


def _as_bool(params: t.Mapping[str, t.Any], key: str, default: bool) -> bool:
    raw = params.get(key, default)
    if raw is None:
        raw = default
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)) and raw in (0, 1):
        return bool(raw)
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text in ("true", "1", "on", "yes", "y"):
            return True
        if text in ("false", "0", "off", "no", "n", ""):
            return False
    raise WorkflowError(f"{key} 必须是布尔值（true/false）")


def clip_vae_for(unet_name: str) -> t.Dict[str, str]:
    lowered = unet_name.lower()
    for marker, family in CLIP_VAE_FAMILIES:
        if marker in lowered:
            return dict(family)
    return dict(DEFAULT_CLIP_VAE)


def normalize_params(params: t.Mapping[str, t.Any]) -> t.Dict[str, t.Any]:
    """校验并归一化参数；``seed`` 为 -1 / None / 缺省时随机生成。返回值只含输入键。"""
    if not isinstance(params, t.Mapping):
        raise WorkflowError("params 必须是 JSON 对象")
    p: t.Dict[str, t.Any] = {}
    p["unet_name"] = _as_name(params, "unet_name", str(DEFAULT_PARAMS["unet_name"]), 256)
    raw_q35 = params.get("q35_mode", "")
    if raw_q35 is None:
        p["q35_mode"] = ""
    elif not isinstance(raw_q35, str):
        raise WorkflowError("q35_mode 必须是字符串")
    else:
        q35_text = raw_q35.strip()
        if q35_text.lower() in ("", "none", "off", "disabled"):
            p["q35_mode"] = ""
        elif q35_text in Q35_MODES:
            p["q35_mode"] = q35_text
        else:
            raise WorkflowError(f"q35_mode 不支持：{q35_text!r}")
    p["positive"] = _as_text(params, "positive", 8000)
    p["negative"] = _as_text(params, "negative", 8000)
    p["sampler_name"] = _as_name(params, "sampler_name", str(DEFAULT_PARAMS["sampler_name"]), 64)
    p["scheduler"] = _as_name(params, "scheduler", str(DEFAULT_PARAMS["scheduler"]), 64)
    p["steps"] = _as_int(params, "steps", 35, 1, 80)
    p["cfg"] = _as_float(params, "cfg", 4.0, 1.0, 15.0)

    raw_shift = params.get("shift")
    if raw_shift is None or (isinstance(raw_shift, str) and not raw_shift.strip()):
        p["shift"] = None
    else:
        p["shift"] = _as_float(params, "shift", 3.0, 0.5, 12.0)

    p["width"] = _as_int(params, "width", 1056, 256, 2560) // 8 * 8
    p["height"] = _as_int(params, "height", 1408, 256, 2560) // 8 * 8

    raw_seed = params.get("seed", -1)
    if raw_seed is None:
        raw_seed = -1
    if isinstance(raw_seed, str) and raw_seed.strip() in ("", "-1"):
        raw_seed = -1
    if raw_seed == -1:
        p["seed"] = secrets.randbelow(1 << 32)
    else:
        p["seed"] = _as_int({"seed": raw_seed}, "seed", -1, 0, (1 << 32) - 1)

    p["sage_attention"] = _as_bool(params, "sage_attention", False)

    raw_upscaler = params.get("upscaler", "none")
    if raw_upscaler is None:
        raw_upscaler = "none"
    if not isinstance(raw_upscaler, str):
        raise WorkflowError("upscaler 必须是字符串")
    lowered = raw_upscaler.strip().lower()
    if lowered in ("", "none", "off", "disabled"):
        p["upscaler"] = "none"
    elif lowered == "lanczos":
        p["upscaler"] = "lanczos"
    else:
        p["upscaler"] = _as_name(params, "upscaler", "none", 256)

    p["upscale_factor"] = _as_float(params, "upscale_factor", 1.2, 1.0, 2.5)
    p["upscale_steps"] = _as_int(params, "upscale_steps", 24, 4, 60)
    p["upscale_denoise"] = _as_float(params, "upscale_denoise", 0.38, 0.05, 0.70)
    return p


def build_workflow(params: t.Mapping[str, t.Any]) -> t.Tuple[t.Dict[str, t.Dict[str, t.Any]], t.Dict[str, t.Any]]:
    """构建 ComfyUI API 格式工作流。返回 ``(workflow, normalized_params)``。

    标准链路：``1 UNETLoader`` → 可选 ``901 PatchSageAttention`` → 可选 ``98 ModelSamplingAuraFlow``
    → ``11 KSampler(denoise=1)`` → ``14 VAEDecode`` → 可选放大 + ``27 KSampler`` 二次采样 → ``38 SaveImage``。
    当 ``q35_mode`` 非空时，切换为 DeltaMix 3.8B Qwen 3.5 (Q35 V3) 编码与挂载链路：
    ``1 UNETLoader`` → ``4 AnimaQ35V3Attach``（绑定 ``2 AnimaQ35V3ClipLoader``），正负提示词改走 ``7/8 AnimaQ35V3Prompt``。
    """
    p = normalize_params(params)
    clip = clip_vae_for(p["unet_name"])
    wf: t.Dict[str, t.Dict[str, t.Any]] = {}

    wf["1"] = {"class_type": "UNETLoader", "inputs": {"unet_name": p["unet_name"], "weight_dtype": "default"}}
    if p["q35_mode"]:
        wf["2"] = {
            "class_type": "AnimaQ35V3ClipLoader",
            "inputs": {
                "qwen35_model": Q35_DEFAULT_QWEN35_MODEL,
                "clip_format": p["q35_mode"],
                "native_model": Q35_DEFAULT_NATIVE_MODEL,
            },
        }
        wf["3"] = {"class_type": "VAELoader", "inputs": {"vae_name": DEFAULT_CLIP_VAE["vae"]}}
        wf["4"] = {
            "class_type": "AnimaQ35V3Attach",
            "inputs": {
                "model": ["1", 0],
                "connector": Q35_DEFAULT_CONNECTOR,
                "mode_clip": ["2", 0],
                "sidecar_file": "",
                "bridge_file": "",
                "raw_emit": False,
            },
        }
        wf["7"] = {
            "class_type": "AnimaQ35V3Prompt",
            "inputs": {"model": ["4", 0], "native_clip": ["2", 0], "qwen35_clip": ["2", 1], "prompt": p["positive"]},
        }
        wf["8"] = {
            "class_type": "AnimaQ35V3Prompt",
            "inputs": {"model": ["4", 0], "native_clip": ["2", 0], "qwen35_clip": ["2", 1], "prompt": p["negative"]},
        }
        model_source = "4"
    else:
        wf["2"] = {"class_type": "CLIPLoader", "inputs": {"clip_name": clip["clip"], "type": clip["type"], "device": "default"}}
        wf["3"] = {"class_type": "VAELoader", "inputs": {"vae_name": clip["vae"]}}
        wf["7"] = {"class_type": "CLIPTextEncode", "inputs": {"text": p["positive"], "clip": ["2", 0]}}
        wf["8"] = {"class_type": "CLIPTextEncode", "inputs": {"text": p["negative"], "clip": ["2", 0]}}
        model_source = "1"
    wf["10"] = {"class_type": "EmptySD3LatentImage", "inputs": {"width": p["width"], "height": p["height"], "batch_size": 1}}

    if p["sage_attention"]:
        wf["901"] = {"class_type": "PatchSageAttention", "inputs": {"model": [model_source, 0], "backend": "sage"}}
        model_source = "901"
    if p["shift"] is not None:
        wf["98"] = {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": [model_source, 0], "shift": p["shift"]}}
        model_source = "98"

    wf["11"] = {
        "class_type": "KSampler",
        "inputs": {
            "model": [model_source, 0], "positive": ["7", 0], "negative": ["8", 0], "latent_image": ["10", 0],
            "seed": p["seed"], "steps": p["steps"], "cfg": p["cfg"],
            "sampler_name": p["sampler_name"], "scheduler": p["scheduler"], "denoise": 1,
        },
    }
    wf["14"] = {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}}

    last = "14"
    if p["upscaler"] == "lanczos":
        wf["23"] = {"class_type": "ImageScaleBy", "inputs": {"image": ["14", 0], "upscale_method": "lanczos", "scale_by": p["upscale_factor"]}}
        first = "23"
    elif p["upscaler"] != "none":
        wf["21"] = {"class_type": "UpscaleModelLoader", "inputs": {"model_name": p["upscaler"]}}
        wf["22"] = {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["21", 0], "image": ["14", 0]}}
        wf["23"] = {
            "class_type": "ImageScaleBy",
            "inputs": {"image": ["22", 0], "upscale_method": "lanczos", "scale_by": round(p["upscale_factor"] / 4.0, 4)},
        }
        first = "23"
    if p["upscaler"] != "none":
        wf["24"] = {"class_type": "VAEEncode", "inputs": {"pixels": [first, 0], "vae": ["3", 0]}}
        wf["27"] = {
            "class_type": "KSampler",
            "inputs": {
                "model": [model_source, 0], "positive": ["7", 0], "negative": ["8", 0], "latent_image": ["24", 0],
                "seed": (p["seed"] + 1) % (1 << 32), "steps": p["upscale_steps"], "cfg": p["cfg"],
                "sampler_name": p["sampler_name"], "scheduler": p["scheduler"], "denoise": p["upscale_denoise"],
            },
        }
        wf["28"] = {"class_type": "VAEDecode", "inputs": {"samples": ["27", 0], "vae": ["3", 0]}}
        last = "28"

    wf["38"] = {"class_type": "SaveImage", "inputs": {"images": [last, 0], "filename_prefix": "comfy-tuner/out"}}
    return wf, p


def png_dimensions(data: bytes) -> t.Tuple[int, int]:
    """从 PNG IHDR 读取宽高（纯标准库）。"""
    if not data.startswith(PNG_SIGNATURE) or len(data) < 24 or data[12:16] != b"IHDR":
        raise ValueError("不是合法的 PNG 数据")
    width, height = struct.unpack(">II", data[16:24])
    return int(width), int(height)


def stage_for_node(node: t.Any) -> str:
    if node is None:
        return "完成"
    return STAGE_LABELS.get(str(node), "执行节点 %s" % node)


# ---------------------------------------------------------------------------
# 从 ComfyUI 图还原调参参数（「导入图片参数」与「最近出图导入」共用的单一权威解析器）
# ---------------------------------------------------------------------------
class GraphError(ValueError):
    """ComfyUI 图无法解析为调参参数。API 层映射为 400 invalid_graph。"""


class ViewTargetError(ValueError):
    """``/api/comfy-view`` 的 filename / subfolder / type 不合法。API 层映射为 400 invalid_request。"""


SAMPLER_TYPES = ("KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced")
Q35_TYPES = ("AnimaQ35V3ClipLoader", "AnimaQ35V3Attach", "AnimaQ35V3Prompt")
LORA_TYPES = ("LoraLoader", "LoraLoaderModelOnly", "DeltaMixQ35LoraLoader", "AnimaLoRARemapTagLoader")
DETAILER_TYPES = ("FaceDetailer", "FaceDetailerPipe", "DetailerForEach", "DetailerForEachDebug", "DetailerPipe")
SCALE_TYPES = ("ImageUpscaleWithModel", "ImageScaleBy", "ImageScale")  # 二阶段前决定放大倍率的节点
# 解析器认识（已映射或对参数无影响）的节点类；其余归入「其他未映射节点」提示
BENIGN_TYPES = frozenset(
    SAMPLER_TYPES + Q35_TYPES + LORA_TYPES + DETAILER_TYPES + (
        "UNETLoader", "CheckpointLoaderSimple", "CLIPLoader", "DualCLIPLoader", "VAELoader", "CLIPTextEncode",
        "CLIPTextEncodeSDXL", "CLIPTextEncodeSDXLRefiner", "TextEncodeQwenImageEdit", "CFGGuider", "BasicGuider",
        "KSamplerSelect", "BasicScheduler", "RandomNoise", "VAEDecode", "VAEDecodeTiled", "VAEEncode", "VAEEncodeTiled",
        "PatchSageAttention", "ModelSamplingAuraFlow", "ModelSamplingFlux", "ModelSamplingSD3", "UpscaleModelLoader",
        "ImageUpscaleWithModel", "ImageScaleBy", "ImageScale", "EmptySD3LatentImage", "EmptyLatentImage", "SaveImage",
        "PreviewImage", "Reroute", "Note", "MarkdownNote", "PrimitiveNode",
        "UltralyticsDetectorProvider", "SEGSRangeFilterDetailerHookProvider",  # FaceDetailer 配套，随 FaceDetailer 一并提示
    )
)


def _class_of(node: t.Any) -> str:
    return str(node.get("class_type") or "") if isinstance(node, dict) else ""


def _inputs_of(node: t.Any) -> t.Dict[str, t.Any]:
    inputs = node.get("inputs") if isinstance(node, dict) else None
    return inputs if isinstance(inputs, dict) else {}


def _link_node(graph: t.Dict[str, t.Any], ref: t.Any) -> t.Optional[t.Dict[str, t.Any]]:
    """把 ComfyUI 连线 ``[node_id, slot]`` 解析为目标节点；非连线或目标缺失返回 None。"""
    if isinstance(ref, (list, tuple)) and len(ref) == 2 and isinstance(ref[0], (str, int)) and not isinstance(ref[0], bool):
        node = graph.get(str(ref[0]))
        return node if isinstance(node, dict) else None
    return None


def _scalar(graph: t.Dict[str, t.Any], value: t.Any) -> t.Any:
    """连线则追溯到 PrimitiveNode / Reroute 的 ``value``，否则原样返回。"""
    if _link_node(graph, value) is None:
        return value
    node = value
    for _ in range(8):
        node = _link_node(graph, node)
        if node is None:
            return None
        if _class_of(node) == "Reroute":
            node = _inputs_of(node).get("source")
            continue
        inputs = _inputs_of(node)
        return inputs.get("value") if "value" in inputs else None
    return None


def _num(value: t.Any, default: t.Optional[float] = None) -> t.Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return default
    return float(value)


def _text(value: t.Any, limit: int = 200) -> str:
    """节点里的字符串（文件名 / 模型名）：剔除控制字符并截断，用于提示文案。"""
    if not isinstance(value, str):
        return ""
    cleaned = "".join(ch for ch in value if ord(ch) >= 32)
    return cleaned[:limit]


def _clip(text: str, limit: int) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


def _node_order(key: str) -> t.Tuple[int, t.Any]:
    try:
        return (0, int(key))
    except ValueError:
        return (1, key)


def _sorted_nodes(graph: t.Dict[str, t.Any]) -> t.List[t.Tuple[str, t.Dict[str, t.Any]]]:
    return sorted(graph.items(), key=lambda item: _node_order(item[0]))


def _walk(graph: t.Dict[str, t.Any], start: t.Any, input_name: str, limit: int = 32) -> t.List[t.Dict[str, t.Any]]:
    """沿 ``input_name`` 连线向上游遍历（Reroute 透传），返回途经节点列表（离起点最近者在前）。"""
    nodes: t.List[t.Dict[str, t.Any]] = []
    node = _link_node(graph, start)
    while node is not None and len(nodes) < limit and not any(node is seen for seen in nodes):
        nodes.append(node)
        node = _link_node(graph, _inputs_of(node).get("source" if _class_of(node) == "Reroute" else input_name))
    return nodes


def _is_empty_latent(cls: str) -> bool:
    return cls in ("EmptySD3LatentImage", "EmptyLatentImage") or (cls.startswith("Empty") and cls.endswith("LatentImage"))


def _clamp_int(value: t.Any, low: int, high: int, default: int, label: str, warnings: t.List[str]) -> int:
    number = _num(value)
    if number is None:
        warnings.append(f"{label} 缺失或非法，按默认 {default} 导入")
        return default
    result = int(round(number))
    if not low <= result <= high:
        warnings.append(f"{label}={result} 超出调参台范围 {low}..{high}，已截断")
        result = min(max(result, low), high)
    return result


def _clamp_float(value: t.Any, low: float, high: float, default: float, label: str, warnings: t.List[str]) -> float:
    number = _num(value)
    if number is None:
        warnings.append(f"{label} 缺失或非法，按默认 {default:g} 导入")
        return default
    result = round(number, 2)
    if not low <= result <= high:
        warnings.append(f"{label}={result:g} 超出调参台范围 {low:g}..{high:g}，已截断")
        result = min(max(result, low), high)
    return result


def _sampler_spec(graph: t.Dict[str, t.Any], node_id: str, node: t.Dict[str, t.Any]) -> t.Dict[str, t.Any]:
    """把三种采样器形态归一成同一张表：KSampler / KSamplerAdvanced / SamplerCustomAdvanced(+CFGGuider 等)。"""
    cls = _class_of(node)
    inputs = _inputs_of(node)
    spec: t.Dict[str, t.Any] = {"id": node_id, "node": node, "class_type": cls, "warnings": []}
    positive = negative = model = latent = None
    if cls == "SamplerCustomAdvanced":
        guider = _link_node(graph, inputs.get("guider"))
        guider_cls, guider_inputs = _class_of(guider), _inputs_of(guider)
        if guider_cls == "CFGGuider":
            spec["cfg"] = _num(_scalar(graph, guider_inputs.get("cfg")))
            positive, negative, model = guider_inputs.get("positive"), guider_inputs.get("negative"), guider_inputs.get("model")
        elif guider_cls == "BasicGuider":
            spec["cfg"] = 1.0
            positive, model = guider_inputs.get("conditioning"), guider_inputs.get("model")
            spec["warnings"].append("使用 BasicGuider（无 CFG），cfg 按 1.0 导入、负向词留空")
        else:
            spec["cfg"] = 1.0
            spec["warnings"].append(f"未知的 guider 节点「{guider_cls or '缺失'}」，cfg 按 1.0 导入")
        pick = _link_node(graph, inputs.get("sampler"))
        spec["sampler_name"] = str(_scalar(graph, _inputs_of(pick).get("sampler_name")) or "") if _class_of(pick) == "KSamplerSelect" else ""
        sched = _link_node(graph, inputs.get("sigmas"))
        if _class_of(sched) == "BasicScheduler":
            sched_inputs = _inputs_of(sched)
            spec["scheduler"] = str(_scalar(graph, sched_inputs.get("scheduler")) or "")
            spec["steps"] = _num(_scalar(graph, sched_inputs.get("steps")))
            spec["denoise"] = _num(_scalar(graph, sched_inputs.get("denoise")), 1.0)
        else:
            spec["scheduler"], spec["steps"], spec["denoise"] = "", None, 1.0
            spec["warnings"].append(f"未知的 sigmas 节点「{_class_of(sched) or '缺失'}」，按 denoise=1 处理")
        noise = _link_node(graph, inputs.get("noise"))
        spec["seed"] = _scalar(graph, _inputs_of(noise).get("noise_seed")) if noise is not None else None
        latent = inputs.get("latent_image")
    else:
        spec["cfg"] = _num(_scalar(graph, inputs.get("cfg")))
        positive, negative, model, latent = inputs.get("positive"), inputs.get("negative"), inputs.get("model"), inputs.get("latent_image")
        spec["sampler_name"] = str(_scalar(graph, inputs.get("sampler_name")) or "")
        spec["scheduler"] = str(_scalar(graph, inputs.get("scheduler")) or "")
        spec["steps"] = _num(_scalar(graph, inputs.get("steps")))
        seed_ref = inputs.get("noise_seed") if "noise_seed" in inputs else inputs.get("seed")  # KSamplerAdvanced 用 noise_seed
        spec["seed"] = _scalar(graph, seed_ref)
        if cls == "KSamplerAdvanced":
            steps = spec["steps"] or 0.0
            start = _num(_scalar(graph, inputs.get("start_at_step")), 0.0) or 0.0
            end = min(_num(_scalar(graph, inputs.get("end_at_step")), steps) or 0.0, steps)  # end_at_step=10000 表示直到末尾
            spec["denoise"] = (end - start) / steps if steps else 1.0
        else:
            spec["denoise"] = _num(_scalar(graph, inputs.get("denoise")), 1.0)
    spec.update(positive=positive, negative=negative, model=model, latent=latent)
    return spec


def _latent_chain(graph: t.Dict[str, t.Any], spec: t.Dict[str, t.Any]) -> t.Dict[str, t.Any]:
    """从采样器 ``latent_image`` 向上游追踪：空 latent（尺寸）或 VAEEncode ← 图像链 ← VAEDecode ← 上一采样器（二阶段）。"""
    info: t.Dict[str, t.Any] = {"empty": None, "origin": None, "encode": None, "decode": None, "prev": None, "image": []}
    node = _link_node(graph, spec["latent"])
    for _ in range(48):
        if node is None:
            return info
        cls, inputs = _class_of(node), _inputs_of(node)
        if cls == "Reroute":
            node = _link_node(graph, inputs.get("source"))
            continue
        if _is_empty_latent(cls):
            info["empty"] = info["origin"] = node
            return info
        if cls in ("VAEEncode", "VAEEncodeTiled"):
            info["encode"] = node
            node = _link_node(graph, inputs.get("pixels"))
            continue
        if cls in ("VAEDecode", "VAEDecodeTiled"):
            info["decode"] = node
            prev = _link_node(graph, inputs.get("samples"))
            if _class_of(prev) in SAMPLER_TYPES:
                info["prev"] = prev
            return info
        nxt = next((inputs[key] for key in ("image", "images", "destination") if _link_node(graph, inputs.get(key)) is not None), None)
        if nxt is None:
            info["origin"] = node
            return info
        if cls in SCALE_TYPES:
            info["image"].append(node)
        node = _link_node(graph, nxt)
    return info


def _prompt_text(graph: t.Dict[str, t.Any], ref: t.Any) -> t.Optional[str]:
    """沿 positive / negative 连线取文本：CLIPTextEncode.text / AnimaQ35V3Prompt.prompt；经 Reroute / 条件拼接节点继续向上游找。"""
    node = _link_node(graph, ref)
    for _ in range(8):
        if node is None:
            return None
        inputs = _inputs_of(node)
        for key in ("text", "prompt"):
            if isinstance(inputs.get(key), str):
                return inputs[key]
        if _class_of(node) == "Reroute":
            node = _link_node(graph, inputs.get("source"))
            continue
        nxt = next((inputs[key] for key in ("conditioning", "positive", "negative") if _link_node(graph, inputs.get(key)) is not None), None)
        node = _link_node(graph, nxt)
    return None


def _upscale_model_mult(name: str) -> t.Optional[int]:
    """从超分模型名推断倍率：``4x-*`` / ``4x_*`` → 4，``2x-*`` → 2。"""
    match = re.search(r"(?:^|[^0-9])([1248])x(?:[-_ ]|$)", name.lower())
    return int(match.group(1)) if match else None


def extract_params_from_comfy_graph(graph: t.Any) -> t.Dict[str, t.Any]:
    """从 ComfyUI API prompt JSON（``node_id → {class_type, inputs}``）尽可能还原调参台表单参数。

    返回 ``{"params": {...}, "warnings": [...], "summary": {...}}``，``params`` 键集与 ``DEFAULT_PARAMS`` 一致，
    所有取值都落在调参台合法范围内（越界截断并提示）。图无法解析（非对象、体积超限、没有采样器）抛 ``GraphError``；
    能解析但含未映射节点（LoRA / FaceDetailer / 参考图等）时只在 ``warnings`` 里逐条说明，绝不静默。
    """
    if not isinstance(graph, dict):
        raise GraphError("graph 必须是 ComfyUI API 格式的 JSON 对象（node_id → {class_type, inputs}）")
    if not graph:
        raise GraphError("graph 为空，没有可解析的节点")
    if isinstance(graph.get("nodes"), list) and isinstance(graph.get("links"), list):
        raise GraphError("这是 ComfyUI 界面 workflow 格式（含 nodes / links），需要 API prompt 格式")
    try:
        size = len(json.dumps(graph, ensure_ascii=False, default=str))
    except (TypeError, ValueError) as e:
        raise GraphError(f"graph 无法序列化：{e.__class__.__name__}")
    if size > GRAPH_MAX_BYTES:
        raise GraphError(f"graph 体积超过上限（{GRAPH_MAX_BYTES // 1024} KiB）")

    g = {str(key): node for key, node in graph.items() if isinstance(node, dict)}
    warnings: t.List[str] = []
    broken = [str(key) for key, node in graph.items() if not isinstance(node, dict)]
    if broken:
        warnings.append(f"忽略 {len(broken)} 个缺损节点：{'、'.join(sorted(broken, key=_node_order)[:5])}")

    samplers = [(nid, node) for nid, node in _sorted_nodes(g) if _class_of(node) in SAMPLER_TYPES]
    if not samplers:
        raise GraphError("未找到采样器节点（KSampler / KSamplerAdvanced / SamplerCustomAdvanced）")
    specs = [(nid, _sampler_spec(g, nid, node)) for nid, node in samplers]

    # ---- 一阶段：latent 来自空 latent 或 denoise ≥ 0.99 的第一个采样器 ----
    stage1 = None
    for nid, spec in specs:
        chain = _latent_chain(g, spec)
        if chain["empty"] is not None or (spec["denoise"] or 0.0) >= 0.99:
            stage1 = (nid, spec, chain)
            break
    if stage1 is None:
        nid, spec = specs[0]
        stage1 = (nid, spec, _latent_chain(g, spec))
        warnings.append(f"未识别到 denoise=1 的首阶段采样器，按节点 {nid} 作为主采样器")
    s1_id, s1, c1 = stage1
    p: t.Dict[str, t.Any] = dict(DEFAULT_PARAMS)

    # ---- 底模与编码链 ----
    model_chain = _walk(g, s1["model"], "model")
    unet = next((n for n in model_chain if _class_of(n) == "UNETLoader"), None)
    if unet is None:
        unet = next((n for _, n in _sorted_nodes(g) if _class_of(n) == "UNETLoader"), None)
    unet_name = _scalar(g, _inputs_of(unet).get("unet_name")) if unet is not None else None
    if isinstance(unet_name, str) and unet_name.strip():
        p["unet_name"] = unet_name.strip()
    else:
        ckpt = next((n for _, n in _sorted_nodes(g) if _class_of(n) == "CheckpointLoaderSimple"), None)
        if ckpt is not None:
            warnings.append(f"底模来自 CheckpointLoaderSimple（{_text(_scalar(g, _inputs_of(ckpt).get('ckpt_name')), 120)}），调参台只支持 UNETLoader 底模，unet_name 保持默认")
        else:
            warnings.append("未找到 UNETLoader，unet_name 保持默认")
    if any(_class_of(n) in Q35_TYPES for n in g.values()):
        loader = next((n for _, n in _sorted_nodes(g) if _class_of(n) == "AnimaQ35V3ClipLoader"), None)
        if loader is None:
            warnings.append("检测到 AnimaQ35V3Attach / AnimaQ35V3Prompt 但没有 AnimaQ35V3ClipLoader，无法确定 clip_format，请手动选择 Q35 模式")
        else:
            fmt = _scalar(g, _inputs_of(loader).get("clip_format"))
            if isinstance(fmt, str) and fmt.strip():
                p["q35_mode"] = fmt.strip()
                if p["q35_mode"] not in Q35_MODES:
                    warnings.append(f"Q35 clip_format「{p['q35_mode']}」不在调参台已知模式内，已原样保留（提交前请确认远端支持）")
            else:
                warnings.append("AnimaQ35V3ClipLoader 缺少 clip_format，q35_mode 置空，请手动选择 Q35 模式")
            for key, default in (("qwen35_model", Q35_DEFAULT_QWEN35_MODEL), ("native_model", Q35_DEFAULT_NATIVE_MODEL)):
                value = _scalar(g, _inputs_of(loader).get(key))
                if isinstance(value, str) and value and value != default:
                    warnings.append(f"Q35 编码器 {key} 为「{_text(value, 120)}」，与调参台默认「{default}」不同，出图会有差异")

    # ---- 主采样器 ----
    p["steps"] = _clamp_int(s1["steps"], 1, 80, 35, "steps", warnings)
    p["cfg"] = _clamp_float(s1["cfg"], 1.0, 15.0, 4.0, "cfg", warnings)
    for key, default in (("sampler_name", DEFAULT_PARAMS["sampler_name"]), ("scheduler", DEFAULT_PARAMS["scheduler"])):
        value = s1[key]
        if isinstance(value, str) and value.strip():
            p[key] = value.strip()
        else:
            warnings.append(f"{key} 缺失，按默认 {default} 导入")
    seed = _num(_scalar(g, s1["seed"]))
    if seed is not None and 0 <= seed < (1 << 32) and seed.is_integer():
        p["seed"] = int(seed)
    else:
        warnings.append("seed 缺失或非法，保持 -1（随机）")

    # ---- 正负向提示词 ----
    for key, ref in (("positive", s1["positive"]), ("negative", s1["negative"])):
        text = _prompt_text(g, ref)
        if text is None:
            text = ""
            if not any("BasicGuider" in w for w in s1["warnings"]) or key == "positive":
                warnings.append(f"未能从 {key} 连线追溯到文本（可能来自条件拼接 / IPAdapter 等节点），{key} 留空")
        text = text.replace("\x00", "")
        if len(text) > 8000:
            warnings.append(f"{key} 超过 8000 字（{len(text)} 字），已截断")
            text = text[:8000]
        p[key] = text

    # ---- 画布尺寸 ----
    width = height = None
    if c1["empty"] is not None:
        empty_inputs = _inputs_of(c1["empty"])
        width = _num(_scalar(g, empty_inputs.get("width")))
        height = _num(_scalar(g, empty_inputs.get("height")))
        batch = _num(_scalar(g, empty_inputs.get("batch_size")), 1.0) or 1.0
        if batch > 1:
            warnings.append(f"原图 batch_size={int(batch)}，调参台固定为 1")
    elif c1["origin"] is not None and _class_of(c1["origin"]) not in ("", "VAELoader"):
        origin_inputs = _inputs_of(c1["origin"])
        width = _num(_scalar(g, origin_inputs.get("width")))
        height = _num(_scalar(g, origin_inputs.get("height")))
        if width and height:
            warnings.append(f"latent 来自图生图输入节点 {_class_of(c1['origin'])}，尺寸按其参数读取；调参台为纯文生图，不含该输入")
    if width and height:
        p["width"] = _clamp_int(width, 256, 2560, DEFAULT_PARAMS["width"], "width", warnings) // 8 * 8
        p["height"] = _clamp_int(height, 256, 2560, DEFAULT_PARAMS["height"], "height", warnings) // 8 * 8
    else:
        warnings.append("未找到 EmptySD3LatentImage / EmptyLatentImage，尺寸保持默认")

    # ---- 加速与 shift（沿一阶段 model 链）----
    p["sage_attention"] = any(_class_of(n) == "PatchSageAttention" for n in model_chain)
    shift = next((_num(_scalar(g, _inputs_of(n).get("shift"))) for n in model_chain
                  if _class_of(n).startswith("ModelSampling") and _num(_scalar(g, _inputs_of(n).get("shift"))) is not None), None)
    if shift is not None:
        p["shift"] = _clamp_float(shift, 0.5, 12.0, 3.0, "shift", warnings)

    # ---- 二阶段超分 ----
    stage2 = None
    for nid, spec in specs:
        if nid == s1_id:
            continue
        chain = _latent_chain(g, spec)
        if chain["encode"] is not None and chain["prev"] is s1["node"]:
            stage2 = (nid, spec, chain)
            break
    if stage2 is None:
        p["upscaler"] = "none"
    else:
        s2_id, s2, c2 = stage2
        model_name = scale_by = method = explicit = None
        for node in c2["image"]:
            cls, inputs = _class_of(node), _inputs_of(node)
            if cls == "ImageUpscaleWithModel" and model_name is None:
                loader = _link_node(graph, inputs.get("upscale_model"))
                name = _scalar(g, _inputs_of(loader).get("model_name")) if _class_of(loader) == "UpscaleModelLoader" else None
                if isinstance(name, str) and name.strip():
                    model_name = name.strip()
                else:
                    warnings.append("ImageUpscaleWithModel 的超分模型无法识别，按 lanczos 导入")
            elif cls == "ImageScaleBy" and scale_by is None:
                scale_by = _num(_scalar(g, inputs.get("scale_by")))
                method = _scalar(g, inputs.get("upscale_method"))
            elif cls == "ImageScale" and explicit is None:
                explicit = (_num(_scalar(g, inputs.get("width"))), _num(_scalar(g, inputs.get("height"))), _scalar(g, inputs.get("upscale_method")))
        factor = None
        if model_name is not None:
            mult = _upscale_model_mult(model_name)
            if mult is None:
                warnings.append(f"无法从超分模型名判断倍率，按 4x 估算：{_text(model_name, 120)}")
                mult = 4
            factor = round((scale_by if scale_by is not None else 1.0) * mult, 2)
            p["upscaler"] = model_name
        elif scale_by is not None:
            factor = round(scale_by, 2)
            p["upscaler"] = "lanczos"
            if isinstance(method, str) and method and method.lower() != "lanczos":
                warnings.append(f"原图放大插值为 {method}，调参台仅支持 lanczos，已映射为 lanczos")
        elif explicit is not None and explicit[0] and explicit[1] and p["width"]:
            factor = round(explicit[0] / p["width"], 2)
            p["upscaler"] = "lanczos"
            warnings.append(f"原图用 ImageScale 显式放大到 {int(explicit[0])}×{int(explicit[1])}，已换算为 {factor:g}×")
            if isinstance(explicit[2], str) and explicit[2] and explicit[2] != "lanczos":
                warnings.append(f"原图放大插值为 {explicit[2]}，调参台仅支持 lanczos，已映射为 lanczos")
        else:
            factor = 1.0
            p["upscaler"] = "lanczos"
            warnings.append("二阶段采样前没有放大（同分辨率二次精修，/draw fast 形态），调参台已按 lanczos 1.0× 近似")
        if factor < 1.0:
            warnings.append(f"二阶段为缩小（{factor:g}×），已按 1.0× 导入")
            factor = 1.0
        if factor > 2.5:
            warnings.append(f"放大倍率 {factor:g}× 超出调参台上限 2.5×，已截到 2.5×")
            factor = 2.5
        p["upscale_factor"] = factor
        p["upscale_steps"] = _clamp_int(s2["steps"], 4, 60, 24, "upscale_steps", warnings)
        p["upscale_denoise"] = _clamp_float(s2["denoise"], 0.05, 0.70, 0.38, "upscale_denoise", warnings)
        if (s2["cfg"] or 0.0) != p["cfg"]:
            warnings.append(f"二阶段 cfg={s2['cfg'] if s2['cfg'] is not None else '缺失'} 与一阶段 cfg={p['cfg']:g} 不同，调参台二阶段沿用一阶段 cfg")
        if s2["sampler_name"] != p["sampler_name"] or s2["scheduler"] != p["scheduler"]:
            warnings.append(f"二阶段采样器 / 调度器（{s2['sampler_name'] or '缺失'} / {s2['scheduler'] or '缺失'}）与一阶段不同，调参台二阶段沿用一阶段")
        used = {id(n) for n in c2["image"] if _class_of(n) == "ImageUpscaleWithModel"}
        extra = [n for n in g.values() if _class_of(n) == "ImageUpscaleWithModel" and id(n) not in used]
        if extra:
            names = []
            for node in extra:
                loader = _link_node(g, _inputs_of(node).get("upscale_model"))
                name = _scalar(g, _inputs_of(loader).get("model_name"))
                names.append(_text(name, 80) if isinstance(name, str) else "?")
            warnings.append(f"另有 {len(extra)} 级放大（{'、'.join(names)}）位于二阶段之后且无二次采样（如 FaceDetailer 前），调参台不支持，未导入")
    rest = [nid for nid, _ in specs if nid not in (s1_id, stage2[0] if stage2 else None)]
    if rest:
        warnings.append(f"另有 {len(rest)} 个采样器节点（{', '.join(rest[:5])}）不属于一 / 二阶段，未导入")

    # ---- 未映射节点提示（绝不静默）----
    lora_names: t.List[str] = []
    detailers: t.List[str] = []
    load_images: t.List[str] = []
    flags: t.List[str] = []
    others: t.List[str] = []
    for _, node in _sorted_nodes(g):
        cls, inputs = _class_of(node), _inputs_of(node)
        if cls in LORA_TYPES:
            name = None
            if cls == "AnimaLoRARemapTagLoader":
                text_value = _scalar(g, inputs.get("text"))
                match = re.search(r"<lora:([^:>]+)", text_value) if isinstance(text_value, str) else None
                name = match.group(1) if match else None
            if name is None:
                name = next((v for v in (_scalar(g, inputs.get(k)) for k in ("lora_name", "lora", "model_name")) if isinstance(v, str) and v), None)
            lora_names.append(f"{_text(name, 120) if name else '?'}（{cls}）")
        elif cls in DETAILER_TYPES:
            detailers.append(cls)
        elif cls in ("LoadImage", "LoadImageMask"):
            load_images.append(_text(_scalar(g, inputs.get("image")), 120) or "?")
        elif cls.startswith("IPAdapter") or cls.startswith("CLIPVision"):
            if "IPAdapter / CLIPVision 参考" not in flags:
                flags.append("IPAdapter / CLIPVision 参考")
        elif cls.startswith("ControlNet"):
            if "ControlNet" not in flags:
                flags.append("ControlNet")
        elif cls == "YugangDashScopeImage":
            if "YugangDashScopeImage（主鱼 Wan 管线的 DashScope 文生图布局输入 → 图生图）" not in flags:
                flags.append("YugangDashScopeImage（主鱼 Wan 管线的 DashScope 文生图布局输入 → 图生图）")
        elif cls and cls not in BENIGN_TYPES:
            if cls not in others:
                others.append(cls)
    if lora_names:
        warnings.append(f"含 LoRA：{'、'.join(lora_names)}，调参台不支持 LoRA，已忽略")
    if detailers:
        warnings.append(f"含 {'、'.join(sorted(set(detailers)))} 面部修复，调参台不支持，已忽略")
    if load_images:
        warnings.append(f"含参考图 LoadImage：{'、'.join(load_images)}，调参台为纯文生图，已忽略")
    warnings.extend(f"含 {flag}，调参台不支持，已忽略" for flag in flags)
    if others:
        warnings.append(f"其他未映射节点（不影响已导入参数，出图可能有差异）：{'、'.join(others)}")

    summary = {key: p[key] for key in (
        "unet_name", "q35_mode", "sampler_name", "scheduler", "steps", "cfg", "shift", "width", "height", "seed",
        "sage_attention", "upscaler", "upscale_factor", "upscale_steps", "upscale_denoise",
    )}
    summary["positive"] = _clip(p["positive"], 80)
    summary["negative"] = _clip(p["negative"], 60)
    return {"params": p, "warnings": warnings, "summary": summary}


def infer_graph_source(graph: t.Any, subfolder: str, kind: str) -> str:
    """推断出图来源标签：``tuner`` / ``draw-fast`` / ``draw-single(-hd)`` / ``draw-multi(-hd)`` / ``draw-wan(-fast)`` / ``temp`` / ``comfy``。"""
    sub = (subfolder or "").replace("\\", "/").lower()
    if sub == "comfy-tuner" or sub.startswith("comfy-tuner/"):
        return "tuner"
    classes = [_class_of(n) for n in graph.values() if isinstance(n, dict)] if isinstance(graph, dict) else []
    prefix = None
    for node in (graph.values() if isinstance(graph, dict) else []):
        if _class_of(node) != "SaveImage":
            continue
        fp = _scalar(graph, _inputs_of(node).get("filename_prefix")) if isinstance(graph, dict) else None
        if not isinstance(fp, str):
            continue
        if "sit-haystack" in fp:
            prefix = "draw-multi"
        elif "single-haystack" in fp:
            prefix = "draw-single"
        elif fp.lower().startswith("yugang/wan-v8"):
            prefix = "draw-wan"
        if prefix:
            break
    if prefix is None and "YugangDashScopeImage" in classes:
        prefix = "draw-wan"
    if prefix is None:
        if kind == "temp" and "UNETLoader" in classes:
            return "draw-fast"
        return "temp" if kind == "temp" else "comfy"
    if kind == "temp" and "SaveImage" not in classes:
        return prefix + "-fast"
    if any(c in DETAILER_TYPES for c in classes):
        return prefix + "-hd"
    return prefix


def _parse_graph_lenient(graph: t.Optional[t.Dict[str, t.Any]]) -> t.Tuple[t.Optional[t.Dict[str, t.Any]], t.List[str], t.Dict[str, t.Any]]:
    if graph is None:
        return None, ["历史记录不含工作流参数（无法导入）"], {}
    try:
        parsed = extract_params_from_comfy_graph(graph)
    except GraphError as e:
        return None, [f"工作流无法解析：{e}"], {}
    return parsed["params"], list(parsed["warnings"]), dict(parsed["summary"])


def recent_images_from_history(history: t.Any) -> t.List[t.Dict[str, t.Any]]:
    """把 ComfyUI ``/history`` 响应整理成「最近出图」列表：按执行编号倒序，只保留 output / temp 下文件名与扩展名合法的图片。"""
    items: t.List[t.Dict[str, t.Any]] = []
    if not isinstance(history, dict):
        return items
    entries: t.List[t.Tuple[int, str, t.Dict[str, t.Any]]] = []
    for prompt_id, entry in history.items():
        if not isinstance(entry, dict):
            continue
        meta = entry.get("prompt")
        number = meta[0] if isinstance(meta, (list, tuple)) and meta and isinstance(meta[0], int) and not isinstance(meta[0], bool) else 0
        entries.append((number, str(prompt_id), entry))
    entries.sort(key=lambda item: item[0], reverse=True)
    for number, prompt_id, entry in entries[:COMFY_HISTORY_ITEMS]:
        meta = entry.get("prompt")
        graph = meta[2] if isinstance(meta, (list, tuple)) and len(meta) > 2 and isinstance(meta[2], dict) else None
        params, warns, summary = _parse_graph_lenient(graph)
        outputs = entry.get("outputs") if isinstance(entry.get("outputs"), dict) else {}
        for node_id, out in sorted(outputs.items(), key=lambda kv: _node_order(str(kv[0]))):
            if not isinstance(out, dict):
                continue
            media = [m for m in ((out.get("images") if isinstance(out.get("images"), list) else [])
                               + (out.get("gifs") if isinstance(out.get("gifs"), list) else [])) if isinstance(m, dict)]
            for image in media:
                try:
                    filename, subfolder, kind = safe_view_target(image.get("filename"), image.get("subfolder") or "", image.get("type") or "")
                except ViewTargetError:
                    continue
                items.append({
                    "prompt_id": prompt_id, "number": number, "node_id": str(node_id),
                    "source": infer_graph_source(graph, subfolder, kind),
                    "filename": filename, "subfolder": subfolder, "type": kind,
                    "preview_url": "/api/comfy-view?" + urllib.parse.urlencode({"filename": filename, "subfolder": subfolder, "type": kind}),
                    "params": params, "warnings": warns, "summary": summary,
                })
                if len(items) >= COMFY_HISTORY_IMAGES_MAX:
                    return items
    return items


def _safe_name_part(value: t.Any, max_len: int, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > max_len:
        raise ViewTargetError(f"{label} 非法")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value) or "\\" in value or ".." in value or value.startswith("."):
        raise ViewTargetError(f"{label} 非法")
    if value != value.strip() or any(ch in value for ch in '/";'):
        raise ViewTargetError(f"{label} 非法")
    return value


def safe_view_target(filename: t.Any, subfolder: t.Any, kind: t.Any) -> t.Tuple[str, str, str]:
    """校验代理读取 ComfyUI /view 的三元组：type 白名单、filename 单段 + 图片扩展名、subfolder 仅安全相对子目录。"""
    name = _safe_name_part(filename, 255, "filename")
    if os.path.splitext(name)[1].lower() not in VIEW_IMAGE_EXTS:
        raise ViewTargetError("filename 非法（仅允许 png / jpg / jpeg / webp）")
    sub = subfolder if isinstance(subfolder, str) else ""
    if sub:
        parts = sub.split("/")
        if not 1 <= len(parts) <= 8:
            raise ViewTargetError("subfolder 非法")
        for part in parts:
            _safe_name_part(part, 64, "subfolder")
    if kind not in VIEW_TYPES:
        raise ViewTargetError("type 非法（仅允许 output / temp）")
    return name, sub, kind


def image_content_type(data: bytes, filename: str) -> str:
    """按魔数识别图片类型，退回扩展名，再退回 octet-stream（响应已带 nosniff）。"""
    if data.startswith(PNG_SIGNATURE):
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}.get(os.path.splitext(filename)[1].lower(), "application/octet-stream")


def graph_from_request(body: t.Dict[str, t.Any]) -> t.Dict[str, t.Any]:
    """``POST /api/parse-graph`` 请求体：``graph``（对象）或 ``graph_json`` / ``prompt``（JSON 字符串）。"""
    raw = body.get("graph")
    if raw is None:
        raw = body.get("graph_json")
    if raw is None:
        raw = body.get("prompt")
    if raw is None:
        raise ApiError(400, "invalid_request", "缺少 graph 字段（可为 graph 对象，或 graph_json / prompt JSON 字符串）")
    if isinstance(raw, str):
        if len(raw) > GRAPH_MAX_BYTES:
            raise ApiError(413, "payload_too_large", f"graph 超过上限（{GRAPH_MAX_BYTES // 1024} KiB）")
        try:
            raw = json.loads(raw)
        except ValueError:
            raise ApiError(400, "invalid_graph", "graph_json / prompt 不是合法 JSON")
    if not isinstance(raw, dict):
        raise ApiError(400, "invalid_graph", "graph 必须是 ComfyUI API 格式的 JSON 对象（node_id → {class_type, inputs}）")
    return raw


# ---------------------------------------------------------------------------
# 认证
# ---------------------------------------------------------------------------
class AuthFileError(ValueError):
    """auth.json 缺失或无效。"""


def _decode_secret(value: t.Any, name: str, min_len: int) -> bytes:
    if not isinstance(value, str) or not value.strip():
        raise AuthFileError(f"{name} 缺失")
    text = value.strip()
    try:
        data = bytes.fromhex(text)
    except ValueError:
        try:
            data = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
        except Exception:
            raise AuthFileError(f"{name} 不是合法的 hex / base64 字符串")
    if len(data) < min_len:
        raise AuthFileError(f"{name} 长度不足（至少 {min_len} 字节）")
    return data


def parse_auth(raw: t.Any) -> t.Dict[str, t.Any]:
    if not isinstance(raw, dict):
        raise AuthFileError("auth.json 顶层必须是 JSON 对象")
    salt = _decode_secret(raw.get("salt"), "salt", 8)
    password_hash = _decode_secret(raw.get("hash"), "hash", 16)
    secret = _decode_secret(raw.get("cookie_secret"), "cookie_secret", 16)
    iterations = raw.get("iterations", 200000)
    if isinstance(iterations, str) and iterations.strip().isdigit():
        iterations = int(iterations)
    if isinstance(iterations, bool) or not isinstance(iterations, int) \
            or not PBKDF2_MIN_ITERATIONS <= iterations <= PBKDF2_MAX_ITERATIONS:
        raise AuthFileError("iterations 超出允许范围")
    return {"salt": salt, "hash": password_hash, "iterations": iterations, "secret": secret}


class AuthManager:
    """口令校验、签名 Cookie 与登录限流；auth.json 按 mtime 热加载。"""

    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        self._stamp: t.Optional[t.Tuple[int, int, int]] = None
        self._data: t.Optional[t.Dict[str, t.Any]] = None
        self._last_error = ""
        self._failures: t.Dict[str, t.List[float]] = {}

    # -- 加载 -------------------------------------------------------------
    def _load_locked(self) -> None:
        try:
            st = os.stat(self.path)
        except OSError as e:
            self._stamp, self._data = None, None
            self._last_error = f"无法读取 {self.path}：{e.__class__.__name__}"
            return
        stamp = (st.st_mtime_ns, st.st_size, st.st_ino)  # 原子替换会换 inode，粗粒度 mtime 文件系统也能检出
        if stamp == self._stamp:
            return
        self._stamp = stamp
        try:
            with open(self.path, "rb") as handle:
                self._data = parse_auth(json.loads(handle.read().decode("utf-8")))
            self._last_error = ""
        except (OSError, ValueError, AuthFileError) as e:
            self._data = None
            self._last_error = str(e)
            log(f"auth.json 无效，拒绝服务：{e}")

    def _refresh(self) -> t.Optional[t.Dict[str, t.Any]]:
        with self._lock:
            self._load_locked()
            return self._data

    def configured(self) -> bool:
        return self._refresh() is not None

    @property
    def last_error(self) -> str:
        return self._last_error

    # -- 口令 -------------------------------------------------------------
    def verify_password(self, password: str) -> bool:
        data = self._refresh()
        if not data:
            return False
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), data["salt"], data["iterations"])
        return hmac.compare_digest(digest, data["hash"])

    # -- Cookie -----------------------------------------------------------
    def issue_cookie(self) -> str:
        data = self._refresh()
        if not data:
            raise AuthFileError("auth.json 未配置")
        expires = int(time.time()) + COOKIE_MAX_AGE
        nonce = secrets.token_hex(8)
        signature = hmac.new(data["secret"], f"{expires}.{nonce}".encode("ascii"), hashlib.sha256).hexdigest()
        return f"{expires}.{nonce}.{signature}"

    def verify_cookie(self, token: t.Optional[str]) -> bool:
        data = self._refresh()
        if not data or not token:
            return False
        parts = token.split(".")
        if len(parts) != 3:
            return False
        try:
            expires = int(parts[0])
        except ValueError:
            return False
        if expires < time.time():
            return False
        expected = hmac.new(data["secret"], f"{parts[0]}.{parts[1]}".encode("utf-8"), hashlib.sha256).hexdigest()
        try:
            return hmac.compare_digest(expected.encode("ascii"), parts[2].encode("utf-8"))
        except UnicodeEncodeError:
            return False

    # -- 登录限流 -----------------------------------------------------------
    def retry_after(self, ip: str) -> int:
        """返回当前 IP 被锁定剩余秒数；0 表示未锁定。"""
        with self._lock:
            failures = self._prune_locked(ip)
            if len(failures) < LOGIN_MAX_FAILURES:
                return 0
            return max(1, int(LOGIN_WINDOW_S - (time.time() - failures[0])) + 1)

    def record_failure(self, ip: str) -> None:
        with self._lock:
            self._prune_locked(ip)
            # 注意：必须往 self._failures 里真实存储的列表追加（_prune_locked 清空后会移除该键）
            self._failures.setdefault(ip, []).append(time.time())
            if len(self._failures) > MAX_FAILURE_BUCKETS:
                oldest = sorted(self._failures.items(), key=lambda kv: (min(kv[1]) if kv[1] else 0))[: len(self._failures) // 10]
                for key, _ in oldest:
                    self._failures.pop(key, None)

    def clear_failures(self, ip: str) -> None:
        with self._lock:
            self._failures.pop(ip, None)

    def _prune_locked(self, ip: str) -> t.List[float]:
        cutoff = time.time() - LOGIN_WINDOW_S
        kept = [stamp for stamp in self._failures.get(ip, []) if stamp >= cutoff]
        if kept:
            self._failures[ip] = kept
        else:
            self._failures.pop(ip, None)
        return kept


# ---------------------------------------------------------------------------
# 任务存储
# ---------------------------------------------------------------------------
class JobStore:
    """内存任务表 + ``history.json`` 原子持久化 + ``images/<job_id>.png``。"""

    def __init__(self, data_dir: str, limit: int = HISTORY_LIMIT):
        self.data_dir = data_dir
        self.images_dir = os.path.join(data_dir, "images")
        self.history_path = os.path.join(data_dir, "history.json")
        self.limit = limit
        self._lock = threading.RLock()
        self._jobs: t.Dict[str, t.Dict[str, t.Any]] = {}
        self._order: t.List[str] = []  # 最新在前
        os.makedirs(self.images_dir, exist_ok=True)
        self._load()

    def image_path(self, job_id: str) -> str:
        return os.path.join(self.images_dir, job_id + ".png")

    # -- 读取 -------------------------------------------------------------
    def _load(self) -> None:
        try:
            with open(self.history_path, "r", encoding="utf-8") as handle:
                raw = json.load(handle)
        except FileNotFoundError:
            return
        except ValueError as e:
            log(f"history.json 无法解析，已改名备份并重建空历史：{e}")
            try:
                os.replace(self.history_path, self.history_path + ".corrupt")
            except OSError:
                pass
            self._write_locked()  # 立即重建，保持磁盘与内存一致
            return
        except OSError as e:
            log(f"history.json 无法读取（{e.__class__.__name__}），暂以空历史启动")
            return
        if not isinstance(raw, list):
            return
        for item in raw:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and JOB_ID_RE.match(item["id"]):
                self._jobs[item["id"]] = item
                self._order.append(item["id"])
        self._order.sort(key=lambda i: self._jobs[i].get("created_at") or 0, reverse=True)
        # 服务重启后仍在跑的任务已无法追踪，统一标记为中断
        for job_id in self._order:
            job = self._jobs[job_id]
            if job.get("status") not in TERMINAL_STATUSES:
                job["status"] = "interrupted"
                job["stage"] = "已中断"
                job["error"] = "服务重启，任务追踪中断"
                job["finished_at"] = job.get("finished_at") or now_ts()
        self._prune_locked()
        self._sweep_orphans_locked()
        self._write_locked()

    def get(self, job_id: str) -> t.Optional[t.Dict[str, t.Any]]:
        with self._lock:
            job = self._jobs.get(job_id)
            return self._public(job) if job else None

    def list(self) -> t.List[t.Dict[str, t.Any]]:
        with self._lock:
            return [self._public(self._jobs[i]) for i in self._order]

    # -- 写入 -------------------------------------------------------------
    def create(self, job: t.Dict[str, t.Any]) -> t.Dict[str, t.Any]:
        with self._lock:
            self._jobs[job["id"]] = job
            self._order.insert(0, job["id"])
            self._persist_locked()
            return dict(job)

    def update(self, job_id: str, **fields: t.Any) -> t.Optional[t.Dict[str, t.Any]]:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            job.update(fields)
            self._persist_locked()
            return dict(job)

    def delete(self, job_id: str) -> bool:
        with self._lock:
            if job_id not in self._jobs:
                return False
            self._order.remove(job_id)
            self._jobs.pop(job_id, None)
            self._remove_image_locked(job_id)
            self._persist_locked()
            return True

    def active_jobs(self) -> t.List[t.Dict[str, t.Any]]:
        with self._lock:
            return [self._public(self._jobs[i]) for i in self._order if self._jobs[i].get("status") not in TERMINAL_STATUSES]

    # -- 内部 -------------------------------------------------------------
    @staticmethod
    def _public(job: t.Dict[str, t.Any]) -> t.Dict[str, t.Any]:
        result = dict(job)
        end = result.get("finished_at") or now_ts()
        start = result.get("started_at") or result.get("created_at") or end
        result["elapsed_s"] = round(max(0.0, end - start), 1)
        return result

    def _persist_locked(self) -> None:
        self._prune_locked()
        self._write_locked()

    def _prune_locked(self) -> None:
        if len(self._order) <= self.limit:
            return
        for job_id in self._order[self.limit:]:
            self._jobs.pop(job_id, None)
            self._remove_image_locked(job_id)
        del self._order[self.limit:]

    def _write_locked(self) -> None:
        tmp = self.history_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump([self._jobs[i] for i in self._order], handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, self.history_path)

    def _remove_image_locked(self, job_id: str) -> None:
        try:
            os.remove(self.image_path(job_id))
        except OSError:
            pass

    def _sweep_orphans_locked(self) -> None:
        """清理没有历史记录的孤儿 PNG（例如上次写入中断留下的文件）。"""
        try:
            entries = os.listdir(self.images_dir)
        except OSError:
            return
        known = {i + ".png" for i in self._jobs}
        for name in entries:
            if name in known or not name.endswith(".png"):
                continue
            try:
                os.remove(os.path.join(self.images_dir, name))
            except OSError:
                pass


# ---------------------------------------------------------------------------
# ComfyUI 客户端（HTTP + 纯标准库 WebSocket）
# ---------------------------------------------------------------------------
class ComfyError(Exception):
    def __init__(self, kind: str, message: str, status: int = 502, detail: t.Any = None):
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.status = status
        self.detail = detail


class ComfyClient:
    def __init__(self, base_url: str):
        base_url = (base_url or DEFAULT_COMFY_URL).strip().rstrip("/")
        parsed = urllib.parse.urlsplit(base_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError(f"comfy-url 非法：{base_url!r}")
        self.base_url = base_url
        self.scheme = parsed.scheme
        self.host = parsed.hostname
        self.port = parsed.port or (443 if parsed.scheme == "https" else 80)
        # ComfyUI 永远经本地回环 / 内网访问：显式忽略环境里的 http(s)_proxy
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(self, method: str, path: str, body: t.Any = None, timeout: float = 10.0, raw: bool = False) -> t.Any:
        data = None
        headers = {"Accept": "application/json", "User-Agent": "comfy-tuner/1.0"}
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                payload = resp.read()
        except urllib.error.HTTPError as e:
            detail = None
            try:
                detail = json.loads(e.read().decode("utf-8", "replace"))
            except Exception:
                pass
            finally:
                e.close()  # HTTPError 本身是响应对象，不关闭会触发 ResourceWarning
            raise ComfyError("comfy_error", f"ComfyUI 返回 HTTP {e.code}", status=e.code, detail=detail)
        except urllib.error.URLError as e:
            raise ComfyError("comfy_unreachable", f"无法连接 ComfyUI（{self.host}:{self.port}）：{getattr(e, 'reason', e)}")
        except (socket.timeout, TimeoutError, OSError) as e:
            raise ComfyError("comfy_unreachable", f"连接 ComfyUI 失败（{self.host}:{self.port}）：{e.__class__.__name__}")
        if raw:
            return payload
        if not payload:
            return {}
        try:
            return json.loads(payload.decode("utf-8"))
        except ValueError as e:
            raise ComfyError("comfy_error", f"ComfyUI 返回了非 JSON 响应：{e}")

    def object_info(self, class_name: str) -> t.Dict[str, t.Any]:
        return self.request("GET", "/object_info/" + urllib.parse.quote(class_name), timeout=15.0)

    def queue(self) -> t.Dict[str, t.Any]:
        return self.request("GET", "/queue", timeout=5.0)

    def submit_prompt(self, workflow: t.Dict[str, t.Any], client_id: str) -> t.Dict[str, t.Any]:
        return self.request("POST", "/prompt", body={"prompt": workflow, "client_id": client_id}, timeout=30.0)

    def interrupt(self) -> t.Dict[str, t.Any]:
        return self.request("POST", "/interrupt", body={}, timeout=10.0)

    def history(self, prompt_id: str) -> t.Dict[str, t.Any]:
        return self.request("GET", "/history/" + urllib.parse.quote(prompt_id), timeout=10.0)

    def history_list(self, max_items: int) -> t.Dict[str, t.Any]:
        """最近若干条历史（旧版 ComfyUI 忽略 max_items 时返回全量，由调用方截取）。"""
        return self.request("GET", "/history?" + urllib.parse.urlencode({"max_items": int(max_items)}), timeout=15.0)

    def view(self, filename: str, subfolder: str = "", kind: str = "output") -> bytes:
        query = urllib.parse.urlencode({"filename": filename, "subfolder": subfolder or "", "type": kind or "output"})
        data = self.request("GET", "/view?" + query, timeout=120.0, raw=True)
        if not isinstance(data, bytes):
            raise ComfyError("comfy_error", "ComfyUI /view 未返回二进制内容")
        return data


def _combo_options(spec: t.Any) -> t.List[str]:
    """兼容 ComfyUI V1 嵌套列表 ``[["a", "b"], {meta?}]``、裸列表 ``["a", "b"]`` 与 V3 格式 ``["COMBO", {"options": [...]}]``。"""
    if isinstance(spec, list):
        if len(spec) >= 2 and spec[0] == "COMBO" and isinstance(spec[1], dict):
            options = spec[1].get("options") or []
        elif spec and isinstance(spec[0], list) and (len(spec) == 1 or isinstance(spec[1], dict)):
            options = spec[0]
        else:
            options = spec
    elif isinstance(spec, dict):
        options = spec.get("options") or []
    else:
        return []
    result: t.List[str] = []
    for option in options:
        if isinstance(option, str):
            value = option
        elif isinstance(option, (list, tuple)) and option and isinstance(option[0], str):
            value = option[0]
        else:
            continue
        if value not in result:
            result.append(value)
    return result


def _required_input(info: t.Dict[str, t.Any], class_name: str, field: str) -> t.Any:
    node = info.get(class_name) if isinstance(info, dict) else None
    if not isinstance(node, dict):
        return []
    inputs = node.get("input") or {}
    for section in ("required", "optional"):
        bucket = inputs.get(section)
        if isinstance(bucket, dict) and field in bucket:
            return bucket[field]
    return []


def _sort_pinned(values: t.Sequence[str], pinned: t.Sequence[str], family_key: t.Optional[t.Callable[[str], t.Any]] = None) -> t.List[str]:
    unique = list(dict.fromkeys(values))
    order = {name: index for index, name in enumerate(pinned)}

    def key(name: str):
        lowered = name.lower()
        if name in order:
            return (0, order[name], "")
        if family_key:
            return (1, family_key(name), lowered)
        return (1, 0, lowered)

    return sorted(unique, key=key)


def _unet_family(name: str) -> int:
    lowered = name.lower()
    if "anima" in lowered or "deltamix" in lowered:
        return 0
    if "krea2" in lowered:
        return 1
    if "qwen_image" in lowered:
        return 2
    return 3


def queue_counts(queue: t.Dict[str, t.Any]) -> t.Dict[str, int]:
    running = queue.get("queue_running") if isinstance(queue, dict) else None
    pending = queue.get("queue_pending") if isinstance(queue, dict) else None
    return {"running": len(running) if isinstance(running, list) else 0, "pending": len(pending) if isinstance(pending, list) else 0}


def fetch_options(comfy: ComfyClient) -> t.Dict[str, t.Any]:
    unets = _combo_options(_required_input(comfy.object_info("UNETLoader"), "UNETLoader", "unet_name"))
    ksampler = comfy.object_info("KSampler")
    samplers = _combo_options(_required_input(ksampler, "KSampler", "sampler_name"))
    schedulers = _combo_options(_required_input(ksampler, "KSampler", "scheduler"))
    upscalers = _combo_options(_required_input(comfy.object_info("UpscaleModelLoader"), "UpscaleModelLoader", "model_name"))
    try:
        q35_raw = _combo_options(_required_input(comfy.object_info("AnimaQ35V3ClipLoader"), "AnimaQ35V3ClipLoader", "clip_format"))
    except ComfyError:
        q35_raw = []
    q35_modes = [m for m in Q35_MODES if m in q35_raw]
    return {
        "unet_names": _sort_pinned(unets, PINNED_UNETS, _unet_family),
        "samplers": _sort_pinned(samplers, PINNED_SAMPLERS),
        "schedulers": _sort_pinned(schedulers, PINNED_SCHEDULERS),
        "upscalers": _sort_pinned(upscalers, PINNED_UPSCALERS),
        "q35_modes": q35_modes,
        "queue": queue_counts(comfy.queue()),
        "defaults": dict(DEFAULT_PARAMS),
    }


class WebSocketClosed(Exception):
    pass


class WebSocketConn:
    """最小 RFC6455 客户端：握手、读帧（含分片 / ping-pong）、发送掩码帧。"""

    GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    MAX_HANDSHAKE_BYTES = 65536
    MAX_FRAME_BYTES = 64 * 1024 * 1024

    def __init__(self, sock: socket.socket, buffer: bytes = b""):
        self.sock = sock
        self._buffer = buffer

    @classmethod
    def connect(cls, url: str, client_id: str, timeout: float) -> "WebSocketConn":
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        path = (parsed.path or "") + "/ws?clientId=" + urllib.parse.quote(client_id)
        sock = socket.create_connection((host, port), timeout=timeout)
        try:
            if parsed.scheme == "https":
                context = ssl.create_default_context()
                sock = context.wrap_socket(sock, server_hostname=host)
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            request = (
                f"GET {path} HTTP/1.1\r\n"
                f"Host: {host}:{port}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                "Sec-WebSocket-Version: 13\r\n"
                "User-Agent: comfy-tuner/1.0\r\n\r\n"
            )
            sock.sendall(request.encode("ascii"))
            buffer = b""
            while b"\r\n\r\n" not in buffer:
                chunk = sock.recv(4096)
                if not chunk:
                    raise WebSocketClosed("握手阶段连接被关闭")
                buffer += chunk
                if len(buffer) > cls.MAX_HANDSHAKE_BYTES:
                    raise WebSocketClosed("握手响应过大")
            head, rest = buffer.split(b"\r\n\r\n", 1)
            lines = head.decode("latin-1").split("\r\n")
            if " 101 " not in lines[0] + " ":
                raise WebSocketClosed("握手被拒绝：" + lines[0])
            headers = {}
            for line in lines[1:]:
                if ":" in line:
                    name, value = line.split(":", 1)
                    headers[name.strip().lower()] = value.strip()
            expected = base64.b64encode(hashlib.sha1((key + cls.GUID).encode("ascii")).digest()).decode("ascii")
            if headers.get("sec-websocket-accept") != expected:
                raise WebSocketClosed("Sec-WebSocket-Accept 校验失败")
            return cls(sock, rest)
        except Exception:
            try:
                sock.close()
            except OSError:
                pass
            raise

    def _read_exact(self, count: int) -> bytes:
        while len(self._buffer) < count:
            chunk = self.sock.recv(min(1 << 20, max(4096, count - len(self._buffer))))
            if not chunk:
                raise WebSocketClosed("连接已关闭")
            self._buffer += chunk
        out, self._buffer = self._buffer[:count], self._buffer[count:]
        return out

    def read_text(self) -> str:
        """返回下一条文本消息；自动丢弃二进制预览帧并回应 ping。"""
        payload = b""
        while True:
            first, second = self._read_exact(2)
            fin, opcode = bool(first & 0x80), first & 0x0F
            masked, length = bool(second & 0x80), second & 0x7F
            if length == 126:
                (length,) = struct.unpack(">H", self._read_exact(2))
            elif length == 127:
                (length,) = struct.unpack(">Q", self._read_exact(8))
            if length > self.MAX_FRAME_BYTES:
                raise WebSocketClosed("帧过大")
            mask = self._read_exact(4) if masked else None
            data = self._read_exact(length) if length else b""
            if mask:
                data = bytes(byte ^ mask[index % 4] for index, byte in enumerate(data))
            if opcode == 0x8:
                raise WebSocketClosed("对端发送关闭帧")
            if opcode == 0x9:  # ping → pong
                self._send_frame(0xA, data)
                continue
            if opcode in (0xA, 0x2):  # pong / 二进制预览
                continue
            if opcode == 0x1:
                payload = data
            elif opcode == 0x0:
                payload += data
            else:
                continue
            if fin:
                return payload.decode("utf-8", "replace")

    def _send_frame(self, opcode: int, data: bytes) -> None:
        mask = os.urandom(4)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(data))
        header = bytes([0x80 | opcode])
        length = len(data)
        if length < 126:
            header += bytes([0x80 | length])
        elif length < 65536:
            header += bytes([0x80 | 126]) + struct.pack(">H", length)
        else:
            header += bytes([0x80 | 127]) + struct.pack(">Q", length)
        self.sock.sendall(header + mask + masked)

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------------------------------------------------------------------
# 任务追踪
# ---------------------------------------------------------------------------
class JobTracker:
    """每个任务一个后台线程：优先走 WebSocket 实时进度，断线自动降级轮询。"""

    def __init__(self, comfy: ComfyClient, store: JobStore, client_id: str):
        self.comfy = comfy
        self.store = store
        self.client_id = client_id
        self._stop = threading.Event()

    def shutdown(self) -> None:
        self._stop.set()

    def start(self, job_id: str, prompt_id: str) -> None:
        thread = threading.Thread(target=self._run, args=(job_id, prompt_id), name=f"track-{job_id[:8]}", daemon=True)
        thread.start()

    def _run(self, job_id: str, prompt_id: str) -> None:
        deadline = time.time() + JOB_TIMEOUT_S
        try:
            try:
                self._follow_websocket(job_id, prompt_id, deadline)
            except Exception as e:  # 任何 WS 异常都降级到轮询
                log(f"job {job_id[:8]} WebSocket 降级为轮询：{e.__class__.__name__}: {e}")
            if self._active(job_id):
                self._poll(job_id, prompt_id, deadline)
        except ComfyError as e:
            self._finish(job_id, "failed", f"ComfyUI 通信失败：{e.message}")
        except Exception as e:
            log(f"job {job_id[:8]} 追踪异常：{e.__class__.__name__}: {e}")
            self._finish(job_id, "failed", f"任务追踪异常：{e.__class__.__name__}")

    def _active(self, job_id: str) -> bool:
        job = self.store.get(job_id)
        return job is not None and job.get("status") not in TERMINAL_STATUSES

    def _sleep(self, seconds: float) -> bool:
        """可被 shutdown 打断的等待；返回 False 表示应当停止。"""
        return not self._stop.wait(seconds)

    # -- WebSocket 路径 -------------------------------------------------------
    def _follow_websocket(self, job_id: str, prompt_id: str, deadline: float) -> None:
        connect_timeout = max(3.0, min(10.0, deadline - time.time()))
        try:
            ws = WebSocketConn.connect(self.comfy.base_url, self.client_id, timeout=connect_timeout)
        except (WebSocketClosed, OSError, ssl.SSLError, ValueError) as e:
            log(f"job {job_id[:8]} 无法建立 WebSocket：{e.__class__.__name__}: {e}")
            return
        try:
            # 建连前可能已执行完毕（如极快小图或缓存命中），先查一次 /history 避免白等空闲超时
            try:
                early = self._history_entry(prompt_id)
            except ComfyError:
                early = None
            if early is not None:
                self._apply_history(job_id, early)
                return

            ws.sock.settimeout(3.0)
            last_event = time.time()
            while self._active(job_id) and time.time() < deadline and not self._stop.is_set():
                try:
                    text = ws.read_text()
                except (socket.timeout, TimeoutError):
                    try:
                        entry = self._history_entry(prompt_id)
                    except ComfyError:
                        entry = None
                    if entry is not None:
                        self._apply_history(job_id, entry)
                        return
                    if time.time() - last_event >= WS_READ_TIMEOUT_S:
                        log(f"job {job_id[:8]} WebSocket 空闲超时，转轮询")
                        return
                    continue
                except WebSocketClosed:
                    return
                except (OSError, ssl.SSLError) as e:
                    log(f"job {job_id[:8]} WebSocket 断开：{e.__class__.__name__}")
                    return
                last_event = time.time()
                if self._on_ws_message(job_id, prompt_id, text):
                    return
        finally:
            ws.close()

    def _on_ws_message(self, job_id: str, prompt_id: str, text: str) -> bool:
        """处理一条 WS 消息；返回 True 表示应退出 WS 循环（终态或进入收尾）。"""
        try:
            message = json.loads(text)
        except ValueError:
            return False
        if not isinstance(message, dict):
            return False
        kind = message.get("type")
        data = message.get("data") if isinstance(message.get("data"), dict) else {}
        message_prompt = data.get("prompt_id")
        if isinstance(message_prompt, str) and message_prompt != prompt_id:
            return False  # 其他客户端任务的广播，忽略
        if kind == "progress":
            node = data.get("node")
            fields = {"step": _safe_int(data.get("value")), "max_step": _safe_int(data.get("max"))}
            if node is not None:
                fields["stage"] = stage_for_node(node)
            self._mark_running(job_id, **fields)
            return False
        if kind == "executing":
            node = data.get("node")
            if node is None:
                return self._finalize(job_id, prompt_id)
            self._mark_running(job_id, stage=stage_for_node(node))
            return False
        if kind == "execution_error":
            detail = str(data.get("exception_message") or "ComfyUI 执行出错")
            node = data.get("node_id")
            if node:
                detail = f"节点 {node}（{data.get('node_type') or ''}）：{detail}"
            self._finish(job_id, "failed", detail)
            return True
        if kind == "execution_interrupted":
            self._finish(job_id, "interrupted", "已被用户中断")
            return True
        if kind in ("execution_success", "executed"):
            return kind == "execution_success" and self._finalize(job_id, prompt_id)
        return False

    # -- 轮询路径 -------------------------------------------------------------
    def _poll(self, job_id: str, prompt_id: str, deadline: float) -> None:
        misses = 0
        tick = 0
        errors = 0
        while self._active(job_id) and time.time() < deadline and not self._stop.is_set():
            try:
                entry = self._history_entry(prompt_id)
                errors = 0
            except ComfyError as e:
                # 瞬时通信故障不立即判失败；连续 10 次（约 10 秒）才放弃
                errors += 1
                if errors >= 10:
                    raise
                log(f"job {job_id[:8]} 轮询出错（{errors}/10）：{e.message}")
                entry = None
            if entry is not None:
                self._apply_history(job_id, entry)
                return
            tick += 1
            if tick % 2 == 1:
                try:
                    queue = self.comfy.queue()
                except ComfyError:
                    queue = None
                if queue is not None:
                    running = [item[1] for item in queue.get("queue_running") or [] if isinstance(item, (list, tuple)) and len(item) > 1]
                    pending = [item[1] for item in queue.get("queue_pending") or [] if isinstance(item, (list, tuple)) and len(item) > 1]
                    if prompt_id in running:
                        misses = 0
                        self._mark_running(job_id)
                    elif prompt_id in pending:
                        misses = 0
                        self.store.update(job_id, stage=f"排队中 · 前面还有 {pending.index(prompt_id)} 个")
                    else:
                        misses += 1
                        if misses >= 3:
                            self._finish(job_id, "interrupted", "任务已不在 ComfyUI 队列中（可能被中断或服务重启）")
                            return
            if not self._sleep(POLL_INTERVAL_S):
                return
        if self._active(job_id) and time.time() >= deadline:
            self._finish(job_id, "failed", f"等待超时（超过 {JOB_TIMEOUT_S // 60} 分钟）")

    # -- 收尾 -----------------------------------------------------------------
    def _history_entry(self, prompt_id: str) -> t.Optional[t.Dict[str, t.Any]]:
        history = self.comfy.history(prompt_id)
        if not isinstance(history, dict):
            return None
        entry = history.get(prompt_id)
        if isinstance(entry, dict):
            return entry
        if len(history) == 1:
            only = next(iter(history.values()))
            if isinstance(only, dict):
                return only
        return None

    def _finalize(self, job_id: str, prompt_id: str) -> bool:
        """执行完成信号：从 /history 取结果；取不到则交回轮询。"""
        entry = self._history_entry(prompt_id)
        if entry is None:
            return False
        self._apply_history(job_id, entry)
        return True

    def _apply_history(self, job_id: str, entry: t.Dict[str, t.Any]) -> None:
        status = entry.get("status") if isinstance(entry.get("status"), dict) else {}
        messages = status.get("messages") if isinstance(status.get("messages"), list) else []
        kinds = [m[0] for m in messages if isinstance(m, (list, tuple)) and m]
        if "execution_interrupted" in kinds:
            self._finish(job_id, "interrupted", "已被用户中断")
            return
        if "execution_error" in kinds or status.get("status_str") == "error":
            detail = ""
            for item in messages:
                if isinstance(item, (list, tuple)) and item and item[0] == "execution_error" and isinstance(item[1], dict):
                    detail = str(item[1].get("exception_message") or "")
                    node = item[1].get("node_id")
                    if node:
                        detail = f"节点 {node}：{detail}"
                    break
            self._finish(job_id, "failed", detail or "ComfyUI 执行出错")
            return
        image = self._first_image(entry)
        if image is None:
            self._finish(job_id, "failed", "ComfyUI 未返回输出图像")
            return
        try:
            data = self.comfy.view(str(image.get("filename") or ""), str(image.get("subfolder") or ""), str(image.get("type") or "output"))
            width, height = png_dimensions(data)
        except (ComfyError, ValueError) as e:
            message = e.message if isinstance(e, ComfyError) else str(e)
            self._finish(job_id, "failed", f"拉取生成图失败：{message}")
            return
        path = self.store.image_path(job_id)
        tmp = path + ".tmp"
        try:
            with open(tmp, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
        except OSError as e:
            try:
                os.remove(tmp)
            except OSError:
                pass
            self._finish(job_id, "failed", f"保存生成图失败：{e.__class__.__name__}")
            return
        job = self.store.get(job_id) or {}
        self.store.update(
            job_id, status="done", stage="完成", error=None,
            step=job.get("step") or 0, max_step=job.get("max_step") or 0,
            width=width, height=height, image_url=f"/api/images/{job_id}.png",
            finished_at=now_ts(),
        )
        finished = self.store.get(job_id) or {}
        log(f"job {job_id[:8]} 完成：{width}x{height}，用时 {finished.get('elapsed_s', '?')}s")

    @staticmethod
    def _first_image(entry: t.Dict[str, t.Any]) -> t.Optional[t.Dict[str, t.Any]]:
        outputs = entry.get("outputs") if isinstance(entry.get("outputs"), dict) else {}
        for index, output in sorted(outputs.items(), key=lambda kv: str(kv[0])):
            images = output.get("images") if isinstance(output, dict) else None
            if isinstance(images, list):
                for image in images:
                    if isinstance(image, dict) and image.get("filename"):
                        return image
        return None

    def _mark_running(self, job_id: str, **fields: t.Any) -> None:
        job = self.store.get(job_id)
        if job is None or job.get("status") in TERMINAL_STATUSES:
            return
        updates: t.Dict[str, t.Any] = {"status": "running"}
        if not job.get("started_at"):
            updates["started_at"] = now_ts()
        if job.get("stage") in (None, "排队中") and "stage" not in fields:
            updates["stage"] = "准备模型"
        updates.update(fields)
        self.store.update(job_id, **updates)

    def _finish(self, job_id: str, status: str, error: t.Optional[str]) -> None:
        job = self.store.get(job_id)
        if job is None or job.get("status") in TERMINAL_STATUSES:
            return
        self.store.update(
            job_id, status=status, stage={"failed": "失败", "interrupted": "已中断"}.get(status, status),
            error=error, finished_at=now_ts(),
        )
        log(f"job {job_id[:8]} {status}：{error or ''}")


def _safe_int(value: t.Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------
class ApiError(Exception):
    def __init__(self, status: int, code: str, detail: str = ""):
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail


class TunerServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: t.Tuple[str, int], config: Config):
        self.config = config
        self.auth = AuthManager(config.auth_file)
        os.makedirs(config.data_dir, exist_ok=True)
        self.jobs = JobStore(config.data_dir)
        self.comfy = ComfyClient(config.comfy_url)
        self.client_id = uuid.uuid4().hex
        self.tracker = JobTracker(self.comfy, self.jobs, self.client_id)
        self.presets_file = PRESETS_JSON
        self.log_requests = not config.quiet
        self.verbose = config.verbose
        super().__init__(address, Handler)

    def handle_error(self, request, client_address):  # noqa: D401 - 客户端断开属常态，只记一行
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            return
        log(f"处理 {client_address} 请求出错：{exc.__class__.__name__}: {exc}")

    def close(self) -> None:
        self.tracker.shutdown()
        self.shutdown()
        self.server_close()


def create_server(config: Config) -> TunerServer:
    return TunerServer((config.host, config.port), config)


class Handler(BaseHTTPRequestHandler):
    server_version = "comfy-tuner/1.0"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    # -- 基础设施 -----------------------------------------------------------
    def log_message(self, fmt: str, *args: t.Any) -> None:  # noqa: A003
        if self.server.log_requests:
            log("%s - %s" % (self.client_address[0], fmt % args))

    def log_request(self, code: t.Union[int, str] = "-", size: t.Union[int, str] = "-") -> None:
        if self.server.log_requests and (self.server.verbose or self.command != "GET" or int(code) >= 400):
            self.log_message('"%s %s" %s %s', self.command, self.path, code, size)

    def _security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)

    def _send_bytes(self, status: int, body: bytes, content_type: str, cache: str = "no-store",
                    extra: t.Optional[t.Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self._security_headers()
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, payload: t.Any, headers: t.Optional[t.Dict[str, str]] = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, body, "application/json; charset=utf-8", "no-store", headers)

    def _read_json(self) -> t.Dict[str, t.Any]:
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if content_type != "application/json":
            raise ApiError(415, "unsupported_media_type", "请求必须使用 application/json")  # 请求体交给 _drain_body 排空
        raw_length = self.headers.get("Content-Length")
        if not raw_length:
            self._body_consumed = True
            raise ApiError(411, "length_required", "缺少 Content-Length")
        try:
            length = int(raw_length)
        except ValueError:
            self._body_consumed = True
            self.close_connection = True
            raise ApiError(400, "bad_request", "Content-Length 非法")
        if length < 0 or length > MAX_BODY_BYTES:
            self._body_consumed = True
            self.close_connection = True
            raise ApiError(413, "payload_too_large", f"请求体过大（上限 {MAX_BODY_BYTES} 字节）")
        raw = self.rfile.read(length) if length else b""
        self._body_consumed = True
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "bad_json", "请求体不是合法 JSON")
        if not isinstance(data, dict):
            raise ApiError(400, "bad_json", "请求体必须是 JSON 对象")
        return data

    def _session_cookie(self) -> t.Optional[str]:
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        try:
            jar = http.cookies.SimpleCookie()
            jar.load(raw)
        except http.cookies.CookieError:
            return None
        morsel = jar.get(COOKIE_NAME)
        return morsel.value if morsel else None

    def _comfy_error(self, e: ComfyError) -> None:
        if e.kind == "comfy_unreachable":
            self._json(502, {"error": "comfy_unreachable", "detail": e.message})
        elif e.status == 400:
            self._json(400, {"error": "comfy_rejected", "detail": e.message, "comfy": e.detail})
        else:
            self._json(502, {"error": "comfy_error", "detail": e.message, "comfy": e.detail})

    # -- 路由 ---------------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        self._route("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._route("POST")

    def do_DELETE(self) -> None:  # noqa: N802
        self._route("DELETE")

    def _route(self, method: str) -> None:
        self._body_consumed = False
        try:
            self._dispatch(method)
        except ApiError as e:
            self._json(e.status, {"error": e.code, "detail": e.detail})
        except (ConnectionResetError, BrokenPipeError):
            self.close_connection = True
        except Exception as e:  # noqa: BLE001
            log(f"内部错误：{e.__class__.__name__}: {e}")
            try:
                self._json(500, {"error": "internal_error", "detail": "服务内部错误"})
            except OSError:
                self.close_connection = True
        finally:
            self._drain_body()

    def _drain_body(self) -> None:
        """处理器未读取请求体时（如 /api/interrupt、401 拒绝）排空它，避免 keep-alive 下污染下一条请求。"""
        if getattr(self, "_body_consumed", True):
            return
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length) if raw_length else 0
        except ValueError:
            length = 0
        if length <= 0:
            return
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            return
        try:
            self.rfile.read(length)
        except OSError:
            self.close_connection = True

    def _dispatch(self, method: str) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = self._normalize_path(parsed.path)
        if path is None:
            raise ApiError(404, "not_found", "未知路径")

        if method == "GET" and path in ("/", "/index.html"):
            return self._serve_index()
        if method == "GET" and path == "/favicon.ico":
            self.send_response(204)
            self._security_headers()
            self.end_headers()
            return
        if not path.startswith("/api/") and path != "/api":
            raise ApiError(404, "not_found", "未知路径")

        srv: TunerServer = self.server  # type: ignore[assignment]
        if method == "GET" and path == "/api/health":
            return self._json(200, {"ok": True})
        if method == "GET" and path == "/api/me":
            return self._json(200, {"authenticated": srv.auth.verify_cookie(self._session_cookie()), "configured": srv.auth.configured()})
        if not srv.auth.configured():
            raise ApiError(503, "auth_not_configured", "尚未设置登录口令：请在服务器上运行 set_password.py 生成 auth.json")

        if method == "POST" and path == "/api/login":
            return self._login(srv)
        if not srv.auth.verify_cookie(self._session_cookie()):
            raise ApiError(401, "unauthorized", "未登录或会话已过期")

        if method == "GET" and path == "/api/options":
            return self._options(srv)
        if method == "GET" and path == "/api/presets":
            return self._json(200, load_presets(srv.presets_file))
        if method == "GET" and path == "/api/status":
            try:
                return self._json(200, {"ok": True, "queue": queue_counts(srv.comfy.queue())})
            except ComfyError as e:
                return self._comfy_error(e)
        if method == "POST" and path == "/api/parse-graph":
            return self._parse_graph(srv)
        if method == "GET" and path == "/api/comfy-history":
            return self._comfy_history(srv)
        if method == "GET" and path == "/api/comfy-view":
            return self._comfy_view(srv, urllib.parse.parse_qs(parsed.query, keep_blank_values=True))
        if method == "POST" and path == "/api/generate":
            return self._generate(srv)
        if method == "POST" and path == "/api/interrupt":
            try:
                srv.comfy.interrupt()
            except ComfyError as e:
                return self._comfy_error(e)
            return self._json(200, {"ok": True})
        if method == "POST" and path == "/api/logout":
            return self._logout(srv)
        if method == "GET" and path == "/api/history":
            return self._json(200, {"jobs": srv.jobs.list()})
        match = re.fullmatch(r"/api/jobs/([^/]+)", path)
        if match and method == "GET":
            job_id = match.group(1)
            if not JOB_ID_RE.fullmatch(job_id):
                raise ApiError(400, "bad_job_id", "job_id 非法")
            job = srv.jobs.get(job_id)
            if job is None:
                raise ApiError(404, "not_found", "任务不存在")
            return self._json(200, job)
        match = re.fullmatch(r"/api/history/([^/]+)", path)
        if match and method == "DELETE":
            job_id = match.group(1)
            if not JOB_ID_RE.fullmatch(job_id):
                raise ApiError(400, "bad_job_id", "job_id 非法")
            if not srv.jobs.delete(job_id):
                raise ApiError(404, "not_found", "历史记录不存在")
            return self._json(200, {"ok": True, "id": job_id})
        match = re.fullmatch(r"/api/images/([^/]+)\.png", path)
        if match and method == "GET":
            return self._serve_image(srv, match.group(1), urllib.parse.parse_qs(parsed.query))
        raise ApiError(404, "not_found", "未知 API 路径")

    @staticmethod
    def _normalize_path(raw_path: str) -> t.Optional[str]:
        """折叠多余斜杠与 `.` 段；含 `..` 段或反斜杠的路径一律视为不存在（防穿越，且不做 % 解码）。"""
        if "\\" in raw_path:
            return None
        segments: t.List[str] = []
        for segment in raw_path.split("/"):
            if segment in ("", "."):
                continue
            if segment == "..":
                return None
            segments.append(segment)
        return "/" + "/".join(segments)

    # -- 处理器 ---------------------------------------------------------------
    def _serve_index(self) -> None:
        try:
            with open(INDEX_HTML, "rb") as handle:
                body = handle.read()
        except OSError as e:
            log(f"无法读取 index.html：{e}")
            return self._send_bytes(500, b"index.html missing", "text/plain; charset=utf-8")
        self._send_bytes(200, body, "text/html; charset=utf-8", "no-cache")

    def _login(self, srv: TunerServer) -> None:
        ip = self.client_address[0]
        wait = srv.auth.retry_after(ip)
        if wait:
            return self._json(429, {"error": "too_many_attempts", "detail": f"登录失败次数过多，请 {wait} 秒后再试"},
                              {"Retry-After": str(wait)})
        body = self._read_json()
        password = body.get("password")
        if not isinstance(password, str) or not password:
            raise ApiError(400, "invalid_request", "缺少 password 字段")
        if len(password) > MAX_PASSWORD_CHARS:
            raise ApiError(400, "invalid_request", "password 过长")
        if not srv.auth.verify_password(password):
            srv.auth.record_failure(ip)
            return self._json(401, {"error": "bad_password", "detail": "口令错误"})
        srv.auth.clear_failures(ip)
        return self._json(200, {"authenticated": True, "configured": True}, {"Set-Cookie": self._cookie_header(srv.auth.issue_cookie(), srv)})

    def _logout(self, srv: TunerServer) -> None:
        self._json(200, {"ok": True}, {"Set-Cookie": self._cookie_header("", srv, max_age=0)})

    @staticmethod
    def _cookie_header(value: str, srv: TunerServer, max_age: int = COOKIE_MAX_AGE) -> str:
        parts = [f"{COOKIE_NAME}={value}", "HttpOnly", "SameSite=Lax", "Path=/", f"Max-Age={max_age}"]
        if srv.config.cookie_secure:
            parts.append("Secure")
        return "; ".join(parts)

    def _options(self, srv: TunerServer) -> None:
        try:
            return self._json(200, fetch_options(srv.comfy))
        except ComfyError as e:
            return self._comfy_error(e)

    def _generate(self, srv: TunerServer) -> None:
        body = self._read_json()
        try:
            workflow, params = build_workflow(body)
        except WorkflowError as e:
            raise ApiError(400, "invalid_params", str(e))
        try:
            reply = srv.comfy.submit_prompt(workflow, srv.client_id)
        except ComfyError as e:
            return self._comfy_error(e)
        prompt_id = reply.get("prompt_id") if isinstance(reply, dict) else None
        if not isinstance(prompt_id, str) or not prompt_id:
            raise ApiError(502, "comfy_error", "ComfyUI 未返回 prompt_id")
        job_id = uuid.uuid4().hex
        job = {
            "id": job_id, "prompt_id": prompt_id, "queue_number": reply.get("number") if isinstance(reply, dict) else None,
            "status": "queued", "stage": "排队中", "step": 0, "max_step": 0,
            "created_at": now_ts(), "started_at": None, "finished_at": None,
            "width": params["width"], "height": params["height"], "seed": params["seed"],
            "params": params, "error": None, "image_url": None,
        }
        srv.jobs.create(job)
        srv.tracker.start(job_id, prompt_id)
        self._json(200, {"job": srv.jobs.get(job_id)})

    def _serve_image(self, srv: TunerServer, job_id: str, query: t.Dict[str, t.List[str]]) -> None:
        if not JOB_ID_RE.fullmatch(job_id):
            raise ApiError(400, "bad_job_id", "job_id 非法")
        path = srv.jobs.image_path(job_id)
        images_root = os.path.realpath(srv.jobs.images_dir)
        if not os.path.realpath(path).startswith(images_root + os.sep):
            raise ApiError(400, "bad_job_id", "job_id 非法")
        try:
            with open(path, "rb") as handle:
                body = handle.read()
        except OSError:
            raise ApiError(404, "not_found", "图片不存在")
        extra = {}
        if query.get("download"):
            extra["Content-Disposition"] = f'attachment; filename="{job_id}.png"'
        self._send_bytes(200, body, "image/png", "private, max-age=86400", extra)

    # -- 导入参数（PNG 元数据 / ComfyUI 最近出图）--
    def _parse_graph(self, srv: TunerServer) -> None:
        graph = graph_from_request(self._read_json())
        try:
            return self._json(200, extract_params_from_comfy_graph(graph))
        except GraphError as e:
            raise ApiError(400, "invalid_graph", str(e))

    def _comfy_history(self, srv: TunerServer) -> None:
        try:
            history = srv.comfy.history_list(COMFY_HISTORY_ITEMS)
        except ComfyError as e:
            return self._comfy_error(e)
        return self._json(200, {"items": recent_images_from_history(history)})

    def _comfy_view(self, srv: TunerServer, query: t.Dict[str, t.List[str]]) -> None:
        def single(name: str) -> t.Optional[str]:
            values = query.get(name)
            return values[0] if isinstance(values, list) and values and isinstance(values[0], str) else None

        try:
            filename, subfolder, kind = safe_view_target(single("filename"), single("subfolder") or "", single("type") or "output")
        except ViewTargetError as e:
            raise ApiError(400, "invalid_request", str(e))
        try:
            data = srv.comfy.view(filename, subfolder, kind)
        except ComfyError as e:
            if e.status == 404:
                raise ApiError(404, "not_found", "图片不存在（可能已被 ComfyUI 清理）")
            return self._comfy_error(e)
        if len(data) > COMFY_VIEW_MAX_BYTES:
            raise ApiError(413, "payload_too_large", "图片超过预览代理上限")
        self._send_bytes(200, data, image_content_type(data, filename), "private, max-age=3600")


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------
def main(argv: t.Optional[t.Sequence[str]] = None) -> int:
    config = parse_args(argv)
    try:
        server = create_server(config)
    except (OSError, ValueError) as e:
        log(f"启动失败：{e.__class__.__name__}: {e}")
        if isinstance(e, PermissionError):
            log("提示：数据目录 / 口令文件需要对 comfy-tuner 服务用户可读写（例如 /var/lib/comfy-tuner、/etc/comfy-tuner/auth.json）")
        return 1
    host, port = server.server_address[:2]
    log(f"comfy-tuner 已监听 http://{host}:{port}  ComfyUI={config.comfy_url}  auth={config.auth_file}  data={config.data_dir}")
    if not server.auth.configured():
        log(f"警告：{config.auth_file} 不存在或无效，除 /api/health、/api/me 外的 API 将返回 503 auth_not_configured；"
            f"请先运行 set_password.py 设置口令（设置后无需重启）")
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
