#!/usr/bin/env python3
"""Phuket Swarm MCP Server (`phuket-swarm`, v2.0.2).

Pure Python 3.10+ stdlib JSON-RPC 2.0 MCP stdio server + `--wait-board` CLI watcher.
Runs cleanly under `python -I -S -B`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import sys
import threading
from pathlib import Path
from typing import Any

# Under `python -I -S -B`, the script's directory is not automatically on sys.path.
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import swarm_engine as engine

SERVER_NAME = engine.SERVER_NAME
SERVER_VERSION = engine.SERVER_VERSION
SUPPORTED_MCP_VERSIONS = engine.SUPPORTED_MCP_VERSIONS


def _resolve_caller() -> str:
    raw = os.environ.get("SWARM_MEMBER", "").strip()
    if not raw or raw == "coordinator":
        return "coordinator"
    return engine.validate_member_name(raw)


def _default_swarm_id() -> str | None:
    raw = os.environ.get("SWARM_ID", "").strip()
    return engine.validate_swarm_id(raw) if raw else None


def build_mcp_instructions(caller: str = "coordinator") -> str:
    if caller != "coordinator":
        return (
            f"Connected to phuket-swarm v{SERVER_VERSION} as worker @{caller}. "
            "Use read_board to inspect messages/status, post_message to report results with @mentions "
            "(start final deliveries with '@<parent> [done] <summary>'), swarm to add/manage helpers or channels, "
            "and swarm_wait to park until woken. Never include secrets on the board."
        )
    return (
        f"Phuket Swarm (phuket-swarm v{SERVER_VERSION}): universal multi-agent Swarm orchestration. "
        "Stay lean as coordinator: inspect, plan, review and integrate while delegating edits, builds and verification "
        "to named workers via `swarm(action='add', ...)`. "
        "Start by checking `swarm(action='models')` if needed and naming the swarm via `swarm(action='title', ...)`. "
        "Use `workspace='share'` (git worktree) or `'branch'` (isolated clone) for parallel authors editing the same repo; "
        "use `fork` (`'coordinator'` or `'<member>'`) for warm handoffs; use `n` or `tasks` for fan-out. "
        "NEVER poll in a loop: launch the returned `watch_command` in a background shell task and end your turn "
        "(or call `swarm_wait` if your host lacks background shell tasks). "
        "Use `swarm(action='model', ...)` to hot-switch a waiting/stopped worker's model while keeping its history; "
        "use `swarm(action='kill', ...)` only when a worker's job is finished."
    )


def build_mcp_tools(*, has_default_swarm: bool = False) -> list[dict[str, Any]]:
    swarm_id_prop = {
        "type": "string",
        "pattern": engine.SWARM_ID_RE.pattern,
        "description": "Unique swarm identifier (letters, digits, '.', '_', '-').",
    }
    req_sid = [] if has_default_swarm else ["swarm_id"]

    return [
        {
            "name": "swarm",
            "description": (
                "Manage a Swarm: set title, inspect models/runtimes or live status, add workers "
                "(single, n copies, sharded tasks, forked, or isolated share/branch workspace), "
                "hot-switch a worker's model, kill a finished worker, manage channels, or update the swarm plan."
            ),
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["title", "models", "status", "add", "model", "kill", "channel", "plan"],
                        "description": "Swarm operation to execute.",
                    },
                    "swarm_id": swarm_id_prop,
                    "title": {"type": "string", "maxLength": 160, "description": "Display title (for action='title')."},
                    "name": {
                        "type": "string",
                        "pattern": engine.MEMBER_NAME_RE.pattern,
                        "description": "Worker roster name (or base name with n/tasks), lowercase a-z0-9_- up to 24 chars.",
                    },
                    "brief": {
                        "type": "string",
                        "description": "Public assignment posted on the board for action='add' (or switch reason for action='model').",
                    },
                    "model": {"type": "string", "description": "Model slug to pin or hot-switch to."},
                    "profile": {"type": "string", "description": "Profile ID, display name, or unique group name."},
                    "runtime": {
                        "type": "string",
                        "enum": list(engine.VALID_RUNTIMES),
                        "description": "Worker execution runtime: native, codex, claude-code, or deepseek-harness.",
                    },
                    "n": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": engine.MAX_FANOUT_WORKERS,
                        "description": "Spawn homogeneous copies <name>-1..<name>-n.",
                    },
                    "tasks": {
                        "type": "array",
                        "items": {"type": "string"},
                        "minItems": 1,
                        "maxItems": engine.MAX_FANOUT_WORKERS,
                        "description": "Spawn sharded workers <name>-1..<name>-k, one per task slice.",
                    },
                    "fork": {
                        "type": "string",
                        "description": "Fork warm history from 'coordinator' or an existing member name.",
                    },
                    "workspace": {
                        "type": "string",
                        "enum": list(engine.VALID_WORKSPACE_MODES),
                        "description": "Workspace isolation: inherit (shared cwd), share (git worktree), or branch (isolated clone).",
                    },
                    "channels": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Channels to subscribe the new worker to (in addition to 'main').",
                    },
                    "mode": {
                        "type": "string",
                        "enum": list(engine.VALID_MODES),
                        "description": "Execution mode: edit or readonly.",
                    },
                    "cwd": {"type": "string", "description": "Absolute workspace directory."},
                    "all": {"type": "boolean", "default": False, "description": "For action='models': list every model."},
                    "op": {
                        "type": "string",
                        "enum": ["create", "list", "join", "leave", "archive"],
                        "description": "Channel sub-operation (for action='channel').",
                    },
                    "channel": {"type": "string", "description": "Channel name (for action='channel')."},
                    "topic": {"type": "string", "description": "Channel topic (for action='channel' op='create')."},
                    "goal": {
                        "type": "object",
                        "properties": {
                            "title": {"type": "string"},
                            "line": {"type": "string"},
                        },
                        "description": "Swarm goal hero card (for action='plan').",
                    },
                    "plan_tasks": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": "Map of task key to description (for action='plan').",
                    },
                    "threads": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "title": {"type": "string"},
                                "goal": {"type": "string"},
                                "tasks": {"type": "array", "items": {"type": "string"}},
                            },
                        },
                        "description": "Outcome thread groups (for action='plan').",
                    },
                },
                "required": ["action"],
            },
        },
        {
            "name": "post_message",
            "description": (
                "Post a message to the shared Swarm message board. Parses @name, @prefix (numbered group), "
                "@#channel, @all, and `Screenshot: <abs_path> | <caption>` lines. Automatically wakes matching "
                "waiting or stopped workers."
            ),
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "swarm_id": swarm_id_prop,
                    "text": {"type": "string", "minLength": 1, "description": "Message body to post."},
                    "channel": {
                        "type": "string",
                        "default": "main",
                        "description": "Target channel name (default 'main').",
                    },
                },
                "required": [*req_sid, "text"],
            },
        },
        {
            "name": "read_board",
            "description": (
                "Read messages from the Swarm message board (oldest first after `since`), "
                "or pass status=true to inspect live member states, models, runtimes, channels and cursors."
            ),
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "swarm_id": swarm_id_prop,
                    "since": {"type": "integer", "minimum": 0, "default": 0, "description": "Return messages with seq > since."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 20, "description": "Max messages to return."},
                    "channel": {
                        "type": "string",
                        "default": "*",
                        "description": "Filter to one channel name, or '*' for all channels.",
                    },
                    "status": {
                        "type": "boolean",
                        "default": False,
                        "description": "When true, return the live member status table instead of messages.",
                    },
                },
                "required": list(req_sid),
            },
        },
        {
            "name": "swarm_wait",
            "description": (
                "Park cleanly with zero token cost until a matching message arrives on the board after `since` "
                "(or timeout_seconds elapses). Prefer background `watch_command` when the host supports background shells."
            ),
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "swarm_id": swarm_id_prop,
                    "since": {"type": "integer", "minimum": 0, "description": "Highest seq already read."},
                    "mentions_only": {
                        "type": "boolean",
                        "default": True,
                        "description": "Wake only on @your-name, @prefix, @#subscribed-channel or @all.",
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": engine.MAX_WAIT_SECONDS,
                        "default": engine.DEFAULT_WAIT_SECONDS,
                        "description": f"Bounded wait timeout in seconds (default {engine.DEFAULT_WAIT_SECONDS}, max {engine.MAX_WAIT_SECONDS}).",
                    },
                },
                "required": [*req_sid, "since"],
            },
        },
    ]


class SwarmMcpServer:
    """Stateful MCP JSON-RPC handler wrapping SwarmRuntime."""

    def __init__(
        self,
        *,
        runtime: engine.SwarmRuntime | None = None,
        caller: str | None = None,
        default_swarm_id: str | None = None,
    ) -> None:
        self.runtime = runtime or engine.SwarmRuntime()
        self.caller = caller if caller is not None else _resolve_caller()
        self.default_swarm_id = default_swarm_id if default_swarm_id is not None else _default_swarm_id()
        self.tools = build_mcp_tools(has_default_swarm=bool(self.default_swarm_id))
        self._tool_schemas = {t["name"]: t["inputSchema"] for t in self.tools}

    def shutdown(self) -> None:
        self.runtime.shutdown()

    def _require_swarm_id(self, arguments: dict[str, Any]) -> str:
        sid = arguments.get("swarm_id") or self.default_swarm_id
        if not sid:
            raise ValueError("swarm_id is required.")
        return engine.validate_swarm_id(sid)

    def handle_tool_call(
        self,
        name: str,
        arguments: Any,
        *,
        cancel_event: threading.Event | None = None,
    ) -> tuple[str, bool]:
        try:
            schema = self._tool_schemas.get(name)
            if schema is None:
                raise ValueError(f"Unknown tool: {name}")
            if not isinstance(arguments, dict):
                raise ValueError("Tool arguments must be a JSON object.")
            unknown = set(arguments.keys()) - set(schema["properties"].keys())
            if unknown:
                raise ValueError(f"Unknown argument(s): {', '.join(sorted(unknown))}.")
            missing = set(schema.get("required", [])) - set(arguments.keys())
            if missing:
                raise ValueError(f"Missing required argument(s): {', '.join(sorted(missing))}.")

            if name == "swarm":
                res = self.runtime.dispatch_swarm_action(
                    swarm_id=self.default_swarm_id,
                    caller=self.caller,
                    arguments=arguments,
                )
            elif name == "post_message":
                sid = self._require_swarm_id(arguments)
                res = self.runtime.post_and_wake(
                    swarm_id=sid,
                    sender=self.caller,
                    text=str(arguments["text"]),
                    channel=str(arguments.get("channel") or "main"),
                )
            elif name == "read_board":
                sid = self._require_swarm_id(arguments)
                res = self.runtime.store(sid).read_board(
                    since=int(arguments.get("since", 0)),
                    limit=int(arguments.get("limit", 20)),
                    channel=str(arguments.get("channel") or "*"),
                    status=bool(arguments.get("status", False)),
                    reader=self.caller if self.caller != "coordinator" else None,
                )
            elif name == "swarm_wait":
                sid = self._require_swarm_id(arguments)
                raw_to = arguments.get("timeout_seconds", engine.DEFAULT_WAIT_SECONDS)
                if type(raw_to) is not int or not 1 <= raw_to <= engine.MAX_WAIT_SECONDS:
                    raise ValueError(f"timeout_seconds must be an integer in [1, {engine.MAX_WAIT_SECONDS}].")
                since_val = arguments.get("since", 0)
                if type(since_val) is not int or since_val < 0:
                    raise ValueError("since must be a non-negative integer.")
                mo = arguments.get("mentions_only", True)
                if type(mo) is not bool:
                    raise ValueError("mentions_only must be a boolean.")
                res = self.runtime.wait_board(
                    swarm_id=sid,
                    member=self.caller,
                    since=since_val,
                    mentions_only=mo,
                    timeout_seconds=raw_to,
                    cancel_event=cancel_event,
                )
            else:
                raise ValueError(f"Unknown tool: {name}")

            cfg = self.runtime.config()
            cleaned = cfg.redactor().clean(res)
            return json.dumps(cleaned, ensure_ascii=False, indent=2), False
        except Exception as exc:
            try:
                redactor = self.runtime.config().redactor()
            except Exception:
                redactor = engine.Redactor()
            msg = redactor.text(f"{type(exc).__name__}: {exc}")
            engine._log_stderr(f"Tool {name} failed: {type(exc).__name__}")
            return json.dumps({"error": msg}, ensure_ascii=False), True

    def handle_request(
        self,
        msg: Any,
        *,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any] | None:
        if not isinstance(msg, dict):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}
        req_id = msg.get("id")
        method = msg.get("method", "")
        params = msg.get("params")
        if params is None:
            params = {}
        if req_id is None:
            return None  # Notification
        if type(req_id) not in (int, str) or not isinstance(params, dict):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}

        reply: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id}

        if method == "initialize":
            try:
                cfg = self.runtime.config()
            except (OSError, ValueError, RuntimeError):
                return {**reply, "error": {"code": -32603, "message": "Invalid Swarm configuration; check swarm.json."}}
            client_ver = params.get("protocolVersion")
            proto_ver = client_ver if isinstance(client_ver, str) and client_ver in SUPPORTED_MCP_VERSIONS else "2025-03-26"
            return {
                **reply,
                "result": {
                    "protocolVersion": proto_ver,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                    "instructions": build_mcp_instructions(self.caller),
                    "_meta": {
                        "version": SERVER_VERSION,
                        "profile_count": len(cfg.profiles),
                        "default_profile": cfg.default_profile,
                        "default_runtime": cfg.default_runtime,
                        "openai_websocket": engine.responses_transport_mode(cfg) == "websocket",
                    },
                },
            }

        if method == "ping":
            return {**reply, "result": {}}

        if method == "tools/list":
            return {**reply, "result": {"tools": self.tools}}

        if method == "resources/list":
            return {**reply, "result": {"resources": []}}

        if method == "prompts/list":
            return {**reply, "result": {"prompts": []}}

        if method == "tools/call":
            tool_name = params.get("name", "")
            tool_args = params.get("arguments")
            if tool_args is None:
                tool_args = {}
            text, is_err = self.handle_tool_call(tool_name, tool_args, cancel_event=cancel_event)
            return {
                **reply,
                "result": {
                    "content": [{"type": "text", "text": text}],
                    "isError": is_err,
                },
            }

        return {**reply, "error": {"code": -32601, "message": f"Method not found: {method}"}}


# ---------------------------------------------------------------------------
# Stdio JSON-RPC Transport Loop
# ---------------------------------------------------------------------------

_WRITE_LOCK = threading.Lock()


def send_jsonrpc(payload: dict[str, Any]) -> None:
    line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    with _WRITE_LOCK:
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()


def run_stdio_server() -> None:
    server = SwarmMcpServer()
    engine._log_stderr(f"Starting {SERVER_NAME} v{SERVER_VERSION} (caller={server.caller})")
    pending: dict[Any, threading.Event] = {}
    pending_lock = threading.Lock()

    def _dispatch_call(msg: dict[str, Any], event: threading.Event) -> None:
        try:
            if event.is_set():
                return
            with engine.cancel_scope(event):
                response = server.handle_request(msg, cancel_event=event)
            if response is not None and not event.is_set():
                send_jsonrpc(response)
        finally:
            with pending_lock:
                pending.pop(msg["id"], None)

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        try:
            for raw_line in sys.stdin.buffer:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except (ValueError, RecursionError):
                    send_jsonrpc({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
                    continue
                if not isinstance(msg, dict):
                    send_jsonrpc({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}})
                    continue
                if msg.get("method") == "notifications/cancelled" and "id" not in msg:
                    params = msg.get("params")
                    target = params.get("requestId") if isinstance(params, dict) else None
                    if type(target) in (int, str):
                        with pending_lock:
                            ev = pending.get(target)
                            if ev is not None:
                                ev.set()
                    continue
                if msg.get("method") == "tools/call" and type(msg.get("id")) in (int, str):
                    req_id = msg["id"]
                    with pending_lock:
                        if req_id in pending:
                            send_jsonrpc(
                                {
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "error": {"code": -32600, "message": "Duplicate active request ID"},
                                }
                            )
                            continue
                        ev = threading.Event()
                        pending[req_id] = ev
                    pool.submit(_dispatch_call, msg, ev)
                else:
                    response = server.handle_request(msg)
                    if response is not None:
                        send_jsonrpc(response)
        except KeyboardInterrupt:
            pass
        finally:
            with pending_lock:
                for ev in pending.values():
                    ev.set()
            server.shutdown()
            engine._log_stderr("Shutting down.")


# ---------------------------------------------------------------------------
# CLI Watcher (`--wait-board`)
# ---------------------------------------------------------------------------

def run_cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog=SERVER_NAME,
        description="Phuket Swarm v2.0.2 MCP server and board watcher.",
    )
    parser.add_argument(
        "--wait-board",
        metavar="SWARM_ID",
        required=True,
        help="Wait for matching board messages on SWARM_ID, print JSON, and exit.",
    )
    parser.add_argument(
        "--since",
        type=int,
        default=0,
        help="Wait for messages with seq > SINCE (default: 0).",
    )
    parser.add_argument(
        "--member",
        default="coordinator",
        help="Recipient member name to match mentions for (default: coordinator).",
    )
    parser.add_argument(
        "--state-dir",
        type=Path,
        default=None,
        help="Swarm state directory (defaults to SWARM_STATE_DIR or ~/.phuket-agent/swarm/data).",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=300,
        help="Timeout in seconds (0..3600, default: 300; 0 means wait indefinitely).",
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--mentions-only",
        action="store_true",
        default=True,
        help="Wake only on messages addressing --member, @prefix, @#channel, or @all (default).",
    )
    mode_group.add_argument(
        "--all-messages",
        action="store_true",
        help="Wake on any non-self message on the board.",
    )
    parser.add_argument(
        "--owner-pid",
        type=int,
        default=None,
        help="Optional parent MCP process PID; exit early if that process dies.",
    )
    args = parser.parse_args(argv)
    try:
        sid = engine.validate_swarm_id(args.wait_board)
        member = "coordinator" if args.member == "coordinator" else engine.validate_member_name(args.member)
        if args.since < 0:
            raise ValueError("--since must be >= 0.")
        if not 0 <= args.timeout <= 3600:
            raise ValueError("--timeout must be between 0 and 3600 seconds.")
        rt = engine.SwarmRuntime(state_dir=args.state_dir)
        result = rt.wait_board(
            swarm_id=sid,
            member=member,
            since=args.since,
            mentions_only=not args.all_messages,
            timeout_seconds=args.timeout,
            owner_pid=args.owner_pid,
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as exc:
        sys.stderr.write(f"{SERVER_NAME}: {engine.Redactor().text(str(exc))}\n")
        return 2


def main() -> None:
    if len(sys.argv) == 1:
        run_stdio_server()
    else:
        sys.exit(run_cli())


if __name__ == "__main__":
    main()
