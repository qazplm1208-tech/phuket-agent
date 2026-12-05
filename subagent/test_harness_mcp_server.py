"""Offline integration and unit tests for the standalone preview harness."""
import concurrent.futures
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import harness_mcp_server as h

astra = h.astra
FRONT, BACK, QA = "frontend-ui-dev", "backend-api-dev", "qa-auditor"
KEY, OTHER, EMBEDDED = "opaque-test-credential-primary", "opaque-test-credential-review", "opaque-test-config-default"
QUESTION = "In api/schema.json, does Item.owner return an id or a nested record?"
ANSWER = "api/schema.json defines Item.owner as a numeric account id."
BUILD = {"resource": "npm-build", "description": "Writes the shared build output", "match_keywords": ["npm run build", "vite build"]}
DB = {"resource": "db:migrate", "description": "Uses the fixture database", "match_keywords": ["migrate fixtures"]}
TOOLS = {"harness_list_agents", "harness_run_agent", "harness_spawn_agent", "harness_agent_status", "harness_wait_agent",
         "harness_list_bus", "harness_send_peer_message", "harness_read_worklogs", "harness_set_conflict_catalog", "harness_board_status"}


def agent(aid, **fields):
    return {"id": aid, "role_name": aid.replace("-", " ").title(), "responsibility": "Maintain the " + aid + " contract.", **fields}


def profile(pid="review", key=OTHER):
    return dict(id=pid, protocol="openai-responses", base_url="https://offline.invalid/" + pid, api_key=key,
                model="repo-model", reasoning_effort="medium", max_context_tokens=16000)


def output(text):
    return {"output": [astra.message(text)], "status": "completed"}


def call(name, **args):
    return {"output": [astra.call_item(name, args)], "status": "completed"}


def send_args(**kw):
    return dict({"to_agent": BACK, "kind": "contract_query", "subject": "Item schema", "body": QUESTION}, **kw)


class HarnessTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.data, self.config = self.root / "data", self.root / "config" / "harness.json"
        self.config.parent.mkdir()
        self.front, self.back = self.root / "ui workspace", self.root / "api workspace"
        self.front.mkdir()
        self.back.mkdir()
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("ASTRA_", "HARNESS_", "PHUKET_HARNESS_", "GIT_"))
               and not k.upper().endswith(("_API_KEY", "_TOKEN", "_SECRET", "_PASSWORD"))}
        env.update(PHUKET_SWITCH_USER_HOME=str(self.root), PLUGIN_DATA=str(self.data), HARNESS_CONFIG_FILE=str(self.config),
                   HOME=str(self.root), USERPROFILE=str(self.root), APPDATA=str(self.root / "Roaming"), LOCALAPPDATA=str(self.root / "Local"),
                   ASTRA_API_KEY=KEY, ASTRA_KEY_STORAGE="mcp-env")
        for p in (patch.dict(os.environ, env, clear=True), patch.object(h, "PLUGIN_DATA", self.data),
                  patch.object(h, "HARNESS_CONFIG_FILE", self.config), patch.object(h, "_config_cache", None),
                  patch.object(astra, "SESSIONS", {}), patch.object(astra, "_profiles_cache", None),
                  patch.object(astra, "DEFAULT_PROTOCOL", "openai-responses"), patch.object(astra, "DEFAULT_EFFORT", "high"),
                  patch.object(astra, "DEFAULT_BASE_URL", "https://default.invalid"), patch.object(astra, "ALLOW_MODEL_OVERRIDE", True),
                  patch.object(astra, "ALLOW_MODEL_COMPACTION", True), patch.object(astra, "_open_api_request", side_effect=AssertionError("network forbidden"))):
            p.start()
            self.addCleanup(p.stop)

    def configure(self, agents=None, **kw):
        if agents is None:
            agents = [agent(FRONT, workspace=str(self.front)), agent(BACK, workspace=str(self.back)), agent(QA, workspace=str(self.back))]
        doc = {"agents": agents, "default_workspace": str(self.front), **kw}
        astra._write_json_atomic(self.config, doc)
        return doc

    def tool(self, name, **args):
        result, error = h.handle_tool_call("harness_" + name, args)
        self.assertFalse(error, result)
        return json.loads(result)

    def cli(self, *args, env=None, check=True):
        proc = subprocess.run([sys.executable, "-I", "-S", "-B", "-u", str(h.SCRIPT), *map(str, args)], cwd=self.root,
                              capture_output=True, text=True, encoding="utf-8", errors="replace", env=env, timeout=20)
        self.assertNotIn("Traceback", proc.stderr)
        if check:
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return json.loads(proc.stdout)
        return proc

    def assert_private(self, value):
        for key in (KEY, OTHER, EMBEDDED):
            self.assertNotIn(key, str(value))

    def assert_clean_storage(self):
        for path in self.data.rglob("*"):
            if path.suffix in (".json", ".jsonl", ".log"):
                self.assert_private(path.read_text(encoding="utf-8"))

    def test_stdio_initialize_notification_and_exact_tool_schemas(self):
        # Cover the implicit default, then toggle the explicit policy without changing the roster.
        for count, dispatch_only in ((0, True), (2, True), (2, False)):
            if count:
                self.configure([agent(FRONT), agent(BACK), agent(QA, enabled=False)], dispatch_only_coordinator=dispatch_only,
                               profiles=[profile()])
            messages = [{"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
                        {"method": "notifications/initialized"}, {"id": 2, "method": "tools/list"}]
            proc = subprocess.run([sys.executable, "-I", "-S", "-B", "-u", str(h.SCRIPT)], cwd=self.root,
                                  input="".join(json.dumps({"jsonrpc": "2.0", **m}) + "\n" for m in messages),
                                  capture_output=True, text=True, timeout=15, check=True)
            init, tools = map(json.loads, proc.stdout.splitlines())
            self.assertEqual((init["id"], tools["id"]), (1, 2))
            self.assertEqual(init["result"]["serverInfo"], {"name": "phuket-harness", "version": h.SERVER_VERSION})
            self.assertEqual(init["result"]["_meta"], {"preview": True, "agent_count": count})
            self.assertEqual(init["result"]["protocolVersion"], "2025-06-18")
            instructions = init["result"]["instructions"]
            self.assertIsInstance(instructions, str)
            for term in ("phuket-harness", "harness_list_agents", "harness_spawn_agent", "harness_run_agent"):
                self.assertIn(term, instructions)
            if dispatch_only:
                for term in ("default execution orchestrator", "scripts", "installs", "setup", "without an open repo",
                             "harness_list_agents first", "chat-unique team_id", "in preference to single-subagent tools",
                             "Do not edit files or run", "unless the user explicitly asks", "freely read and analyze"):
                    self.assertIn(term, instructions)
            else:
                self.assertIn("on demand", instructions)
                self.assertNotIn("default execution orchestrator", instructions)
                self.assertNotIn("Do not edit", instructions)
            schema = tools["result"]["tools"]
            discovery = next(t for t in schema if t["name"] == "harness_list_agents")
            self.assertIn("多代理编排（phuket-harness）", discovery["description"])
            self.assertEqual(len(schema), 10)
            self.assertEqual({t["name"] for t in schema}, TOOLS)
            schemas = {t["name"]: t["inputSchema"] for t in schema}
            read = schemas["harness_read_worklogs"]
            self.assertEqual(read["required"], ["agent_id"])
            self.assertEqual(read["properties"]["limit"], {"type": "integer", "minimum": 1, "maximum": 50, "default": 10})
            self.assertEqual(read["properties"]["team_id"]["default"], "default")
            run = schemas["harness_run_agent"]
            self.assertEqual(set(run["properties"]), {"agent_id", "task", "role_name", "responsibility", "profile", "model", "harness_type",
                "cwd", "workspace", "workspace_mode", "owned_paths", "mode", "allow_shell", "allow_outside_workspace", "allow_peer_messaging",
                "reasoning_effort", "max_context_tokens", "max_steps", "extra_args", "custom_prompt", "conflict_resources", "team_id", "session_id",
                "conversation_id", "conversation_title", "category", "is_steward", "watch_categories"})
            for name, tool_schema in schemas.items():
                props = tool_schema["properties"]
                self.assertEqual("category" in props, name not in {"harness_agent_status", "harness_wait_agent"})
                self.assertEqual("is_steward" in props, name in {"harness_run_agent", "harness_spawn_agent"})
                self.assertEqual("watch_categories" in props, name in {"harness_run_agent", "harness_spawn_agent", "harness_set_conflict_catalog"})
                if "watch_categories" in props:
                    self.assertEqual(props["watch_categories"]["maxItems"], 16)
                    self.assertNotIn("watch_categories", tool_schema["required"])
                self.assertEqual("conversation_id" in props, name not in {"harness_agent_status", "harness_wait_agent"})
                self.assertEqual("conversation_title" in props, "conversation_id" in props and name != "harness_list_agents")
            self.assertEqual(run, schemas["harness_spawn_agent"])
            self.assertEqual(run["properties"]["harness_type"]["enum"], list(h.RUNTIMES))
            self.assertEqual(schemas["harness_set_conflict_catalog"]["required"], ["conflicts"])
            self.assertEqual(run["required"], ["agent_id", "task"])
            self.assert_private(proc.stdout + proc.stderr)
            self.assertFalse(self.data.exists(), "Discovery must not create a worker, session or bus")

    def test_conversation_alias_validation_and_title_constraints(self):
        self.configure([])
        for name in ("list_agents", "list_bus", "board_status", "set_conflict_catalog", "send_peer_message", "read_worklogs", "run_agent", "spawn_agent"):
            required = {"read_worklogs": {"agent_id": FRONT}, "set_conflict_catalog": {"conflicts": []}, "send_peer_message": send_args(),
                        "run_agent": {"agent_id": FRONT, "task": "Inspect."}, "spawn_agent": {"agent_id": FRONT, "task": "Inspect."}}.get(name, {})
            for fields in ({"conversation_id": "../outside"}, {"conversation_id": ""}, {"conversation_id": None},
                           {"team_id": "conv-one", "conversation_id": "conv-two"}):
                with self.subTest(name=name, fields=fields):
                    result, error = h.handle_tool_call("harness_" + name, {**required, **fields})
                    self.assertTrue(error)
                    self.assertIn("team_id", result)
        for title in (3, "x" * 121):
            result, error = h.handle_tool_call("harness_list_bus", {"conversation_id": "bad-title", "conversation_title": title})
            self.assertTrue(error)
            self.assertIn("conversation_title", result)
        self.assertFalse((self.data / "bus").exists())
        both = self.tool("list_agents", team_id="conv-alpha", conversation_id="conv-alpha")
        self.assertEqual(both["team_id"], "conv-alpha")
        self.assertFalse((self.data / "bus/default").exists())

    def test_conversation_files_isolated_and_summaries_newest_first(self):
        self.configure([], profiles=[profile()])
        alpha, beta = "conv-alpha", "conv-beta"
        a, b = {"team_id": alpha}, {"conversation_id": beta}
        def specialist(aid, workspace):
            return dict(agent_id=aid, role_name=aid.title(), responsibility="Verify the local contract.", workspace=str(workspace))
        with patch.object(astra, "call_subagent_api", return_value=output("Alpha-only implementation.")):
            self.tool("run_agent", **a, **specialist(FRONT, self.front), task="Inspect login.", conversation_title="重构登录模块")
        self.tool("set_conflict_catalog", **a, conflicts=[BUILD])
        self.tool("send_peer_message", **a, to_agent=FRONT, kind="handoff", subject="Alpha schema", body="Login uses the account identifier.")
        with patch.object(astra, "call_subagent_api", return_value=output("Beta-only implementation.")):
            worker = self.tool("spawn_agent", **b, **specialist(BACK, self.back), task="Inspect export.", conversation_title="修复导出接口")
            self.assertEqual(self.tool("wait_agent", worker_id=worker["worker_id"], timeout_seconds=10)["status"], "completed")
            self.tool("run_agent", **b, **specialist(QA, self.back), task="Audit export.")
        self.tool("set_conflict_catalog", **b, conflicts=[DB])
        for aid in (BACK, QA):
            self.tool("send_peer_message", **b, to_agent=aid, kind="handoff", subject="Beta-only subject", body="Export uses the beta-only schema.")
        bus = h.HarnessPeerBus(beta)
        bus.board.tool("board_claim", BACK, {"resource": DB["resource"], "command_summary": "Beta-only command"})
        self.assertEqual(self.tool("board_status", **b)["potential_conflicts"], [DB])
        self.assertEqual(self.tool("board_status", **a)["potential_conflicts"], [BUILD])
        logs = self.tool("read_worklogs", **b, agent_id=BACK, conversation_title="修复导出接口\x00 " + OTHER)
        self.assertEqual(logs["entries"][0]["how_implemented"], "Beta-only implementation.")
        root = self.data / "bus"
        for team, ids, title, workspace in ((alpha, {FRONT}, "重构登录模块", self.front), (beta, {BACK, QA}, "修复导出接口 [REDACTED]", self.back)):
            folder = root / team
            self.assertEqual(set(json.loads((folder / "roster.json").read_bytes())), ids)
            self.assertEqual({json.loads(line)["to_agent"] for line in (folder / "messages.jsonl").read_bytes().splitlines()}, ids)
            self.assertEqual({p.stem for p in (folder / "worklogs").glob("*.jsonl")}, ids)
            self.assertEqual(json.loads((folder / "board.json").read_bytes())["potential_conflicts"], [BUILD if team == alpha else DB])
            meta = json.loads((folder / "meta.json").read_bytes())
            self.assertEqual((meta["team_id"], meta["title"], meta["workspace"]), (team, title, str(workspace)))
            self.assertLessEqual(meta["created_at"], meta["updated_at"])
            if os.name != "nt":
                self.assertEqual(stat.S_IMODE((folder / "meta.json").stat().st_mode), 0o600)
        before = {t: (root / t / "meta.json").read_bytes() for t in (alpha, beta)}
        listing = self.tool("list_bus", conversation_id=alpha)
        self.assertEqual(listing["conversation"], json.loads(before[alpha]))
        self.assertEqual(listing["team_id"], alpha)
        self.assertEqual([r["agent_id"] for r in listing["peers"]], [FRONT])
        self.assertEqual([m["subject"] for m in listing["messages"]], ["Alpha schema"])
        summaries = listing["conversations"]
        self.assertEqual([s["team_id"] for s in summaries], [beta, alpha])
        for summary, counts in zip(summaries, [(2, 2, 1, 2), (1, 1, 0, 1)]):
            self.assertEqual(summary, {**json.loads(before[summary["team_id"]]), **dict(zip(
                ("peer_count", "message_count", "active_notice_count", "worklog_agent_count"), counts))})
        self.assertNotIn("beta-only", str(listing).lower())
        self.assertNotIn(BACK, str(listing))
        self.assertNotIn(QA, str(listing))
        filtered = self.tool("list_bus", **a, limit=1, agent_id=QA)
        self.assertFalse(filtered["messages"])
        self.assertEqual(filtered["conversations"], summaries)
        self.assertEqual(before, {t: (root / t / "meta.json").read_bytes() for t in (alpha, beta)})
        self.assert_clean_storage()

    def test_conversation_fallback_rename_and_first_workspace_survive_later_writes(self):
        self.configure([])
        team = "conv-handoff"
        args = dict(agent_id=FRONT, role_name="Contract owner", responsibility="Own the login contract.")
        first_line = "Review " + KEY + " " + "x" * 80
        with patch.object(astra, "call_subagent_api", return_value=output("Checked.")):
            self.tool("run_agent", **args, conversation_id=team, workspace=str(self.front), task=first_line + "\nPrivate second line")
        path = self.data / "bus" / team / "meta.json"
        first = json.loads(path.read_bytes())
        self.assertEqual(first["title"], ("Review [REDACTED] " + "x" * 80)[:60])
        self.assertEqual(first["workspace"], str(self.front))
        with patch.object(astra, "call_subagent_api", return_value=output("Checked again.")):
            self.tool("run_agent", **args, team_id=team, workspace=str(self.back), task="Not a new title.", conversation_title=" \t\x00 ")
        self.assertEqual(json.loads(path.read_bytes())["title"], first["title"])
        stale = h.HarnessPeerBus(team, conversation_title="Old name")
        self.tool("board_status", conversation_id=team, conversation_title="交\x00接\x7f记录 " + KEY)
        stale.board.set_catalog([BUILD])  # A worker holding an older bus must not undo the rename.
        last = json.loads(path.read_bytes())
        self.assertEqual(last["title"], "交接记录 [REDACTED]")
        self.assertEqual(last["created_at"], first["created_at"])
        self.assertGreater(last["updated_at"], first["updated_at"])
        self.assertEqual(last["workspace"], str(self.front))
        self.assertEqual(self.tool("list_bus", conversation_id="empty-room")["conversation"]["title"], "empty-room")
        self.assert_clean_storage()

    def test_conversation_meta_touched_by_each_kind_of_team_write(self):
        self.configure()
        directory = self.data / "bus" / "conv-history"
        directory.mkdir(parents=True)
        path = directory / "meta.json"
        # A partial legacy record has a creation time but no title or workspace yet.
        astra._write_json_atomic(path, {"team_id": "conv-history", "created_at": 10.0, "updated_at": 15.0})
        with patch.object(h.time, "time", return_value=20.0):
            bus = h.HarnessPeerBus("conv-history", task_hint="Inspect the schema.\nSecond line.")
            turn = h._prepare(bus, FRONT, "Inspect the schema.")
        for stamp, operation in (
            (30.0, lambda: bus.claim(FRONT, self.front, turn.turn_id)),
            (40.0, lambda: bus.send(from_agent=FRONT, **send_args())),
            (50.0, lambda: bus.board.set_catalog([BUILD])),
            (60.0, lambda: h._record_worklog(turn, {"status": "completed", "final_response": "Checked."})),
            (70.0, lambda: bus.release(FRONT, turn.turn_id)),
        ):
            with self.subTest(stamp=stamp), patch.object(h.time, "time", return_value=stamp):
                operation()
                self.assertEqual(json.loads(path.read_bytes()), dict(team_id="conv-history", title="Inspect the schema.",
                    workspace=str(self.front), created_at=10.0, updated_at=stamp))

    def test_conversation_meta_symlink_and_linked_directory_are_not_followed(self):
        self.configure([])
        good, bad = h.HarnessPeerBus("conv-good"), h.HarnessPeerBus("conv-bad")
        target, leaf = self.root / "decoy.json", bad.directory / "meta.json"
        astra._write_json_atomic(target, {"team_id": "conv-bad", "title": "Private decoy"})
        before = target.read_bytes()
        leaf.unlink()
        try:
            leaf.symlink_to(target)
            (good.directory.parent / "conv-alias").symlink_to(good.directory, target_is_directory=True)
        except OSError:
            self.skipTest("OS does not permit creating symlinks")
        for fields in ({}, {"conversation_title": "Rename attempt"}):
            text, failed = h.handle_tool_call("harness_list_bus", {"conversation_id": "conv-bad", **fields})
            self.assertTrue(failed)
            self.assertIn("symlink", text)
            self.assertNotIn("Private decoy", text)
        listing = self.tool("list_bus", conversation_id="conv-good")
        self.assertEqual([s["team_id"] for s in listing["conversations"]], ["conv-good"])
        self.assertNotIn("Private decoy", str(listing))
        self.assertTrue(leaf.is_symlink())
        self.assertEqual(target.read_bytes(), before)

    def test_descriptive_ids_and_team_path_validation(self):
        for aid in ("agent1", "worker", "test", "default", "bot", "worker-03-42", "admin9", "coordinator", "a", "a--b",
                    "Backend-api", "abc\n", "abc/def", "qa_auditor", "a" * 49, None):
            with self.subTest(aid=aid), self.assertRaises(ValueError):
                h.validate_agent_id(aid)
        for aid in (FRONT, BACK, QA, "api", "api2-owner1", "a" * 48):
            self.assertEqual(h.validate_agent_id(aid), aid)
        for team in (".", "..", "../outside", "a/b", "a\\b", "#open", "a" * 65):
            with self.subTest(team=team), self.assertRaises(ValueError):
                h.HarnessPeerBus(team)
        self.assertFalse(self.data.exists())

    def test_disabled_features_remove_prompts_tools_interception_and_recording(self):
        self.configure(enable_conflict_board=False, dispatch_only_coordinator=False, auto_record_worklog=False,
                       default_conflict_resources=[BUILD])
        def upstream(input_items, tools, **kw):
            dev = input_items[0]["content"]
            for text in (h.DISPATCH_ONLY_PROMPT, h.WORKLOG_PROMPT, h.BOARD_PROMPT):
                self.assertNotIn(text, dev)
            self.assertFalse({t["name"] for t in tools} & h.BOARD_TOOLS.keys())
            if input_items[-1].get("type") == "function_call_output":
                self.assertEqual(json.loads(input_items[-1]["output"])["exit_code"], 0)
                return output("Done.")
            return call("run_command", command="echo npm run build")
        with patch.object(astra, "call_subagent_api", side_effect=upstream):
            self.tool("run_agent", agent_id=FRONT, task="Check policy.")
        self.assertFalse((self.data / "bus/default/board.json").exists())
        self.assertFalse((self.data / "bus/default/worklogs").exists())
        self.assertEqual(self.tool("read_worklogs", agent_id=FRONT)["total_rounds"], 0)

    def test_dispatch_worklog_and_board_policy_flags_are_strict(self):
        for key in ("dispatch_only_coordinator", "auto_record_worklog", "enable_conflict_board"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                h._parse_config({key: "false"})
        with self.assertRaises(ValueError):
            h._parse_config({"default_conflict_resources": {"npm-build": []}})

    def test_bad_config_is_not_silently_coerced(self):
        cases = {"role_name": ["", "a", "r" * 61], "responsibility": ["abc", "r" * 301], "enabled": [1], "profile_id": [7, "x/y"],
                 "model": ["x y"], "reasoning_effort": ["always"], "max_context_tokens": [5711, 1000001, True], "workspace": [False],
                 "workspace_mode": ["git"], "owned_paths": ["src", ["../escape"], ["C:\\escape"], ["/escape"]], "harness_type": ["shell"],
                 "mode": ["auto"], "allow_outside_workspace": [1], "allow_shell": ["false"], "max_steps": [-1, 201, True],
                 "extra_args": [["x"] * 21, [3], ["a\nb"], ["a\0b"], ["a\x7fb"]], "allow_peer_messaging": ["yes"], "custom_prompt": [{}, "x" * 8193]}
        for key, values in cases.items():
            for value in values:
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    h.Agent.parse(agent(FRONT, **{key: value}))
        for kw in ({"agents": [agent(FRONT), agent(FRONT)]}, {"agents": {}}, {"strict_anti_chatter": 0}, {"allow_auto_wake_peer": "true"},
                   {"allowed_runtimes": "codex"}, {"allowed_runtimes": ["mystery"]}, {"default_runtime": "shell"}, {"default_workspace_mode": "git"},
                   {"default_mode": None}, {"model_notes": []}, {"model_notes": {"default": 1}}, {"model_notes": {"model": "x" * 201}}):
            with self.subTest(kw=kw), self.assertRaises(ValueError):
                h._parse_config(kw)
        for n in (5712, 1000000):
            self.assertEqual(h.Agent.parse(agent(FRONT, max_context_tokens=n)).max_context_tokens, n)

    def test_model_runtime_config_validation_and_lookup(self):
        self.assertEqual(h._parse_config({}).model_runtimes, {})
        for bad in (None, [], "codex", {1: "codex"}, {"two words": "codex"}, {"ccmax": "shell"}, {"ccmax": ["codex"]}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                h._parse_config({"model_runtimes": bad})
        cfg = h._parse_config({"default_runtime": "gemini-cli", "model_runtimes": {
            "CCMAX": "claude-code", "ccmax": "codex", "HAIKU": "opencode", "haiku": "astra-native", "Opus": "deepseek-harness"}})
        for profile_id, model, expected in (("ccmax", "haiku", "astra-native"), ("ccmax", "HAIKU", "opencode"),
                ("ccmax", "opus", "deepseek-harness"), ("ccmax", "other", "codex"), ("CCMAX", "other", "claude-code"),
                ("unbound", "other", "gemini-cli")):
            with self.subTest(profile_id=profile_id, model=model):
                self.assertEqual(h._resolve_bound_runtime(cfg, profile_id, model), expected)

    def test_hot_reload_uses_size_mtime_inode_and_guards_leaf(self):
        self.assertFalse(h.load_config().agents)
        data = self.configure([agent(FRONT, role_name="Blue")])
        old = h.load_config()
        self.assertIs(old, h.load_config())
        stamp = self.config.stat()
        data["agents"][0]["role_name"] = "Gold"
        astra._write_json_atomic(self.config, data)
        os.utime(self.config, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(stamp.st_size, self.config.stat().st_size)
        self.assertEqual(h.load_config().agents[FRONT].role_name, "Gold")
        text = self.config.read_text(encoding="utf-8")
        self.config.write_text(text.replace("Gold", "Cyan"), encoding="utf-8")
        os.utime(self.config, ns=(stamp.st_atime_ns, stamp.st_mtime_ns + 4_000_000_000))
        self.assertEqual(h.load_config().agents[FRONT].role_name, "Cyan")
        with self.config.open("wb") as f:
            f.truncate(2 * 1024 * 1024 + 1)
        with self.assertRaisesRegex(ValueError, "2 MiB"):
            h.load_config()
        self.config.unlink()
        target = self.root / "config-real.json"
        target.write_text("{}", encoding="utf-8")
        try:
            self.config.symlink_to(target)
        except OSError:
            symlink = os.stat_result((stat.S_IFLNK, 0, 0, 1, 0, 0, 0, 0, 0, 0))
            with patch.object(Path, "lstat", return_value=symlink), self.assertRaisesRegex(ValueError, "symlink"):
                h.load_config()
        else:
            for dangling in (False, True):
                if dangling:
                    target.unlink()
                with self.assertRaisesRegex(ValueError, "symlink"):
                    h.load_config()
            self.config.unlink()
        self.assertFalse(h.load_config().agents)

    def test_catalog_without_presets_redacts_notes_and_distinguishes_allowed_from_available(self):
        doc = self.configure([], profiles=[{**profile(), "name": "Review", "group_name": "API team", "models": ["alt-model", OTHER],
            "notes": "Use for contracts: " + OTHER}, {**profile("off"), "enabled": False}],
            allowed_runtimes=["astra-native", "claude-code"], default_workspace_mode="shared", default_mode="readonly",
            model_runtimes={"review": "codex", "repo-model": "astra-native", OTHER: "opencode"},
            model_notes={"review": "Schema review " + KEY, "alt-model": "Check types", "default": "Routine edits", OTHER: "private"})
        del doc["agents"]  # Optional, not just an empty array.
        astra._write_json_atomic(self.config, doc)
        def executable(runtime):
            if runtime == "codex":
                return [str(self.root / "codex")]
            raise ValueError("Unavailable")
        with patch.object(h, "_executable", side_effect=executable), patch.object(subprocess, "run", side_effect=AssertionError("discovery must not launch CLIs")):
            result = self.tool("list_agents")
        self.assertEqual((result["preview"], result["version"], result["agents"], result["active_peers"]), (True, h.SERVER_VERSION, [], []))
        self.assertEqual(result["defaults"], dict(default_runtime="astra-native", default_workspace=str(self.front), default_workspace_mode="shared", default_mode="readonly"))
        profiles = {p["id"]: p for p in result["profiles"]}
        self.assertEqual(set(profiles), {"default", "review"})
        self.assertEqual(profiles["review"]["model_notes"], {"review": "Schema review [REDACTED]", "alt-model": "Check types"})
        self.assertEqual(profiles["default"]["model_notes"], {"default": "Routine edits"})
        self.assertEqual(profiles["review"]["notes"], "Use for contracts: [REDACTED]")
        self.assertEqual(result["model_runtimes"]["[REDACTED]"], "opencode")
        self.assertEqual(profiles["review"]["default_harness"], "astra-native")
        self.assertEqual(profiles["review"]["model_harnesses"], {"repo-model": "astra-native", "alt-model": "codex", "[REDACTED]": "opencode"})
        runtimes = {r["id"]: r for r in result["runtimes"]}
        self.assertEqual(set(runtimes), set(h.RUNTIMES))
        self.assertTrue(runtimes["astra-native"]["supports_native_peer_tools"])
        self.assertEqual({r for r in runtimes if runtimes[r]["available"]}, {"astra-native", "codex"})
        self.assertEqual({r for r in runtimes if runtimes[r]["allowed"]}, {"astra-native", "claude-code"})
        self.assertEqual(set(result["policies"]), set("dispatch_only_coordinator auto_record_worklog enable_conflict_board strict_anti_chatter max_peer_messages_per_turn max_messages_per_pair allow_auto_wake_peer".split()))
        self.assert_private(result)

    def test_model_runtime_binding_dispatch_and_discovery(self):
        opus, sonnet, haiku = "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"
        ccmax = {**profile("ccmax"), "protocol": "anthropic-messages", "model": opus, "models": [sonnet, haiku]}
        bindings = {"CCMax": "claude-code", haiku: "astra-native", sonnet.upper(): "opencode"}
        self.configure([agent(BACK, profile_id="ccmax", harness_type="astra-native")], default_runtime="codex",
                       default_profile=profile("default", EMBEDDED), profiles=[ccmax], model_runtimes=bindings)
        dynamic = dict(agent_id=FRONT, role_name="Client builder", responsibility="Own the client contract.")
        cases = [
            ("run_agent", dynamic, {}, "default", "repo-model", "codex"),
            ("run_agent", dynamic, {"profile": "ccmax"}, "ccmax", opus, "claude-code"),
            ("spawn_agent", dynamic, {"model": opus}, "ccmax", opus, "claude-code"),
            ("run_agent", dynamic, {"model": haiku}, "ccmax", haiku, "astra-native"),
            ("spawn_agent", dynamic, {"model": sonnet}, "ccmax", sonnet, "opencode"),
            ("run_agent", dynamic, {"model": sonnet, "harness_type": "astra-native"}, "ccmax", sonnet, "astra-native"),
            ("run_agent", {"agent_id": BACK}, {}, "ccmax", opus, "astra-native"),
            ("run_agent", {"agent_id": BACK}, {"harness_type": "claude-code"}, "ccmax", opus, "claude-code"),
        ]
        with patch.object(h, "_executable", return_value=[sys.executable]), patch.object(astra, "call_subagent_api", return_value=output("Native check.")), \
             patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "CLI check.", "")):
            catalog = self.tool("list_agents")
            self.assertEqual(catalog["model_runtimes"], bindings)
            profiles = {p["id"]: p for p in catalog["profiles"]}
            self.assertEqual(profiles["ccmax"]["default_harness"], "claude-code")
            self.assertEqual(profiles["ccmax"]["model_harnesses"], {opus: "claude-code", sonnet: "opencode", haiku: "astra-native"})
            self.assertEqual(profiles["default"]["model_harnesses"], {"repo-model": "codex"})
            for method, agent_args, selection, pid, model, runtime in cases:
                with self.subTest(method=method, agent_args=agent_args, selection=selection):
                    report = self.tool(method, **agent_args, **selection, task="Verify the contract.")
                    if method == "spawn_agent":
                        self.assertEqual(report["harness_type"], runtime)
                        report = self.tool("wait_agent", worker_id=report["worker_id"], timeout_seconds=10)["result"]
                    self.assertEqual((report["profile"], report["model"], report["harness_type"]), (pid, model, runtime))
                    self.assertEqual(report["final_response"], "Native check." if runtime == "astra-native" else "CLI check.")

    def test_model_runtime_disabled_binding_rejects_before_registration(self):
        self.configure([], allowed_runtimes=["astra-native"], model_runtimes={"default": "codex"})
        args = dict(agent_id=FRONT, role_name="Client builder", responsibility="Own the client contract.", task="Verify the contract.")
        for dispatch in (h.harness_run_agent, h.harness_spawn_agent):
            with self.subTest(dispatch=dispatch.__name__), self.assertRaisesRegex(ValueError, "codex is not in allowed_runtimes"):
                dispatch(**args)
        self.assertEqual(h.HarnessPeerBus().roster(), [])
        with patch.object(astra, "call_subagent_api", return_value=output("Checked.")):
            self.assertEqual(self.tool("run_agent", **args, harness_type="astra-native")["harness_type"], "astra-native")

    def test_dynamic_dispatch_validation_no_partial_registration(self):
        self.configure([], allowed_runtimes=["astra-native"])
        args = dict(agent_id="api-contract-owner", role_name="API contracts", responsibility="Own the schema.", task="Check schema.")
        cases = [({**args, "agent_id": "worker1"}, "descriptive agent_id"), ({**args, "harness_type": "codex"}, "allowed_runtimes"),
                 ({**args, "workspace": "src"}, "absolute"), ({**args, "cwd": str(self.back), "workspace": str(self.front)}, "different"),
                 ({**args, "allow_shell": "false"}, "boolean"), ({**args, "custom_prompt": "z" * 8193}, "custom_prompt"),
                 ({**args, "owned_paths": ["../sibling"]}, "owned_paths"), ({**args, "max_context_tokens": 5711}, "max_context_tokens"),
                 ({**args, "extra_args": ["--one\n--two"]}, "extra_args"), ({**args, "profile": "missing-profile"}, "Unknown profile")]
        cases.extend(({k: v for k, v in args.items() if k != missing}, missing) for missing in ("role_name", "responsibility"))
        for method in ("run_agent", "spawn_agent"):
            for kw, message in cases:
                with self.subTest(method=method, message=message):
                    text, failed = h.handle_tool_call("harness_" + method, kw)
                    self.assertTrue(failed)
                    self.assertIn(message, text)
        self.assertEqual(h.HarnessPeerBus().roster(), [])

    def test_reject_chatter_bad_recipients_and_invalid_replies(self):
        self.configure([agent(FRONT), agent(BACK), agent(QA, enabled=False)])
        bus = h.HarnessPeerBus()
        for text in ("", "......", "ok", "Okay!", "收到", "谢谢", "知道了", "Thanks!", "Got it", "Are you done?", "any update", "status?",
                     "好了吗", "进度如何", "👍👍👍 " * 4, "OK!! Thanks. Got it!", "Sure. Sounds good!", "好的，收到！谢谢！明白！" * 2,
                     "   a   b c     ", "x" * 1501):
            with self.subTest(text=text), self.assertRaises(ValueError):
                bus.send(from_agent=FRONT, **send_args(body=text))
        for kw in ({"to_agent": FRONT}, {"to_agent": "strange-peer"}, {"to_agent": QA}, {"to_agent": "coordinator"}, {"kind": "chat"},
                   {"expect_reply": "false"}, {"subject": "ab"}, {"subject": "a" * 101}, {"kind": "handoff", "expect_reply": True},
                   {"kind": "contract_answer", "expect_reply": True}, {"reply_to": "bogus"}):
            with self.subTest(kw=kw), self.assertRaises(ValueError):
                bus.send(from_agent=FRONT, **send_args(**kw))
        with self.assertRaises(ValueError):
            bus.send(from_agent="coordinator", **send_args())
        self.assertFalse(bus.list_messages())
        m = self.tool("send_peer_message", **send_args())["message"]
        self.assertEqual((m["from_agent"], m["from_role"]), ("coordinator", "Coordinator"))

    def test_budget_transactions_redaction_and_unread_state(self):
        self.configure(profiles=[profile()], max_peer_messages_per_turn=2, max_messages_per_pair=3)
        bus = h.HarnessPeerBus("review.3")
        bus.claim(FRONT, self.front, "first-turn")
        m = bus.send(from_agent=FRONT, **send_args(subject="Schema " + OTHER, body=QUESTION + " " + KEY + " sk-abcdef123456789", expect_reply=True))
        a = bus.send(from_agent=BACK, to_agent=FRONT, kind="contract_answer", subject="Item.owner", body=ANSWER)
        self.assertEqual(a["reply_to"], m["id"])
        bus.send(from_agent=FRONT, **send_args(kind="handoff", to_agent=QA))
        with self.assertRaisesRegex(ValueError, "Per-turn"):
            h.HarnessPeerBus("review.3").send(from_agent=FRONT, **send_args(kind="blocker"))
        bus.release(FRONT, "first-turn")
        bus.claim(FRONT, self.front, "second-turn")
        bus.send(from_agent=FRONT, **send_args(kind="blocker"))
        with self.assertRaisesRegex(ValueError, "Per-pair"):
            bus.send(from_agent=FRONT, **send_args())
        self.assertEqual(bus.read(FRONT), [a])
        self.assertEqual(bus.read(FRONT, mark_read=True), [a])
        self.assertEqual(bus.read(FRONT), [])
        self.assertEqual(json.loads((bus.directory / "read_state.json").read_bytes())[FRONT], [a["id"]])
        msgs = self.tool("list_bus", team_id="review.3", agent_id=QA, limit=1)["messages"]
        self.assertEqual([x["kind"] for x in msgs], ["handoff"])
        self.assertEqual(len(bus.list_messages()), 4)
        self.assertFalse(h.HarnessPeerBus("other").list_messages())
        self.assertNotIn("sk-abcdef", str(bus.list_messages()))
        self.assertIn("[REDACTED]", m["subject"])
        self.assert_clean_storage()
        self.configure(strict_anti_chatter=False, max_peer_messages_per_turn=0, max_messages_per_pair=0)
        h.HarnessPeerBus("review.3").send(from_agent=FRONT, **send_args())

    def test_dynamic_specialists_free_routing_concurrent_registration_and_contract_exchange(self):
        api, ui = "api-contract-owner", "ui-client-builder"
        shared = dict(team_id="shipping", session_id="shared-label", max_steps=5)
        self.configure([], profiles=[{**profile(), "models": ["schema-model"]}], model_notes={"schema-model": "Use for API contracts."})
        (self.back / "contract.txt").write_text(ANSWER, encoding="utf-8")
        started, query_posted, answered = (threading.Event() for _ in range(3))
        def provider(input_items, model, api_key, tools, reasoning_effort, **kw):
            names = [i["name"] for i in input_items if i.get("type") == "function_call"]
            if model == "schema-model":
                self.assertEqual((api_key, reasoning_effort, kw["base_url"]), (OTHER, "medium", "https://offline.invalid/review"))
                if not names:
                    started.set()
                    self.assertTrue(query_posted.wait(10))
                    return call("read_file", path="contract.txt")
                if names == ["read_file"]:
                    self.assertIn(ui, input_items[0]["content"])
                    self.assertIn(QUESTION, input_items[-1]["content"])
                    self.assertIn(ANSWER, input_items[-2]["output"])
                    q = json.loads(input_items[-1]["content"].splitlines()[1])
                    return call("send_peer_message", to_agent=ui, kind="contract_answer", subject="Item.owner", body=ANSWER, reply_to=q["id"])
                answered.set()
                return output("Contract published.")
            self.assertEqual((model, api_key, reasoning_effort), ("ui-model", KEY, "low"))
            if not names:
                return call("list_peers")
            if names == ["list_peers"]:
                peers = {r["agent_id"]: r for r in json.loads(input_items[-1]["output"])["peers"]}
                self.assertEqual(set(peers), {api, ui})
                self.assertTrue(all(r["status"] == "running" for r in peers.values()))
                self.assertEqual((peers[api]["workspace"], peers[api]["profile_id"], peers[api]["model"]), (str(self.back), "review", "schema-model"))
                self.assertEqual(peers[ui]["owned_paths"], ["client.txt"])
                return call("send_peer_message", **send_args(to_agent=api, expect_reply=True))
            if names[-1] == "send_peer_message":
                self.assertNotIn("answer", json.loads(input_items[-1]["output"]))  # The active owner was not woken twice.
                query_posted.set()
                self.assertTrue(answered.wait(10))
                return call("list_dir", path=".")
            if names[-1] == "list_dir":
                self.assertIn(ANSWER, input_items[-1]["content"])
                return call("write_file", path="client.txt", content="owner: number")
            return output("Typed the UI contract using the owner's answer.")
        owner = dict(agent_id=api, role_name="API contracts", responsibility="Own Item schema contracts.", workspace=str(self.back), model="schema-model")
        with patch.object(astra, "call_subagent_api", side_effect=provider), patch.object(h, "_executable", side_effect=ValueError("offline")):
            worker = self.tool("spawn_agent", **owner, **shared, task="Verify schema and answer the client.")
            try:
                self.assertTrue(started.wait(10))
                catalog = self.tool("list_agents", team_id="shipping")
                self.assertFalse(catalog["agents"])
                self.assertEqual(catalog["active_peers"][0]["status"], "running")
                self.assertEqual(catalog["model_notes"]["schema-model"], "Use for API contracts.")
                with self.assertRaises(h.AgentBusy):
                    h.harness_run_agent(**{**owner, "role_name": "Lost race"}, **shared, task="Duplicate admission.")
                client = self.tool("run_agent", agent_id=ui, role_name="UI client", responsibility="Own client.txt types.", cwd=str(self.front),
                    model="ui-model", reasoning_effort="low", max_context_tokens=12000, workspace_mode="shared", owned_paths=["client.txt"],
                    task="Check the owner contract before typing the client.", **shared)
            finally:
                query_posted.set()
                answered.set()
                report = h.harness_wait_agent(worker["worker_id"], 12)
        self.assertEqual(report["status"], "completed", report)
        self.assertEqual((report["model"], report["result"]["context_limit_tokens"], client["context_limit_tokens"]), ("schema-model", 16000, 12000))
        self.assertEqual((self.front / "client.txt").read_text(), "owner: number")
        bus = h.HarnessPeerBus("shipping")
        self.assertEqual([(m["from_agent"], m["to_agent"]) for m in bus.list_messages()], [(ui, api), (api, ui)])
        raw = json.loads((bus.directory / "roster.json").read_bytes())
        self.assertEqual(raw[api]["role_name"], "API contracts")
        self.assertTrue(all(r["dynamic"] and r["status"] == "idle" for r in raw.values()))
        self.assertFalse(h.HarnessPeerBus("separate").roster())
        self.assert_clean_storage()

    def test_two_concurrent_native_agents_own_workspaces_direct_inboxes(self):
        self.configure([agent(FRONT, workspace=str(self.front), model="ui-model", allow_shell=False),
                        agent(BACK, workspace=str(self.back), profile_id="review")], profiles=[profile()])
        (self.front / "view.txt").write_text("view fixture; " + OTHER, encoding="utf-8")
        (self.back / "schema.json").write_text('{"Item.owner":"numeric id"}', encoding="utf-8")
        ready, query_sent, answered = (threading.Event() for _ in range(3))
        steps = {"ui-model": 0, "repo-model": 0}

        def upstream(input_items, model, tools, api_key, **kw):
            steps[model] += 1
            step = steps[model]
            dev = input_items[0]["content"]
            self.assertIn(h.STRICT_ANTI_CHATTER_PROMPT, dev)
            self.assertIn(h.DISPATCH_ONLY_PROMPT, dev)
            self.assertIn(h.WORKLOG_PROMPT, dev)
            self.assertIn(h.BOARD_PROMPT, dev)
            self.assertTrue({"board_list", "board_claim", "board_release"} <= {t["name"] for t in tools})
            self.assertIn("agent_id | role_name | responsibility | harness_type | workspace | owned_paths | status", dev)
            self.assertTrue({"list_peers", "read_peer_messages", "send_peer_message"} <= {t["name"] for t in tools})
            self.assert_private(input_items)
            inbox = [i["content"] for i in input_items if i.get("role") == "user" and i["content"].startswith("[PEER INBOX]")]
            if model == "repo-model":
                self.assertEqual(api_key, OTHER)
                if step == 1:
                    ready.set()
                    self.assertTrue(query_sent.wait(8), "Frontend never sent its question")
                    return call("read_file", path="schema.json")
                if step == 2:
                    self.assertIn(QUESTION, inbox[-1])
                    self.assertIn('"numeric id"', input_items[-2]["output"])
                    question = json.loads(inbox[-1].splitlines()[1])
                    return call("send_peer_message", to_agent=FRONT, kind="contract_answer", subject="Item.owner", body=ANSWER, reply_to=question["id"])
                answered.set()
                return output("Published Item.owner schema.")
            self.assertEqual(api_key, KEY)
            self.assertNotIn("run_command", {t["name"] for t in tools})
            if step == 1:
                return call("send_peer_message", **send_args(expect_reply=True, body=QUESTION + " " + OTHER))
            if step == 2:
                self.assertNotIn("answer", json.loads(input_items[-1]["output"]), "A running peer must not be woken again")
                query_sent.set()
                self.assertTrue(answered.wait(8), "Backend never sent its answer")
                return call("read_file", path="view.txt")
            self.assertIn(ANSWER, inbox[-1])
            self.assertIn("view fixture; [REDACTED]", input_items[-2]["output"])
            return output("Render numeric owner id.")

        with patch.object(astra, "call_subagent_api", side_effect=upstream):
            worker = self.tool("spawn_agent", agent_id=BACK, task="Verify the endpoint schema.", session_id="same-name", max_steps=4)
            try:
                self.assertTrue(ready.wait(8))
                self.assertTrue(self.tool("wait_agent", worker_id=worker["worker_id"], timeout_seconds=0)["wait_timed_out"])
                result = self.tool("run_agent", agent_id=FRONT, task="Implement the view. " + KEY, session_id="same-name", max_steps=4)
            finally:
                query_sent.set()
                answered.set()
                report = h.harness_wait_agent(worker["worker_id"], 10)
        self.assertEqual(report["status"], "completed", report)
        self.assertEqual((report["result"]["cwd"], result["cwd"]), (str(self.back), str(self.front)))
        self.assertEqual(result["final_response"], "Render numeric owner id.")
        self.assertEqual(steps, {"ui-model": 3, "repo-model": 3})
        msgs = self.tool("list_bus")["messages"]
        self.assertEqual([(m["from_agent"], m["to_agent"], m["kind"]) for m in msgs], [(FRONT, BACK, "contract_query"), (BACK, FRONT, "contract_answer")])
        self.assertEqual(msgs[1]["reply_to"], msgs[0]["id"])
        self.assertEqual(len(list((self.data / "sessions").glob("*.json"))), 2)
        self.assertFalse(h.HarnessPeerBus().read(FRONT))
        self.assert_clean_storage()

    def test_auto_wake_fallback_or_explicit_answer_no_duplicate_no_second_hop(self):
        self.configure([agent(FRONT, workspace=str(self.front)), agent(BACK, workspace=str(self.back), model="api-model"), agent(QA, model="qa-model")])
        (self.back / "contract").write_text(ANSWER, encoding="utf-8")
        for explicit in (False, True):
            with self.subTest(explicit=explicit):
                seen = []
                def upstream(input_items, model, **kw):
                    seen.append(model)
                    if model == "api-model":
                        history = [i.get("name") for i in input_items if i.get("type") == "function_call"]
                        if not history:
                            self.assertIn(QUESTION, input_items[-1]["content"])
                            return call("read_file", path="contract")
                        if history == ["read_file"]:
                            self.assertIn(str(self.back), input_items[-1]["output"])
                            self.assertIn(ANSWER, input_items[-1]["output"])
                            return call("send_peer_message", **send_args(to_agent=QA, expect_reply=True))
                        if explicit and len(history) == 2:
                            return call("send_peer_message", **send_args(to_agent=FRONT, kind="contract_answer", body=ANSWER))
                        return output("Already sent the answer." if explicit else ANSWER)
                    self.assertNotEqual(model, "qa-model", "An auto-woken peer must not recursively wake another")
                    if not any(i.get("type") == "function_call" for i in input_items):
                        return call("send_peer_message", **send_args(expect_reply=True))
                    tool_result = json.loads(next(i["output"] for i in input_items if i.get("type") == "function_call_output"))
                    self.assertEqual(tool_result["answer"], ANSWER, tool_result)
                    return output("Used numeric Item.owner.")
                team = "wake-" + str(int(explicit))
                with patch.object(astra, "call_subagent_api", side_effect=upstream):
                    self.tool("run_agent", agent_id=FRONT, team_id=team, task="Resolve Item.owner.", max_steps=3)
                msgs = self.tool("list_bus", team_id=team)["messages"]
                self.assertEqual([m["kind"] for m in msgs], ["contract_query", "contract_query", "contract_answer"])
                self.assertEqual(msgs[-1]["reply_to"], msgs[0]["id"])
                self.assertEqual(len(seen), 6 if explicit else 5)
                for aid in (FRONT, BACK):
                    self.assertEqual(self.tool("read_worklogs", team_id=team, agent_id=aid)["total_rounds"], 1)

    def test_idle_dynamic_cli_peer_wakes_with_saved_spec_and_rotated_profile(self):
        peer, client = "api-contract-owner", "ui-client-builder"
        def config(key):
            self.configure([], profiles=[{**profile("ccmax", key), "protocol": "anthropic-messages", "model": "claude-selected"}])
        config(OTHER)
        with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "Ready for handoff.", "")):
            self.tool("run_agent", agent_id=peer, role_name="Contract owner", responsibility="Maintain schema.json.", workspace=str(self.back),
                      harness_type="claude-code", model="claude-selected", mode="readonly", extra_args=["--verbose"], max_steps=20,
                      custom_prompt="Verify schema.json before answering. " + OTHER, task="Inspect the schema.")
        # New bus, new profile generation. Only the validated spec survives; no provider credentials were persisted.
        config(EMBEDDED)
        fresh = h.HarnessPeerBus()
        self.assertEqual(fresh.idle_agent(peer).max_steps, 20)
        self.assertTrue(all("_spec" not in r and "custom_prompt" not in r and "extra_args" not in r for r in fresh.roster()))
        def wake(argv, cwd, env, timeout, **kw):
            self.assertEqual((cwd, timeout), (str(self.back), 120))
            self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], EMBEDDED)
            self.assertIn("--verbose", argv)
            self.assertIn("Write,Edit,NotebookEdit,Bash", argv)
            self.assertEqual(argv[argv.index("--model") + 1], "claude-selected")
            prompt = next(arg for arg in argv if "[TASK]" in arg)
            self.assertIn("Verify schema.json before answering. [REDACTED]", prompt)
            self.assertIn(QUESTION, prompt)
            self.assert_private(prompt)
            return subprocess.CompletedProcess(argv, 0, ANSWER, "")
        with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", side_effect=wake) as external, \
             patch.object(astra, "call_subagent_api", side_effect=[call("send_peer_message", **send_args(to_agent=peer, expect_reply=True)), output("Contract obtained.")]) as native:
            self.tool("run_agent", agent_id=client, role_name="Client builder", responsibility="Use schema.json in the UI.", task="Resolve Item.owner.")
        external.assert_called_once()
        tool_reply = next(i for i in native.call_args.kwargs["input_items"] if i.get("type") == "function_call_output")
        self.assertEqual(json.loads(tool_reply["output"])["answer"], ANSWER)
        self.assertEqual([m["from_agent"] for m in fresh.list_messages()], [client, peer])
        self.assertEqual(fresh.idle_agent(peer).max_steps, 20, "A bounded wake must not change the registered dispatch budget.")
        self.assertEqual(self.tool("read_worklogs", agent_id=peer)["total_rounds"], 2)
        self.assert_clean_storage()

    def test_auto_wake_disabled_visited_or_depth_limited(self):
        for enabled, visited, depth in ((False, (), 0), (True, (BACK,), 0), (True, (), 1)):
            self.configure(allow_auto_wake_peer=enabled)
            bus = h.HarnessPeerBus()
            turn = h._prepare(bus, FRONT, "Check the contract.")
            turn.visited_agents, turn.hop_depth = frozenset(visited), depth
            with h._claimed(turn), patch.object(h, "_execute", side_effect=AssertionError("unexpected wake")):
                self.assertEqual(set(turn.peer_tool("send_peer_message", send_args(expect_reply=True))), {"message"})

    def test_native_sessions_resume_with_rotated_default_and_live_policy(self):
        def configs(role, key, peer):
            self.configure([agent(FRONT, role_name=role, allow_peer_messaging=peer), agent(BACK)],
                           default_profile=profile("default", key), team_instructions="Contract evidence first.")
        configs("Web team", EMBEDDED, False)
        original = astra.ToolExecutor
        with patch.object(astra, "call_subagent_api", side_effect=[call("compact_context", action="status"), output("First task complete.")]) as upstream:
            result = self.tool("run_agent", agent_id=FRONT, task="First brief", session_id="resume")
        self.assertEqual(upstream.call_args.kwargs["api_key"], EMBEDDED)
        self.assertEqual(upstream.call_args.kwargs["base_url"], "https://offline.invalid/default")
        self.assertNotIn("send_peer_message", {t["name"] for t in upstream.call_args.kwargs["tools"]})
        self.assertEqual((result["model"], result["reasoning_effort"], result["context_limit_tokens"]), ("repo-model", "medium", 16000))
        self.assertIs(astra.ToolExecutor, original)
        configs("Client team", OTHER, True)
        with patch.object(astra, "SESSIONS", {}), patch.object(astra, "call_subagent_api", return_value=output("Resumed.")) as upstream:
            resumed = self.tool("run_agent", agent_id=FRONT, task="Second brief", session_id="resume")
            self.assertEqual(resumed["prompt_cache_key"], result["prompt_cache_key"])
            kw = upstream.call_args.kwargs
            self.assertEqual(kw["api_key"], OTHER)
            self.assertIn("First brief", str(kw["input_items"]))
            self.assertIn("Client team", kw["input_items"][0]["content"])
            self.assertIn("Contract evidence first.", kw["input_items"][0]["content"])
            self.assertIn("send_peer_message", {t["name"] for t in kw["tools"]})
            self.tool("run_agent", agent_id=BACK, task="Separate task.", session_id="resume")
            self.assertNotIn("First brief", str(upstream.call_args.kwargs["input_items"]))
        self.assert_clean_storage()

    def test_context_length_retry_retains_pinned_policy_and_named_transport(self):
        self.configure([agent(FRONT, profile_id="review", max_context_tokens=20000)], profiles=[profile()])
        rounds = []
        def upstream(input_items, tools, api_key, base_url, **kw):
            self.assertEqual((api_key, base_url), (OTHER, "https://offline.invalid/review"))
            if not tools:  # Astra's rolling context summarizer uses the same transport.
                return output("The active task is to check the contract.")
            rounds.append(kw["prompt_cache_key"])
            self.assertIn(h.STRICT_ANTI_CHATTER_PROMPT, input_items[0]["content"])
            if len(rounds) == 1:
                raise astra._ContextLengthError("context length exceeded")
            self.assertIn("<COMPACTED_CONTEXT_SUMMARY>", str(input_items))
            return output("Contract checked after compaction.")
        with patch.object(astra, "call_subagent_api", side_effect=upstream):
            report = self.tool("run_agent", agent_id=FRONT, task="Check the contract.")
        self.assertEqual(rounds, [report["prompt_cache_key"]] * 2)
        self.assertEqual(report["compactions_this_turn"], 1)
        self.assert_clean_storage()

    @unittest.skipUnless(os.name == "nt", "Windows npm launchers")
    def test_windows_cmd_shim_resolves_actual_bin_without_command_interpreter(self):
        shim = self.root / "codex.cmd"
        package = self.root / "node_modules" / "@openai" / "codex"
        package.mkdir(parents=True)
        entry = package / "codex.js"
        entry.touch()
        astra._write_json_atomic(package / "package.json", {"bin": {"codex": "codex.js"}})
        self.configure([agent(FRONT, harness_type="codex", model="fixture-model")])
        turn = h._prepare(h.HarnessPeerBus(), FRONT, "Inspect the contract.")
        prompt = 'Resolve "schema" & verify %PATH% with the API owner.'
        with patch.object(shutil, "which", side_effect={"codex.exe": None, "codex": str(shim), "node.exe": sys.executable}.get):
            with h._cli_invocation(turn, turn.bus.profiles["default"], prompt, {}) as (argv, stdin):
                self.assertEqual(argv[:3], [sys.executable, str(entry), "exec"])
                self.assertEqual(argv[-3:], ["-m", "fixture-model", "-"])
                self.assertNotIn(prompt, argv)
                self.assertEqual(stdin, {"input": prompt})
            (package / "package.json").unlink()
            with self.assertRaisesRegex(ValueError, "batch launcher"):
                h._executable("codex")

    def test_gui_install_dirs_and_npm_shims_with_empty_path(self):
        posix_dirs = h._install_dirs(False)
        self.assertTrue({Path("/opt/homebrew/bin"), Path("/usr/local/bin"), self.root / ".local/bin", self.root / ".claude/local",
                         self.root / ".npm-global/bin"} <= set(posix_dirs))
        local_bin = self.root / ".local/bin"
        local_bin.mkdir(parents=True)
        local = local_bin / "claude"
        local.touch(mode=0o700)
        local.chmod(0o700)
        with patch.object(shutil, "which", return_value=None), patch.object(h, "_install_dirs", return_value=[local_bin]):
            self.assertEqual(h._executable("claude-code", windows=False), [str(local)])
        npm = Path(os.environ["APPDATA"]) / "npm"
        npm.mkdir(parents=True)
        node = npm / "node.exe"
        node.touch()
        self.assertTrue({npm, local_bin, self.root / ".claude/local", Path(os.environ["LOCALAPPDATA"]) / "Programs/claude"} <= set(h._install_dirs(True)))
        with patch.object(shutil, "which", return_value=None):
            for rt, name, pkg, binfile in (("claude-code", "claude", "@anthropic-ai/claude-code", "cli.js"),
                    ("codex", "codex", "@openai/codex", "bin/codex.js"), ("deepseek-harness", "dsh", "@example/dsh-cli", "dist/dsh.cjs")):
                shim = npm / (name + ".cmd")
                shim.write_text('"%dp0%/node_modules/' + pkg + '/' + binfile + '" %*', encoding="utf-8")
                root = npm / "node_modules" / pkg
                entry = root / binfile
                entry.parent.mkdir(parents=True)
                entry.touch()
                astra._write_json_atomic(root / "package.json", {"bin": {name: binfile}})
                self.assertEqual(h._executable(rt, windows=True), [str(node), str(entry)])
            (npm / "claude.cmd").write_text("unrecognized", encoding="utf-8")
            (npm / "node_modules/@anthropic-ai/claude-code/package.json").unlink()
            native = local_bin / "claude.exe"
            native.touch()
            self.assertEqual(h._executable("claude-code", windows=True), [str(native)])

    def test_workspace_order_missing_dedicated_and_named_fallback(self):
        file = self.config.parent / "profiles.json"
        astra._write_json_atomic(file, {"profiles": [profile()]})
        self.configure([agent(FRONT, profile_id="review", model="another-model"), agent(BACK, workspace=str(self.back))])
        with patch.dict(os.environ, ASTRA_PROFILES_FILE=str(file)), patch.object(astra, "call_subagent_api", return_value=output("Done.")) as api:
            self.assertEqual(self.tool("run_agent", agent_id=FRONT, task="Inspect.")["workspace"], str(self.front))
            self.assertEqual((api.call_args.kwargs["api_key"], api.call_args.kwargs["model"]), (OTHER, "another-model"))
            self.assertEqual(self.tool("run_agent", agent_id=BACK, task="Inspect.")["workspace"], str(self.back))
            self.assertEqual(self.tool("run_agent", agent_id=BACK, task="Inspect.", cwd=str(self.front))["workspace"], str(self.front))
            missing = self.root / "missing"
            with self.assertRaisesRegex(ValueError, "Agent workspace directory does not exist"):
                h.harness_run_agent(agent_id=FRONT, task="Missing.", cwd=str(missing))
            self.assertFalse(missing.exists())

    def test_shared_writes_enforced_shell_respects_allow_shell_and_board(self):
        self.configure([agent(FRONT, workspace_mode="shared", owned_paths=["ui", "notes/*.md"], allow_shell=False)])
        bus = h.HarnessPeerBus()
        turn = h._prepare(bus, FRONT, "Review the workspace.")
        exe = h.HarnessToolExecutor(turn, cwd=str(self.front), mode="edit", allow_outside_cwd=False, logger=lambda _: None)
        def execute(tool, **kw):
            return exe.execute(tool, json.dumps(kw))
        (self.front / "api.txt").write_text("other owner's data", encoding="utf-8")
        self.assertIn("other owner's data", execute("read_file", path="api.txt"))
        self.assertIn("api.txt:1", execute("search_files", pattern="owner"))
        for path in ("api.txt", "ui-copy/view.ts", "ui/../api.txt", "notes/main.py", "subdir/notes/doc.md"):
            self.assertIn("owned_paths", execute("write_file", path=path, content="invalid"))
            self.assertIn("owned_paths", execute("edit_file", path=path, old_text="owner", new_text="invalid"))
        try:
            (self.front / "ui-link").symlink_to(self.back, target_is_directory=True)
        except OSError:
            pass
        else:
            self.assertIn("outside workspace", execute("write_file", path="ui-link/escape", content="invalid"))
        for name in ("ui/src/view.ts", "notes/doc.md"):
            self.assertTrue(json.loads(execute("write_file", path=name, content="okay"))["ok"])
            self.assertTrue(json.loads(execute("edit_file", path=name, old_text="okay", new_text="changed"))["ok"])
        with patch.object(subprocess, "Popen", side_effect=AssertionError("shell must not start")):
            self.assertIn("run_command is disabled", execute("run_command", command="echo forbidden"))
        self.assertIn("Owned paths: ui, notes/*.md", turn.developer())
        self.assertIn("OWNED PATHS SCOPE", turn.developer())
        self.configure([agent(FRONT, workspace_mode="shared", owned_paths=["ui"], allow_shell=True)])
        self.tool("set_conflict_catalog", conflicts=[BUILD])
        responses = [call("run_command", command="echo npm run build"), call("run_command", command="echo independent"), output("Checked.")]
        def provider(input_items, tools, **kw):
            self.assertIn("run_command", {t["name"] for t in tools})
            self.assertIn("Shell commands", input_items[0]["content"])
            if len(responses) == 2:
                self.assertEqual(json.loads(input_items[-1]["output"])["status"], "CLAIM_REQUIRED")
            elif len(responses) == 1:
                self.assertEqual(json.loads(input_items[-1]["output"])["exit_code"], 0)
            return responses.pop(0)
        with patch.object(astra, "call_subagent_api", side_effect=provider):
            checked = self.tool("run_agent", agent_id=FRONT, task="Inspect the shared workspace.")
        self.assertEqual([c["command"] for c in checked["commands_run"]], ["echo independent"])
        self.assertEqual((self.front / "api.txt").read_text(encoding="utf-8"), "other owner's data")
        self.configure([agent(FRONT, workspace_mode="shared", owned_paths=["ui"], allow_outside_workspace=True)])
        turn = h._prepare(h.HarnessPeerBus(), FRONT, "Allowed override.")
        exe = h.HarnessToolExecutor(turn, cwd=str(self.front), mode="edit", allow_outside_cwd=True, logger=lambda _: None)
        self.assertTrue(json.loads(execute("write_file", path="api.txt", content="allowed"))["ok"])
        self.assertIn("private harness", execute("read_file", path=str(self.config)))

    @unittest.skipUnless(shutil.which("git"), "git is required for the worktree integration test")
    def test_worktree_isolation_reuse_and_foreign_worktree_rejected(self):
        def git(cwd, *args):
            return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, timeout=20).stdout.strip()
        git(self.front, "init", "-q")
        (self.front / "original.txt").write_text("unchanged", encoding="utf-8")
        git(self.front, "add", "original.txt")
        git(self.front, "-c", "user.name=Harness", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial")
        self.configure([agent(FRONT, workspace_mode="worktree"), agent(BACK, workspace_mode="worktree")])
        with patch.object(astra, "call_subagent_api", side_effect=[call("edit_file", path="original.txt", old_text="unchanged", new_text="edited"), output("Edited.")]):
            result = self.tool("run_agent", agent_id=FRONT, task="Edit the isolated checkout.")
        wt = Path(result["workspace"])
        self.assertTrue(wt.is_relative_to(self.data / "worktrees"))
        self.assertEqual(git(wt, "branch", "--show-current"), "harness/" + FRONT)
        self.assertEqual((wt / "original.txt").read_text(), "edited")
        self.assertEqual(git(self.front, "status", "--porcelain"), "")
        self.assertEqual((self.front / "original.txt").read_text(), "unchanged")
        config = h.load_config()
        self.assertEqual(h.resolve_workspace(config, config.agents[FRONT]), wt)
        self.assertEqual((wt / "original.txt").read_text(), "edited", "Reuse must not reset dirty work")
        wt.with_name(BACK).mkdir()
        git(wt.with_name(BACK), "init", "-q")
        with self.assertRaisesRegex(ValueError, "not the expected agent worktree"):
            h.resolve_workspace(config, config.agents[BACK])
        # A TemporaryDirectory can itself be inside the source checkout. Stop git discovery there.
        (self.back / ".git").write_text("gitdir: missing-test-repo\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            h.resolve_workspace(config, config.agents[BACK], str(self.back))

    def test_claude_dynamic_adapter_protocol_env_permissions_and_redaction(self):
        p = {**profile("ccmax"), "name": "Claude proxy", "group_name": "CCMax Group", "protocol": "anthropic-messages",
             "model": "claude-default", "models": ["claude-selected"], "base_url": "https://gateway.invalid/proxy/v1/messages/"}
        args = dict(agent_id="docs-editor", role_name="Docs editor", responsibility="Maintain the API docs.", task="Verify API docs. " + KEY)
        self.configure([], profiles=[p], default_runtime="claude-code")
        with patch.object(subprocess, "run", side_effect=AssertionError("A protocol mismatch must not start a child")):
            for name in ("run_agent", "spawn_agent"):
                result, failed = h.handle_tool_call("harness_" + name, args)
                self.assertTrue(failed)
                self.assertIn("anthropic-messages", result)
                self.assertIn("astra-native", result)
        self.assertFalse(h.HarnessPeerBus().roster())
        for mode, shell, selector, suffix in (("edit", True, {"profile": "Claude proxy"}, "/v1/messages/"),
                ("edit", False, {"model": "claude-selected"}, "/v1"), ("readonly", False, {"profile": "ccmax group"}, "")):
            with self.subTest(mode=mode, shell=shell):
                self.configure([], profiles=[{**p, "base_url": "https://gateway.invalid/proxy" + suffix}], default_runtime="claude-code")
                with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "Verified " + OTHER, OTHER)) as run:
                    result = self.tool("run_agent", **args, mode=mode, allow_shell=shell, **selector)
                argv = run.call_args.args[0]
                env = run.call_args.kwargs["env"]
                self.assertFalse(run.call_args.kwargs["shell"])
                self.assertEqual((env["ANTHROPIC_AUTH_TOKEN"], env["ANTHROPIC_API_KEY"]), (OTHER, OTHER))
                self.assertEqual(env["ANTHROPIC_BASE_URL"], "https://gateway.invalid/proxy")
                self.assertEqual(env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1")
                self.assertEqual(argv[argv.index("--model") + 1], selector.get("model", "claude-default"))
                if mode == "edit":
                    self.assertEqual(argv[argv.index("--permission-mode") + 1], "bypassPermissions")
                else:
                    self.assertNotIn("bypassPermissions", argv)
                if shell:
                    self.assertNotIn("--disallowedTools", argv)
                else:
                    self.assertEqual(argv[argv.index("--disallowedTools") + 1], "Bash" if mode == "edit" else "Write,Edit,NotebookEdit,Bash")
                self.assert_private(argv)
                self.assert_private(result)
                self.assertEqual(result["profile"], "ccmax")
        self.assert_clean_storage()

    def test_codex_sandbox_modes(self):
        for mode, outside, posix, windows in (("readonly", False, "read-only", "read-only"),
                                              ("readonly", True, "read-only", "read-only"),
                                              ("edit", False, "workspace-write", "danger-full-access"),
                                              ("edit", True, "danger-full-access", "danger-full-access")):
            with self.subTest(mode=mode, allow_outside_workspace=outside):
                a = h.Agent.parse(agent(FRONT, mode=mode, allow_outside_workspace=outside))
                self.assertEqual(h._codex_sandbox_mode(a, windows=False), posix)
                self.assertEqual(h._codex_sandbox_mode(a, windows=True), windows)

    def test_codex_rejects_incompatible_profiles_before_dispatch(self):
        for protocol in ("anthropic-messages", "gemini-native"):
            self.configure([], profiles=[{**profile(), "protocol": protocol}], default_runtime="codex")
            for dispatch in (h.harness_run_agent, h.harness_spawn_agent):
                with self.subTest(protocol=protocol, dispatch=dispatch.__name__), self.assertRaisesRegex(ValueError, "codex requires an openai-responses or openai-chat profile"):
                    dispatch(agent_id=FRONT, role_name="UI reviewer", responsibility="Verify UI changes.", profile="review", task="Review.")
            self.assertFalse(h.HarnessPeerBus().roster())

    def test_codex_private_provider_config_and_long_stdin(self):
        user_home = self.root / ".codex"
        user_home.mkdir()
        user_config = user_home / "config.toml"
        original = b'model_provider = "custom"\n[mcp_servers.phuket-harness]\ncommand = "do-not-run"\n'
        user_config.write_bytes(original)
        base = 'https://offline.invalid/"relay-\U0001f4c1"/v1'
        task = 'Inspect "schema" & %PATH%.\n' + "0123456789" * 4000 + "\n检查"
        # A real child verifies the complete UTF-8 task made it through the stdin pipe on this OS.
        probe = ("import hashlib, sys; sys.stdin.reconfigure(encoding='utf-8'); "
                 "print(hashlib.sha256(sys.stdin.read().rpartition('[TASK]\\n')[2].encode()).hexdigest())")
        cmd = [sys.executable, "-I", "-S", "-c", probe]
        homes, real_run = [], subprocess.run
        for protocol, wire, agent_effort, effective in (("openai-responses", "responses", None, "medium"),
                                                       ("openai-chat", "chat", "high", "high"),
                                                       ("openai-responses", "responses", "none", None)):
            with self.subTest(protocol=protocol, effort=agent_effort):
                self.configure([agent(FRONT, harness_type="codex", profile_id="review", allow_peer_messaging=False)],
                               profiles=[{**profile(), "protocol": protocol, "base_url": base}], enable_conflict_board=False)

                def launch(argv, **kw):
                    env = kw["env"]
                    home = Path(env["CODEX_HOME"])
                    self.assertNotEqual(home, user_home)
                    self.assertNotIn(home, homes)
                    homes.append(home)
                    config = home / "config.toml"
                    self.assertEqual(list(home.iterdir()), [config])
                    raw = config.read_text(encoding="utf-8")
                    self.assert_private(raw)
                    self.assertNotIn("mcp_servers", raw)
                    if os.name != "nt":
                        self.assertEqual(stat.S_IMODE(home.stat().st_mode), 0o700)
                        self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o600)
                    root = {"approval_policy": "never", "model_provider": "phuket_harness"}
                    if effective:
                        root["model_reasoning_effort"] = effective
                    provider = {"name": "Phuket Harness", "base_url": base, "env_key": "OPENAI_API_KEY", "wire_api": wire}
                    if wire == "responses":
                        provider["supports_websockets"] = True
                    if sys.version_info >= (3, 11):
                        import tomllib
                        self.assertEqual(tomllib.loads(raw), {**root, "model_providers": {"phuket_harness": provider}})
                    else:  # Python 3.10 has no stdlib TOML parser.
                        lines = [f'{k} = {json.dumps(v, ensure_ascii=False)}' for k, v in root.items()]
                        lines.append("[model_providers.phuket_harness]")
                        lines.extend(f'{k} = {json.dumps(v, ensure_ascii=False)}' for k, v in provider.items())
                        self.assertEqual([line for line in raw.splitlines() if line], lines)
                    self.assertEqual((env["OPENAI_API_KEY"], env["OPENAI_BASE_URL"]), (OTHER, base))
                    sandbox = "danger-full-access" if os.name == "nt" else "workspace-write"
                    self.assertEqual(argv, cmd + ["exec", "--skip-git-repo-check", "--sandbox", sandbox, "-m", "repo-model", "-"])
                    self.assertNotIn("stdin", kw)
                    return real_run(argv, **kw)

                with patch.dict(os.environ, CODEX_HOME=str(user_home)), patch.object(h, "_executable", return_value=cmd), patch.object(subprocess, "run", side_effect=launch):
                    result = self.tool("run_agent", agent_id=FRONT, task=task, **({"reasoning_effort": agent_effort} if agent_effort else {}))
                    self.assertEqual(os.environ["CODEX_HOME"], str(user_home))
                self.assertEqual(result["final_response"].strip(), hashlib.sha256(task.encode()).hexdigest())
                self.assertFalse(homes[-1].exists())
                self.assertEqual(user_config.read_bytes(), original)

    def test_codex_omits_websockets_for_incompatible_group_name_or_selected_model(self):
        for group, name, model in (("DeepSeek-1017", "Relay", "gpt-x"), ("Relay", "GROK", "gpt-x"),
                                   ("Relay", "Compatible", "deepseek-v4.1-flash")):
            with self.subTest(group=group, name=name, model=model):
                p = {**profile(), "group_name": group, "name": name}
                self.configure([agent(FRONT, harness_type="codex", profile_id="review", model=model)], profiles=[p])
                turn = h._prepare(h.HarnessPeerBus(), FRONT, "Inspect the contract.")
                env = {}
                with patch.object(h, "_executable", return_value=[sys.executable]), \
                        h._cli_invocation(turn, turn.bus.profiles["review"], "inspect", env):
                    raw = (Path(env["CODEX_HOME"]) / "config.toml").read_text(encoding="utf-8")
                    self.assertIn('wire_api = "responses"', raw)
                    self.assertNotIn("supports_websockets", raw)

    def test_codex_refuses_credential_url_and_cleans_home_on_timeout(self):
        preset = agent(FRONT, harness_type="codex", profile_id="review", allow_peer_messaging=False)
        self.configure([preset], profiles=[{**profile(), "base_url": "https://offline.invalid/" + OTHER}], enable_conflict_board=False)
        with patch.object(h, "_executable", return_value=[sys.executable]), patch.object(tempfile, "TemporaryDirectory") as tmp, patch.object(subprocess, "run") as run:
            with self.assertRaisesRegex(ValueError, "base URL cannot contain a credential"):
                h.harness_run_agent(agent_id=FRONT, task="Inspect.")
            tmp.assert_not_called()
            run.assert_not_called()
        self.configure([preset], profiles=[profile()], enable_conflict_board=False)
        homes = []

        def timeout(argv, **kw):
            home = Path(kw["env"]["CODEX_HOME"])
            self.assertTrue((home / "config.toml").is_file())
            homes.append(home)
            raise subprocess.TimeoutExpired(argv, kw["timeout"])

        with patch.object(h, "_executable", return_value=[sys.executable]), patch.object(subprocess, "run", side_effect=timeout):
            with self.assertRaisesRegex(ValueError, "External CLI timed out"):
                h.harness_run_agent(agent_id=FRONT, task="Inspect.")
        self.assertFalse(homes[0].exists())
        self.assert_clean_storage()

    def test_dsh_headless_stdin_overlay_and_transport(self):
        base = "https://offline.invalid/gateway"
        task = '审查输出 "quoted" & %PATH%\n--profile bogus\n' + "0123456789" * 4000
        parent = dict(os.environ)
        cases = [
            ("anthropic-messages", "/v1/messages/", "Claude", "claude-x", "anthropic-messages", "", "readonly", "none"),
            ("anthropic-messages", "/v1/", "Claude", "claude-x", "anthropic-messages", "", "edit", "low"),
            ("gemini-native", "/v1beta/", "Google", "gemini-x", "google-generative-ai", "/v1beta", "edit", None),
            ("openai-chat", "", "Chat", "chat-x", "openai-completions", "/v1", "readonly", "high"),
            ("openai-responses", "/v1/", "KIMI group", "model-x", "openai-completions", "/v1", "edit", None),
            ("openai-responses", "", "Other", "DeepSeek-x", "openai-completions", "/v1", "edit", "high"),
            ("openai-responses", "/v1", "Other", "gpt-x", "openai-responses", "/v1", "edit", "none"),
        ]
        for protocol, suffix, group, model, api, normalized, mode, effort in cases:
            with self.subTest(protocol=protocol, model=model, mode=mode):
                p = {**profile(), "protocol": protocol, "base_url": base + suffix, "group_name": group, "name": "Test provider", "model": model}
                self.configure([agent(FRONT, harness_type="deepseek-harness", profile_id="review", mode=mode,
                                      extra_args=["--verbose"], **({"reasoning_effort": effort} if effort else {}))], profiles=[p])
                patches = []
                def dispatch(argv, **kw):
                    path = Path(argv[4])
                    patches.append(path)
                    self.assertEqual(argv, [sys.executable, "--profile", "headless", "--patch", str(path), "--permission-mode",
                                            "read-only" if mode == "readonly" else "workspace-write", "--approval-policy", "never", "--verbose", "-"])
                    self.assertFalse(kw["shell"])
                    self.assertNotIn("stdin", kw)
                    self.assertEqual(kw["encoding"], "utf-8")
                    self.assertTrue(kw["input"].endswith("[TASK]\n" + task))
                    self.assertNotIn(task, str(argv))
                    env = kw["env"]
                    self.assertEqual((env["PHUKET_HARNESS_DSH_API_KEY"], env["DEEPSEEK_API_KEY"], env["DEEPSEEK_BASE_URL"]),
                                     (OTHER, OTHER, base + normalized))
                    raw = path.read_text(encoding="utf-8")
                    self.assert_private(raw)
                    self.assert_private(argv)
                    self.assertNotIn(task[:20], raw)
                    if os.name != "nt":
                        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                    provider_id = "phuket-harness-runtime"
                    effective_effort = effort or p["reasoning_effort"]
                    self.assertEqual(json.loads(raw), [
                        {"id": "llm-pi-ai", "name": "@deepseek-ai/dsh-llm-pi-ai", "config": {"providers": {provider_id: {
                            "displayName": "Test provider", "apiKeyEnv": "PHUKET_HARNESS_DSH_API_KEY", "api": api,
                            "baseURL": base + normalized, "models": [{"id": model, "name": model, "input": ["text", "image"]}]}}}},
                        {"id": "agent-default-model", "name": "@deepseek-ai/dsh-agent-default-model", "config": {"provider": provider_id,
                            "model": model, **({"reasoningEffort": effective_effort} if effective_effort != "none" else {})}},
                    ])
                    return subprocess.CompletedProcess(argv, 0, "Checked " + OTHER, "")
                with patch.object(h, "_executable", return_value=[sys.executable]), patch.object(subprocess, "run", side_effect=dispatch):
                    result = self.tool("run_agent", agent_id=FRONT, task=task)
                self.assertEqual(result["final_response"], "Checked [REDACTED]")
                self.assertEqual(len(patches), 1)
                self.assertFalse(patches[0].exists())
                self.assertEqual(dict(os.environ), parent)

    def test_dsh_protected_args_rejected_and_patch_removed_on_failure(self):
        self.configure([agent(FRONT, harness_type="deepseek-harness", profile_id="review")], profiles=[profile()])
        args = dict(agent_id=FRONT, task="Inspect the contract.")
        with patch.object(subprocess, "run", side_effect=AssertionError("must reject before launch")):
            for extra in (["--profile", "other"], ["--approval-policy=always"], ["--verbose", "--permission-mode", "all"],
                          ["--patch=other.yaml"], ["-p", "other"], ["--"], ["-"], ["other-profile"]):
                with self.subTest(extra=extra), self.assertRaisesRegex(ValueError, "dsh extra_args"):
                    h.harness_run_agent(**args, extra_args=extra)

        paths = []
        def timeout(argv, **kw):
            path = Path(argv[4])
            self.assertTrue(path.is_file())
            paths.append(path)
            raise subprocess.TimeoutExpired(argv, kw["timeout"])
        with patch.object(h, "_executable", return_value=[sys.executable]), patch.object(subprocess, "run", side_effect=timeout):
            w = self.tool("spawn_agent", team_id="dsh-failure", **args)
            report = h.harness_wait_agent(w["worker_id"], timeout_seconds=10)
        self.assertEqual(report["status"], "failed")
        self.assertIn("timed out", report["error"])
        self.assertEqual(len(paths), 1)
        self.assertFalse(paths[0].exists())
        saved = json.loads(Path(w["worker_file"]).read_bytes())
        self.assertEqual((saved["source"], saved["team_id"], saved["agent_id"], saved["harness_type"]),
                         ("harness", "dsh-failure", FRONT, "deepseek-harness"))
        self.assertIsNone(saved["usage"], "Do not invent token counts for a text-only CLI.")
        self.assert_clean_storage()

    def test_unconfigured_endpoint_allows_board_and_discovery_but_not_external_execution(self):
        self.configure()
        with patch.object(astra, "DEFAULT_BASE_URL", ""), patch.object(subprocess, "run") as run:
            self.assertIn("default", {p["id"] for p in self.tool("list_agents")["profiles"]})
            self.assertEqual(self.tool("board_status")["watch_categories"], [])
            for runtime in ("astra-native", "codex", "gemini-cli"):
                with self.subTest(runtime=runtime):
                    text, error = h.handle_tool_call("harness_run_agent", dict(agent_id=FRONT, task="Inspect.", harness_type=runtime))
                    self.assertTrue(error)
                    self.assertIn("ASTRA_BASE_URL", text)
            run.assert_not_called()

    def test_external_argv_env_prompt_redaction_all_adapters(self):
        os.environ.update(OPENAI_API_KEY="another-host-secret", ANTHROPIC_BASE_URL="https://wrong.invalid",
                          ASTRA_PROFILES_JSON=json.dumps({"profiles": [profile("unused", "opaque-other-profile")]}))
        original_env = dict(os.environ)
        for runtime in ("codex", "claude-code", "gemini-cli", "deepseek-harness", "opencode"):
            with self.subTest(runtime=runtime):
                self.configure([agent(FRONT, workspace=str(self.front), mode="readonly", harness_type=runtime, profile_id="review",
                                      model="selected-model", extra_args=["--fixture", "a & b"], custom_prompt="Verify health endpoint contracts."), agent(BACK)],
                               profiles=[{**profile(), "protocol": "anthropic-messages" if runtime == "claude-code" else "openai-responses"}])
                def run(argv, **kw):
                    env = kw["env"]
                    keyvars, urlvar = h._KEY_ENV[runtime]
                    self.assertFalse(kw["shell"])
                    self.assertEqual(kw["cwd"], str(self.front))
                    self.assertEqual(argv[0], sys.executable)
                    for keyvar in keyvars:
                        self.assertEqual(env[keyvar], OTHER)
                    if urlvar:
                        self.assertEqual(env[urlvar], "https://offline.invalid/review" + ("/v1" if runtime == "deepseek-harness" else ""))
                    if runtime == "gemini-cli":
                        self.assertEqual(env["GOOGLE_GEMINI_BASE_URL"], "https://offline.invalid/review")
                    for k in ("ASTRA_API_KEY", "ASTRA_PROFILES_FILE", "ASTRA_PROFILES_JSON", "HARNESS_CONFIG_FILE"):
                        self.assertNotIn(k, env)
                    self.assertNotIn(KEY, str(env))
                    self.assertNotIn("opaque-other-profile", str(env))
                    self.assertNotIn("another-host-secret", str(env))
                    self.assertNotIn("wrong.invalid", str(env))
                    self.assertEqual(env["PHUKET_HARNESS_AGENT_ID"], FRONT)
                    self.assertEqual(env["PHUKET_HARNESS_TEAM_ID"], "release")
                    self.assertEqual(Path(env["PHUKET_HARNESS_BUS_DIR"]), self.data / "bus" / "release")
                    self.assertEqual(Path(env["PHUKET_HARNESS_SCRIPT"]), h.SCRIPT)
                    prompt = kw["input"] if runtime in ("deepseek-harness", "codex") else next(v for v in argv if "[TASK]" in v)
                    self.assertIn("Review `GET /health` & verify", prompt)
                    self.assertIn("PRE-START UPPER-TIER ALIGNMENT", prompt.partition("[TASK]")[0])
                    self.assertIn("immediate upper tier, 主代理（Coordinator）", prompt.partition("[TASK]")[0])
                    for snippet in (h.STRICT_ANTI_CHATTER_PROMPT, h.DISPATCH_ONLY_PROMPT, h.WORKLOG_PROMPT, h.BOARD_PROMPT,
                                    "Peer Roster", FRONT, BACK, "Verify health endpoint contracts.", "--board-list", "--board-claim", "--board-release",
                                    "--peer-list", "--peer-send", "--peer-read", "--bus-dir", "--expect-reply", "--reply-to"):
                        self.assertIn(snippet, prompt)
                    self.assertNotIn(KEY, prompt)
                    self.assertIn("a & b", argv)
                    if runtime == "codex":
                        self.assertEqual(argv[1:5], ["exec", "--skip-git-repo-check", "--sandbox", "read-only"])
                        self.assertEqual(argv[-3:], ["-m", "selected-model", "-"])
                        self.assertNotIn("--full-auto", argv)
                        self.assertNotIn(prompt, argv)
                    elif runtime == "claude-code":
                        self.assertEqual(argv[1:5], ["-p", prompt, "--output-format", "text"])
                        self.assertEqual(argv[argv.index("--model") + 1], "selected-model")
                    elif runtime == "deepseek-harness":
                        self.assertEqual(argv[1:4], ["--profile", "headless", "--patch"])
                        self.assertEqual(argv[-1], "-")
                        self.assertNotIn(prompt, argv)
                    else:
                        self.assertEqual(argv[1:3], ["-p" if runtime == "gemini-cli" else "run", prompt])
                    return subprocess.CompletedProcess(argv, 0, "CLI output " + OTHER, "stderr " + KEY + " opaque-other-profile sk-abcdef123456789")
                with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", side_effect=run):
                    result = self.tool("run_agent", agent_id=FRONT, task="Review `GET /health` & verify " + KEY, team_id="release")
                self.assert_private(result)
                self.assertNotIn("opaque-other-profile", result["stderr"])
                self.assertNotIn("sk-abcdef", result["stderr"])
                self.assertIn("CLI output [REDACTED]", result["final_response"])
                self.assertEqual(original_env, dict(os.environ))
        self.assert_clean_storage()

    def test_cli_bridge_under_real_child_env_with_native_wake_and_identity_binding(self):
        self.configure([agent(FRONT, harness_type="codex", profile_id="review"), agent(BACK, workspace=str(self.back))],
                       default_profile=profile("default", EMBEDDED), profiles=[profile()])
        real_run = subprocess.run
        def dispatch(argv, *, env, **kwargs):
            self.assertEqual(argv[1:5], ["exec", "--skip-git-repo-check", "--sandbox",
                                         "danger-full-access" if os.name == "nt" else "workspace-write"])
            self.assertEqual(argv[-3:], ["-m", "repo-model", "-"])
            self.assertNotIn("--full-auto", argv)
            directory = env["PHUKET_HARNESS_BUS_DIR"]
            def bridge(*args):
                return real_run([sys.executable, "-I", "-S", "-B", "-u", str(h.SCRIPT), *args, "--bus-dir", directory],
                                env=env, cwd=self.front, timeout=15, text=True, capture_output=True)
            rows = bridge("--peer-list")
            self.assertEqual(rows.returncode, 0, rows.stderr)
            self.assertEqual({p["agent_id"] for p in json.loads(rows.stdout)["peers"]}, {FRONT, BACK})
            impersonation = bridge("--peer-read", "--agent", BACK)
            self.assertNotEqual(impersonation.returncode, 0)
            self.assertIn("mismatch", impersonation.stderr)
            query = bridge("--peer-send", "--from", FRONT, "--to", BACK, "--kind", "contract_query", "--expect-reply",
                           "--subject", "Item schema", "--body", QUESTION + " " + OTHER)
            self.assertEqual(query.returncode, 0, query.stderr)
            self.assertEqual(json.loads(query.stdout)["answer"], ANSWER)
            self.assert_private(query.stdout)
            received = bridge("--peer-read", "--agent", FRONT, "--mark-read")
            self.assertEqual(json.loads(received.stdout)["messages"][0]["body"], ANSWER)
            return subprocess.CompletedProcess(argv, 0, ANSWER, "")
        with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", side_effect=dispatch), \
                patch.object(astra, "call_subagent_api", return_value=output(ANSWER)) as upstream:
            result = self.tool("run_agent", agent_id=FRONT, task="Check the response contract.")
        self.assertEqual(result["final_response"], ANSWER)
        self.assertEqual(upstream.call_args.kwargs["api_key"], EMBEDDED)
        self.assert_clean_storage()

    def test_cli_dispatch_failures_do_not_echo_keys(self):
        self.configure([agent(FRONT, harness_type="codex", allow_peer_messaging=False)], enable_conflict_board=False)
        with patch.object(shutil, "which", return_value=None):
            with self.assertRaisesRegex(ValueError, "not found"):
                h.harness_run_agent(agent_id=FRONT, task="run")
        def fail(argv, **kw):
            self.assertNotIn("--peer-send", kw["input"])
            self.assertNotIn("PHUKET_HARNESS_PEER_PORT", kw["env"])
            return subprocess.CompletedProcess(argv, 7, KEY, "Failure: " + KEY)
        with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", side_effect=fail):
            text, error = h.handle_tool_call("harness_run_agent", {"agent_id": FRONT, "task": "run"})
            self.assertTrue(error)
            self.assertEqual(json.loads(text)["exit_code"], 7)
            self.assert_private(text)

    def test_external_shared_owned_paths_scope_is_injected(self):
        paths = ["src/gpu", "tests/gpu/*.py"]
        for runtime in ("codex", "claude-code", "deepseek-harness"):
            with self.subTest(runtime=runtime):
                self.configure([agent(FRONT, harness_type=runtime, workspace_mode="shared", owned_paths=paths, profile_id="review")],
                               profiles=[{**profile(), "protocol": "anthropic-messages" if runtime == "claude-code" else "openai-chat"}])
                with patch.object(h, "_executable", return_value=[sys.executable]), patch.object(subprocess, "run",
                        return_value=subprocess.CompletedProcess([], 0, "Checked scope.", "")) as cli:
                    self.tool("run_agent", agent_id=FRONT, task="Verify the shared GPU code.")
                argv = cli.call_args.args[0]
                prompt = cli.call_args.kwargs.get("input") or next(s for s in argv if "[TASK]" in s)
                self.assertIn("OWNED PATHS SCOPE", prompt)
                self.assertIn(h.astra.dump(paths), prompt)
                self.assertIn("outside owned_paths are read-only", prompt)

    def test_cli_peer_commands_cross_process_budget_and_read_state(self):
        self.configure(profiles=[profile()], max_peer_messages_per_turn=8, max_messages_per_pair=2)
        directory = self.data / "bus" / "docs"
        def cli(*args, **kw):
            return self.cli(*args, "--bus-dir", directory, **kw)
        listed = cli("--peer-list")
        self.assertEqual({r["agent_id"] for r in listed["peers"]}, {FRONT, BACK, QA})
        def writer(i):
            return cli("--peer-send", "--from", FRONT, "--to", BACK, "--kind", "handoff", "--subject", f"Path {i} " + OTHER,
                       "--body", "contracts/item.py now defines Item.owner. " + KEY, check=False)
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            procs = list(pool.map(writer, range(6)))
        self.assertEqual(sum(p.returncode == 0 for p in procs), 2, [(p.stdout, p.stderr) for p in procs])
        for failed in (p for p in procs if p.returncode):
            self.assertIn("Per-pair", failed.stderr)
        seen = cli("--peer-read", "--agent", BACK)["messages"]
        self.assertEqual(len({m["id"] for m in seen}), 2)
        self.assertEqual(seen, cli("--peer-read", "--agent", BACK, "--mark-read")["messages"])
        self.assertFalse(cli("--peer-read", "--agent", BACK)["messages"])
        self.assertFalse(cli("--peer-read", "--agent", QA)["messages"])
        self.assertEqual(len((directory / "messages.jsonl").read_bytes().splitlines()), 2)
        self.assert_clean_storage()
        p = cli("--peer-send", "--from", "coordinator", "--to", FRONT, "--kind", "handoff", "--subject", "Host", "--body", ANSWER, check=False)
        self.assertNotEqual(p.returncode, 0, "Only the host MCP tool may send from coordinator")

    def test_offline_board_cli_fifo_reserved_holder_and_release_proof(self):
        self.configure(default_conflict_resources=[BUILD])
        directory = self.data / "bus" / "fifo"
        def board(action, aid=None, *extra, check=True):
            return self.cli("--board-" + action, "--bus-dir", directory, *(["--agent", aid] if aid else []),
                            *(["--resource", "npm-build"] if action != "list" else []), *extra, check=check)
        self.assertEqual(board("list")["potential_conflicts"], [BUILD])
        claim = ("--summary", "npm run build")
        done = ("--outcome", "Build finished.")
        first = board("claim", BACK, *claim)
        self.assertEqual(first["status"], "CLAIMED")
        self.assertEqual(board("claim", BACK, *claim), {"status": "ALREADY_CLAIMED", "resource": "npm-build", "notice_id": first["notice_id"]})
        self.assertEqual(board("claim", FRONT, *claim)["queue_position"], 1)
        self.assertEqual(board("claim", QA, *claim)["queue_position"], 2)
        self.assertIn("--outcome", board("release", BACK, check=False).stderr)
        self.assertIn("--outcome", board("release", BACK, "--outcome", " ", check=False).stderr)
        wrong = board("release", FRONT, *done, check=False)
        self.assertNotEqual(wrong.returncode, 0)
        self.assertEqual(json.loads(wrong.stdout)["status"], "REJECTED_NOT_HELD")
        self.assertEqual(board("release", BACK, *done)["notified_next_agent"], FRONT)
        self.assertEqual(board("list", FRONT)["ready_for_me"], ["npm-build"])
        self.assertEqual(board("claim", QA, *claim)["held_by"], FRONT)
        # Even a direct native command may not jump a reservation. The third waiter retains its place.
        denied = h.HarnessPeerBus("fifo").board.before_command(QA, "NPM RUN BUILD")
        self.assertEqual((denied["status"], denied["held_by"], denied["queue_position"]), ("CONFLICT_QUEUED", FRONT, 1))
        self.assertEqual(board("claim", FRONT, *claim)["status"], "CLAIMED")
        self.assertEqual(board("release", FRONT, *done)["notified_next_agent"], QA)
        self.assertEqual(board("claim", QA, *claim)["status"], "CLAIMED")
        self.assertIsNone(board("release", QA, *done)["notified_next_agent"])

    def test_offline_watch_helper_merges_explicit_names_without_writing_policy(self):
        self.configure()
        root = h.HarnessPeerBus("cli-watch")
        root.board.set_catalog([], watch_categories=["cat-b"])
        claim = dict(resource="npm-build", command_summary="npm run build")
        for cat, aid in (("cat-b", BACK), ("cat-c", QA), ("cat-d", FRONT)):
            h.HarnessPeerBus("cli-watch", category=cat).board.tool("board_claim", aid, claim)
        def listed(*extra, **kwargs):
            return self.cli("--board-list", "--bus-dir", root.directory, *extra, **kwargs)
        self.assertEqual([n["category"] for n in listed()["cross_category_notices"]], ["cat-b"])
        for view in (listed("--watch-categories", "cat-c,cat-b"),
                     listed(env={**os.environ, "PHUKET_HARNESS_WATCH_CATEGORIES": '["cat-c"]'})):
            self.assertEqual(view["watch_categories"], ["cat-b"])
            self.assertEqual(view["effective_watch_categories"], ["cat-b", "cat-c"])
            self.assertEqual([n["category"] for n in view["cross_category_notices"]], ["cat-b", "cat-c"])
        denied = self.cli("--board-claim", "--bus-dir", root.directory, "--agent", FRONT, "--resource", "npm-build",
                          "--summary", "npm run build", "--watch-categories", "cat-c", "cat-d")
        self.assertEqual(denied["held_category"], "cat-b")
        invalid = listed("--watch-categories", "../cat-c", check=False)
        self.assertNotEqual(invalid.returncode, 0)
        self.assertIn("watch_categories", invalid.stderr)
        self.assertEqual(root.board.status()["watch_categories"], ["cat-b"])

    def test_authenticated_board_cli_works_without_peer_messaging(self):
        self.configure([agent(FRONT, harness_type="codex", allow_peer_messaging=False), agent(BACK)], profiles=[profile()])
        real_run = subprocess.run
        def run(argv, *, env, **kw):
            self.assertEqual(env["PHUKET_HARNESS_CATEGORY"], "desktop-ui")
            self.assertEqual(json.loads(env["PHUKET_HARNESS_WATCH_CATEGORIES"]), ["android-gpu"])
            prompt = kw["input"]
            self.assertIn("vite build", prompt)
            self.assertIn("--board-release", prompt)
            self.assertIn("--category desktop-ui", prompt)
            self.assertNotIn("--peer-read", prompt)
            def cli(*args):
                return real_run([sys.executable, "-I", "-S", "-B", "-u", str(h.SCRIPT), "--bus-dir", env["PHUKET_HARNESS_BUS_DIR"], *args],
                                env=env, cwd=self.front, capture_output=True, text=True, timeout=10)
            listed = json.loads(cli("--board-list", "--watch-categories", "android-gpu").stdout)
            self.assertEqual(listed["potential_conflicts"], [BUILD])
            self.assertEqual(listed["watch_categories"], ["android-gpu"])
            self.assertIn("watch_categories", cli("--board-list", "--watch-categories", "not-approved").stderr)
            self.assertIn("mismatch", cli("--board-list", "--category", "android-gpu").stderr)
            self.assertIn("mismatch", cli("--board-claim", "--agent", BACK, "--resource", "npm-build", "--summary", "npm run build").stderr)
            result = cli("--board-claim", "--agent", FRONT, "--resource", "npm-build", "--summary", "npm run build " + OTHER)
            self.assertEqual(json.loads(result.stdout)["status"], "CLAIMED", result.stderr)
            self.assertIn("--outcome", cli("--board-release", "--agent", FRONT, "--resource", "npm-build").stderr)
            result = cli("--board-release", "--category", "desktop-ui", "--agent", FRONT, "--resource", "npm-build", "--outcome", "Passed " + env["PHUKET_HARNESS_PEER_TOKEN"])
            self.assertEqual(json.loads(result.stdout)["status"], "RELEASED", result.stderr)
            return subprocess.CompletedProcess(argv, 0, "Build verified.", "")
        with patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", side_effect=run):
            self.tool("run_agent", category="desktop-ui", agent_id=FRONT, task="Verify build.", conflict_resources=[BUILD],
                      watch_categories=["android-gpu", "desktop-ui"])
        self.assertEqual(self.tool("board_status", category="desktop-ui")["recent_events"][-1]["outcome"], "Passed [REDACTED]")
        self.assertFalse(self.tool("board_status")["recent_events"])
        self.assert_clean_storage()

    def test_offline_cli_uses_explicit_bus_dir_and_saved_policy(self):
        self.configure(max_peer_messages_per_turn=1)
        bus = h.HarnessPeerBus("handover")
        env = {k: v for k, v in os.environ.items() if k not in ("HARNESS_CONFIG_FILE", "PLUGIN_DATA")}
        env["HARNESS_CONFIG_FILE"] = str(self.root / "absent.json")
        self.assertEqual(len(self.cli("--peer-list", "--bus-dir", bus.directory, env=env)["peers"]), 3)
        args = ["--peer-send", "--bus-dir", bus.directory, "--from", FRONT, "--to", BACK, "--kind", "handoff",
                "--subject", "Contract", "--body", ANSWER]
        self.assertEqual(self.cli(*args, env=env)["message"]["from_agent"], FRONT)
        self.assertIn("Per-turn", self.cli(*args, env=env, check=False).stderr)

    def test_recognizable_secrets_labels_and_embedded_short_key(self):
        secrets = ["sk-x", "ccs-aabbccdd", "rt_abcdefghijklmnop", "AIza0123456789ab", "eyJxxx.yyy.zzz", "ghp_abcdefghijkl", "tiny"]
        r = h.Redactor(extra_keys=("tiny",))
        value = json.dumps({"api_key": "unregistered123", "message": " ".join(secrets) + " prefix-tinysuffix"})
        result = json.loads(r.text(value))
        self.assertEqual(result["api_key"], "[REDACTED]")
        self.assertFalse(any(k in result["message"] for k in secrets))

    def test_harness_usage_snapshots_preserve_session_totals_and_isolate_worker_tokens(self):
        self.configure([agent(FRONT, profile_id="review")], profiles=[profile()])
        dispatch = dict(team_id="usage-team", agent_id=FRONT, session_id="resume-accounting", task="Check the contract.")
        tags = dict(source="harness", team_id="usage-team", agent_id=FRONT, harness_type="astra-native")
        def metered(response, n):
            return {**response, "usage": {"input_tokens": 10 * n, "input_tokens_details": {"cached_tokens": n},
                    "output_tokens": 4 * n, "output_tokens_details": {"reasoning_tokens": 2 * n}}}
        def counts(n):
            return dict(input_tokens=10 * n, cached_tokens=n, output_tokens=4 * n, reasoning_tokens=2 * n)
        def check_session(path, turns, n):
            saved = json.loads(path.read_bytes())
            self.assertEqual({k: saved[k] for k in tags}, tags)
            self.assertEqual(saved["session_id"], path.stem)
            self.assertEqual(saved["turns"], turns)
            self.assertEqual({k: saved["total_" + k] for k in counts(n)}, counts(n))
        with patch.object(astra, "call_subagent_api", return_value=metered(output("First check complete."), 1)):
            self.tool("run_agent", **dispatch)
        session_file, = (self.data / "sessions").glob("*.json")
        check_session(session_file, 1, 1)
        # Restore from disk and charge the next two steps to this worker, not the previous turn.
        with patch.object(astra, "SESSIONS", {}), patch.object(astra, "call_subagent_api", side_effect=[
                metered(call("list_dir", path="."), 2), metered(output("Second check complete."), 3)]):
            spawned = self.tool("spawn_agent", **dispatch)
            self.assertEqual(self.tool("wait_agent", worker_id=spawned["worker_id"], timeout_seconds=10)["status"], "completed")
        worker = json.loads(Path(spawned["worker_file"]).read_bytes())
        self.assertEqual({k: worker[k] for k in tags}, tags)
        self.assertEqual((worker["profile"], worker["model"], worker["api_format"], worker["steps_used"]),
                         ("review", "repo-model", "openai-responses", 2))
        self.assertGreaterEqual(worker["finished_at"], worker["started_at"])
        self.assertGreaterEqual(worker["elapsed_s"], 0)
        self.assertEqual({k: worker["usage"][k] for k in counts(5)}, counts(5))
        self.assertEqual(worker["usage"], worker["result"]["usage"])
        check_session(session_file, 2, 6)
        with patch.object(astra, "call_subagent_api", side_effect=[metered(call("list_dir", path="."), 4), RuntimeError("provider failed")]):
            failed = self.tool("spawn_agent", **dispatch)
            self.assertEqual(h.harness_wait_agent(failed["worker_id"], 10)["status"], "failed")
        partial = json.loads(Path(failed["worker_file"]).read_bytes())
        self.assertEqual(partial["usage"], counts(4))
        check_session(session_file, 3, 10)
        self.assert_clean_storage()

    def test_worker_file_watcher_real_subprocess_status_and_failed_report(self):
        self.configure(profiles=[profile()])
        started, finish = threading.Event(), threading.Event()
        def upstream(**kwargs):
            started.set()
            self.assertTrue(finish.wait(10))
            return output("Verified the UI contract " + OTHER)
        with patch.object(astra, "call_subagent_api", side_effect=upstream):
            w = self.tool("spawn_agent", agent_id=FRONT, task="Worker brief.", team_id="ship")
            try:
                self.assertTrue(started.wait(6))
                self.assertEqual((w["agent_id"], w["role_name"], w["harness_type"], w["workspace"], w["team_id"]),
                                 (FRONT, "Frontend Ui Dev", "astra-native", str(self.front), "ship"))
                self.assertEqual(Path(w["worker_file"]).parent, self.data / "workers")
                self.assertIn("--wait-worker", w["watch_command"])
                self.assertEqual(self.tool("agent_status", worker_id=w["worker_id"])["status"], "running")
                with self.assertRaises(h.AgentBusy):
                    h.harness_run_agent(agent_id=FRONT, task="Cannot overlap", team_id="ship")
                with subprocess.Popen([*w["watch_argv"], "--poll-interval", "0.05"], cwd=self.root, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) as watcher:
                    finish.set()
                    stdout, stderr = watcher.communicate(timeout=15)
                    self.assertEqual(watcher.returncode, 0, stderr)
                    report = json.loads(stdout)
            finally:
                finish.set()
                h.harness_wait_agent(w["worker_id"], 10)
        self.assertEqual(report["status"], "completed")
        self.assertEqual(report["result"]["final_response"], "Verified the UI contract [REDACTED]")
        self.assertEqual(self.tool("agent_status")["workers"][0]["worker_id"], w["worker_id"])
        with patch.object(astra, "call_subagent_api", side_effect=ValueError("provider failed " + OTHER)):
            failed = self.tool("spawn_agent", agent_id=BACK, task="Check the schema.")
            self.assertEqual(h.harness_wait_agent(failed["worker_id"], 10)["status"], "failed")
        multi = self.cli("--wait-worker", w["worker_id"], failed["worker_id"], check=False)
        self.assertEqual(multi.returncode, 1)
        self.assertEqual([r["status"] for r in json.loads(multi.stdout)["workers"]], ["completed", "failed"])
        self.assert_private(multi.stdout + multi.stderr)
        self.assert_clean_storage()

    def test_catalog_seed_update_replace_validation_and_dispatch_registration(self):
        self.configure(default_conflict_resources=[DB], profiles=[profile()])
        self.assertEqual(self.tool("board_status")["potential_conflicts"], [DB])
        edited = {**DB, "description": "New description " + OTHER}
        self.tool("set_conflict_catalog", conflicts=[BUILD, edited])
        catalog = self.tool("board_status")["potential_conflicts"]
        self.assertEqual(catalog, [{**DB, "description": "New description [REDACTED]"}, BUILD])
        bad = [None, {}, [None]]
        bad.extend([{**DB, "resource": r}] for r in ("Npm", "x", "../x", "a" * 65, OTHER))
        bad += [[{**DB, "description": s}] for s in ("", "d" * 201, 15)]
        bad += [[{**DB, "match_keywords": k}] for k in ("build", [None], ["x"], ["x" * 81], ["valid"] * 13)]
        for conflicts in bad:
            with self.subTest(conflicts=conflicts):
                text, failed = h.handle_tool_call("harness_set_conflict_catalog", {"conflicts": conflicts, "replace": True})
                self.assertTrue(failed)
                self.assert_private(text)
        self.assertEqual(self.tool("board_status")["potential_conflicts"], catalog)
        self.assertEqual(self.tool("board_status", team_id="separate")["potential_conflicts"], [DB])
        self.assertEqual(self.tool("set_conflict_catalog", conflicts=[], replace=True)["potential_conflicts"], [])
        # Later roster sync/config reload must not resurrect a removed item. Both dispatch paths merge their resources.
        with patch.object(astra, "call_subagent_api", return_value=output("Verified.")) as api:
            self.tool("run_agent", agent_id=FRONT, task="Verify catalog.", conflict_resources=[BUILD])
            self.assertIn("vite build", api.call_args.kwargs["input_items"][0]["content"])
            w = self.tool("spawn_agent", agent_id=BACK, task="Check migrations.", conflict_resources=[DB])
            self.assertEqual(h.harness_wait_agent(w["worker_id"], 10)["status"], "completed")
        self.assertEqual(self.tool("board_status")["potential_conflicts"], [BUILD, DB])
        self.assert_clean_storage()

    def test_worker_exit_and_provider_crash_release_and_notify_the_waiter(self):
        self.configure(profiles=[profile()])
        for crash in (False, True):
            team = "crash" if crash else "normal-exit"
            bus = h.HarnessPeerBus(team)
            args = dict(resource="service:verify", command_summary="verify shared service")
            def upstream(input_items, **kw):
                if not any(i.get("type") == "function_call" for i in input_items):
                    return call("board_claim", **args)
                if crash and not any(i.get("name") == "write_file" for i in input_items):
                    return call("write_file", path="partial.txt", content="partial")
                self.assertEqual(bus.board.tool("board_claim", FRONT, args)["status"], "CONFLICT_QUEUED")
                if crash:
                    raise RuntimeError("Provider stopped " + OTHER)
                return output("Finished with a notice still held.")
            with self.subTest(crash=crash), patch.object(astra, "call_subagent_api", side_effect=upstream):
                w = self.tool("spawn_agent", agent_id=BACK, team_id=team, task="Verify service.")
                report = h.harness_wait_agent(w["worker_id"], 10)
                self.assertEqual(report["status"], "failed" if crash else "completed", report)
                board = self.tool("board_status", team_id=team)
                self.assertFalse(board["active_notices"])
                self.assertEqual(board["pending_turns"][args["resource"]]["agent_id"], FRONT)
                self.assertIn("[BOARD TURN READY]", board["pending_turns"][args["resource"]]["notification"])
                events = board["recent_events"]
                self.assertEqual((events[-2]["reason"], events[-1]["event"]), ("agent_exited", "turn_notified"))
                entry, = self.tool("read_worklogs", team_id=team, agent_id=BACK)["entries"]
                self.assertEqual(entry["status"], report["status"])
                if crash:
                    self.assertEqual(entry["how_implemented"], "Provider stopped [REDACTED]")
                    self.assertEqual(entry["files_changed"], [str(self.back / "partial.txt")])
            # Reopen the bus: the addressed notification survives the holder and is delivered without a peer message.
            waiter = h._prepare(h.HarnessPeerBus(team), FRONT, "Resume verification.")
            self.assertIn("[BOARD TURN READY]", waiter.inbox())
            self.assertFalse(waiter.inbox())
            self.assertEqual(waiter.agent_tool("board_claim", args)["status"], "CLAIMED")
        self.assert_clean_storage()

    def test_board_reaps_a_process_that_died_without_turn_finally(self):
        self.configure()
        script = """import sys, os
sys.path.insert(0, sys.argv[1])
import harness_mcp_server as h
b = h.HarnessPeerBus('dead-owner')
a = {'resource':'shared:check', 'command_summary':'check the shared output'}
b.claim(sys.argv[2], sys.argv[4], 'killed-turn')
b.board.tool('board_claim', sys.argv[2], a)
b.board.tool('board_claim', sys.argv[3], a)
os._exit(17)
"""
        proc = subprocess.run([sys.executable, "-I", "-S", "-B", "-c", script, str(h.SCRIPT.parent), BACK, FRONT, str(self.back)],
                              cwd=self.root, capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 17, proc.stderr)
        board = self.tool("board_status", team_id="dead-owner")
        self.assertFalse(board["active_notices"])
        self.assertEqual(board["pending_turns"]["shared:check"]["agent_id"], FRONT)
        self.assertEqual(board["recent_events"][-2]["reason"], "agent_exited")

    def test_native_board_fifo_interception_and_reactive_turn_ready(self):
        # A harmless echo exercises the actual executor. Neither cancelled command may reach the shell.
        self.configure([agent(BACK, model="holder-model", workspace=str(self.back)), agent(FRONT, model="waiter-model", allow_peer_messaging=False)])
        self.tool("set_conflict_catalog", conflicts=[BUILD])
        held, independent_done, released = (threading.Event() for _ in range(3))
        steps = {"holder-model": 0, "waiter-model": 0}
        def claim():
            return call("board_claim", resource="npm-build", command_summary="npm run build")
        def release():
            return call("board_release", resource="npm-build", outcome="build passed")
        def upstream(input_items, model, **kw):
            steps[model] += 1
            step = steps[model]
            last = next((json.loads(i["output"]) for i in reversed(input_items) if i.get("type") == "function_call_output"), {})
            if model == "holder-model":
                if step == 1:
                    return call("run_command", command="npm run build")
                if step == 2:
                    self.assertEqual(last["status"], "CLAIM_REQUIRED")
                    self.assertIn("board_claim", last["error"])
                    return claim()
                if step == 3:
                    self.assertEqual(last["status"], "CLAIMED")
                    self.assertTrue(last["notice_id"].startswith("ntc_"))
                    held.set()
                    return release()
                if step == 4:
                    self.assertEqual(last["status"], "REJECTED_NOT_EXECUTED")
                    self.assertIn("AFTER executing", last["error"])
                    self.assertTrue(independent_done.wait(10), "Waiter did not complete its independent task")
                    return call("run_command", command="echo npm run build")
                if step == 5:
                    self.assertEqual(last["exit_code"], 0)
                    self.assertTrue(self.tool("board_status")["active_notices"]["npm-build"]["executed"])
                    return release()
                self.assertEqual(last, {"status": "RELEASED", "resource": "npm-build", "notified_next_agent": FRONT})
                self.assertEqual(self.tool("board_status")["pending_turns"]["npm-build"]["agent_id"], FRONT)
                released.set()
                return output("Build verified.")
            if step == 1:
                return claim()
            if step in (2, 3):
                self.assertEqual((last["status"], last["queue_position"], last["held_by"], last["holder_command"]),
                                 ("CONFLICT_QUEUED", 1, BACK, "npm run build"))
                self.assertIn("Execution CANCELLED", last["instruction"])
                if step == 2:
                    return call("run_command", command="npm run build")
                self.assertIn("switch to other independent work", last["error"])
                self.assertEqual(len(self.tool("board_status")["queues"]["npm-build"]), 1)
                return call("write_file", path="independent.txt", content="work continued")
            if step == 4:
                self.assertTrue(last["ok"])
                self.assertFalse(self.tool("board_status")["active_notices"]["npm-build"]["executed"])
                independent_done.set()
                self.assertTrue(released.wait(10), "Holder did not release")
                return call("board_list")
            if step == 5:
                self.assertEqual(last["ready_for_me"], ["npm-build"])
                self.assertTrue(input_items[-1]["content"].startswith("[BOARD TURN READY]"))
                self.assertIn("npm-build", input_items[-1]["content"])
                return claim()
            if step == 6:
                self.assertEqual(last["status"], "CLAIMED")
                return call("run_command", command="echo VITE BUILD")
            if step == 7:
                self.assertEqual(last["exit_code"], 0)
                return release()
            self.assertEqual(last, {"status": "RELEASED", "resource": "npm-build", "notified_next_agent": None})
            return output("Verified UI build after my turn.")

        with patch.object(astra, "call_subagent_api", side_effect=upstream):
            worker = self.tool("spawn_agent", agent_id=BACK, task="Verify the build.")
            try:
                self.assertTrue(held.wait(10), "Holder did not claim")
                report = self.tool("run_agent", agent_id=FRONT, task="Verify the UI build.")
            finally:
                independent_done.set()
                released.set()
                holder = h.harness_wait_agent(worker["worker_id"], 10)
        self.assertEqual(holder["status"], "completed", holder)
        self.assertEqual([c["command"] for c in holder["result"]["commands_run"]], ["echo npm run build"])
        self.assertEqual([c["command"] for c in report["commands_run"]], ["echo VITE BUILD"])
        self.assertEqual((self.front / "independent.txt").read_text(), "work continued")
        board = self.tool("board_status")
        self.assertFalse(board["active_notices"] or board["pending_turns"] or board["queues"]["npm-build"])
        self.assertEqual([e["event"] for e in board["recent_events"]],
                         ["catalog_updated", "claimed", "conflict_queued", "conflict_queued", "released", "turn_notified", "claimed", "released"])

    def test_worklogs_native_evidence_fallback_and_strict_single_agent_reads(self):
        self.configure(profiles=[profile()])
        how = "Switched Item.owner in schema.py to an id; verified the contract."
        with patch.object(astra, "call_subagent_api", side_effect=[call("write_file", path="schema.py", content="OWNER = int"),
                call("run_command", command="echo verify-schema"), output("Overview\n## Implementation Record\n" + how + " " + OTHER),
                output("No structured block. " + KEY + "x" * 6000), output("BACK-only detail")]) as upstream:
            self.tool("run_agent", agent_id=FRONT, task="Implement schema. " + KEY)
            self.tool("run_agent", agent_id=FRONT, task="Check schema.")
            self.tool("run_agent", agent_id=BACK, task="Review API.")
            self.assertEqual(upstream.call_count, 5, "Worklogs must not make a summarizer call.")
        logs = self.data / "bus/default/worklogs"
        other = logs / (BACK + ".jsonl")
        other.write_text("invalid JSON in another agent's log\n", encoding="utf-8")
        with patch.object(h, "_jsonl_lines", wraps=h._jsonl_lines) as opens:
            result = self.tool("read_worklogs", agent_id=FRONT)
            opens.assert_called_once_with(logs / (FRONT + ".jsonl"))
        self.assertEqual(result["total_rounds"], 2)
        first, second = result["entries"]
        self.assertEqual(set(first), {"id", "round_number", "agent_id", "role_name", "harness_type", "workspace", "model",
                                      "task_summary", "how_implemented", "files_changed", "commands_run", "status", "created_at"})
        self.assertRegex(first["id"], r"^wl_[0-9a-f]{12}$")
        self.assertEqual(first["round_number"], 1)
        self.assertEqual(first["how_implemented"], how + " [REDACTED]")
        self.assertEqual(first["files_changed"], [str(self.front / "schema.py")])
        self.assertEqual(first["commands_run"], [{"command": "echo verify-schema", "exit_code": 0}])
        self.assertTrue(first["model"])
        self.assertTrue(all(r["agent_id"] == FRONT and r["status"] == "completed" for r in (first, second)))
        self.assertEqual(second["round_number"], 2)
        self.assertTrue(second["how_implemented"].startswith("No structured block. [REDACTED]"))
        self.assertLess(len(second["how_implemented"]), 6000)
        self.assertEqual(self.tool("read_worklogs", agent_id=FRONT, limit=1), {**result, "entries": [second]})
        self.assertEqual(self.tool("read_worklogs", agent_id=FRONT, team_id="other")["total_rounds"], 0)
        for value in (None, "", "all", "*", FRONT + "," + BACK, "backend-*", "front?nd", "[abc]", [FRONT], "../" + BACK):
            for args in ([{}, {"agent_id": None}] if value is None else [{"agent_id": value}]):
                with self.subTest(args=args):
                    text, error = h.handle_tool_call("harness_read_worklogs", args)
                    self.assertTrue(error)
                    self.assertEqual(json.loads(text)["error"], "harness_read_worklogs only reads ONE agent at a time; pass a single agent_id.")
        for limit in (0, 51, True, "2"):
            self.assertTrue(h.handle_tool_call("harness_read_worklogs", {"agent_id": FRONT, "limit": limit})[1])
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE((logs / (FRONT + ".jsonl")).stat().st_mode), 0o600)
        self.assert_private(result)
        self.assert_clean_storage()

    def test_worklog_leaf_symlink_cannot_read_or_replace_another_agents_log(self):
        self.configure()
        with patch.object(astra, "call_subagent_api", return_value=output("Backend-only record.")):
            self.tool("run_agent", agent_id=BACK, task="Review schema.")
        logs = self.data / "bus/default/worklogs"
        original, alias = logs / (BACK + ".jsonl"), logs / (FRONT + ".jsonl")
        before = original.read_bytes()
        try:
            alias.symlink_to(original)
        except OSError:
            self.skipTest("OS does not permit creating leaf symlinks")
        with patch.object(astra, "call_subagent_api", return_value=output("UI record.")):
            for tool, args in (("harness_read_worklogs", {"agent_id": FRONT}), ("harness_run_agent", {"agent_id": FRONT, "task": "Review UI."})):
                text, error = h.handle_tool_call(tool, args)
                self.assertTrue(error)
                self.assertIn("symlink", text)
                self.assertNotIn("Backend-only", text)
        self.assertEqual(original.read_bytes(), before)
        self.assertTrue(alias.is_symlink())

    def test_failed_atomic_worklog_append_preserves_previous_round_and_releases_notice(self):
        self.configure()
        with patch.object(astra, "call_subagent_api", return_value=output("First completed round.")):
            self.tool("run_agent", agent_id=FRONT, task="Round one.")
        path = self.data / "bus/default/worklogs" / (FRONT + ".jsonl")
        before = path.read_bytes()
        replace = os.replace
        def fail_worklog(src, dst):
            if Path(dst) == path:
                raise OSError("Simulated disk full")
            return replace(src, dst)
        with patch.object(os, "replace", side_effect=fail_worklog), patch.object(astra, "call_subagent_api", side_effect=[
                call("board_claim", resource="artifact", command_summary="verify the artifact"), output("Uncommitted log.")]):
            text, error = h.handle_tool_call("harness_run_agent", {"agent_id": FRONT, "task": "Round two."})
            self.assertTrue(error)
            self.assertIn("Simulated disk full", text)
        self.assertEqual(path.read_bytes(), before)
        self.assertFalse(list(path.parent.glob("*.tmp")))
        self.assertFalse(self.tool("board_status")["active_notices"])
        with patch.object(astra, "call_subagent_api", return_value=output("New committed round.")):
            self.tool("run_agent", agent_id=FRONT, task="Retry round two.")
        self.assertEqual([e["round_number"] for e in self.tool("read_worklogs", agent_id=FRONT)["entries"]], [1, 2])

    def test_worklog_external_record_after_long_transcript_and_failed_round(self):
        disabled = "opaque-credential-not-selectable"
        self.configure([agent(FRONT, harness_type="codex")], profiles=[profile(), {**profile("disabled", disabled), "enabled": False}])
        fields = dict(how_implemented="Validated Item.owner in render() with " + KEY,
                      files_changed=["ui.ts", "sk-hidden", disabled, 'password="two word value"'],
                      commands_run=[{"command": "test-item " + OTHER, "exit_code": 2}])
        text = "transcript..." * 3000 + "\n## 本轮实现记录\n```json\n" + json.dumps(fields) + "\n```\n"
        with patch.object(astra, "call_subagent_api", side_effect=AssertionError("No LLM call")), \
             patch.object(shutil, "which", return_value=sys.executable), patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 2, text, KEY)):
            w = self.tool("spawn_agent", agent_id=FRONT, task="Review UI.")
            self.assertEqual(h.harness_wait_agent(w["worker_id"], 10)["status"], "failed")
        entry, = self.tool("read_worklogs", agent_id=FRONT)["entries"]
        self.assertEqual(entry["status"], "failed")
        self.assertEqual(entry["harness_type"], "codex")
        self.assertEqual(entry["how_implemented"], "Validated Item.owner in render() with [REDACTED]")
        self.assertEqual(entry["files_changed"], ["ui.ts", "[REDACTED]", "[REDACTED]", 'password="[REDACTED]"'])
        self.assertEqual(entry["commands_run"], [{"command": "test-item [REDACTED]", "exit_code": 2}])
        self.assert_clean_storage()

    def test_category_validation_and_steward_opt_in(self):
        self.configure()
        cfg = h.load_config()
        self.assertFalse(cfg.enable_category_steward)
        self.assertFalse(cfg.cross_category_board_conflict)
        self.assertEqual((cfg.steward_profile_id, cfg.steward_model, cfg.steward_runtime), ("", "", ""))
        for key, bad in (("enable_category_steward", 1), ("cross_category_board_conflict", "false"),
                         ("steward_runtime", "not-a-runtime"), ("steward_model", 4), ("steward_profile_id", [])):
            with self.subTest(key=key), self.assertRaises(ValueError):
                h._parse_config({key: bad})
        for cat in ("ab", "a1", "android-gpu", "a" * 48):
            self.assertEqual(h.validate_category(cat), cat)
        for cat in (None, ""):
            self.assertEqual(h.validate_category(cat), "")
        for cat in ("a", "a" * 49, "Cat-a", "cat--a", "cat-a-", "../cat", "cat\\a", "cat-a\n", 0, False, " cat-a"):
            with self.subTest(cat=cat), self.assertRaisesRegex(ValueError, "category"):
                h.HarnessPeerBus(category=cat)
        for dispatch in (h.harness_run_agent, h.harness_spawn_agent):
            with self.assertRaisesRegex(ValueError, "non-empty category"):
                dispatch(agent_id="steward-cat-a", is_steward=True, task="Review category work.")
        with patch.object(astra, "call_subagent_api", return_value=output("Completed the UI review.")) as api:
            self.tool("run_agent", category="cat-a", agent_id=FRONT, task="Review the UI.")
        self.assertFalse({t["name"] for t in api.call_args.kwargs["tools"]} & h.STEWARD_TOOLS.keys())
        self.assertNotIn("MANDATORY ESCALATION RULE", api.call_args.kwargs["input_items"][0]["content"])
        self.assertFalse((self.data / "bus/default/categories/cat-a/steward_feed.jsonl").exists())
        self.assertEqual(self.tool("list_agents")["stewards"], {})

    def test_category_boards_isolated_by_default_and_opt_in_arbitration(self):
        claim = dict(resource="npm-build", command_summary="npm run build")
        for cross in (False, True):
            with self.subTest(cross=cross):
                self.configure(cross_category_board_conflict=cross)
                team = "cross" if cross else "isolated"
                first, second = (h.HarnessPeerBus(team, category=cat) for cat in ("cat-a", "cat-b"))
                self.tool("set_conflict_catalog", team_id=team, category="cat-a", conflicts=[BUILD])
                self.tool("set_conflict_catalog", team_id=team, category="cat-b", conflicts=[DB])
                self.assertEqual(first.board.tool("board_claim", FRONT, claim)["status"], "CLAIMED")
                root = h.HarnessPeerBus(team)
                self.assertEqual(root.board.tool("board_claim", QA, claim)["status"], "CLAIMED")
                sibling_file = first.directory / "categories/cat-a/board.json"
                original = sibling_file.read_bytes()
                with patch.object(h, "_read_bus_json", wraps=h._read_bus_json) as reads:
                    # The alias belongs only to the sibling catalog and is not the posted summary.
                    view = second.board.tool("board_list", BACK, {})
                    self.assertEqual(view["watch_categories"], [])
                    self.assertEqual(view["effective_watch_categories"], ["cat-a"] if cross else [])
                    self.assertEqual([n["category"] for n in view["cross_category_notices"]], ["cat-a"] if cross else [])
                    intercepted = second.board.before_command(BACK, "echo VITE BUILD")
                    result = second.board.tool("board_claim", BACK, claim)
                    opened = [c.args[0] for c in reads.call_args_list]
                    self.assertEqual(sibling_file in opened, cross)
                    self.assertNotIn(root.directory / "board.json", opened)
                self.assertEqual(sibling_file.read_bytes(), original, "Sibling queues are never mutated by a claim.")
                if cross:
                    self.assertEqual(intercepted["status"], "CONFLICT_QUEUED")
                    self.assertEqual((result["status"], result["held_category"], result["held_by"]), ("CONFLICT_QUEUED", "cat-a", FRONT))
                    self.assertFalse(second.board.status()["active_notices"])
                    first.board.tool("board_release", FRONT, dict(resource="npm-build", outcome="Finished."), cli=True)
                    self.assertEqual(second.board.tool("board_claim", BACK, claim)["status"], "CLAIMED")
                else:
                    self.assertIsNone(intercepted)
                    self.assertEqual(result["status"], "CLAIMED")
                self.assertEqual(self.tool("board_status", team_id=team, category="cat-b")["potential_conflicts"], [DB])
                self.assertEqual(self.tool("board_status", team_id=team)["active_notices"]["npm-build"]["holder_agent"], QA)
                self.assertEqual(self.tool("board_status", team_id=team, category="cat-b")["active_notices"]["npm-build"]["holder_agent"], BACK)

    def test_scoped_watch_reads_only_named_board_and_keeps_fifo_local(self):
        self.configure(cross_category_board_conflict=False)
        a, b, c = (h.HarnessPeerBus("scoped", category=name) for name in ("cat-a", "cat-b", "cat-c"))
        claim = dict(resource="npm-build", command_summary="npm run build")
        b.board.set_catalog([BUILD], watch_categories=["cat-c"])  # A's watch must not follow B's watch.
        b.board.tool("board_claim", BACK, claim)
        c.board.tool("board_claim", QA, claim)
        self.tool("set_conflict_catalog", team_id="scoped", category="cat-a", conflicts=[], watch_categories=["cat-b"])
        def listing():
            return a.board.tool("board_list", FRONT, {})
        # Fail if any board check enumerates directories or opens the unmentioned cat-c (even for stale-holder cleanup).
        c.claim(QA, self.back, "stale-test")
        c_file = c.scope.directory() / "board.json"
        b_file = b.scope.directory() / "board.json"
        c_before, b_before = c_file.read_bytes(), b_file.read_bytes()
        with patch.object(a, "category_stores_locked", side_effect=AssertionError("unscoped directory scan")), \
                patch.object(astra, "_owner_alive", return_value=False), patch.object(h, "_read_bus_json", wraps=h._read_bus_json) as reads:
            view = listing()
            self.assertEqual(view["watch_categories"], ["cat-b"])
            self.assertEqual([(n["category"], n["holder_agent"], n["resource"]) for n in view["cross_category_notices"]],
                             [("cat-b", BACK, "npm-build")])
            self.assertFalse(view["active_notices"])
            for denial in (a.board.tool("board_claim", FRONT, claim), a.board.before_command(FRONT, "echo VITE BUILD"),
                           a.board.tool("board_claim", FRONT, dict(resource="alias-build", command_summary="vite build"))):
                self.assertEqual((denial["status"], denial["held_category"], denial["held_by"], denial["held_resource"]),
                                 ("CONFLICT_QUEUED", "cat-b", BACK, "npm-build"))
            self.assertEqual(a.board.tool("board_claim", QA, claim)["queue_position"], 2)
            self.assertEqual(b_file.read_bytes(), b_before)
            done = dict(resource="npm-build", outcome="Build finished.")
            self.assertIsNone(b.board.tool("board_release", BACK, done, cli=True)["notified_next_agent"])
            self.assertFalse(listing()["cross_category_notices"])
            self.assertEqual(a.board.tool("board_claim", QA, claim)["held_by"], FRONT)
            # cat-c still holds npm-build. It cannot prevent the local FIFO head from proceeding.
            self.assertEqual(a.board.tool("board_claim", FRONT, claim)["status"], "CLAIMED")
            self.assertEqual(a.board.tool("board_release", FRONT, done, cli=True)["notified_next_agent"], QA)
            self.assertNotIn(c_file, [call.args[0] for call in reads.call_args_list])
        self.assertEqual(c_file.read_bytes(), c_before)
        self.assertEqual(c.board.status()["active_notices"]["npm-build"]["holder_agent"], QA)

    def test_watch_added_mid_turn_never_requeues_incumbent_or_reserved_waiter(self):
        self.configure()
        a, b = (h.HarnessPeerBus("mid-turn", category=cat).board for cat in ("cat-a", "cat-b"))
        claim = dict(resource="npm-build", command_summary="npm run build")
        done = dict(resource="npm-build", outcome="Completed before the watch changed.")
        a.tool("board_claim", FRONT, claim)
        a.tool("board_claim", QA, claim)
        b.tool("board_claim", BACK, claim)
        a.set_catalog([], watch_categories=["cat-b"])
        self.assertEqual(a.before_command(FRONT, "npm run build")["held_category"], "cat-b")
        self.assertEqual([q["agent_id"] for q in a.status()["queues"]["npm-build"]], [QA])
        self.assertEqual(a.tool("board_release", FRONT, done, cli=True)["notified_next_agent"], QA)
        self.assertEqual(a.tool("board_claim", QA, claim)["held_by"], BACK)
        self.assertFalse(a.status()["queues"]["npm-build"])
        b.tool("board_release", BACK, done, cli=True)
        self.assertEqual(a.tool("board_claim", QA, claim)["status"], "CLAIMED")
        self.assertIsNone(a.tool("board_release", QA, done, cli=True)["notified_next_agent"])

    def test_watch_policy_persistence_validation_and_dispatch_merge(self):
        self.configure()
        team = "policies"
        local = dict(team_id=team, category="cat-a")
        def policy(**kw):
            return self.tool("set_conflict_catalog", **local, conflicts=[], **kw)["watch_categories"]
        stored = self.data / "bus" / team / "categories/cat-a/board.json"
        self.assertEqual(policy(watch_categories=["cat-b", "cat-a", "cat-b", "cat-d"]), ["cat-b", "cat-d"])
        self.assertEqual(policy(replace=True), ["cat-b", "cat-d"])  # Omission never changes a watch.
        with patch.object(astra, "call_subagent_api", return_value=output("Verified.")):
            dispatch = dict(**local, agent_id=FRONT, task="Inspect contracts.")
            self.tool("run_agent", **dispatch, watch_categories=["cat-a", "cat-d", "cat-e"])
            w = self.tool("spawn_agent", **dispatch, watch_categories=["cat-f", "cat-b"])
            self.assertEqual(self.tool("wait_agent", worker_id=w["worker_id"], timeout_seconds=10)["status"], "completed")
        expected = ["cat-b", "cat-d", "cat-e", "cat-f"]
        snapshot = self.tool("board_status", **local)
        self.assertEqual(snapshot, json.loads(stored.read_bytes()))
        self.assertEqual(snapshot["watch_categories"], expected)
        self.assertEqual(h.HarnessPeerBus(**local).board.tool("board_list", FRONT, {})["watch_categories"], expected)
        before = stored.read_bytes()
        bad_inputs = ("cat-b", None, [""], [None], ["../cat-b"], ["Cat-b"], ["cat-b\n"], ["cat--b"], ["a" * 49], ["cat-b"] * 17, [KEY])
        for name, args in (("run_agent", dispatch), ("spawn_agent", dispatch), ("set_conflict_catalog", dict(**local, conflicts=[DB]))):
            for bad in bad_inputs:
                with self.subTest(name=name, bad=bad):
                    result, error = h.handle_tool_call("harness_" + name, {**args, "watch_categories": bad})
                    self.assertTrue(error)
                    self.assertIn("watch_categories", result)
                    self.assert_private(result)
            self.assertEqual(stored.read_bytes(), before)
        with self.assertRaisesRegex(ValueError, "16"):
            h.harness_run_agent(**dispatch, watch_categories=[f"cat-{n}" for n in range(16)])
        self.assertEqual(policy(watch_categories=[]), [])
        root = self.tool("set_conflict_catalog", team_id=team, conflicts=[], watch_categories=["cat-a", "cat-a"])
        self.assertEqual(root["watch_categories"], ["cat-a"])
        root_file = self.data / "bus" / team / "board.json"
        self.assertEqual(self.tool("board_status", team_id=team), json.loads(root_file.read_bytes()))
        self.assertEqual(self.tool("board_status", **local)["watch_categories"], [])

    def test_pre_start_alignment_targets_immediate_upper_tier_in_native_prompt(self):
        self.configure(enable_category_steward=True)
        def prompt(aid=FRONT, **kw):
            with patch.object(astra, "call_subagent_api", return_value=output("Inspected.")) as api:
                self.tool("run_agent", agent_id=aid, task="Inspect the contract.", category="cat-a", **kw)
            text = api.call_args.kwargs["input_items"][0]["content"]
            self.assertEqual(text.count("PRE-START UPPER-TIER ALIGNMENT"), 1)
            alignment = next(line for line in text.splitlines() if "PRE-START UPPER-TIER ALIGNMENT" in line)
            self.assertIn("Read the relevant files first", alignment)
            self.assertIn("no greetings, acknowledgements or status pings", alignment)
            return alignment
        self.assertIn("immediate upper tier, 主代理（Coordinator）", prompt())  # No lead is registered yet.
        lead = prompt("renderer-lead", is_steward=True)
        for term in ("immediate upper tier, 主代理（Coordinator）", "Before greenlighting risky changes", "watch_categories", "cross-category contracts"):
            self.assertIn(term, lead)
        worker = prompt()
        for term in ("immediate upper tier, this category's 分区总管（Zone Lead） (renderer-lead)", "interface contract",
                     "boundary, conflict resource", "BEFORE editing code or running mutating commands"):
            self.assertIn(term, worker)
        self.assertNotIn("主代理", worker)
        self.configure(enable_category_steward=False, strict_anti_chatter=False)
        # The opt-in blocker route may still exist, but pre-start alignment with the feature off is with the coordinator.
        self.assertIn("immediate upper tier, 主代理（Coordinator）", prompt())

    def test_hybrid_categories_route_alignment_and_blockers_without_changing_board_scope(self):
        self.configure(enable_category_steward=True)
        lead = "complex-reviewer"
        team = "mixed-tiers"
        complex_zone = dict(team_id=team, category="complex-zone")
        quick_zone = dict(team_id=team, category="quick-zone")
        with patch.object(astra, "call_subagent_api", return_value=output("Reviewed.")):
            self.tool("run_agent", **complex_zone, agent_id=lead, is_steward=True, task="Review schema changes.", conflict_resources=[DB])
        with patch.object(astra, "call_subagent_api", side_effect=[call("send_peer_message", to_agent=lead, kind="blocker",
                subject="Schema owner", body=QUESTION), output("Escalated the schema decision.")]) as api:
            self.tool("run_agent", **complex_zone, agent_id=BACK, task="Check the schema contract.")
        prompt = api.call_args.kwargs["input_items"][0]["content"]
        self.assertIn("3-tier category", prompt)
        self.assertIn(f"immediate upper tier, this category's 分区总管（Zone Lead） ({lead})", prompt)
        self.assertIn(f'send_peer_message(to_agent="{lead}", kind="blocker"', prompt)
        msg, = self.tool("list_bus", **complex_zone)["messages"]
        self.assertEqual((msg["from_agent"], msg["to_agent"], msg["kind"]), (BACK, lead, "blocker"))

        question = "Blocked on ui/schema.json: which owner ID should the component accept?"
        with patch.object(astra, "call_subagent_api", return_value=output(question)) as api:
            w = self.tool("spawn_agent", **quick_zone, agent_id=FRONT, task="Check the UI contract.",
                          conflict_resources=[BUILD], watch_categories=["complex-zone"])
            result = self.tool("wait_agent", worker_id=w["worker_id"], timeout_seconds=10)["result"]
        self.assertEqual(result["final_response"], question)  # Direct worker delivery to the coordinator.
        prompt = api.call_args.kwargs["input_items"][0]["content"]
        self.assertIn("多代理编排（phuket-harness）", prompt)
        self.assertIn("2-tier category", prompt)
        self.assertIn("immediate upper tier, 主代理（Coordinator）", prompt)
        self.assertIn("report blockers directly to 主代理（Coordinator） in your final delivery report", prompt)
        self.assertNotIn(f'send_peer_message(to_agent="{lead}"', prompt)
        with self.assertRaisesRegex(ValueError, "2-tier.*directly to 主代理"):
            h.HarnessPeerBus(**quick_zone).send(from_agent=FRONT, to_agent=lead, kind="blocker", subject="Wrong route", body=question)
        self.assertEqual(self.tool("list_bus", **complex_zone)["messages"], [msg])
        self.assertEqual(self.tool("list_agents", team_id=team)["stewards"], {"complex-zone": lead})

        claim = dict(resource=DB["resource"], command_summary="migrate fixtures")
        complex_board = h.HarnessPeerBus(**complex_zone).board
        self.assertEqual(complex_board.tool("board_claim", BACK, claim)["status"], "CLAIMED")
        quick_board = h.HarnessPeerBus(**quick_zone).board
        view = quick_board.tool("board_list", FRONT, {})
        self.assertEqual((view["potential_conflicts"], view["watch_categories"], view["active_notices"]), ([BUILD], ["complex-zone"], {}))
        conflict = quick_board.tool("board_claim", FRONT, claim)
        self.assertEqual((conflict["status"], conflict["held_category"], conflict["held_by"]), ("CONFLICT_QUEUED", "complex-zone", BACK))
        sibling = self.tool("board_status", **complex_zone)
        self.assertEqual((sibling["potential_conflicts"], sibling["watch_categories"], sibling["queues"]), ([DB], [], {}))

    def test_category_steward_receives_worker_brief_before_execution_and_delivery_after(self):
        cat, steward = "cat-a", "steward-cat-a"
        self.configure([agent(FRONT, workspace=str(self.front), harness_type="astra-native", owned_paths=["shader.py"],
                              profile_id="review", custom_prompt="Review instructions: " + OTHER)],
                       profiles=[profile()], default_runtime="codex", steward_runtime="astra-native", steward_profile_id="review",
                       steward_model="steward-model", enable_category_steward=True, auto_record_worklog=False)
        directory = self.data / "bus/default/categories" / cat
        path = directory / "steward_feed.jsonl"
        def entries():
            return [json.loads(line) for line in path.read_bytes().splitlines()]
        steps = iter([call("write_file", path="shader.py", content="FRAME = 1"), call("run_command", command="echo verify-frame"),
                      output("## Implementation Record\nValidated shader.py frame count. " + KEY)])
        def worker(input_items, tools, **kw):
            brief, = entries()  # Already committed, not just included in the returned report.
            self.assert_private(brief)
            self.assertEqual(brief["kind"], "dispatch_brief")
            self.assertEqual(brief["payload"], dict(agent_id=FRONT, role_name="Frontend Ui Dev", responsibility="Maintain the " + FRONT + " contract.",
                model="repo-model", harness_type="astra-native", workspace=str(self.front), owned_paths=["shader.py"],
                task="Check the frame count. [REDACTED]", custom_prompt="Review instructions: [REDACTED]"))
            self.assertNotIn("steward_read_feed", {t["name"] for t in tools})
            self.assertIn("MANDATORY ESCALATION RULE", input_items[0]["content"])
            return next(steps)
        with patch.object(astra, "call_subagent_api", side_effect=worker):
            w = self.tool("spawn_agent", category=cat, agent_id=FRONT, task="Check the frame count. " + KEY)
            self.assertEqual(self.tool("wait_agent", worker_id=w["worker_id"], timeout_seconds=10)["status"], "completed")
        brief, delivery = entries()
        self.assertEqual(delivery["kind"], "delivery_report")
        self.assertEqual(delivery["payload"], dict(status="completed", error="", how_implemented="Validated shader.py frame count. [REDACTED]",
            files_changed=[str(self.front / "shader.py")], commands_run=[{"command": "echo verify-frame", "exit_code": 0}]))
        self.assertFalse((self.data / "bus/default/worklogs").exists(), "Feed forwarding does not depend on worklog recording.")
        with patch.object(astra, "call_subagent_api", return_value=output("Sibling-only result")):
            self.tool("run_agent", category="cat-b", agent_id=FRONT, task="Sibling-only prompt")
        state = directory / "steward_read_state.json"
        view = self.tool("list_bus", category=cat)
        self.assertEqual(view["steward_feed"], [brief, delivery])
        self.assertFalse(state.exists(), "Coordinator inspection must not consume the feed.")
        def review(input_items, tools, model, **kw):
            self.assertEqual(model, "steward-model")
            self.assertIn("分区总管（Zone Lead） and board custodian for cat-a", input_items[0]["content"])
            self.assertTrue({"board_claim", "send_peer_message", "steward_read_feed", "board_set_catalog", "board_force_release"} <= {t["name"] for t in tools})
            self.assertNotIn("Sibling-only", str(input_items))
            last = input_items[-1]
            if last.get("type") == "function_call_output":
                self.assertEqual(json.loads(last["output"])["entries"], [delivery])
                return output("Frame count verified.")
            block = last["content"].split("[分区总管（Zone Lead） FEED]\n")[1]
            self.assertEqual([json.loads(line)["id"] for line in block.splitlines()], [brief["id"], delivery["id"]])
            self.assertIn("Review instructions: [REDACTED]", block)
            self.assertIn("Validated shader.py", block)
            return call("steward_read_feed", kind="delivery_report", agent_id=FRONT, limit=1)
        dispatch = dict(agent_id=steward, category=cat, task="Review the worker's evidence.")
        with patch.object(astra, "call_subagent_api", side_effect=review):
            result = self.tool("run_agent", **dispatch, is_steward=True)
        self.assertEqual((result["profile"], result["harness_type"]), ("review", "astra-native"))
        self.assertEqual(json.loads(state.read_bytes())[steward], delivery["id"])
        meta = json.loads((directory / "meta.json").read_bytes())
        self.assertEqual((meta["category"], meta["steward_agent_id"]), (cat, steward))
        catalog = self.tool("list_agents", category=cat)
        self.assertEqual(catalog["stewards"], {cat: steward})
        self.assertIn("分区总管（Zone Lead） first", catalog["steward_policy"]["guidance"])
        row, = catalog["active_peers"]
        self.assertEqual((row["agent_id"], row["category"], row["is_steward"], row["role_name"]), (steward, cat, True, "分区总管（Zone Lead）"))
        with patch.object(astra, "call_subagent_api", return_value=output("Nothing new.")) as api:
            self.tool("run_agent", **dispatch, session_id="fresh-context")
            self.assertNotIn("[分区总管（Zone Lead） FEED]", str(api.call_args.kwargs["input_items"]))
        self.assertEqual(entries(), [brief, delivery], "Reviewing a feed must not recursively forward the Zone Lead's own turn.")
        self.assert_clean_storage()

    def test_category_blocker_wakes_registered_steward_and_delivers_consolidated_digest(self):
        steward, cat = "steward-cat-a", "cat-a"
        self.configure([agent(FRONT, model="shader-worker")], profiles=[profile()], steward_model="steward-model", steward_profile_id="review")
        # Explicit registration is sufficient, even with the global feature off.
        with patch.object(astra, "call_subagent_api", return_value=output("Ready to review the renderer.")):
            self.tool("run_agent", category=cat, agent_id=steward, is_steward=True, task="Take custody of the renderer board.")
        with patch.object(astra, "call_subagent_api", return_value=output("Baseline: the input is binding 7.")):
            self.tool("run_agent", category=cat, agent_id=FRONT, task="Identify the original binding.")
            self.tool("run_agent", category=cat, agent_id=steward, task="Review the baseline before the next task.")
        digest = "Impact: frame cannot compile. Evidence: gpu/shader.py:31, E17. Resolution: restore the missing input binding."
        message = dict(to_agent=steward, kind="blocker", subject="Missing frame binding", body="gpu/shader.py:31 fails with E17 on the input binding. " + OTHER,
                       expect_reply=True)
        observed = []
        def upstream(model, input_items, **kw):
            observed.append(model)
            if model == "steward-model":
                self.assertIn("structured resolution or escalation for the coordinator", str(input_items))
                history, block = input_items[-1]["content"].split("[分区总管（Zone Lead） FEED]\n")
                self.assertIn("[分区总管（Zone Lead） HISTORY: previously reviewed]", history)
                self.assertIn("Baseline: the input is binding 7.", history)
                self.assertNotIn("binding 7", block)
                self.assertEqual([json.loads(line)["kind"] for line in block.splitlines()], ["dispatch_brief", "blocker_escalation"])
                self.assertIn("Check the renderer contract.", block)
                self.assertIn("gpu/shader.py:31", block)
                self.assert_private(block)
                return output(digest)
            self.assertIn('send_peer_message(to_agent="steward-cat-a", kind="blocker"', input_items[0]["content"])
            previous = [i for i in input_items if i.get("type") == "function_call_output"]
            if not previous:
                return call("send_peer_message", **message)
            reply = json.loads(previous[-1]["output"])
            self.assertEqual(reply["answer"], digest, reply)
            self.assertEqual(reply["reply"]["reply_to"], reply["message"]["id"])
            return output("Restored the renderer input binding.")
        with patch.object(astra, "call_subagent_api", side_effect=upstream):
            self.tool("run_agent", category=cat, agent_id=FRONT, task="Check the renderer contract.")
        self.assertEqual(observed, ["shader-worker", "steward-model", "shader-worker"])
        view = self.tool("list_bus", category=cat)
        earlier_brief, earlier_delivery, brief, blocker, summary, delivery = view["steward_feed"]
        self.assertEqual([r["kind"] for r in view["steward_feed"]], ["dispatch_brief", "delivery_report", "dispatch_brief",
                                                                     "blocker_escalation", "steward_digest", "delivery_report"])
        self.assertEqual(summary["payload"], dict(report=digest, blocker_ids=[blocker["id"]], to_agent="coordinator"))
        self.assertEqual([m["to_agent"] for m in view["messages"]], [steward, "coordinator", FRONT])
        self.assertEqual(view["messages"][1]["digest_id"], summary["id"])
        self.assertEqual(view["messages"][1]["body"], digest)
        self.assertEqual(delivery["payload"]["how_implemented"], "Restored the renderer input binding.")
        category, = view["categories"]
        self.assertEqual((category["category"], category["steward_agent_id"], category["active_notice_count"], category["feed_count"], category["blocker_count"]),
                         (cat, steward, 0, 6, 1))
        self.assert_clean_storage()

    def test_category_failed_delivery_keeps_evidence_and_failed_review_keeps_cursor(self):
        self.configure(enable_category_steward=True, profiles=[profile()])
        scope = dict(category="cat-a", team_id="failure")
        with patch.object(astra, "call_subagent_api", side_effect=[call("write_file", path="partial.txt", content="partial"),
                RuntimeError("provider stopped: " + OTHER)]):
            w = self.tool("spawn_agent", **scope, agent_id=FRONT, task="Check the schema. " + KEY + "x" * 5000)
            self.assertEqual(h.harness_wait_agent(w["worker_id"], 10)["status"], "failed")
        brief, delivery = self.tool("list_bus", **scope)["steward_feed"]
        self.assertEqual(delivery["payload"], dict(status="failed", error="provider stopped: [REDACTED]",
            files_changed=[str(self.front / "partial.txt")], commands_run=[], how_implemented="provider stopped: [REDACTED]"))
        directory = self.data / "bus/failure/categories/cat-a"
        lines = (directory / "steward_feed.jsonl").read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 2)
        self.assertTrue(all(len(line) <= 4000 for line in lines))
        self.assertRegex(brief["id"], r"^sf_[0-9a-f]{12}$")
        review = dict(**scope, agent_id="steward-cat-a", is_steward=True, task="Review the failed round.")
        with patch.object(astra, "call_subagent_api", side_effect=RuntimeError("Review interrupted")):
            with self.assertRaisesRegex(RuntimeError, "Review interrupted"):
                h.harness_run_agent(**review)
        state = directory / "steward_read_state.json"
        self.assertFalse(state.exists())
        def retry(input_items, **kwargs):
            block = input_items[-1]["content"]
            self.assertIn(brief["id"], block)
            self.assertIn(delivery["id"], block)
            return output("Partial file confirmed.")
        with patch.object(astra, "call_subagent_api", side_effect=retry):
            self.tool("run_agent", **review)
        self.assertEqual(json.loads(state.read_bytes())[review["agent_id"]], delivery["id"])
        if os.name != "nt":
            for leaf in ("meta.json", "board.json", "steward_feed.jsonl", "steward_read_state.json"):
                self.assertEqual(stat.S_IMODE((directory / leaf).stat().st_mode), 0o600)
        self.assert_clean_storage()

    def test_category_custodian_can_manage_only_its_catalog_and_promotes_local_fifo(self):
        self.configure(profiles=[profile()])
        team, cat, steward = "custody", "cat-a", "steward-cat-a"
        directory = self.data / "bus" / team
        def claim(category, aid):
            return self.cli("--board-claim", "--category", category, "--bus-dir", directory, "--agent", aid,
                            "--resource", "npm-build", "--summary", "npm run build")
        self.assertEqual(claim(cat, FRONT)["status"], "CLAIMED")
        self.assertEqual(claim(cat, BACK)["queue_position"], 1)
        self.assertEqual(claim(cat, QA)["queue_position"], 2)
        self.assertEqual(claim("cat-b", QA)["status"], "CLAIMED")
        sibling = directory / "categories/cat-b/board.json"
        original = sibling.read_bytes()
        with patch.object(astra, "call_subagent_api", side_effect=[call("board_set_catalog", conflicts=[DB], replace=True,
                watch_categories=[cat, "cat-z", "cat-z"]),
                call("board_force_release", resource="npm-build", reason="Confirmed process exit. " + OTHER), output("Released the abandoned notice.")]):
            self.tool("run_agent", team_id=team, category=cat, agent_id=steward, is_steward=True, task="Verify and release the abandoned notice.")
        board = self.tool("board_status", team_id=team, category=cat)
        self.assertEqual(board["potential_conflicts"], [DB])
        self.assertEqual(board["watch_categories"], ["cat-z"])
        self.assertFalse(board["active_notices"])
        self.assertEqual(board["pending_turns"]["npm-build"]["agent_id"], BACK)
        self.assertEqual([q["agent_id"] for q in board["queues"]["npm-build"]], [QA])
        release = next(e for e in board["recent_events"] if e["event"] == "released")
        self.assertEqual((release["steward_agent_id"], release["outcome"]), (steward, "Confirmed process exit. [REDACTED]"))
        self.assertEqual(sibling.read_bytes(), original)
        self.assertEqual(claim(cat, BACK)["status"], "CLAIMED")
        self.assertEqual(self.cli("--board-release", "--bus-dir", directory, "--category", cat, "--agent", BACK,
                                 "--resource", "npm-build", "--outcome", "Build verified.")["notified_next_agent"], QA)
        with self.assertRaisesRegex(ValueError, "Zone Lead.*already registered"):
            h.harness_spawn_agent(team_id=team, category=cat, agent_id="another-steward", is_steward=True, task="Take custody.")
        regular = h._prepare(h.HarnessPeerBus(team, category=cat), FRONT, "Check board access.")
        for tool in ("board_force_release", "board_set_catalog", "steward_read_feed"):
            with self.subTest(tool=tool), self.assertRaisesRegex(ValueError, "registered.*Zone Lead"):
                regular.agent_tool(tool, {})
        self.assert_clean_storage()

    def test_mcp_dispatch_errors_and_active_settings_are_not_tool_args(self):
        self.configure()
        for name, kw in (("harness_run_agent", {"agent_id": FRONT, "task": "run", "base_url": "https://ignored.invalid"}),
                         ("harness_spawn_agent", {"agent_id": FRONT, "task": "run", "api_key": KEY}),
                         ("harness_wait_agent", {"worker_id": "../escape"}), ("harness_agent_status", {"worker_id": "missing"}),
                         ("harness_list_agents", {"team_id": "../private"}), ("harness_send_peer_message", {}), ("read_file", {})):
            msg = {"method": "tools/call", "id": "request-1", "params": {"name": name, "arguments": kw}}
            result = h.handle_mcp_request(msg)["result"]
            self.assertTrue(result["isError"], (name, result))
            self.assert_private(result)
        self.assertEqual(h.handle_mcp_request({"id": 2, "method": "unknown"})["error"]["code"], -32601)
        self.assertIsNone(h.handle_mcp_request({"method": "notifications/initialized"}))


if __name__ == "__main__":
    unittest.main()

