"""Offline bridge tests. Only synthetic credentials/data and injected clients."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest

import httpx
from ldc_api import LenDenAPIError
from ldc_web import create_app
from ldc_web.server import COOKIE, MAX_BODY
from ldc_web.access import PUBLIC_ORIGIN
from test_access import AUDIENCE, ISSUER, NOW, SigningFixture
from test_datasets import artifacts, saved_portfolio


class Store:
    def __init__(self):
        self.loads = 0

    async def load(self):
        self.loads += 1
        return object()


class Client:
    def __init__(self, factory):
        self.factory = factory

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.factory.closed += 1

    async def read(self, operation, **inputs):
        self.factory.calls.append((operation, inputs))
        if self.factory.error:
            raise self.factory.error
        if self.factory.gate:
            await self.factory.gate.wait()
        return self.factory.payload


class Factory:
    def __init__(self):
        self.calls = []
        self.created = self.closed = 0
        self.error = None
        self.gate = None
        self.payload = {'data': {'balance': 123, 'access_token': 'synthetic-private', 'email': 'private@example.invalid'}}

    def __call__(self, credentials, **kwargs):
        self.created += 1
        return Client(self)


class WebTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory(dir=Path.home() if os.name == 'nt' else None)
        self.root = Path(self.directory.name) / 'web'
        self.root.mkdir()
        self.portfolio_db = Path(self.directory.name) / 'portfolio.sqlite'
        saved_portfolio(self.portfolio_db)
        (self.root / 'index.html').write_text('<!doctype html><title>Synthetic</title>', encoding='utf-8')
        self.store, self.factory = Store(), Factory()
        self.now = 100.0
        self.app = create_app(root=self.root, store=self.store, client_factory=self.factory,
                              clock=lambda: self.now, portfolio_db=self.portfolio_db)
        self.secret = self.app.bootstrap_path.read_text().strip()
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url='http://127.0.0.1:4178', headers={'Origin': 'http://127.0.0.1:4178'})

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.app.aclose()
        self.directory.cleanup()

    async def pair(self):
        return await self.http.post('/api/session', headers={'X-LDC-Bootstrap': self.secret})

    async def read(self, **kwargs):
        return await self.http.post('/api/read', json={'operation': 'account_balance', 'inputs': {}}, headers={'X-LDC-Request': 'read'}, **kwargs)

    async def test_pair_cookie_is_one_time_and_status_never_loads_credentials(self):
        status = await self.http.get('/api/status')
        self.assertFalse(status.json()['paired'])
        self.assertEqual(status.json()['upstream_authentication'], 'unknown')
        self.assertEqual(self.store.loads, 0)
        response = await self.pair()
        self.assertEqual(response.status_code, 200)
        cookie = response.headers['set-cookie']
        self.assertIn('HttpOnly', cookie)
        self.assertIn('SameSite=strict', cookie)
        self.assertIn('Path=/api', cookie)
        self.assertNotIn('Domain=', cookie)
        self.assertNotIn('Secure', cookie)
        self.assertFalse(self.app.bootstrap_path.exists())
        self.assertEqual((await self.pair()).status_code, 401)
        self.assertTrue((await self.http.get('/api/status')).json()['paired'])
        self.assertEqual(self.store.loads, 0)
        self.now += 3601
        self.assertEqual((await self.read()).status_code, 401)

    async def test_portfolio_requires_local_pairing_and_never_calls_upstream(self):
        for path in ('/api/portfolio', '/api/portfolio/current/snapshot', '/api/portfolio/history/identity'):
            response = await self.http.get(path)
            self.assertEqual(response.status_code, 401)
            self.assertNotIn('synthetic-loan', response.text)
        await self.pair()
        response = await self.http.get('/api/portfolio')
        manifest = response.json()
        self.assertEqual(manifest['current'], {'capturedAt': '2025-11-03T00:00:00.000Z', 'rowCount': 1})
        self.assertEqual(manifest['history'], {'capturedAt': '2025-10-03T00:00:00.000Z', 'rowCount': 1})
        self.assertTrue(manifest['limitations'])
        for role in ('current', 'history'):
            for kind in ('snapshot', 'identity'):
                response = await self.http.get(f'/api/portfolio/{role}/{kind}')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content, artifacts()[role][kind])
                self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertEqual(self.store.loads, 0)
        self.assertEqual(self.factory.calls, [])
        self.now += 3601
        self.assertEqual((await self.http.get('/api/portfolio')).status_code, 401)

    async def test_portfolio_routes_are_fixed_and_unavailable_storage_is_safe(self):
        # Removed catalogue routes stay removed even before local pairing.
        for path in ('/api/datasets', '/api/datasets/november/snapshot', '/api/datasets/october/identity'):
            self.assertEqual((await self.http.get(path)).status_code, 404)
        await self.pair()
        for path in ('/api/portfolio/december/snapshot', '/api/portfolio/current/snapshot.json',
                     '/api/portfolio/current', '/api/portfolio/current/identity/extra',
                     '/api/portfolio/%63urrent/snapshot', '/api/portfolio/current/%2e%2e/identity',
                     '/portfolio.sqlite', '/api/portfolio/current\\identity'):
            response = await self.http.get(path)
            self.assertEqual(response.status_code, 404)
            self.assertNotIn('synthetic-loan', response.text)
        self.assertEqual((await self.http.post('/api/portfolio')).status_code, 405)
        self.assertEqual((await self.http.get('/api/portfolio?path=other')).status_code, 400)
        self.app.portfolio = None
        for path in ('/api/portfolio', '/api/portfolio/current/identity'):
            response = await self.http.get(path)
            self.assertEqual(response.status_code, 404)
            self.assertEqual(response.json(), {'ok': False, 'error': 'portfolio_unavailable'})
            self.assertNotIn(str(self.portfolio_db), response.text)
        self.assertEqual(self.store.loads, 0)
        self.assertEqual(self.factory.calls, [])

    async def test_missing_auth_and_bad_pair_never_load_credentials(self):
        self.assertEqual((await self.read()).status_code, 401)
        response = await self.http.post('/api/session', headers={'X-LDC-Bootstrap': 'wrong'})
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.store.loads, 0)
        self.assertEqual(self.factory.calls, [])

    async def test_host_origin_and_fetch_metadata_rejected(self):
        for headers in ({'Host': 'evil.invalid:4178'}, {'Host': '127.0.0.1:8000'}, {'Origin': 'https://evil.invalid'}, {'Origin': 'null'}, {'Sec-Fetch-Site': 'cross-site'}, {'Sec-Fetch-Site': 'same-site'}):
            with self.subTest(headers=headers):
                response = await self.http.post('/api/session', headers={**headers, 'X-LDC-Bootstrap': self.secret})
                self.assertEqual(response.status_code, 403)
                self.assertNotIn('access-control-allow-origin', response.headers)
        self.assertTrue(self.app.bootstrap_path.exists())
        self.assertEqual(self.store.loads, 0)

    async def test_cross_site_document_navigation_only(self):
        headers = {'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document'}
        self.http.headers.pop('Origin')
        for method in ('GET', 'HEAD'):
            for path in ('/', '/index.html'):
                response = await self.http.request(method, path, headers=headers)
                self.assertEqual(response.status_code, 200)
        for method, path, overrides in (
            ('GET', '/api/status', {}),
            ('GET', '/src/app.mjs', {}),
            ('POST', '/', {}),
            ('POST', '/api/session', {'X-LDC-Bootstrap': self.secret}),
            ('POST', '/api/read', {'X-LDC-Request': 'read'}),
            ('GET', '/', {'Sec-Fetch-Dest': 'iframe'}),
            ('GET', '/', {'Sec-Fetch-Mode': 'no-cors'}),
            ('GET', '/', {'Host': 'evil.invalid:4178'}),
            ('GET', '/', {'Origin': 'https://evil.invalid'}),
        ):
            with self.subTest(method=method, path=path, overrides=overrides):
                response = await self.http.request(method, path, headers={**headers, **overrides})
                self.assertEqual(response.status_code, 403)
        self.assertEqual(self.store.loads, 0)
        self.assertTrue(self.app.bootstrap_path.exists())

    async def test_body_limit_declared_and_streamed(self):
        await self.pair()
        response = await self.http.post('/api/read', content=b'x' * (MAX_BODY + 1), headers={'Content-Type': 'application/json', 'X-LDC-Request': 'read'})
        self.assertEqual(response.status_code, 413)
        async def chunks():
            yield b'x' * 5000
            yield b'y' * 5000
        response = await self.http.post('/api/read', content=chunks(), headers={'Content-Type': 'application/json', 'X-LDC-Request': 'read'})
        self.assertEqual(response.status_code, 413)
        self.assertEqual(self.store.loads, 0)

    async def test_upstream_auth_failures_are_explicit_and_safe(self):
        await self.pair()
        for code, status in [('unauthorized', 401), ('forbidden', 403)]:
            self.factory.error = LenDenAPIError(code, status_code=status)
            response = await self.read()
            self.assertEqual(response.status_code, 502)
            self.assertEqual(response.json()['error'], 'upstream_' + code)
            self.assertEqual(response.json()['upstream_status'], status)
            self.assertFalse(response.json()['live_verified'])
            self.assertTrue((await self.http.get('/api/status')).json()['paired'])
        self.factory.error = RuntimeError('synthetic-private-token')
        response = await self.read()
        self.assertEqual(response.status_code, 500)
        self.assertNotIn('synthetic-private-token', response.text)

    async def test_concurrent_reads_share_client_and_close_once(self):
        await self.pair()
        responses = await asyncio.gather(self.read(), self.read())
        self.assertEqual([r.status_code for r in responses], [200, 200])
        self.assertEqual(self.store.loads, 1)
        self.assertEqual(self.factory.created, 1)
        self.factory.error = LenDenAPIError('unauthorized', status_code=401)
        self.assertEqual((await self.read()).status_code, 502)
        self.factory.error = None
        self.assertEqual((await self.read()).status_code, 200)
        self.assertEqual(self.factory.created, 1)
        await self.app.aclose()
        await self.app.aclose()
        self.assertEqual(self.factory.closed, 1)

    async def test_upstream_timeout_is_bounded(self):
        await self.pair()
        self.factory.gate = asyncio.Event()
        self.app.timeout = 0.01
        response = await self.read()
        self.assertEqual(response.status_code, 504)
        self.assertEqual(response.json()['error'], 'upstream_timeout')
        self.assertEqual(self.app.reading, 0)

    async def test_projection_reports_omissions_partial_and_unknown_freshness(self):
        await self.pair()
        self.factory.payload = {'data': {'balance': None, 'loans': [{'loan_id': 'loan_1', 'amount': 12, 'name': 'synthetic-private'}] * 25}, 'success': False, 'message': 'synthetic-private'}
        response = await self.read()
        self.assertEqual(response.status_code, 200)
        result = response.json()
        self.assertFalse(result['ok'])
        self.assertTrue(result['partial_failure'])
        self.assertTrue(result['truncated'])
        self.assertEqual(result['freshness'], 'unknown')
        self.assertIsNone(result['upstream_as_of'])
        self.assertIsNone(result['data']['data']['balance'])
        self.assertNotIn('synthetic-private', response.text)
        self.assertLess(len(response.content), 40000)
        self.assertEqual(self.factory.calls, [('account_balance', {})])

    async def test_fixed_operation_input_limits_and_no_writes(self):
        await self.pair()
        for payload in ({'operation': 'withdraw', 'inputs': {}}, {'operation': 'account_balance', 'inputs': {'url': 'https://evil.invalid'}}, {'operation': 'portfolio_loans', 'inputs': {'page_size': 21}}, {'operation': 'portfolio_loans', 'inputs': {'start': -1}}, {'operation': 'account_balance', 'inputs': {}, 'headers': {}}):
            response = await self.http.post('/api/read', json=payload, headers={'X-LDC-Request': 'read'})
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.store.loads, 0)
        response = await self.http.post('/api/read', json={'operation': 'account_balance', 'inputs': {}})
        self.assertEqual(response.status_code, 403)

    async def test_repayment_purpose_and_obsolete_fields(self):
        await self.pair()
        response = await self.http.post('/api/read', json={
            'operation': 'repayment_summary_filtered', 'inputs': {'purpose': 'summary'}
        }, headers={'X-LDC-Request': 'read'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.factory.calls, [('repayment_summary_filtered', {'purpose': 'summary'})])
        for field in ('filters', 'start_date', 'end_date', 'investment_type', 'loan_type', 'status'):
            with self.subTest(field=field):
                response = await self.http.post('/api/read', json={
                    'operation': 'repayment_summary_filtered', 'inputs': {field: 'obsolete'}
                }, headers={'X-LDC-Request': 'read'})
                self.assertEqual(response.status_code, 400)
        self.assertEqual(len(self.factory.calls), 1)

    async def test_static_and_bootstrap_secret_never_exposed(self):
        notices = ['THIRD_PARTY_NOTICES.md', 'LICENSE'] + [f'licenses/{name}' for name in
                   ('echarts-LICENSE', 'echarts-NOTICE', 'echarts-d3-LICENSE', 'zrender-LICENSE',
                    'tslib-LICENSE', 'tslib-NOTICE', 'oriz-theme-LICENSE', 'tailwindcss-LICENSE')]
        for name in notices:
            filename = self.root / name
            filename.parent.mkdir(parents=True, exist_ok=True)
            content = f'Synthetic notice: {name}\n'.encode('utf-8')
            filename.write_bytes(content)
            response = await self.http.get('/' + name)
            self.assertEqual(response.status_code, 200, name)
            self.assertEqual(response.content, content)
            self.assertEqual(response.headers['content-type'], 'text/plain; charset=utf-8')
        for name in ('react-LICENSE', 'unknown-LICENSE'):
            (self.root / 'licenses' / name).write_text('Not allowlisted', encoding='utf-8')
        for path in ('/licenses', '/licenses/', '/licenses/react-LICENSE',
                     '/licenses/unknown-LICENSE', '/licenses/%65charts-LICENSE', '/LICENSE/'):
            response = await self.http.get(path)
            self.assertEqual(response.status_code, 404, path)
        for path in ('/.runtime/web/bootstrap.secret', '/.runtime/auth/session.dpapi', '/web_server.py', '/ldc_web/server.py', '/package.json', '/src/ui/../app.mjs', '/%69ndex.html'):
            response = await self.http.get(path)
            self.assertNotEqual(response.status_code, 200)
            self.assertNotIn(self.secret, response.text)
        response = await self.http.get('/index.html')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertIn("connect-src 'self'", response.headers['content-security-policy'])
        response = await self.http.get('/api/status?secret=synthetic')
        self.assertEqual(response.status_code, 400)
        self.assertNotIn(self.secret, response.text)
        if os.name != 'nt':
            self.assertEqual(self.app.bootstrap_path.stat().st_mode & 0o777, 0o600)

    async def test_backend_html_enables_only_local_bridge_without_changing_source(self):
        source = ('<!doctype html><html lang="en" class="oriz-static"><head>'
                  '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'">'
                  '</head><body>Unavailable in this website. Upstream access remains unverified; no account connection is established here.'
                  'Browser network connections are disabled.</body></html>')
        (self.root / 'index.html').write_text(source, encoding='utf-8')
        for path in ('/', '/index.html'):
            response = await self.http.get(path)
            self.assertEqual(response.status_code, 200)
            self.assertIn('data-local-api="enabled"', response.text)
            self.assertIn('class="oriz-static"', response.text)
            self.assertIn("connect-src 'self'", response.text)
            self.assertIn('upstream authentication and compatibility remain unverified', response.text)
            self.assertNotIn('Browser network connections are disabled.', response.text)
            self.assertEqual(int(response.headers['content-length']), len(response.content))
        self.assertEqual((self.root / 'index.html').read_text(encoding='utf-8'), source)
        self.assertEqual(self.store.loads, 0)

    async def test_rate_limit_and_concurrency(self):
        for _ in range(5):
            self.assertEqual((await self.http.post('/api/session')).status_code, 401)
        self.assertEqual((await self.pair()).status_code, 429)
        self.now += 61
        self.assertEqual((await self.pair()).status_code, 200)
        self.app.reading = 2
        self.assertEqual((await self.read()).status_code, 429)
        self.assertEqual(self.store.loads, 0)
        self.app.reading = 0


class HostedWebTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory(dir=Path.home() if os.name == 'nt' else None)
        self.root = Path(self.directory.name) / 'web'
        self.root.mkdir()
        self.portfolio_db = Path(self.directory.name) / 'portfolio.sqlite'
        saved_portfolio(self.portfolio_db)
        (self.root / 'index.html').write_text('<!doctype html><title>Synthetic</title>', encoding='utf-8')
        self.store, self.factory = Store(), Factory()
        self.signing = SigningFixture()
        self.app = create_app(root=self.root, store=self.store, client_factory=self.factory,
                              hosted=True, access_issuer=ISSUER, access_audience=AUDIENCE,
                              access_transport=self.signing.transport, portfolio_db=self.portfolio_db)
        self.app.access.wall_clock = lambda: NOW
        self.secret = self.app.bootstrap_path.read_text().strip()
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                     base_url=PUBLIC_ORIGIN, headers={
                                         'Origin': PUBLIC_ORIGIN, 'Sec-Fetch-Site': 'same-origin',
                                         'Cf-Access-Jwt-Assertion': self.signing.token()})

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.app.aclose()
        self.directory.cleanup()

    async def test_signed_access_reads_portfolio_without_local_pairing(self):
        self.assertFalse((await self.http.get('/api/status')).json()['paired'])
        response = await self.http.get('/api/portfolio')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['current']['rowCount'], 1)
        for role in ('current', 'history'):
            for kind in ('snapshot', 'identity'):
                response = await self.http.get(f'/api/portfolio/{role}/{kind}')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content, artifacts()[role][kind])
                self.assertEqual(response.headers['cache-control'], 'no-store')
        for path in ('/api/datasets', '/api/datasets/november/snapshot'):
            self.assertEqual((await self.http.get(path)).status_code, 404)
        self.assertIsNone(self.app.session_digest)
        self.assertEqual(self.store.loads, 0)
        self.assertEqual(self.factory.calls, [])

    async def test_authorized_same_origin_keeps_pairing_and_explicit_reads(self):
        self.assertEqual((await self.http.get('/')).status_code, 200)
        status = await self.http.get('/api/status')
        self.assertEqual(status.status_code, 200)
        self.assertFalse(status.json()['paired'])
        payload = {'operation': 'account_balance', 'inputs': {}}
        self.assertEqual((await self.http.post('/api/read', json=payload,
                                              headers={'X-LDC-Request': 'read'})).status_code, 401)
        self.assertEqual(self.store.loads, 0)
        response = await self.http.post('/api/session', headers={'X-LDC-Bootstrap': self.secret})
        self.assertEqual(response.status_code, 200)
        cookie = response.headers['set-cookie']
        for attribute in ('Secure', 'HttpOnly', 'SameSite=strict', 'Path=/api'):
            self.assertIn(attribute, cookie)
        self.assertNotIn('Domain=', cookie)
        self.assertEqual((await self.http.post('/api/read', json=payload)).status_code, 403)
        self.assertEqual(self.store.loads, 0)
        response = await self.http.post('/api/read', json=payload, headers={'X-LDC-Request': 'read'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.factory.calls, [('account_balance', {})])
        self.assertNotIn('synthetic-private', response.text)
        self.assertEqual((await self.http.post('/api/session', headers={
            'X-LDC-Bootstrap': self.secret})).status_code, 401)
        self.assertEqual(len(self.signing.requests), 1)

    async def test_paired_session_cannot_replace_access_assertion(self):
        paired = await self.http.post('/api/session', headers={'X-LDC-Bootstrap': self.secret})
        self.assertEqual(paired.status_code, 200)
        self.http.headers.pop('Cf-Access-Jwt-Assertion')
        response = await self.http.post('/api/read', json={
            'operation': 'account_balance', 'inputs': {}
        }, headers={'X-LDC-Request': 'read'})
        self.assertEqual(response.status_code, 403)
        self.http.headers['Cf-Access-Jwt-Assertion'] = self.signing.token(claims={'exp': NOW})
        self.assertEqual((await self.http.get('/api/status')).status_code, 403)
        self.assertEqual(self.store.loads, 0)
        self.assertEqual(self.factory.calls, [])

    async def test_authenticated_loopback_tunnel_needs_no_forwarded_metadata(self):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                     base_url='http://127.0.0.1:4178') as tunnel:
            response = await tunnel.get('/api/status', headers={
                'Host': 'ldc.chirag127.com', 'Origin': PUBLIC_ORIGIN,
                'Cf-Access-Jwt-Assertion': self.signing.token()})
            self.assertEqual(response.status_code, 200)
            self.assertFalse(response.json()['paired'])
        self.assertEqual(self.store.loads, 0)

    async def test_every_route_requires_valid_access_assertion(self):
        valid = self.signing.token()
        invalid_tokens = [None, 'invalid', valid.rsplit('.', 1)[0] + '.aW52YWxpZA',
                          self.signing.token(claims={'exp': NOW}),
                          self.signing.token(claims={'nbf': NOW + 1}),
                          self.signing.token(claims={'aud': ['other']}),
                          self.signing.token(claims={'iss': ISSUER + '/'})]
        for token in invalid_tokens:
            if token is None:
                self.http.headers.pop('Cf-Access-Jwt-Assertion', None)
            else:
                self.http.headers['Cf-Access-Jwt-Assertion'] = token
            for method, path in [('GET', '/'), ('HEAD', '/index.html'), ('GET', '/api/status'),
                                 ('POST', '/api/session'), ('POST', '/api/read'), ('GET', '/missing'),
                                 ('GET', '/api/portfolio'), ('GET', '/api/portfolio/current/snapshot'),
                                 ('GET', '/api/portfolio/history/identity')]:
                with self.subTest(token=token and token[-10:], method=method, path=path):
                    response = await self.http.request(method, path, headers={
                        'X-LDC-Bootstrap': self.secret, 'X-LDC-Request': 'read'})
                    self.assertEqual(response.status_code, 403)
        self.assertTrue(self.app.bootstrap_path.exists())
        self.assertEqual(self.store.loads, 0)
        self.assertEqual(self.factory.calls, [])

    async def test_exact_host_origin_and_fetch_metadata(self):
        for headers in ({'Host': '127.0.0.1:4178'}, {'Host': 'ldc.chirag127.com:443'},
                        {'Host': 'LDC.chirag127.com'}, {'Host': 'evil.invalid'},
                        {'Origin': 'http://ldc.chirag127.com'}, {'Origin': PUBLIC_ORIGIN + '/'},
                        {'Origin': 'https://evil.invalid'}, {'Origin': 'null'},
                        {'Sec-Fetch-Site': 'same-site'}, {'Sec-Fetch-Site': 'cross-site'}):
            with self.subTest(headers=headers):
                response = await self.http.post('/api/session', headers={
                    **headers, 'X-LDC-Bootstrap': self.secret})
                self.assertEqual(response.status_code, 403)
                self.assertNotIn('access-control-allow-origin', response.headers)
        self.http.headers.pop('Origin')
        self.assertEqual((await self.http.post('/api/session', headers={
            'X-LDC-Bootstrap': self.secret})).status_code, 403)
        # Normal browser navigations/assets omit Origin; Access is still mandatory.
        self.assertEqual((await self.http.get('/')).status_code, 200)
        self.assertTrue(self.app.bootstrap_path.exists())
        self.assertEqual(self.store.loads, 0)

    async def test_duplicate_security_headers_rejected(self):
        for name, value in [('Host', 'ldc.chirag127.com'), ('Origin', PUBLIC_ORIGIN),
                            ('Cf-Access-Jwt-Assertion', self.signing.token()),
                            ('Sec-Fetch-Site', 'same-origin'), ('Sec-Fetch-Mode', 'cors'),
                            ('Sec-Fetch-Dest', 'empty'), ('X-LDC-Bootstrap', self.secret),
                            ('X-LDC-Request', 'read'), ('Cookie', 'synthetic=1'),
                            ('Content-Length', '0'), ('Content-Type', 'application/json'),
                            ('Forwarded', 'proto=https'), ('X-Forwarded-Host', 'ldc.chirag127.com'),
                            ('X-Forwarded-Proto', 'https'), ('X-Forwarded-For', '127.0.0.1'),
                            ('CF-Connecting-IP', '127.0.0.1')]:
            with self.subTest(header=name):
                response = await self.http.post('/api/session', headers=[(name, value), (name, value)])
                self.assertEqual(response.status_code, 403)
        self.assertEqual(self.store.loads, 0)
        self.assertTrue(self.app.bootstrap_path.exists())

    async def test_direct_origin_and_forwarded_identity_cannot_bypass_access(self):
        self.http.headers.pop('Cf-Access-Jwt-Assertion')
        response = await self.http.get('http://127.0.0.1:4178/api/status', headers={
            'Host': 'ldc.chirag127.com', 'Forwarded': 'proto=https;host=ldc.chirag127.com',
            'X-Forwarded-Host': 'ldc.chirag127.com', 'X-Forwarded-Proto': 'https',
            'X-Forwarded-For': '127.0.0.1', 'CF-Connecting-IP': '127.0.0.1',
            'CF-Access-Authenticated-User-Email': 'synthetic@example.invalid',
            'Cookie': 'CF_Authorization=' + self.signing.token()})
        self.assertEqual(response.status_code, 403)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(
                app=self.app, client=('203.0.113.1', 1234)), base_url=PUBLIC_ORIGIN) as remote:
            response = await remote.get('/api/status', headers={
                'Origin': PUBLIC_ORIGIN, 'Cf-Access-Jwt-Assertion': self.signing.token(),
                'X-Forwarded-For': '127.0.0.1'})
            self.assertEqual(response.status_code, 403)
        self.assertEqual(self.store.loads, 0)

    def test_hosted_configuration_is_explicit_and_complete(self):
        for options in ({'hosted': True}, {'access_issuer': ISSUER, 'access_audience': AUDIENCE},
                        {'hosted': True, 'access_issuer': ISSUER}, {'hosted': 'true'}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                create_app(root=self.root, store=self.store, **options)


if __name__ == '__main__':
    unittest.main()
