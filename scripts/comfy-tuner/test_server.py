#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""comfy-tuner 测试（仅标准库 unittest）。

运行：
    python3 -m unittest discover -s scripts/comfy-tuner -p 'test_*.py' -v

覆盖：
- build_workflow 全部组合（单阶段原生 shift / 自定义 shift / PatchSageAttention / Remacri 二次采样 /
  纯 Lanczos 二次采样 / Qwen & Krea2 CLIP 自动切换 / 宽高 8 对齐 / 非法参数报错）；
- 认证（未配置 fail-closed 503、登录成功与错误、防爆破 429、Cookie 篡改拒认、退出登录、热加载）；
- 端到端 HTTP API（内置 mock ComfyUI：/api/options V3 COMBO 解析、/api/generate → /api/jobs/<id> →
  /api/images/<id>.png → /api/history → DELETE /api/history/<id> → /api/interrupt、路径穿越拦截）；
- 从 ComfyUI 图导入参数（extract_params_from_comfy_graph：Q35 single-fast / single、无二阶段、标准 CLIPTextEncode、
  SamplerCustomAdvanced、纯 ImageScaleBy、同分辨率精修、越界截断、非法输入拒收；POST /api/parse-graph、
  GET /api/comfy-history、GET /api/comfy-view 的鉴权、路径穿越拦截与前端 index.html 导入契约）；
