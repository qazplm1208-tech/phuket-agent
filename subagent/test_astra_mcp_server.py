import base64
import concurrent.futures
import hashlib
import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError

import astra_mcp_server as astra


class Response(io.BytesIO):
    def __init__(self, body, mime='application/json'):
        super().__init__(body if isinstance(body, bytes) else json.dumps(body).encode())
        self.headers = {'Content-Type': mime}


class AstraTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve()
        for p in [patch.dict(os.environ, {'PHUKET_SWITCH_USER_HOME': str(self.home), 'PLUGIN_DATA': str(self.home / 'data'), 'ASTRA_API_KEY': 'offline-only'}),
                  patch.object(astra, 'DEFAULT_BASE_URL', 'https://offline.invalid/relay/v1'), patch.object(astra, 'SESSIONS', {}), patch.object(astra, 'WORKERS', {})]:
            p.start()
            self.addCleanup(p.stop)

    def tool(self, name, args=None):
        payload = dict(args or {})
        if name in ('astra_run_task', 'astra_spawn_worker'):
            payload.setdefault('cwd', str(self.home))
        value, error = astra.handle_tool_call(name, payload)
        self.assertFalse(error, value)
        return json.loads(value)

    def handshake(self, **values):
        requests = [{'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-11-25'}},
                    {'method': 'notifications/initialized'}, {'id': 2, 'method': 'tools/list'}]
        result = subprocess.run([sys.executable, '-I', '-B', '-u', str(Path(astra.__file__).resolve())], cwd=self.home,
                                input=''.join(json.dumps({'jsonrpc': '2.0', **r}) + '\n' for r in requests),
                                capture_output=True, text=True, check=True, timeout=10, env={**os.environ, **values})
        self.assertNotIn('offline-only', result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        a, b = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([a['id'], b['id']], [1, 2])
        return a['result'], b['result']['tools']

    def test_real_stdio_initialize_and_tools_reflect_environment(self):
        init, tools = self.handshake(ASTRA_MODEL='  custom-8b  ', ASTRA_PROTOCOL='OPENAI-CHAT')
        self.assertEqual(init['protocolVersion'], '2025-11-25')
        self.assertEqual(init['serverInfo']['version'], astra.SERVER_VERSION)
        self.assertEqual(len(tools), 7)
        self.assertEqual(init['_meta'], {'model': 'custom-8b', 'api_format': 'openai-chat', 'profile_count': 1})
        instructions = init['instructions']
        self.assertIsInstance(instructions, str)
        for term in ('gpt-astra-subagent', 'execution and verification', 'astra_run_task', 'astra_spawn_worker',
                     'prefer phuket-harness', 'same session', 'fallback'):
            self.assertIn(term, instructions)
        self.assertNotIn(os.environ['ASTRA_API_KEY'], instructions)
        self.assertEqual({t['name'] for t in tools}, {'astra_run_task', 'astra_spawn_worker', 'astra_worker_status', 'astra_wait_worker', 'astra_list_sessions', 'astra_compact_session', 'astra_list_profiles'})
        for t in tools:
            self.assertIn('custom-8b (openai-chat)', t['description'])
        for t in tools[:2]:
            props = t['inputSchema']['properties']
            self.assertTrue({'model', 'profile'} <= props.keys())
            cap = props['max_context_tokens']
            self.assertEqual((cap['type'], cap['minimum'], cap['maximum']), ('integer', 5712, 1_000_000))
            self.assertNotIn('default', cap)
            self.assertNotIn('max_context_tokens', t['inputSchema']['required'])
            self.assertIn('none', t['inputSchema']['properties']['reasoning_effort']['enum'])
            self.assertEqual(t['inputSchema']['properties']['max_steps'], {
                'type': 'integer', 'minimum': 0, 'default': 0,
                'description': 'Optional step cap; 0 (default) means unlimited until the task completes.'})
        for name in ('astra_spawn_worker', 'astra_wait_worker'):
            self.assertIn('watch_command', next(t['description'] for t in tools if t['name'] == name))
        schema = next(t for t in tools if t['name'] == 'astra_compact_session')['inputSchema']['properties']
        self.assertEqual(schema['mode']['default'], 'full')
        self.assertEqual(schema['max_context_tokens']['maximum'], 1_000_000)
        self.assertNotIn('default', schema['max_context_tokens'])
        self.assertTrue({'label', 'summary', 'chunk_groups', 'keep_recent_groups', 'focus'} <= schema.keys())
        self.assertFalse((self.home / 'data').exists(), 'handshake must not create sessions')
        for t in tools[:2]:
            self.assertTrue({'task', 'cwd', 'reasoning_effort', 'mode', 'session_id', 'max_steps', 'allow_outside_cwd', 'model'} <= t['inputSchema']['properties'].keys())
        self.assertIn('worker_name', tools[1]['inputSchema']['properties'])

    def claude_profile(self, **changes):
        return {'id': 'claude-group', 'name': 'Claude Review', 'groupName': 'Reviewers',
                'protocol': 'anthropic-messages', 'baseUrl': 'https://claude.invalid/relay',
                'apiKey': 'fixture-claude-credential', 'model': 'claude-sonnet-4-6',
                'models': ['claude-opus-4-6', 'claude-opus-4-6'], 'reasoningEffort': 'high',
                'maxContextTokens': 200_000, 'notes': 'Review code', **changes}

    def test_profile_discovery_hot_reload_precedence_and_public_fields(self):
        file = self.home / 'profiles.json'
        extra = self.claude_profile()
        config = {'version': 1, 'default': {'name': 'Primary', 'group_name': 'Code', 'models': ['alt'], 'notes': 'Implement'},
                  'profiles': [extra, {**extra, 'id': 'hidden', 'enabled': False}]}
        astra._write_json_atomic(file, config)
        file.chmod(0o600)
        inline = json.dumps({'profiles': [{**extra, 'id': 'inline'}]})
        env = {'ASTRA_PROFILES_FILE': str(file), 'ASTRA_PROFILES_JSON': inline, 'ASTRA_DEFAULT_PROFILE_NAME': 'env only'}
        with patch.dict(os.environ, env), patch.object(astra, 'resolve_api_key', side_effect=AssertionError('discovery needs no key')):
            init, tools = self.handshake()
            self.assertEqual(init['_meta']['profile_count'], 2)
            self.assertFalse(next(t for t in tools if t['name'] == 'astra_list_profiles')['inputSchema']['required'])
            with patch.object(astra, '_open_profiles_leaf', wraps=astra._open_profiles_leaf) as opener:
                rows = self.tool('astra_list_profiles')['profiles']
                self.assertEqual([p['id'] for p in rows], ['default', 'claude-group'])
                self.assertEqual(rows[0], {'id': 'default', 'name': 'Primary', 'group_name': 'Code', 'default_model': astra._default_model(),
                                          'models': ['alt', astra._default_model()], 'base_url': astra.DEFAULT_BASE_URL,
                                          'protocol': astra.DEFAULT_PROTOCOL, 'reasoning_effort': astra.DEFAULT_EFFORT,
                                          'max_context_tokens': astra.MAX_CONTEXT_TOKENS, 'notes': 'Implement', 'is_default': True})
                self.assertEqual(set(rows[0]), set(rows[1]))
                self.assertEqual((rows[1]['models'], rows[1]['group_name'], rows[1]['max_context_tokens'], rows[1]['is_default']),
                                 (['claude-opus-4-6', 'claude-sonnet-4-6'], 'Reviewers', 200_000, False))
                self.assertNotIn(extra['apiKey'], repr(astra._load_profiles()))
                self.assertNotIn(extra['apiKey'], json.dumps(rows))
                self.assertEqual(opener.call_count, 1)
                stamp, size = file.stat().st_mtime_ns, file.stat().st_size
                extra.update(name='Audit Review', apiKey='rotated-claude-credential')
                astra._write_json_atomic(file, config)
                newer = self.tool('astra_list_profiles')['profiles'][1]
                self.assertNotEqual(file.stat().st_size, size)
                self.assertEqual(newer['name'], 'Audit Review')
                extra['name'] = 'Other Review'  # Same size, newer mtime alone invalidates the cache.
                astra._write_json_atomic(file, config)
                os.utime(file, ns=(stamp, stamp + 3_000_000_000))
                self.assertEqual(self.tool('astra_list_profiles')['profiles'][1]['name'], 'Other Review')
                self.assertEqual(opener.call_count, 3)
            file.unlink()
            self.assertEqual([p['id'] for p in self.tool('astra_list_profiles')['profiles']], ['default', 'inline'])
        for models in ('["first","second","first"]', 'first, second,first'):
            with patch.dict(os.environ, ASTRA_DEFAULT_PROFILE_NAME='Primary', ASTRA_DEFAULT_GROUP_NAME='Main', ASTRA_DEFAULT_MODELS=models):
                main, = self.tool('astra_list_profiles')['profiles']
                self.assertEqual((main['name'], main['group_name'], main['models']), ('Primary', 'Main', ['first', 'second', astra._default_model()]))

    def test_profiles_file_rejects_symlink_and_oversize_without_inline_fallback(self):
        import stat
        path = self.home / 'profiles.json'
        target = self.home / 'private.json'
        target.write_text('{"profiles":[]}', encoding='utf-8')
        with patch.dict(os.environ, ASTRA_PROFILES_FILE=str(path), ASTRA_PROFILES_JSON='{}'):
            try:
                path.symlink_to(target)
            except OSError as exc:
                if os.name != 'nt' or exc.winerror != 1314:
                    raise
                # Windows without SeCreateSymbolicLinkPrivilege: assert that a symlink lstat never leads to an open.
                st = os.stat_result((stat.S_IFLNK, 0, 0, 1, 0, 0, 0, 0, 0, 0))
                with patch.object(Path, 'lstat', return_value=st), patch.object(astra, '_open_profiles_leaf', side_effect=AssertionError), self.assertRaisesRegex(ValueError, 'symlink'):
                    astra.astra_list_profiles()
            else:
                for dangling in (False, True):
                    if dangling:
                        target.unlink()
                    with self.assertRaisesRegex(ValueError, 'symlink'):
                        astra.astra_list_profiles()
                path.unlink()
            with path.open('wb') as f:
                f.truncate(2 * 1024 * 1024 + 1)
            with patch.object(astra, '_open_profiles_leaf', side_effect=AssertionError), self.assertRaisesRegex(ValueError, '2 MiB'):
                astra.astra_list_profiles()

    def test_invalid_profiles_skipped_with_secret_free_warnings(self):
        good = self.claude_profile()
        secret = good['apiKey']
        bad = [{'id': 'default'}, {'id': 'invalid profile'}, {'id': 'a'*65}, {'id': 'CLAUDE-GROUP'},
               {'apiKey': secret+'\n'}, {'apiKey': ''}, {'apiKey': 'x'*16385}, {'protocol': 'unknown'},
               {'baseUrl': 'https://provider.invalid:'+secret}, {'model': 'bad model'}, {'models': [None]},
               {'reasoningEffort': 'invalid'}, {'maxContextTokens': True}, {'enabled': 'false'}]
        extras = [good, *[{**good, 'id': f'bad-{i}', **fields} for i, fields in enumerate(bad)],
                  self.claude_profile(id='small', maxContextTokens=0), self.claude_profile(id='large', maxContextTokens=2_000_000)]
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': extras})), patch.object(sys, 'stderr', new_callable=io.StringIO) as warnings:
            rows = self.tool('astra_list_profiles')['profiles']
        self.assertEqual([p['id'] for p in rows], ['default', 'claude-group', 'small', 'large'])
        self.assertEqual([p['max_context_tokens'] for p in rows[-2:]], [astra.MIN_CONTEXT_TOKENS, astra.HARD_CONTEXT_TOKENS])
        self.assertEqual(warnings.getvalue().count('Skipping'), len(bad))
        self.assertNotIn(secret, warnings.getvalue()+json.dumps(rows))

    def test_explicit_profile_by_id_or_alias_and_omitted_effort(self):
        profile = self.claude_profile()
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [profile]})), patch.object(astra, 'call_subagent_api', return_value={'output_text': 'ok'}) as send:
            for selector in ('CLAUDE-GROUP', 'Claude Review', 'reviewers'):
                r = self.tool('astra_run_task', {'task': 'inspect', 'profile': selector})
                self.assertEqual((r['profile'], r['model'], r['reasoning_effort'], r['context_limit_tokens']),
                                 (profile['id'], profile['model'], 'high', 200_000))
                self.assertEqual((send.call_args.kwargs['base_url'], send.call_args.kwargs['api_key']), (profile['baseUrl'], profile['apiKey']))
            overridden = self.tool('astra_run_task', {'task': 'next', 'profile': 'REVIEWERS', 'model': 'unlisted', 'session_id': r['session_id'], 'reasoning_effort': 'low'})
            self.assertEqual(overridden['prompt_cache_key'], r['prompt_cache_key'])
            astra.SESSIONS.clear()
            resumed = self.tool('astra_run_task', {'task': 'resume', 'session_id': r['session_id']})
            self.assertEqual((resumed['model'], resumed['reasoning_effort'], resumed['profile']), ('unlisted', 'low', profile['id']))
            with self.assertRaisesRegex(ValueError, 'Unknown profile.*default.*claude-group'):
                astra.run_astra_agent_turn(task='bad', cwd=str(self.home), profile='missing')
            self.assertEqual(self.tool('astra_list_sessions')['sessions'][0]['profile'], profile['id'])
            with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [profile, {**profile, 'id': 'second'}]})):
                with self.assertRaisesRegex(ValueError, 'Ambiguous profile.*claude-group.*second'):
                    astra._resolve_execution_target(None, 'reviewers', None)
                self.assertEqual(astra._resolve_execution_target(None, 'second', None)[0].id, 'second')

    def test_model_only_routing_default_preference_and_ambiguity(self):
        profile = self.claude_profile()
        sibling = self.claude_profile(id='sibling', models=['shared-nondefault', 'common'])
        profile['models'] += ['shared-nondefault', 'common']
        config = {'default': {'models': ['common']}, 'profiles': [profile, sibling]}
        reply = {'content': [{'type': 'text', 'text': 'reviewed'}]}
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps(config)), patch.object(astra, '_open_api_request', return_value=Response(reply)) as send:
            r = self.tool('astra_run_task', {'model': 'claude-opus-4-6', 'task': 'review'})
            req = send.call_args.args[0]
            headers = dict((k.lower(), v) for k, v in req.header_items())
            self.assertEqual((r['profile'], r['api_format'], r['model'], r['reasoning_effort']), ('claude-group', 'anthropic-messages', 'claude-opus-4-6', 'high'))
            self.assertEqual((req.full_url, headers['x-api-key'], json.loads(req.data)['model']), (profile['baseUrl']+'/v1/messages', profile['apiKey'], 'claude-opus-4-6'))
            self.assertNotIn('authorization', headers)
            with self.assertRaisesRegex(ValueError, 'specify profile=.*claude-group.*sibling'):
                astra._resolve_execution_target(None, None, 'shared-nondefault')
            for model in ('common', 'undeclared-free-model'):
                self.assertEqual(astra._resolve_execution_target(None, None, model)[0].id, 'default')
                self.assertEqual(astra._resolve_execution_target(astra._load_session(r['session_id']), None, model)[0].id, profile['id'])

    def test_scope_of_profile_overrides_and_cache_rotation(self):
        profile = self.claude_profile()
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [profile]})), patch.object(astra, 'call_subagent_api', return_value={'output_text': 'ok'}) as send:
            first = self.tool('astra_run_task', {'task': 'start'})
            args = {'session_id': first['session_id'], 'task': 'continue'}
            with patch.object(astra, 'ALLOW_MODEL_OVERRIDE', False):
                for name in ('astra_run_task', 'astra_spawn_worker'):
                    text, error = astra.handle_tool_call(name, {**args, 'cwd': str(self.home), 'profile': profile['id']})
                    self.assertTrue(error)
                    self.assertIn('Model and profile overrides are disabled.', text)
            second = self.tool('astra_run_task', {**args, 'model': 'claude-opus-4-6'})
            self.assertNotEqual(second['prompt_cache_key'], first['prompt_cache_key'])
            with patch.object(astra, 'ALLOW_MODEL_OVERRIDE', False):
                same = self.tool('astra_run_task', {**args, 'profile': 'reviewers', 'model': 'claude-opus-4-6'})
                self.assertEqual(second['prompt_cache_key'], same['prompt_cache_key'])
            astra.SESSIONS.clear()
            profile['baseUrl'] = 'https://moved.invalid'
            with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [profile]})):
                moved = self.tool('astra_run_task', args)
                self.assertNotEqual(moved['prompt_cache_key'], same['prompt_cache_key'])
            with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [{**profile, 'enabled': False}, {**profile, 'id': 'new', 'name': profile['id']}]})):
                send.reset_mock()
                for requested in ({}, {'model': 'claude-opus-4-6'}):
                    with self.assertRaisesRegex(ValueError, 'removed or disabled'):
                        astra.run_astra_agent_turn(**args, **requested, cwd=str(self.home))
                send.assert_not_called()
                back = self.tool('astra_run_task', {**args, 'profile': 'default'})
                self.assertEqual(back['model'], first['model'])
                self.assertNotEqual(back['prompt_cache_key'], moved['prompt_cache_key'])

    def test_spawn_pins_the_registry_before_publishing_the_worker(self):
        file = self.home / 'profiles.json'
        original = self.claude_profile()
        renamed = self.claude_profile(id='replacement', name=original['id'], apiKey='other-credential', baseUrl='https://other.invalid')
        astra._write_json_atomic(file, {'profiles': [original]})
        save = astra._save_worker
        def replace_registry(worker):
            save(worker)
            if worker.steps_used == 0:
                astra._write_json_atomic(file, {'profiles': [renamed]})
        with patch.dict(os.environ, ASTRA_PROFILES_FILE=str(file)), patch.object(astra, '_save_worker', side_effect=replace_registry), patch.object(astra, 'call_subagent_api', return_value={'output_text': 'ok'}) as send:
            start = self.tool('astra_spawn_worker', {'task': 'review', 'model': original['model']})
            done = self.tool('astra_wait_worker', {'worker_id': start['worker_id'], 'timeout_seconds': 5})
            self.assertEqual((start['profile'], done['result']['profile']), (original['id'], original['id']))
            self.assertEqual((send.call_args.kwargs['base_url'], send.call_args.kwargs['api_key']), (original['baseUrl'], original['apiKey']))
            self.assertEqual(self.tool('astra_run_task', {'task': 'review', 'model': original['model']})['profile'], renamed['id'])

    def test_parallel_cross_group_workers_use_distinct_http_servers_and_keys(self):
        import concurrent.futures
        import threading
        from http.server import BaseHTTPRequestHandler, HTTPServer

        together = threading.Barrier(2, timeout=8)
        def endpoint(reply):
            received = []
            class Handler(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass

                def do_POST(self):
                    received.append((self.path, {k.lower(): v for k, v in self.headers.items()},
                                     json.loads(self.rfile.read(int(self.headers['Content-Length'])))))
                    try:
                        together.wait()  # Both requests must be in flight before either can finish.
                    except threading.BrokenBarrierError:
                        self.send_error(500)
                        return
                    body = json.dumps(reply).encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
            server = HTTPServer(('127.0.0.1', 0), Handler)
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .05}, daemon=True)
            thread.start()
            self.addCleanup(server.server_close)
            self.addCleanup(thread.join, 5)
            self.addCleanup(server.shutdown)
            return f'http://127.0.0.1:{server.server_port}', received

        gpt_url, gpt_wire = endpoint({'output_text': 'implemented'})
        claude_url, claude_wire = endpoint({'content': [{'type': 'text', 'text': 'reviewed'}]})
        gpt = {'id': 'implementation', 'base_url': gpt_url+'/code', 'api_key': 'fixture-code-credential',
               'model': 'implementation-1', 'protocol': 'openai-responses', 'reasoning_effort': 'low'}
        claude = self.claude_profile(baseUrl=claude_url+'/review')
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [gpt, claude]}), no_proxy='127.0.0.1'), patch.object(astra, 'resolve_api_key', side_effect=AssertionError('default route used')):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                workers = list(pool.map(lambda opts: self.tool('astra_spawn_worker', opts),
                                        [{'task': 'implement', 'profile': 'implementation'}, {'task': 'inspect', 'model': 'claude-opus-4-6'}]))
            done = [self.tool('astra_wait_worker', {'worker_id': w['worker_id'], 'timeout_seconds': 12}) for w in workers]
        self.assertEqual([w['profile'] for w in workers], [gpt['id'], claude['id']])
        self.assertEqual([w['reasoning_effort'] for w in workers], ['low', 'high'])
        for report, start in zip(done, workers):
            self.assertFalse(report['wait_timed_out'])
            self.assertEqual((report['status'], report['profile'], report['result']['profile']), ('completed', start['profile'], start['profile']))
            self.assertEqual(json.loads(Path(start['worker_file']).read_bytes())['result'], report['result'])
        self.assertEqual([w['result']['final_response'] for w in done], ['implemented', 'reviewed'])
        (path, headers, body), = gpt_wire
        self.assertEqual((path, headers['authorization'], body['model'], body['reasoning']['effort']),
                         ('/code/v1/responses', 'Bearer '+gpt['api_key'], gpt['model'], 'low'))
        self.assertNotIn('x-api-key', headers)
        self.assertNotIn('client_metadata', body)
        self.assertEqual(body['input'][-1]['content'], 'implement')
        (path, headers, body), = claude_wire
        self.assertEqual((path, headers['x-api-key'], body['model']), ('/review/v1/messages', claude['apiKey'], 'claude-opus-4-6'))
        self.assertNotIn('authorization', headers)
        self.assertEqual(body['messages'][-1]['content'][-1]['text'], 'inspect')
        persisted = ''.join(p.read_text(encoding='utf-8') for p in (self.home/'data').rglob('*') if p.suffix in ('.json', '.log'))
        for key in (gpt['api_key'], claude['apiKey'], 'offline-only'):
            self.assertNotIn(key, persisted + json.dumps(done) + json.dumps(workers))

    def test_profile_compaction_pins_the_turn_and_reloads_for_maintenance(self):
        path = self.home / 'profiles.json'
        cfg = self.claude_profile()
        rotated = {**cfg, 'baseUrl': 'https://new-claude.invalid', 'apiKey': 'replacement-credential'}
        model = 'claude-opus-4-6'
        s = astra.AstraSession('profile-compact', str(self.home), 'readonly', 'high', False, last_mode='readonly', profile=cfg['id'],
                               model=model, protocol=cfg['protocol'], max_context_tokens=200_000, last_input_tokens=200_000,
                               input_history=[{'role': 'developer', 'content': 'policy'}, *[astra.message('phase '+str(i), 'user') for i in range(8)]],
                               last_input_history_len=9)
        astra._save_session(s)
        astra._write_json_atomic(path, {'profiles': [cfg]})
        sent = []
        def upstream(req):
            data = json.loads(req.data)
            sent.append((req.full_url, req.get_header('X-api-key'), data['model'], bool(data.get('tools'))))
            if data.get('tools') and sum(r[3] for r in sent) == 1:
                astra._write_json_atomic(path, {'profiles': [rotated]})
                return Response({'content': [{'type': 'tool_use', 'name': 'compact_context', 'id': 'chunk', 'input': {'keep_recent_groups': 0}}]})
            return Response({'content': [{'type': 'text', 'text': 'ok' if data.get('tools') else 'retained notes'}]})
        with patch.dict(os.environ, ASTRA_PROFILES_FILE=str(path)), patch.object(astra, '_open_api_request', side_effect=upstream), patch.object(astra, 'resolve_api_key', side_effect=AssertionError):
            r = self.tool('astra_run_task', {'session_id': s.session_id, 'task': 'continue review', 'mode': 'readonly'})
            self.assertEqual((r['compactions_this_turn'], r['chunk_compactions_this_turn']), (2, 1))
            self.assertEqual(sent, [(cfg['baseUrl']+'/v1/messages', cfg['apiKey'], model, tools) for tools in (False, True, False, True)])
            astra.SESSIONS.clear()
            sent.clear()
            for opts in ({'force': True}, {'mode': 'chunk', 'keep_recent_groups': 0}):
                report, = self.tool('astra_compact_session', {'session_id': s.session_id, **opts})['compacted']
                self.assertEqual(report['method'], 'llm')
            self.assertEqual(sent, [(rotated['baseUrl']+'/v1/messages', rotated['apiKey'], model, False)] * 2)
            for bad in ({'base_url': 'https://wrong.invalid'}, {'api_key': 'forbidden'}):
                result, error = astra.handle_tool_call('astra_compact_session', {'session_id': s.session_id, **bad})
                self.assertTrue(error)
                self.assertIn('Select a configured profile', result)
        for p in (self.home/'data').rglob('*'):
            if p.suffix in ('.json', '.log'):
                data = p.read_text(encoding='utf-8')
                for key in (cfg['apiKey'], rotated['apiKey']):
                    self.assertNotIn(key, data)

    def test_profile_transport_metadata_and_error_redaction(self):
        profile = self.claude_profile()
        for base in ('https://api.example.invalid/v1', 'http://127.0.0.1:4321/relay'):
            with self.subTest(base=base), patch.object(astra, 'DEFAULT_BASE_URL', ''), patch.object(astra, '_api_request', return_value={}) as send:
                astra.call_subagent_api([], model='wire', protocol='openai-responses', base_url=base, api_key=profile['apiKey'], prompt_cache_key='sticky')
                self.assertEqual(send.call_args.args[2]['prompt_cache_key'], 'sticky')
                self.assertNotIn('client_metadata', send.call_args.args[2])
                self.assertEqual(send.call_args.kwargs, {'base_url': base, 'api_key': profile['apiKey']})
        error = HTTPError(profile['baseUrl'], 401, 'unauthorized', {}, io.BytesIO(json.dumps({'error': {'code': profile['apiKey']}}).encode()))
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [profile]})), patch.object(astra, '_open_api_request', side_effect=error):
            w = self.tool('astra_spawn_worker', {'profile': profile['id'], 'task': 'inspect'})
            self.assertTrue(astra.WORKERS[w['worker_id']].done_event.wait(5))
            failed = json.loads(Path(w['worker_file']).read_bytes())
            self.assertEqual((failed['status'], failed['error']), ('failed', 'RuntimeError: HTTP 401 from anthropic-messages endpoint'))
            self.assertNotIn(profile['apiKey'], json.dumps(failed))
        echoed = {'content': [{'type': 'text', 'text': 'Unexpected bearer: ' + profile['apiKey']}]}
        with patch.dict(os.environ, ASTRA_PROFILES_JSON=json.dumps({'profiles': [profile]})), patch.object(astra, '_open_api_request', return_value=Response(echoed)):
            w = self.tool('astra_spawn_worker', {'profile': profile['id'], 'task': 'inspect'})
            self.assertTrue(astra.WORKERS[w['worker_id']].done_event.wait(5))
            failed = json.loads(Path(w['worker_file']).read_bytes())
            self.assertEqual(failed['status'], 'failed')
            self.assertIn('response discarded', failed['error'])
            for p in (self.home/'data').rglob('*'):
                if p.suffix in ('.log', '.json'):
                    self.assertNotIn(profile['apiKey'], p.read_text(encoding='utf-8'))

    def test_single_agent_pre_start_alignment_with_coordinator(self):
        for mode in ('edit', 'readonly'):
            with self.subTest(mode=mode):
                prompt = astra.build_developer_context(str(self.home), mode, False)
                for text in ('PRE-START UPPER-TIER ALIGNMENT', 'Read the relevant files first', 'interface contract',
                             'acceptance criterion', 'report the exact questions', 'immediate upper tier, 主代理（Coordinator）',
                             'BEFORE editing code or running mutating commands', 'Never start coding on unverified assumptions'):
                    self.assertIn(text, prompt)

    def test_user_env_key_does_not_access_the_registry_under_isolated_home(self):
        with patch.dict(os.environ, {'ASTRA_KEY_STORAGE': 'user-env', 'ASTRA_API_KEY': ''}), patch.dict(sys.modules, {'winreg': None}):
            with self.assertRaisesRegex(RuntimeError, 'ASTRA_API_KEY'):
                astra.resolve_api_key()

    def test_darwin_shell_and_missing_key(self):
        with patch.object(sys, 'platform', 'darwin'), patch.object(astra.shutil, 'which', side_effect=AssertionError):
            for available, shell in [({'/bin/bash', '/bin/zsh'}, '/bin/bash'), ({'/bin/zsh'}, '/bin/zsh'), (set(), '/bin/sh')]:
                with self.subTest(shell=shell), patch.object(astra.os, 'access', side_effect=lambda p, mode: p in available and mode == os.X_OK):
                    self.assertEqual(astra._find_shell(), [shell, '-lc'])
            with patch.dict(os.environ, ASTRA_API_KEY=''):
                with self.assertRaisesRegex(RuntimeError, 'server environment') as error:
                    astra.resolve_api_key()
                self.assertNotIn('Windows', str(error.exception))

    def test_responses_cache_identity_is_optional_and_host_independent(self):
        for base in ('https://api.example.invalid/v1', 'http://127.0.0.1:4321/relay'):
            for key in (None, 'fixture-id'):
                with self.subTest(base=base, key=key), patch.object(astra, 'DEFAULT_BASE_URL', base), \
                        patch.object(astra, '_open_api_request', return_value=Response({'output_text': 'ok'})) as send:
                    astra.call_astra_responses_api([], prompt_cache_key=key)
                    req = send.call_args.args[0]
                    payload = json.loads(req.data)
                    self.assertEqual(req.full_url, astra.build_api_url(base, 'openai-responses', astra._default_model()))
                    self.assertNotIn('client_metadata', payload)
                    self.assertEqual('prompt_cache_key' in payload, key is not None)
                    self.assertEqual(payload.get('prompt_cache_key'), key)
                    self.assertEqual(req.get_header('Session_id'), key)

    def test_http_error_has_only_status_and_safe_code(self):
        for protocol in ('openai-responses', 'anthropic-messages', 'gemini-native'):
            for code, suffix in [('invalid_request', ' (invalid_request)'), ('offline-only', ''), ('secret in message', '')]:
                body = json.dumps({'error': {'message': 'offline-only', 'code': code}}).encode()
                failure = HTTPError('https://offline.invalid', 401, 'failed', {}, io.BytesIO(body))
                with self.subTest(protocol=protocol, code=code), patch.object(astra, '_open_api_request', side_effect=failure), self.assertRaises(RuntimeError) as caught:
                    astra._api_request(protocol, 'fixture', {}, lambda _: None)
                self.assertEqual(str(caught.exception), f'HTTP 401 from {protocol} endpoint{suffix}')

    def test_model_compaction_environment_controls_schema_prompt_and_dispatch(self):
        probe = [sys.executable, '-c', 'from subagent import astra_mcp_server as a; import json; '
                 'print(json.dumps([a.COMPACT_KEEP_RECENT_GROUPS, [t["name"] for t in a.build_openai_tools("readonly")], '
                 'a.build_developer_context(".", "readonly", False)]))']
        for flag, keep, expected, enabled in [('0', '90', 20, False), (' false ', '-9', 0, False), ('1', 'broken', 2, True)]:
            proc = subprocess.run(probe, env={**os.environ, 'ASTRA_ALLOW_MODEL_COMPACTION': flag, 'ASTRA_COMPACT_KEEP_RECENT_GROUPS': keep},
                                  capture_output=True, text=True, check=True, timeout=10)
            groups, names, prompt = json.loads(proc.stdout)
            self.assertEqual((groups, len(names), 'compact_context' in names, 'compact_context' in prompt),
                             (expected, 7 if enabled else 6, enabled, enabled))
            self.assertEqual('compact_context(action="set_limit", max_context_tokens=...)' in prompt, enabled)
        with patch.object(astra, 'ALLOW_MODEL_COMPACTION', False), patch.object(astra, 'call_subagent_api', side_effect=[
                {'output': [astra.call_item('compact_context', {'action': 'set_limit', 'max_context_tokens': 1_000_000}, 'disabled')]}, {'output_text': 'done'}]):
            r = self.tool('astra_run_task', {'task': 'test'})
        s = astra._load_session(r['session_id'])
        self.assertIn('disabled', json.loads(s.input_history[-2]['output'])['error'])
        self.assertIsNone(s.max_context_tokens)
        self.assertEqual(s.compactions, 0)

    def test_compact_context_malformed_chat_arguments_return_paired_errors(self):
        tool_calls = [{'id': str(i), 'type': 'function', 'function': {'name': 'compact_context', 'arguments': arg}}
                      for i, arg in enumerate(['{', '[]', '{"action":"invalid"}', '{"mode":"invalid"}', '{"chunk_groups":0}'])]
        with patch.object(astra, 'DEFAULT_PROTOCOL', 'openai-chat'), patch.object(astra.urllib.request, 'urlopen', side_effect=[
                Response({'choices': [{'message': {'tool_calls': tool_calls}}]}), Response({'choices': [{'message': {'content': 'done'}}]})]) as send:
            r = self.tool('astra_run_task', {'task': 'check', 'mode': 'readonly'})
        replay = json.loads(send.call_args.args[0].data)['messages']
        results = [m for m in replay if m['role'] == 'tool']
        self.assertEqual([m['tool_call_id'] for m in results], [c['id'] for c in tool_calls])
        self.assertTrue(all('error' in json.loads(m['content']) for m in results))
        self.assertEqual((r['compactions_this_turn'], r['chunk_compactions_this_turn']), (0, 0))

    def test_default_model_and_protocol_fallback(self):
        init, _ = self.handshake(ASTRA_MODEL='  ', ASTRA_PROTOCOL='invalid')
        self.assertEqual(init['_meta'], {'model': 'gpt-6.2-astra', 'api_format': 'openai-responses', 'profile_count': 1})
        self.assertEqual(astra.LOCKED_MODEL, astra.DEFAULT_MODEL)

    def test_effort_precedence_and_mode_fallback(self):
        for legacy, current, mode, expected in [('low', 'high', 'readonly', ('low', 'readonly')), ('', 'none', 'bad-mode', ('none', 'edit')), ('', '', 'EDIT', ('max', 'edit'))]:
            _, tools = self.handshake(ASTRA_DEFAULT_REASONING_EFFORT=legacy, ASTRA_REASONING_EFFORT=current, ASTRA_DEFAULT_MODE=mode)
            p = tools[0]['inputSchema']['properties']
            self.assertEqual((p['reasoning_effort']['default'], p['mode']['default']), expected)

    def test_base_url_default_and_override(self):
        with patch.dict(os.environ):
            os.environ.pop('ASTRA_BASE_URL', None)
            self.assertEqual(runpy.run_path(astra.__file__)['DEFAULT_BASE_URL'], '')
            os.environ['ASTRA_BASE_URL'] = 'https://relay.invalid/v1/'
            self.assertEqual(runpy.run_path(astra.__file__)['DEFAULT_BASE_URL'], 'https://relay.invalid/v1')

    def test_missing_endpoint_allows_discovery_but_never_opens_a_live_request(self):
        extra = self.claude_profile()
        with patch.object(astra, 'DEFAULT_BASE_URL', ''), patch.dict(os.environ, ASTRA_API_KEY='',
                ASTRA_PROFILES_JSON=json.dumps({'profiles': [extra]})), patch.object(astra, '_open_api_request') as send:
            default, named = self.tool('astra_list_profiles')['profiles']
            self.assertEqual((default['base_url'], named['base_url']), ('', extra['baseUrl']))
            for protocol in astra.VALID_PROTOCOLS:
                with self.subTest(protocol=protocol), self.assertRaisesRegex(ValueError, 'ASTRA_BASE_URL.*base_url'):
                    astra.call_subagent_api([], protocol=protocol)
            msg, failed = astra.handle_tool_call('astra_run_task', {'task': 'inspect', 'cwd': str(self.home)})
            self.assertTrue(failed)
            self.assertIn('ASTRA_BASE_URL', msg)
            send.assert_not_called()
            send.return_value = Response({'content': [{'type': 'text', 'text': 'named profile works'}]})
            result = self.tool('astra_run_task', {'task': 'inspect', 'profile': named['id']})
            self.assertEqual(result['final_response'], 'named profile works')
            self.assertEqual(send.call_args.args[0].full_url, extra['baseUrl'] + '/v1/messages')

    def test_endpoint_normalization_retains_relay(self):
        for protocol, endpoint in [('openai-responses', '/v1/responses'), ('openai-chat', '/v1/chat/completions'), ('anthropic-messages', '/v1/messages')]:
            for base in ['', '/v1', endpoint + '/']:
                self.assertEqual(astra.build_api_url('https://example.invalid/relay' + base, protocol, 'm'), 'https://example.invalid/relay' + endpoint)
        for base in ['', '/v1', '/v1/responses', '/v1/chat/completions', '/v1/messages', '/v1beta/']:
            version = 'v1beta' if base == '/v1beta/' else 'v1'
            self.assertEqual(astra.build_api_url('https://v1/relay' + base, 'openai-responses', 'm'), f'https://v1/relay/{version}/responses')
        for base in ['/v1beta/', '/v1', '']:
            self.assertEqual(astra.build_api_url('https://example.invalid/relay' + base, 'gemini-native', 'acme/m:1'), 'https://example.invalid/relay/v1beta/models/acme%2Fm:1:generateContent')
        for base in ['file:///tmp', 'https://user:password@h', 'https://h/v1?key=bad', 'https://@h', 'https://h/#', 'https://h:bad', 'https://h/\npath']:
            with self.assertRaises(ValueError):
                astra.build_api_url(base, 'openai-chat', 'm')

    def test_third_party_endpoint_versions_and_pasted_leaves(self):
        for base, root in [
            ('https://api.example.invalid/api/v3', 'https://api.example.invalid/api/v3'),
            ('https://api.example.invalid/api/v3/chat/completions', 'https://api.example.invalid/api/v3'),
            ('https://api.example.invalid/api/paas/v4', 'https://api.example.invalid/api/paas/v4'),
            ('https://api.example.invalid/compatible-mode/v1', 'https://api.example.invalid/compatible-mode/v1'),
            ('https://api.example.invalid/api/v1', 'https://api.example.invalid/api/v1'),
            ('https://api.example.invalid', 'https://api.example.invalid/v1'),
            ('https://relay.invalid/proxy/MESSAGES/', 'https://relay.invalid/proxy/v1'),
            ('https://relay.invalid/V2alpha3/Responses///', 'https://relay.invalid/V2alpha3'),
            ('https://v2', 'https://v2/v1'),
        ]:
            for protocol, leaf in [('openai-chat', '/chat/completions'), ('openai-responses', '/responses'), ('anthropic-messages', '/messages')]:
                with self.subTest(base=base, protocol=protocol):
                    self.assertEqual(astra.build_api_url(base, protocol, 'm'), root + leaf)

    def test_gemini_native_version_and_model_path(self):
        root = 'https://generation.example.invalid'
        for suffix in ['', '/v1', '/v1beta', '/V1BETA/']:
            with self.subTest(suffix=suffix):
                self.assertEqual(astra.build_api_url(root + suffix, 'gemini-native', 'org/model:1@tag'),
                                 root + '/v1beta/models/org%2Fmodel:1%40tag:generateContent')

    def request(self, protocol, reply):
        history = [astra.message('one', 'user'), astra.message('two', 'user'), astra.message('checking'), astra.call_item('read_file', {'path': 'notes'}, 'first'),
                   astra.call_item('list_dir', {}, 'second'), {'type': 'function_call_output', 'call_id': 'first', 'output': 'data'}, {'type': 'function_call_output', 'call_id': 'second', 'output': 'ok'}]
        # Include a chunk in the canonical history passed to each native wire adapter.
        chunk = '<COMPACTED_CONTEXT_CHUNK id="chunk-1" label="Research" groups="2">\nnotes\n</COMPACTED_CONTEXT_CHUNK>'
        history.insert(0, {'role': 'developer', 'content': chunk})
        with patch.object(astra.urllib.request, 'urlopen', return_value=Response(reply)) as send:
            result = astra.call_subagent_api(history, 'policy', astra.build_openai_tools('edit'), 'none', 'stable-key', model='custom-model', protocol=protocol)
        request = send.call_args.args[0]
        self.assertIn('authorization' if protocol == 'openai-chat' else 'x-api-key' if protocol == 'anthropic-messages' else 'x-goog-api-key', {k.lower() for k in request.unredirected_hdrs})
        self.assertNotIn('stable-key', request.data.decode())
        self.assertNotIn('offline-only', request.full_url)
        self.assertEqual(result['status'], 'completed')
        self.assertEqual(result['output'][0]['content'][0]['text'], 'ready')
        c = result['output'][1]
        self.assertEqual(c['type'], 'function_call')
        self.assertEqual((c['name'], json.loads(c['arguments'])), ('edit_file', {'path': 'a'}))
        self.assertTrue(c['call_id'])
        self.assertEqual(result['usage']['input_tokens_details']['cached_tokens'], 4)
        body = json.loads(request.data)
        if protocol == 'openai-chat':
            system, declaration = body['messages'][0]['content'], body['tools'][-1]['function']
        elif protocol == 'anthropic-messages':
            system, declaration = body['system'][0]['text'], body['tools'][-1]
        else:
            system, declaration = body['systemInstruction']['parts'][0]['text'], body['tools'][0]['functionDeclarations'][-1]
        self.assertEqual(system, 'policy\n\n' + chunk)
        self.assertEqual(declaration['name'], 'compact_context')
        schema = declaration.get('parameters', declaration.get('input_schema'))
        self.assertEqual(schema['properties']['mode']['default'], 'chunk')
        self.assertEqual('additionalProperties' in schema, protocol != 'gemini-native')
        return request, body, result

    def test_urllib_honors_http_proxy_and_no_proxy(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading

        received = []
        class Receiver(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                received.append((self.path, self.headers.get('Authorization'), json.loads(body)))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        server = HTTPServer(('127.0.0.1', 0), Receiver)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .05}, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.shutdown)

        # A proxy request carries the absolute URI; an origin request carries only the path.
        base = f'http://127.0.0.1:{server.server_port}'
        path = '/v1/chat/completions'
        for exclusion, target in [('other.invalid', base + path), ('127.0.0.1', path)]:
            with self.subTest(no_proxy=exclusion), patch.dict(os.environ, http_proxy=base, no_proxy=exclusion), \
                    patch.object(astra.urllib.request, '_opener', None):
                received.clear()
                result = astra._api_request('openai-chat', 'm', {'model': 'm'}, lambda _: None, base_url=base)
                self.assertEqual(result, {'ok': True})
                self.assertEqual(received, [(target, 'Bearer offline-only', {'model': 'm'})])

    def test_chat_translation_and_tool_calls(self):
        req, body, result = self.request('openai-chat', {'choices': [{'message': {'content': 'ready', 'tool_calls': [{'id': 'tool-1', 'function': {'name': 'edit_file', 'arguments': '{"path":"a"}'}}]}}], 'usage': {'prompt_tokens': 12, 'completion_tokens': 3, 'prompt_tokens_details': {'cached_tokens': 4}}})
        self.assertEqual(req.full_url, 'https://offline.invalid/relay/v1/chat/completions')
        self.assertEqual(req.get_header('Authorization'), 'Bearer offline-only')
        self.assertEqual(set(body), {'messages', 'model', 'tools', 'tool_choice'})
        self.assertEqual(body['messages'][0]['role'], 'system')
        self.assertEqual([c['id'] for c in body['messages'][-3]['tool_calls']], ['first', 'second'])
        self.assertEqual(body['messages'][-1], {'role': 'tool', 'tool_call_id': 'second', 'content': 'ok'})
        self.assertEqual(len(body['tools']), 7)
        self.assertEqual(result['usage']['total_tokens'], 15)

    def test_anthropic_translation_coalesces_blocks_and_usage(self):
        req, body, result = self.request('anthropic-messages', {'content': [{'type': 'text', 'text': 'ready'}, {'type': 'tool_use', 'id': 'tool-1', 'name': 'edit_file', 'input': {'path': 'a'}}], 'usage': {'input_tokens': 8, 'cache_read_input_tokens': 4, 'output_tokens': 3}})
        self.assertEqual(req.full_url, 'https://offline.invalid/relay/v1/messages')
        self.assertEqual(req.get_header('X-api-key'), 'offline-only')
        self.assertEqual(req.get_header('Anthropic-version'), '2023-06-01')
        self.assertEqual(body['system'][0]['cache_control'], {'type': 'ephemeral'})
        self.assertEqual(body['max_tokens'], 16384)
        self.assertEqual(len(body['tools']), 7)
        self.assertIn('input_schema', body['tools'][0])
        self.assertEqual([m['role'] for m in body['messages']], ['user', 'assistant', 'user'])
        self.assertEqual(body['messages'][1]['content'][1]['input'], {'path': 'notes'})
        self.assertEqual([b['tool_use_id'] for b in body['messages'][2]['content']], ['first', 'second'])
        self.assertEqual(result['usage']['total_tokens'], 15)

    def test_anthropic_cache_breakpoints_mark_newest_turns(self):
        history = [astra.message('one', 'user'), astra.message('two', 'user'), astra.message('checking'),
                   astra.call_item('read_file', {'path': 'notes'}, 'first'), astra.call_item('list_dir', {}, 'second'),
                   {'type': 'function_call_output', 'call_id': 'first', 'output': 'data'},
                   {'type': 'function_call_output', 'call_id': 'second', 'output': 'ok'}]
        original_history = json.dumps(history)
        reply = {'content': [{'type': 'text', 'text': 'ready'}], 'usage': {'input_tokens': 1}}
        with patch.object(astra.urllib.request, 'urlopen', return_value=Response(reply)) as send:
            astra.call_subagent_api(history, 'policy', astra.build_openai_tools('edit'), 'none', 'stable-key',
                                    model='custom-model', protocol='anthropic-messages', base_url='https://offline.invalid')
        body = json.loads(send.call_args.args[0].data)
        ephemeral = {'type': 'ephemeral'}
        self.assertEqual(body['system'], [{'type': 'text', 'text': 'policy', 'cache_control': ephemeral}])
        turns = body['messages']
        marked = [(i, j, b['cache_control']) for i, m in enumerate(turns) for j, b in enumerate(m['content']) if 'cache_control' in b]
        self.assertEqual(marked, [(i, len(turns[i]['content']) - 1, ephemeral) for i in range(len(turns) - 2, len(turns))])
        self.assertLessEqual(len(body['system']) + len(marked), astra.ANTHROPIC_CACHE_BREAKPOINTS)
        self.assertEqual(turns[2]['content'][0], {'type': 'tool_result', 'tool_use_id': 'first', 'content': 'data'})
        self.assertEqual(turns[2]['content'][1]['content'], 'ok')
        self.assertEqual([b['tool_use_id'] for b in turns[2]['content']], ['first', 'second'])
        self.assertEqual(json.dumps(history), original_history)

    def test_anthropic_cache_breakpoints_never_exceed_limit_and_skip_empty(self):
        self.assertEqual(astra._mark_anthropic_breakpoints('', []), [])
        messages = [{'role': 'user', 'content': [{'type': 'text', 'text': f'm{i}'}]} for i in range(10)]
        original_content = messages[-1]['content']
        messages.extend([{'role': 'assistant', 'content': ' tail\n'}, {'role': 'user', 'content': []},
                         {'role': 'assistant', 'content': ''}])
        with patch.object(astra, 'ANTHROPIC_TAIL_CACHE_BREAKPOINTS', 99):
            blocks = astra._mark_anthropic_breakpoints('policy', messages)
        marked = [m for m in messages if m['content'] and m['content'][-1].get('cache_control')]
        self.assertEqual(len(blocks), 1)
        self.assertEqual(len(marked), astra.ANTHROPIC_CACHE_BREAKPOINTS - len(blocks))
        self.assertEqual(marked[-1]['content'], [{'type': 'text', 'text': ' tail\n', 'cache_control': {'type': 'ephemeral'}}])
        self.assertEqual([m['content'] for m in messages[-2:]], [[], ''])
        self.assertEqual(original_content, [{'type': 'text', 'text': 'm9'}])
        with patch.object(astra, 'ANTHROPIC_TAIL_CACHE_BREAKPOINTS', 0):
            fresh = [{'role': 'user', 'content': [{'type': 'text', 'text': f'm{i}'}]} for i in range(10)]
            blocks = astra._mark_anthropic_breakpoints('policy', fresh)
        self.assertEqual(len(blocks), 1)
        self.assertFalse(any(b.get('cache_control') for m in fresh for b in m['content']))

    def test_gemini_translation_preserves_call_names_and_signature(self):
        req, body, result = self.request('gemini-native', {'candidates': [{'content': {'parts': [{'text': 'ready'}, {'functionCall': {'id': 'native-17', 'name': 'edit_file', 'args': {'path': 'a'}}, 'thoughtSignature': 'opaque-signature'}]}}], 'usageMetadata': {'promptTokenCount': 12, 'candidatesTokenCount': 3, 'cachedContentTokenCount': 4, 'totalTokenCount': 15}})
        self.assertEqual(req.full_url, 'https://offline.invalid/relay/v1beta/models/custom-model:generateContent')
        self.assertEqual(req.get_header('X-goog-api-key'), 'offline-only')
        self.assertNotIn('model', body)
        nested = {'type': 'object', 'additionalProperties': False, 'properties': {'a': {'type': 'array', 'items': {'type': 'object', 'additionalProperties': False}}}}
        self.assertNotIn('additionalProperties', json.dumps(astra._gemini_schema(nested)))
        self.assertIn('additionalProperties', nested)
        self.assertTrue(body['systemInstruction']['parts'][0]['text'].startswith('policy\n\n'))
        self.assertEqual(len(body['tools'][0]['functionDeclarations']), 7)
        self.assertEqual([m['role'] for m in body['contents']], ['user', 'model', 'user'])
        self.assertEqual([b['functionResponse']['name'] for b in body['contents'][2]['parts']], ['read_file', 'list_dir'])
        _, turns = astra._translate(result['output'] + [{'type': 'function_call_output', 'call_id': 'native-17', 'output': 'ok'}], '', 'gemini-native')
        self.assertEqual(turns[0]['parts'][1]['thoughtSignature'], 'opaque-signature')
        self.assertEqual(turns[0]['parts'][1]['functionCall']['id'], 'native-17')
        self.assertEqual(turns[1]['parts'][0]['functionResponse']['id'], 'native-17')

    def test_responses_stream_and_none_effort(self):
        result = {'status': 'completed', 'output': [astra.message('done')], 'usage': {'input_tokens': 5}}
        stream = ('event: response.completed\ndata: ' + json.dumps({'type': 'response.completed', 'response': result}) + '\n\n').encode()
        with patch.object(astra.urllib.request, 'urlopen', return_value=Response(stream, 'text/event-stream')) as send:
            self.assertEqual(astra.call_subagent_api([], 'task', astra.build_openai_tools('edit'), 'none', 'sticky', model='mini', protocol='openai-responses'), result)
        payload = json.loads(send.call_args.args[0].data)
        self.assertEqual(payload['prompt_cache_key'], 'sticky')
        self.assertEqual(payload['model'], 'mini')
        self.assertTrue(payload['stream'])
        self.assertNotIn('instructions', payload)
        self.assertEqual(payload['input'][0], {'role': 'developer', 'content': 'task'})
        self.assertEqual(send.call_args.args[0].get_header('Session_id'), 'sticky')
        self.assertNotIn('reasoning', payload)

    def test_truncated_stream_cannot_execute_tools_or_commit_partial_text(self):
        pending = astra.call_item('write_file', {'path': 'uncommitted', 'content': 'bad'}, 'pending')
        events = [{'type': 'response.output_text.delta', 'delta': 'partial'},
                  {'type': 'response.output_item.done', 'item': pending}]
        partial = ''.join('data: '+json.dumps(e)+'\n\n' for e in events).encode() + b'data: [DONE]\n\n'
        good = b'event: response.completed\ndata: {"response":{"output_text":"final"}}\n\n'
        with patch.object(astra.time, 'sleep'), patch.object(astra, '_open_api_request', side_effect=[
                Response(partial, 'text/event-stream'), Response(good, 'text/event-stream')]) as send:
            result = self.tool('astra_run_task', {'task': 'stream'})
        self.assertEqual((send.call_count, result['steps_used'], result['final_response']), (2, 1, 'final'))
        self.assertIs(send.call_args_list[0].args[0], send.call_args_list[1].args[0])
        self.assertFalse((self.home/'uncommitted').exists())
        history = astra._load_session(result['session_id']).input_history
        self.assertNotIn('partial', json.dumps(history)); self.assertNotIn(pending, history)
        with patch.object(astra.time, 'sleep'), patch.object(astra, '_open_api_request', side_effect=lambda *_: Response(partial, 'text/event-stream')) as send:
            with self.assertRaisesRegex(RuntimeError, 'IncompleteRead'):
                astra.call_astra_responses_api([])
            self.assertEqual(send.call_count, 3)

    def test_terminal_incomplete_and_failed_streams_do_not_retry(self):
        for event in ['response.incomplete', 'response.failed', 'error']:
            body = ('event: '+event+'\ndata: {"response":{"output_text":"unfinished"}}\n\n').encode()
            with self.subTest(event=event), patch.object(astra, '_open_api_request', return_value=Response(body, 'text/event-stream')) as send:
                if event == 'response.incomplete':
                    self.assertEqual(astra.call_astra_responses_api([])['status'], 'incomplete')
                else:
                    with self.assertRaises(RuntimeError):
                        astra.call_astra_responses_api([])
                send.assert_called_once()

    def test_responses_transient_retry_retains_model_cache_and_effort(self):
        error = HTTPError('https://offline.invalid', 503, 'temporarily unavailable', {}, io.BytesIO())
        with patch.object(astra, 'API_RETRY_DELAYS', (0, 0)), patch.object(astra.urllib.request, 'urlopen', side_effect=[error, Response({'output_text': 'ok'})]) as send:
            result = astra.call_astra_responses_api([], reasoning_effort='low', prompt_cache_key='repeat', model='mini')
        self.assertEqual(result['output_text'], 'ok')
        first, retry = [json.loads(c.args[0].data) for c in send.call_args_list]
        self.assertEqual(retry, first)
        self.assertEqual(retry['reasoning'], {'effort': 'low'})
        self.assertEqual(retry['prompt_cache_key'], 'repeat')

    def test_bounded_transport_retries_across_api_protocols(self):
        for protocol, transient in [('openai-responses', astra.ssl.SSLEOFError()),
                                    ('openai-chat', astra.urllib.error.URLError('EOF')),
                                    ('anthropic-messages', TimeoutError()),
                                    ('gemini-native', ConnectionResetError())]:
            with self.subTest(protocol=protocol), patch.object(astra.time, 'sleep') as sleep, patch.object(astra, '_open_api_request', side_effect=[transient, HTTPError('u', 504, '', {}, io.BytesIO()), Response({'ok': True})]) as send:
                self.assertEqual(astra._api_request(protocol, 'm', {}, lambda _: None), {'ok': True})
                self.assertEqual([c.args[0] for c in sleep.call_args_list], [1.5, 3.5]); self.assertEqual(send.call_count, 3)
        with patch.object(astra.time, 'sleep'), patch.object(astra, '_open_api_request', side_effect=astra.http.client.RemoteDisconnected()) as send:
            with self.assertRaisesRegex(RuntimeError, 'RemoteDisconnected'):
                astra._api_request('openai-responses', 'm', {}, lambda _: None)
            self.assertEqual(send.call_count, 3)

    def test_client_context_and_other_server_errors_not_transport_retried(self):
        for code, detail in [(400, 'bad'), (401, 'bad key'), (415, 'stream unsupported'), (429, 'busy'), (500, ''), (502, 'context_length_exceeded')]:
            with self.subTest(code=code), patch.object(astra.time, 'sleep') as sleep, patch.object(astra, '_open_api_request', side_effect=HTTPError('u', code, '', {}, io.BytesIO(detail.encode()))) as send:
                with self.assertRaisesRegex(RuntimeError, f'HTTP {code}'):
                    astra.call_astra_responses_api([])
                send.assert_called_once(); sleep.assert_not_called()

    def test_default_zero_and_null_run_past_former_ceiling(self):
        for cap in ({}, {'max_steps': 0}, {'max_steps': None}, {'max_steps': 75}):
            replies = [{'output': [astra.call_item('read_file', {'path': 'log', 'start_line': i+1}, str(i))]} for i in range(64)] + [{'output_text': 'finished'}]
            with self.subTest(cap=cap), patch.object(astra, 'call_subagent_api', side_effect=replies), patch.object(astra.ToolExecutor, 'execute', return_value='ok'):
                r = self.tool('astra_run_task', {'task': 'long task', **cap})
                self.assertEqual((r['steps_used'], r['status'], r['final_response']), (65, 'completed', 'finished'))

    def test_repeated_no_op_tool_rounds_stop_but_session_can_continue(self):
        self.home.joinpath('same').write_bytes(b'unchanged')
        counter = 0
        def model(**_):
            nonlocal counter
            counter += 1
            self.assertLessEqual(counter, 6)
            args = {'path': 'same', 'content': 'unchanged'}
            return {'output': [astra.call_item('write_file', args, str(counter))]}
        with patch.object(astra, 'call_subagent_api', side_effect=model):
            text, err = astra.handle_tool_call('astra_run_task', {'cwd': str(self.home), 'task': 'repeat', 'session_id': 'repeat'})
        result = json.loads(text)
        self.assertTrue(err); self.assertEqual((result['status'], counter, result['files_changed']), ('no_progress', astra.NO_PROGRESS_ROUNDS, []))
        saved = astra._load_session('repeat')
        self.assertEqual([i['call_id'] for i in saved.input_history if i.get('type') == 'function_call_output'],
                         [str(i+1) for i in range(counter)])
        self.assertEqual(self.home.joinpath('same').read_bytes(), b'unchanged')
        with patch.object(astra, 'call_subagent_api', return_value={'output_text': 'resumed'}):
            resumed = self.tool('astra_run_task', {'task': 'continue', 'session_id': 'repeat'})
        self.assertEqual(resumed['final_response'], 'resumed')
        self.assertEqual(resumed['prompt_cache_key'], result['prompt_cache_key'])
        # JSON argument ordering and elapsed time alone are not progress.
        self.assertEqual(astra._tool_fingerprint('run_command', '{"a":1,"b":2}', '{"elapsed_s":1,"stdout":"ok"}'),
                         astra._tool_fingerprint('run_command', '{"b":2,"a":1}', '{"elapsed_s":2,"stdout":"ok"}'))

    def test_cancellation_between_sibling_tools_preserves_replayable_results(self):
        import threading
        cancelled = threading.Event()
        original = astra.ToolExecutor.execute
        def first(executor, name, args):
            result = original(executor, name, args)
            cancelled.set()
            return result
        calls = [astra.call_item('write_file', {'path': p, 'content': 'data'}, p) for p in ['first', 'skipped']]
        with patch.object(astra, 'DEFAULT_PROTOCOL', 'openai-chat'), patch.object(astra, 'call_subagent_api', return_value={'output': calls}) as model, \
                patch.object(astra.ToolExecutor, 'execute', first):
            text, err = astra.handle_tool_call('astra_run_task', {'task': 'work', 'cwd': str(self.home), 'session_id': 'cancel'}, cancel_event=cancelled)
        self.assertTrue(err); self.assertEqual(json.loads(text)['status'], 'cancelled'); model.assert_called_once()
        self.assertTrue((self.home/'first').is_file()); self.assertFalse((self.home/'skipped').exists())
        tail = astra._load_session('cancel').input_history[-4:]
        self.assertEqual([i['call_id'] for i in tail], ['first', 'skipped', 'first', 'skipped'])
        self.assertTrue(json.loads(tail[-2]['output'])['ok']); self.assertIn('cancelled', json.loads(tail[-1]['output'])['error'])

    def test_stdio_cancellation_ignores_late_model_result_and_eof_stops_worker(self):
        import threading
        from types import SimpleNamespace
        def record(**msg):
            return (json.dumps({'jsonrpc': '2.0', **msg}) + '\n').encode()
        for spawn in (False, True):
            sid = 'eof' if spawn else 'cancel-rpc'
            entered, release, closed, saved = (threading.Event() for _ in range(4))
            replies = []
            args = {'task': 'wait', 'cwd': str(self.home), 'session_id': sid}
            name = 'astra_spawn_worker' if spawn else 'astra_run_task'
            def messages():
                yield record(id='work', method='tools/call', params={'name': name, 'arguments': args})
                self.assertTrue(entered.wait(3), 'model request did not start')
                if not spawn:
                    yield record(method='notifications/cancelled', params={'requestId': 'work'})
                    self.assertTrue(saved.wait(3), 'cancelled turn waited for blocked transport')
                yield record(id=2, method='ping')
                # EOF cancels a worker too, even after its spawn RPC has returned.
            class Late(Response):
                def close(self):
                    super().close(); closed.set()
            def send(req):
                entered.set()
                if not release.wait(6):
                    raise AssertionError('blocked transport was not released')
                return Late({'output': [astra.call_item('write_file', {'path': 'late-file', 'content': 'wrong'}, 'late')]})
            write = astra._save_session
            def checkpoint(session):
                write(session); saved.set()
            with self.subTest(spawn=spawn), patch.object(astra.sys, 'stdin', SimpleNamespace(buffer=messages())), \
                    patch.object(astra, 'send_jsonrpc', side_effect=replies.append), patch.object(astra, '_save_session', side_effect=checkpoint), \
                    patch.object(astra, '_open_api_request', side_effect=send) as upstream:
                try:
                    astra.main()
                    self.assertTrue(saved.is_set())
                    self.assertIn(2, [r['id'] for r in replies])
                    if not spawn:
                        self.assertNotIn('work', [r['id'] for r in replies])
                    else:
                        worker = next(iter(astra.WORKERS.values()))
                        state = json.loads(worker.worker_file.read_bytes())
                        self.assertEqual((state['status'], state['result']['status']), ('failed', 'cancelled'))
                    self.assertFalse(any(i.get('type') == 'function_call' for i in astra._load_session(sid).input_history))
                finally:
                    release.set(); self.assertTrue(closed.wait(3))
                upstream.assert_called_once()
            self.assertFalse((self.home/'late-file').exists())

    def test_cancel_wait_does_not_cancel_background_work(self):
        import threading
        entered, release = threading.Event(), threading.Event()
        def model(**_):
            entered.set(); release.wait(5)
            return {'output_text': 'finished'}
        with patch.object(astra, 'call_subagent_api', side_effect=model):
            info = self.tool('astra_spawn_worker', {'task': 'inspect'})
            worker = astra.WORKERS[info['worker_id']]
            try:
                self.assertTrue(entered.wait(3))
                cancelled = threading.Event(); cancelled.set()
                text, err = astra.handle_tool_call('astra_wait_worker', {'worker_id': worker.worker_id}, cancel_event=cancelled)
                self.assertTrue(err); self.assertEqual(json.loads(text)['status'], 'cancelled')
                self.assertFalse(worker.cancel_event.is_set())
            finally:
                release.set(); self.assertTrue(worker.done_event.wait(3))
        self.assertEqual((worker.status, worker.result['final_response']), ('completed', 'finished'))

    def test_bad_step_caps_rejected_before_work(self):
        for name in ('astra_run_task', 'astra_spawn_worker'):
            for cap in (-1, False, True, '0', 1.5):
                with self.subTest(name=name, cap=cap):
                    text, error = astra.handle_tool_call(name, {'task': 'test', 'cwd': str(self.home), 'max_steps': cap})
                    self.assertTrue(error, text); self.assertIn('max_steps', text)
        self.assertFalse(astra.WORKERS); self.assertFalse(astra.SESSIONS)

    def test_bad_context_caps_rejected_before_work(self):
        with patch.object(astra, 'call_subagent_api') as model, patch.object(astra.threading.Thread, 'start') as start:
            for name in ('astra_run_task', 'astra_spawn_worker', 'astra_compact_session'):
                for cap in (None, False, True, '1000000', 5712.0, 5711, 1_000_001):
                    with self.subTest(tool=name, cap=cap):
                        args = {'session_id': 'bad-cap', 'max_context_tokens': cap}
                        if name != 'astra_compact_session':
                            args.update(task='inspect', cwd=str(self.home))
                        text, error = astra.handle_tool_call(name, args)
                        self.assertTrue(error, text)
                        self.assertIn('max_context_tokens', json.loads(text)['error'])
            model.assert_not_called()
            start.assert_not_called()
        self.assertFalse(astra.WORKERS)
        self.assertFalse(astra.SESSIONS)
        self.assertFalse((self.home / 'data').exists())

    def test_load_resume_and_round_trip_legacy_snapshot(self):
        file = astra._session_file('legacy')
        # v1.2 snapshots have explicit permission and accounting fields, but no routing fields.
        old = dict(session_id='legacy', cwd=str(self.home), mode='readonly', last_mode='readonly', reasoning_effort='max',
                   allow_outside_cwd=False, last_allow_outside_cwd=False, input_history=[{'role': 'user', 'content': 'old'}],
                   prompt_cache_key='v12-sticky', turns=4, files_changed=[], commands_run=[], total_input_tokens=32,
                   total_output_tokens=8, total_reasoning_tokens=2, total_cached_tokens=12, created_at=1.0, updated_at=2.0,
                   last_input_tokens=32, last_input_history_len=1, compactions=1, last_compacted_at=1.5, legacy_extra=123)
        file.write_text(json.dumps(old), encoding='utf-8')
        session = astra._load_session('legacy')
        self.assertEqual(session.chunk_compactions, 0)
        self.assertEqual((session.model, session.protocol, session.profile), (astra.DEFAULT_MODEL, astra.DEFAULT_PROTOCOL, 'default'))
        with patch.object(astra, 'call_subagent_api', return_value={'output': [astra.message('new')]}) as call:
            self.tool('astra_run_task', {'session_id': 'legacy', 'task': 'continue', 'mode': 'readonly'})
        self.assertEqual(call.call_args.kwargs['prompt_cache_key'], 'v12-sticky')
        saved = json.loads(file.read_text(encoding='utf-8'))
        self.assertEqual((saved['turns'], saved['legacy_extra'], saved['total_cached_tokens']), (5, 123, 12))
        self.assertEqual(saved['input_history'][0], old['input_history'][0])
        self.assertEqual(self.tool('astra_list_sessions')['sessions'][0]['api_format'], astra.DEFAULT_PROTOCOL)

    def test_list_and_resume_snapshot_with_noncanonical_cwd(self):
        alias = Path(self.temp.name)
        if alias == self.home:  # Exercise an equivalent spelling even without NTFS short names.
            alias = self.home / '..' / self.home.name
        session = astra.AstraSession('legacy-alias', str(alias), 'readonly', 'none', False)
        astra._save_session(session)

        rows = self.tool('astra_list_sessions', {'cwd': str(self.home)})['sessions']
        self.assertEqual([r['session_id'] for r in rows], [session.session_id])
        other = self.home / 'other'
        other.mkdir()
        self.assertEqual(self.tool('astra_list_sessions', {'cwd': str(other)})['sessions'], [])
        with patch.object(astra, 'call_subagent_api', return_value={'output_text': 'ok'}):
            resumed = self.tool('astra_run_task', {'session_id': session.session_id, 'task': 'resume', 'mode': 'readonly'})
            with self.assertRaisesRegex(ValueError, 'different workspace'):
                astra.run_astra_agent_turn(task='resume', cwd=str(other), session_id=session.session_id)
        self.assertEqual(resumed['prompt_cache_key'], session.prompt_cache_key)
        self.assertEqual(astra._load_session(session.session_id).cwd, str(alias))

    def test_spawn_publishes_progress_and_watcher_returns_full_report(self):
        import threading
        entered, release = threading.Event(), threading.Event()
        saved = []
        write = astra._save_worker
        def observe(worker):
            write(worker)
            state = json.loads(worker.worker_file.read_bytes())
            saved.append((state['steps_used'], state['status'], worker.done_event.is_set()))
        def gateway(**kwargs):
            if not any(i.get('type') == 'function_call_output' for i in kwargs['input_items']):
                return {'output': [astra.call_item('compact_context', {'action': 'set_limit', 'max_context_tokens': 512_000}, 'set')]}
            entered.set()
            if not release.wait(10):
                raise TimeoutError('test did not release worker')
            return {'output_text': 'full report: \u5b8c\u6210'}
        data = self.home / 'plugin data'
        watcher_env = {**os.environ, 'PLUGIN_DATA': str(self.home / 'unrelated'), 'ASTRA_API_KEY': ''}
        with patch.dict(os.environ, {'PLUGIN_DATA': str(data)}), patch.object(astra, '_save_worker', side_effect=observe), patch.object(astra, 'call_subagent_api', side_effect=gateway):
            info = self.tool('astra_spawn_worker', {'worker_name': 'docs', 'task': 'inspect'})
            wid = info['worker_id']; path = Path(info['worker_file'])
            try:
                self.assertEqual(path, data / 'workers' / (wid + '.json'))
                self.assertTrue(entered.wait(10)); running = json.loads(path.read_bytes())
                self.assertEqual((running['status'], running['steps_used'], running['owner_pid']), ('running', 2, os.getpid()))
                self.assertIsNone(running['finished_at']); self.assertIsNone(running['result'])
                self.assertEqual((info['context_limit_tokens'], running['context_limit_tokens']), (astra.MAX_CONTEXT_TOKENS, 512_000))
                self.assertEqual(self.tool('astra_worker_status', {'worker_id': wid})['context_limit_tokens'], 512_000)
                with subprocess.Popen(info['watch_argv'] + ['--poll-interval', '0.05'], cwd=self.home, env=watcher_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as watcher:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            watcher.wait(timeout=0.2)
                        release.set(); out, err = watcher.communicate(timeout=10)
                    finally:
                        if watcher.poll() is None:
                            watcher.kill()
                self.assertEqual(watcher.returncode, 0, err)
            finally:
                release.set(); self.assertTrue(astra.WORKERS[wid].done_event.wait(10))
        final = json.loads(path.read_bytes()); self.assertEqual(json.loads(out), final)
        self.assertEqual(final['result']['final_response'], 'full report: \u5b8c\u6210')
        self.assertEqual((final['context_limit_tokens'], final['result']['context_limit_tokens']), (512_000, 512_000))
        self.assertEqual(saved, [(0, 'running', False), (1, 'running', False), (2, 'running', False), (2, 'completed', False)])
        self.assertEqual(self.tool('astra_worker_status', {'worker_id': wid}), final)
        proc = subprocess.run([*astra.SHELL_PREFIX, info['watch_command']], cwd=self.home, env=watcher_env, capture_output=True, text=True, timeout=30, check=True)
        self.assertEqual(json.loads(proc.stdout), final)

    def test_failed_report_and_shell_metacharacters_in_data_path(self):
        data = self.home / "it's a $literal (not %TEMP%)"
        with patch.dict(os.environ, {'PLUGIN_DATA': str(data)}), patch.object(astra, 'call_subagent_api', side_effect=RuntimeError('offline')):
            info = self.tool('astra_spawn_worker', {'task': 'inspect'})
            self.assertTrue(astra.WORKERS[info['worker_id']].done_event.wait(10))
        if os.name == 'nt':
            import shutil
            shells = [[exe, '-NoProfile', '-NonInteractive', '-Command'] for name in ('powershell.exe', 'pwsh.exe')
                      if (exe := shutil.which(name))]
            self.assertTrue(shells, 'A PowerShell host is required on Windows')
        else:
            shells = [['/bin/sh', '-c']]
        for shell in shells:
            with self.subTest(shell=shell[0]):
                proc = subprocess.run([*shell, info['watch_command']], cwd=self.home, capture_output=True, text=True, timeout=30)
                self.assertEqual(proc.returncode, 1, (proc.stdout, proc.stderr))
                state = json.loads(proc.stdout)
                self.assertEqual((state['status'], state['error']), ('failed', 'RuntimeError: offline'))
                self.assertEqual(state, json.loads(Path(info['worker_file']).read_bytes()))

    def test_cli_wait_all_any_and_dead_owner(self):
        def cli(*args):
            return subprocess.run([sys.executable, astra.__file__, '--wait-worker', *args], cwd=self.home, capture_output=True, text=True, timeout=10)
        directory = astra._plugin_data_subdir('workers')
        def put(wid, **values):
            astra._write_json_atomic(directory / (wid + '.json'), {'worker_id': wid, **values})
        put('a', status='running', owner_pid=os.getpid()); put('b', status='completed', result={'final_response': 'ready'})
        any_done = cli('a', 'b', '--any'); self.assertEqual(any_done.returncode, 0, any_done.stderr)
        self.assertEqual([w['worker_id'] for w in json.loads(any_done.stdout)['workers']], ['b'])
        with subprocess.Popen([sys.executable, '-c', 'pass']) as owner:
            owner.wait(timeout=10); put('a', status='running', owner_pid=owner.pid)
            both = cli('a', 'b'); self.assertEqual(both.returncode, 1, both.stderr)
        a, b = json.loads(both.stdout)['workers']; self.assertEqual((a['status'], b['status']), ('failed', 'completed'))
        self.assertIn('MCP server exited', a['error']); self.assertEqual(b['result']['final_response'], 'ready')
        for args in [('../escape',), ('missing',), ('a', '--poll-interval', 'nan')]:
            with self.subTest(args=args):
                self.assertEqual(cli(*args).returncode, 2)

    def test_multi_worker_watch_reports_bad_inputs_without_losing_good_results(self):
        directory = astra._plugin_data_subdir('workers')
        astra._write_json_atomic(directory / 'good.json', {'worker_id': 'good', 'status': 'completed', 'result': {'final_response': 'kept'}})
        (directory / 'broken.json').write_bytes(b'{')
        (directory / 'wrong.json').write_text('{"worker_id":"other","status":"completed"}', encoding='utf-8')
        ids = ['broken', 'missing', 'good', 'wrong']
        for flags in ([], ['--any']):
            proc = subprocess.run([sys.executable, '-B', astra.__file__, '--wait-worker', *ids, *flags],
                                  cwd=self.home, capture_output=True, text=True, timeout=5)
            self.assertEqual((proc.returncode, proc.stderr), (1, ''))
            reports = json.loads(proc.stdout)['workers']
            self.assertEqual([r['worker_id'] for r in reports], ids)
            self.assertEqual([r['status'] for r in reports], ['failed', 'failed', 'completed', 'failed'])
            self.assertEqual(reports[2]['result']['final_response'], 'kept')
            self.assertTrue(all(r['error'] for r in reports if r['status'] == 'failed'))

    def test_pruning_keeps_running_workers_and_newest_100_finished(self):
        directory = astra._plugin_data_subdir('workers')
        for n in range(103):
            astra._write_json_atomic(directory / f'{n}.json', {'worker_id': str(n), 'status': 'completed' if n % 2 else 'failed', 'finished_at': n})
        astra._write_json_atomic(directory / 'live.json', {'worker_id': 'live', 'status': 'running', 'started_at': 0})
        astra._prune_worker_files(directory)
        self.assertEqual({p.stem for p in directory.glob('*.json')}, {'live', *(str(n) for n in range(3, 103))})

    def test_override_sticks_across_workers_and_new_sessions_get_the_default(self):
        with patch.object(astra, 'ALLOW_MODEL_OVERRIDE', True), patch.object(astra, 'DEFAULT_PROTOCOL', 'openai-chat'), patch.object(astra, 'call_subagent_api', return_value={'output': [astra.message('ok')]}) as call:
            first = self.tool('astra_run_task', {'task': 'test', 'model': 'custom-model'})
            sid = first['session_id']
            astra.SESSIONS.clear()
            with patch.object(astra, 'DEFAULT_PROTOCOL', 'gemini-native'):
                second = self.tool('astra_spawn_worker', {'task': 'next', 'session_id': sid, 'worker_name': 'docs'})
            done = self.tool('astra_wait_worker', {'worker_id': second['worker_id']})
            self.assertEqual((done['model'], done['api_format'], done['worker_name'], done['status']), ('custom-model', 'openai-chat', 'docs', 'completed'))
            self.assertEqual((second['model'], second['api_format']), ('custom-model', 'openai-chat'))
            self.assertEqual(self.tool('astra_worker_status', {'worker_id': second['worker_id']})['result']['model'], 'custom-model')
            self.assertEqual(astra._load_session(sid).turns, 2)
            self.assertEqual(call.call_args_list[0].kwargs['prompt_cache_key'], call.call_args_list[1].kwargs['prompt_cache_key'])
            new = self.tool('astra_run_task', {'task': 'separate'})
            self.assertEqual(new['model'], astra.DEFAULT_MODEL)
            self.assertNotEqual(first['prompt_cache_key'], new['prompt_cache_key'])
            self.assertIn('model=custom-model api_format=openai-chat', Path(first['log_file']).read_text(encoding='utf-8'))
        with patch.object(astra, 'ALLOW_MODEL_OVERRIDE', False), patch.object(astra, 'call_subagent_api', return_value={'output': [astra.message('ok')]}) as call:
            for name in ['astra_run_task', 'astra_spawn_worker']:
                for model in ['blocked', '', 'bad\nname', None]:
                    text, error = astra.handle_tool_call(name, {'session_id': sid, 'task': 'test', 'cwd': str(self.home), 'model': model})
                    self.assertTrue(error); self.assertIn('ValueError', text)
            call.assert_not_called()
            self.assertEqual(len(astra.WORKERS), 1)
            with self.assertRaises(ValueError):
                astra.run_astra_agent_turn(task='test', cwd=str(self.home), model='blocked')
            self.assertEqual(self.tool('astra_run_task', {'session_id': sid, 'task': 'continue'})['model'], 'custom-model')

    def test_host_context_limit_persists_across_tasks_workers_and_reload(self):
        with patch.object(astra, 'ALLOW_MODEL_COMPACTION', False), patch.object(astra, 'call_subagent_api', return_value={'output_text': 'ok'}):
            # Host control is independent of model compaction permissions.
            first = self.tool('astra_run_task', {'task': 'new', 'max_context_tokens': 1_000_000})
            sid, key = first['session_id'], first['prompt_cache_key']
            self.assertEqual(first['context_limit_tokens'], 1_000_000)
            for tool, override, expected in [('astra_spawn_worker', {}, 1_000_000),
                                             ('astra_run_task', {'max_context_tokens': 64_000}, 64_000),
                                             ('astra_spawn_worker', {'max_context_tokens': 600_000}, 600_000),
                                             ('astra_run_task', {}, 600_000)]:
                with self.subTest(tool=tool, override=override):
                    astra.SESSIONS.clear()  # Each continuation must recover the cap from disk.
                    r = self.tool(tool, {'task': 'continue', 'session_id': sid, **override})
                    self.assertEqual(r['context_limit_tokens'], expected)
                    if tool == 'astra_spawn_worker':
                        done = self.tool('astra_wait_worker', {'worker_id': r['worker_id'], 'timeout_seconds': 5})
                        r = done['result']
                        self.assertEqual((done['context_limit_tokens'], r['context_limit_tokens']), (expected, expected))
                    self.assertEqual(r['prompt_cache_key'], key)
                    self.assertEqual(astra._load_session(sid).max_context_tokens, expected)
            other = self.tool('astra_spawn_worker', {'task': 'separate', 'max_context_tokens': 5712})
            self.tool('astra_wait_worker', {'worker_id': other['worker_id'], 'timeout_seconds': 5})
            self.assertEqual(astra._load_session(other['session_id']).max_context_tokens, 5712)
            fresh = self.tool('astra_run_task', {'task': 'use default'})
            self.assertIsNone(astra._load_session(fresh['session_id']).max_context_tokens)
            self.assertEqual(fresh['context_limit_tokens'], astra.MAX_CONTEXT_TOKENS)

    def test_automatic_and_offline_compaction_keep_identity(self):
        s = astra.AstraSession('compact', str(self.home), 'readonly', 'none', False, model='summarizer', protocol='openai-chat',
                               input_history=[{'role': 'developer', 'content': 'prefix'}, {'role': 'user', 'content': 'previous ' * 4000}], last_input_tokens=272000, last_input_history_len=2)
        astra._save_session(s)
        sticky = s.prompt_cache_key
        with patch.object(astra, 'call_subagent_api', side_effect=[{'output_text': 'earlier decisions'}, {'output': [astra.message('answer')]}]) as call:
            result = self.tool('astra_run_task', {'task': 'continue', 'session_id': s.session_id, 'mode': 'readonly', 'reasoning_effort': 'none'})
            self.assertEqual(result['compactions_this_turn'], 1)
            for c in call.call_args_list:
                self.assertEqual((c.kwargs['prompt_cache_key'], c.kwargs['model'], c.kwargs['protocol']), (sticky, 'summarizer', 'openai-chat'))
            self.assertEqual(call.call_args_list[0].kwargs['tools'], [])
            self.assertEqual(call.call_args_list[0].kwargs['reasoning_effort'], 'none')
        with patch.object(astra, 'call_subagent_api', side_effect=OSError('offline')):
            report, = self.tool('astra_compact_session', {'session_id': s.session_id, 'force': True})['compacted']
            self.assertEqual(report['method'], 'deterministic')
            saved = astra._load_session(s.session_id)
            self.assertEqual(saved.prompt_cache_key, sticky)
            self.assertIn('earlier decisions', json.dumps(saved.input_history))

    def test_workspace_edits_are_local_and_readonly_is_enforced(self):
        e = astra.ToolExecutor(str(self.home), 'edit', False, lambda _: None)
        self.assertTrue(json.loads(e.execute('write_file', json.dumps({'path': 'project/notes.txt', 'content': 'one'})))['ok'])
        self.assertTrue(json.loads(e.execute('edit_file', json.dumps({'path': 'project/notes.txt', 'old_text': 'one', 'new_text': 'two'})))['ok'])
        self.assertIn('L1: two', e.execute('read_file', '{"path":"project/notes.txt"}'))
        e.mode = 'readonly'
        protected = self.home / '.cc-switch' / 'config'
        protected.parent.mkdir(); protected.write_text('not-for-the-subagent', encoding='utf-8')
        for tool, args in [('write_file', {'path': 'test', 'content': 'x'}), ('read_file', {'path': '../outside'}), ('read_file', {'path': '.cc-switch/config'})]:
            self.assertIn('error', json.loads(e.execute(tool, json.dumps(args))))
        with self.assertRaises(ValueError):
            astra._session_file('../escape')

    def test_workspace_alias_and_canonical_containment(self):
        # A symlinked workspace (like /var/folders on macOS) is one canonical root.
        real, outside, alias = self.home/'workspace', self.home/'workspace-sibling', self.home/'alias'
        real.mkdir(); outside.mkdir()
        def dir_link(link, target):
            try:
                link.symlink_to(target, target_is_directory=True)
            except OSError as exc:
                if os.name != 'nt' or exc.winerror != 1314:
                    raise
                import _winapi
                _winapi.CreateJunction(str(target), str(link))
        dir_link(alias, real)
        dir_link(real/'other', outside)
        protected = real/'.cc-switch'
        protected.mkdir()
        dir_link(real/'indirect', protected)
        (outside/'sibling.txt').write_text('sibling marker', encoding='utf-8')
        executor = astra.ToolExecutor(str(alias), 'edit', False, lambda _: None)
        self.assertEqual(executor.root, real.resolve())
        self.assertTrue(json.loads(executor.execute('write_file', json.dumps({'path': str(alias/'inside'), 'content': 'kept'})))['ok'])
        self.assertEqual((real/'inside').read_text(), 'kept')
        for path in ('other/new', 'indirect/new', '../workspace-sibling/new'):
            with self.subTest(path=path), self.assertRaises(PermissionError):
                executor._resolve_path(path)
        self.assertNotIn('other', executor._list_dir('.', 1, 20))
        self.assertNotIn('sibling marker', executor._search_files('marker', '.', '*', 20))
        executor.allow_outside_cwd = True
        self.assertIn(str(outside/'sibling.txt'), executor._search_files('marker', str(outside), '*.txt', 20))
        with self.assertRaises(PermissionError):
            executor._resolve_path('indirect/protected')

    def test_agent_executes_tool_then_returns_final_text(self):
        replies = [{'output': [astra.call_item('list_dir', {'path': '.'}, 'cid')]}, {'output': [astra.message('finished')]}]
        with patch.object(astra, 'call_subagent_api', side_effect=replies):
            result = self.tool('astra_run_task', {'task': 'inspect', 'mode': 'readonly'})
        self.assertEqual(result['final_response'], 'finished')
        history = astra._load_session(result['session_id']).input_history
        self.assertEqual((history[-2]['type'], history[-2]['call_id']), ('function_call_output', 'cid'))

    def test_run_command_executes_in_edit_and_never_starts_in_readonly(self):
        command = 'echo astra-local-command-check'
        for mode in ['edit', 'readonly']:
            calls = [{'output': [astra.call_item('run_command', {'command': command}, 'cmd')]}, {'output': [astra.message('reviewed')]}]
            with patch.object(astra, 'call_subagent_api', side_effect=calls):
                r = self.tool('astra_run_task', {'task': 'verify', 'mode': mode, 'max_steps': 2})
            s = astra._load_session(r['session_id'])
            out = json.loads(s.input_history[-2]['output'])
            self.assertEqual(s.commands_run, r['commands_run'])
            if mode == 'edit':
                self.assertEqual(out['stdout'].strip(), 'astra-local-command-check'); self.assertEqual(out['exit_code'], 0)
                self.assertEqual((s.commands_run[0]['cwd'], s.commands_run[0]['command']), (str(self.home), command))
            else:
                self.assertIn('disabled in readonly mode', out['error']); self.assertEqual(s.commands_run, [])

    def test_aliases_resolve_late_for_new_sessions_and_wire_requests(self):
        for alias in ['DEFAULT_MODEL', 'LOCKED_MODEL']:
            with patch.object(astra, alias, 'patched-local-model'), patch.object(astra.urllib.request, 'urlopen', side_effect=lambda *a, **kw: response()) as send:
                r = self.tool('astra_run_task', {'task': 'default'})
                self.assertEqual(r['model'], 'patched-local-model')
                self.assertEqual(json.loads(send.call_args.args[0].data)['model'], 'patched-local-model')
                astra.call_astra_responses_api([], reasoning_effort='none')
                self.assertEqual(json.loads(send.call_args.args[0].data)['model'], 'patched-local-model')

    def test_plugin_data_precedence_and_same_session_from_another_process(self):
        del os.environ['PLUGIN_DATA']
        store = self.home / '.gemini/antigravity/plugin_data/gpt-astra-subagent'
        self.assertEqual(astra._resolve_sessions_dir(), store / 'sessions')
        with patch.object(astra.urllib.request, 'urlopen', side_effect=lambda *a, **kw: response()):
            r = self.tool('astra_run_task', {'task': 'start', 'session_id': 'shared'})
            cmd = [sys.executable, astra.__file__, '--compact-over-limit', '--session-id', 'shared', '--force']
            proc = subprocess.run(cmd, cwd=self.home, env={**os.environ, 'ASTRA_BASE_URL': 'offline://test'}, capture_output=True, text=True, check=True, timeout=15)
            self.assertEqual(len(json.loads(proc.stdout)['compacted']), 1)
            self.assertEqual(self.tool('astra_list_sessions')['sessions'][0]['compactions'], 1)
            self.assertEqual(self.tool('astra_run_task', {'task': 'resume', 'session_id': 'shared'})['prompt_cache_key'], r['prompt_cache_key'])
        self.assertEqual(astra._load_session('shared').compactions, 1)
        with astra._session_lease('shared'), self.assertRaisesRegex(ValueError, 'busy'):
            astra.astra_compact_session('shared', force=True)
        with patch.dict(os.environ, PLUGIN_DATA=str(self.home / 'explicit')):
            self.assertEqual(astra._resolve_log_dir(), self.home / 'explicit/logs')

    def test_native_adapters_replay_parallel_calls_as_one_turn(self):
        for protocol in ('openai-chat', 'anthropic-messages', 'gemini-native'):
            calls = [astra.call_item('list_dir', {}, 'a'), astra.call_item('list_dir', {}, 'b')]
            with patch.object(astra, 'DEFAULT_PROTOCOL', protocol), patch.object(astra, 'call_subagent_api', side_effect=[{'output': calls}, {'output': [astra.message('checked')]}]):
                r = self.tool('astra_run_task', {'task': 'inspect', 'mode': 'readonly'})
            _, turns = astra._translate(astra._load_session(r['session_id']).input_history, '', protocol)
            if protocol == 'openai-chat':
                self.assertEqual([t['role'] for t in turns], ['user', 'assistant', 'tool', 'tool', 'assistant'])
                self.assertEqual([c['id'] for c in turns[1]['tool_calls']], ['a', 'b'])
            else:
                self.assertEqual([t['role'] for t in turns], ['user', 'assistant', 'user', 'assistant'] if protocol == 'anthropic-messages' else ['user', 'model', 'user', 'model'])
                self.assertEqual(len(turns[2].get('content', turns[2].get('parts'))), 2)

    def test_encrypted_reasoning_and_native_call_metadata_survive_the_agent_loop(self):
        reason = {'type': 'reasoning', 'summary': [{'text': 'short'}], 'encrypted_content': 'opaque-data'}
        fc = astra.call_item('list_dir', {}, 'native-call', thoughtSignature='signed-part', gemini_call_id='native-call')
        for protocol in ['openai-responses', 'gemini-native']:
            with patch.object(astra, 'DEFAULT_PROTOCOL', protocol), patch.object(astra, 'call_subagent_api', side_effect=[{'output': [reason, fc]}, {'output': [astra.message('ok')]}]):
                r = self.tool('astra_run_task', {'task': 'list', 'mode': 'readonly'})
            history = astra._load_session(r['session_id']).input_history
            self.assertIn(reason, history)
            _, turns = astra._translate(history, '', 'gemini-native')
            self.assertNotIn('opaque-data', json.dumps(turns))
            if protocol == 'gemini-native':
                native = [p for t in turns for p in t['parts'] if 'functionCall' in p][0]
                self.assertEqual((native['thoughtSignature'], native['functionCall']['id']), ('signed-part', 'native-call'))


def response(output=None, *, tokens=100, cached=80, out=10, reasoning=3):
    if output is None:
        output = [{"type": "message", "content": [{"type": "output_text", "text": "done"}]}]
    body = {
        "status": "completed",
        "output": output,
        "usage": {
            "input_tokens": tokens, "input_tokens_details": {"cached_tokens": cached},
            "output_tokens": out, "output_tokens_details": {"reasoning_tokens": reasoning},
        },
    }
    stream = io.BytesIO(json.dumps(body).encode("utf-8"))
    stream.headers = {"Content-Type": "application/json"}
    return stream


def wire(items):
    return json.dumps(items, ensure_ascii=False).encode("utf-8")


class SessionCacheTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.cwd = (self.root / "Workspace").resolve()
        self.cwd.mkdir()
        self.data = self.root / "plugin-data"
        for p in (patch.dict(os.environ, PHUKET_SWITCH_USER_HOME=str(self.root), PLUGIN_DATA=str(self.data), ASTRA_API_KEY="offline-test"),
                  patch.object(astra, "DEFAULT_BASE_URL", "https://api.example.invalid/v1"), patch.object(astra, "SESSIONS", {})):
            p.start()
            self.addCleanup(p.stop)
        http = patch.object(astra.urllib.request, "urlopen", side_effect=lambda *a, **kw: response())
        self.urlopen = http.start()
        self.addCleanup(http.stop)

    def turn(self, task, **kwargs):
        return astra.run_astra_agent_turn(task=task, cwd=str(self.cwd), **kwargs)

    def snapshot(self, sid):
        return json.loads((self.data / "sessions" / f"{sid}.json").read_text(encoding="utf-8"))

    def listing(self, **args):
        text, error = astra.handle_tool_call("astra_list_sessions", args)
        self.assertFalse(error, text)
        return json.loads(text)["sessions"]

    def test_canonical_tools_and_readonly_enforcement(self):
        tools = astra.build_openai_tools("edit")
        self.assertEqual([t["name"] for t in tools], [
            "list_dir", "read_file", "search_files", "write_file", "edit_file", "run_command", "compact_context",
        ])
        self.assertEqual(len(astra.build_openai_tools('edit', allow_model_compaction=False)), 6)
        self.assertEqual(len(astra.build_openai_tools('readonly', allow_model_compaction=True)), 7)
        context = tools[-1]['parameters']['properties']
        self.assertEqual(set(context['action']['enum']), {'compact', 'status', 'set_limit'})
        cap = context['max_context_tokens']
        self.assertEqual((cap['type'], cap['minimum'], cap['maximum']), ('integer', 5712, 1_000_000))
        self.assertEqual(wire(tools), wire(astra.build_openai_tools("readonly")))
        executor = astra.ToolExecutor(str(self.cwd), mode="readonly", allow_outside_cwd=False, logger=lambda msg: None)
        for name, args in [
            ("write_file", {"path": "a", "content": "one"}),
            ("edit_file", {"path": "a", "old_text": "one", "new_text": "two"}),
            ("run_command", {"command": "echo unexpected"}),
        ]:
            with self.subTest(tool=name):
                self.assertIn("disabled in readonly mode", json.loads(executor.execute(name, json.dumps(args)))["error"])
        self.assertFalse((self.cwd / "a").exists())
        self.assertEqual(executor.commands_run, [])

    def test_sticky_request_and_append_only_history_across_restart(self):
        first = self.turn("plan \u03bb")
        sid, key = first["session_id"], first["prompt_cache_key"]
        self.assertEqual(str(uuid.UUID(key, version=4)), key)
        session = astra.SESSIONS[sid]
        original = session.input_history[0]
        self.assertEqual(original["role"], "developer")
        previous = wire(session.input_history)
        self.turn("review", session_id=sid, mode="readonly")
        sent = json.loads(self.urlopen.call_args.args[0].data)["input"]
        self.assertIs(session.input_history[0], original)
        self.assertEqual(wire(sent[:-2]), previous)
        self.assertEqual(sent[-2]["role"], "developer")
        self.assertIn("readonly", sent[-2]["content"].lower())
        self.assertEqual(sent[-1], {"role": "user", "content": "review"})

        saved = self.snapshot(sid)
        self.assertEqual(saved["prompt_cache_key"], key)
        self.assertEqual(wire(saved["input_history"]), wire(session.input_history))
        self.assertEqual(saved["last_mode"], "readonly")
        self.assertFalse(saved["last_allow_outside_cwd"])
        astra.SESSIONS.clear()  # Next turn must recover exclusively from disk.
        third = self.turn("inspect sibling", session_id=sid, mode="readonly", allow_outside_cwd=True)
        self.assertEqual(third["prompt_cache_key"], key)
        sent = json.loads(self.urlopen.call_args.args[0].data)["input"]
        self.assertEqual(wire(sent[:-2]), wire(saved["input_history"]))
        self.assertEqual(sent[-2]["role"], "developer")
        self.assertIn("outside cwd", sent[-2]["content"])
        self.assertEqual(sent[-1]["content"], "inspect sibling")
        previous = wire(astra.SESSIONS[sid].input_history)
        self.turn("verify", session_id=sid, mode="readonly", allow_outside_cwd=True)
        sent = json.loads(self.urlopen.call_args.args[0].data)["input"]
        self.assertEqual(wire(sent[:-1]), previous)  # Unchanged settings add no developer item.
        for call in self.urlopen.call_args_list:
            req = call.args[0]
            payload = json.loads(req.data)
            headers = {k.lower(): v for k, v in req.header_items()}
            self.assertEqual(payload["prompt_cache_key"], key)
            self.assertEqual(headers["session_id"], key)
            self.assertNotIn("instructions", payload)
            self.assertNotIn("x-codex-turn-state", headers)
            self.assertEqual(wire(payload["tools"]), wire(astra.build_openai_tools("edit")))

    def test_step_cap_checkpoints_tools_and_weighted_usage(self):
        write = {"type": "function_call", "call_id": "a", "name": "write_file",
                 "arguments": json.dumps({"path": "note", "content": "hello"})}
        read = {"type": "function_call", "call_id": "b", "name": "read_file",
                "arguments": json.dumps({"path": "note"})}
        self.urlopen.side_effect = [response([write], tokens=50, cached=5), response([read], tokens=150, cached=120)]
        result = self.turn("write and check", max_steps=2)
        self.assertEqual(result["status"], "max_steps_reached")
        self.assertEqual(result["usage"]["cache_hit_rate_pct"], 62.5)
        log = Path(result["log_file"]).read_text(encoding="utf-8")
        self.assertIn("STEP 1 USAGE in=50 cached=5 (10.0%) out=10 reason=3", log)
        self.assertIn("STEP 2 USAGE in=150 cached=120 (80.0%) out=10 reason=3", log)
        sid = result["session_id"]
        saved = self.snapshot(sid)
        self.assertEqual(saved["input_history"][-1]["type"], "function_call_output")
        self.assertEqual(saved["files_changed"], [str(self.cwd / "note")])
        astra.SESSIONS.clear()
        self.urlopen.side_effect = [response(tokens=0, cached=0)]
        resumed = self.turn("finish", session_id=sid)
        self.assertEqual(resumed["usage"]["cache_hit_rate_pct"], 0.0)
        self.assertEqual(resumed["prompt_cache_key"], saved["prompt_cache_key"])
        row, = self.listing(cwd=str(self.cwd))
        self.assertEqual(row["total_tokens"], {"input": 200, "cached": 125, "output": 30, "reasoning": 9})
        self.assertEqual(row["cache_hit_rate_pct"], 62.5)
        self.assertEqual(row["turns"], 2)

    def test_list_filters_disk_and_memory_before_sort_and_limit(self):
        for n in range(32):
            session = astra.AstraSession(f"saved-{n}", str(self.cwd), "edit", "max", False, updated_at=float(n))
            astra._save_session(session)
        astra.SESSIONS[session.session_id] = session  # Same ID on disk and in memory.
        live = astra.AstraSession("live-only", str(self.cwd), "edit", "max", False, updated_at=40)
        astra.SESSIONS[live.session_id] = live
        other = astra.AstraSession("other", str(self.root), "edit", "max", False, updated_at=50)
        astra._save_session(other)
        path = str(self.cwd / ".." / self.cwd.name)
        rows = self.listing(cwd=path.swapcase() if os.name == "nt" else path)
        self.assertEqual([r["session_id"] for r in rows], ["live-only"] + [f"saved-{n}" for n in range(31, 2, -1)])
        self.assertEqual(self.listing()[0]["session_id"], "other")
        self.assertEqual(self.listing(cwd=str(self.data)), [])

    def test_unsafe_ids_and_failed_atomic_replace(self):
        for sid in ("../escape", r"..\escape", "bad id", "", "x\n"):
            with self.subTest(sid=sid), self.assertRaises(ValueError):
                self.turn("invalid", session_id=sid)
        self.urlopen.assert_not_called()
        sid = self.turn("save", session_id="safe.1_A-b")["session_id"]
        before = self.snapshot(sid)
        with patch.object(astra.os, "replace", side_effect=OSError("failed rename")), self.assertRaises(OSError):
            self.turn("fail to commit", session_id=sid)
        self.assertEqual(self.snapshot(sid), before)
        self.assertEqual(list((self.data / "sessions").glob("*.tmp")), [])


    def make_session(self, sid, *items, **kwargs):
        return astra.AstraSession(sid, str(self.cwd), "readonly", "max", False,
                                  input_history=[{"role": "developer", "content": "original prefix"}, *items], **kwargs)

    def test_legacy_snapshot_defaults_only_post_v11_fields(self):
        sid = self.turn("old user request")["session_id"]
        path = astra._session_file(sid)
        old = self.snapshot(sid)
        # The fixture represents v1.1, predating both the v1.2 counters and v1.3 routing fields.
        for key in ("last_input_tokens", "last_input_history_len", "compactions", "last_compacted_at", "model", "protocol",
                    "chunk_compactions", "max_context_tokens", "profile", "cache_endpoint"):
            del old[key]
        path.write_text(json.dumps(old), encoding="utf-8")
        astra.SESSIONS.clear()
        loaded = astra._load_session(sid)
        self.assertEqual((loaded.last_input_tokens, loaded.last_input_history_len, loaded.compactions,
                          loaded.last_compacted_at), (0, 0, 0, None))
        self.assertEqual((loaded.chunk_compactions, loaded.compactions, loaded.max_context_tokens), (0, 0, None))
        self.assertEqual(astra._chunk_status(loaded)['context_limit_tokens'], astra.MAX_CONTEXT_TOKENS)
        self.assertEqual(loaded.input_history, old["input_history"])
        self.assertEqual(self.turn("resume", session_id=sid)["prompt_cache_key"], old["prompt_cache_key"])
        for key in old:
            with self.subTest(missing=key):
                path.write_text(json.dumps({k: v for k, v in old.items() if k != key}), encoding="utf-8")
                with self.assertRaises((KeyError, ValueError)):
                    astra._load_session(sid)
        for key, bad in (("allow_outside_cwd", "false"), ("input_history", [None]), ("last_input_tokens", -1), ("chunk_compactions", False)):
            with self.subTest(malformed=key):
                path.write_text(json.dumps({**old, key: bad}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    astra._load_session(sid)

    def test_bad_saved_cap_falls_back_without_discarding_history(self):
        disk = self.make_session('bad-cap', astra.message('saved work', 'user'), max_context_tokens=1_000_000)
        astra._save_session(disk)
        state = self.snapshot(disk.session_id)
        path = astra._session_file(disk.session_id)
        for bad in (True, '750000', 30000.5, 1_000_001, 5711):
            with self.subTest(cap=bad):
                path.write_text(json.dumps({**state, 'max_context_tokens': bad}), encoding='utf-8')
                loaded = astra._load_session(disk.session_id)
                self.assertIsNone(loaded.max_context_tokens)
                self.assertEqual(loaded.input_history, disk.input_history)
                self.assertEqual(loaded.prompt_cache_key, disk.prompt_cache_key)
                row, = self.listing()
                self.assertEqual(row['context_limit_tokens'], astra.MAX_CONTEXT_TOKENS)
        self.assertEqual(self.turn('resume', session_id=disk.session_id)['prompt_cache_key'], disk.prompt_cache_key)
        self.assertIsNone(self.snapshot(disk.session_id)['max_context_tokens'])

    def test_estimates_use_unicode_opaque_discount_and_last_measured_prefix(self):
        self.assertEqual(astra.estimate_text_tokens("ASCII" + "\u754c" * 8), int(5 / 3.2 + 8 * 1.2))
        reason = {"type": "reasoning", "summary": [{"text": "abc"}], "encrypted_content": "x" * 151}
        self.assertEqual(astra.estimate_item_tokens(reason), 16 + astra.estimate_text_tokens(json.dumps(reason["summary"])) + 10)
        user = {"role": "user", "content": "\u754c" * 1000}
        cost = 12 + astra.estimate_text_tokens(json.dumps(user, ensure_ascii=False))
        self.assertEqual(astra.estimate_item_tokens(user), cost)
        s = self.make_session("estimate", reason, user, last_input_tokens=123456, last_input_history_len=2)
        self.assertEqual(astra.estimate_session_context_tokens(s), 123456 + cost)
        heur = 5200 + sum(map(astra.estimate_item_tokens, s.input_history))
        s.last_input_history_len = 4  # Not a prefix of this history.
        self.assertEqual(astra.estimate_session_context_tokens(s), heur)
        s.last_input_history_len, s.last_input_tokens = 2, 5
        self.assertEqual(astra.estimate_session_context_tokens(s), heur)

    def test_interleaved_calls_and_preamble_form_one_atomic_group(self):
        group = [{"type": "reasoning", "summary": [], "encrypted_content": "q" * 1500},
                 {"role": "assistant", "content": "checking both files"},
                 {"type": "function_call", "call_id": "a", "name": "read_file", "arguments": "{}"},
                 {"type": "function_call", "call_id": "b", "name": "read_file", "arguments": "{}"},
                 {"type": "function_call_output", "call_id": "b", "output": "found B"},
                 {"type": "function_call_output", "call_id": "a", "output": "found A"}]
        last = {"role": "user", "content": "continue"}
        older = {"role": "user", "content": "original goal " * 40}
        s = self.make_session("pairs", older, *group, last)
        self.assertEqual(astra._atomic_groups(s.input_history[1:]), [[older], group, [last]])
        budget = sum(map(astra.estimate_item_tokens, group + [last]))
        for tokens, expect in [(budget, group), (budget - 1, [{"type": "reasoning", "summary": []}, *group[1:]]),
                               (astra.estimate_item_tokens(last), [])]:
            with self.subTest(budget=tokens):
                history, _ = astra.compact_session_history(s, use_llm=False, tail_budget=tokens)
                self.assertIs(history[0], s.input_history[0])
                self.assertEqual(history[2:], expect + [last])
                self.assertIn("mode=readonly", history[1]["content"])
                self.assertIn("allow_outside_cwd=false", history[1]["content"])
        self.assertIn("encrypted_content", group[0])
        self.urlopen.assert_not_called()

    def test_huge_recent_result_is_truncated_without_losing_call_id(self):
        call = {"type": "function_call", "name": "read_file", "call_id": "big", "arguments": "{}"}
        output = {"type": "function_call_output", "call_id": "big", "output": '\n"\u754c' * 160000}
        s = self.make_session("huge", {"role": "user", "content": "audit"}, call, output)
        history, _ = astra.compact_session_history(s, max_context_tokens=6800, use_llm=False)
        self.assertEqual(history[-2], call)
        self.assertEqual(history[-1]["call_id"], "big")
        self.assertTrue(history[-1]["output"].endswith("[truncated during compaction]"))
        self.assertLess(astra.estimate_history_tokens(history), 6800)
        self.assertEqual(len(output["output"]), 480000)

    def test_rolling_llm_consolidates_entire_mega_transcript_in_order(self):
        huge = "begin:" + "A" * 2_600_000 + ":end"
        s = self.make_session("mega", {"role": "user", "content": huge},
                              {"type": "reasoning", "summary": [{"text": "visible"}], "encrypted_content": "opaque-secret"},
                              {"type": "function_call", "call_id": "a", "name": "read_file", "arguments": '{"path":"src/a.py"}'},
                              {"type": "function_call_output", "call_id": "a", "output": "Z" * 10000})
        requests = []
        def summarize(req, **kwargs):
            requests.append(json.loads(req.data))
            return response([{"type": "message", "content": [{"type": "output_text", "text": f"handoff-{len(requests)}"}]}])
        self.urlopen.side_effect = summarize
        report = astra.compact_session(s, tail_budget=0)
        self.assertGreater(report["before_est_tokens"], 805000)
        self.assertEqual(report["method"], "llm")
        self.assertGreater(len(requests), 8)
        for n, req in enumerate(requests):
            self.assertEqual((req["model"], req["reasoning"], req["tools"], req["store"]),
                             (astra.LOCKED_MODEL, {"effort": "medium"}, [], False))
            self.assertLess(astra.estimate_history_tokens(req["input"]), 272000)
            self.assertLessEqual(astra.estimate_text_tokens(req["input"][-1]["content"]), 95000)
            if n:
                self.assertIn(f"handoff-{n}", req["input"][-2]["content"])
        transcript = "".join(req["input"][-1]["content"] for req in requests)
        self.assertIn("user: " + huge, transcript)
        self.assertIn("visible", transcript)
        self.assertIn("src/a.py", transcript)
        self.assertNotIn("opaque-secret", transcript)
        self.assertLessEqual(transcript.count("Z"), 1500)
        self.assertIn(f"handoff-{len(requests)}", s.input_history[1]["content"])
        self.assertEqual(s.compactions, 1)

    def test_late_llm_failure_uses_same_deterministic_summary_as_offline(self):
        s = self.make_session("fallback", {"role": "user", "content": "fix issue 42 " + "x" * 400000},
                              {"type": "function_call", "call_id": "a", "name": "read_file", "arguments": '{"path":"src/main.py"}'},
                              {"type": "function_call_output", "call_id": "a", "output": "ok"},
                              {"role": "assistant", "content": "Verified root cause at offset 114."},
                              files_changed=["src/fix.py"], commands_run=[{"command": "python -m unittest", "exit_code": 0}])
        expected, method = astra.compact_session_history(s, use_llm=False, tail_budget=0)
        self.assertEqual(method, "deterministic")
        self.urlopen.assert_not_called()
        with patch.object(astra, "call_astra_responses_api", side_effect=[{"output_text": "partial handoff"},
                                                                         RuntimeError("upstream failed")]) as api:
            r = astra.compact_session(s, tail_budget=0)
        self.assertEqual(api.call_count, 2)
        self.assertEqual(r["method"], method)
        self.assertEqual(s.input_history, expected)
        self.assertLess(r["after_est_tokens"], astra.COMPACT_TARGET_TOKENS)
        for clue in ("fix issue 42", "offset 114", "src/fix.py", "python -m unittest", '"exit_code": 0', "read_file", "src/main.py"):
            self.assertIn(clue, expected[1]["content"])

    def test_auto_compacts_before_first_and_intermediate_api_calls(self):
        s = self.make_session("auto", {"role": "user", "content": "A" * 900000})
        astra._save_session(s)
        payloads, agent_calls = [], []
        fc = {"type": "function_call", "name": "read_file", "call_id": "a", "arguments": '{"path":"some-file"}'}
        def gateway(req, **kwargs):
            payload = json.loads(req.data)
            payloads.append(payload)
            if not payload["tools"]:
                return response()  # Summary call.
            agent_calls.append(payload["input"])
            return response([fc], tokens=235000) if len(agent_calls) == 1 else response(tokens=13000)
        self.urlopen.side_effect = gateway
        with patch.object(astra.ToolExecutor, "execute", return_value="\u754c" * 40000) as execute:
            result = self.turn("continue inspecting", session_id=s.session_id, mode="readonly")
        self.assertEqual(result["compactions_this_turn"], 2)
        self.assertEqual(result["context_limit_tokens"], 272000)
        self.assertEqual(len(agent_calls), 2)
        execute.assert_called_once()
        for payload in payloads:
            self.assertLess(astra.estimate_history_tokens(payload["input"]), 272000)
        for history in agent_calls:
            self.assertEqual(history[0], s.input_history[0])
            self.assertIn("<COMPACTED_CONTEXT_SUMMARY>", history[1]["content"])
        self.assertEqual([i["call_id"] for i in agent_calls[1] if "call_id" in i], ["a", "a"])
        saved = astra._load_session(s.session_id)
        self.assertEqual(saved.last_input_tokens, 13000)
        self.assertEqual(saved.last_input_history_len, len(agent_calls[1]))
        self.assertEqual(astra.estimate_session_context_tokens(saved), result["context_tokens_est"])
        self.assertIn("COMPACT DONE items=", saved.log_path.read_text(encoding="utf-8"))

    def test_million_token_session_compacts_at_its_own_trigger(self):
        cap, trigger = 1_000_000, 880_000
        cost = astra.estimate_item_tokens({'role': 'user', 'content': 'continue'})
        for estimate, expected in [(300_000, 0), (trigger - 1, 0), (trigger, 1)]:
            with self.subTest(estimate=estimate):
                s = self.make_session(f'high-{estimate}', astra.message('old goal', 'user'), max_context_tokens=cap,
                                      last_input_tokens=estimate-cost, last_input_history_len=2, last_mode='readonly')
                astra._save_session(s)
                r = self.turn('continue', session_id=s.session_id, mode='readonly')
                self.assertEqual((r['context_limit_tokens'], r['trigger_tokens'], r['compactions_this_turn']), (cap, trigger, expected))
                saved = astra._load_session(s.session_id)
                self.assertEqual(any(map(astra._is_compacted_summary, saved.input_history)), bool(expected))
                self.assertEqual(saved.prompt_cache_key, s.prompt_cache_key)

    def test_only_context_http_400_retries_once_without_replaying_tools(self):
        def bad(message):
            return astra.urllib.error.HTTPError("https://offline.invalid/", 400, "Bad Request", {}, io.BytesIO(message.encode()))
        fc = {"type": "function_call", "name": "read_file", "call_id": "a", "arguments": "{}"}
        steps = iter([response([fc]), bad("context_length_exceeded"), response()])
        def gateway(req, **kwargs):
            if not json.loads(req.data)["tools"]:
                return response()
            result = next(steps)
            if isinstance(result, Exception):
                raise result
            return result
        self.urlopen.side_effect = gateway
        with patch.object(astra.ToolExecutor, "execute", return_value="ok") as execute:
            r = self.turn("retry once", session_id="retry")
        execute.assert_called_once()
        self.assertEqual((r["steps_used"], r["compactions_this_turn"]), (2, 1))
        for sid, message, attempts in [("twice", "maximum context length exceeded", 2), ("bad", "orphan call_id", 1)]:
            self.urlopen.reset_mock()
            self.urlopen.side_effect = [bad(message) for _ in range(attempts)]
            with self.subTest(sid=sid), self.assertRaisesRegex(RuntimeError, "HTTP 400"):
                self.turn("small task", session_id=sid)
            self.assertEqual(self.urlopen.call_count, attempts)
            self.assertEqual(self.snapshot(sid)["compactions"], attempts - 1)

    def test_set_limit_persists_only_complete_history_and_returns_status(self):
        sid = 'set-limit'
        checkpoints = []
        save = astra._save_session
        def checkpoint(session, *, completed_len=None):
            save(session, completed_len=completed_len)
            if completed_len is not None:
                checkpoints.append(self.snapshot(sid))
        calls = [astra.call_item('compact_context', {'action': 'status'}, 'before'),
                 astra.call_item('compact_context', {'action': 'set_limit', 'max_context_tokens': 1_000_000}, 'set'),
                 astra.call_item('compact_context', {'action': 'status'}, 'after')]
        bad_inputs = [{}, *({'max_context_tokens': v} for v in (None, False, '900000', 8000.5, 5711, 1_000_001))]
        calls.extend(astra.call_item('compact_context', {'action': 'set_limit', **args}, f'bad-{i}') for i, args in enumerate(bad_inputs))
        with patch.object(astra, '_save_session', side_effect=checkpoint), patch.object(astra, 'call_subagent_api', side_effect=[{'output': calls}, {'output_text': 'ok'}]):
            r = self.turn('adjust cap', session_id=sid, mode='readonly')
        mid, = checkpoints
        self.assertEqual(mid['max_context_tokens'], 1_000_000)
        self.assertFalse(any('call_id' in item for item in mid['input_history']))
        s = astra._load_session(sid)
        self.assertEqual(s.input_history[:len(mid['input_history'])], mid['input_history'])
        results = {i['call_id']: json.loads(i['output']) for i in s.input_history if i.get('type') == 'function_call_output'}
        self.assertEqual(list(results), [c['call_id'] for c in calls])
        self.assertEqual(results['before']['context_limit_tokens'], 272000)
        for k in ('set', 'after'):
            status = results[k]
            self.assertEqual((status['context_limit_tokens'], status['trigger_tokens'], status['hard_max_context_tokens']), (1_000_000, 880_000, 1_000_000))
            self.assertEqual(status['usage_pct'], round(100 * status['estimated_context_tokens'] / 1_000_000, 1))
        for i in range(len(bad_inputs)):
            self.assertIn('max_context_tokens', results[f'bad-{i}']['error'])
        self.assertEqual((r['context_limit_tokens'], s.max_context_tokens, s.compactions), (1_000_000, 1_000_000, 0))
        self.assertEqual(s.prompt_cache_key, r['prompt_cache_key'])
        self.assertIn('1000000', s.log_path.read_text(encoding='utf-8'))

    def test_raising_and_lowering_context_limit_affects_the_next_request(self):
        # A measured count above the global trigger must fit a raised cap. Conversely a
        # count below the global trigger must compact immediately after a model lowers it.
        for case, initial, new, measured, compactions in [('raise', 272_000, 1_000_000, 300_000, 0),
                                                         ('lower', 1_000_000, 16_000, 15_000, 1)]:
            with self.subTest(case=case):
                s = self.make_session(case, astra.message('history ' * 3000, 'user'), max_context_tokens=initial)
                astra._save_session(s)
                agent_inputs = []
                def model(**req):
                    if not req['tools']:
                        self.assertLess(astra.estimate_history_tokens(req['input_items']), new)
                        return {'output_text': 'older history'}
                    agent_inputs.append(list(req['input_items']))
                    if len(agent_inputs) == 1:
                        return {'usage': {'input_tokens': measured}, 'output': [
                            astra.call_item('compact_context', {'action': 'set_limit', 'max_context_tokens': new}, 'set')]}
                    return {'output_text': 'ok'}
                with patch.object(astra, 'call_subagent_api', side_effect=model):
                    r = self.turn('continue', session_id=case)
                self.assertEqual((r['context_limit_tokens'], r['compactions_this_turn']), (new, compactions))
                self.assertEqual(len(agent_inputs), 2)
                self.assertEqual(any(map(astra._is_compacted_summary, agent_inputs[1])), bool(compactions))
                self.assertLess(astra.estimate_history_tokens(agent_inputs[1]), new)
                self.assertEqual(astra._load_session(case).max_context_tokens, new)

    def test_model_status_and_chunk_mid_step_keep_siblings_and_exact_savings(self):
        reason = {'type': 'reasoning', 'summary': [{'text': 'phase complete'}], 'encrypted_content': 'opaque'}
        for protocol in astra.VALID_PROTOCOLS:
            with self.subTest(protocol=protocol):
                s = self.make_session(protocol, astra.message('x' * 24000, 'user'), astra.message('raw 1', 'user'), astra.message('raw 2', 'user'),
                                      last_mode='readonly', protocol=protocol)
                original = list(s.input_history)
                astra._save_session(s)
                snapshot = astra._session_file(protocol).read_bytes()
                calls = [astra.call_item('compact_context', {'action': 'status'}, 'before'), astra.call_item('list_dir', {}, 'list'),
                         astra.call_item('compact_context', {'label': 'Research', 'summary': 'Verified earlier findings.', 'chunk_groups': 1}, 'compact'),
                         astra.call_item('compact_context', {'action': 'status'}, 'after')]
                if protocol == 'gemini-native':
                    calls[2].update(gemini_call_id='compact', thoughtSignature='signed-part')
                replies = [{'output': [reason, astra.message('Done inspecting'), *calls]}, {'output_text': 'done'}]
                with patch.object(astra, 'call_subagent_api', side_effect=replies) as api:
                    r = self.turn('continue', session_id=protocol, mode='readonly')
                self.assertEqual(api.call_count, 2)
                self.assertEqual((r['compactions_this_turn'], r['chunk_compactions_this_turn'], r['compacted_chunks']), (1, 1, 1))
                h = astra._load_session(protocol).input_history
                self.assertIn(reason, h); self.assertIn({'role': 'assistant', 'content': 'Done inspecting'}, h)
                self.assertEqual([i['call_id'] for i in h if i.get('type') == 'function_call'], ['before', 'list', 'compact', 'after'])
                outputs = {i['call_id']: i['output'] for i in h if i.get('type') == 'function_call_output'}
                self.assertEqual(list(outputs), ['before', 'list', 'compact', 'after'])
                b, report, a = (json.loads(outputs[k]) for k in ('before', 'compact', 'after'))
                self.assertEqual((b['uncompacted_groups'], b['compacted_chunks'], b['usage_pct']), (4, 0, round(b['estimated_context_tokens'] * 100 / b['context_limit_tokens'], 1)))
                self.assertEqual((b['trigger_tokens'], a['uncompacted_groups'], a['chunk_labels']), (astra.COMPACT_TRIGGER_TOKENS, 3, ['Research']))
                self.assertEqual((report['mode'], report['method'], report['groups_compacted']), ('chunk', 'model_supplied', 1))
                at_call = next(i for i, item in enumerate(h) if item.get('call_id') == 'compact') + 1
                # Compare the two actual histories at compaction time, before the tool returned its report.
                self.assertEqual(report['before_est_tokens'], astra.estimate_history_tokens([*original[:2], *h[2:at_call]]))
                self.assertEqual(report['after_est_tokens'], astra.estimate_history_tokens(h[:at_call]))
                self.assertEqual(report['saved_tokens'], astra.estimate_item_tokens(original[1]) - astra.estimate_item_tokens(h[1]))
                self.assertGreater(report['saved_tokens'], 0); self.assertEqual(Path(report['backup_file']).read_bytes(), snapshot)
                if protocol != 'openai-responses':
                    _, turns = astra._translate(h, '', protocol)
                    self.assertIn('compact_context', json.dumps(turns))
                if protocol == 'gemini-native':
                    self.assertIn('signed-part', json.dumps(turns))

    def test_model_multiple_rebuilds_in_one_step_protect_the_same_suffix(self):
        for protocol in astra.VALID_PROTOCOLS:
            with self.subTest(protocol=protocol):
                s = self.make_session(protocol, *[astra.message(f'phase {i}', 'user') for i in range(6)], last_mode='readonly', protocol=protocol)
                astra._save_session(s)
                calls = [astra.call_item('compact_context', {'chunk_groups': 2, 'summary': 'phase A'}, 'a'),
                         astra.call_item('compact_context', {'chunk_groups': 2, 'summary': 'phase B'}, 'b'),
                         astra.call_item('compact_context', {'mode': 'full', 'focus': 'preserve both phases'}, 'full'),
                         astra.call_item('compact_context', {'action': 'status'}, 'status')]
                with patch.object(astra, 'call_subagent_api', side_effect=[{'output': calls}, {'output_text': 'combined'}, {'output_text': 'done'}]) as api:
                    r = self.turn('continue', session_id=protocol, mode='readonly')
                self.assertIn('preserve both phases', api.call_args_list[1].kwargs['input_items'][0]['content'])
                self.assertEqual((r['compactions_this_turn'], r['chunk_compactions_this_turn'], r['compacted_chunks']), (3, 2, 0))
                h = astra._load_session(protocol).input_history
                self.assertTrue(astra._is_compacted_summary(h[1])); self.assertIn('combined', h[1]['content'])
                got = [i['call_id'] for i in h if i.get('type') == 'function_call']
                results = [i for i in h if i.get('type') == 'function_call_output']
                self.assertEqual(got, ['a', 'b', 'full', 'status']); self.assertEqual(got, [i['call_id'] for i in results])
                second = json.loads(results[1]['output'])
                self.assertEqual(second['chunk_id'], 'chunk-2')
                checkpoint = json.loads(Path(second['backup_file']).read_bytes())
                self.assertEqual(checkpoint['chunk_compactions'], 1)
                self.assertFalse(any('call_id' in i for i in checkpoint['input_history']))
                self.assertEqual(json.loads(results[-1]['output'])['uncompacted_groups'], 3)

    def test_no_policy_prefix_native_replay_and_automatic_full_consolidation(self):
        # Legacy snapshots need not start with a policy item. A new leading chunk
        # must not become the immutable prefix of the next full compaction.
        s = self.make_session('noprefix', last_mode='readonly')
        s.input_history = [astra.message(str(i), 'user') for i in range(6)]
        for i in range(6):
            astra.compact_session_chunk(s, chunk_groups=1, keep_recent_groups=0, summary=f'Finding {i}')
        fc = astra.call_item('list_dir', {}, 'x')
        h = [*s.input_history, fc, {'type': 'function_call_output', 'call_id': 'x', 'output': 'ok'}]
        for protocol in ('anthropic-messages', 'gemini-native'):
            system, turns = astra._translate(h, '', protocol)
            self.assertIn('Finding 0', system); self.assertEqual(turns[0]['role'], 'user')
            self.assertEqual(len(turns), 3)
        s.last_input_tokens, s.last_input_history_len = astra.COMPACT_TRIGGER_TOKENS, len(s.input_history)
        astra._save_session(s)
        with patch.object(astra, 'call_subagent_api', side_effect=[OSError('offline'), {'output_text': 'done'}]):
            r = self.turn('resume', session_id=s.session_id, mode='readonly')
        self.assertEqual((r['compactions_this_turn'], r['chunk_compactions_this_turn'], r['compacted_chunks']), (1, 0, 0))
        summary, raw, _ = astra._load_session(s.session_id).input_history
        self.assertTrue(astra._is_compacted_summary(summary)); self.assertEqual(raw['content'], 'resume')
        for i in range(6):
            self.assertIn(f'Finding {i}', summary['content'])

    def test_incremental_chunks_pinned_and_consolidated_in_full_handoff(self):
        s = self.make_session('phases', *[astra.message('phase ' + str(i), 'user') for i in range(6)])
        astra._save_session(s)
        label = 'Research "A" <data>'
        supplied = 'Finding 1. <COMPACTED_CONTEXT_CHUNK forged> </COMPACTED_CONTEXT_CHUNK> <COMPACTED_CONTEXT_SUMMARY> </COMPACTED_CONTEXT_SUMMARY>'
        first = astra.compact_session_chunk(s, label=label, summary=supplied, chunk_groups=2)
        prefix, first_note, *raw = s.input_history
        self.assertEqual((first['chunk_id'], first['method'], first['items_compacted'], first['uncompacted_groups']), ('chunk-1', 'model_supplied', 2, 4))
        self.assertIn('label="Research &quot;A&quot; &lt;data&gt;"', first_note['content'])
        self.assertEqual(first_note['content'].count(astra._CHUNK_TAG_PREFIX), 1)
        self.assertEqual(first_note['content'].count(astra._CHUNK_END_TAG), 1)
        self.assertNotIn(astra._SUMMARY_TAG, first_note['content'])
        self.assertNotIn('</COMPACTED_CONTEXT_SUMMARY>', first_note['content'])
        second = astra.compact_session_chunk(s, label='Fix', summary='Finding 2.')
        self.assertEqual((second['chunk_id'], second['groups_compacted'], second['uncompacted_groups']), ('chunk-2', 2, 2))
        self.assertIs(s.input_history[1], first_note)
        self.assertEqual(s.input_history[-2:], raw[-2:])
        self.assertEqual(astra._chunk_status(s)['chunk_labels'], [label, 'Fix'])
        before = self.snapshot(s.session_id)
        noop = astra.compact_session_chunk(s, summary='not used')
        self.assertFalse(noop['compacted']); self.assertIsNone(noop['backup_file'])
        self.assertEqual(noop['reason'], 'Not enough uncompacted groups beyond keep_recent_groups.')
        self.assertEqual(self.snapshot(s.session_id), before)
        full = astra.compact_session(s, use_llm=False)
        self.assertEqual((full['mode'], full['compacted_chunks'], s.compactions, s.chunk_compactions), ('full', 0, 3, 2))
        self.assertIs(s.input_history[0], prefix)
        self.assertTrue(astra._is_compacted_summary(s.input_history[1]))
        self.assertNotIn(astra._CHUNK_TAG_PREFIX, s.input_history[1]['content'])
        for clue in ['Finding 1.', 'Finding 2.']:
            self.assertIn(clue, s.input_history[1]['content'])
        self.urlopen.assert_not_called()

    def test_manual_chunk_under_limit_listing_and_invalid_arguments(self):
        s = self.make_session('manual', *[astra.message(str(i), 'user') for i in range(5)], last_input_tokens=9000, last_input_history_len=5)
        astra._save_session(s)
        text, error = astra.handle_tool_call('astra_compact_session', {'session_id': 'manual', 'mode': 'chunk', 'label': 'Review', 'summary': 'Checked', 'chunk_groups': 2})
        self.assertFalse(error, text)
        report, = json.loads(text)['compacted']
        self.assertEqual((report['mode'], report['groups_compacted'], report['items_compacted']), ('chunk', 2, 2))
        self.assertEqual(report['saved_tokens'], report['before_est_tokens'] - report['after_est_tokens'])
        astra.SESSIONS.clear()
        row, = self.listing()
        self.assertEqual((row['compactions'], row['chunk_compactions'], row['compacted_chunks'], row['chunk_labels'], row['uncompacted_groups']), (1, 1, 1, ['Review'], 3))
        self.assertEqual(self.snapshot('manual')['last_input_history_len'], 0)
        for opts in [{'mode': 'bad'}, {'mode': 'chunk', 'all_over_limit': True}, {'chunk_groups': 0}, {'chunk_groups': 1.2}, {'keep_recent_groups': -1}, {'focus': 4}]:
            with self.subTest(opts=opts), self.assertRaises(ValueError):
                astra.astra_compact_session('manual', **opts)
        self.urlopen.assert_not_called()

    def test_chunk_summary_focus_fallback_and_size_bound(self):
        s = self.make_session('bounded', astra.message('audit ' * 500, 'user'), astra.message('raw', 'user'))
        self.urlopen.side_effect = lambda *a, **kw: response([astra.message('Keep the verified file path')])
        h, method, _ = astra.compact_session_chunk_history(s, keep_recent_groups=1, focus='retain exact filenames')
        self.assertEqual(method, 'llm')
        p = json.loads(self.urlopen.call_args.args[0].data)
        self.assertIn('retain exact filenames', p['input'][0]['content']); self.assertEqual(p['tools'], [])
        self.assertNotIn('user: raw', p['input'][-1]['content']); self.assertIn('verified file path', h[1]['content'])
        with patch.object(astra, 'call_subagent_api', side_effect=OSError('offline')):
            fallback = astra.compact_session_chunk_history(s, keep_recent_groups=1)
        self.assertEqual(fallback, astra.compact_session_chunk_history(s, keep_recent_groups=1, use_llm=False))
        self.assertEqual(fallback[1], 'deterministic'); self.assertIn('audit', fallback[0][1]['content'])
        # Exact serialized estimates include escaped characters and the protected suffix.
        trailing = s.input_history[-1]
        s.max_context_tokens = 6000
        h, method, info = astra.compact_session_chunk_history(s, summary='\u754c\n"' * 20000, keep_recent_groups=0, upto_index=2)
        self.assertEqual((info['mode'], method), ('chunk', 'model_supplied'))
        self.assertIs(h[-1], trailing); self.assertLess(astra.estimate_history_tokens(h), 6000)
        self.assertTrue(h[1]['content'].endswith(astra._CHUNK_END_TAG))
        s.input_history.insert(-1, astra.message('too large to retain ' * 800, 'assistant'))
        h, method, info = astra.compact_session_chunk_history(s, max_context_tokens=6000, keep_recent_groups=1, use_llm=False, upto_index=3)
        self.assertEqual((info['mode'], method), ('full', 'deterministic'))
        self.assertTrue(astra._is_compacted_summary(h[1])); self.assertLess(astra.estimate_history_tokens(h), 6000)
        self.assertIs(h[-1], trailing)

    def test_maintenance_and_listing_honor_each_cap_and_one_time_override(self):
        for sid, cap in [('small', 12_000), ('large', 1_000_000)]:
            astra._save_session(self.make_session(sid, astra.message('history ' * 6000, 'user'), max_context_tokens=cap,
                                                  last_input_tokens=300_000, last_input_history_len=2))
        rows = {r['session_id']: r for r in self.listing()}
        for sid, cap, trigger, over in [('small', 12_000, 10_560, True), ('large', 1_000_000, 880_000, False)]:
            row = rows[sid]
            self.assertEqual((row['context_limit_tokens'], row['trigger_tokens'], row['over_context_limit']), (cap, trigger, over))
            self.assertEqual(row['usage_pct'], round(100 * row['estimated_context_tokens'] / cap, 1))
        large = self.snapshot('large')
        report = astra.astra_compact_session(all_over_limit=True)
        r, = report['compacted']
        self.assertEqual((r['session_id'], report['skipped']), ('small', 1))
        self.assertLess(r['after_est_tokens'], 10_560)
        self.assertEqual(self.snapshot('large'), large)
        self.assertEqual(astra.astra_compact_session('large')['max_context_tokens'], 1_000_000)
        override, = astra.astra_compact_session('large', max_context_tokens=10_000)['compacted']
        self.assertLess(override['after_est_tokens'], 10_000)
        self.assertEqual((override['max_context_tokens'], override['context_limit_tokens']), (10_000, 1_000_000))
        self.assertEqual(self.snapshot('large')['max_context_tokens'], 1_000_000)
        self.assertEqual(astra.astra_compact_session('small', max_context_tokens=999_000)['compacted'], [])
        self.assertEqual(self.snapshot('small')['max_context_tokens'], 12_000)

    def test_bulk_compaction_uses_strict_limit_and_separate_byte_exact_backups(self):
        limit = astra.MAX_CONTEXT_TOKENS
        disk = self.make_session("disk", last_input_tokens=limit + 1, last_input_history_len=99, updated_at=1)
        astra._save_session(disk)
        original = astra._session_file("disk").read_bytes()
        live = self.make_session("memory", {"role": "user", "content": "\u754c" * 225000})
        astra.SESSIONS[live.session_id] = live
        for row in self.listing():
            self.assertTrue(row["over_context_limit"])  # One high measured count, one high estimate.
        for n in range(31):  # The over-limit disk session is outside the listing's top 30.
            astra._save_session(self.make_session(f"equal-{n}", last_input_tokens=limit, last_input_history_len=1))
        self.assertNotIn("disk", {s["session_id"] for s in self.listing()})
        self.assertFalse(next(s for s in self.listing() if s["session_id"].startswith("equal"))["over_context_limit"])
        text, error = astra.handle_tool_call("astra_compact_session", {"all_over_limit": True})
        self.assertFalse(error, text)
        report = json.loads(text)
        self.assertEqual(report["skipped"], 31)
        results = {r["session_id"]: r for r in report["compacted"]}
        self.assertEqual(set(results), {"disk", "memory"})
        self.assertIsNone(results["memory"]["backup_file"])
        r = results["disk"]
        self.assertEqual(r["cwd"], str(self.cwd))
        self.assertEqual(r["before_last_input_tokens"], limit + 1)
        self.assertLess(r["before_est_tokens"], limit)  # Selected by last_input_tokens only.
        backup = Path(r["backup_file"])
        self.assertEqual(backup.parent, self.data / "session_backups")
        self.assertRegex(backup.name, r"^disk\.pre_compact_\d{8}_\d{6}\.json$")
        self.assertEqual(backup.read_bytes(), original)
        self.assertFalse(list((self.data / "sessions").glob("*.pre_compact*")))
        after = self.snapshot("disk")
        self.assertEqual((after["last_input_tokens"], after["last_input_history_len"], after["compactions"]), (0, 0, 1))
        self.assertEqual(after["updated_at"], after["last_compacted_at"])
        self.assertEqual(after["prompt_cache_key"], disk.prompt_cache_key)
        self.assertEqual(r["before_items"], len(disk.input_history))
        self.assertEqual(r["after_items"], len(after["input_history"]))
        self.assertEqual(astra.astra_compact_session(all_over_limit=True)["skipped"], 33)
        self.assertEqual(astra.astra_compact_session("disk")["compacted"], [])
        second, = astra.astra_compact_session("disk", force=True)["compacted"]
        self.assertNotEqual(second["backup_file"], str(backup))
        astra.SESSIONS.clear()
        row = next(r for r in self.listing() if r["session_id"] == "disk")
        self.assertEqual((row["estimated_context_tokens"], row["context_limit_tokens"], row["compactions"], row["last_input_tokens"]),
                         (second["after_est_tokens"], limit, 2, 0))
        self.assertFalse(row["over_context_limit"])

    def test_failed_compaction_commit_leaves_memory_and_disk_unchanged(self):
        s = self.make_session("rollback", {"role": "user", "content": "keep me"}, last_input_tokens=15000)
        astra._save_session(s)
        before = self.snapshot(s.session_id)
        for compact in (astra.compact_session, lambda s, **kw: astra.compact_session_chunk(s, keep_recent_groups=0, **kw)):
            with self.subTest(operation=compact), patch.object(astra.os, "replace", side_effect=OSError("disk error")), self.assertRaises(OSError):
                compact(s, use_llm=False)
            self.assertEqual({k: getattr(s, k) for k in before}, before)
            self.assertEqual(self.snapshot(s.session_id), before)
        self.assertEqual(list((self.data / "sessions").glob("*.tmp")), [])

    def test_compaction_checkpoints_usage_and_file_changes_before_next_step(self):
        sid = "checkpoint"
        fc = {"type": "function_call", "name": "write_file", "call_id": "a",
              "arguments": json.dumps({"path": "note", "content": "verified"})}
        before_next_call = []
        def gateway(req, **kwargs):
            payload = json.loads(req.data)
            if not payload["tools"]:
                return response()
            if not any(item.get("type") == "function_call_output" for item in payload["input"]):
                return response([fc], tokens=astra.COMPACT_TRIGGER_TOKENS)
            before_next_call.append(self.snapshot(sid))
            return response()
        self.urlopen.side_effect = gateway
        result = self.turn("create note", session_id=sid, max_steps=2)
        self.assertEqual(result["compactions_this_turn"], 1)
        snapshot, = before_next_call
        self.assertEqual(snapshot["compactions"], 1)
        self.assertEqual(snapshot["last_input_tokens"], 0)
        self.assertEqual(snapshot["total_input_tokens"], astra.COMPACT_TRIGGER_TOKENS)
        self.assertEqual(snapshot["files_changed"], [str(self.cwd / "note")])
        self.assertEqual(self.snapshot(sid)["total_input_tokens"], result["usage"]["input_tokens"])

    def test_env_parsing_and_maintenance_bounds(self):
        keys = ["ASTRA_MAX_CONTEXT_TOKENS", "ASTRA_COMPACT_TRIGGER_TOKENS", "ASTRA_COMPACT_TARGET_TOKENS", "ASTRA_COMPACT_TAIL_TOKENS"]
        probe = [sys.executable, "-c", "from subagent import astra_mcp_server as a; "
                 "print(a.MAX_CONTEXT_TOKENS,a.COMPACT_TRIGGER_TOKENS,a.COMPACT_TARGET_TOKENS,a.COMPACT_TAIL_TOKENS,a._compact_trigger(1000000))"]
        clean_env = {k: v for k, v in os.environ.items() if k not in keys}
        for values, want in [([], [272000, 239360, 48000, 28000, 880000]),
                             (["invalid"] * 4, [272000, 239360, 48000, 28000, 880000]),
                             (["1000000"], [1000000, 880000, 48000, 28000, 880000]),
                             (["2000000", "2000000", "2000000", "-1"], [1000000, 1000000, 999999, 0, 1000000]),
                             (["900000", "900000", "900000", "-1"], [900000, 900000, 899999, 0, 1000000]),
                             (["16000", "14000", "8000", "1400"], [16000, 14000, 8000, 1400, 875000])]:
            with self.subTest(values=values):
                proc = subprocess.run(probe, env={**clean_env, **dict(zip(keys, values))}, capture_output=True,
                                      text=True, check=True, timeout=20)
                self.assertEqual(list(map(int, proc.stdout.split())), want)
        for kw in [{"max_context_tokens": 4000}, {"max_context_tokens": 1_000_001}, {"all_over_limit": "false"}]:
            with self.subTest(kw=kw), self.assertRaises(ValueError):
                astra.astra_compact_session(session_id="cli", **kw)

    def test_maintenance_cli_and_wait_default(self):
        # Tiny history stays entirely in the tail; this subprocess needs no API.
        astra._save_session(self.make_session("cli"))
        cmd = [sys.executable, str(Path(astra.__file__)), "--compact-over-limit", "--limit", "8000", "--session-id", "cli"]
        env = {**os.environ, "ASTRA_BASE_URL": "offline://test", "ASTRA_MAX_CONTEXT_TOKENS": "272000"}
        for args, count in [(cmd, 0), (cmd + ["--force"], 1)]:
            proc = subprocess.run(args, capture_output=True, text=True, env=env, timeout=20, check=True)
            self.assertEqual(len(json.loads(proc.stdout)["compacted"]), count)
        s = self.make_session('cli', max_context_tokens=7000, last_input_tokens=7001)
        astra._save_session(s)
        inherited = subprocess.run([sys.executable, astra.__file__, '--compact-over-limit', '--session-id', 'cli'],
                                   capture_output=True, text=True, env=env, timeout=20, check=True)
        self.assertEqual(len(json.loads(inherited.stdout)['compacted']), 1)
        self.assertEqual(self.snapshot('cli')['max_context_tokens'], 7000)
        worker = astra.BackgroundWorker("w", "test", "cli", str(self.cwd), "readonly", "max")
        with patch.dict(astra.WORKERS, w=worker), patch.object(worker.done_event, "wait", return_value=False) as wait:
            text, error = astra.handle_tool_call("astra_wait_worker", {"worker_id": "w"})
        self.assertFalse(error, text)
        self.assertTrue(json.loads(text)["wait_timed_out"])
        wait.assert_called_once_with(timeout=120)
        schema = next(t for t in astra.MCP_TOOLS if t["name"] == "astra_wait_worker")["inputSchema"]
        self.assertEqual(schema["properties"]["timeout_seconds"]["default"], 120)


class _ResponsesFixture(BaseHTTPRequestHandler):
    """A loopback origin serving both wires; scripts operate on actual masked client frames."""
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        pass

    def do_CONNECT(self):
        self.server.tunnels.append((self.path, self.headers))
        self.send_response_only(200)
        self.end_headers()  # Next request on this socket goes to the fixture origin.

    def do_GET(self):
        self.connection.settimeout(4)
        self.close_connection = True
        self.server.upgrades.append((self.path, self.headers))
        self.number = len(self.server.upgrades)
        self.send_response_only(self.server.status, self.headers['Authorization'] if self.server.status != 101 else None)
        if self.server.status == 101:
            nonce = self.headers['Sec-WebSocket-Key']
            assert len(base64.b64decode(nonce, validate=True)) == 16
            accept = base64.b64encode(hashlib.sha1((nonce + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
            self.send_header('Sec-WebSocket-Accept', self.server.bad_accept or accept)
            self.send_header('Connection', 'keep-alive, Upgrade')
            self.send_header('Upgrade', 'websocket')
        self.end_headers()
        if self.server.status == 101 and not self.server.bad_accept:
            self.server.script(self)

    def do_POST(self):
        self.close_connection = True
        self.server.posts.append((self.path, self.headers, json.loads(self.rfile.read(int(self.headers['Content-Length'])))))
        data = b'event: response.completed\ndata: {"response":{"output_text":"from SSE"}}\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def client_frame(self):
        first, second = self.rfile.read(2)
        assert first & 0xf0 == 0x80 and second & 0x80, 'client must send masked FIN frames'
        n = second & 127
        if n in (126, 127):
            n = int.from_bytes(self.rfile.read(2 if n == 126 else 8), 'big')
        assert n < 2_000_000, 'unexpected test frame size'
        mask, data = self.rfile.read(4), self.rfile.read(n)
        assert len(data) == n
        return first & 15, bytes(b ^ mask[i % 4] for i, b in enumerate(data))

    def create(self):
        opcode, data = self.client_frame()
        assert opcode == 1
        request = json.loads(data.decode())
        self.server.creates.append(request)
        return request

    def frame(self, opcode, data, fin=True):
        n = len(data)
        length = bytes([n]) if n < 126 else b'\x7e' + n.to_bytes(2, 'big') if n < 65536 else b'\x7f' + n.to_bytes(8, 'big')
        self.wfile.write(bytes([opcode | (128 if fin else 0)]) + length + data)

    def event(self, event):
        self.frame(1, json.dumps(event, ensure_ascii=False).encode())

    def complete(self, rid, **fields):
        self.event({'type': 'response.completed', 'response': {'id': rid, **fields}})


@contextmanager
def _ws_gateway(script=None, *, status=101, bad_accept=None):
    class Server(ThreadingHTTPServer):
        def handle_error(self, *args):
            self.errors.append(sys.exc_info()[1])

    with Server(('127.0.0.1', 0), _ResponsesFixture) as gateway:
        gateway.base = f'http://127.0.0.1:{gateway.server_port}/relay'
        gateway.upgrades, gateway.creates, gateway.posts, gateway.tunnels, gateway.errors = [], [], [], [], []
        gateway.script, gateway.status, gateway.bad_accept = script, status, bad_accept
        thread = threading.Thread(target=gateway.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        thread.start()
        try:
            yield gateway
        finally:
            gateway.shutdown()
            thread.join(5)
        if gateway.errors:
            raise gateway.errors[0]


class ResponsesWebSocketTests(unittest.TestCase):
    def setUp(self):
        self.credential = 'offline-fixture-' + uuid.uuid4().hex
        self.logs = []
        for p in (patch.object(astra, '_WS_POOL', {}), patch.object(astra, '_WS_UNSUPPORTED', set()),
                  patch.object(astra, 'DEFAULT_RESPONSES_TRANSPORT', 'websocket'), patch.object(astra, 'HTTP_TIMEOUT_SECONDS', 4),
                  patch.dict(os.environ, no_proxy='*'), patch.object(astra.urllib.request, '_opener', None)):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.close_idle)

    def close_idle(self):
        for _, conn in astra._WS_POOL.values():
            conn.close()
        astra._WS_POOL.clear()

    def send(self, gw, history=None, **changes):
        opts = dict(model='gpt-test', protocol='openai-responses', base_url=gw.base, logger=self.logs.append)
        opts['api_key'] = self.credential
        return astra.call_subagent_api(history or [], **{**opts, **changes})

    def test_upgrade_create_usage_tools_fragmented_utf8_and_ping_pong(self):
        tools = astra.build_openai_tools('readonly')
        response = {'id': 'r1', 'output': [astra.message('波'), astra.call_item('list_dir', {}, 'call-1')],
                    'usage': astra.usage(25, 4, 12)}
        def script(peer):
            peer.create()
            peer.event({'type': 'response.created', 'response': {'id': 'r1'}})
            peer.event({'type': 'response.output_text.delta', 'delta': 'a' * 66000})
            raw = json.dumps({'type': 'response.completed', 'response': response}, ensure_ascii=False).encode()
            cut = raw.index('波'.encode()) + 1
            peer.frame(1, raw[:cut], fin=False)
            peer.frame(9, b'keepalive')
            self.assertEqual(peer.client_frame(), (10, b'keepalive'))
            peer.frame(10, b'unsolicited pong')
            peer.frame(0, raw[cut:])

        with _ws_gateway(script) as gw, patch.dict(os.environ, http_proxy='http://127.0.0.1:1', no_proxy=''):
            history = [astra.message('x' * 66000, 'user')]
            got = self.send(gw, history, instructions='policy', tools=tools, reasoning_effort='high', prompt_cache_key='sticky')
            self.assertEqual(got, {**response, 'status': 'completed'})
            (path, headers), = gw.upgrades
            self.assertEqual(path, '/relay/v1/responses')
            self.assertEqual(headers['Host'], f'127.0.0.1:{gw.server_port}')
            self.assertEqual((headers['Connection'], headers['Upgrade'], headers['Sec-WebSocket-Version']), ('Upgrade', 'websocket', '13'))
            self.assertEqual(headers['OpenAI-Beta'], 'responses_websockets=2026-02-06')
            self.assertEqual(headers['Authorization'], ' '.join(('Bearer', self.credential)))
            self.assertEqual(headers['User-Agent'], f'{astra.SERVER_NAME}/{astra.SERVER_VERSION}')
            self.assertEqual(headers['session_id'], 'sticky')
            self.assertEqual(gw.creates, [{'type': 'response.create', 'model': 'gpt-test', 'store': False,
                            'input': [{'role': 'developer', 'content': 'policy'}, *history], 'tools': tools,
                            'prompt_cache_key': 'sticky', 'reasoning': {'effort': 'high'}, 'include': ['reasoning.encrypted_content']}])
            self.assertFalse(gw.posts)
        self.assertIn('transport=websocket', self.logs[-1])
        self.assertNotIn(self.credential, str(self.logs))
        self.assertNotIn(self.credential, repr(astra._WS_POOL))

    def test_same_socket_delta_or_full_after_rewrite_compaction_or_option_changes(self):
        def script(peer):
            for i in range(1, 8):
                peer.create()
                peer.complete(f'r{i}', output_text=f'text-{i}')

        with _ws_gateway(script) as gw:
            history = [{'role': 'developer', 'content': 'original'}, {'role': 'user', 'content': 'first'}]
            opts = {'prompt_cache_key': 'sess', 'reasoning_effort': 'none', 'tools': [{'type': 'function', 'name': 'f'}]}
            self.assertEqual(self.send(gw, history, **opts)['status'], 'completed')
            delta = [{'role': 'user', 'content': 'follow up'}]
            history.extend([{'role': 'assistant', 'content': 'text-1'}, *delta])
            self.send(gw, history, **opts)
            self.assertEqual((gw.creates[-1]['previous_response_id'], gw.creates[-1]['input']), ('r1', delta))
            history[0]['content'] = 'rewritten'  # Must not also mutate the snapshot.
            history.extend([{'role': 'assistant', 'content': 'text-2'}, {'role': 'user', 'content': 'next'}])
            for change in ('developer rewrite', 'compaction', 'tools', 'reasoning', 'same length'):
                if change == 'compaction':
                    history[:] = [{'role': 'developer', 'content': 'summary'}]
                elif change == 'tools':
                    opts['tools'] = []
                    history.append(astra.message('inspect', 'user'))
                elif change == 'reasoning':
                    opts['reasoning_effort'] = 'low'
                    history.append(astra.message('check', 'user'))
                self.send(gw, history, **opts)
                self.assertNotIn('previous_response_id', gw.creates[-1], change)
                self.assertEqual(gw.creates[-1]['input'], history, change)
            self.assertEqual(len(gw.upgrades), 1)
            self.assertFalse(gw.posts)

    def test_real_agent_parallel_tool_results_then_user_only_on_same_socket(self):
        reasoning = {'id': 'rs-1', 'type': 'reasoning', 'summary': [], 'encrypted_content': 'sealed-1'}
        def script(peer):
            peer.create()
            peer.complete('r1', output=[reasoning, astra.message('Checking'), astra.message('both files.'),
                *[dict(astra.call_item('read_file', {'path': name}, 'call-' + name), id='fc-' + name, status='completed')
                  for name in ('one', 'two')]])
            peer.create()
            peer.complete('r2', output=[dict(reasoning, id='rs-2', encrypted_content='sealed-2'), astra.message('Both read.')])
            peer.create()
            peer.complete('r3', output=[astra.message('Two files.')])

        with _ws_gateway(script) as gw, tempfile.TemporaryDirectory() as tmp, patch.object(astra, 'SESSIONS', {}), \
                patch.dict(os.environ, PLUGIN_DATA=str(Path(tmp) / 'data')):
            for name in ('one', 'two'):
                (Path(tmp) / name).write_text('contents of ' + name, encoding='utf-8')
            profile = astra.SubagentProfile('default', 'test', '', 'openai-responses', gw.base, 'gpt-test', ('gpt-test',), 'low', 30000, '')
            opts = dict(cwd=tmp, mode='readonly', session_id='ws-native-tool-loop', max_steps=2, _profiles={'default': profile})
            opts['api_key'] = self.credential
            result = astra.run_astra_agent_turn(task='Read both files.', **opts)
            self.assertEqual((result['steps_used'], result['final_response']), (2, 'Both read.'))
            history = astra._load_session(result['session_id']).input_history
            self.assertEqual([i.get('type') or i['role'] for i in history], ['developer', 'user', 'reasoning', 'assistant',
                             'function_call', 'function_call_output', 'function_call', 'function_call_output', 'reasoning', 'assistant'])
            self.assertEqual(history[3]['content'], 'Checking\nboth files.')
            outputs = [i for i in history if i.get('type') == 'function_call_output']
            for item, name in zip(outputs, ('one', 'two')):
                self.assertEqual(item['call_id'], 'call-' + name)
                self.assertIn('contents of ' + name, item['output'])
            follow_up = 'How many files?'
            continued = astra.run_astra_agent_turn(task=follow_up, **opts)
            self.assertEqual((continued['steps_used'], continued['final_response']), (1, 'Two files.'))
            self.assertEqual(len(gw.upgrades), 1)
            self.assertFalse(gw.posts)
            self.assertEqual([r.get('previous_response_id') for r in gw.creates], [None, 'r1', 'r2'])
            self.assertEqual(gw.creates[1]['input'], outputs)
            self.assertEqual(gw.creates[2]['input'], [{'role': 'user', 'content': follow_up}])

    def test_direct_raw_outputs_and_exact_one_to_one_removal(self):
        reason = {'id': 'rs', 'type': 'reasoning', 'encrypted_content': 'encrypted', 'summary': []}
        msg = {'id': 'msg', **astra.message('Same content')}
        call = {'id': 'fc', **astra.call_item('read_file', {'path': 'one'}, 'cid')}
        server_tool = {'type': 'web_search_call', 'id': 'ws-1', 'status': 'completed'}
        def script(peer):
            peer.create()
            peer.complete('r1', output=[reason, msg, call, server_tool])
            peer.create()
            peer.complete('r2', output=[msg])
            peer.create()
            peer.complete('r3')
        with _ws_gateway(script) as gw:
            history = [astra.message('inspect', 'user')]
            result = self.send(gw, history)
            history.extend(result['output'])  # Include all raw IDs, metadata and a non-Astra tool item verbatim.
            fco = {'type': 'function_call_output', 'call_id': 'cid', 'output': 'ok'}
            # These equal the *alternative* stateless representations of already-consumed raw items.
            same_reason = {k: v for k, v in reason.items() if k != 'id'}
            same_msg = {'role': 'assistant', 'content': 'Same content'}
            new = [fco, same_reason, same_msg, {'role': 'developer', 'content': 'scope changed'}, {'role': 'user', 'content': 'next'}, msg]
            history.extend(new)
            self.send(gw, history)
            self.assertEqual((gw.creates[1]['previous_response_id'], gw.creates[1]['input']), ('r1', new))
            # Direct clients may also omit the entire previous output from their history.
            next_user = astra.message('continue', 'user')
            history.append(next_user)
            self.send(gw, history)
            self.assertEqual((gw.creates[2]['previous_response_id'], gw.creates[2]['input']), ('r2', [next_user]))
            self.assertEqual(len(gw.upgrades), 1)

    def test_only_echoes_or_edited_call_id_replay_full_history(self):
        call = astra.call_item('read_file', {'path': 'one'}, 'cid')
        def script(peer):
            peer.create()
            peer.complete('r1', output_text='Only output')
            peer.create()
            peer.complete('r2', output=[call])
            peer.create()
            peer.complete('r3')
        with _ws_gateway(script) as gw:
            history = [astra.message('inspect', 'user')]
            self.send(gw, history)
            history.append({'role': 'assistant', 'content': 'Only output'})
            self.send(gw, history)  # No genuinely new input: never submit an empty continuation.
            self.assertEqual(gw.creates[1]['input'], history)
            history.extend([{**call, 'arguments': '{"path":"changed"}'}, {'type': 'function_call_output', 'call_id': 'cid', 'output': 'ok'}])
            self.send(gw, history)
            self.assertEqual(gw.creates[2]['input'], history)
            self.assertTrue(all('previous_response_id' not in r for r in gw.creates))

    def test_incomplete_parent_is_cleared_even_after_successful_chain(self):
        def script(peer):
            peer.create()
            peer.complete('r1', output_text='good')
            peer.create()
            peer.event({'type': 'response.incomplete', 'response': {'id': 'partial', 'output_text': 'partial'}})
            peer.create()
            peer.complete('r3')
        with _ws_gateway(script) as gw:
            history = [astra.message('first', 'user')]
            self.send(gw, history)
            history.extend([{'role': 'assistant', 'content': 'good'}, astra.message('second', 'user')])
            self.assertEqual(self.send(gw, history)['status'], 'incomplete')
            history.extend([{'role': 'assistant', 'content': 'partial'}, astra.message('continue', 'user')])
            self.send(gw, history)
            self.assertEqual([r.get('previous_response_id') for r in gw.creates], [None, 'r1', None])
            self.assertEqual(gw.creates[2]['input'], history)
            self.assertEqual(len(gw.upgrades), 1)

    def test_explicit_unknown_parent_recovers_once_only_before_delivery(self):
        first = [{'role': 'user', 'content': 'one'}]
        last = {'role': 'user', 'content': 'two'}
        full = [*first, {'role': 'assistant', 'content': 'previous answer'}, last]
        for case in ('recover from error', 'recover from failed', 'already delivered', 'twice rejected'):
            rejection = {'type': 'error', 'error': {'code': 'previous_response_not_found'}}
            if case == 'recover from failed':
                rejection = {'type': 'response.failed', 'response': {'error': rejection['error']}}
            def script(peer):
                if peer.number == 1:
                    peer.create()
                    peer.complete('r1', output_text='previous answer')
                    peer.create()
                    if case == 'already delivered':
                        peer.event({'type': 'response.created'})
                    peer.event(rejection)
                else:
                    peer.create()
                    if case == 'twice rejected':
                        peer.event(rejection)
                    else:
                        peer.complete('fresh')
            with self.subTest(case=case), _ws_gateway(script) as gw:
                self.send(gw, first, prompt_cache_key=case)
                if case.startswith('recover'):
                    self.assertEqual(self.send(gw, full, prompt_cache_key=case)['id'], 'fresh')
                else:
                    with self.assertRaisesRegex(RuntimeError, 'stream error'):
                        self.send(gw, full, prompt_cache_key=case)
                self.assertEqual(gw.creates[1]['previous_response_id'], 'r1')
                self.assertEqual(gw.creates[1]['input'], [last])
                if case == 'already delivered':
                    self.assertEqual((len(gw.upgrades), len(gw.creates)), (1, 2))
                else:
                    self.assertEqual((len(gw.upgrades), len(gw.creates)), (2, 3))
                    self.assertNotIn('previous_response_id', gw.creates[-1])
                    self.assertEqual(gw.creates[-1]['input'], full)
                self.assertFalse(gw.posts or astra._WS_UNSUPPORTED)

    def test_rejected_upgrade_and_zero_event_close_cache_http_fallback(self):
        history = [astra.message('first', 'user')]
        for case in ('404', '426', 'close', 'abort'):
            def script(peer):
                peer.create()
                if case == 'close':
                    peer.frame(8, b'\x03\xe8' + self.credential.encode())
                    self.assertEqual(peer.client_frame(), (8, b'\x03\xe8'))
            with self.subTest(case=case), _ws_gateway(script, status=int(case) if case.isdigit() else 101) as gw:
                model = 'gpt-' + case
                for turn in (history, history + [astra.message('second', 'user')]):
                    self.assertEqual(self.send(gw, turn, model=model, prompt_cache_key='sticky')['output_text'], 'from SSE')
                    path, headers, payload = gw.posts[-1]
                    self.assertEqual((path, headers['session_id']), ('/relay/v1/responses', 'sticky'))
                    self.assertEqual(headers['Authorization'], ' '.join(('Bearer', self.credential)))
                    self.assertTrue(payload['stream'])
                    self.assertEqual(payload['input'], turn)
                    self.assertNotIn('previous_response_id', payload)
                    self.assertNotIn('type', payload)
                self.assertEqual((len(gw.upgrades), len(gw.posts)), (1, 2))
                self.assertIn((gw.base.replace('http:', 'ws:') + '/v1/responses', model), astra._WS_UNSUPPORTED)
        self.assertNotIn(self.credential, str(self.logs))

    def test_retry_proven_socket_once_from_full_history_then_sse_if_needed(self):
        first = [astra.message('one', 'user')]
        second = first + [astra.message('two', 'user')]
        for reconnect in (True, False):
            def script(peer):
                peer.create()
                if peer.number == 1:
                    peer.complete('on-old-socket')
                    peer.create()  # Drop the reused socket before sending any event for turn 2.
                elif reconnect:
                    peer.complete('fresh')
            with self.subTest(reconnect=reconnect), _ws_gateway(script) as gw:
                opts = {'prompt_cache_key': str(reconnect)}
                self.send(gw, first, **opts)
                result = self.send(gw, second, **opts)
                self.assertEqual(len(gw.upgrades), 2)
                self.assertEqual([r['input'] for r in gw.creates], [first, second[1:], second])
                self.assertEqual([r.get('previous_response_id') for r in gw.creates], [None, 'on-old-socket', None])
                self.assertFalse(astra._WS_UNSUPPORTED)  # Discard stale connections, not a previously working endpoint.
                if reconnect:
                    self.assertEqual(result['id'], 'fresh')
                    self.assertFalse(gw.posts)
                else:
                    self.assertEqual(result['output_text'], 'from SSE')
                    self.assertEqual(gw.posts[0][2]['input'], second)

    def test_history_changed_while_waiting_does_not_change_the_wire_snapshot(self):
        history = [{'role': 'developer', 'content': 'original'}]
        def script(peer):
            peer.create()
            history[0]['content'] = 'new policy'  # The first request is already on the wire.
            peer.complete('old-policy')
            peer.create()
            peer.complete('new-policy')
        with _ws_gateway(script) as gw:
            self.send(gw, history)
            history.append(astra.message('continue', 'user'))
            self.send(gw, history)
            self.assertEqual([r.get('previous_response_id') for r in gw.creates], [None, None])
            self.assertEqual(gw.creates[-1]['input'], history)

    def test_http_transport_hooks_and_invalid_session_header_never_dial(self):
        with _ws_gateway() as gw, patch.object(astra.socket, 'create_connection', side_effect=AssertionError('unexpected dial')) as dial:
            for target, name in ((astra, '_open_api_request'), (astra.urllib.request, 'urlopen')):
                with patch.object(target, name, return_value=Response({'output_text': 'hook'})) as http:
                    self.assertEqual(self.send(gw)['output_text'], 'hook')
                    http.assert_called_once()
            with patch.object(astra, '_api_request', return_value={'output_text': 'embedder'}):
                self.assertEqual(self.send(gw)['output_text'], 'embedder')
            with self.assertRaisesRegex(ValueError, 'Invalid session_id header'):
                self.send(gw, prompt_cache_key='bad\r\nInjected: 1')
            dial.assert_not_called()
            self.assertFalse(gw.posts or gw.upgrades or astra._WS_UNSUPPORTED)

    def test_partial_response_is_never_replayed_or_committed(self):
        def script(peer):
            peer.create()
            peer.event({'type': 'response.created'})
            peer.event({'type': 'response.output_item.done', 'item': astra.call_item('list_dir', {}, 'partial')})
        with _ws_gateway(script) as gw:
            with self.assertRaisesRegex(RuntimeError, 'before a terminal event'):
                self.send(gw)
            self.assertEqual((len(gw.creates), gw.posts), (1, []))
            self.assertFalse(astra._WS_POOL or astra._WS_UNSUPPORTED)

    def test_ws_context_length_and_other_errors_never_echo_credentials_or_retry(self):
        for event, exc, message in (
            ({'type': 'error', 'code': 'context_length_exceeded', 'message': self.credential}, astra._ContextLengthError, 'context length'),
            ({'type': 'response.failed', 'response': {'error': {'message': 'Too many input tokens: ' + self.credential}}},
             astra._ContextLengthError, 'context length'),
            ({'type': 'error', 'error': {'code': self.credential}}, RuntimeError, 'stream error'),
            ({'type': 'response.failed', 'response': {'error': self.credential}}, RuntimeError, 'stream error'),
            ({'type': 'response.completed', 'response': {'output_text': self.credential}}, RuntimeError, 'response discarded'),
        ):
            def script(peer):
                peer.create()
                peer.event(event)
            with self.subTest(event=event['type'], message=message), _ws_gateway(script) as gw:
                with self.assertRaisesRegex(exc, message) as caught:
                    self.send(gw)
                self.assertNotIn(self.credential, str(caught.exception) + str(self.logs))
                self.assertEqual((len(gw.creates), gw.posts), (1, []))
                self.assertFalse(astra._WS_POOL or astra._WS_UNSUPPORTED)

    def test_cancellation_interrupts_blocked_partial_frame_and_closes_the_socket(self):
        started, closed, cancel = threading.Event(), threading.Event(), threading.Event()
        def script(peer):
            peer.create()
            peer.wfile.write(b'\x81')  # Half a frame header; no EOF to wake the reader.
            started.set()
            if peer.rfile.read(1) == b'':
                closed.set()
        def run(gw):
            with astra._cancel_scope(cancel):
                self.send(gw)
        with _ws_gateway(script) as gw, concurrent.futures.ThreadPoolExecutor() as pool:
            future = pool.submit(run, gw)
            self.assertTrue(started.wait(2))
            cancel.set()
            with self.assertRaises(astra._TurnCancelled):
                future.result(timeout=2)
            self.assertTrue(closed.wait(2), 'cancellation must also stop the transport thread')
            self.assertFalse(gw.posts or astra._WS_UNSUPPORTED or astra._WS_POOL)

    def test_connect_proxy_then_tls_then_origin_and_no_proxy_bypass(self):
        def script(peer):
            peer.create()
            peer.complete('via-tunnel')
        with _ws_gateway(script) as gw:
            proxy = f'http://login:p%40ss@127.0.0.1:{gw.server_port}'
            with patch.dict(os.environ, https_proxy=proxy, http_proxy='http://127.0.0.1:1', no_proxy='.skip.invalid'), \
                    patch.object(astra.ssl, 'create_default_context') as tls:
                # Inspect the actual CONNECT tunnel, but stand in for TLS rather than shipping a CA/private key.
                def wrap(sock, *, server_hostname, do_handshake_on_connect):
                    self.assertFalse(do_handshake_on_connect)
                    self.assertEqual(server_hostname, 'origin.invalid')
                    (target, headers), = gw.tunnels
                    self.assertEqual((target, headers['Host']), ('origin.invalid:9443',) * 2)
                    self.assertEqual(headers['Proxy-Authorization'], 'Basic ' + base64.b64encode(b'login:p@ss').decode())
                    self.assertIsNone(headers['Authorization'])
                    self.assertIsNone(headers['session_id'])
                    return Mock(wraps=sock, do_handshake=Mock(side_effect=[TimeoutError(), None]))
                tls.return_value.wrap_socket.side_effect = wrap
                result = self.send(gw, base_url='https://origin.invalid:9443/v1/responses', reasoning_effort='none')
                self.assertEqual(result['id'], 'via-tunnel')
                tls.assert_called_once_with()
                (path, headers), = gw.upgrades
                self.assertEqual((path, headers['Host']), ('/v1/responses', 'origin.invalid:9443'))
                self.assertIsNone(headers['Proxy-Authorization'])
                self.assertIsNone(headers['session_id'])
                for host in ('foo.skip.invalid', 'skip.invalid:443', 'localhost', '127.1.2.3', '[::1]'):
                    self.assertIsNone(astra._ws_proxy(astra.urlsplit('wss://' + host)))
                self.assertEqual(astra._ws_proxy(astra.urlsplit('ws://origin.invalid')).port, 1)
                self.assertFalse(gw.posts)

    def test_bad_accept_transient_5xx_and_typed_sanitized_handshake_errors(self):
        for status, bad in ((101, self.credential), (503, None)):
            with self.subTest(status=status), _ws_gateway(status=status, bad_accept=bad) as gw:
                ws_url = gw.base.replace('http:', 'ws:') + '/v1/responses'
                with self.assertRaises(astra._WsHandshakeError) as caught:
                    astra._ResponsesWebSocketConn.open(ws_url, self.credential, None)
                self.assertEqual(caught.exception.status, status)
                self.assertNotIn(self.credential, str(caught.exception))
                self.assertEqual(self.send(gw)['output_text'], 'from SSE')
                self.assertFalse(astra._WS_UNSUPPORTED or astra._WS_POOL)
                self.assertNotIn(self.credential, str(self.logs))

    def test_frame_validation_and_cumulative_size_limit(self):
        # Includes an oversized declared payload with *no* body: do not wait/allocate for it.
        cases = [(b'\x81\x7f' + (1 << 32).to_bytes(8, 'big'), 'too large'),
                 (b'\x01\x04part\x80\x7e\x01\x00', 'too large'),
                 (b'\x89\x7e', 'Invalid'), (b'\x81\x80', 'Invalid'), (b'\x80\x00', 'continuation')]
        for raw, error in cases:
            def script(peer):
                peer.create()
                peer.wfile.write(raw)
            with self.subTest(raw=raw), _ws_gateway(script) as gw, patch.object(astra, 'MAX_RESPONSE_BYTES', 258):
                with self.assertRaisesRegex(RuntimeError, error):
                    self.send(gw)
                self.assertFalse(gw.posts or astra._WS_POOL or astra._WS_UNSUPPORTED)

    def test_pool_isolates_callers_bounds_idle_entries_and_expires_ids(self):
        def script(peer):
            req = peer.create()
            self.assertNotIn('previous_response_id', req)
            peer.complete('only-on-this-socket')
        with _ws_gateway(script) as gw, patch.object(astra, '_WS_POOL_MAX', 2):
            ws_url = gw.base.replace('http:', 'ws:') + '/v1/responses'
            keys = []
            for credential, model, cache in ((self.credential, 'a', 's'), ('rotated-local', 'a', 's'),
                                              ('rotated-local', 'b', 's'), ('rotated-local', 'b', 't')):
                opts = dict(model=model, prompt_cache_key=cache, reasoning_effort='none')
                opts['api_key'] = credential
                self.send(gw, **opts)
                keys.append((ws_url, hashlib.sha256(credential.encode()).digest(), model, cache))
                self.assertEqual(list(astra._WS_POOL), keys[-2:])
                if len(keys) == 1:
                    oldest = astra._WS_POOL[keys[0]][1].sock
            self.assertEqual(oldest.fileno(), -1)
            with patch.object(astra, '_WS_IDLE_TTL', 0):
                self.send(gw, [astra.message('next', 'user')], **opts)
            self.assertEqual(list(astra._WS_POOL), keys[-1:])
            self.assertEqual(len(gw.upgrades), 5)
        with _ws_gateway(status=405) as gw, patch.object(astra, '_WS_UNSUPPORTED_MAX', 2):
            for model in ('a', 'b', 'c'):
                self.send(gw, model=model)
            self.assertEqual((len(gw.upgrades), len(astra._WS_UNSUPPORTED)), (3, 2))

    def test_concurrent_same_key_turns_never_share_an_inflight_socket(self):
        both = threading.Barrier(2)
        def script(peer):
            task = peer.create()['input'][0]['content']
            both.wait(timeout=3)
            peer.complete(task)
        with _ws_gateway(script) as gw, concurrent.futures.ThreadPoolExecutor(2) as pool:
            turns = [pool.submit(self.send, gw, [{'role': 'user', 'content': task}], prompt_cache_key='same') for task in ('a', 'b')]
            self.assertEqual([f.result(timeout=4)['id'] for f in turns], ['a', 'b'])
            self.assertEqual((len(gw.upgrades), len(astra._WS_POOL)), (2, 1))

    def test_default_invalid_force_http_and_known_non_ws_models(self):
        for env in (None, 'invalid'):
            with patch.dict(os.environ):
                if env is None:
                    os.environ.pop('ASTRA_RESPONSES_TRANSPORT', None)
                else:
                    os.environ['ASTRA_RESPONSES_TRANSPORT'] = env
                self.assertEqual(runpy.run_path(astra.__file__)['DEFAULT_RESPONSES_TRANSPORT'], 'websocket')
        with _ws_gateway() as gw:
            with patch.dict(os.environ, ASTRA_RESPONSES_TRANSPORT=' HTTP '):
                isolated = runpy.run_path(astra.__file__)
                self.assertEqual(isolated['DEFAULT_RESPONSES_TRANSPORT'], 'http')
                opts = {'base_url': gw.base, 'model': 'gpt-test'}
                opts['api_key'] = self.credential
                self.assertEqual(isolated['call_astra_responses_api']([], **opts)['output_text'], 'from SSE')
            for name in ('deepseek-v4.1-flash', 'Kimi-K2', 'GLM', 'Zhipu', 'moonshot-v1', 'qwen-3', 'MiniMax', 'GROK'):
                self.assertEqual(self.send(gw, model=name)['output_text'], 'from SSE')
            self.assertFalse(gw.upgrades or astra._WS_UNSUPPORTED)
            self.assertEqual(len(gw.posts), 9)


if __name__ == '__main__':
    unittest.main()
