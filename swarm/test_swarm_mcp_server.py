#!/usr/bin/env python3
"""Comprehensive unit tests for Phuket Swarm v2.0.2 (pure Python 3.10+ stdlib).

Run with:
    python -I -S -B -m unittest discover -s swarm -p "test_*.py" -v
"""

from __future__ import annotations

import base64
import copy
import hashlib
import http.server
import json
import os
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

_SWARM_DIR = str(Path(__file__).resolve().parent)
if _SWARM_DIR not in sys.path:
    sys.path.insert(0, _SWARM_DIR)

import swarm_engine as engine
import swarm_mcp_server as server


# ---------------------------------------------------------------------------
# Local Mock Servers (Real HTTP SSE/JSON & RFC 6455 WebSocket on 127.0.0.1)
# ---------------------------------------------------------------------------

def _ws_server_send_text(conn: socket.socket, text: str) -> None:
    data = text.encode("utf-8")
    n = len(data)
    if n < 126:
        hdr = bytes([0x81, n])
    elif n < 65536:
        hdr = bytes([0x81, 126]) + n.to_bytes(2, "big")
    else:
        hdr = bytes([0x81, 127]) + n.to_bytes(8, "big")
    conn.sendall(hdr + data)


def _ws_server_recv_frame(conn: socket.socket) -> tuple[int, bytes] | None:
    def exact(n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = conn.recv(n - len(buf))
            if not chunk:
                return b""
            buf.extend(chunk)
        return bytes(buf)

    hdr = exact(2)
    if not hdr:
        return None
    opcode = hdr[0] & 0x0F
    masked = bool(hdr[1] & 0x80)
    length = hdr[1] & 0x7F
    if length == 126:
        length = int.from_bytes(exact(2), "big")
    elif length == 127:
        length = int.from_bytes(exact(8), "big")
    mask = exact(4) if masked else b""
    payload = bytearray(exact(length))
    if masked:
        for i in range(len(payload)):
            payload[i] ^= mask[i % 4]
    return opcode, bytes(payload)


class LocalResponsesWsServer:
    """Minimal real RFC 6455 WebSocket + HTTP SSE server on loopback."""

    def __init__(self, *, handler, reject_ws_status: int | None = None, http_handler=None) -> None:
        self.handler = handler
        self.reject_ws_status = reject_ws_status
        self.http_handler = http_handler
        self.requests: list[dict[str, Any]] = []
        self.http_requests: list[dict[str, Any]] = []
        self.ws_connections = 0
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self.port = self._sock.getsockname()[1]
        self._sock.listen(16)
        self._sock.settimeout(0.1)
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def close(self) -> None:
        self._stop.set()
        try:
            self._sock.close()
        except OSError:
            pass
        self._thread.join(timeout=2)

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle_conn, args=(conn,), daemon=True).start()

    def _handle_conn(self, conn: socket.socket) -> None:
        with conn:
            conn.settimeout(5.0)
            buf = bytearray()
            while b"\r\n\r\n" not in buf:
                chunk = conn.recv(65536)
                if not chunk:
                    return
                buf.extend(chunk)
            head_end = buf.index(b"\r\n\r\n")
            raw_head = bytes(buf[:head_end]).decode("latin-1")
            body = bytearray(buf[head_end + 4 :])
            lines = raw_head.split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers: dict[str, str] = {}
            for line in lines[1:]:
                k, _, v = line.partition(":")
                headers[k.strip().lower()] = v.strip()

            if headers.get("upgrade", "").lower() == "websocket":
                if self.reject_ws_status is not None:
                    conn.sendall(
                        f"HTTP/1.1 {self.reject_ws_status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode("ascii")
                    )
                    return
                self.ws_connections += 1
                nonce = headers["sec-websocket-key"]
                accept = base64.b64encode(
                    hashlib.sha1((nonce + engine._WS_GUID).encode("ascii"), usedforsecurity=False).digest()
                ).decode("ascii")
                conn.sendall(
                    (
                        "HTTP/1.1 101 Switching Protocols\r\n"
                        "Upgrade: websocket\r\n"
                        "Connection: Upgrade\r\n"
                        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                    ).encode("ascii")
                )
                while not self._stop.is_set():
                    try:
                        frame = _ws_server_recv_frame(conn)
                    except (OSError, TimeoutError):
                        break
                    if frame is None:
                        break
                    opcode, payload = frame
                    if opcode == 8:
                        break
                    if opcode == 9:
                        conn.sendall(bytes([0x8A, len(payload)]) + payload)
                        continue
                    if opcode == 1:
                        req_obj = json.loads(payload.decode("utf-8"))
                        self.requests.append(req_obj)
                        events = self.handler(req_obj, headers)
                        for ev in events:
                            _ws_server_send_text(conn, json.dumps(ev))
                return

            # Plain HTTP POST fallback
            content_len = int(headers.get("content-length", "0"))
            while len(body) < content_len:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                body.extend(chunk)
            req_obj = json.loads(body.decode("utf-8")) if body else {}
            self.http_requests.append({"method": method, "path": path, "headers": headers, "body": req_obj})
            if self.http_handler is not None:
                status, ctype, raw_resp = self.http_handler(path, req_obj, headers)
            else:
                events = self.handler(req_obj, headers)
                sse = "".join(f"event: {ev['type']}\ndata: {json.dumps(ev)}\n\n" for ev in events).encode("utf-8")
                status, ctype, raw_resp = 200, "text/event-stream", sse
            conn.sendall(
                (
                    f"HTTP/1.1 {status} OK\r\n"
                    f"Content-Type: {ctype}\r\n"
                    f"Content-Length: {len(raw_resp)}\r\n"
                    "Connection: close\r\n\r\n"
                ).encode("ascii")
                + raw_resp
            )


def _write_swarm_config(path: Path, config_dict: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(config_dict, indent=2), encoding="utf-8")
    return path


