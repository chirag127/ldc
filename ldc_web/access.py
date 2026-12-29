"""Cloudflare Access application JWT verification; no account credentials involved.

Protocol: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import json
import math
import re
import time

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

PUBLIC_ORIGIN = 'https://ldc.chirag127.com'
PUBLIC_HOST = 'ldc.chirag127.com'
MAX_TOKEN = 16384
MAX_JWKS = 65536
CACHE_SECONDS = 300
REFRESH_SECONDS = 30
FETCH_SECONDS = 5


def _decode(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', value):
        raise ValueError('Invalid encoding')
    return base64.b64decode(value + '=' * (-len(value) % 4), altchars=b'-_', validate=True)


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON member')
        result[key] = value
    return result


def _json(data):
    value = json.loads(data, object_pairs_hook=_object,
                       parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    if not isinstance(value, dict):
        raise ValueError('Expected object')
    return value


class AccessVerifier:
    def __init__(self, issuer, audience, *, transport=None,
                 clock=time.monotonic, wall_clock=time.time):
        if (not isinstance(issuer, str) or not re.fullmatch(
                r'https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com', issuer)):
            raise ValueError('Access issuer must be an exact HTTPS Cloudflare team domain')
        if (not isinstance(audience, str) or not 1 <= len(audience) <= 256
                or any(ord(c) <= 32 or ord(c) >= 127 for c in audience)):
            raise ValueError('Access audience must be a nonempty application AUD tag')
        self.issuer, self.audience = issuer, audience
        self.url = issuer + '/cdn-cgi/access/certs'
        self.transport, self.clock, self.wall_clock = transport, clock, wall_clock
        self._keys = {}
        self._expires = self._retry_at = float('-inf')
        self._lock = asyncio.Lock()

    async def _fetch(self):
        # Fixed public URL, TLS verification, no redirects/proxies/cookies from callers.
        async with asyncio.timeout(FETCH_SECONDS):
            async with httpx.AsyncClient(transport=self.transport, trust_env=False,
                    follow_redirects=False, timeout=FETCH_SECONDS,
                    limits=httpx.Limits(max_connections=1, max_keepalive_connections=0)) as client:
                async with client.stream('GET', self.url, headers={
                        'Accept': 'application/json', 'Accept-Encoding': 'identity'}) as response:
                    if response.status_code != 200 or response.headers.get('content-encoding', 'identity') != 'identity':
                        raise ValueError('Invalid key response')
                    length = response.headers.get('content-length')
                    if length is not None and (not length.isdecimal() or int(length) > MAX_JWKS):
                        raise ValueError('Oversized key response')
                    body = bytearray()
                    async for chunk in response.aiter_raw(chunk_size=4096):
                        if len(body) + len(chunk) > MAX_JWKS:
                            raise ValueError('Oversized key response')
                        body.extend(chunk)
        document = _json(body)
        entries = document.get('keys')
        if not isinstance(entries, list) or not 1 <= len(entries) <= 8:
            raise ValueError('Invalid key set')
        keys = {}
        for entry in entries:
            if not isinstance(entry, dict):
                raise ValueError('Invalid key')
            kid = entry.get('kid')
            if (not isinstance(kid, str) or not 1 <= len(kid) <= 256 or kid in keys
                    or entry.get('kty') != 'RSA' or entry.get('alg') != 'RS256'
                    or entry.get('use') != 'sig'
                    or ('key_ops' in entry and entry['key_ops'] != ['verify'])):
                raise ValueError('Invalid signing key')
            modulus = int.from_bytes(_decode(entry.get('n')), 'big')
            exponent = int.from_bytes(_decode(entry.get('e')), 'big')
            if not 2048 <= modulus.bit_length() <= 4096 or not 3 <= exponent <= 0xffffffff or exponent % 2 == 0:
                raise ValueError('Invalid RSA key')
            keys[kid] = rsa.RSAPublicNumbers(exponent, modulus).public_key()
        return keys

    async def _key(self, kid):
        async with self._lock:
            now = self.clock()
            if now < self._expires and kid in self._keys:
                return self._keys[kid]
            if now < self._retry_at:
                return None
            # Bound refreshes, including attacker-chosen unknown kids and failures.
            self._retry_at = now + REFRESH_SECONDS
            keys = await self._fetch()
            self._keys, self._expires = keys, self.clock() + CACHE_SECONDS
            return keys.get(kid)

    async def validate(self, token):
        try:
            if not isinstance(token, str) or not 1 <= len(token) <= MAX_TOKEN:
                return False
            encoded_header, encoded_claims, encoded_signature = token.split('.')
            header, claims = _json(_decode(encoded_header)), _json(_decode(encoded_claims))
            kid = header.get('kid')
            if (header.get('alg') != 'RS256' or not isinstance(kid, str)
                    or not 1 <= len(kid) <= 256 or 'crit' in header or 'b64' in header
                    or header.get('typ', 'JWT') != 'JWT'):
                return False
            audiences = claims.get('aud')
            if isinstance(audiences, str):
                audiences = [audiences]
            if (claims.get('iss') != self.issuer or not isinstance(audiences, list)
                    or not audiences or not all(isinstance(aud, str) for aud in audiences)
                    or self.audience not in audiences):
                return False
            expires, not_before = claims.get('exp'), claims.get('nbf')
            if (isinstance(expires, bool) or not isinstance(expires, (int, float))
                    or isinstance(not_before, bool) or not isinstance(not_before, (int, float))):
                return False
            if not math.isfinite(expires) or not math.isfinite(not_before):
                return False
            now = self.wall_clock()
            if not not_before <= now < expires:
                return False
            signature = _decode(encoded_signature)
            key = await self._key(kid)
            if key is None:
                return False
            key.verify(signature, f'{encoded_header}.{encoded_claims}'.encode('ascii'),
                       padding.PKCS1v15(), hashes.SHA256())
            # A fetch can outlast the token's validity window.
            return not_before <= self.wall_clock() < expires
        except (ValueError, TypeError, UnicodeError, binascii.Error, RecursionError,
                OverflowError, InvalidSignature, httpx.HTTPError, TimeoutError):
            return False
