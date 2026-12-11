#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""为 comfy-tuner 设置 / 重置登录口令（纯标准库）。

生成随机 16 字节 salt、200000 轮 PBKDF2-HMAC-SHA256 口令哈希与随机 32 字节 ``cookie_secret``，
以原子方式写入 ``--auth-file``（默认 ``/etc/comfy-tuner/auth.json``），权限强制 0600。
server.py 按 mtime 热加载，改口令后无需重启服务；旧会话因签名密钥更换立即失效。

用法：
    # 交互式（终端不回显，需输入两次）
    sudo -u comfy-tuner python3 /opt/comfy-tuner/set_password.py

    # 管道（适合脚本；口令不会出现在命令行参数里）
    printf '%s\\n' '口令' | sudo -u comfy-tuner python3 /opt/comfy-tuner/set_password.py

    # 以 root 运行并把文件属主移交给服务用户
    sudo python3 /opt/comfy-tuner/set_password.py --owner comfy-tuner

口令要求：非空且至少 4 个字符。本脚本绝不打印口令或哈希。
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import pwd
import sys
import tempfile
import typing as t

DEFAULT_AUTH_FILE = "/etc/comfy-tuner/auth.json"
ITERATIONS = 200000
MIN_PASSWORD_CHARS = 4
MAX_PASSWORD_CHARS = 1024


class PasswordError(ValueError):
    pass


def read_password() -> str:
    """终端下用 getpass（不回显）并二次确认；非终端从 stdin 整体读取，仅去掉首尾换行。"""
    if sys.stdin.isatty():
        password = getpass.getpass("新口令：")
        confirm = getpass.getpass("再输一次：")
        if password != confirm:
            raise PasswordError("两次输入不一致")
        return password
    return sys.stdin.read().strip("\r\n")


def validate_password(password: str) -> None:
    if not password or not password.strip():
        raise PasswordError("口令不能为空")
    if len(password) < MIN_PASSWORD_CHARS:
        raise PasswordError(f"口令至少 {MIN_PASSWORD_CHARS} 个字符")
    if len(password) > MAX_PASSWORD_CHARS:
        raise PasswordError(f"口令过长（上限 {MAX_PASSWORD_CHARS} 个字符）")


def build_auth(password: str, iterations: int = ITERATIONS) -> t.Dict[str, t.Any]:
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return {
        "version": 1,
        "algorithm": "pbkdf2_sha256",
        "iterations": iterations,
        "salt": salt.hex(),
        "hash": digest.hex(),
        "cookie_secret": os.urandom(32).hex(),
    }


def write_auth_file(path: str, auth: t.Dict[str, t.Any], owner: t.Optional[str] = None) -> t.Tuple[int, int]:
    """原子写入（同目录临时文件 + os.replace），权限 0600；可选移交属主。返回 (uid, gid)。"""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    created_dir = not os.path.isdir(directory)
    uid = gid = -1
    if owner:
        try:
            entry = pwd.getpwnam(owner)
        except KeyError:
            raise PasswordError(f"系统用户不存在：{owner}")
        uid, gid = entry.pw_uid, entry.pw_gid

    old_umask = os.umask(0o077)
    try:
        os.makedirs(directory, mode=0o750, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix=".auth-", suffix=".json.tmp", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(auth, handle, indent=2, ensure_ascii=False)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
                os.fchmod(handle.fileno(), 0o600)
            if uid >= 0:
                os.chown(tmp_path, uid, gid)
            os.replace(tmp_path, path)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
        if created_dir and uid >= 0:
            os.chown(directory, uid, gid)
    finally:
        os.umask(old_umask)
    os.chmod(path, 0o600)  # 双保险：无论旧文件/umask 如何，最终权限恒为 0600
    return uid, gid


def main(argv: t.Optional[t.Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="set_password", description="为 comfy-tuner 设置登录口令（原子写入 auth.json，0600）")
    parser.add_argument("--auth-file", default=os.environ.get("COMFY_TUNER_AUTH_FILE") or DEFAULT_AUTH_FILE,
                        help=f"输出文件路径（默认 {DEFAULT_AUTH_FILE}，可用环境变量 COMFY_TUNER_AUTH_FILE 覆盖）")
    parser.add_argument("--owner", default=None, help="文件属主用户名（例如 comfy-tuner），需要 root 权限")
    args = parser.parse_args(argv)

    try:
        password = read_password()
        validate_password(password)
        auth = build_auth(password)
        uid, gid = write_auth_file(args.auth_file, auth, args.owner)
    except (PasswordError, OSError) as e:
        sys.stderr.write(f"设置口令失败：{e}\n")
        return 2 if isinstance(e, OSError) else 1

    owner_text = args.owner if args.owner else f"uid {os.stat(args.auth_file).st_uid}"
    sys.stdout.write(
        f"已写入 {args.auth_file}（权限 0600，属主 {owner_text}，PBKDF2 {auth['iterations']} 轮）。\n"
        f"服务会自动热加载，无需重启；旧会话已全部失效。\n"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