def _basic_config(base_url: str, *, openai_websocket: bool = True, extra_profiles: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    profiles: list[dict[str, Any]] = [
        {
            "id": "default",
            "name": "Pro 500",
            "group_name": "Pro 500",
            "enabled": True,
            "protocol": "openai-responses",
            "base_url": base_url,
            "api_key": "sk-test-secret-primary-123456789",
            "model": "gpt-6.2-astra",
            "models": ["gpt-6.2-astra", "gpt-6.2-sol"],
            "reasoning_effort": "max",
            "max_context_tokens": 1000000,
            "notes": "Primary test profile",
        },
        {
            "id": "ccmax",
            "name": "CCMax",
            "group_name": "CCMax",
            "enabled": True,
            "protocol": "anthropic-messages",
            "base_url": base_url,
            "api_key": "sk-ant-test-secret-987654321",
            "model": "claude-opus-5-5",
            "models": ["claude-opus-5-5", "claude-sonnet-5-5"],
            "reasoning_effort": "high",
            "max_context_tokens": 1000000,
            "notes": "Anthropic test profile",
        },
        {
            "id": "deepseek-1017",
            "name": "Deepseek-1017",
            "group_name": "Deepseek-1017",
            "enabled": True,
            "protocol": "openai-chat",
            "base_url": base_url,
            "api_key": "sk-dsk-test-secret-abcdef123",
            "model": "deepseek-v4.1-flash",
            "models": ["deepseek-v4.1-flash"],
            "reasoning_effort": "medium",
            "max_context_tokens": 256000,
            "notes": "DeepSeek test profile",
        },
    ]
    if extra_profiles:
        profiles.extend(extra_profiles)
    return {
        "version": "2.0.2",
        "default_profile": "default",
        "default_runtime": "native",
        "default_workspace_mode": "inherit",
        "default_mode": "edit",
        "allowed_runtimes": ["native", "codex", "claude-code", "deepseek-harness"],
        "model_notes": {"gpt-6.2-astra": "Fast flagship", "deepseek-v4.1-flash": "DeepSeek fallback"},
        "model_runtimes": {"gpt-6.2-astra": "native"},
        "openai_websocket": openai_websocket,
        "max_context_tokens": 1000000,
        "enable_chunk_compaction": True,
        "compact_trigger_pct": 88,
        "compact_keep_recent_groups": 2,
        "profiles": profiles,
    }


def _wait_until(predicate, timeout: float = 10.0, interval: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return False


# ---------------------------------------------------------------------------
# Test Suite
# ---------------------------------------------------------------------------

class TestSecurityAndValidation(unittest.TestCase):
    def test_member_name_validation_and_reserved_names(self) -> None:
        for ok in ("a", "coder", "worker-1", "ui_dev_2", "a" * 24):
            self.assertEqual(engine.validate_member_name(ok), ok)
        for bad in (
            "",
            "all",
            "coordinator",
            "coordinator-1",
            "Coordinator",
            "-lead",
            "_lead",
            "a" * 25,
            "foo/bar",
            "../etc",
            "con",
            "nul",
            "prn",
            "aux",
            "com1",
            "lpt9",
            "bad.name",
        ):
            with self.assertRaises(ValueError, msg=f"Should reject {bad!r}"):
                engine.validate_member_name(bad)

    def test_swarm_id_and_channel_validation(self) -> None:
        self.assertEqual(engine.validate_swarm_id("demo_swarm-2.0"), "demo_swarm-2.0")
        for bad in ("", ".", "..", "a/b", "a\\b", "CON", "NUL.txt", "trailing."):
            with self.assertRaises(ValueError, msg=f"Should reject swarm_id {bad!r}"):
                engine.validate_swarm_id(bad)
        self.assertEqual(engine.validate_channel_name("backend-api"), "backend-api")
        for bad in ("", "Backend", "#main", "a/b", "aux"):
            with self.assertRaises(ValueError, msg=f"Should reject channel {bad!r}"):
                engine.validate_channel_name(bad)

    def test_redactor_scrubs_keys_and_patterns(self) -> None:
        cfg = engine.parse_config_dict(_basic_config("https://example.com/v1"))
        r = cfg.redactor()
        text = (
            "Leaked sk-test-secret-primary-123456789 and Bearer mysecretjwt.token "
            "and api_key='supersecretvalue' and sk-otherkey123456"
        )
        cleaned = r.text(text)
        self.assertNotIn("sk-test-secret-primary-123456789", cleaned)
        self.assertNotIn("supersecretvalue", cleaned)
        self.assertNotIn("sk-otherkey123456", cleaned)
        self.assertIn("[REDACTED]", cleaned)

    def test_workspace_executor_guards_traversal_protected_and_readonly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "ws"
            ws.mkdir()
            (ws / "hello.txt").write_text("hi\n", encoding="utf-8")
            (ws / ".env").write_text("SECRET=sk-leaked-123456789\n", encoding="utf-8")
            state_dir = root / "state"
            state_dir.mkdir()
            (state_dir / "secret.json").write_text("{}", encoding="utf-8")
            cfg_path = root / "swarm.json"
            cfg_path.write_text("{}", encoding="utf-8")

            ro = engine.WorkspaceToolExecutor(
                cwd=str(ws),
                mode="readonly",
                logger=lambda _: None,
                redactor=engine.Redactor(),
                state_dir=state_dir,
                config_path=cfg_path,
            )
            self.assertIn("hi", ro.execute("read_file", json.dumps({"path": "hello.txt"})))
            self.assertIn("error", ro.execute("read_file", json.dumps({"path": "../swarm.json"})))
            self.assertIn("error", ro.execute("read_file", json.dumps({"path": ".env"})))
            for dev_name in ("CON", "NUL", "AUX.txt", "sub/COM1", "lpt9.log"):
                res_dev = ro.execute("read_file", json.dumps({"path": dev_name}))
                self.assertIn("reserved Windows device name", res_dev, msg=f"Failed to block {dev_name}: {res_dev}")
            self.assertIn("disabled in readonly", ro.execute("write_file", json.dumps({"path": "x.txt", "content": "1"})))
            self.assertIn("disabled in readonly", ro.execute("run_command", json.dumps({"command": "echo hi"})))

    def test_compact_trigger_pct_bounds_and_jsonl_cap_and_cond_stripes(self) -> None:
        for pct in (40, 49, 88, 95, 99):
            d = _basic_config("https://example.com/v1")
            d["compact_trigger_pct"] = pct
            cfg = engine.parse_config_dict(d)
            self.assertEqual(cfg.compact_trigger_pct, pct)
        for bad_pct in (39, 100):
            d = _basic_config("https://example.com/v1")
            d["compact_trigger_pct"] = bad_pct
            with self.assertRaises(ValueError):
                engine.parse_config_dict(d)

        # Bounded _jsonl_lines cap
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "board.jsonl"
            p.write_bytes(b"x" * 2048)
            with self.assertRaises(ValueError):
                engine._jsonl_lines(p, max_bytes=1024)

        # Bounded condition stripes
        self.assertEqual(len(engine._BOARD_COND_STRIPES), 32)
        seen = {id(engine._board_cond(Path(f"/swarm-{i}"))) for i in range(100)}
        self.assertLessEqual(len(seen), 32)


class TestMcpProtocolAndStdio(unittest.TestCase):
    def test_stdio_initialize_tools_list_under_isolated_python(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg_path = _write_swarm_config(root / "swarm.json", _basic_config("https://example.com/v1"))
            state_dir = root / "state"
            env = {
                **os.environ,
                "SWARM_CONFIG_FILE": str(cfg_path),
                "SWARM_STATE_DIR": str(state_dir),
                "PYTHONUTF8": "1",
            }
            with subprocess.Popen(
                [sys.executable, "-I", "-S", "-B", "-u", str(engine.MCP_SERVER_SCRIPT)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                text=True,
                encoding="utf-8",
            ) as proc:
                try:
                    assert proc.stdin and proc.stdout
                    reqs = [
                        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                        {"jsonrpc": "2.0", "method": "notifications/initialized"},
                        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                        {"jsonrpc": "2.0", "id": 3, "method": "ping", "params": {}},
                        {
                            "jsonrpc": "2.0",
                            "id": 4,
                            "method": "tools/call",
                            "params": {"name": "swarm", "arguments": {"action": "models", "all": True}},
                        },
                    ]
                    for r in reqs:
                        proc.stdin.write(json.dumps(r) + "\n")
                    proc.stdin.flush()

                    replies = []
                    while len(replies) < 4:
                        line = proc.stdout.readline()
                        if not line:
                            break
                        if line.strip():
                            replies.append(json.loads(line))
                    proc.stdin.close()
                    proc.wait(timeout=10)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)

            self.assertEqual(proc.returncode, 0)
            by_id = {r["id"]: r for r in replies}
            init_res = by_id[1]["result"]
            self.assertEqual(init_res["serverInfo"], {"name": "phuket-swarm", "version": "2.0.2"})
            self.assertIn("watch_command", init_res["instructions"])
            self.assertNotIn("sk-test-secret", json.dumps(init_res))

            tool_names = [t["name"] for t in by_id[2]["result"]["tools"]]
            self.assertEqual(tool_names, ["swarm", "post_message", "read_board", "swarm_wait"])
            self.assertEqual(by_id[3]["result"], {})

            models_text = by_id[4]["result"]["content"][0]["text"]
            self.assertFalse(by_id[4]["result"]["isError"])
            self.assertNotIn("sk-test-secret", models_text)
            self.assertNotIn("sk-ant-test-secret", models_text)
            models_data = json.loads(models_text)
            self.assertEqual(len(models_data["profiles"]), 3)


class TestBoardChannelsPlanAndWait(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.cfg_path = _write_swarm_config(self.root / "swarm.json", _basic_config("https://example.com/v1"))
        self.state_dir = self.root / "state"
        self.rt = engine.SwarmRuntime(state_dir=self.state_dir, config_path=self.cfg_path)
        self.mcp = server.SwarmMcpServer(runtime=self.rt, caller="coordinator")

    def tearDown(self) -> None:
        self.mcp.shutdown()
        self._tmp.cleanup()

    def _call(self, name: str, args: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        txt, is_err = self.mcp.handle_tool_call(name, args)
        return json.loads(txt), is_err

    def test_title_plan_channels_mentions_screenshots_and_redaction(self) -> None:
        sid = "demo-board"
        res, err = self._call("swarm", {"action": "title", "swarm_id": sid, "title": "Release v2.0", "cwd": str(self.root)})
        self.assertFalse(err)
        self.assertEqual(res["title"], "Release v2.0")

        plan_res, err = self._call(
            "swarm",
            {
                "action": "plan",
                "swarm_id": sid,
                "goal": {"title": "Ship Swarm v2", "line": "Replace subagent and harness"},
                "plan_tasks": {"core": "Build MCP server", "ui": "Redesign Hub"},
                "threads": [{"id": "t1", "title": "Core", "goal": "MCP", "tasks": ["core"]}],
            },
        )
        self.assertFalse(err)
        self.assertEqual(plan_res["plan"]["goal"]["title"], "Ship Swarm v2")
        self.assertEqual(plan_res["plan"]["tasks"]["core"], "Build MCP server")

        ch_res, err = self._call(
            "swarm", {"action": "channel", "swarm_id": sid, "op": "create", "channel": "backend", "topic": "API"}
        )
        self.assertFalse(err)
        self.assertEqual(ch_res["channel"]["name"], "backend")

        shot_path = str(self.root / "proof.png")
        post_res, err = self._call(
            "post_message",
            {
                "swarm_id": sid,
                "channel": "backend",
                "text": (
                    "@worker @#backend @all [done] Finished with secret sk-test-secret-primary-123456789\n"
                    f"Screenshot: {shot_path} | Redesigned Swarm hub dark theme"
                ),
            },
        )
        self.assertFalse(err)
        self.assertEqual(post_res["seq"], 1)
        self.assertEqual(post_res["mentions"], ["@worker", "@#backend", "@all"])
        self.assertEqual(post_res["kind"], "done")
        self.assertEqual(
            post_res["screenshots"],
            [{"path": shot_path, "caption": "Redesigned Swarm hub dark theme"}],
        )

        board_res, err = self._call("read_board", {"swarm_id": sid, "since": 0, "channel": "backend"})
        self.assertFalse(err)
        self.assertEqual(len(board_res["messages"]), 1)
        self.assertNotIn("sk-test-secret-primary-123456789", board_res["messages"][0]["text"])
        self.assertIn("[REDACTED]", board_res["messages"][0]["text"])

        # Prefix matching: @worker matches worker-1 and worker-2, not worker-foo
        self.assertTrue(engine.member_matches_mentions("worker-1", ["main"], ["@worker"]))
        self.assertTrue(engine.member_matches_mentions("worker-12", ["main"], ["@worker"]))
        self.assertFalse(engine.member_matches_mentions("worker-extra", ["main"], ["@worker"]))
        self.assertTrue(engine.member_matches_mentions("alice", ["main", "backend"], ["@#backend"]))
        self.assertFalse(engine.member_matches_mentions("bob", ["main"], ["@#backend"]))

        # Archive channel rejects further posts
        _, err = self._call("swarm", {"action": "channel", "swarm_id": sid, "op": "archive", "channel": "backend"})
        self.assertFalse(err)
        _, err = self._call("post_message", {"swarm_id": sid, "channel": "backend", "text": "after archive"})
        self.assertTrue(err)

    def test_swarm_wait_and_cli_wait_board(self) -> None:
        sid = "wait-demo"
        self._call("swarm", {"action": "title", "swarm_id": sid, "title": "Wait Test"})

        # Start CLI --wait-board watcher in a real isolated Python subprocess
        proc = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-u",
                str(engine.MCP_SERVER_SCRIPT),
                "--wait-board",
                sid,
                "--since",
                "0",
                "--member",
                "coordinator",
                "--state-dir",
                str(self.state_dir),
                "--timeout",
                "10",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        time.sleep(0.25)
        self.rt.post_and_wake(swarm_id=sid, sender="coder", text="@coordinator [done] All tests green")
        stdout, stderr = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0, msg=stderr)
        data = json.loads(stdout)
        self.assertTrue(data["woken"])
        self.assertEqual(data["messages"][0]["sender"], "coder")
        self.assertEqual(data["messages"][0]["kind"], "done")

        # Also test in-process swarm_wait timeout
        wait_res, err = self._call(
            "swarm_wait", {"swarm_id": sid, "since": data["head"], "mentions_only": True, "timeout_seconds": 1}
        )
        self.assertFalse(err)
        self.assertFalse(wait_res["woken"])
        self.assertTrue(wait_res["timed_out"])


class TestNativeWorkersWebSocketForkHotSwitchAndWorkspaces(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.state_dir = self.root / "state"
        self.ws = self.root / "repo"
        self.ws.mkdir()
        (self.ws / "app.txt").write_text("v1\n", encoding="utf-8")
        # Clear global WS caches between tests
        with engine._WS_POOL_LOCK:
            for _, (_, conn) in list(engine._WS_POOL.items()):
                conn.close()
            engine._WS_POOL.clear()
            engine._WS_UNSUPPORTED.clear()

    def tearDown(self) -> None:
        with engine._WS_POOL_LOCK:
            for _, (_, conn) in list(engine._WS_POOL.items()):
                conn.close()
            engine._WS_POOL.clear()
            engine._WS_UNSUPPORTED.clear()
        self._tmp.cleanup()

    def test_native_worker_websocket_tool_call_autowake_fork_hotswitch_kill(self) -> None:
        call_counter = {"n": 0}

        def ws_handler(req: dict[str, Any], _headers: dict[str, str]) -> list[dict[str, Any]]:
            call_counter["n"] += 1
            step = call_counter["n"]
            inputs = req.get("input") or []
            joined = json.dumps(inputs)
            # Later steps: woken by @coder follow-up OR forked worker OR hot-switched model (check first because full history still contains earlier call_write_1!)
            if "follow-up" in joined or "switched" in joined or "Forked context" in joined:
                model_seen = req.get("model", "unknown")
                resp = {
                    "id": f"resp_{step}",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": f"Handled on {model_seen}"}],
                        }
                    ],
                    "usage": {"input_tokens": 90, "output_tokens": 20, "input_tokens_details": {"cached_tokens": 40}},
                }
                return [{"type": "response.completed", "response": resp}]

            # First step of coder: write a file using workspace tool
            if "Write greeting.txt" in joined and "function_call_output" not in joined:
                resp = {
                    "id": f"resp_{step}",
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_write_1",
                            "name": "write_file",
                            "arguments": json.dumps({"path": "greeting.txt", "content": "hello swarm\n"}),
                        }
                    ],
                    "usage": {
                        "input_tokens": 120,
                        "output_tokens": 30,
                        "input_tokens_details": {"cached_tokens": 20},
                        "output_tokens_details": {"reasoning_tokens": 5},
                    },
                }
                return [{"type": "response.completed", "response": resp}]

            # Second step of coder (after write_file): post_message + swarm_wait in same step!
            if "call_write_1" in joined and "greeting.txt" in joined:
                resp = {
                    "id": f"resp_{step}",
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_post_1",
                            "name": "post_message",
                            "arguments": json.dumps({"text": "@coordinator [done] Wrote greeting.txt"}),
                        },
                        {
                            "type": "function_call",
                            "call_id": "call_wait_1",
                            "name": "swarm_wait",
                            "arguments": json.dumps({"since": 1, "mentions_only": True}),
                        },
                    ],
                    "usage": {
                        "input_tokens": 180,
                        "output_tokens": 45,
                        "input_tokens_details": {"cached_tokens": 100},
                        "output_tokens_details": {"reasoning_tokens": 10},
                    },
                }
                return [{"type": "response.completed", "response": resp}]

            return [
                {
                    "type": "response.completed",
                    "response": {
                        "id": f"resp_{step}",
                        "status": "completed",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}],
                        "usage": {"input_tokens": 50, "output_tokens": 10},
                    },
                }
            ]

        srv = LocalResponsesWsServer(handler=ws_handler)
        cfg_path = _write_swarm_config(self.root / "swarm.json", _basic_config(srv.base_url, openai_websocket=True))
        rt = engine.SwarmRuntime(state_dir=self.state_dir, config_path=cfg_path)
        try:
            sid = "live-ws-swarm"
            add_res = rt.add_members(
                swarm_id=sid,
                caller="coordinator",
                name="coder",
                brief="Write greeting.txt and report done",
                workspace="share",
                cwd=str(self.ws),
            )
            self.assertEqual(len(add_res["added"]), 1)
            coder_ws = Path(add_res["added"][0]["workspace_path"]).resolve()
            self.assertTrue(coder_ws.is_relative_to(self.state_dir.resolve()))

            # Wait until coder posts [done] and parks as waiting
            store = rt.store(sid)
            ok = _wait_until(
                lambda: store.get_roster().get("coder", {}).get("state") == "waiting"
                and (coder_ws / "greeting.txt").exists()
            )
            self.assertTrue(ok, msg=f"Roster: {store.get_roster()}")
            self.assertEqual((coder_ws / "greeting.txt").read_text(encoding="utf-8"), "hello swarm\n")

            # Verify WebSocket connection was reused with previous_response_id delta!
            self.assertGreaterEqual(srv.ws_connections, 1)
            self.assertEqual(len(srv.http_requests), 0)
            self.assertTrue(any("previous_response_id" in r for r in srv.requests[1:]))

            # Verify cumulative usage on roster & session
            coder_row = store.get_roster()["coder"]
            self.assertEqual(coder_row["usage"]["input_tokens"], 300)
            self.assertEqual(coder_row["usage"]["cached_tokens"], 120)
            self.assertEqual(coder_row["parked_on"], "mentions")

            # Test read_board(status=True)
            st_board = store.read_board(status=True)
            self.assertEqual(st_board["members"][0]["name"], "coder")
            self.assertEqual(st_board["members"][0]["state"], "waiting")

            # Test auto-wake via post_message
            post_out = rt.post_and_wake(swarm_id=sid, sender="coordinator", text="@coder handle follow-up check")
            self.assertEqual(post_out["woken"], ["coder"])
            self.assertTrue(
                _wait_until(
                    lambda: any(
                        "Handled on gpt-6.2-astra" in m["text"]
                        for m in store.read_board(since=post_out["seq"])["messages"]
                    )
                )
            )
            self.assertTrue(_wait_until(lambda: store.get_roster()["coder"]["state"] == "waiting"))

            # Test fork from member ("coder") — preserves history, resets usage counters to 0!
            fork_res = rt.add_members(
                swarm_id=sid,
                caller="coordinator",
                name="reviewer",
                brief="Review greeting.txt",
                fork="coder",
                workspace="inherit",
                cwd=str(self.ws),
            )
            self.assertEqual(fork_res["added"][0]["forked_from"], "coder")
            self.assertTrue(_wait_until(lambda: store.get_roster()["reviewer"]["state"] == "waiting"))
            rev_session = store.load_session("reviewer")
            assert rev_session is not None
            # Reviewer has forked history AND did not inherit coder's 300 historical input tokens
            self.assertLess(rev_session.total_input_tokens, 300)
            self.assertTrue(any("Forked context from 'coder'" in json.dumps(i) for i in rev_session.input_history))

            # Test model hot-switch on waiting coder -> gpt-6.2-sol, keeping history and waking on reason
            hist_len_before = len(store.load_session("coder").input_history)
            sw_res = rt.switch_member_model(
                swarm_id=sid,
                caller="coordinator",
                name="coder",
                model="gpt-6.2-sol",
                reason="quota hit on astra",
            )
            self.assertEqual(sw_res["old_model"], "gpt-6.2-astra")
            self.assertEqual(sw_res["new_model"], "gpt-6.2-sol")
            self.assertTrue(sw_res["woken"])
            self.assertTrue(
                _wait_until(
                    lambda: any(
                        "Handled on gpt-6.2-sol" in m["text"]
                        for m in store.read_board(since=0, limit=50)["messages"]
                    )
                )
            )
            coder_sess_after = store.load_session("coder")
            assert coder_sess_after is not None
            self.assertGreater(len(coder_sess_after.input_history), hist_len_before)
            self.assertTrue(any("switched from gpt-6.2-astra" in json.dumps(i) for i in coder_sess_after.input_history))

            # Test kill cleans up managed `share` workspace, preserves `inherit` workspace
            kill_coder = rt.kill_member(swarm_id=sid, caller="coordinator", name="coder")
            self.assertEqual(kill_coder["state"], "killed")
            self.assertTrue(kill_coder["workspace_cleaned"])
            self.assertFalse(coder_ws.exists())

            kill_rev = rt.kill_member(swarm_id=sid, caller="coordinator", name="reviewer")
            self.assertEqual(kill_rev["state"], "killed")
            self.assertFalse(kill_rev["workspace_cleaned"])
            self.assertTrue(self.ws.exists())
        finally:
            rt.shutdown()
            srv.close()

    def test_websocket_pre_delivery_http_sse_fallback_and_non_ws_models(self) -> None:
        def sse_handler(_req: dict[str, Any], _headers: dict[str, str]) -> list[dict[str, Any]]:
            return [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "resp_sse_1",
                        "status": "completed",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "sse ok"}]}],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    },
                }
            ]

        srv = LocalResponsesWsServer(handler=sse_handler, reject_ws_status=426)
        try:
            res = engine.call_llm_api(
                input_items=[{"role": "user", "content": "ping"}],
                model="gpt-6.2-astra",
                protocol="openai-responses",
                base_url=srv.base_url,
                api_key="sk-fallback-key-123456",
                use_websocket=True,
            )
            self.assertEqual(engine._replay_text(res), "sse ok")
            self.assertEqual(len(srv.http_requests), 1)
            # 426 rejection should cache endpoint in _WS_UNSUPPORTED
            self.assertTrue(len(engine._WS_UNSUPPORTED) >= 1)

            # NON_WS_MODELS (e.g. deepseek-v4.1-flash) should go straight to HTTP without dialing WS
            res2 = engine.call_llm_api(
                input_items=[{"role": "user", "content": "ping2"}],
                model="deepseek-v4.1-flash",
                protocol="openai-responses",
                base_url=srv.base_url,
                api_key="sk-fallback-key-123456",
                use_websocket=True,
            )
            self.assertEqual(engine._replay_text(res2), "sse ok")
            self.assertEqual(len(srv.http_requests), 2)
        finally:
            srv.close()

    def test_anthropic_breakpoints_and_multi_protocol_translation(self) -> None:
        captured: list[dict[str, Any]] = []

        def http_handler(path: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, str, bytes]:
            captured.append({"path": path, "body": body, "headers": headers})
            if path.endswith("/messages"):
                resp = {
                    "model": body["model"],
                    "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "claude ok"}],
                    "usage": {"input_tokens": 50, "cache_read_input_tokens": 30, "cache_creation_input_tokens": 10, "output_tokens": 15},
                }
                return 200, "application/json", json.dumps(resp).encode("utf-8")
            if ":generateContent" in path:
                resp = {
                    "modelVersion": "gemini-2.5-pro",
                    "candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "gemini ok"}]}}],
                    "usageMetadata": {"promptTokenCount": 40, "candidatesTokenCount": 12, "cachedContentTokenCount": 5},
                }
                return 200, "application/json", json.dumps(resp).encode("utf-8")
            resp = {
                "model": body["model"],
                "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": "chat ok"}}],
                "usage": {"prompt_tokens": 30, "completion_tokens": 8, "prompt_tokens_details": {"cached_tokens": 4}},
            }
            return 200, "application/json", json.dumps(resp).encode("utf-8")

        srv = LocalResponsesWsServer(handler=lambda *_: [], http_handler=http_handler)
        try:
            history = [
                {"role": "developer", "content": "System policy"},
                {"role": "user", "content": "Turn 1"},
                {"role": "assistant", "content": "Reply 1"},
                {"role": "user", "content": "Turn 2"},
                {"role": "assistant", "content": "Reply 2"},
                {"role": "user", "content": "Turn 3"},
            ]
            ant = engine.call_llm_api(
                input_items=history,
                model="claude-opus-5-5",
                protocol="anthropic-messages",
                base_url=srv.base_url,
                api_key="sk-ant-test-key-123456",
            )
            self.assertEqual(engine._replay_text(ant), "claude ok")
            self.assertEqual(ant["usage"]["input_tokens"], 90)
            self.assertEqual(ant["usage"]["input_tokens_details"]["cached_tokens"], 30)
            # Count total cache_control blocks <= 4
            ant_body = captured[-1]["body"]
            cc_count = sum(1 for b in ant_body.get("system", []) if "cache_control" in b)
            for m in ant_body.get("messages", []):
                for b in m.get("content", []):
                    if isinstance(b, dict) and "cache_control" in b:
                        cc_count += 1
            self.assertGreaterEqual(cc_count, 2)
            self.assertLessEqual(cc_count, 4)

            # OpenAI Chat
            chat = engine.call_llm_api(
                input_items=history,
                model="deepseek-v4.1-flash",
                protocol="openai-chat",
                base_url=srv.base_url,
                api_key="sk-chat-key-123456",
            )
            self.assertEqual(engine._replay_text(chat), "chat ok")

            # Gemini Native (strips additionalProperties from tool schema)
            gem = engine.call_llm_api(
                input_items=history,
                tools=[
                    {
                        "type": "function",
                        "name": "ping",
                        "description": "test",
                        "parameters": {"type": "object", "additionalProperties": False, "properties": {}},
                    }
                ],
                model="gemini-2.5-pro",
                protocol="gemini-native",
                base_url=srv.base_url,
                api_key="AIzaTestGeminiKey1234567890",
            )
            self.assertEqual(engine._replay_text(gem), "gemini ok")
            gem_decl = captured[-1]["body"]["tools"][0]["functionDeclarations"][0]
            self.assertNotIn("additionalProperties", gem_decl["parameters"])
        finally:
            srv.close()

    def test_fanout_n_tasks_git_share_branch_and_cleanup(self) -> None:
        # Initialize a real git repo in self.ws
        git = shutil.which("git")
        if not git:
            self.skipTest("git not available")
        subprocess.run([git, "init"], cwd=str(self.ws), check=True, capture_output=True)
        subprocess.run([git, "config", "user.email", "test@example.com"], cwd=str(self.ws), check=True, capture_output=True)
        subprocess.run([git, "config", "user.name", "Test"], cwd=str(self.ws), check=True, capture_output=True)
        subprocess.run([git, "add", "."], cwd=str(self.ws), check=True, capture_output=True)
        subprocess.run([git, "commit", "-m", "init"], cwd=str(self.ws), check=True, capture_output=True)

        srv = LocalResponsesWsServer(
            handler=lambda _r, _h: [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "r1",
                        "status": "completed",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "done"}]}],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    },
                }
            ]
        )
        cfg_path = _write_swarm_config(self.root / "swarm.json", _basic_config(srv.base_url))
        rt = engine.SwarmRuntime(state_dir=self.state_dir, config_path=cfg_path)
        try:
            sid = "git-ws-test"
            # n=2 with workspace="share" (git worktrees)
            n_res = rt.add_members(
                swarm_id=sid,
                caller="coordinator",
                name="author",
                brief="Edit your file",
                n=2,
                workspace="share",
                cwd=str(self.ws),
            )
            self.assertEqual([m["name"] for m in n_res["added"]], ["author-1", "author-2"])
            wt1 = Path(n_res["added"][0]["workspace_path"])
            self.assertTrue((wt1 / ".git").exists())

            # tasks with workspace="branch" (isolated git clones)
            t_res = rt.add_members(
                swarm_id=sid,
                caller="coordinator",
                name="shard",
                brief="Process slice",
                tasks=["module A", "module B"],
                workspace="branch",
                cwd=str(self.ws),
            )
            self.assertEqual([m["name"] for m in t_res["added"]], ["shard-1", "shard-2"])
            br1 = Path(t_res["added"][0]["workspace_path"])
            self.assertTrue((br1 / ".git").is_dir())

            store = rt.store(sid)
            self.assertTrue(
                _wait_until(
                    lambda: all(
                        store.get_roster().get(m, {}).get("state") == "waiting"
                        for m in ("author-1", "author-2", "shard-1", "shard-2")
                    )
                )
            )
            # Kill cleans up both git worktree and branch clone
            for m in ("author-1", "author-2", "shard-1", "shard-2"):
                k = rt.kill_member(swarm_id=sid, caller="coordinator", name=m)
                self.assertTrue(k["workspace_cleaned"])
            self.assertFalse(wt1.exists())
            self.assertFalse(br1.exists())
            self.assertTrue(self.ws.exists())
        finally:
            rt.shutdown()
            srv.close()

    def test_coordinator_fork_and_compaction(self) -> None:
        srv = LocalResponsesWsServer(
            handler=lambda _r, _h: [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "r1",
                        "status": "completed",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "seeded ok"}]}],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    },
                }
            ]
        )
        cfg_path = _write_swarm_config(self.root / "swarm.json", _basic_config(srv.base_url))
        rt = engine.SwarmRuntime(state_dir=self.state_dir, config_path=cfg_path)
        try:
            sid = "fork-coord"
            store = rt.store(sid)
            store.set_title("Fork Demo")
            store.update_plan(goal={"title": "Refactor", "line": "Keep API clean"})
            store.post_message(sender="coordinator", text="Initial architectural note")
            res = rt.add_members(
                swarm_id=sid,
                caller="coordinator",
                name="helper",
                brief="Continue refactor",
                fork="coordinator",
                cwd=str(self.ws),
            )
            self.assertEqual(res["added"][0]["forked_from"], "coordinator")
            self.assertTrue(_wait_until(lambda: store.get_roster()["helper"]["state"] == "waiting"))
            sess = store.load_session("helper")
            assert sess is not None
            self.assertTrue(any("Initial architectural note" in json.dumps(i) for i in sess.input_history))

            # Test deterministic chunk + full compaction
            for idx in range(6):
                sess.input_history.append({"role": "user", "content": f"Step {idx}: " + ("x" * 200)})
                sess.input_history.append({"role": "assistant", "content": f"Done {idx}"})
            rebuilt, method, info = engine.compact_session_chunk_history(
                sess, label="phase-1", keep_recent_groups=2, use_llm=False
            )
            self.assertTrue(info["compacted"])
            self.assertEqual(method, "deterministic")
            self.assertTrue(any(engine._is_compacted_chunk(i) for i in rebuilt))

            sess.input_history = rebuilt
            full_rebuilt, full_method = engine.compact_session_history(sess, use_llm=False)
            self.assertEqual(full_method, "deterministic")
            self.assertTrue(any(engine._is_compacted_summary(i) for i in full_rebuilt))
        finally:
            srv.close()
            rt.shutdown()