- JobStore 历史保留策略与 set_password.py。
"""
from __future__ import annotations

import base64
import hashlib
import http.client
import http.cookies
import http.server
import json
import os
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import uuid
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import server as srv  # noqa: E402
from server import AuthManager, JobStore, WorkflowError, build_workflow, create_server  # noqa: E402

PASSWORD = "test-pass-123"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MOCK_W, MOCK_H = 64, 96


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------
def make_png(width: int, height: int) -> bytes:
    """生成一张合法的小 PNG（RGB，无压缩滤镜）。"""
    def chunk(kind: bytes, payload: bytes) -> bytes:
        body = kind + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes([200, 80, 160]) * width for _ in range(height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


MOCK_PNG = make_png(MOCK_W, MOCK_H)


def write_auth(path: str, password: str, iterations: int = 1000) -> dict:
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    auth = {"version": 1, "algorithm": "pbkdf2_sha256", "iterations": iterations,
            "salt": salt.hex(), "hash": digest.hex(), "cookie_secret": os.urandom(32).hex()}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(auth, handle)
    os.replace(tmp, path)
    return auth


def http_request(base: str, method: str, path: str, body=None, cookie: str = None, headers=None, timeout: float = 15.0):
    parsed = urllib.parse.urlsplit(base)
    conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
    hdrs = {"Content-Type": "application/json", "Accept": "application/json"}
    if cookie:
        hdrs["Cookie"] = f"{srv.COOKIE_NAME}={cookie}"
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
    try:
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        raw = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
    finally:
        conn.close()
    try:
        payload = json.loads(raw) if raw else None
    except ValueError:
        payload = raw
    return resp.status, resp_headers, payload


def login(base: str, password: str):
    status, headers, payload = http_request(base, "POST", "/api/login", {"password": password})
    value = None
    raw = headers.get("set-cookie")
    if raw:
        jar = http.cookies.SimpleCookie()
        jar.load(raw)
        if srv.COOKIE_NAME in jar:
            value = jar[srv.COOKIE_NAME].value
    return status, value, payload, headers


def start_tuner(auth_file: str, data_dir: str, comfy_url: str):
    config = srv.Config(host="127.0.0.1", port=0, comfy_url=comfy_url, auth_file=auth_file, data_dir=data_dir, quiet=True)
    server = create_server(config)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def closed_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def wait_terminal(base: str, cookie: str, job_id: str, timeout: float = 15.0):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        status, _, job = http_request(base, "GET", f"/api/jobs/{job_id}", cookie=cookie)
        assert status == 200, f"/api/jobs/{job_id} 返回 {status}: {job}"
        last = job
        if job["status"] in srv.TERMINAL_STATUSES:
            return job
        time.sleep(0.1)
    raise AssertionError(f"任务未在 {timeout}s 内结束：{last}")


# ---------------------------------------------------------------------------
# mock ComfyUI
# ---------------------------------------------------------------------------
class MockComfy(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, ws_enabled: bool = True, exec_delay: float = 0.4, behavior: str = "success"):
        super().__init__(("127.0.0.1", 0), MockComfyHandler)
        self.lock = threading.Lock()
        self.prompts = {}          # prompt_id -> 工作流
        self.bodies = []           # 收到的 /prompt 请求体
        self.pending = []          # queue_pending
        self.running = []          # queue_running
        self.history = {}          # prompt_id -> history entry
        self.interrupts = 0
        self.rejected = 0
        self.view_hits = 0
        self.view_queries = []   # 收到的 /view 查询参数
        self.ws_enabled = ws_enabled
        self.exec_delay = exec_delay
        self.behavior = behavior
        self.missing_classes = set()  # 模拟未安装的节点类
        self.unet_format = "v3"

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"

    def start(self):
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        return self

    def handle_error(self, request, client_address):  # 客户端在 WS 握手被拒后立刻断开属正常，不打印回溯
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)

    def execute(self, prompt_id: str) -> None:
        time.sleep(0.15)
        with self.lock:
            if prompt_id in self.pending:
                self.pending.remove(prompt_id)
                self.running.append(prompt_id)
        time.sleep(self.exec_delay)
        behavior = self.behavior
        with self.lock:
            if prompt_id in self.running:
                self.running.remove(prompt_id)
            if behavior == "error":
                entry = {"prompt": [0, prompt_id, {}, {}, []], "outputs": {}, "status": {
                    "status_str": "error", "completed": False,
                    "messages": [["execution_start", {}], ["execution_error", {
                        "node_id": "11", "node_type": "KSampler",
                        "exception_message": "CUDA out of memory", "exception_type": "RuntimeError",
                        "traceback": ["Traceback"], "executed": [], "current_inputs": {}, "current_outputs": [],
                    }]],
                }}
            elif behavior == "interrupted":
                entry = {"prompt": [0, prompt_id, {}, {}, []], "outputs": {}, "status": {
                    "status_str": "error", "completed": False,
                    "messages": [["execution_start", {}], ["execution_interrupted", {"node_id": "11", "prompt_id": prompt_id}]],
                }}
            else:
                entry = {"prompt": [len(self.prompts), prompt_id, self.prompts.get(prompt_id, {}), {}, []], "outputs": {"38": {"images": [
                    {"filename": "out_00001_.png", "subfolder": "comfy-tuner", "type": "output"},
                ]}}, "status": {"status_str": "success", "completed": True,
                                "messages": [["execution_start", {}], ["execution_cached", {"nodes": []}], ["execution_success", {}]]}}
            self.history[prompt_id] = entry

    def object_info(self, class_name: str) -> dict:
        if class_name in self.missing_classes:
            return {}
        if class_name == "UNETLoader":
            options = ["zzz_other.safetensors", "oneObsessionAnima_v30.safetensors", "Anima-Aesthetic-v1.1-v30e25.safetensors",
                       "krea2_anime_tuned_raw_fp8_scaled.safetensors", "qwen_image_2.1_bf16.safetensors", "NovaAnimeAMV70.safetensors"]
            unet = ["COMBO", {"options": options, "tooltip": "x"}] if self.unet_format == "v3" else list(options)
            return {"UNETLoader": {"input": {"required": {"unet_name": unet, "weight_dtype": ["default", "fp8_e4m3fn"]}},
                                   "output": ["MODEL"], "name": "UNETLoader"}}
        if class_name == "KSampler":
            return {"KSampler": {"input": {"required": {
                "sampler_name": ["euler", "dpmpp_2m", "er_sde", "res_2s", "lcm"],
                "scheduler": ["COMBO", {"options": [["normal", "normal"], ["simple", "simple"], ["beta", "beta"], ["karras", "karras"]]}],
            }}, "output": ["LATENT"]}}
        if class_name == "UpscaleModelLoader":
            return {"UpscaleModelLoader": {"input": {"required": {"model_name": ["zz_up.pth", "4x_foolhardy_Remacri.safetensors"]}}}}
        if class_name == "AnimaQ35V3ClipLoader":
            return {"AnimaQ35V3ClipLoader": {"input": {"required": {
                "qwen35_model": [["qwen35_4b.safetensors"]],
                "clip_format": [list(srv.Q35_MODES), {"default": "Native 0.6 + q4b base"}],
            }}}}
        return {}


class MockComfyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: D401
        pass

    def _json(self, status: int, payload) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- GET ----
    def do_GET(self):  # noqa: N802
        mock = self.server
        parsed = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        path = parsed.path
        if path == "/ws":
            if not mock.ws_enabled:
                return self._json(404, {"error": "websocket disabled"})
            return self._websocket(query.get("clientId", [""])[0])
        if path.startswith("/object_info/"):
            return self._json(200, mock.object_info(path.rsplit("/", 1)[1]))
        if path == "/queue":
            with mock.lock:
                return self._json(200, {
                    "queue_running": [[i, pid, {}, {}, []] for i, pid in enumerate(mock.running)],
                    "queue_pending": [[i, pid, {}, {}, []] for i, pid in enumerate(mock.pending)],
                })
        if path.startswith("/history/"):
            prompt_id = path.rsplit("/", 1)[1]
            with mock.lock:
                entry = mock.history.get(prompt_id)
            return self._json(200, {prompt_id: entry} if entry else {})
        if path == "/history":
            max_items = int(query.get("max_items", ["0"])[0] or 0)
            with mock.lock:
                entries = list(mock.history.items())
            return self._json(200, dict(entries[-max_items:] if max_items > 0 else entries))
        if path == "/view":
            mock.view_hits += 1
            mock.view_queries.append({key: list(values) for key, values in query.items()})
            if query.get("type", ["output"])[0] not in ("output", "temp") or not query.get("filename"):
                return self._json(400, {"error": "bad view"})
            if query["filename"][0] == "missing.png":
                return self._json(404, {"error": "not found"})
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(MOCK_PNG)))
            self.end_headers()
            self.wfile.write(MOCK_PNG)
            return
        return self._json(404, {"error": "not found"})

    # ---- POST ----
    def do_POST(self):  # noqa: N802
        mock = self.server
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "bad json"})
        if self.path == "/prompt":
            if mock.behavior == "reject":
                mock.rejected += 1
                return self._json(400, {
                    "error": {"type": "prompt_outputs_failed_validation", "message": "Prompt outputs failed validation",
                              "details": "", "extra_info": {}},
                    "node_errors": {"1": {"errors": [{"type": "value_not_in_list", "message": "Value not in list",
                                                       "details": "unet_name: 'nope.safetensors' not in []"}],
                                           "class_type": "UNETLoader", "dependent_outputs": ["38"]}},
                })
            prompt_id = str(uuid.uuid4())
            with mock.lock:
                mock.prompts[prompt_id] = body.get("prompt") or {}
                mock.bodies.append(body)
                mock.pending.append(prompt_id)
            threading.Thread(target=mock.execute, args=(prompt_id,), daemon=True).start()
            return self._json(200, {"prompt_id": prompt_id, "number": len(mock.prompts), "node_errors": {}})
        if self.path == "/interrupt":
            mock.interrupts += 1
            return self._json(200, {})
        return self._json(404, {"error": "not found"})

    # ---- WebSocket ----
    def _websocket(self, client_id: str) -> None:
        mock = self.server
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            return self._json(400, {"error": "missing key"})
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        self.send_response_only(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()

        def send(message: dict) -> None:
            payload = json.dumps(message).encode("utf-8")
            header = bytes([0x81]) + (bytes([len(payload)]) if len(payload) < 126 else bytes([126]) + struct.pack(">H", len(payload)))
            self.wfile.write(header + payload)
            self.wfile.flush()

        send({"type": "status", "data": {"status": {"exec_info": {"queue_remaining": 0}}}})
        prompt_id = None
        deadline = time.time() + 3
        while time.time() < deadline:
            with mock.lock:
                if mock.pending or mock.running:
                    prompt_id = (mock.running + mock.pending)[-1]
                    break
            time.sleep(0.02)
        if prompt_id:
            # 一条别的任务的广播，追踪器必须按 prompt_id 过滤掉
            send({"type": "progress", "data": {"value": 99, "max": 100, "prompt_id": "someone-else", "node": "11"}})
            send({"type": "progress", "data": {"value": 5, "max": 35, "prompt_id": prompt_id, "node": "11"}})
            send({"type": "executing", "data": {"node": "11", "display_node": "11", "prompt_id": prompt_id}})
            time.sleep(0.05)
            if mock.behavior == "error":
                send({"type": "execution_error", "data": {"prompt_id": prompt_id, "node_id": "11", "node_type": "KSampler",
                                                          "exception_message": "CUDA out of memory", "exception_type": "RuntimeError"}})
            elif mock.behavior == "interrupted":
                send({"type": "execution_interrupted", "data": {"prompt_id": prompt_id, "node_id": "11"}})
            else:
                send({"type": "executed", "data": {"node": "38", "display_node": "38", "output": {"images": []}, "prompt_id": prompt_id}})
                send({"type": "execution_success", "data": {"prompt_id": prompt_id}})
        self.wfile.write(bytes([0x88, 0x00]))  # close
        self.wfile.flush()
        self.close_connection = True


# ---------------------------------------------------------------------------
# build_workflow
# ---------------------------------------------------------------------------
class BuildWorkflowTest(unittest.TestCase):
    def assert_links_valid(self, workflow):
        for node_id, node in workflow.items():
            self.assertIn("class_type", node, node_id)
            self.assertIn("inputs", node, node_id)
            for name, value in node["inputs"].items():
                if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and isinstance(value[1], int):
                    self.assertIn(value[0], workflow, f"节点 {node_id}.{name} 指向不存在的节点 {value[0]}")
                    if workflow[value[0]]["class_type"] == "AnimaQ35V3ClipLoader":
                        self.assertIn(value[1], (0, 1))
                    else:
                        self.assertEqual(value[1], 0)
        self.assertEqual(json.loads(json.dumps(workflow)), workflow, "工作流必须可 JSON 往返")

    @staticmethod
    def model_chain(workflow):
        chain = ["11"]
        current = "11"
        while workflow[current]["inputs"]["model"][0] != "1":
            current = workflow[current]["inputs"]["model"][0]
            chain.append(current)
        chain.append("1")
        return list(reversed(chain))

    def test_defaults_single_stage_native_shift(self):
        workflow, p = build_workflow({})
        self.assertEqual(set(workflow), {"1", "2", "3", "7", "8", "10", "11", "14", "38"})
        self.assert_links_valid(workflow)
        self.assertEqual(self.model_chain(workflow), ["1", "11"], "默认不挂 901 / 98")
        self.assertEqual(workflow["1"]["inputs"], {"unet_name": "oneObsessionAnima_v30.safetensors", "weight_dtype": "default"})
        self.assertEqual(workflow["2"]["inputs"], {"clip_name": "qwen_3_06b_base.safetensors", "type": "stable_diffusion", "device": "default"})
        self.assertEqual(workflow["3"]["inputs"], {"vae_name": "qwen_image_vae.safetensors"})
        self.assertEqual(workflow["10"], {"class_type": "EmptySD3LatentImage", "inputs": {"width": 1056, "height": 1408, "batch_size": 1}})
        ks = workflow["11"]["inputs"]
        self.assertEqual(ks["model"], ["1", 0])
        self.assertEqual((ks["steps"], ks["cfg"], ks["sampler_name"], ks["scheduler"], ks["denoise"]), (35, 4.0, "er_sde", "beta", 1))
        self.assertEqual(ks["seed"], p["seed"])
        self.assertIsInstance(p["seed"], int)
        self.assertTrue(0 <= p["seed"] < 2 ** 32)
        self.assertIsNone(p["shift"])
        self.assertEqual(workflow["38"]["inputs"], {"images": ["14", 0], "filename_prefix": "comfy-tuner/out"})
        self.assertEqual(p["positive"], "")
        self.assertEqual(p["negative"], "")
        self.assertEqual(p["q35_mode"], "")
        self.assertFalse(p["sage_attention"])
        self.assertEqual(p["upscaler"], "none")

    def test_q35_v3_pipeline_single_and_upscale(self):
        for mode in srv.Q35_MODES:
            workflow, p = build_workflow({
                "unet_name": "DeltaMix 3.8 1.1 V6.safetensors",
                "q35_mode": mode,
                "positive": "1girl, solo",
                "negative": "lowres",
                "sampler_name": "euler_ancestral",
                "scheduler": "simple",
                "steps": 40,
                "cfg": 5.0,
                "width": 1040,
                "height": 1520,
                "seed": 42,
            })
            self.assertEqual(p["q35_mode"], mode)
            self.assertEqual(set(workflow), {"1", "2", "3", "4", "7", "8", "10", "11", "14", "38"})
            self.assert_links_valid(workflow)
            self.assertEqual(self.model_chain(workflow), ["1", "4", "11"])
            self.assertEqual(workflow["2"], {
                "class_type": "AnimaQ35V3ClipLoader",
                "inputs": {
                    "qwen35_model": srv.Q35_DEFAULT_QWEN35_MODEL,
                    "clip_format": mode,
                    "native_model": srv.Q35_DEFAULT_NATIVE_MODEL,
                },
            })
            self.assertEqual(workflow["4"], {
                "class_type": "AnimaQ35V3Attach",
                "inputs": {
                    "model": ["1", 0],
                    "connector": srv.Q35_DEFAULT_CONNECTOR,
                    "mode_clip": ["2", 0],
                    "sidecar_file": "",
                    "bridge_file": "",
                    "raw_emit": False,
                },
            })
            self.assertEqual(workflow["7"], {
                "class_type": "AnimaQ35V3Prompt",
                "inputs": {"model": ["4", 0], "native_clip": ["2", 0], "qwen35_clip": ["2", 1], "prompt": "1girl, solo"},
            })
            self.assertEqual(workflow["8"], {
                "class_type": "AnimaQ35V3Prompt",
                "inputs": {"model": ["4", 0], "native_clip": ["2", 0], "qwen35_clip": ["2", 1], "prompt": "lowres"},
            })
            self.assertEqual(workflow["11"]["inputs"]["model"], ["4", 0])
            self.assertEqual(workflow["11"]["inputs"]["positive"], ["7", 0])
            self.assertEqual(workflow["11"]["inputs"]["negative"], ["8", 0])

        # Q35 + Sage + Shift + 二次采样：901/98 必须挂在 4 之后，二次采样复用 7/8 与最终 model_source
        workflow, _ = build_workflow({
            "unet_name": "DeltaMix 3.8 1.1 V6.safetensors",
            "q35_mode": "Native 0.6 + q4b strong",
            "sage_attention": True,
            "shift": 3.0,
            "upscaler": "4x-AnimeSharp.safetensors",
            "upscale_factor": 1.4,
            "seed": 99,
        })
        self.assert_links_valid(workflow)
        self.assertEqual(self.model_chain(workflow), ["1", "4", "901", "98", "11"])
        self.assertEqual(workflow["27"]["inputs"]["model"], ["98", 0])
        self.assertEqual((workflow["27"]["inputs"]["positive"], workflow["27"]["inputs"]["negative"]), (["7", 0], ["8", 0]))
        self.assertEqual(srv.stage_for_node("4"), "挂载 Q35 Connector")

        # 空值/关闭别名归回标准链路
        for off_val in ("", "  ", None, "none", "off", "disabled"):
            workflow, p = build_workflow({"q35_mode": off_val})
            self.assertEqual(p["q35_mode"], "")
            self.assertNotIn("4", workflow)
            self.assertEqual(workflow["2"]["class_type"], "CLIPLoader")

    def test_seed_resolution_and_alignment(self):
        _, p = build_workflow({"seed": 123, "width": 1057, "height": 1409})
        self.assertEqual((p["seed"], p["width"], p["height"]), (123, 1056, 1408))
        _, p = build_workflow({"width": 256, "height": 2560})
        self.assertEqual((p["width"], p["height"]), (256, 2560))
        for raw in (-1, None, "x"):  # "x" 不是合法 seed
            if raw == "x":
                with self.assertRaises(WorkflowError):
                    build_workflow({"seed": raw})
                continue
            _, p = build_workflow({"seed": raw})
            self.assertTrue(0 <= p["seed"] < 2 ** 32)
        _, p = build_workflow({"seed": "-1"})
        self.assertTrue(0 <= p["seed"] < 2 ** 32)
        _, p = build_workflow({"seed": str(2 ** 32 - 1)})
        self.assertEqual(p["seed"], 2 ** 32 - 1)

    def test_custom_shift_inserts_model_sampling(self):
        workflow, p = build_workflow({"shift": "3.5"})
        self.assertEqual(self.model_chain(workflow), ["1", "98", "11"])
        self.assertEqual(workflow["98"], {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 3.5}})
        self.assertEqual(p["shift"], 3.5)
        self.assert_links_valid(workflow)
        for value in ("", "   ", None):
            workflow, p = build_workflow({"shift": value})
            self.assertNotIn("98", workflow)
            self.assertIsNone(p["shift"])
        self.assertEqual(build_workflow({"shift": 0.5})[1]["shift"], 0.5)
        self.assertEqual(build_workflow({"shift": 12})[1]["shift"], 12.0)

    def test_sage_attention(self):
        workflow, p = build_workflow({"sage_attention": True})
        self.assertEqual(self.model_chain(workflow), ["1", "901", "11"])
        self.assertEqual(workflow["901"], {"class_type": "PatchSageAttention", "inputs": {"model": ["1", 0], "backend": "sage"}})
        self.assertTrue(p["sage_attention"])
        self.assert_links_valid(workflow)
        workflow, _ = build_workflow({"sage_attention": "true", "shift": 3})
        self.assertEqual(self.model_chain(workflow), ["1", "901", "98", "11"])
        self.assertEqual(workflow["98"]["inputs"]["model"], ["901", 0])
        self.assert_links_valid(workflow)
        self.assertFalse(build_workflow({"sage_attention": "off"})[1]["sage_attention"])
        self.assertFalse(build_workflow({"sage_attention": 0})[1]["sage_attention"])
        with self.assertRaises(WorkflowError):
            build_workflow({"sage_attention": "maybe"})

    def test_remacri_second_pass(self):
        workflow, p = build_workflow({"upscaler": "4x_foolhardy_Remacri.safetensors", "upscale_factor": 1.2, "seed": 100})
        self.assert_links_valid(workflow)
        self.assertEqual(workflow["21"]["inputs"], {"model_name": "4x_foolhardy_Remacri.safetensors"})
        self.assertEqual(workflow["22"]["inputs"], {"upscale_model": ["21", 0], "image": ["14", 0]})
        self.assertEqual(workflow["23"]["inputs"], {"image": ["22", 0], "upscale_method": "lanczos", "scale_by": 0.3})
        self.assertEqual(workflow["24"]["inputs"], {"pixels": ["23", 0], "vae": ["3", 0]})
        second = workflow["27"]["inputs"]
        self.assertEqual(second["model"], ["1", 0])
        self.assertEqual((second["positive"], second["negative"], second["latent_image"]), (["7", 0], ["8", 0], ["24", 0]))
        self.assertEqual((second["seed"], second["steps"], second["cfg"], second["denoise"]), (101, 24, 4.0, 0.38))
        self.assertEqual((second["sampler_name"], second["scheduler"]), ("er_sde", "beta"))
        self.assertEqual(workflow["28"]["inputs"], {"samples": ["27", 0], "vae": ["3", 0]})
        self.assertEqual(workflow["38"]["inputs"]["images"], ["28", 0])
        self.assertEqual(p["upscale_factor"], 1.2)
        workflow, _ = build_workflow({"upscaler": "x.safetensors", "upscale_factor": 1.35})
        self.assertEqual(workflow["23"]["inputs"]["scale_by"], 0.3375)
        workflow, _ = build_workflow({"upscaler": "x.safetensors", "upscale_factor": 1.5, "upscale_steps": 40, "upscale_denoise": 0.5, "cfg": 6})
        self.assertEqual(workflow["23"]["inputs"]["scale_by"], 0.375)
        self.assertEqual((workflow["27"]["inputs"]["steps"], workflow["27"]["inputs"]["denoise"], workflow["27"]["inputs"]["cfg"]), (40, 0.5, 6.0))
        # 二次采样 seed 溢出回绕
        workflow, _ = build_workflow({"upscaler": "lanczos", "seed": 2 ** 32 - 1})
        self.assertEqual(workflow["27"]["inputs"]["seed"], 0)

    def test_lanczos_second_pass(self):
        workflow, _ = build_workflow({"upscaler": "lanczos", "upscale_factor": 1.2, "seed": 7})
        self.assert_links_valid(workflow)
        self.assertNotIn("21", workflow)
        self.assertNotIn("22", workflow)
        self.assertEqual(workflow["23"]["inputs"], {"image": ["14", 0], "upscale_method": "lanczos", "scale_by": 1.2})
        self.assertEqual(workflow["27"]["inputs"]["seed"], 8)
        self.assertEqual(workflow["38"]["inputs"]["images"], ["28", 0])
        self.assertEqual(build_workflow({"upscaler": "NONE"})[1]["upscaler"], "none")
        self.assertEqual(build_workflow({"upscaler": None})[1]["upscaler"], "none")
        self.assertEqual(build_workflow({"upscaler": "Lanczos "})[1]["upscaler"], "lanczos")

    def test_qwen_and_krea2_clip_auto_switch(self):
        workflow, _ = build_workflow({"unet_name": "qwen_image_2.1_bf16.safetensors"})
        self.assertEqual(workflow["2"]["inputs"], {"clip_name": "qwen3vl_8b_int8_convrot.safetensors", "type": "qwen_image", "device": "default"})
        self.assertEqual(workflow["3"]["inputs"]["vae_name"], "qwen_image_2.1_vae_bf16.safetensors")
        self.assertEqual(workflow["10"]["class_type"], "EmptySD3LatentImage")
        workflow, _ = build_workflow({"unet_name": "KREA2_anime_tuned_raw_fp8_scaled.safetensors"})
        self.assertEqual(workflow["2"]["inputs"], {"clip_name": "qwen3vl_4b_fp8_scaled.safetensors", "type": "krea2", "device": "default"})
        self.assertEqual(workflow["3"]["inputs"]["vae_name"], "qwen_image_vae.safetensors")
        workflow, _ = build_workflow({"unet_name": "Qwen_Image_2.1_turbo_int8_convrot.safetensors"})
        self.assertEqual(workflow["2"]["inputs"]["type"], "qwen_image")
        workflow, _ = build_workflow({"unet_name": "krea2_qwen_image_mix.safetensors"})
        self.assertEqual(workflow["2"]["inputs"]["type"], "qwen_image", "qwen_image 优先于 krea2")
        workflow, _ = build_workflow({"unet_name": "NovaAnimeAMV70.safetensors"})
        self.assertEqual(workflow["2"]["inputs"]["type"], "stable_diffusion")
        self.assert_links_valid(workflow)

    def test_invalid_params_rejected(self):
        cases = [
            {"unet_name": ""}, {"unet_name": 123}, {"unet_name": "../x.safetensors"}, {"unet_name": "a\\b"},
            {"positive": "x" * 8001}, {"positive": ["x"]}, {"negative": None if False else "y" * 8001},
            {"sampler_name": ""}, {"scheduler": "\n"},
            {"steps": 0}, {"steps": 81}, {"steps": 2.5}, {"steps": True}, {"steps": "abc"},
            {"cfg": 0.5}, {"cfg": 15.1}, {"cfg": "abc"},
            {"shift": 0.3}, {"shift": 13}, {"shift": "abc"},
            {"width": 255}, {"width": 2561}, {"height": 200}, {"width": 3.5},
            {"seed": -2}, {"seed": 2 ** 32}, {"seed": "abc"},
            {"sage_attention": "maybe"},
            {"upscaler": 123}, {"upscaler": ".."},
            {"upscale_factor": 0.9}, {"upscale_factor": 2.6},
            {"upscale_steps": 3}, {"upscale_steps": 61},
            {"upscale_denoise": 0.01}, {"upscale_denoise": 0.71},
            {"q35_mode": "invalid_mode"}, {"q35_mode": 123},
        ]
        for params in cases:
            with self.assertRaises(WorkflowError, msg=f"应当拒绝：{params}") as ctx:
                build_workflow(params)
            self.assertTrue(str(ctx.exception), "错误信息应说明字段")
        for not_a_mapping in ([], "x", 42, None):
            with self.assertRaises(WorkflowError):
                build_workflow(not_a_mapping)

    def test_numeric_strings_and_boundary_values_accepted(self):
        _, p = build_workflow({"steps": "35", "cfg": "4", "width": "1056", "shift": "3.0", "seed": "5", "sage_attention": "1"})
        self.assertEqual((p["steps"], p["cfg"], p["width"], p["shift"], p["seed"]), (35, 4.0, 1056, 3.0, 5))
        self.assertTrue(p["sage_attention"])
        _, p = build_workflow({"steps": 1, "cfg": 15, "shift": 12.0, "upscale_factor": 2.5, "upscale_steps": 60, "upscale_denoise": 0.7})
        self.assertEqual((p["steps"], p["cfg"], p["shift"], p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]),
                         (1, 15.0, 12.0, 2.5, 60, 0.7))
        _, p = build_workflow({"steps": 80, "cfg": 1.0, "shift": 0.5, "upscale_factor": 1.0, "upscale_steps": 4, "upscale_denoise": 0.05})
        self.assertEqual((p["steps"], p["cfg"], p["shift"], p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]),
                         (80, 1.0, 0.5, 1.0, 4, 0.05))
        _, p = build_workflow({"positive": "x" * 8000, "negative": "y" * 8000})
        self.assertEqual((len(p["positive"]), len(p["negative"])), (8000, 8000))
        self.assertIs(type(p["steps"]), int)


# ---------------------------------------------------------------------------
# ComfyUI 图夹具（导入图片参数）
# ---------------------------------------------------------------------------
def q35_single_fast_graph() -> dict:
    """鱼缸 /draw anima3.8b-q35 single-fast：912×1216 + 4x-AnimeSharp ×0.3 = 1.2× + Sage，输出走 PreviewImage（temp）。"""
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "DeltaMix 3.8 1.1 V6.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "AnimaQ35V3ClipLoader", "inputs": {"qwen35_model": "qwen35_4b.safetensors", "clip_format": "Native 0.6 + q4b strong", "native_model": "qwen_3_06b_base.safetensors"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
        "4": {"class_type": "AnimaQ35V3Attach", "inputs": {"model": ["1", 0], "connector": "anima_connector_only.safetensors", "mode_clip": ["2", 0], "sidecar_file": "", "bridge_file": "", "raw_emit": False}},
        "7": {"class_type": "AnimaQ35V3Prompt", "inputs": {"model": ["4", 0], "native_clip": ["2", 0], "qwen35_clip": ["2", 1], "prompt": "1girl, solo, silver hair"}},
        "8": {"class_type": "AnimaQ35V3Prompt", "inputs": {"model": ["4", 0], "native_clip": ["2", 0], "qwen35_clip": ["2", 1], "prompt": "worst quality, low quality"}},
        "9": {"class_type": "PreviewImage", "inputs": {"images": ["28", 0]}},
        "10": {"class_type": "EmptySD3LatentImage", "inputs": {"width": 912, "height": 1216, "batch_size": 1}},
        "11": {"class_type": "KSampler", "inputs": {"model": ["901", 0], "positive": ["7", 0], "negative": ["8", 0], "latent_image": ["10", 0], "seed": 1234567, "steps": 32, "cfg": 4.5, "sampler_name": "er_sde", "scheduler": "beta", "denoise": 1}},
        "14": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
        "21": {"class_type": "UpscaleModelLoader", "inputs": {"model_name": "4x-AnimeSharp.safetensors"}},
        "22": {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["21", 0], "image": ["14", 0]}},
        "23": {"class_type": "ImageScaleBy", "inputs": {"image": ["22", 0], "upscale_method": "lanczos", "scale_by": 0.3}},
        "24": {"class_type": "VAEEncode", "inputs": {"pixels": ["23", 0], "vae": ["3", 0]}},
        "27": {"class_type": "KSampler", "inputs": {"model": ["901", 0], "positive": ["7", 0], "negative": ["8", 0], "latent_image": ["24", 0], "seed": 1234568, "steps": 12, "cfg": 4.5, "sampler_name": "er_sde", "scheduler": "beta", "denoise": 0.35}},
        "28": {"class_type": "VAEDecode", "inputs": {"samples": ["27", 0], "vae": ["3", 0]}},
        "901": {"class_type": "PatchSageAttention", "inputs": {"model": ["4", 0], "backend": "sage"}},
    }


def q35_single_graph() -> dict:
    """Q35 single：1200×1600 + 4x-AnimeSharp ×0.35 = 1.4× + 310 DeltaMixQ35LoraLoader + FaceDetailer，二阶段 cfg 与一阶段不同。"""
    g = q35_single_fast_graph()
    g.pop("9")
    g["10"]["inputs"].update(width=1200, height=1600)
    g["11"]["inputs"]["steps"] = 40
    g["23"]["inputs"]["scale_by"] = 0.35
    g["27"]["inputs"].update(steps=20, cfg=3, denoise=0.32)
    g["310"] = {"class_type": "DeltaMixQ35LoraLoader", "inputs": {"model": ["1", 0], "clip": ["2", 0], "lora_name": "anima_q35_role.safetensors", "strength_model": 0.8, "strength_clip": 0.8}}
    g["4"]["inputs"]["model"] = ["310", 0]
    g["210"] = {"class_type": "UltralyticsDetectorProvider", "inputs": {"model_name": "bbox/face_yolov8m.pt"}}
    g["211"] = {"class_type": "SEGSRangeFilterDetailerHookProvider", "inputs": {"target": "area(=w*h)", "mode": True, "min_value": 0, "max_value": 602112}}
    g["213"] = {"class_type": "FaceDetailer", "inputs": {"image": ["28", 0], "model": ["901", 0], "clip": ["2", 0], "vae": ["3", 0], "positive": ["7", 0], "negative": ["8", 0], "seed": 1234569, "steps": 18, "cfg": 3, "sampler_name": "er_sde", "scheduler": "beta", "denoise": 0.34, "bbox_detector": ["210", 0], "detailer_hook": ["211", 0]}}
    g["38"] = {"class_type": "SaveImage", "inputs": {"images": ["213", 0], "filename_prefix": "interaction/single-haystack/final"}}
    return g


def standard_clip_graph() -> dict:
    """anima2b-v30 形态：CLIPLoader + CLIPTextEncode + ModelSamplingAuraFlow(shift 3.5) + 纯 ImageScaleBy 1.2× 二阶段。"""
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "oneObsessionAnima_v30.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_3_06b_base.safetensors", "type": "stable_diffusion", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
        "98": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 3.5}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"text": "1girl, solo", "clip": ["2", 0]}},
        "8": {"class_type": "CLIPTextEncode", "inputs": {"text": "lowres", "clip": ["2", 0]}},
        "10": {"class_type": "EmptySD3LatentImage", "inputs": {"width": 1056, "height": 1408, "batch_size": 1}},
        "11": {"class_type": "KSampler", "inputs": {"model": ["98", 0], "positive": ["7", 0], "negative": ["8", 0], "latent_image": ["10", 0], "seed": 99, "steps": 40, "cfg": 4.5, "sampler_name": "er_sde", "scheduler": "beta", "denoise": 1}},
        "14": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
        "23": {"class_type": "ImageScaleBy", "inputs": {"image": ["14", 0], "upscale_method": "lanczos", "scale_by": 1.2}},
        "24": {"class_type": "VAEEncode", "inputs": {"pixels": ["23", 0], "vae": ["3", 0]}},
        "25": {"class_type": "CLIPTextEncode", "inputs": {"text": "1girl, solo", "clip": ["2", 0]}},
        "26": {"class_type": "CLIPTextEncode", "inputs": {"text": "lowres", "clip": ["2", 0]}},
        "27": {"class_type": "KSampler", "inputs": {"model": ["98", 0], "positive": ["25", 0], "negative": ["26", 0], "latent_image": ["24", 0], "seed": 100, "steps": 8, "cfg": 4.5, "sampler_name": "er_sde", "scheduler": "beta", "denoise": 0.3}},
        "28": {"class_type": "VAEDecode", "inputs": {"samples": ["27", 0], "vae": ["3", 0]}},
        "38": {"class_type": "SaveImage", "inputs": {"images": ["28", 0], "filename_prefix": "interaction/single-haystack/final"}},
    }


def single_stage_graph() -> dict:
    """无二阶段裸图（调参台自身的输出路径）。"""
    g = standard_clip_graph()
    for key in ("23", "24", "25", "26", "27", "28"):
        g.pop(key)
    g["38"]["inputs"].update(images=["14", 0], filename_prefix="comfy-tuner/out")
    return g


def sampler_custom_advanced_graph() -> dict:
    """作者 V6 示例形态：SamplerCustomAdvanced + CFGGuider + KSamplerSelect + BasicScheduler + RandomNoise。"""
    g = q35_single_fast_graph()
    for key in ("9", "21", "22", "23", "24", "27", "28", "901"):
        g.pop(key)
    g["2"]["inputs"]["clip_format"] = "Native q4b + connector"
    g["10"]["inputs"].update(width=1040, height=1520)
    g["11"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["25", 0], "guider": ["28", 0], "sampler": ["26", 0], "sigmas": ["27", 0], "latent_image": ["10", 0]}}
    g["25"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": 777}}
    g["26"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler_ancestral"}}
    g["27"] = {"class_type": "BasicScheduler", "inputs": {"model": ["4", 0], "scheduler": "simple", "steps": 30, "denoise": 1}}
    g["28"] = {"class_type": "CFGGuider", "inputs": {"model": ["4", 0], "positive": ["7", 0], "negative": ["8", 0], "cfg": 5}}
    g["38"] = {"class_type": "SaveImage", "inputs": {"images": ["14", 0], "filename_prefix": "ComfyUI"}}
    return g


def fast_pipeline_graph() -> dict:
    """anima3.8b single-fast 形态：一阶段 → 解码再编码（同分辨率）→ 二阶段精修 → 末尾纯放大（无三次采样），输出走 PreviewImage。"""
    g = standard_clip_graph()
    g.pop("98")
    for key in ("23", "24", "25", "26", "27", "28", "38"):
        g.pop(key)
    g["11"]["inputs"].update(model=["901", 0], steps=28)
    g["70"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["14", 0], "vae": ["3", 0]}}
    g["71"] = {"class_type": "CLIPTextEncode", "inputs": {"text": "1girl, solo", "clip": ["2", 0]}}
    g["72"] = {"class_type": "CLIPTextEncode", "inputs": {"text": "lowres", "clip": ["2", 0]}}
    g["73"] = {"class_type": "KSampler", "inputs": {"model": ["901", 0], "positive": ["71", 0], "negative": ["72", 0], "latent_image": ["70", 0], "seed": 100, "steps": 10, "cfg": 4.5, "sampler_name": "er_sde", "scheduler": "beta", "denoise": 0.35}}
    g["74"] = {"class_type": "VAEDecode", "inputs": {"samples": ["73", 0], "vae": ["3", 0]}}
    g["9"] = {"class_type": "PreviewImage", "inputs": {"images": ["74", 0]}}
    g["90"] = {"class_type": "UpscaleModelLoader", "inputs": {"model_name": "4x-AnimeSharp.safetensors"}}
    g["91"] = {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["90", 0], "image": ["74", 0]}}
    g["92"] = {"class_type": "ImageScaleBy", "inputs": {"image": ["91", 0], "upscale_method": "lanczos", "scale_by": 0.3}}
    g["901"] = {"class_type": "PatchSageAttention", "inputs": {"model": ["1", 0], "backend": "sage"}}
    return g


def wan_pipeline_graph() -> dict:
    """主鱼 Wan 管线形态：一阶段 latent 来自 VAEEncode(YugangDashScopeImage)，输出存 output/yugang/wan-v8。"""
    g = single_stage_graph()
    g["1"]["inputs"]["unet_name"] = "Wan + DeltaMix 3.8B V8.safetensors"
    g["38"]["inputs"]["filename_prefix"] = "yugang/wan-v8/final"
    g["50"] = {"class_type": "YugangDashScopeImage", "inputs": {"model": "wan2.7-image", "prompt": "layout", "width": 1200, "height": 1600, "seed": 1, "base_url": "internal"}}
    g["51"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["50", 0], "vae": ["3", 0]}}
    g["11"]["inputs"]["latent_image"] = ["51", 0]
    return g


def history_entry(number: int, prompt_id: str, graph, images, node_id: str = "38") -> dict:
    return {"prompt": [number, prompt_id, graph, {}, []], "outputs": {node_id: {"images": images}},
            "status": {"status_str": "success", "completed": True}}


class GraphExtractTest(unittest.TestCase):
    def extract(self, graph):
        return srv.extract_params_from_comfy_graph(graph)

    def test_q35_single_fast(self):
        r = self.extract(q35_single_fast_graph())
        p = r["params"]
        self.assertEqual(set(p), set(srv.DEFAULT_PARAMS), "params 键集必须与表单一致")
        self.assertEqual(p["unet_name"], "DeltaMix 3.8 1.1 V6.safetensors")
        self.assertEqual(p["q35_mode"], "Native 0.6 + q4b strong")
        self.assertEqual((p["width"], p["height"]), (912, 1216))
        self.assertEqual((p["steps"], p["cfg"], p["sampler_name"], p["scheduler"], p["seed"]), (32, 4.5, "er_sde", "beta", 1234567))
        self.assertEqual((p["positive"], p["negative"]), ("1girl, solo, silver hair", "worst quality, low quality"))
        self.assertTrue(p["sage_attention"])
        self.assertIsNone(p["shift"])
        self.assertEqual((p["upscaler"], p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]), ("4x-AnimeSharp.safetensors", 1.2, 12, 0.35))
        self.assertEqual(r["warnings"], [])
        self.assertEqual(r["summary"]["positive"], "1girl, solo, silver hair")
        self.assertEqual((r["summary"]["width"], r["summary"]["steps"], r["summary"]["cfg"], r["summary"]["unet_name"]), (912, 32, 4.5, "DeltaMix 3.8 1.1 V6.safetensors"))
        # 导入结果必须能直接喂给 build_workflow（seed 不被随机化、Q35 与超分链路保持）
        wf, normalized = build_workflow(p)
        self.assertEqual(normalized["seed"], 1234567)
        self.assertEqual(wf["2"]["class_type"], "AnimaQ35V3ClipLoader")
        self.assertEqual(wf["21"]["inputs"]["model_name"], "4x-AnimeSharp.safetensors")
        self.assertAlmostEqual(wf["23"]["inputs"]["scale_by"], 0.3, places=3)

    def test_q35_single_with_lora_and_facedetailer(self):
        r = self.extract(q35_single_graph())
        p, w = r["params"], r["warnings"]
        self.assertEqual((p["width"], p["height"]), (1200, 1600))
        self.assertEqual(p["steps"], 40)
        self.assertEqual((p["upscaler"], p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]), ("4x-AnimeSharp.safetensors", 1.4, 20, 0.32))
        self.assertEqual(p["cfg"], 4.5, "一阶段 cfg 为主")
        self.assertTrue(any("DeltaMixQ35LoraLoader" in s and "anima_q35_role.safetensors" in s for s in w), w)
        self.assertTrue(any("FaceDetailer" in s and "面部修复" in s for s in w), w)
        self.assertTrue(any("二阶段 cfg=3" in s and "4.5" in s for s in w), w)
        self.assertFalse(any("其他未映射" in s for s in w), "FaceDetailer 配套的检测器节点不再重复提示")

    def test_hd_extra_upscale_after_stage_two_is_reported(self):
        g = q35_single_graph()
        g["95"] = {"class_type": "UpscaleModelLoader", "inputs": {"model_name": "4x-AnimeSharp.safetensors"}}
        g["96"] = {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["95", 0], "image": ["28", 0]}}
        g["97"] = {"class_type": "ImageScaleBy", "inputs": {"image": ["96", 0], "upscale_method": "lanczos", "scale_by": 0.5}}
        g["213"]["inputs"]["image"] = ["97", 0]
        r = self.extract(g)
        self.assertEqual(r["params"]["upscaler"], "4x-AnimeSharp.safetensors", "只取二阶段前的那一级")
        self.assertEqual(r["params"]["upscale_factor"], 1.4)
        self.assertTrue(any("位于二阶段之后" in s and "4x-AnimeSharp" in s for s in r["warnings"]), r["warnings"])

    def test_single_stage_without_upscale(self):
        r = self.extract(single_stage_graph())
        p = r["params"]
        self.assertEqual(p["upscaler"], "none")
        self.assertEqual((p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]),
                         (srv.DEFAULT_PARAMS["upscale_factor"], srv.DEFAULT_PARAMS["upscale_steps"], srv.DEFAULT_PARAMS["upscale_denoise"]))
        self.assertEqual((p["steps"], p["cfg"], p["shift"], p["sage_attention"], p["q35_mode"], p["seed"]), (40, 4.5, 3.5, False, "", 99))
        self.assertEqual((p["unet_name"], p["positive"], p["negative"]), ("oneObsessionAnima_v30.safetensors", "1girl, solo", "lowres"))
        self.assertEqual(r["warnings"], [])

    def test_standard_clip_text_encode_with_lanczos_second_pass(self):
        r = self.extract(standard_clip_graph())
        p = r["params"]
        self.assertEqual(p["q35_mode"], "")
        self.assertEqual(p["shift"], 3.5)
        self.assertFalse(p["sage_attention"])
        self.assertEqual((p["upscaler"], p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]), ("lanczos", 1.2, 8, 0.3))
        self.assertEqual((p["steps"], p["cfg"], p["seed"]), (40, 4.5, 99))
        self.assertEqual(r["warnings"], [])

    def test_sampler_custom_advanced_cfgguider(self):
        r = self.extract(sampler_custom_advanced_graph())
        p = r["params"]
        self.assertEqual((p["steps"], p["cfg"], p["sampler_name"], p["scheduler"], p["seed"]), (30, 5, "euler_ancestral", "simple", 777))
        self.assertEqual((p["width"], p["height"]), (1040, 1520))
        self.assertEqual(p["q35_mode"], "Native q4b + connector")
        self.assertEqual(p["upscaler"], "none")
        self.assertFalse(p["sage_attention"])
        self.assertEqual((p["positive"], p["negative"]), ("1girl, solo, silver hair", "worst quality, low quality"))
        self.assertEqual(r["warnings"], [])

    def test_kadvanced_uses_noise_seed_and_reports_split_schedule(self):
        """krea2 形态：两个 KSamplerAdvanced 按步数区间拆分同一次生成（0-2 / 2-8），seed 在 noise_seed。"""
        g = single_stage_graph()
        g["7"] = {"class_type": "KSamplerAdvanced", "inputs": {"model": ["98", 0], "add_noise": "enable", "noise_seed": 1234567, "steps": 8, "cfg": 2.5, "sampler_name": "euler", "scheduler": "simple", "positive": ["7x", 0], "negative": ["8x", 0], "latent_image": ["10", 0], "start_at_step": 0, "end_at_step": 2, "return_with_leftover_noise": "enable"}}
        g["7x"] = {"class_type": "CLIPTextEncode", "inputs": {"text": "1girl, solo", "clip": ["2", 0]}}
        g["8x"] = {"class_type": "CLIPTextEncode", "inputs": {"text": "lowres", "clip": ["2", 0]}}
        g["13"] = {"class_type": "KSamplerAdvanced", "inputs": {"model": ["98", 0], "add_noise": "disable", "noise_seed": 1234567, "steps": 8, "cfg": 1, "sampler_name": "euler", "scheduler": "simple", "positive": ["7x", 0], "negative": ["8x", 0], "latent_image": ["7", 0], "start_at_step": 2, "end_at_step": 10000, "return_with_leftover_noise": "disable"}}
        g.pop("11")
        g["14"]["inputs"]["samples"] = ["13", 0]
        r = self.extract(g)
        p, w = r["params"], r["warnings"]
        self.assertEqual((p["seed"], p["steps"], p["cfg"], p["sampler_name"], p["scheduler"]), (1234567, 8, 2.5, "euler", "simple"))
        self.assertEqual(p["upscaler"], "none")
        self.assertTrue(any("不属于一 / 二阶段" in s and "13" in s for s in w), w)
        self.assertFalse(any("seed 缺失" in s for s in w), w)

    def test_image_scale_by_only_maps_to_lanczos(self):
        g = standard_clip_graph()
        g["23"]["inputs"].update(upscale_method="bilinear", scale_by=1.5)
        r = self.extract(g)
        self.assertEqual((r["params"]["upscaler"], r["params"]["upscale_factor"]), ("lanczos", 1.5))
        self.assertTrue(any("bilinear" in s and "lanczos" in s for s in r["warnings"]), r["warnings"])

    def test_fast_pipeline_same_resolution_refine(self):
        r = self.extract(fast_pipeline_graph())
        p = r["params"]
        self.assertEqual((p["upscaler"], p["upscale_factor"], p["upscale_steps"], p["upscale_denoise"]), ("lanczos", 1.0, 10, 0.35))
        self.assertTrue(p["sage_attention"])
        self.assertIsNone(p["shift"])
        self.assertEqual((p["steps"], p["seed"]), (28, 99), "一阶段参数来自首个 KSampler")
        self.assertTrue(any("同分辨率" in s for s in r["warnings"]), r["warnings"])
        self.assertTrue(any("位于二阶段之后" in s and "4x-AnimeSharp" in s for s in r["warnings"]), r["warnings"])

    def test_upscale_model_multiplier(self):
        g = standard_clip_graph()
        g["21"] = {"class_type": "UpscaleModelLoader", "inputs": {"model_name": "2x-MonoEdge.pth"}}
        g["22"] = {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["21", 0], "image": ["14", 0]}}
        g["23"]["inputs"].update(image=["22", 0], scale_by=0.6)
        r = self.extract(g)
        self.assertEqual((r["params"]["upscaler"], r["params"]["upscale_factor"]), ("2x-MonoEdge.pth", 1.2), "2x 模型 × 0.6")
        self.assertFalse(any("倍率" in s for s in r["warnings"]))
        g["21"]["inputs"]["model_name"] = "RealESRGAN_x4plus.pth"
        r = self.extract(g)
        self.assertEqual(r["params"]["upscale_factor"], 2.4, "无法判断倍率时按 4x 估算")
        self.assertTrue(any("无法从超分模型名判断倍率" in s and "RealESRGAN_x4plus.pth" in s for s in r["warnings"]), r["warnings"])
        g["23"]["inputs"]["scale_by"] = 0.8
        r = self.extract(g)
        self.assertEqual(r["params"]["upscale_factor"], 2.5, "超过调参台上限 2.5× 时截断")
        self.assertTrue(any("超出调参台上限" in s for s in r["warnings"]))

    def test_out_of_range_values_are_clamped_with_warnings(self):
        g = single_stage_graph()
        g["11"]["inputs"].update(steps=100, cfg=20, seed=-5)
        g["10"]["inputs"].update(width=3000, height=100)
        g["98"] = {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 20}}
        g["11"]["inputs"]["model"] = ["98", 0]
        r = self.extract(g)
        p, w = r["params"], r["warnings"]
        self.assertEqual((p["steps"], p["cfg"], p["shift"]), (80, 15.0, 12.0))
        self.assertEqual((p["width"], p["height"]), (2560, 256))
        self.assertEqual(p["seed"], -1, "非法 seed 回退为随机")
        for fragment in ("steps=100", "cfg=20", "width=3000", "height=100", "shift=20", "seed 缺失或非法"):
            self.assertTrue(any(fragment in s for s in w), f"缺少提示：{fragment}")

    def test_wan_pipeline_reads_size_from_img2img_origin(self):
        r = self.extract(wan_pipeline_graph())
        p, w = r["params"], r["warnings"]
        self.assertEqual((p["width"], p["height"]), (1200, 1600))
        self.assertEqual(p["unet_name"], "Wan + DeltaMix 3.8B V8.safetensors")
        self.assertEqual(p["upscaler"], "none")
        self.assertTrue(any("YugangDashScopeImage" in s and "图生图" in s for s in w), w)
        self.assertTrue(any("图生图输入节点" in s for s in w), w)
        self.assertFalse(any("internal" in s for s in w), "节点里的 base_url 等无关参数绝不外泄到提示")

    def test_unsupported_nodes_are_all_reported(self):
        g = single_stage_graph()
        g["40"] = {"class_type": "LoraLoader", "inputs": {"model": ["1", 0], "clip": ["2", 0], "lora_name": "style_lora.safetensors"}}
        g["41"] = {"class_type": "AnimaLoRARemapTagLoader", "inputs": {"model": ["40", 0], "clip": ["2", 0], "text": "<lora:anima_role.safetensors:0.8>"}}
        g["42"] = {"class_type": "LoadImage", "inputs": {"image": "ref.png"}}
        g["43"] = {"class_type": "IPAdapterAdvanced", "inputs": {"model": ["1", 0], "image": ["42", 0]}}
        g["44"] = {"class_type": "CLIPVisionLoader", "inputs": {"clip_name": "x.safetensors"}}
        g["45"] = {"class_type": "ControlNetApplyAdvanced", "inputs": {"positive": ["7", 0], "negative": ["8", 0], "control_net": ["46", 0]}}
        g["46"] = {"class_type": "ControlNetLoader", "inputs": {"control_net_name": "cn.safetensors"}}
        g["47"] = {"class_type": "FooCustomNode", "inputs": {"x": 1}}
        g["11"]["inputs"]["model"] = ["41", 0]
        w = self.extract(g)["warnings"]
        self.assertTrue(any("含 LoRA" in s and "style_lora.safetensors（LoraLoader）" in s and "anima_role.safetensors（AnimaLoRARemapTagLoader）" in s for s in w), w)
        self.assertTrue(any("LoadImage" in s and "ref.png" in s for s in w), w)
        self.assertTrue(any("IPAdapter / CLIPVision" in s for s in w), w)
        self.assertTrue(any("ControlNet" in s for s in w), w)
        self.assertTrue(any("其他未映射节点" in s and "FooCustomNode" in s and "ControlNetLoader" not in s for s in w), w)

    def test_invalid_graphs_rejected(self):
        for bad in (None, [], "text", 42, {}, {"1": "x"}, {"nodes": [], "links": []}, {"1": {"class_type": "Note", "inputs": {}}}):
            with self.assertRaises(srv.GraphError, msg=repr(bad)):
                srv.extract_params_from_comfy_graph(bad)
        big = single_stage_graph()
        big["pad"] = {"class_type": "Note", "inputs": {"text": "x" * (256 * 1024)}}
        with self.assertRaises(srv.GraphError):
            srv.extract_params_from_comfy_graph(big)

    def test_broken_nodes_are_skipped_with_warning(self):
        g = single_stage_graph()
        g["junk"] = "not a node"
        g["x"] = {"class_type": "Note"}
        r = self.extract(g)
        self.assertEqual(r["params"]["seed"], 99)
        self.assertTrue(r["warnings"][0].startswith("忽略 1 个缺损节点：junk"), r["warnings"])

    def test_checkpoint_loader_falls_back_to_default_unet(self):
        g = single_stage_graph()
        g.pop("1")
        g["0"] = {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "animagine.safetensors"}}
        g["11"]["inputs"]["model"] = ["0", 0]
        r = self.extract(g)
        self.assertEqual(r["params"]["unet_name"], srv.DEFAULT_PARAMS["unet_name"])
        self.assertTrue(any("CheckpointLoaderSimple" in s and "animagine.safetensors" in s for s in r["warnings"]), r["warnings"])

    def test_infer_source_labels(self):
        self.assertEqual(srv.infer_graph_source(single_stage_graph(), "comfy-tuner", "output"), "tuner")
        self.assertEqual(srv.infer_graph_source(q35_single_fast_graph(), "", "temp"), "draw-fast")
        self.assertEqual(srv.infer_graph_source(fast_pipeline_graph(), "", "temp"), "draw-fast")
        self.assertEqual(srv.infer_graph_source(q35_single_graph(), "interaction/single-haystack", "output"), "draw-single-hd")
        self.assertEqual(srv.infer_graph_source(standard_clip_graph(), "interaction/single-haystack", "output"), "draw-single")
        self.assertEqual(srv.infer_graph_source(wan_pipeline_graph(), "yugang/wan-v8", "output"), "draw-wan")
        fast_wan = wan_pipeline_graph()
        fast_wan.pop("38")
        self.assertEqual(srv.infer_graph_source(fast_wan, "", "temp"), "draw-wan-fast")
        self.assertEqual(srv.infer_graph_source({}, "", "temp"), "temp")
        self.assertEqual(srv.infer_graph_source(None, "x", "output"), "comfy")

    def test_safe_view_target(self):
        self.assertEqual(srv.safe_view_target("a.png", "comfy-tuner/sub dir", "temp"), ("a.png", "comfy-tuner/sub dir", "temp"))
        self.assertEqual(srv.safe_view_target("a.PNG", None, "output"), ("a.PNG", "", "output"))
        bad = [
            ("a.png", "", "input"), ("a.txt", "", "output"), ("../a.png", "", "output"), ("a.png", "../x", "output"),
            ("a.png", "/x", "output"), ("a.png", "a\\b", "output"), (".a.png", "", "output"), ("a.png", "", "OUTPUT"),
            ("a.png", "", "output/.."), ("", "", "output"), (None, "", "output"), ("a.png", "a//b", "output"),
            ("a.png", "a/../b", "output"), ("a.png", "a/b/c/d/e/f/g/h/i", "output"), ("a\x00.png", "", "output"),
            ("a.png", "a\nb", "output"), ("a.png", " a", "output"), ("a;png", "", "output"), ("a\"png", "", "output"),
            ("x" * 300 + ".png", "", "output"),
        ]
        for target in bad:
            with self.assertRaises(srv.ViewTargetError, msg=repr(target)):
                srv.safe_view_target(*target)

    def test_recent_images_from_history_filters_and_sorts(self):
        history = {
            "p3": history_entry(3, "p3", single_stage_graph(), [{"filename": "out_00001_.png", "subfolder": "comfy-tuner", "type": "output"}]),
            "p5": history_entry(5, "p5", q35_single_fast_graph(), [
                {"filename": "ComfyUI_temp_a_.png", "subfolder": "", "type": "temp"},
                {"filename": "../evil.png", "subfolder": "", "type": "output"},
                {"filename": "notes.txt", "subfolder": "", "type": "output"},
                {"filename": "c.png", "subfolder": "", "type": "input"},
            ]),
            "p4": history_entry(4, "p4", q35_single_graph(), [{"filename": "final_00003_.png", "subfolder": "interaction/single-haystack", "type": "output"}]),
            "p8": {"prompt": [8, "p8", None, {}, []], "outputs": {"38": {"images": [{"filename": "b.png", "subfolder": "", "type": "output"}]}}},
            "p9": {"prompt": [9, "p9", {}, {}, []], "outputs": {}},
            "junk": "nope",
        }
        items = srv.recent_images_from_history(history)
        self.assertEqual([(item["number"], item["source"]) for item in items], [(8, "comfy"), (5, "draw-fast"), (4, "draw-single-hd"), (3, "tuner")])
        self.assertIsNone(items[0]["params"])
        self.assertIn("不含工作流参数", items[0]["warnings"][0])
        self.assertEqual(items[1]["preview_url"], "/api/comfy-view?filename=ComfyUI_temp_a_.png&subfolder=&type=temp")
        self.assertEqual((items[1]["type"], items[1]["subfolder"]), ("temp", ""))
        self.assertEqual(items[1]["params"]["upscale_factor"], 1.2)
        self.assertEqual(items[2]["preview_url"], "/api/comfy-view?filename=final_00003_.png&subfolder=interaction%2Fsingle-haystack&type=output")
        self.assertTrue(any("FaceDetailer" in s for s in items[2]["warnings"]))
        self.assertEqual((items[3]["params"]["seed"], items[3]["prompt_id"]), (99, "p3"))
        self.assertEqual(srv.recent_images_from_history(None), [])
        self.assertEqual(srv.recent_images_from_history([]), [])


def _http_history_fixture() -> dict:
    return {
        "tuner-1": history_entry(3, "tuner-1", single_stage_graph(), [{"filename": "out_00007_.png", "subfolder": "comfy-tuner", "type": "output"}]),
        "fast-1": history_entry(5, "fast-1", q35_single_fast_graph(), [{"filename": "ComfyUI_temp_xyz_00001_.png", "subfolder": "", "type": "temp"}], node_id="9"),
        "single-1": history_entry(4, "single-1", q35_single_graph(), [{"filename": "final_00003_.png", "subfolder": "interaction/single-haystack", "type": "output"}]),
        "wan-1": history_entry(6, "wan-1", wan_pipeline_graph(), [{"filename": "final_00001_.png", "subfolder": "yugang/wan-v8", "type": "output"}]),
        "mixed-1": history_entry(7, "mixed-1", {}, [
            {"filename": "ok_00001_.png", "subfolder": "", "type": "output"},
            {"filename": "../secret.png", "subfolder": "", "type": "output"},
            {"filename": "notes.txt", "subfolder": "", "type": "output"},
            {"filename": "a.png", "subfolder": "", "type": "input"},
            {"filename": "b.png", "subfolder": "/abs", "type": "output"},
        ]),
        "nograph-1": {"prompt": [8, "nograph-1", None, {}, []], "outputs": {"38": {"images": [{"filename": "b.png", "subfolder": "", "type": "output"}]}}},
    }


# ---------------------------------------------------------------------------
# 认证
# ---------------------------------------------------------------------------
class AuthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="comfy-tuner-test-auth-")
        self.auth_file = os.path.join(self.tmp, "auth.json")
        self.data_dir = os.path.join(self.tmp, "data")
        self.server, self.base = start_tuner(self.auth_file, self.data_dir, f"http://127.0.0.1:{closed_port()}")

    def tearDown(self):
        self.server.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_unconfigured_fails_closed(self):
        status, _, body = http_request(self.base, "GET", "/api/history")
        self.assertEqual((status, body), (503, {"error": "auth_not_configured", "detail": body["detail"]}))
        self.assertEqual(body["error"], "auth_not_configured")
        status, _, body = http_request(self.base, "GET", "/api/me")
        self.assertEqual((status, body), (200, {"authenticated": False, "configured": False}))
        status, _, body = http_request(self.base, "GET", "/api/health")
        self.assertEqual((status, body), (200, {"ok": True}))
        status, cookie, body, _ = login(self.base, PASSWORD)
        self.assertEqual(status, 503)
        self.assertIsNone(cookie)
        self.assertEqual(body["error"], "auth_not_configured")
        status, headers, body = http_request(self.base, "GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])
        # 写入无效文件同样 fail closed
        with open(self.auth_file, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        status, _, body = http_request(self.base, "GET", "/api/me")
        self.assertEqual((status, body["configured"]), (200, False))
        status, _, body = http_request(self.base, "GET", "/api/history")
        self.assertEqual(status, 503)
        with open(self.auth_file, "w", encoding="utf-8") as handle:
            json.dump({"salt": "zz", "hash": "00", "iterations": "many", "cookie_secret": ""}, handle)
        status, _, body = http_request(self.base, "GET", "/api/me")
        self.assertFalse(body["configured"])

    def test_login_logout_cookie_and_tamper(self):
        write_auth(self.auth_file, PASSWORD)
        status, _, body = http_request(self.base, "GET", "/api/me")
        self.assertEqual((status, body), (200, {"authenticated": False, "configured": True}))

        status, cookie, body, _ = login(self.base, "wrong-password")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"], "bad_password")
        self.assertIsNone(cookie)

        status, cookie, body, headers = login(self.base, PASSWORD)
        self.assertEqual(status, 200)
        self.assertEqual(body, {"authenticated": True, "configured": True})
        self.assertTrue(cookie)
        set_cookie = headers["set-cookie"]
        for fragment in (f"{srv.COOKIE_NAME}=", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"):
            self.assertIn(fragment, set_cookie)
        self.assertNotIn("Secure", set_cookie)
        self.assertNotIn(PASSWORD, set_cookie)

        status, _, body = http_request(self.base, "GET", "/api/me", cookie=cookie)
        self.assertEqual(body, {"authenticated": True, "configured": True})
        status, _, body = http_request(self.base, "GET", "/api/history", cookie=cookie)
        self.assertEqual((status, body), (200, {"jobs": []}))

        status, _, body = http_request(self.base, "GET", "/api/history")
        self.assertEqual(status, 401)
        status, _, body = http_request(self.base, "POST", "/api/generate", {"steps": 1})
        self.assertEqual(status, 401)
        status, _, body = http_request(self.base, "GET", "/api/images/abcdef12.png")
        self.assertEqual(status, 401)

        # 篡改 Cookie：改签名、改过期时间、乱码、别的 Cookie 名
        expires, nonce, signature = cookie.split(".")
        tampered = [
            f"{expires}.{nonce}.{'0' if signature[0] != '0' else '1'}{signature[1:]}",
            f"{int(expires) + 999999}.{nonce}.{signature}",
            f"{expires}.{nonce}x.{signature}",
            "garbage",
            "",
            f"{expires}.{nonce}",
        ]
        for value in tampered:
            status, _, body = http_request(self.base, "GET", "/api/me", cookie=value)
            self.assertEqual(body["authenticated"], False, f"篡改 Cookie 不应通过：{value!r}")
            status, _, _ = http_request(self.base, "GET", "/api/history", cookie=value)
            self.assertEqual(status, 401, value)
        status, _, body = http_request(self.base, "GET", "/api/me", cookie=cookie, headers={"Cookie": f"other=1; {srv.COOKIE_NAME}={cookie}"})
        self.assertTrue(body["authenticated"])

        # 过期 Cookie 拒认
        self.assertEqual(self.server.auth.verify_cookie(f"1.{nonce}.{signature}"), False)
        self.assertEqual(self.server.auth.verify_cookie(cookie), True)

        # 退出登录
        status, headers, body = http_request(self.base, "POST", "/api/logout", {}, cookie=cookie)
        self.assertEqual((status, body), (200, {"ok": True}))
        self.assertIn("Max-Age=0", headers["set-cookie"])
        self.assertIn(f"{srv.COOKIE_NAME}=;", headers["set-cookie"])
        status, _, body = http_request(self.base, "GET", "/api/me")
        self.assertEqual(body["authenticated"], False)

    def test_hot_reload_invalidates_old_sessions(self):
        write_auth(self.auth_file, "first-pass")
        _, cookie, _, _ = login(self.base, "first-pass")
        self.assertTrue(cookie)
        status, _, body = http_request(self.base, "GET", "/api/me", cookie=cookie)
        self.assertTrue(body["authenticated"])
        # 改口令（原子替换）：旧 Cookie 立即失效，新口令立即生效，无需重启
        write_auth(self.auth_file, "second-pass")
        status, _, body = http_request(self.base, "GET", "/api/me", cookie=cookie)
        self.assertEqual((status, body), (200, {"authenticated": False, "configured": True}))
        status, cookie2, _, _ = login(self.base, "first-pass")
        self.assertEqual(status, 401)
        status, cookie2, _, _ = login(self.base, "second-pass")
        self.assertEqual(status, 200)
        self.assertTrue(cookie2)
        self.assertTrue(self.server.auth.verify_cookie(cookie2))
        # 删除文件 → fail closed
        os.remove(self.auth_file)
        status, _, body = http_request(self.base, "GET", "/api/me", cookie=cookie2)
        self.assertEqual((status, body["configured"]), (200, False))
        status, _, _ = http_request(self.base, "GET", "/api/history", cookie=cookie2)
        self.assertEqual(status, 503)
        # 写回 → 立即恢复
        write_auth(self.auth_file, "third-pass")
        status, _, body = http_request(self.base, "GET", "/api/me", cookie=cookie2)
        self.assertEqual(body, {"authenticated": False, "configured": True})
        status, cookie3, _, _ = login(self.base, "third-pass")
        self.assertEqual(status, 200)

    def test_rate_limit_429(self):
        write_auth(self.auth_file, PASSWORD)
        auth = self.server.auth
        auth.clear_failures("127.0.0.1")
        for attempt in range(srv.LOGIN_MAX_FAILURES):
            status, _, body, _ = login(self.base, "nope")
            self.assertEqual(status, 401, f"第 {attempt + 1} 次失败应 401")
        status, cookie, body, headers = login(self.base, PASSWORD)  # 即使口令正确也拒绝
        self.assertEqual(status, 429)
        self.assertEqual(body["error"], "too_many_attempts")
        self.assertIsNone(cookie)
        self.assertIn("retry-after", headers)
        self.assertGreater(int(headers["retry-after"]), 0)
        self.assertLessEqual(int(headers["retry-after"]), srv.LOGIN_WINDOW_S + 2)
        status, _, body = http_request(self.base, "GET", "/api/me")
        self.assertEqual((status, body), (200, {"authenticated": False, "configured": True}))  # 限流不影响已登录 / 探测接口
        auth.clear_failures("127.0.0.1")
        status, cookie, _, _ = login(self.base, PASSWORD)
        self.assertEqual(status, 200)
        self.assertTrue(cookie)
        # 登录成功会清空该 IP 的失败计数
        auth.record_failure("10.0.0.9")
        self.assertEqual(auth.retry_after("10.0.0.9"), 0)
        auth.clear_failures("10.0.0.9")

    def test_login_request_validation(self):
        write_auth(self.auth_file, PASSWORD)
        status, _, body = http_request(self.base, "POST", "/api/login", b"not json")
        self.assertEqual(status, 400)
        status, _, body = http_request(self.base, "POST", "/api/login", {"password": ""})
        self.assertEqual(status, 400)
        status, _, body = http_request(self.base, "POST", "/api/login", {})
        self.assertEqual(status, 400)
        status, _, body = http_request(self.base, "POST", "/api/login", {"password": "x" * 2000})
        self.assertEqual(status, 400)
        status, _, body = http_request(self.base, "POST", "/api/login", b"{}", headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 415)
        status, _, body = http_request(self.base, "POST", "/api/login", {"password": PASSWORD})
        self.assertEqual(status, 200)
        self.assertEqual(self.server.auth.retry_after("127.0.0.1"), 0)


# ---------------------------------------------------------------------------
# 端到端 HTTP API（mock ComfyUI）
# ---------------------------------------------------------------------------
class HttpApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="comfy-tuner-test-api-")
        cls.auth_file = os.path.join(cls.tmp, "auth.json")
        write_auth(cls.auth_file, PASSWORD)
        cls.data_dir = os.path.join(cls.tmp, "data")
        cls.comfy = MockComfy(ws_enabled=True, exec_delay=0.4, behavior="success").start()
        cls.server, cls.base = start_tuner(cls.auth_file, cls.data_dir, cls.comfy.url)
        status, cls.cookie, _, _ = login(cls.base, PASSWORD)
        assert status == 200 and cls.cookie, "测试登录失败"

    @classmethod
    def tearDownClass(cls):
        cls.server.close()
        cls.comfy.shutdown()
        cls.comfy.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def get(self, path, cookie=None):
        return http_request(self.base, "GET", path, cookie=self.cookie if cookie is None else cookie)

    def generate(self, **params):
        return http_request(self.base, "POST", "/api/generate", params, cookie=self.cookie)

    # ---- 静态页与安全头 ----
    def test_index_html_served_with_security_headers(self):
        status, headers, body = http_request(self.base, "GET", "/")
        self.assertEqual(status, 200)
        self.assertTrue(headers["content-type"].startswith("text/html"))
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertEqual(headers["x-frame-options"], "DENY")
        self.assertEqual(headers["referrer-policy"], "no-referrer")
        self.assertIn("frame-ancestors 'none'", headers["content-security-policy"])
        self.assertNotIn("python", headers.get("server", "").lower())  # 不泄露 Python 版本
        self.assertIn("comfy-tuner", headers.get("server", "").lower())
        text = body.decode("utf-8")
        self.assertIn("开始生成", text)
        self.assertIn("comfy_tuner", text)
        self.assertNotIn("http://", text, "前端不得引用任何外部地址")
        self.assertNotIn("https://", text, "前端不得引用任何外部 CDN")
        self.assertNotIn("<script src=", text)
        self.assertNotIn("<link ", text.replace('<link rel="icon"', ""))
        status, _, body = http_request(self.base, "GET", "/index.html")
        self.assertEqual(status, 200)
        status, _, _ = http_request(self.base, "GET", "/favicon.ico")
        self.assertEqual(status, 204)
        for path in ("/server.py", "/set_password.py", "/test_server.py", "/../auth.json", "/scripts/comfy-tuner/server.py", "/api/../server.py"):
            status, _, _ = http_request(self.base, "GET", path)
            self.assertEqual(status, 404, f"不得暴露 {path}")

    def test_presets_endpoint_auth_and_fallback(self):
        status, _, body = http_request(self.base, "GET", "/api/presets")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"], "unauthorized")

        status, _, body = self.get("/api/presets")
        self.assertEqual(status, 200)
        self.assertEqual(body["version"], 1)
        self.assertEqual(len(body["presets"]), 10)

        original = self.server.presets_file
        try:
            self.server.presets_file = os.path.join(self.tmp, "missing-presets.json")
            status, _, body = self.get("/api/presets")
            self.assertEqual(status, 200)
            self.assertEqual(body, {"version": 1, "presets": []})

            broken = os.path.join(self.tmp, "broken-presets.json")
            with open(broken, "w", encoding="utf-8") as handle:
                handle.write("{not valid json")
            self.server.presets_file = broken
            status, _, body = self.get("/api/presets")
            self.assertEqual(status, 200)
            self.assertEqual(body, {"version": 1, "presets": []})
        finally:
            self.server.presets_file = original

    def test_health_me_options_status(self):
        status, _, body = http_request(self.base, "GET", "/api/health")
        self.assertEqual((status, body), (200, {"ok": True}))
        status, _, body = self.get("/api/me")
        self.assertEqual(body, {"authenticated": True, "configured": True})
        status, _, body = self.get("/api/status")
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(set(body["queue"]), {"running", "pending"})

        status, _, body = self.get("/api/options")
        self.assertEqual(status, 200)
        # V3 COMBO（UNETLoader）+ 旧列表（KSampler.sampler_name）+ [value, label] 对（scheduler）全部解析
        # 置顶：默认底模 → Anima 族（含 anima 子串）→ Krea2 → Qwen Image → 其他（NovaAnimeAMV70 不含 anima，归其他组）
        self.assertEqual(body["unet_names"], [
            "oneObsessionAnima_v30.safetensors", "Anima-Aesthetic-v1.1-v30e25.safetensors",
            "krea2_anime_tuned_raw_fp8_scaled.safetensors", "qwen_image_2.1_bf16.safetensors",
            "NovaAnimeAMV70.safetensors", "zzz_other.safetensors",
        ])
        self.assertEqual(body["samplers"], ["er_sde", "res_2s", "euler", "dpmpp_2m", "lcm"])
        self.assertEqual(body["schedulers"], ["beta", "normal", "simple", "karras"])
        self.assertEqual(body["upscalers"], ["4x_foolhardy_Remacri.safetensors", "zz_up.pth"])
        self.assertEqual(set(body["queue"]), {"running", "pending"})
        self.assertEqual(body["defaults"]["unet_name"], srv.DEFAULT_PARAMS["unet_name"])
        # 旧版列表格式同样可解析
        self.comfy.unet_format = "legacy"
        try:
            status, _, body = self.get("/api/options")
            self.assertEqual(status, 200)
            self.assertEqual(body["unet_names"][0], "oneObsessionAnima_v30.safetensors")
            self.assertEqual(len(body["unet_names"]), 6)
        finally:
            self.comfy.unet_format = "v3"
        # 节点类未安装 → 空列表但不报错
        self.comfy.missing_classes.add("UpscaleModelLoader")
        try:
            status, _, body = self.get("/api/options")
            self.assertEqual(status, 200)
            self.assertEqual(body["upscalers"], [])
        finally:
            self.comfy.missing_classes.clear()

    def test_generate_end_to_end_with_websocket_progress(self):
        self.comfy.behavior = "success"
        self.comfy.ws_enabled = True
        status, _, body = self.generate(
            positive="1girl, solo", negative="lowres", seed=123, steps=20, upscaler="4x_foolhardy_Remacri.safetensors",
            upscale_factor=1.2, sage_attention=True, shift=3.0,
        )
        self.assertEqual(status, 200, body)
        job = body["job"]
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["stage"], "排队中")
        self.assertEqual(job["seed"], 123)
        self.assertEqual(job["width"], 1056)
        self.assertEqual(job["height"], 1408)
        self.assertEqual(job["params"]["upscaler"], "4x_foolhardy_Remacri.safetensors")
        self.assertIsNone(job["image_url"])
        prompt_id = job["prompt_id"]
        with self.comfy.lock:
            sent = self.comfy.prompts[prompt_id]
            client_ids = [b.get("client_id") for b in self.comfy.bodies]
        self.assertIn("client_id", self.comfy.bodies[-1])
        self.assertTrue(all(client_ids))
        self.assertEqual(sent["1"]["inputs"]["unet_name"], "oneObsessionAnima_v30.safetensors")
        self.assertEqual(sent["901"]["inputs"]["backend"], "sage")
        self.assertEqual(sent["98"]["inputs"]["shift"], 3.0)
        self.assertEqual(sent["11"]["inputs"]["seed"], 123)
        self.assertEqual(sent["11"]["inputs"]["steps"], 20)
        self.assertEqual(sent["23"]["inputs"]["scale_by"], 0.3)
        self.assertEqual(sent["27"]["inputs"]["seed"], 124)
        self.assertEqual(sent["38"]["inputs"]["images"], ["28", 0])

        final = wait_terminal(self.base, self.cookie, job["id"])
        self.assertEqual(final["status"], "done", final)
        self.assertEqual(final["stage"], "完成")
        self.assertIsNone(final["error"])
        self.assertEqual(final["image_url"], f"/api/images/{job['id']}.png")
        self.assertEqual((final["width"], final["height"]), (MOCK_W, MOCK_H))
        self.assertEqual(final["seed"], 123)
        self.assertEqual((final["step"], final["max_step"]), (5, 35), "WebSocket 实时进度应被记录，且忽略其他任务的广播")
        self.assertIsInstance(final["elapsed_s"], float)
        self.assertGreaterEqual(final["elapsed_s"], 0.0)
        self.assertEqual(final["params"]["steps"], 20)
        self.assertTrue(os.path.exists(os.path.join(self.data_dir, "images", f"{job['id']}.png")))

        status, headers, data = self.get(final["image_url"])
        self.assertEqual(status, 200)
        self.assertEqual(data, MOCK_PNG)
        self.assertEqual(headers["content-type"], "image/png")
        self.assertEqual(headers["cache-control"], "private, max-age=86400")
        self.assertNotIn("content-disposition", headers)
        status, headers, data = self.get(final["image_url"] + "?download=1")
        self.assertEqual(status, 200)
        self.assertIn("attachment", headers["content-disposition"])

        status, _, body = self.get("/api/history")
        self.assertEqual(status, 200)
        ids = [j["id"] for j in body["jobs"]]
        self.assertEqual(ids[0], job["id"], "历史按倒序，最新在前")
        self.assertTrue(all(isinstance(j["elapsed_s"], float) for j in body["jobs"]))

        status, _, body = http_request(self.base, "DELETE", f"/api/history/{job['id']}", {}, cookie=self.cookie)
        self.assertEqual((status, body), (200, {"ok": True, "id": job["id"]}))
        self.assertFalse(os.path.exists(os.path.join(self.data_dir, "images", f"{job['id']}.png")))
        status, _, _ = self.get(final["image_url"])
        self.assertEqual(status, 404)
        status, _, _ = self.get(f"/api/jobs/{job['id']}")
        self.assertEqual(status, 404)
        status, _, _ = http_request(self.base, "DELETE", f"/api/history/{job['id']}", {}, cookie=self.cookie)
        self.assertEqual(status, 404)
        status, _, body = self.get("/api/history")
        self.assertNotIn(job["id"], [j["id"] for j in body["jobs"]])

    def test_generate_polling_fallback_when_websocket_unavailable(self):
        comfy = MockComfy(ws_enabled=False, exec_delay=0.3).start()
        server, base = start_tuner(self.auth_file, os.path.join(self.tmp, "data-fallback"), comfy.url)
        try:
            status, cookie, _, _ = login(base, PASSWORD)
            self.assertEqual(status, 200)
            status, _, body = http_request(base, "POST", "/api/generate", {"seed": 7, "upscaler": "lanczos"}, cookie=cookie)
            self.assertEqual(status, 200, body)
            final = wait_terminal(base, cookie, body["job"]["id"])
            self.assertEqual(final["status"], "done", final)
            self.assertEqual((final["width"], final["height"]), (MOCK_W, MOCK_H))
            self.assertEqual(final["seed"], 7)
            self.assertEqual(final["image_url"], f"/api/images/{body['job']['id']}.png")
            status, _, data = http_request(base, "GET", final["image_url"], cookie=cookie)
            self.assertEqual((status, data), (200, MOCK_PNG))
            with open(os.path.join(self.tmp, "data-fallback", "history.json"), encoding="utf-8") as handle:
                stored = json.load(handle)
            self.assertEqual(stored[0]["id"], body["job"]["id"])
            self.assertEqual(stored[0]["status"], "done")
        finally:
            server.close()
            comfy.shutdown()
            comfy.server_close()

    def test_execution_error_and_interrupted_states(self):
        self.comfy.behavior = "error"
        try:
            status, _, body = self.generate(seed=1)
            self.assertEqual(status, 200)
            final = wait_terminal(self.base, self.cookie, body["job"]["id"])
            self.assertEqual(final["status"], "failed")
            self.assertIn("CUDA out of memory", final["error"])
            self.assertIn("11", final["error"])
            self.assertIsNone(final["image_url"])
            self.assertFalse(os.path.exists(os.path.join(self.data_dir, "images", f"{body['job']['id']}.png")))
        finally:
            self.comfy.behavior = "interrupted"
        try:
            status, _, body = self.generate(seed=2)
            self.assertEqual(status, 200)
            final = wait_terminal(self.base, self.cookie, body["job"]["id"])
            self.assertEqual(final["status"], "interrupted", final)
            self.assertIsNotNone(final["error"])
        finally:
            self.comfy.behavior = "success"

    def test_rejected_prompt_maps_to_400(self):
        self.comfy.behavior = "reject"
        try:
            status, _, body = self.generate(unet_name="nope.safetensors")
        finally:
            self.comfy.behavior = "success"
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "comfy_rejected")
        self.assertIn("400", body["detail"])
        self.assertIn("node_errors", body["comfy"])
        status, _, body = self.get("/api/history")
        self.assertEqual(status, 200)
        self.assertEqual([j for j in body["jobs"] if j["params"].get("unet_name") == "nope.safetensors"], [], "被拒绝的提交不进历史")

    def test_invalid_params_maps_to_400(self):
        status, _, body = self.generate(steps=0)
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "invalid_params")
        self.assertIn("steps", body["detail"])
        status, _, body = self.generate(width=100)
        self.assertEqual(status, 400)
        status, _, body = http_request(self.base, "POST", "/api/generate", b"{bad", cookie=self.cookie)
        self.assertEqual(status, 400)
        status, _, body = http_request(self.base, "POST", "/api/generate", b"{}", cookie=self.cookie, headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 415)
        status, _, body = http_request(self.base, "POST", "/api/generate", {}, cookie="forged")
        self.assertEqual(status, 401)

    def test_interrupt(self):
        before = self.comfy.interrupts
        status, _, body = http_request(self.base, "POST", "/api/interrupt", {}, cookie=self.cookie)
        self.assertEqual((status, body), (200, {"ok": True}))
        self.assertEqual(self.comfy.interrupts, before + 1)
        status, _, _ = http_request(self.base, "POST", "/api/interrupt", {})
        self.assertEqual(status, 401)

    def test_path_traversal_and_bad_ids(self):
        # 含 .. 段 / 反斜杠的路径在路由前就被折叠判定为不存在（服务端从不做 % 解码，故 %2F 不会被当作分隔符）
        for path in ("/api/history/..", "/api/history/../../etc/passwd", "/api/jobs/..", "/api/images/../auth.json",
                     "/api/../server.py", "/api/history/./abcdef12"):
            status, _, body = http_request(self.base, "DELETE", path, {}, cookie=self.cookie)
            self.assertEqual(status, 404, f"{path} 应判为不存在：{body}")
            status, _, body = self.get(path)
            self.assertEqual(status, 404, f"{path} 应判为不存在：{body}")
        # 字面 id 非法（非 hex、超长、%00、编码的 ../\ 等）→ 400（服务端不做 % 解码，编码分隔符不会被当作路径）
        for path in ("/api/history/..%2F..%2Fetc", "/api/history/zzz", "/api/history/" + "a" * 65, "/api/history/abcdef12%00",
                     "/api/history/..%5C..%5Cetc"):
            status, _, body = http_request(self.base, "DELETE", path, {}, cookie=self.cookie)
            self.assertEqual(status, 400, f"{path} 应被拒绝：{body}")
            self.assertEqual(body["error"], "bad_job_id")
        for path in ("/api/images/..%2F..%2Fetc.png", "/api/images/ABCDEF12.png",
                     "/api/images/..%2Fauth.json.png", "/api/images/" + "g" * 12 + ".png", "/api/images/%2e%2e.png"):
            status, _, body = self.get(path)
            self.assertEqual(status, 400, f"{path} 应被拒绝：{body}")
            self.assertEqual(body["error"], "bad_job_id")
        status, _, _ = self.get("/api/images/noext")
        self.assertEqual(status, 404)
        status, _, _ = self.get("/api/images/")
        self.assertEqual(status, 404)
        status, _, _ = self.get("/api/images/00000000000000000000000000000000.png")
        self.assertEqual(status, 404)
        status, _, _ = self.get("/api/jobs/..%2Fetc")
        self.assertEqual(status, 400)
        status, _, _ = self.get("/api/jobs/00000000-0000-0000-0000-000000000000")
        self.assertEqual(status, 404)
        status, _, _ = self.get("/api/jobs/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")
        self.assertEqual(status, 400)
        status, _, body = self.get("/api/jobs/abcdef12")
        self.assertEqual((status, body["error"]), (404, "not_found"))
        status, _, _ = self.get("/api/unknown")
        self.assertEqual(status, 404)
        status, _, _ = self.get("/api")
        self.assertEqual(status, 404)
        status, _, _ = http_request(self.base, "PUT", "/api/history/abcdef12", b"{}", cookie=self.cookie)
        self.assertEqual(status, 501)
        self.assertTrue(os.path.exists(self.auth_file), "穿越请求不得破坏 auth.json")
        # 数据目录外不得出现任何新文件（只允许 setUpClass / 其它用例创建的已知条目）
        self.assertTrue(set(os.listdir(self.tmp)) <= {"auth.json", "data", "data-fallback", "data-unreach"}, os.listdir(self.tmp))

    # ---- 导入参数 ----
    def test_parse_graph_endpoint(self):
        status, _, body = http_request(self.base, "POST", "/api/parse-graph", {"graph": q35_single_fast_graph()})
        self.assertEqual(status, 401)
        self.assertEqual(body["error"], "unauthorized")
        graph = q35_single_fast_graph()
        for payload in ({"graph": graph}, {"prompt": json.dumps(graph)}, {"graph_json": json.dumps(graph)}):
            status, _, body = http_request(self.base, "POST", "/api/parse-graph", payload, cookie=self.cookie)
            self.assertEqual(status, 200, body)
            self.assertEqual(body["params"]["upscale_factor"], 1.2)
            self.assertEqual(body["params"]["q35_mode"], "Native 0.6 + q4b strong")
            self.assertEqual(body["warnings"], [])
            self.assertEqual((body["summary"]["width"], body["summary"]["steps"]), (912, 32))
        status, _, body = http_request(self.base, "POST", "/api/parse-graph", {"graph": q35_single_graph()}, cookie=self.cookie)
        self.assertEqual(status, 200)
        self.assertTrue(any("FaceDetailer" in w for w in body["warnings"]))
        for payload, code in (({}, "invalid_request"), ({"graph_json": "{bad"}, "invalid_graph"), ({"graph": []}, "invalid_graph"),
                              ({"graph": {}}, "invalid_graph"), ({"graph": {"nodes": [], "links": []}}, "invalid_graph"),
                              ({"graph": "not json"}, "invalid_graph"),
                              ({"prompt": json.dumps({"1": {"class_type": "Note", "inputs": {}}})}, "invalid_graph")):
            status, _, body = http_request(self.base, "POST", "/api/parse-graph", payload, cookie=self.cookie)
            self.assertEqual(status, 400, (payload, body))
            self.assertEqual(body["error"], code)
        status, _, body = http_request(self.base, "POST", "/api/parse-graph", {"prompt": "x" * (256 * 1024)}, cookie=self.cookie)
        self.assertEqual(status, 413)
        self.assertEqual(body["error"], "payload_too_large")
        status, _, body = http_request(self.base, "POST", "/api/parse-graph", b"[]", cookie=self.cookie)
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "bad_json")

    def test_comfy_history_and_comfy_view(self):
        for path in ("/api/comfy-history", "/api/comfy-view?filename=a.png"):
            status, _, body = http_request(self.base, "GET", path)
            self.assertEqual(status, 401)
            self.assertEqual(body["error"], "unauthorized")
        saved = dict(self.comfy.history)
        try:
            self.comfy.history = _http_history_fixture()
            status, _, body = self.get("/api/comfy-history")
            self.assertEqual(status, 200, body)
            items = body["items"]
            self.assertEqual([(i["number"], i["source"]) for i in items],
                             [(8, "comfy"), (7, "comfy"), (6, "draw-wan"), (5, "draw-fast"), (4, "draw-single-hd"), (3, "tuner")])
            self.assertEqual([i["filename"] for i in items],
                             ["b.png", "ok_00001_.png", "final_00001_.png", "ComfyUI_temp_xyz_00001_.png", "final_00003_.png", "out_00007_.png"])
            by_number = {i["number"]: i for i in items}
            self.assertIsNone(by_number[8]["params"])
            self.assertIn("不含工作流参数", by_number[8]["warnings"][0])
            self.assertIsNone(by_number[7]["params"])
            self.assertTrue(by_number[7]["warnings"][0].startswith("工作流无法解析"))
            self.assertEqual((by_number[6]["params"]["width"], by_number[6]["params"]["height"], by_number[6]["subfolder"]), (1200, 1600, "yugang/wan-v8"))
            fast = by_number[5]
            self.assertEqual((fast["type"], fast["subfolder"], fast["node_id"]), ("temp", "", "9"))
            self.assertEqual(fast["preview_url"], "/api/comfy-view?filename=ComfyUI_temp_xyz_00001_.png&subfolder=&type=temp")
            self.assertEqual((fast["params"]["upscaler"], fast["params"]["upscale_factor"], fast["params"]["q35_mode"]),
                             ("4x-AnimeSharp.safetensors", 1.2, "Native 0.6 + q4b strong"))
            self.assertEqual(fast["summary"]["positive"], "1girl, solo, silver hair")
            self.assertTrue(any("FaceDetailer" in w for w in by_number[4]["warnings"]))
            self.assertEqual(by_number[4]["preview_url"], "/api/comfy-view?filename=final_00003_.png&subfolder=interaction%2Fsingle-haystack&type=output")
            self.assertEqual(by_number[3]["params"]["seed"], 99)
            for item in items:
                self.assertEqual(set(item), {"prompt_id", "number", "node_id", "source", "filename", "subfolder", "type", "preview_url", "params", "warnings", "summary"})
                self.assertIn(item["type"], ("output", "temp"))

            # /api/comfy-view：透传 ComfyUI /view，查询参数经 URL 编码原样送达
            self.comfy.view_queries.clear()
            status, headers, data = http_request(self.base, "GET", by_number[3]["preview_url"], cookie=self.cookie)
            self.assertEqual(status, 200)
            self.assertEqual(headers["content-type"], "image/png")
            self.assertEqual(headers["cache-control"], "private, max-age=3600")
            self.assertEqual(headers["x-content-type-options"], "nosniff")
            self.assertIn("default-src 'self'", headers["content-security-policy"])
            self.assertEqual(data, MOCK_PNG)
            self.assertEqual(self.comfy.view_queries[-1], {"filename": ["out_00007_.png"], "subfolder": ["comfy-tuner"], "type": ["output"]})
            status, _, data = http_request(self.base, "GET", "/api/comfy-view?filename=ComfyUI_temp_x_.png&type=temp", cookie=self.cookie)
            self.assertEqual((status, data), (200, MOCK_PNG))
            self.assertEqual(self.comfy.view_queries[-1]["type"], ["temp"])
            status, _, body = http_request(self.base, "GET", "/api/comfy-view?filename=missing.png", cookie=self.cookie)
            self.assertEqual(status, 404)
            self.assertEqual(body["error"], "not_found")
            for path in (
                "/api/comfy-view", "/api/comfy-view?type=output",
                "/api/comfy-view?filename=..%2Fauth.json", "/api/comfy-view?filename=..%2F..%2Fetc%2Fpasswd.png",
                "/api/comfy-view?filename=x.png&subfolder=..%2F..%2Fetc", "/api/comfy-view?filename=x.png&subfolder=%2Fetc",
                "/api/comfy-view?filename=x.png&subfolder=a%5Cb", "/api/comfy-view?filename=x.png&type=input",
                "/api/comfy-view?filename=x.png&type=output%2F..%2F..", "/api/comfy-view?filename=x.txt",
                "/api/comfy-view?filename=x.png&subfolder=comfy-tuner%2F%2Fsub", "/api/comfy-view?filename=.hidden.png",
                "/api/comfy-view?filename=a%2Fb.png", "/api/comfy-view?filename=a%00.png",
            ):
                status, _, body = http_request(self.base, "GET", path, cookie=self.cookie)
                self.assertEqual(status, 400, f"{path} 应被拦截，实际 {status} {body}")
                self.assertEqual(body["error"], "invalid_request")
            # 被拦截的请求在服务端就拒绝，从未真正到达 ComfyUI（只有 2 次合法 + 1 次 missing.png）
            self.assertEqual(len(self.comfy.view_queries), 3)
        finally:
            self.comfy.history = saved

    def test_index_html_import_contracts(self):
        status, _, body = http_request(self.base, "GET", "/")
        self.assertEqual(status, 200)
        text = body.decode("utf-8")
        for hook in ("id=\"btn-import-png\"", "id=\"btn-import-history\"", "id=\"import-file\"", "id=\"import-notice\"",
                     "id=\"recent-import\"", "id=\"recent-grid\"", "id=\"btn-recent-close\"", "id=\"btn-recent-refresh\"",
                     "/api/parse-graph", "/api/comfy-history", "DecompressionStream", "未检测到 ComfyUI 参数元数据"):
            self.assertIn(hook, text, hook)
        self.assertNotIn("eval(", text)
        self.assertNotIn("new Function", text)
        self.assertNotRegex(text, r"\son[a-z]+=")  # 不用内联事件属性，事件统一在 bindEvents 里绑
        self.assertIn("img-src 'self' data: blob:", srv.CSP)

    def test_history_store_persisted_and_reloadable(self):
        status, _, body = self.get("/api/history")
        self.assertEqual(status, 200)
        reloaded = JobStore(self.data_dir)
        self.assertEqual([j["id"] for j in reloaded.list()], [j["id"] for j in body["jobs"]])
        self.assertEqual(reloaded.list()[0]["status"], body["jobs"][0]["status"])

    def test_comfy_unreachable_reports_clear_error(self):
        server, base = start_tuner(self.auth_file, os.path.join(self.tmp, "data-unreach"), f"http://127.0.0.1:{closed_port()}")
        try:
            status, cookie, _, _ = login(base, PASSWORD)
            self.assertEqual(status, 200)
            status, _, body = http_request(base, "GET", "/api/options", cookie=cookie)
            self.assertEqual(status, 502)
            self.assertEqual(body["error"], "comfy_unreachable")
            self.assertIn("ComfyUI", body["detail"])
            status, _, body = http_request(base, "GET", "/api/status", cookie=cookie)
            self.assertEqual(status, 502)
            status, _, body = http_request(base, "POST", "/api/generate", {"seed": 1}, cookie=cookie)
            self.assertEqual(status, 502)
            self.assertEqual(body["error"], "comfy_unreachable")
            status, _, body = http_request(base, "POST", "/api/interrupt", {}, cookie=cookie)
            self.assertEqual(status, 502)
            status, _, body = http_request(base, "GET", "/api/comfy-history", cookie=cookie)
            self.assertEqual(status, 502)
            self.assertEqual(body["error"], "comfy_unreachable")
            status, _, body = http_request(base, "GET", "/api/comfy-view?filename=a.png", cookie=cookie)
            self.assertEqual(status, 502)
            self.assertEqual(body["error"], "comfy_unreachable")
            status, _, body = http_request(base, "POST", "/api/parse-graph", {"graph": single_stage_graph()}, cookie=cookie)
            self.assertEqual(status, 200, "解析图不依赖 ComfyUI，必须照常可用")
            status, _, body = http_request(base, "GET", "/api/health")
            self.assertEqual((status, body), (200, {"ok": True}))
            status, _, body = http_request(base, "GET", "/api/history", cookie=cookie)
            self.assertEqual(status, 200)
            status, _, _ = http_request(base, "GET", "/")
            self.assertEqual(status, 200)
        finally:
            server.close()


# ---------------------------------------------------------------------------
# JobStore
# ---------------------------------------------------------------------------
class JobStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="comfy-tuner-test-store-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def job(index: int) -> dict:
        return {"id": f"{index:08d}-0000-4000-8000-000000000000", "prompt_id": f"p{index}", "status": "done", "stage": "完成",
                "created_at": 1000.0 + index, "started_at": 1000.5 + index, "finished_at": 1010.0 + index, "step": 1, "max_step": 1,
                "width": 1, "height": 1, "seed": index, "params": {}, "error": None, "image_url": None}

    def test_retention_keeps_60_and_removes_old_images(self):
        store = JobStore(os.path.join(self.tmp, "data"), limit=60)
        for index in range(65):
            store.create(self.job(index))
            with open(store.image_path(self.job(index)["id"]), "wb") as handle:
                handle.write(MOCK_PNG)
        listing = store.list()
        self.assertEqual(len(listing), 60)
        ids = [j["id"] for j in listing]
        self.assertEqual(ids[0], self.job(64)["id"], "最新在前")
        self.assertNotIn(self.job(0)["id"], ids)
        self.assertNotIn(self.job(4)["id"], ids)
        self.assertIn(self.job(5)["id"], ids)
        for index in range(5):
            self.assertFalse(os.path.exists(store.image_path(self.job(index)["id"])), f"第 {index} 条旧图应被清理")
        for index in range(5, 65):
            self.assertTrue(os.path.exists(store.image_path(self.job(index)["id"])))
        with open(store.history_path, encoding="utf-8") as handle:
            self.assertEqual(len(json.load(handle)), 60)
        self.assertEqual(sorted(os.listdir(os.path.join(self.tmp, "data"))), ["history.json", "images"])

    def test_reload_marks_interrupted_and_sweeps_orphans(self):
        data_dir = os.path.join(self.tmp, "data")
        os.makedirs(os.path.join(data_dir, "images"))
        done = self.job(1)
        running = dict(self.job(2), status="running", stage="采样中", finished_at=None)
        queued = dict(self.job(3), status="queued", stage="排队中", finished_at=None)
        with open(os.path.join(data_dir, "history.json"), "w", encoding="utf-8") as handle:
            json.dump([queued, running, done], handle)
        for item in (done, running):
            with open(os.path.join(data_dir, "images", item["id"] + ".png"), "wb") as handle:
                handle.write(MOCK_PNG)
        with open(os.path.join(data_dir, "images", "orphan.png"), "wb") as handle:
            handle.write(MOCK_PNG)
        store = JobStore(data_dir)
        by_id = {j["id"]: j for j in store.list()}
        self.assertEqual(by_id[done["id"]]["status"], "done")
        self.assertEqual(by_id[running["id"]]["status"], "interrupted")
        self.assertEqual(by_id[queued["id"]]["status"], "interrupted")
        self.assertEqual(by_id[queued["id"]]["stage"], "已中断")
        self.assertIn("重启", by_id[queued["id"]]["error"])
        self.assertFalse(os.path.exists(os.path.join(data_dir, "images", "orphan.png")))
        self.assertTrue(os.path.exists(os.path.join(data_dir, "images", done["id"] + ".png")))
        self.assertTrue(all(isinstance(j["elapsed_s"], float) for j in store.list()))
        self.assertFalse(store.delete("missing"))
        self.assertTrue(store.delete(done["id"]))
        self.assertFalse(os.path.exists(os.path.join(data_dir, "images", done["id"] + ".png")))
        self.assertIsNone(store.get(done["id"]))

    def test_corrupt_history_is_backed_up(self):
        data_dir = os.path.join(self.tmp, "data")
        os.makedirs(data_dir)
        with open(os.path.join(data_dir, "history.json"), "w", encoding="utf-8") as handle:
            handle.write("{broken")
        store = JobStore(data_dir)
        self.assertEqual(store.list(), [])
        self.assertTrue(os.path.exists(os.path.join(data_dir, "history.json.corrupt")))
        self.assertTrue(os.path.exists(os.path.join(data_dir, "history.json")))


# ---------------------------------------------------------------------------
# set_password.py
# ---------------------------------------------------------------------------
class SetPasswordTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="comfy-tuner-test-pw-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_tool(self, stdin_text: str, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, os.path.join(HERE, "set_password.py"), *args],
            input=stdin_text, capture_output=True, text=True, timeout=60,
        )

    def test_writes_0600_file_and_login_works(self):
        path = os.path.join(self.tmp, "nested", "auth.json")
        result = self.run_tool("  my secret pw  \n", "--auth-file", path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("my secret pw", result.stdout + result.stderr, "绝不回显口令")
        mode = stat.S_IMODE(os.stat(path).st_mode)
        self.assertEqual(mode, 0o600)
        with open(path, encoding="utf-8") as handle:
            auth = json.load(handle)
        self.assertEqual(auth["iterations"], 200000)
        self.assertEqual(set(auth), {"version", "algorithm", "iterations", "salt", "hash", "cookie_secret"})
        self.assertNotIn("my secret pw", json.dumps(auth))
        manager = AuthManager(path)
        self.assertTrue(manager.configured())
        self.assertTrue(manager.verify_password("  my secret pw  "), "仅去首尾换行，不去空格")
        self.assertFalse(manager.verify_password("my secret pw"))
        self.assertFalse(manager.verify_password(""))
        self.assertTrue(manager.verify_cookie(manager.issue_cookie()))
        self.assertEqual(os.listdir(os.path.dirname(path)), ["auth.json"], "不得残留临时文件")

    def test_rejects_bad_passwords_without_writing(self):
        path = os.path.join(self.tmp, "auth.json")
        for stdin_text in ("\n", "abc\n", "   \n", ""):
            result = self.run_tool(stdin_text, "--auth-file", path)
            self.assertNotEqual(result.returncode, 0, repr(stdin_text))
            self.assertFalse(os.path.exists(path), repr(stdin_text))

    def test_unknown_owner_fails_closed(self):
        path = os.path.join(self.tmp, "auth.json")
        result = self.run_tool("good-password\n", "--auth-file", path, "--owner", "no-such-user-zz")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(os.path.exists(path))


class ComboOptionsTest(unittest.TestCase):
    def test_v1_nested_and_v3_combo_formats(self):
        # ComfyUI V1 UNETLoader: [["a.safetensors", "b.safetensors"]]
        self.assertEqual(
            srv._combo_options([["a.safetensors", "b.safetensors"]]),
            ["a.safetensors", "b.safetensors"],
        )
        # ComfyUI V1 KSampler with tooltip dict: [["euler", "er_sde"], {"tooltip": "..."}]
        self.assertEqual(
            srv._combo_options([["euler", "er_sde"], {"tooltip": "sampler"}]),
            ["euler", "er_sde"],
        )
        # ComfyUI V3 COMBO: ["COMBO", {"multiselect": False, "options": ["x", "y"]}]
        self.assertEqual(
            srv._combo_options(["COMBO", {"multiselect": False, "options": ["x", "y"]}]),
            ["x", "y"],
        )
        # Flat list & [value, label] pairs
        self.assertEqual(srv._combo_options(["simple", "beta"]), ["simple", "beta"])
        self.assertEqual(srv._combo_options([["a", "Label A"], ["b", "Label B"]]), ["a", "b"])


class DrawPresetsContractTest(unittest.TestCase):
    def test_all_exported_presets_pass_normalize_and_build_workflow(self):
        data = srv.load_presets()
        self.assertEqual(data.get("version"), 1)
        presets = data.get("presets")
        self.assertIsInstance(presets, list)
        self.assertEqual(len(presets), 10)

        checked = 0
        for preset in presets:
            modes = preset.get("modes") or {}
            supported = preset.get("supported_modes") or []
            self.assertGreaterEqual(len(supported), 1)
            for mode in supported:
                spec = modes[mode]
                ratio_sizes = spec["ratio_sizes"]
                ratio_upscale_factors = spec["ratio_upscale_factors"]
                self.assertEqual(len(ratio_sizes), 8, f"{preset['id']}/{mode} 应含 8 档比例")
                self.assertEqual(set(ratio_upscale_factors.keys()), set(ratio_sizes.keys()), f"{preset['id']}/{mode} 应含 8 档比例倍率")
                for ratio, dims in ratio_sizes.items():
                    w, h = dims
                    ratio_uf = ratio_upscale_factors[ratio]
                    raw = {
                        "unet_name": spec["unet_name"],
                        "positive": "1girl, solo",
                        "negative": spec["negative"],
                        "sampler_name": spec["sampler_name"],
                        "scheduler": spec["scheduler"],
                        "steps": spec["steps"],
                        "cfg": spec["cfg"],
                        "shift": spec["shift"],
                        "width": w,
                        "height": h,
                        "seed": 42,
                        "sage_attention": spec["sage_attention"],
                        "upscaler": spec["upscaler"],
                        "upscale_factor": ratio_uf,
                        "upscale_steps": spec["upscale_steps"],
                        "upscale_denoise": spec["upscale_denoise"],
                    }
                    params = srv.normalize_params(raw)
                    tag = f"{preset['id']}/{mode}/{ratio}"
                    self.assertEqual(params["unet_name"], spec["unet_name"], tag)
                    self.assertEqual(params["negative"], spec["negative"], tag)
                    self.assertEqual(params["sampler_name"], spec["sampler_name"], tag)
                    self.assertEqual(params["scheduler"], spec["scheduler"], tag)
                    self.assertEqual(params["steps"], spec["steps"], tag)
                    self.assertAlmostEqual(params["cfg"], spec["cfg"], places=6, msg=tag)
                    if spec["shift"] is None:
                        self.assertIsNone(params["shift"], tag)
                    else:
                        self.assertAlmostEqual(params["shift"], spec["shift"], places=6, msg=tag)
                    self.assertEqual(params["width"], w, tag)
                    self.assertEqual(params["height"], h, tag)
                    self.assertEqual(params["sage_attention"], spec["sage_attention"], tag)
                    self.assertEqual(params["upscaler"], spec["upscaler"], tag)
                    self.assertAlmostEqual(params["upscale_factor"], ratio_uf, places=4, msg=tag)
                    self.assertEqual(params["upscale_steps"], spec["upscale_steps"], tag)
                    self.assertAlmostEqual(params["upscale_denoise"], spec["upscale_denoise"], places=4, msg=tag)

                    workflow, built_params = srv.build_workflow(raw)
                    self.assertEqual(built_params["width"], w, tag)
                    self.assertEqual(built_params["height"], h, tag)
                    self.assertEqual(workflow["1"]["inputs"]["unet_name"], spec["unet_name"], tag)
                    self.assertEqual(workflow["2"]["inputs"]["clip_name"], spec["clip"]["name"], tag)
                    self.assertEqual(workflow["2"]["inputs"]["type"], spec["clip"]["type"], tag)
                    self.assertEqual(workflow["3"]["inputs"]["vae_name"], spec["vae"], tag)
                    self.assertEqual(workflow["10"]["inputs"]["width"], w, tag)
                    self.assertEqual(workflow["10"]["inputs"]["height"], h, tag)
                    self.assertEqual(workflow["11"]["inputs"]["steps"], spec["steps"], tag)
                    self.assertEqual("901" in workflow, spec["sage_attention"], tag)
                    self.assertEqual("98" in workflow, spec["shift"] is not None, tag)
                    if spec["upscaler"] == "none":
                        self.assertNotIn("27", workflow, tag)
                    else:
                        self.assertIn("27", workflow, tag)
                        self.assertEqual(workflow["27"]["inputs"]["steps"], spec["upscale_steps"], tag)
                    checked += 1
        self.assertGreaterEqual(checked, 10 * 8)

        by_id = {p["id"]: p for p in presets}
        anima38b_single = by_id["anima3.8b"]["modes"]["single"]
        self.assertEqual(
            anima38b_single["positive_suffix"],
            "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7",
        )
        self.assertEqual(anima38b_single["positive_prefix"], "")
        self.assertEqual(anima38b_single["ratio_sizes"]["3:4"], [1200, 1600])
        self.assertAlmostEqual(anima38b_single["ratio_upscale_factors"]["3:4"], 1.4, places=4)
        self.assertEqual(anima38b_single["ratio_sizes"]["9:16"], [1040, 1840])
        self.assertAlmostEqual(anima38b_single["ratio_upscale_factors"]["9:16"], 1.3, places=4)
        self.assertEqual(anima38b_single["ratio_sizes"]["9:19.5"], [944, 2048])
        self.assertAlmostEqual(anima38b_single["ratio_upscale_factors"]["9:19.5"], 1.2, places=4)
        for ratio, (w, h) in anima38b_single["ratio_sizes"].items():
            uf = anima38b_single["ratio_upscale_factors"][ratio]
            self.assertLessEqual(round(max(w, h) * uf), 2500, f"anima3.8b/single/{ratio} 精修长边应 <= 2500")
        self.assertEqual(
            by_id["anima2b"]["modes"]["single"]["positive_suffix"],
            "masterpiece, best quality, amazing quality, absurdres, highres",
        )
        self.assertIn("score_9", by_id["anima2.9b"]["modes"]["single"]["positive_prefix"])
        self.assertIn("film grain", by_id["anima2.9b"]["modes"]["single"]["positive_suffix"])
        self.assertEqual(by_id["anima2.9b"]["modes"]["fast"]["positive_suffix"], "")
        self.assertIn("(flat colors:0.5)", by_id["anima2b-v30"]["modes"]["single"]["positive_prefix"])
        self.assertEqual(by_id["krea2"]["modes"]["single"]["positive_hint"], "")


if __name__ == "__main__":
    unittest.main()
