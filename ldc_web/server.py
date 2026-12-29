"""Bounded local HTTP adapter. No credential access until an authorized read."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import secrets
import tempfile
import time
from collections import deque
from datetime import datetime, timezone

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from ldc_api import LenDenAPIError, LenDenClient, READ_OPERATIONS
from ldc_api.store_config import credential_store
from ldc_api.store import _restrict_user_acl
from ldc_mcp.projection import project
from .access import AccessVerifier, PUBLIC_HOST, PUBLIC_ORIGIN
from .datasets import LIMITS, PortfolioStore, PortfolioUnavailable

ROOT = Path(__file__).resolve().parents[1]
COOKIE = 'ldc_local_session'
MAX_BODY = 8192
MAX_OUTPUT = 40000
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
HEADERS = {'Cache-Control': 'no-store', 'Content-Security-Policy': CSP,
           'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
           'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY'}
ASSETS = {
    '/': ('index.html', 'text/html'), '/index.html': ('index.html', 'text/html'),
    '/src/styles.css': ('src/styles.css', 'text/css'),
    '/openapi/upstream.json': ('openapi/upstream.json', 'application/json'),
    '/vendor/echarts-runtime.mjs': ('vendor/echarts-runtime.mjs', 'text/javascript'),
    '/vendor/oriz-theme.css': ('vendor/oriz-theme.css', 'text/css'),
    '/THIRD_PARTY_NOTICES.md': ('THIRD_PARTY_NOTICES.md', 'text/plain'),
    '/LICENSE': ('LICENSE', 'text/plain'),
    **{f'/licenses/{name}': (f'licenses/{name}', 'text/plain') for name in
       ('echarts-LICENSE', 'echarts-NOTICE', 'echarts-d3-LICENSE', 'zrender-LICENSE',
        'tslib-LICENSE', 'tslib-NOTICE', 'oriz-theme-LICENSE', 'tailwindcss-LICENSE')},
    **{f'/src/{name}.mjs': (f'src/{name}.mjs', 'text/javascript') for name in
       ('app', 'imports', 'analysis', 'reference-analysis', 'ui/dom', 'ui/charts', 'ui/portfolio', 'ui/research', 'ui/guide', 'ui/connection', 'ui/private-ledger')},
}
FIELDS = {
    'portfolio_summary': {'investment_type', 'loan_type', 'tenure', 'order_status', 'order_id', 'order_ids', 'product_breakdown'},
    'portfolio_loans': {'loan_type', 'investment_type', 'scheme_id', 'order_ids', 'start', 'page_size'},
    'available_loans': {'filters', 'sort_by', 'start', 'page_size', 'loan_ids', 'collection_id'},
    'available_loan_details': {'loan_id', 'check_platform_fee'},
    'borrower_details': {'loan_id', 'source'},
    'illustrative_returns': {'loan_roi_data', 'selected_amount'},
    'orders': {'status', 'investment_type', 'start', 'page_size'},
    'order_loans': {'order_id', 'status', 'start', 'page_size'},
    'transactions': {'start', 'page_size', 'filters', 'sort_by'},
    'repayment_summary_filtered': {'purpose'},
}


def _restrict(path: Path):
    if os.name == 'nt':
        _restrict_user_acl(path)
    else:
        path.chmod(0o700 if path.is_dir() else 0o600)


def _bootstrap(path: Path) -> str:
    # Restrict the directory before ever writing plaintext. Never print the value.
    path.parent.mkdir(parents=True, exist_ok=True)
    _restrict(path.parent)
    secret = secrets.token_urlsafe(32)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.pair-')
    try:
        _restrict(Path(temporary))
        with os.fdopen(fd, 'w', encoding='ascii') as handle:
            fd = -1
            handle.write(secret + '\n')
        os.replace(temporary, path)
    finally:
        if fd != -1:
            os.close(fd)
        Path(temporary).unlink(missing_ok=True)
    return secret


def _digest(value: str) -> bytes:
    return hashlib.sha256(value.encode('utf-8')).digest()


def _error(code: str, status: int, **metadata):
    return JSONResponse({'ok': False, 'error': code, **metadata}, status_code=status)


def _validate(value, depth=0):
    if depth > 5:
        raise ValueError
    if value is None or type(value) is bool:
        return
    if type(value) in (int, float):
        if not math.isfinite(value) or abs(value) > 1e12:
            raise ValueError
    elif isinstance(value, str):
        if len(value) > 128 or any(ord(c) < 32 for c in value):
            raise ValueError
    elif isinstance(value, (dict, list)):
        if len(value) > 20:
            raise ValueError
        if isinstance(value, dict):
            for key in value:
                if not isinstance(key, str):
                    raise ValueError
                _validate(key, depth + 1)
            value = value.values()
        for item in value:
            _validate(item, depth + 1)
    else:
        raise ValueError


class LocalWebApp:
    def __init__(self, *, root: Path, port: int, bootstrap_path: Path,
                 store=None, credential_path=None, key_path=None, access=None, portfolio_db=None,
                 client_factory=LenDenClient, timeout=30.0, clock=time.monotonic):
        self.root, self.port, self.bootstrap_path = root.resolve(), port, bootstrap_path
        self.access = access
        self.portfolio = PortfolioStore(portfolio_db, static_root=self.root) if portfolio_db is not None else None
        self.store = store if store is not None else credential_store(
            credential_path, key_path=key_path, default_path=root / '.runtime/auth/session.dpapi')
        self.client_factory, self.timeout, self.clock = client_factory, timeout, clock
        self.bootstrap_digest = _digest(_bootstrap(bootstrap_path))
        self.bootstrap_expires = clock() + 600
        self.session_digest = None
        self.session_expires = 0
        self.rate = {key: deque() for key in ('api', 'pair', 'read')}
        self.active = self.reading = 0
        self._client = None
        self._client_context = None
        self._client_lock = asyncio.Lock()
        self._closed = False

    async def _get_client(self):
        async with self._client_lock:
            if self._closed:
                raise RuntimeError('Bridge closed')
            if self._client is None:
                credentials = await self.store.load()
                context = self.client_factory(credentials, store=self.store,
                    max_response_bytes=262144, request_timeout=min(self.timeout, 25))
                client = await context.__aenter__()
                self._client_context, self._client = context, client
            return self._client

    async def aclose(self):
        async with self._client_lock:
            self._closed = True
            context, self._client_context = self._client_context, None
            self._client = None
            try:
                if context is not None:
                    await context.__aexit__(None, None, None)
            finally:
                self.bootstrap_path.unlink(missing_ok=True)
                self.bootstrap_digest = self.session_digest = None

    def _limited(self, key, maximum):
        queue, now = self.rate[key], self.clock()
        while queue and now - queue[0] >= 60:
            queue.popleft()
        if len(queue) >= maximum:
            return True
        queue.append(now)
        return False

    def _paired(self, request):
        value = request.cookies.get(COOKIE, '')
        return (self.session_digest is not None and self.clock() < self.session_expires
                and len(value) <= 128 and hmac.compare_digest(_digest(value), self.session_digest))

    def _trusted(self, request):
        headers = request.headers
        for key in ('host', 'origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'content-length', 'content-type', 'x-ldc-bootstrap', 'x-ldc-request', 'cookie', 'cf-access-jwt-assertion', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'cf-connecting-ip'):
            if len(headers.getlist(key)) > 1:
                return False
        host = headers.get('host', '')
        allowed_hosts = {PUBLIC_HOST} if self.access is not None else {
            f'127.0.0.1:{self.port}', f'localhost:{self.port}', f'[::1]:{self.port}'}
        if host not in allowed_hosts:
            return False
        if request.client is None or request.client.host not in {'127.0.0.1', '::1', '::ffff:127.0.0.1'}:
            return False
        expected_origin = PUBLIC_ORIGIN if self.access is not None else f'http://{host}'
        origin = headers.get('origin')
        # Browsers omit Origin on navigations/static GETs; never infer it from forwarding headers.
        if origin is not None and origin != expected_origin:
            return False
        if request.method == 'POST' and origin != expected_origin:
            return False
        public_navigation = (request.method in {'GET', 'HEAD'}
                             and request.scope['path'] in {'/', '/index.html'}
                             and headers.get('sec-fetch-mode') == 'navigate'
                             and headers.get('sec-fetch-dest') == 'document')
        if headers.get('sec-fetch-site') not in (None, 'none', 'same-origin') and not public_navigation:
            return False
        # Hosted TLS terminates at Access; the tunnel still connects over loopback HTTP.
        return request.scope.get('scheme') in ({'http', 'https'} if self.access is not None else {'http'})

    async def _body(self, request):
        length = request.headers.get('content-length')
        if length is not None and (not length.isdecimal() or int(length) > MAX_BODY):
            raise OverflowError
        body = bytearray()
        async with asyncio.timeout(5):
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX_BODY:
                    raise OverflowError
                body.extend(chunk)
        return body

    async def _dispatch(self, request):
        path = request.scope['path']
        if not self._trusted(request):
            return _error('forbidden', 403)
        if self.access is not None and not await self.access.validate(request.headers.get('cf-access-jwt-assertion')):
            return _error('access_denied', 403)
        if request.scope.get('query_string'):
            return _error('query_not_allowed', 400)
        if request.scope.get('raw_path', path.encode()) != path.encode():
            return _error('not_found', 404)
        if not path.startswith('/api/'):
            if request.method not in {'GET', 'HEAD'}:
                return _error('method_not_allowed', 405)
            asset = ASSETS.get(path)
            if asset is None:
                return _error('not_found', 404)
            expected = self.root / asset[0]
            file = expected.resolve()
            if file != expected or not file.is_relative_to(self.root):
                return _error('not_found', 404)
            try:
                if not file.is_file():
                    return _error('asset_unavailable', 503)
                body = await asyncio.to_thread(file.read_bytes)
            except OSError:
                return _error('asset_unavailable', 503)
            if asset[0] == 'index.html':
                body = body.replace(b'<html ', b'<html data-local-api="enabled" ', 1)
                body = body.replace(b"connect-src 'none'", b"connect-src 'self'", 1)
                body = body.replace(b'Unavailable in this website. Upstream access remains unverified; no account connection is established here.',
                    b'Local read bridge available in Integration guide. Pairing is required; upstream authentication and compatibility remain unverified.', 1)
                body = body.replace(b'Browser network connections are disabled.',
                    b'Only same-origin local bridge connections are permitted. Reads require explicit selection and local pairing.', 1)
            return Response(body if request.method == 'GET' else b'', media_type=asset[1], headers={'Content-Length': str(len(body))})
        if self._limited('api', 60):
            return _error('rate_limited', 429)
        if path == '/api/status' and request.method == 'GET':
            return JSONResponse({'ok': True, 'paired': bool(self._paired(request)),
                'upstream_authentication': 'unknown', 'compatibility': 'source_inferred',
                'live_verified': False, 'operations': sorted(READ_OPERATIONS)})
        if path == '/api/session' and request.method == 'POST':
            if self._limited('pair', 5):
                return _error('rate_limited', 429)
            if await self._body(request):
                return _error('invalid_input', 400)
            secret = request.headers.get('x-ldc-bootstrap', '')
            if (self.bootstrap_digest is None or self.clock() >= self.bootstrap_expires
                    or len(secret) > 128 or not hmac.compare_digest(_digest(secret), self.bootstrap_digest)):
                return _error('pairing_rejected', 401)
            # No await between consuming the one-time secret and issuing a session.
            self.bootstrap_path.unlink(missing_ok=True)
            self.bootstrap_digest = None
            session = secrets.token_urlsafe(32)
            self.session_digest, self.session_expires = _digest(session), self.clock() + 3600
            response = JSONResponse({'ok': True, 'paired': True, 'upstream_authentication': 'unknown'})
            # Host-only; hosted browsers must never send this cookie over plaintext HTTP.
            response.set_cookie(COOKIE, session, httponly=True, secure=self.access is not None,
                                samesite='strict', max_age=3600, path='/api')
            return response
        if path == '/api/portfolio' or path.startswith('/api/portfolio/'):
            if self.access is None and not self._paired(request):
                return _error('local_session_required', 401)
            if request.method != 'GET':
                return _error('method_not_allowed', 405)
            if path == '/api/portfolio':
                if self.portfolio is None:
                    return _error('portfolio_unavailable', 404)
                return JSONResponse(self.portfolio.manifest())
            parts = path.split('/')
            if len(parts) != 5 or parts[3] not in {'current', 'history'} or parts[4] not in LIMITS:
                return _error('not_found', 404)
            if self.portfolio is None:
                return _error('portfolio_unavailable', 404)
            try:
                body = await asyncio.to_thread(self.portfolio.read, parts[3], parts[4])
            except PortfolioUnavailable:
                return _error('portfolio_unavailable', 404)
            return Response(body, media_type='application/json')
        if path != '/api/read':
            return _error('not_found', 404)
        if request.method != 'POST':
            return _error('method_not_allowed', 405)
        if not self._paired(request):
            return _error('local_session_required', 401)
        if request.headers.get('x-ldc-request') != 'read':
            return _error('forbidden', 403)
        if self._limited('read', 20):
            return _error('rate_limited', 429)
        if request.headers.get('content-type', '').split(';')[0].strip() != 'application/json':
            return _error('invalid_input', 415)
        try:
            payload = json.loads(await self._body(request), parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
            if not isinstance(payload, dict) or set(payload) != {'operation', 'inputs'}:
                raise ValueError
            operation, inputs = payload['operation'], payload['inputs']
            if not isinstance(operation, str) or operation not in READ_OPERATIONS or not isinstance(inputs, dict):
                raise ValueError
            if set(inputs) - FIELDS.get(operation, set()):
                raise ValueError
            _validate(inputs)
            if 'start' in inputs and (type(inputs['start']) is not int or not 0 <= inputs['start'] <= 100000):
                raise ValueError
            if 'page_size' in inputs and (type(inputs['page_size']) is not int or not 1 <= inputs['page_size'] <= 20):
                raise ValueError
        except (ValueError, UnicodeError, RecursionError):
            return _error('invalid_input', 400)
        if self.reading >= 2:
            return _error('busy', 429)
        self.reading += 1
        try:
            async with asyncio.timeout(self.timeout):
                client = await self._get_client()
                result = project(await client.read(operation, **inputs))
            result.update(operation=operation, received_at=datetime.now(timezone.utc).isoformat(),
                          freshness='unknown', upstream_as_of=None, completeness='partial' if result['truncated'] or result['partial_failure'] else 'unknown')
            response = JSONResponse(result)
            return response if len(response.body) <= MAX_OUTPUT else _error('output_limit', 502)
        except LenDenAPIError as error:
            # Derive only fixed codes, never exception text or upstream payloads.
            code = error.code
            status = 400 if code in {'input', 'operation'} else 502
            return _error('upstream_' + code, status, upstream_status=error.status_code or None,
                          freshness='unknown', live_verified=False)
        except TimeoutError:
            return _error('upstream_timeout', 504, freshness='unknown', live_verified=False)
        finally:
            self.reading -= 1

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'lifespan':
            while True:
                message = await receive()
                if message['type'] == 'lifespan.startup':
                    await send({'type': 'lifespan.startup.complete'})
                elif message['type'] == 'lifespan.shutdown':
                    await self.aclose()
                    await send({'type': 'lifespan.shutdown.complete'})
                    return
        if scope['type'] != 'http':
            await send({'type': 'websocket.close', 'code': 1008})
            return
        if self.active >= 8:
            response = _error('busy', 503)
        else:
            self.active += 1
            try:
                response = await self._dispatch(Request(scope, receive))
            except OverflowError:
                response = _error('body_limit', 413)
            except TimeoutError:
                response = _error('request_timeout', 408)
            except Exception:
                # ASGI boundary: unexpected failures must not log request secrets or expose traceback.
                response = _error('internal_error', 500)
            finally:
                self.active -= 1
        response.headers.update(HEADERS)
        await response(scope, receive, send)


def create_app(*, root=ROOT, port=4178, bootstrap_path=None, store=None,
               credential_path=None, key_path=None, hosted=False, portfolio_db=None,
               access_issuer=None, access_audience=None, access_transport=None,
               client_factory=LenDenClient, timeout=30.0, clock=time.monotonic):
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('Invalid port')
    if type(hosted) is not bool:
        raise ValueError('Hosted mode must be explicitly enabled')
    if not hosted and any(value is not None for value in (access_issuer, access_audience, access_transport)):
        raise ValueError('Access configuration requires hosted mode')
    access = AccessVerifier(access_issuer, access_audience, transport=access_transport) if hosted else None
    root = Path(root)
    return LocalWebApp(root=root, port=port,
        bootstrap_path=Path(bootstrap_path) if bootstrap_path is not None else root / '.runtime/web/bootstrap.secret',
        store=store, credential_path=credential_path, key_path=key_path, access=access, portfolio_db=portfolio_db,
        client_factory=client_factory, timeout=timeout, clock=clock)
