"""Exercise the real HTTP client against local contract fixtures."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import io
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'python'))
from promptdistill import PromptDistill, PromptDistillError, _Loading

CONTRACT = json.loads((Path(__file__).parent / 'contract.json').read_text(encoding='utf-8'))


@contextmanager
def server(responses):
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            calls.append({'path': self.path, 'headers': dict(self.headers), 'body': json.loads(body)})
            item = responses[min(len(calls) - 1, len(responses) - 1)]
            if item.get('disconnect'):
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            data = item.get('body', CONTRACT['response'])
            raw = data.encode('utf-8') if isinstance(data, str) else json.dumps(data, ensure_ascii=False).encode('utf-8')
            try:
                self.send_response(item.get('status', 200))
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                for key, value in item.get('headers', {}).items():
                    self.send_header(key, value)
                self.end_headers()
                time.sleep(item.get('delay', 0))
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def log_message(self, *_):
            pass

    http = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=http.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{http.server_port}', calls
    finally:
        http.shutdown()
        http.server_close()
        thread.join()


class ClientTests(unittest.TestCase):
    def client(self, origin, **options):
        return PromptDistill('test-secret', base_url=origin, **options)

    def test_full_request_authentication_and_lossless_response(self):
        with server([{}]) as (origin, calls):
            result = self.client(origin).create(**CONTRACT['request'])
        self.assertEqual(result, CONTRACT['response'])
        self.assertEqual(calls[0]['path'], '/v1/prompts')
        self.assertEqual(calls[0]['body'], CONTRACT['request'])
        headers = {k.lower(): v for k, v in calls[0]['headers'].items()}
        self.assertEqual(headers['authorization'], 'Bearer test-secret')
        self.assertEqual(headers['content-type'], 'application/json')

    def test_omitted_options_are_left_to_the_service(self):
        with server([{}]) as (origin, calls):
            self.client(origin).create('A brief')
        self.assertEqual(calls[0]['body'], {'brief': 'A brief'})

    def test_documented_errors_preserve_status_and_code_without_default_retry(self):
        for status, code in CONTRACT['errors'].items():
            with self.subTest(status=status), server([{'status': int(status), 'body': {'error': {'code': code, 'message': 'Example failure'}}}]) as (origin, calls):
                with self.assertRaises(PromptDistillError) as caught:
                    self.client(origin).create('A brief')
                self.assertEqual((caught.exception.status, caught.exception.code), (int(status), code))
                self.assertEqual(str(caught.exception), 'Example failure')
                self.assertEqual(len(calls), 1)

    def test_transient_errors_retry_only_when_enabled(self):
        for status in (429, 500, 503):
            with self.subTest(status=status), server([{'status': status, 'headers': {'Retry-After': '0'}}, {}]) as (origin, calls):
                result = self.client(origin, max_retries=1).create('A brief')
                self.assertEqual(result['prompt'], CONTRACT['response']['prompt'])
                self.assertEqual(len(calls), 2)
                self.assertEqual(calls[0]['body'], calls[1]['body'])

    def test_retry_limit_and_non_retryable_statuses(self):
        for status, expected in ((503, 2), (400, 1), (401, 1), (405, 1), (502, 1)):
            with self.subTest(status=status), server([{'status': status, 'headers': {'Retry-After': '0'}}]) as (origin, calls):
                with self.assertRaises(PromptDistillError):
                    self.client(origin, max_retries=1).create('A brief')
                self.assertEqual(len(calls), expected)

    def test_long_retry_after_is_exposed_without_early_retry(self):
        date = format_datetime(datetime.now(timezone.utc) + timedelta(seconds=120), usegmt=True)
        for value in ('120', date):
            with self.subTest(value=value), server([{'status': 429, 'headers': {'Retry-After': value}}]) as (origin, calls):
                with self.assertRaises(PromptDistillError) as caught:
                    self.client(origin, max_retries=1).create('A brief')
                self.assertGreater(caught.exception.retry_after, 100)
                self.assertEqual(len(calls), 1)

    def test_backoff_without_retry_after(self):
        with server([{'status': 503}, {}]) as (origin, calls), patch('promptdistill.time.sleep') as wait:
            self.client(origin, max_retries=1).create('A brief')
            self.assertEqual(len(calls), 2)
            self.assertTrue(any(call.args[0] >= 0.5 for call in wait.call_args_list))

    def test_non_json_failure_does_not_hide_http_status(self):
        with server([{'status': 401, 'body': '<html>Unauthorized</html>'}]) as (origin, calls):
            with self.assertRaises(PromptDistillError) as caught:
                self.client(origin).create('A brief')
            self.assertEqual((caught.exception.status, caught.exception.code), (401, 'http_error'))

    def test_malformed_success_is_not_retried(self):
        for body in ('not JSON', [], None, {'prompt': 'Incomplete'}):
            with self.subTest(body=body), server([{'body': body}]) as (origin, calls):
                with self.assertRaises(PromptDistillError) as caught:
                    self.client(origin, max_retries=3).create('A brief')
                self.assertEqual(caught.exception.code, 'invalid_response')
                self.assertEqual(len(calls), 1)

    def test_timeout_while_reading_body_is_not_retried(self):
        with server([{'delay': 0.15}]) as (origin, calls):
            with self.assertRaises(PromptDistillError) as caught:
                self.client(origin, timeout=0.03, max_retries=3).create('A brief')
            self.assertEqual(caught.exception.code, 'timeout')
            self.assertEqual(len(calls), 1)

    def test_connection_failure_is_not_retried(self):
        with server([{'disconnect': True}]) as (origin, calls):
            with self.assertRaises(PromptDistillError) as caught:
                self.client(origin, max_retries=3).create('A brief')
            self.assertEqual(caught.exception.code, 'network_error')
            self.assertEqual(len(calls), 1)

    def test_redirects_never_forward_the_key(self):
        with server([{}]) as (destination, leaked):
            for status in (301, 302, 303, 307, 308):
                with self.subTest(status=status), server([{'status': status, 'headers': {'Location': destination + '/capture'}}]) as (origin, calls):
                    with self.assertRaises(PromptDistillError) as caught:
                        self.client(origin).create('A brief')
                    self.assertEqual(caught.exception.code, 'redirect_not_allowed')
                    self.assertEqual(len(calls), 1)
            self.assertEqual(leaked, [])

    def test_validation_fails_before_network_access(self):
        requests = [{'brief': ''}, {'brief': None}, {'brief': 'ok', 'role': 'invalid'},
                    {'brief': 'ok', 'contentType': 'video'}, {'brief': 'ok', 'features': ['unknown']},
                    {'brief': 'ok', 'features': 'variants'}, {'brief': 'ok', 'context': None},
                    {'brief': 'ok', 'content_type': 'text'}]
        with server([{}]) as (origin, calls):
            client = self.client(origin)
            for request in requests:
                with self.subTest(request=request), self.assertRaises(ValueError):
                    client.create(**request)
            self.assertEqual(calls, [])

    def test_constructor_rejects_invalid_settings(self):
        for options in ({'timeout': 0}, {'timeout': float('nan')}, {'timeout': True},
                        {'max_retries': -1}, {'max_retries': True}, {'max_retries': 4},
                        {'base_url': 'http://example.com'}, {'base_url': 'https://example.com/v1'},
                        {'base_url': 'https://user:pass@example.com'}, {'base_url': 'https://example.com?x=1'},
                        {'use_system_proxy': 'false'}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                PromptDistill('test-secret', **options)
        for key in ('', 'replace-with-your-api-key', 'Bearer test-secret', 'test\r\nkey'):
            with self.subTest(key=key), self.assertRaises(ValueError):
                PromptDistill(key)

    def test_direct_connections_ignore_unreachable_system_proxy(self):
        with server([{}]) as (origin, calls), patch('urllib.request.getproxies', return_value={'http': 'http://127.0.0.1:1'}):
            self.client(origin).create('A brief')
            self.assertEqual(len(calls), 1)

    def test_system_proxy_remains_an_explicit_option(self):
        with patch('promptdistill.ProxyHandler', wraps=__import__('urllib.request', fromlist=['ProxyHandler']).ProxyHandler) as handler:
            PromptDistill('test-key', use_system_proxy=True)
            handler.assert_called_once_with()

    def test_key_precedence_and_env_file(self):
        previous = Path.cwd()
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {}, clear=True):
            try:
                os.chdir(directory)
                Path('.env').write_text('# Config\nexport PROMPTDISTILL_API_KEY="file-key"\n', encoding='utf-8-sig')
                with server([{}]) as (origin, calls):
                    PromptDistill(base_url=origin).create('First')
                    os.environ['PROMPTDISTILL_API_KEY'] = 'env-key'
                    PromptDistill(base_url=origin).create('Second')
                    PromptDistill('explicit-key', base_url=origin).create('Third')
                self.assertEqual([c['headers']['Authorization'] for c in calls],
                                 ['Bearer file-key', 'Bearer env-key', 'Bearer explicit-key'])
                Path('.env').write_text('PROMPTDISTILL_API_KEY=unquoted-key # comment\n', encoding='utf-8')
                del os.environ['PROMPTDISTILL_API_KEY']
                self.assertNotIn('unquoted-key', repr(PromptDistill()))
            finally:
                os.chdir(previous)

    def test_cli_help_and_missing_key_do_not_call_production(self):
        script = str(ROOT / 'python/promptdistill.py')
        with tempfile.TemporaryDirectory() as directory:
            env = dict(os.environ)
            env.pop('PROMPTDISTILL_API_KEY', None)
            result = subprocess.run([sys.executable, script, '--help'], cwd=directory, env=env, capture_output=True)
            self.assertEqual(result.returncode, 0)
            result = subprocess.run([sys.executable, script, 'A brief'], cwd=directory, env=env, capture_output=True)
            self.assertEqual(result.returncode, 2)
            self.assertIn(b'Set PROMPTDISTILL_API_KEY', result.stderr)
            self.assertEqual(result.stdout, b'')

    def test_cli_reads_key_and_request_and_emits_utf8(self):
        script = str(ROOT / 'python/promptdistill.py')
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, '.env').write_text('PROMPTDISTILL_API_KEY=cli-test-key\n', encoding='utf-8')
            request = Path(directory, 'request.json')
            request.write_text(json.dumps(CONTRACT['request'], ensure_ascii=False), encoding='utf-8')
            env = dict(os.environ)
            env.pop('PROMPTDISTILL_API_KEY', None)
            env['PYTHONIOENCODING'] = 'ascii'
            with server([{}]) as (origin, calls):
                result = subprocess.run([sys.executable, script, '--base-url', origin, '--request', str(request)],
                                        cwd=directory, env=env, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stderr, b'')
                self.assertEqual(json.loads(result.stdout.decode('utf-8')), CONTRACT['response'])
                result = subprocess.run([sys.executable, script, '--base-url', origin, 'A brief', '--prompt-only'],
                                        cwd=directory, env=env, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stderr, b'')
                self.assertEqual(result.stdout.decode('utf-8').strip(), CONTRACT['response']['prompt'])
                self.assertEqual(calls[0]['body'], CONTRACT['request'])
                self.assertEqual(calls[0]['headers']['Authorization'], 'Bearer cli-test-key')

    def test_loading_animates_until_the_response_arrives(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True
        stream = Terminal()
        with server([{'delay': 0.25}]) as (origin, calls):
            with _Loading(stream=stream):
                result = self.client(origin).create('A brief')
        output = stream.getvalue()
        self.assertIn('Generating prompt...', output)
        self.assertGreaterEqual(output.count('Generating prompt...'), 2)
        self.assertIn('Done in ', output)
        self.assertTrue(output.endswith('s\n'))
        self.assertEqual(result, CONTRACT['response'])

    def test_loading_stops_after_errors_and_keyboard_interrupt(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True
        for exception in (RuntimeError, KeyboardInterrupt):
            with self.subTest(exception=exception):
                stream = Terminal()
                with self.assertRaises(exception):
                    with _Loading(stream=stream):
                        raise exception()
                output = stream.getvalue()
                self.assertIn('Request stopped in ', output)
                self.assertNotIn('Done in ', output)
                time.sleep(0.15)
                self.assertEqual(stream.getvalue(), output)

    def test_loading_is_silent_when_disabled_or_redirected(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True
        for stream, enabled in ((io.StringIO(), True), (Terminal(), False)):
            with _Loading(stream=stream, enabled=enabled):
                time.sleep(0.12)
            self.assertEqual(stream.getvalue(), '')

    def test_cli_timeout_override(self):
        with tempfile.TemporaryDirectory() as directory, server([{'delay': 0.15}]) as (origin, calls):
            env = {**os.environ, 'PROMPTDISTILL_API_KEY': 'test-key'}
            result = subprocess.run([sys.executable, str(ROOT/'python/promptdistill.py'), '--base-url', origin,
                                     '--timeout', '0.03', '--no-progress', 'A brief'], cwd=directory, env=env, capture_output=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, b'')
            self.assertIn(b'timeout:', result.stderr)
            self.assertNotIn(b'Generating prompt', result.stderr)
            self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