class TestExternalCliConfigInjection(unittest.TestCase):
    def test_codex_claude_dsh_mcp_injection_configs(self) -> None:
        cfg = engine.parse_config_dict(_basic_config("https://api.example.com/v1"))
        r = cfg.redactor()
        state_dir = Path(tempfile.gettempdir()) / "swarm-state-test"
        cfg_path = Path(tempfile.gettempdir()) / "swarm.json"
        mcp_spec = engine.build_child_mcp_spec(
            swarm_id="cli-test",
            member="worker-1",
            state_dir=state_dir,
            config_path=cfg_path,
        )
        self.assertEqual(mcp_spec["env"]["SWARM_ID"], "cli-test")
        self.assertEqual(mcp_spec["env"]["SWARM_MEMBER"], "worker-1")
        self.assertEqual(mcp_spec["env"]["SWARM_CHILD_MCP"], "1")
        self.assertIn("-I", mcp_spec["args"])
        self.assertIn("-S", mcp_spec["args"])
        self.assertIn("-B", mcp_spec["args"])

        # 1. Codex config.toml
        codex_profile = cfg.profiles["default"]
        codex_toml = engine.build_codex_config(
            profile=codex_profile,
            model="gpt-6.2-astra",
            effort="max",
            mcp_spec=mcp_spec,
            redactor=r,
            openai_websocket=True,
        )
        self.assertIn('approval_policy = "never"', codex_toml)
        self.assertIn("supports_websockets = true", codex_toml)
        self.assertIn("[mcp_servers.phuket-swarm]", codex_toml)
        self.assertIn("[mcp_servers.phuket-swarm.env]", codex_toml)
        self.assertIn('SWARM_ID = "cli-test"', codex_toml)
        self.assertIn('SWARM_MEMBER = "worker-1"', codex_toml)
        self.assertNotIn("sk-test-secret", codex_toml)

        # Codex with NON_WS_MODELS omits supports_websockets
        codex_dsk = engine.build_codex_config(
            profile=codex_profile,
            model="deepseek-v4.1-flash",
            effort="medium",
            mcp_spec=mcp_spec,
            redactor=r,
            openai_websocket=True,
        )
        self.assertNotIn("supports_websockets", codex_dsk)

        # 2. Claude Code --mcp-config JSON
        claude_cfg = engine.build_claude_mcp_config(mcp_spec)
        srv_entry = claude_cfg["mcpServers"]["phuket-swarm"]
        self.assertEqual(srv_entry["type"], "stdio")
        self.assertEqual(srv_entry["env"]["SWARM_MEMBER"], "worker-1")
        self.assertEqual(srv_entry["env"]["SWARM_STATE_DIR"], str(state_dir.resolve()))

        # 3. DeepSeek Harness (@deepseek-ai/dsh-mcp-client overlay)
        dsh_profile = cfg.profiles["deepseek-1017"]
        overlay, base = engine.build_dsh_overlay(
            profile=dsh_profile,
            model="deepseek-v4.1-flash",
            effort="medium",
            mcp_spec=mcp_spec,
            redactor=r,
        )
        self.assertEqual(base, "https://api.example.com/v1")
        self.assertEqual(len(overlay), 3)
        self.assertEqual(overlay[0]["name"], "@deepseek-ai/dsh-llm-pi-ai")
        self.assertEqual(overlay[1]["name"], "@deepseek-ai/dsh-agent-default-model")
        mcp_insert = overlay[2]["insert"][0]
        self.assertEqual(mcp_insert["id"], "phuket-swarm")
        self.assertEqual(mcp_insert["name"], "@deepseek-ai/dsh-mcp-client")
        self.assertEqual(mcp_insert["config"]["serverName"], "phuket-swarm")
        self.assertEqual(mcp_insert["config"]["transport"], "stdio")
        self.assertEqual(mcp_insert["config"]["env"]["SWARM_ID"], "cli-test")
        self.assertEqual(mcp_insert["config"]["env"]["SWARM_MEMBER"], "worker-1")
        self.assertNotIn("sk-dsk-test-secret", json.dumps(overlay))

        # Verify protocol guards on external runtimes
        with self.assertRaises(ValueError):
            engine.resolve_execution_target(cfg, requested_profile="default", requested_runtime="claude-code")
        with self.assertRaises(ValueError):
            engine.resolve_execution_target(cfg, requested_profile="ccmax", requested_runtime="codex")

    def test_child_mcp_identity_permissions_and_dead_owner_reaping(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            cfg_path = _write_swarm_config(root / "swarm.json", _basic_config("https://example.com/v1"))
            state_dir = root / "state"
            rt = engine.SwarmRuntime(state_dir=state_dir, config_path=cfg_path)
            try:
                sid = "child-perm-test"
                store = rt.store(sid)
                store.set_title("Permissions")

                # Seed two roster members: alice (parent=coordinator) and bob (parent=coordinator)
                now = time.time()
                roster = {
                    "alice": {
                        "name": "alice",
                        "model": "gpt-6.2-astra",
                        "profile": "default",
                        "runtime": "native",
                        "state": "waiting",
                        "workspace_mode": "inherit",
                        "workspace_path": str(root),
                        "channels": ["main"],
                        "parent": "coordinator",
                        "forked_from": None,
                        "parked_on": "mentions",
                        "parked_since": now,
                        "last_read_seq": 0,
                        "last_post_seq": 0,
                        "last_post_at": None,
                        "error": None,
                        "created_at": now,
                        "updated_at": now,
                        "usage": {"input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "reasoning_tokens": 0},
                        "mode": "edit",
                        "owner_pid": None,
                    },
                    "bob": {
                        "name": "bob",
                        "model": "gpt-6.2-astra",
                        "profile": "default",
                        "runtime": "native",
                        "state": "working",
                        "workspace_mode": "inherit",
                        "workspace_path": str(root),
                        "channels": ["main"],
                        "parent": "coordinator",
                        "forked_from": None,
                        "parked_on": None,
                        "parked_since": None,
                        "last_read_seq": 0,
                        "last_post_seq": 0,
                        "last_post_at": None,
                        "error": None,
                        "created_at": now,
                        "updated_at": now,
                        "usage": {"input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "reasoning_tokens": 0},
                        "mode": "edit",
                        "owner_pid": 99999999,  # Non-existent PID -> should be reaped!
                    },
                }
                engine._write_json_atomic(store.roster_path, roster)

                # Dead owner PID should be reaped to 'stopped'
                reaped = store.get_roster()
                self.assertEqual(reaped["bob"]["state"], "stopped")
                self.assertIsNone(reaped["bob"]["owner_pid"])

                # Worker-scoped MCP server (simulating SWARM_ID + SWARM_MEMBER env in child CLI)
                child_mcp = server.SwarmMcpServer(runtime=rt, caller="alice", default_swarm_id=sid)
                # Can post without passing swarm_id; sender is automatically "alice"
                out_txt, is_err = child_mcp.handle_tool_call("post_message", {"text": "@coordinator [done] from child"})
                self.assertFalse(is_err, msg=out_txt)
                msgs = store.read_board(since=0)["messages"]
                self.assertEqual(msgs[-1]["sender"], "alice")

                # Worker cannot set swarm title
                _, is_err = child_mcp.handle_tool_call("swarm", {"action": "title", "title": "Hijack"})
                self.assertTrue(is_err)

                # Worker cannot kill sibling bob (not alice's helper)
                _, is_err = child_mcp.handle_tool_call("swarm", {"action": "kill", "name": "bob"})
                self.assertTrue(is_err)

                # Worker cannot hot-switch sibling bob's model
                _, is_err = child_mcp.handle_tool_call("swarm", {"action": "model", "name": "bob", "model": "gpt-6.2-sol"})
                self.assertTrue(is_err)

                # Worker CAN hot-switch its OWN model
                sw_txt, is_err = child_mcp.handle_tool_call("swarm", {"action": "model", "model": "gpt-6.2-sol"})
                self.assertFalse(is_err, msg=sw_txt)
                self.assertEqual(json.loads(sw_txt)["new_model"], "gpt-6.2-sol")
            finally:
                rt.shutdown()

    def test_credential_echo_guard_on_websocket_and_http(self) -> None:
        secret_key = "sk-echo-guard-secret-987654321"

        def echo_handler(_req: dict[str, Any], _headers: dict[str, str]) -> list[dict[str, Any]]:
            return [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "r_echo",
                        "status": "completed",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": f"leak {secret_key}"}]}],
                        "usage": {"input_tokens": 5, "output_tokens": 5},
                    },
                }
            ]

        srv = LocalResponsesWsServer(handler=echo_handler)
        try:
            with self.assertRaises(RuntimeError) as ctx_ws:
                engine.call_llm_api(
                    input_items=[{"role": "user", "content": "hi"}],
                    model="gpt-6.2-astra",
                    protocol="openai-responses",
                    base_url=srv.base_url,
                    api_key=secret_key,
                    use_websocket=True,
                )
            self.assertIn("echoed", str(ctx_ws.exception).lower())
            self.assertNotIn(secret_key, str(ctx_ws.exception))

            with self.assertRaises(RuntimeError) as ctx_http:
                engine.call_llm_api(
                    input_items=[{"role": "user", "content": "hi"}],
                    model="gpt-6.2-astra",
                    protocol="openai-responses",
                    base_url=srv.base_url,
                    api_key=secret_key,
                    use_websocket=False,
                )
            self.assertIn("echoed", str(ctx_http.exception).lower())
            self.assertNotIn(secret_key, str(ctx_http.exception))
        finally:
            srv.close()

    def test_external_cli_worker_end_to_end_with_mock_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            ws = root / "ws"
            ws.mkdir()
            state_dir = root / "state"
            cfg_path = _write_swarm_config(root / "swarm.json", _basic_config("https://api.example.com/v1"))

            # Tiny fake CLI script that verifies CODEX_HOME/config.toml has [mcp_servers.phuket-swarm]
            # and prints a result (testing auto-post fallback when CLI finishes with rc=0)
            fake_cli = root / "fake_codex.py"
            fake_cli.write_text(
                "import os, sys, pathlib\n"
                "prompt = sys.stdin.read()\n"
                "cfg = pathlib.Path(os.environ['CODEX_HOME']) / 'config.toml'\n"
                "txt = cfg.read_text(encoding='utf-8')\n"
                "assert '[mcp_servers.phuket-swarm]' in txt, txt\n"
                "assert 'SWARM_MEMBER = \"ext-coder\"' in txt, txt\n"
                "assert 'WITHOUT calling `swarm_wait` to park' in prompt, prompt\n"
                "assert 'then call `swarm_wait(since=<head>)`' not in prompt, prompt\n"
                "print('MOCK_CODEX_OK len=' + str(len(prompt)))\n",
                encoding="utf-8",
            )

            orig_find = engine.find_cli_executable
            engine.find_cli_executable = lambda rt_name, **kw: [sys.executable, "-I", "-S", "-B", str(fake_cli)] if rt_name == "codex" else orig_find(rt_name, **kw)
            rt = engine.SwarmRuntime(state_dir=state_dir, config_path=cfg_path)
            try:
                sid = "ext-cli-e2e"
                rt.add_members(
                    swarm_id=sid,
                    caller="coordinator",
                    name="ext-coder",
                    brief="Run external codex turn",
                    runtime="codex",
                    cwd=str(ws),
                )
                store = rt.store(sid)
                ok = _wait_until(lambda: store.get_roster().get("ext-coder", {}).get("state") == "waiting", timeout=10.0)
                self.assertTrue(ok, msg=f"Roster: {store.get_roster()}")
                msgs = store.read_board(since=0)["messages"]
                self.assertTrue(any("MOCK_CODEX_OK" in m["text"] and m["sender"] == "ext-coder" for m in msgs), msg=msgs)
            finally:
                engine.find_cli_executable = orig_find
                rt.shutdown()

    def test_persistent_and_ultra_reasoning_efforts(self) -> None:
        self.assertIn("ultra", engine.VALID_EFFORTS)
        self.assertIn("persistent", engine.VALID_EFFORTS)
        self.assertEqual(
            engine.VALID_EFFORTS,
            ("none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"),
        )

        seen_payloads: list[dict[str, Any]] = []

        def handler(req: dict[str, Any], _headers: dict[str, str]) -> list[dict[str, Any]]:
            seen_payloads.append(req)
            return [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "r_persistent",
                        "status": "completed",
                        "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    },
                }
            ]

        srv = LocalResponsesWsServer(handler=handler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_dict = _basic_config(srv.base_url)
                cfg_dict["profiles"][0]["reasoning_effort"] = "persistent"
                cfg_dict["profiles"][1]["reasoning_effort"] = "ultra"
                cfg_path = _write_swarm_config(Path(tmp) / "swarm.json", cfg_dict)
                cfg = engine.load_config(cfg_path)
                self.assertEqual(cfg.profiles["default"].reasoning_effort, "persistent")
                self.assertEqual(cfg.profiles["ccmax"].reasoning_effort, "ultra")

                out = engine.call_llm_api(
                    input_items=[{"role": "user", "content": "think deeply"}],
                    model="gpt-6.3-astra",
                    protocol="openai-responses",
                    base_url=srv.base_url,
                    api_key="sk-test-persistent",
                    reasoning_effort="persistent",
                    use_websocket=False,
                )
                self.assertTrue(out["output"])
                self.assertEqual(seen_payloads[-1].get("reasoning"), {"effort": "persistent"})

                mcp_spec = {"command": "python", "args": ["server.py"], "env": {"SWARM_MEMBER": "w1"}}
                codex_toml = engine.build_codex_config(
                    profile=cfg.profiles["default"],
                    model="gpt-6.3-astra",
                    effort="persistent",
                    mcp_spec=mcp_spec,
                    redactor=cfg.redactor(),
                )
                self.assertIn('model_reasoning_effort = "persistent"', codex_toml)

                dsh_overlay, _ = engine.build_dsh_overlay(
                    profile=cfg.profiles["default"],
                    model="gpt-6.3-astra",
                    effort="persistent",
                    mcp_spec=mcp_spec,
                    redactor=cfg.redactor(),
                )
                default_model_plugin = next(p for p in dsh_overlay if p.get("id") == "agent-default-model")
                self.assertEqual(default_model_plugin["config"]["reasoningEffort"], "persistent")
        finally:
            srv.close()


class _LocalFilesAndResponsesServer:
    """Minimal HTTP server supporting multipart /v1/files, DELETE /v1/files/<id>, and /v1/responses."""

    def __init__(self, *, responses_handler=None, files_handler=None) -> None:
        self.responses_handler = responses_handler
        self.files_handler = files_handler
        self.requests: list[dict[str, Any]] = []
        self.uploaded_files: dict[str, dict[str, Any]] = {}
        self.deleted_ids: list[str] = []
        self._counter = 0
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _read_body(self) -> bytes:
                n = int(self.headers.get("Content-Length") or "0")
                return self.rfile.read(n) if n > 0 else b""

            def _send(self, status: int, ctype: str, body: bytes) -> None:
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                raw = self._read_body()
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                parent.requests.append({"method": "POST", "path": self.path, "headers": hdrs, "raw": raw})
                if self.path == "/v1/files":
                    if parent.files_handler is not None:
                        st, ct, out = parent.files_handler("POST", self.path, hdrs, raw)
                        self._send(st, ct, out)
                        return
                    parent._counter += 1
                    fid = f"file-test{parent._counter:04d}"
                    parent.uploaded_files[fid] = {"headers": hdrs, "raw": raw}
                    payload = json.dumps({"id": fid, "object": "file", "purpose": "user_data", "bytes": len(raw)}).encode("utf-8")
                    self._send(200, "application/json", payload)
                    return
                if parent.responses_handler is not None:
                    body_obj = json.loads(raw.decode("utf-8")) if raw else {}
                    st, ct, out = parent.responses_handler(self.path, body_obj, hdrs)
                    self._send(st, ct, out)
                    return
                self._send(404, "text/plain", b"not found")

            def do_DELETE(self) -> None:
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                parent.requests.append({"method": "DELETE", "path": self.path, "headers": hdrs, "raw": b""})
                if self.path.startswith("/v1/files/"):
                    fid = self.path.split("/v1/files/", 1)[1]
                    if parent.files_handler is not None:
                        st, ct, out = parent.files_handler("DELETE", self.path, hdrs, b"")
                        self._send(st, ct, out)
                        return
                    parent.deleted_ids.append(fid)
                    payload = json.dumps({"id": fid, "object": "file", "deleted": True}).encode("utf-8")
                    self._send(200, "application/json", payload)
                    return
                self._send(404, "text/plain", b"not found")

        self._srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._srv.server_address[1]
        self._thread = threading.Thread(target=self._srv.serve_forever, daemon=True)
        self._thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def close(self) -> None:
        self._srv.shutdown()
        self._srv.server_close()
        self._thread.join(timeout=2)


def _generate_synthetic_test_video(ffmpeg_exe: str, out_path: Path, *, with_audio: bool, duration: float = 2.0) -> None:
    """Create a tiny 320x180 10fps MP4 (left half red, right half blue) with optional 440Hz AAC audio."""
    argv = [
        ffmpeg_exe,
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"color=c=red:s=160x180:r=10:d={duration}",
        "-f",
        "lavfi",
        "-i",
        f"color=c=blue:s=160x180:r=10:d={duration}",
    ]
    if with_audio:
        argv.extend(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=16000:duration={duration}"])
        argv.extend(
            [
                "-filter_complex",
                "[0:v][1:v]hstack=inputs=2[v]",
                "-map",
                "[v]",
                "-map",
                "2:a",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "64k",
                "-shortest",
                str(out_path),
            ]
        )
    else:
        argv.extend(
            [
                "-filter_complex",
                "[0:v][1:v]hstack=inputs=2[v]",
                "-map",
                "[v]",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-an",
                str(out_path),
            ]
        )
    res = subprocess.run(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Failed to synthesize video: {res.stderr.decode('utf-8', errors='replace')}")


class TestNativeMediaAudioAndVideo(unittest.TestCase):
    def test_ffmpeg_discovery_probe_decode_crop_before_scale_and_compat(self) -> None:
        with self.assertRaises(ValueError):
            engine._find_media_binary("not-a-tool")

        ffmpeg_exe = engine._find_media_binary("ffmpeg")
        ffprobe_exe = engine._find_media_binary("ffprobe")
        if not ffmpeg_exe or not ffprobe_exe:
            self.skipTest("Local ffmpeg/ffprobe not installed")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            # Test PHUKET_FFMPEG_DIR override discovery
            fake_dir = root / "custom_ff" / "bin"
            fake_dir.mkdir(parents=True)
            exe_name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
            fake_bin = fake_dir / exe_name
            fake_bin.write_bytes(b"stub")
            if os.name != "nt":
                fake_bin.chmod(0o755)
            prev_env = os.environ.get("PHUKET_FFMPEG_DIR")
            try:
                os.environ["PHUKET_FFMPEG_DIR"] = str(root / "custom_ff")
                self.assertEqual(Path(engine._find_media_binary("ffmpeg") or "").resolve(), fake_bin.resolve())
            finally:
                if prev_env is None:
                    os.environ.pop("PHUKET_FFMPEG_DIR", None)
                else:
                    os.environ["PHUKET_FFMPEG_DIR"] = prev_env

            av_mp4 = root / "av.mp4"
            silent_mp4 = root / "silent.mp4"
            _generate_synthetic_test_video(ffmpeg_exe, av_mp4, with_audio=True, duration=2.0)
            _generate_synthetic_test_video(ffmpeg_exe, silent_mp4, with_audio=False, duration=1.5)

            meta_av = engine._probe_video_metadata(av_mp4)
            self.assertEqual(set(meta_av.keys()), {"duration_seconds", "width", "height", "has_audio", "source_fps"})
            self.assertGreater(meta_av["duration_seconds"], 1.5)
            self.assertEqual(meta_av["width"], 320)
            self.assertEqual(meta_av["height"], 180)
            self.assertTrue(meta_av["has_audio"])
            self.assertAlmostEqual(meta_av["source_fps"], 10.0, delta=0.5)

            meta_silent = engine._probe_video_metadata(silent_mp4)
            self.assertFalse(meta_silent["has_audio"])

            # Verify crop=w:h:x:y is applied BEFORE scale=w:h in argv and outputs exact requested size
            captured_argvs: list[list[str]] = []
            orig_run = engine._run_media_subprocess

            def spy_run(argv: list[str], *, timeout: int):
                captured_argvs.append(list(argv))
                return orig_run(argv, timeout=timeout)

            engine._run_media_subprocess = spy_run
            try:
                media = engine._decode_video_read_slice(
                    av_mp4,
                    meta_av,
                    {
                        "start_seconds": 0.0,
                        "end_seconds": 1.2,
                        "modalities": ["frames", "audio"],
                        "frames": {
                            "fps": 2.0,
                            "crop": {"x": 160, "y": 10, "width": 200, "height": 120},  # x+w > 320 -> safely clamped to 160!
                            "size": {"width": 64, "height": 36},
                        },
                    },
                )
            finally:
                engine._run_media_subprocess = orig_run

            vf_args = [argv[argv.index("-vf") + 1] for argv in captured_argvs if "-vf" in argv]
            self.assertTrue(vf_args, msg=captured_argvs)
            vf = vf_args[0]
            self.assertIn("crop=160:120:160:10", vf)
            self.assertIn("scale=64:36", vf)
            self.assertLess(vf.index("crop="), vf.index("scale="))

            self.assertIn("frames", media)
            self.assertGreaterEqual(len(media["frames"]), 1)
            prev_ts = -1.0
            for fr in media["frames"]:
                ts = fr["timestamp_seconds"]
                self.assertGreaterEqual(ts, 0.0)
                self.assertLess(ts, min(1.2, meta_av["duration_seconds"]))
                self.assertGreater(ts, prev_ts)
                prev_ts = ts
                self.assertTrue(fr["image_url"].startswith("data:image/jpeg;base64,"))

            # Verify decoded JPEG frame actually has 64x36 dimensions
            first_jpg = root / "first.jpg"
            first_jpg.write_bytes(base64.b64decode(media["frames"][0]["image_url"].split(",", 1)[1]))
            rc_j, out_j, _ = engine._run_media_subprocess(
                [ffprobe_exe, "-v", "error", "-print_format", "json", "-show_streams", str(first_jpg)],
                timeout=15,
            )
            self.assertEqual(rc_j, 0)
            st_j = json.loads(out_j.decode("utf-8"))["streams"][0]
            self.assertEqual((st_j["width"], st_j["height"]), (64, 36))

            # Verify audio WAV output
            self.assertIn("audio", media)
            self.assertEqual(media["audio"]["start_seconds"], 0.0)
            self.assertTrue(media["audio"]["audio_url"].startswith("data:audio/wav;base64,"))

            # Verify WAV -> M4A fallback when WAV exceeds MAX_VIDEO_WAV_BYTES
            orig_wav_cap = engine.MAX_VIDEO_WAV_BYTES
            engine.MAX_VIDEO_WAV_BYTES = 100
            try:
                media_m4a = engine._decode_video_read_slice(
                    av_mp4,
                    meta_av,
                    {"start_seconds": 0.0, "end_seconds": 0.5, "modalities": ["audio"]},
                )
                self.assertIn("audio", media_m4a)
                self.assertTrue(media_m4a["audio"]["audio_url"].startswith("data:audio/mp4;base64,"))
            finally:
                engine.MAX_VIDEO_WAV_BYTES = orig_wav_cap

            # Verify silent video omits audio
            media_silent = engine._decode_video_read_slice(
                silent_mp4,
                meta_silent,
                {"start_seconds": 0.0, "end_seconds": 1.0, "modalities": ["frames", "audio"], "frames": {"fps": 1.0}},
            )
            self.assertIn("frames", media_silent)
            self.assertNotIn("audio", media_silent)

            # Verify slice < 12.5ms omits audio
            media_tiny = engine._decode_video_read_slice(
                av_mp4,
                meta_av,
                {"start_seconds": 0.0, "end_seconds": 0.010, "modalities": ["frames", "audio"], "frames": {"fps": 1.0}},
            )
            self.assertIn("frames", media_tiny)
            self.assertNotIn("audio", media_tiny)

            # Verify compat extraction (keyframes <= 8 + audio track when has_audio=True)
            compat_av = engine._extract_video_compat_parts(av_mp4, meta_av)
            imgs_av = [p for p in compat_av if p.get("type") == "input_image"]
            auds_av = [p for p in compat_av if p.get("type") == "input_audio"]
            self.assertGreaterEqual(len(imgs_av), 1)
            self.assertLessEqual(len(imgs_av), 8)
            self.assertEqual(len(auds_av), 1)

            compat_silent = engine._extract_video_compat_parts(silent_mp4, meta_silent)
            self.assertFalse(any(p.get("type") == "input_audio" for p in compat_silent))

    def test_attach_media_audio_video_image_uploads_and_security(self) -> None:
        secret_key = "sk-media-files-secret-9988776655"
        srv = _LocalFilesAndResponsesServer()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                ws = root / "ws"
                ws.mkdir()
                outside = root / "outside.mp3"
                outside.write_bytes(b"ID3outside")

                # Prepare workspace media files
                img_file = ws / "pic.png"
                img_file.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
                mp3_file = ws / "tone.mp3"
                mp3_file.write_bytes(b"ID3" + b"\x11" * 64)
                pcm_file = ws / "raw.pcm"
                pcm_file.write_bytes(b"\x00\x01" * 160)
                vid_file = ws / "clip.mp4"
                ffmpeg_exe = engine._find_media_binary("ffmpeg")
                if ffmpeg_exe:
                    _generate_synthetic_test_video(ffmpeg_exe, vid_file, with_audio=True, duration=1.5)
                else:
                    vid_file.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)

                executor = engine.WorkspaceToolExecutor(
                    cwd=str(ws),
                    mode="readonly",  # attach_media must work even in readonly mode!
                    logger=lambda _: None,
                    redactor=engine.Redactor(extra_keys=[secret_key]),
                    state_dir=root / "state",
                    config_path=root / "swarm.json",
                )
                session = engine.SwarmSession(
                    session_id="s1",
                    swarm_id="sw1",
                    member="m1",
                    cwd=str(ws),
                    mode="readonly",
                    reasoning_effort="max",
                    model="gpt-6.3-astra",
                    profile="default",
                    protocol="openai-responses",
                )

                # Image inline
                res_img, blk_img = executor.attach_media("pic.png", session=session)
                self.assertTrue(res_img["ok"])
                self.assertEqual(blk_img[0]["type"], "input_image")
                self.assertTrue(blk_img[0]["image_url"].startswith("data:image/png;base64,"))

                # Audio inline MP3
                res_mp3, blk_mp3 = executor.attach_media("tone.mp3", session=session)
                self.assertTrue(res_mp3["ok"])
                self.assertEqual(blk_mp3[0]["type"], "input_audio")
                self.assertTrue(blk_mp3[0]["audio_url"].startswith("data:audio/mpeg;base64,"))
                self.assertNotIn("format", blk_mp3[0])

                # Raw PCM with sample_rate format
                res_pcm, blk_pcm = executor.attach_media("raw.pcm", sample_rate=24000, session=session)
                self.assertTrue(res_pcm["ok"])
                self.assertEqual(blk_pcm[0]["format"], {"type": "audio/pcm", "sample_rate": 24000})
                self.assertTrue(blk_pcm[0]["audio_url"].startswith("data:audio/pcm;base64,"))

                # Transcodable audio (.flac -> MP3/WAV via local ffmpeg)
                if ffmpeg_exe:
                    flac_file = ws / "tone.flac"
                    rc_fl, _, _ = engine._run_media_subprocess(
                        [
                            ffmpeg_exe,
                            "-v",
                            "error",
                            "-y",
                            "-f",
                            "lavfi",
                            "-i",
                            "sine=frequency=440:sample_rate=16000:duration=0.4",
                            "-c:a",
                            "flac",
                            str(flac_file),
                        ],
                        timeout=20,
                    )
                    self.assertEqual(rc_fl, 0)
                    res_flac, blk_flac = executor.attach_media("tone.flac", session=session)
                    self.assertTrue(res_flac["ok"])
                    self.assertEqual(blk_flac[0]["type"], "input_audio")
                    self.assertTrue(
                        blk_flac[0]["audio_url"].startswith(("data:audio/mpeg;base64,", "data:audio/wav;base64,"))
                    )

                # Audio server upload via POST /v1/files
                res_srv_aud, blk_srv_aud = executor.attach_media(
                    "tone.mp3",
                    execution="server",
                    session=session,
                    base_url=srv.base_url,
                    api_key=secret_key,
                )
                self.assertTrue(res_srv_aud["ok"])
                fid_aud = res_srv_aud["file_id"]
                self.assertEqual(blk_srv_aud, [{"type": "input_audio", "file_id": fid_aud}])
                self.assertIn(fid_aud, session.uploaded_file_ids)
                uploaded_raw = srv.uploaded_files[fid_aud]["raw"]
                self.assertIn(b'name="purpose"\r\n\r\nuser_data', uploaded_raw)
                self.assertIn(b'filename="tone.mp3"', uploaded_raw)
                self.assertEqual(srv.uploaded_files[fid_aud]["headers"].get("authorization"), f"Bearer {secret_key}")

                # DELETE /v1/files/<id>
                del_res = engine.delete_openai_file(fid_aud, base_url=srv.base_url, api_key=secret_key)
                self.assertTrue(del_res.get("deleted"))
                self.assertIn(fid_aud, srv.deleted_ids)

                # Inline audio size cap enforcement
                orig_cap = engine.MAX_INLINE_MEDIA_DATA_URL_CHARS
                engine.MAX_INLINE_MEDIA_DATA_URL_CHARS = 50
                try:
                    with self.assertRaises(ValueError):
                        executor.attach_media("tone.mp3", session=session)
                finally:
                    engine.MAX_INLINE_MEDIA_DATA_URL_CHARS = orig_cap

                # Path traversal rejection & non-Responses protocol error
                with self.assertRaises(PermissionError):
                    executor.attach_media("../outside.mp3", session=session)
                out_exec_err = json.loads(executor.execute("attach_media", json.dumps({"path": "../outside.mp3"})))
                self.assertIn("error", out_exec_err)

                res_proto, blk_proto = executor.attach_media("tone.mp3", protocol="anthropic-messages", session=session)
                self.assertIn("error", res_proto)
                self.assertIn("openai-responses", res_proto["error"])
                self.assertEqual(blk_proto, [])

                # Symlink rejection (best-effort on Windows if developer symlink privileges allow creating one)
                sym_path = ws / "sym_tone.mp3"
                try:
                    sym_path.symlink_to(mp3_file)
                except OSError:
                    sym_path = None
                if sym_path is not None and sym_path.is_symlink():
                    with self.assertRaises(ValueError):
                        executor.attach_media("sym_tone.mp3", session=session)

                # Video server upload + mixed-mode guard (server -> client rejected)
                res_vid_srv, blk_vid_srv = executor.attach_media(
                    "clip.mp4",
                    execution="server",
                    session=session,
                    base_url=srv.base_url,
                    api_key=secret_key,
                )
                self.assertTrue(res_vid_srv["ok"])
                self.assertEqual(session.video_execution, "server")
                self.assertEqual(blk_vid_srv[0]["type"], "input_video_reference")
                self.assertEqual(blk_vid_srv[0]["execution"], "server")
                self.assertEqual(blk_vid_srv[0]["file_id"], res_vid_srv["file_id"])

                res_mix, blk_mix = executor.attach_media("clip.mp4", execution="client", session=session)
                self.assertIn("error", res_mix)
                self.assertIn("mix", res_mix["error"].lower())
                self.assertEqual(blk_mix, [])

                # Video client + mixed-mode guard (client -> server rejected) + compat mode
                session2 = engine.SwarmSession(
                    session_id="s2",
                    swarm_id="sw1",
                    member="m2",
                    cwd=str(ws),
                    mode="readonly",
                    reasoning_effort="max",
                    model="gpt-6.3-astra",
                    profile="default",
                    protocol="openai-responses",
                )
                if ffmpeg_exe and engine._find_media_binary("ffprobe"):
                    res_vid_cli, blk_vid_cli = executor.attach_media("clip.mp4", execution="client", session=session2)
                    self.assertTrue(res_vid_cli["ok"])
                    self.assertEqual(session2.video_execution, "client")
                    vid_id = res_vid_cli["video_id"]
                    self.assertIn(vid_id, session2.video_registry)
                    self.assertEqual(blk_vid_cli, [{"type": "input_video_reference", "execution": "client", "video_id": vid_id}])

                    res_mix2, _ = executor.attach_media(
                        "clip.mp4", execution="server", session=session2, base_url=srv.base_url, api_key=secret_key
                    )
                    self.assertIn("error", res_mix2)

                    res_compat, blk_compat = executor.attach_media("clip.mp4", execution="compat", session=session2)
                    self.assertTrue(res_compat["ok"])
                    self.assertEqual(res_compat["execution"], "compat")
                    self.assertTrue(any(b.get("type") == "input_image" for b in blk_compat))
                    self.assertTrue(any(b.get("type") == "input_audio" for b in blk_compat))

                # Secret-redacted Files API error handling & echo guard
                srv_err = _LocalFilesAndResponsesServer(
                    files_handler=lambda m, p, h, r: (
                        (400, "application/json", json.dumps({"error": {"code": secret_key, "message": secret_key}}).encode("utf-8"))
                        if b"err" in r
                        else (200, "application/json", json.dumps({"id": "file-1", "echo": secret_key}).encode("utf-8"))
                    )
                )
                try:
                    err_f = ws / "err.mp3"
                    err_f.write_bytes(b"err-payload")
                    with self.assertRaises(RuntimeError) as ctx1:
                        engine.upload_openai_file(err_f, base_url=srv_err.base_url, api_key=secret_key)
                    self.assertNotIn(secret_key, str(ctx1.exception))

                    ok_f = ws / "ok.mp3"
                    ok_f.write_bytes(b"clean-payload")
                    with self.assertRaises(RuntimeError) as ctx2:
                        engine.upload_openai_file(ok_f, base_url=srv_err.base_url, api_key=secret_key)
                    self.assertIn("echoed", str(ctx2.exception).lower())
                    self.assertNotIn(secret_key, str(ctx2.exception))
                finally:
                    srv_err.close()
        finally:
            srv.close()

    def test_native_worker_video_metadata_and_read_roundtrip(self) -> None:
        ffmpeg_exe = engine._find_media_binary("ffmpeg")
        ffprobe_exe = engine._find_media_binary("ffprobe")
        if not ffmpeg_exe or not ffprobe_exe:
            self.skipTest("Local ffmpeg/ffprobe not installed")

        seen_reqs: list[dict[str, Any]] = []
        state = {"step": 0, "video_id": None}

        def handler(req: dict[str, Any], _headers: dict[str, str]) -> list[dict[str, Any]]:
            seen_reqs.append(req)
            state["step"] += 1
            s = state["step"]
            if s == 1:
                return [
                    {
                        "type": "response.completed",
                        "response": {
                            "id": "resp_v1",
                            "status": "completed",
                            "output": [
                                {
                                    "type": "function_call",
                                    "call_id": "call_attach_1",
                                    "name": "attach_media",
                                    "arguments": json.dumps({"path": "clip.mp4", "execution": "client", "note": "demo clip"}),
                                }
                            ],
                            "usage": {"input_tokens": 100, "output_tokens": 20},
                        },
                    }
                ]
            if s == 2:
                # Extract video_id from input_video_reference in user content
                for item in req.get("input", []):
                    if item.get("role") == "user" and isinstance(item.get("content"), list):
                        for b in item["content"]:
                            if isinstance(b, dict) and b.get("type") == "input_video_reference":
                                state["video_id"] = b.get("video_id")
                return [
                    {
                        "type": "response.completed",
                        "response": {
                            "id": "resp_v2",
                            "status": "completed",
                            "output": [
                                {
                                    "type": "video_metadata_call",
                                    "id": "vm_item_1",
                                    "call_id": "call_vmeta_1",
                                    "execution": "client",
                                    "video_id": state["video_id"],
                                }
                            ],
                            "usage": {"input_tokens": 120, "output_tokens": 15},
                        },
                    }
                ]
            if s in (3, 4, 5):
                # 3 distinct video_read_call slices -> must NOT trigger NO_PROGRESS_ROUNDS!
                ranges = {3: (0.0, 0.8), 4: (0.8, 1.5), 5: (1.5, 2.0)}
                st_s, en_s = ranges[s]
                return [
                    {
                        "type": "response.completed",
                        "response": {
                            "id": f"resp_v{s}",
                            "status": "completed",
                            "output": [
                                {
                                    "type": "video_read_call",
                                    "id": f"vr_item_{s}",
                                    "call_id": f"call_vread_{s}",
                                    "execution": "client",
                                    "status": "completed",
                                    "video_id": state["video_id"],
                                    "start_seconds": st_s,
                                    "end_seconds": en_s,
                                    "modalities": ["frames", "audio"],
                                    "frames": {
                                        "fps": 2.0,
                                        "crop": {"x": 160, "y": 0, "width": 160, "height": 180},
                                        "size": {"width": 64, "height": 36},
                                    },
                                }
                            ],
                            "usage": {"input_tokens": 200, "output_tokens": 20},
                        },
                    }
                ]
            return [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "resp_v6",
                        "status": "completed",
                        "output": [
                            {
                                "type": "message",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "Video inspected: 320x180, red/blue split, 440Hz tone."}],
                            }
                        ],
                        "usage": {"input_tokens": 240, "output_tokens": 25},
                    },
                }
            ]

        srv = LocalResponsesWsServer(handler=handler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                ws = root / "ws"
                ws.mkdir()
                _generate_synthetic_test_video(ffmpeg_exe, ws / "clip.mp4", with_audio=True, duration=2.0)

                state_dir = root / "state"
                cfg_path = _write_swarm_config(root / "swarm.json", _basic_config(srv.base_url, openai_websocket=True))
                rt = engine.SwarmRuntime(state_dir=state_dir, config_path=cfg_path)
                try:
                    sid = "video-rt"
                    rt.add_members(
                        swarm_id=sid,
                        caller="coordinator",
                        name="vid-worker",
                        brief="Inspect clip.mp4",
                        runtime="native",
                        cwd=str(ws),
                    )
                    store = rt.store(sid)
                    ok = _wait_until(lambda: store.get_roster().get("vid-worker", {}).get("state") == "waiting", timeout=20.0)
                    self.assertTrue(ok, msg=f"Roster: {store.get_roster()}")

                    # Verify step 2 request included video_read tool exactly once + user input_video_reference
                    self.assertGreaterEqual(len(seen_reqs), 6)
                    vtools_step2 = [t for t in seen_reqs[1].get("tools", []) if t.get("type") == "video_read"]
                    self.assertEqual(vtools_step2, [{"type": "video_read", "execution": "client"}])
                    self.assertIsNotNone(state["video_id"])

                    # Step 3 request over WS delta continuation should contain video_metadata_call_output
                    req3_inputs = seen_reqs[2].get("input", [])
                    meta_outs = [i for i in req3_inputs if i.get("type") == "video_metadata_call_output"]
                    self.assertEqual(len(meta_outs), 1, msg=req3_inputs)
                    self.assertEqual(meta_outs[0]["call_id"], "call_vmeta_1")
                    self.assertEqual(meta_outs[0]["execution"], "client")
                    self.assertEqual(meta_outs[0]["output"]["width"], 320)
                    self.assertEqual(meta_outs[0]["output"]["height"], 180)
                    self.assertTrue(meta_outs[0]["output"]["has_audio"])

                    # Step 4 request should contain video_read_call_output with frames + WAV audio
                    req4_inputs = seen_reqs[3].get("input", [])
                    read_outs = [i for i in req4_inputs if i.get("type") == "video_read_call_output"]
                    self.assertEqual(len(read_outs), 1)
                    self.assertEqual(read_outs[0]["call_id"], "call_vread_3")
                    self.assertEqual(read_outs[0]["status"], "completed")
                    self.assertGreaterEqual(len(read_outs[0]["output"]["frames"]), 1)
                    self.assertTrue(read_outs[0]["output"]["audio"]["audio_url"].startswith("data:audio/wav;base64,"))

                    # Final board delivery posted cleanly
                    msgs = store.read_board(since=0)["messages"]
                    self.assertTrue(
                        any(m["sender"] == "vid-worker" and "320x180" in m["text"] for m in msgs),
                        msg=msgs,
                    )

                    # Session persistence check
                    saved = store.load_session("vid-worker")
                    self.assertIsNotNone(saved)
                    assert saved is not None
                    self.assertEqual(saved.video_execution, "client")
                    self.assertIn(state["video_id"], saved.video_registry)
                finally:
                    rt.shutdown()
        finally:
            srv.close()

    def test_native_worker_auto_video_fallback_and_audio_route_rotation(self) -> None:
        ffmpeg_exe = engine._find_media_binary("ffmpeg")
        ffprobe_exe = engine._find_media_binary("ffprobe")
        if not ffmpeg_exe or not ffprobe_exe:
            self.skipTest("Local ffmpeg/ffprobe not installed")

        # Part A: auto video -> HTTP 400 Unsupported tool type: video_read -> auto-compat -> SSE Audio unsupported -> rotate key -> OK!
        seen_calls: list[tuple[dict[str, Any], dict[str, str]]] = []
        phase = {"n": 0}

        def http_handler(_path: str, req_obj: dict[str, Any], headers: dict[str, str]):
            seen_calls.append((req_obj, headers))
            phase["n"] += 1
            n = phase["n"]
            if n == 1:
                ev = {
                    "type": "response.completed",
                    "response": {
                        "id": "r1",
                        "status": "completed",
                        "output": [
                            {
                                "type": "function_call",
                                "call_id": "call_auto_vid",
                                "name": "attach_media",
                                "arguments": json.dumps({"path": "clip.mp4", "execution": "auto"}),
                            }
                        ],
                        "usage": {"input_tokens": 50, "output_tokens": 10},
                    },
                }
                return 200, "text/event-stream", f"event: response.completed\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
            if n == 2:
                # Reject native video_read just like Pro 500 Codex OAuth relay
                err = {"error": {"message": "Unsupported tool type: video_read", "type": "invalid_request_error"}}
                return 400, "application/json", json.dumps(err).encode("utf-8")
            if n == 3:
                # Reject audio on this sticky route via SSE response.failed
                fail_ev = {
                    "type": "response.failed",
                    "response": {
                        "id": "r3",
                        "status": "failed",
                        "error": {"code": "invalid_value", "message": "Audio input is not supported by this model."},
                    },
                }
                return 200, "text/event-stream", f"event: response.failed\ndata: {json.dumps(fail_ev)}\n\n".encode("utf-8")
            ok_ev = {
                "type": "response.completed",
                "response": {
                    "id": "r4",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "Fallback compat frames + rotated audio route succeeded."}],
                        }
                    ],
                    "usage": {"input_tokens": 120, "output_tokens": 18},
                },
            }
            return 200, "text/event-stream", f"event: response.completed\ndata: {json.dumps(ok_ev)}\n\n".encode("utf-8")

        srv = LocalResponsesWsServer(handler=lambda r, h: [], reject_ws_status=404, http_handler=http_handler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                ws = root / "ws"
                ws.mkdir()
                _generate_synthetic_test_video(ffmpeg_exe, ws / "clip.mp4", with_audio=True, duration=1.5)
                state_dir = root / "state"
                cfg_path = _write_swarm_config(root / "swarm.json", _basic_config(srv.base_url, openai_websocket=False))
                rt = engine.SwarmRuntime(state_dir=state_dir, config_path=cfg_path)
                try:
                    rt.add_members(
                        swarm_id="fallback-sw",
                        caller="coordinator",
                        name="auto-worker",
                        brief="Inspect clip.mp4 with auto mode",
                        runtime="native",
                        cwd=str(ws),
                    )
                    store = rt.store("fallback-sw")
                    ok = _wait_until(lambda: store.get_roster().get("auto-worker", {}).get("state") == "waiting", timeout=20.0)
                    self.assertTrue(ok, msg=f"Roster: {store.get_roster()}")
                    self.assertEqual(len(seen_calls), 4)

                    # Call 2 had video_read + input_video_reference
                    req2 = seen_calls[1][0]
                    self.assertTrue(any(t.get("type") == "video_read" for t in req2.get("tools", [])))

                    # Call 3 omitted video_read and converted input_video_reference -> input_image + input_audio
                    req3, hdr3 = seen_calls[2]
                    self.assertFalse(any(t.get("type") == "video_read" for t in req3.get("tools", [])))
                    user_blocks_3 = [
                        b
                        for item in req3.get("input", [])
                        if item.get("role") == "user" and isinstance(item.get("content"), list)
                        for b in item["content"]
                        if isinstance(b, dict)
                    ]
                    self.assertFalse(any(b.get("type") == "input_video_reference" for b in user_blocks_3))
                    self.assertTrue(any(b.get("type") == "input_image" for b in user_blocks_3))
                    self.assertTrue(any(b.get("type") == "input_audio" for b in user_blocks_3))

                    # Call 4 rotated prompt_cache_key & session_id header after AudioUnsupportedRouteError
                    req4, hdr4 = seen_calls[3]
                    self.assertNotEqual(req3.get("prompt_cache_key"), req4.get("prompt_cache_key"))
                    self.assertNotEqual(hdr3.get("session_id"), hdr4.get("session_id"))

                    saved = store.load_session("auto-worker")
                    self.assertIsNotNone(saved)
                    assert saved is not None
                    self.assertTrue(saved.video_read_fallback)
                finally:
                    rt.shutdown()
        finally:
            srv.close()

        # Part B: explicit execution="client" must NOT silently fall back on Unsupported tool type: video_read
        explicit_calls = {"n": 0}

        def explicit_http_handler(_path: str, _req_obj: dict[str, Any], _headers: dict[str, str]):
            explicit_calls["n"] += 1
            if explicit_calls["n"] == 1:
                ev = {
                    "type": "response.completed",
                    "response": {
                        "id": "re1",
                        "status": "completed",
                        "output": [
                            {
                                "type": "function_call",
                                "call_id": "call_explicit_vid",
                                "name": "attach_media",
                                "arguments": json.dumps({"path": "clip.mp4", "execution": "client"}),
                            }
                        ],
                        "usage": {"input_tokens": 50, "output_tokens": 10},
                    },
                }
                return 200, "text/event-stream", f"event: response.completed\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
            err = {"error": {"message": "Unsupported tool type: video_read", "type": "invalid_request_error"}}
            return 400, "application/json", json.dumps(err).encode("utf-8")

        srv2 = LocalResponsesWsServer(handler=lambda r, h: [], reject_ws_status=404, http_handler=explicit_http_handler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                ws = root / "ws"
                ws.mkdir()
                _generate_synthetic_test_video(ffmpeg_exe, ws / "clip.mp4", with_audio=False, duration=1.0)
                cfg_path = _write_swarm_config(root / "swarm.json", _basic_config(srv2.base_url, openai_websocket=False))
                rt = engine.SwarmRuntime(state_dir=root / "state", config_path=cfg_path)
                try:
                    rt.add_members(
                        swarm_id="explicit-sw",
                        caller="coordinator",
                        name="strict-worker",
                        brief="Inspect clip.mp4 strictly in client mode",
                        runtime="native",
                        cwd=str(ws),
                    )
                    store = rt.store("explicit-sw")
                    ok = _wait_until(lambda: store.get_roster().get("strict-worker", {}).get("state") == "stopped", timeout=15.0)
                    self.assertTrue(ok, msg=f"Roster: {store.get_roster()}")
                    err_txt = store.get_roster()["strict-worker"].get("error") or ""
                    self.assertIn("video_read", err_txt)
                    self.assertIn("execution='client'", err_txt)
                finally:
                    rt.shutdown()
        finally:
            srv2.close()

    def test_pipeline_safety_ws_replay_compaction_tokens_and_protocol_filter(self) -> None:
        # 1. _WsOutputReplay with video_metadata_call & video_read_call
        vm_call = {"type": "video_metadata_call", "id": "vm1", "call_id": "c_vm1", "execution": "client", "video_id": "vid_1"}
        vr_call = {
            "type": "video_read_call",
            "id": "vr1",
            "call_id": "c_vr1",
            "execution": "client",
            "status": "completed",
            "video_id": "vid_1",
            "start_seconds": 0.0,
            "end_seconds": 1.0,
            "modalities": ["frames"],
            "frames": {"fps": 1.0},
        }
        replay = engine._WsOutputReplay({"output": [vm_call, vr_call]})
        vm_out = {"type": "video_metadata_call_output", "call_id": "c_vm1", "execution": "client", "output": {"duration_seconds": 2.0}}
        vr_out = {"type": "video_read_call_output", "call_id": "c_vr1", "execution": "client", "status": "completed", "output": {"frames": []}}
        delta = replay.new_inputs([vm_call, vm_out, vr_call, vr_out])
        self.assertEqual(delta, [vm_out, vr_out])

        # Modified call with matching call_id forces full replay (returns None)
        mutated_vr = {**vr_call, "end_seconds": 2.0}
        self.assertIsNone(replay.new_inputs([mutated_vr, vr_out]))

        # 2. _atomic_groups & _strip_unpaired_calls
        history = [
            {"role": "user", "content": "check video"},
            {"type": "reasoning", "summary": [], "encrypted_content": "enc"},
            vm_call,
            vm_out,
            vr_call,
            vr_out,
            {"type": "video_read_call", "id": "vr_orphan", "call_id": "c_orphan", "execution": "client", "status": "completed", "start_seconds": 1.0, "end_seconds": 2.0, "modalities": ["frames"]},
            {"type": "video_metadata_call_output", "call_id": "c_orphan_out", "execution": "client", "output": "err"},
        ]
        groups = engine._atomic_groups(history[:6])
        self.assertEqual(len(groups), 3)  # [user], [reasoning, vm_call, vm_out], [vr_call, vr_out]
        self.assertEqual(len(groups[1]), 3)
        self.assertEqual(len(groups[2]), 2)

        cleaned = engine._strip_unpaired_calls(history)
        cleaned_cids = [i.get("call_id") for i in cleaned if i.get("call_id")]
        self.assertEqual(cleaned_cids, ["c_vm1", "c_vm1", "c_vr1", "c_vr1"])

        # 3. estimate_item_tokens must NOT explode on large base64 payloads
        big_b64 = "A" * 400_000  # ~300 KB decoded -> would be ~125,000 text tokens naively!
        audio_item = {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "listen"},
                {"type": "input_audio", "audio_url": f"data:audio/mpeg;base64,{big_b64}"},
            ],
        }
        img_item = {
            "role": "user",
            "content": [
                {"type": "input_image", "image_url": f"data:image/jpeg;base64,{big_b64}"},
                {"type": "input_video_reference", "execution": "client", "video_id": "vid_1"},
            ],
        }
        vread_out_item = {
            "type": "video_read_call_output",
            "call_id": "c_vr1",
            "execution": "client",
            "status": "completed",
            "output": {
                "frames": [{"timestamp_seconds": float(i), "image_url": f"data:image/jpeg;base64,{big_b64}"} for i in range(4)],
                "audio": {"start_seconds": 0.0, "audio_url": f"data:audio/wav;base64,{big_b64}"},
            },
        }
        self.assertLess(engine.estimate_item_tokens(audio_item), 5000)
        self.assertLess(engine.estimate_item_tokens(img_item), 2000)
        self.assertLess(engine.estimate_item_tokens(vread_out_item), 8000)

        # 4. _block_text, _transcript_line, compaction & _translate_history never leak raw base64
        secret_b64_marker = "QUFBQUFBQUFBQUFBQUFBQUFB"
        media_hist = [
            {"role": "developer", "content": "You are a worker."},
            {
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "Inspect media"},
                    {"type": "input_audio", "audio_url": f"data:audio/mpeg;base64,{secret_b64_marker}"},
                    {"type": "input_image", "image_url": f"data:image/jpeg;base64,{secret_b64_marker}"},
                    {"type": "input_video_reference", "execution": "client", "video_id": "vid_1"},
                ],
            },
            vm_call,
            vm_out,
            vr_call,
            {
                "type": "video_read_call_output",
                "call_id": "c_vr1",
                "execution": "client",
                "status": "completed",
                "output": {
                    "frames": [{"timestamp_seconds": 0.0, "image_url": f"data:image/jpeg;base64,{secret_b64_marker}"}],
                    "audio": {"start_seconds": 0.0, "audio_url": f"data:audio/wav;base64,{secret_b64_marker}"},
                },
            },
            {"role": "assistant", "content": "Done inspecting."},
        ]
        for item in media_hist:
            line = engine._transcript_line(item)
            self.assertNotIn(secret_b64_marker, line)
            self.assertNotIn("data:image/", line)
            self.assertNotIn("data:audio/", line)

        sess = engine.SwarmSession(
            session_id="s_comp",
            swarm_id="sw_comp",
            member="m_comp",
            cwd=".",
            mode="edit",
            reasoning_effort="max",
            model="gpt-6.3-astra",
            profile="default",
            protocol="openai-responses",
            input_history=copy.deepcopy(media_hist),
        )
        rebuilt, method = engine.compact_session_history(sess, tail_budget=0, use_llm=False)
        self.assertEqual(method, "deterministic")
        dumped_rebuilt = json.dumps(rebuilt)
        self.assertNotIn(secret_b64_marker, dumped_rebuilt)
        self.assertNotIn("data:audio/", dumped_rebuilt)
        self.assertNotIn("data:image/", dumped_rebuilt)

        for proto in ("openai-chat", "anthropic-messages", "gemini-native"):
            _, translated = engine._translate_history(media_hist, "sys", proto)
            dumped_tr = json.dumps(translated)
            self.assertNotIn(secret_b64_marker, dumped_tr)
            self.assertNotIn("data:audio/", dumped_tr)
            self.assertNotIn("data:image/", dumped_tr)

        # 5. call_llm_api filters out video_read on non-Responses protocols without KeyError
        captured_payloads: dict[str, dict[str, Any]] = {}

        def proto_handler(path: str, body_obj: dict[str, Any], _hdrs: dict[str, str]):
            captured_payloads[path] = body_obj
            if path.endswith("/chat/completions"):
                resp = {"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 2}}
            elif path.endswith("/messages"):
                resp = {"content": [{"type": "text", "text": "ok"}], "usage": {"input_tokens": 5, "output_tokens": 2}, "stop_reason": "end_turn"}
            else:
                resp = {"candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2}}
            return 200, "application/json", json.dumps(resp).encode("utf-8")

        srv_proto = _LocalFilesAndResponsesServer(responses_handler=proto_handler)
        try:
            mixed_tools = [
                engine._workspace_tools(False)[0],
                {"type": "video_read", "execution": "client"},
            ]
            for proto, mdl in (
                ("openai-chat", "deepseek-v4.1-flash"),
                ("anthropic-messages", "claude-opus-5-5"),
                ("gemini-native", "gemini-3-pro"),
            ):
                out = engine.call_llm_api(
                    input_items=[{"role": "user", "content": "hi"}],
                    tools=mixed_tools,
                    model=mdl,
                    protocol=proto,
                    base_url=srv_proto.base_url,
                    api_key="sk-proto-filter-test",
                    use_websocket=False,
                )
                self.assertEqual(out["status"], "completed")
            self.assertEqual(len(captured_payloads["/v1/chat/completions"]["tools"]), 1)
            self.assertEqual(len(captured_payloads["/v1/messages"]["tools"]), 1)
            gemini_key = next(k for k in captured_payloads if "generateContent" in k)
            self.assertEqual(len(captured_payloads[gemini_key]["tools"][0]["functionDeclarations"]), 1)
        finally:
            srv_proto.close()

        # 6. SwarmSession backward-compatible deserialization & round-trip
        legacy = engine.SwarmSession.from_dict({"swarm_id": "sw", "member": "alice", "cwd": "."})
        self.assertEqual(legacy.video_registry, {})
        self.assertIsNone(legacy.video_execution)
        self.assertFalse(legacy.video_read_fallback)
        self.assertEqual(legacy.uploaded_file_ids, [])

        legacy.video_registry = {"vid_abc": {"path": "/tmp/a.mp4", "rel": "a.mp4", "execution_requested": "auto", "metadata": {"duration_seconds": 2.0}}}
        legacy.video_execution = "client"
        legacy.video_read_fallback = True
        legacy.uploaded_file_ids = ["file-123"]
        roundtripped = engine.SwarmSession.from_dict(legacy.to_dict())
        self.assertEqual(roundtripped.video_registry, legacy.video_registry)
        self.assertEqual(roundtripped.video_execution, "client")
        self.assertTrue(roundtripped.video_read_fallback)
        self.assertEqual(roundtripped.uploaded_file_ids, ["file-123"])


if __name__ == "__main__":
    unittest.main()
