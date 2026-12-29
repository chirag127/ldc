"""Offline Access verification with ephemeral signing keys and mock public JWKS."""
import asyncio
import base64
import json
import unittest

import httpx
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from ldc_web.access import AccessVerifier, CACHE_SECONDS, MAX_JWKS, REFRESH_SECONDS

ISSUER = 'https://synthetic-team.cloudflareaccess.com'
AUDIENCE = 'synthetic-application'
NOW = 2000000000


def encoded(value):
    return base64.urlsafe_b64encode(value).rstrip(b'=').decode('ascii')


class BytesStream(httpx.AsyncByteStream):
    def __init__(self, body):
        self.body = body

    async def __aiter__(self):
        for start in range(0, len(self.body), 1024):
            yield self.body[start:start + 1024]


class SigningFixture:
    def __init__(self):
        self.private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        public = self.private.public_key().public_numbers()
        self.jwk = {'kid': 'synthetic-key', 'kty': 'RSA', 'alg': 'RS256', 'use': 'sig',
                    'n': encoded(public.n.to_bytes(256, 'big')),
                    'e': encoded(public.e.to_bytes(3, 'big'))}
        self.requests = []
        self.status = 200
        self.headers = {}
        self.body = None
        self.error = False
        self.transport = httpx.MockTransport(self.respond)

    def token(self, *, claims=None, header=None):
        claims = {'iss': ISSUER, 'aud': [AUDIENCE], 'exp': NOW + 600, 'nbf': NOW - 1,
                  **(claims or {})}
        header = {'alg': 'RS256', 'kid': self.jwk['kid'], 'typ': 'JWT', **(header or {})}
        message = '.'.join(encoded(json.dumps(value).encode()) for value in (header, claims))
        signature = self.private.sign(message.encode(), padding.PKCS1v15(), hashes.SHA256())
        return message + '.' + encoded(signature)

    def respond(self, request):
        self.requests.append(request)
        if self.error:
            raise httpx.ConnectError('Synthetic outage', request=request)
        body = self.body if self.body is not None else json.dumps({'keys': [self.jwk]}).encode()
        return httpx.Response(self.status, headers=self.headers, stream=BytesStream(body))


class AccessTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.fixture = SigningFixture()
        self.now = 100.0
        self.wall = NOW
        self.verifier = AccessVerifier(ISSUER, AUDIENCE, transport=self.fixture.transport,
                                       clock=lambda: self.now, wall_clock=lambda: self.wall)

    async def test_signed_token_and_bounded_public_cache(self):
        token = self.fixture.token()
        self.assertTrue(await self.verifier.validate(token))
        self.assertTrue(await self.verifier.validate(token))
        self.assertEqual(len(self.fixture.requests), 1)
        request = self.fixture.requests[0]
        self.assertEqual(str(request.url), ISSUER + '/cdn-cgi/access/certs')
        for name in ('cookie', 'authorization', 'cf-access-jwt-assertion'):
            self.assertNotIn(name, request.headers)
        self.now += CACHE_SECONDS
        self.assertTrue(await self.verifier.validate(token))
        self.assertEqual(len(self.fixture.requests), 2)

    async def test_absent_malformed_and_invalid_signatures(self):
        token = self.fixture.token()
        unsigned = token.rsplit('.', 1)[0] + '.' + encoded(b'not a signature')
        for invalid in (None, '', 'not.jwt', token + '.extra', 'x' * 16385, unsigned):
            with self.subTest(token=invalid and invalid[:20]):
                self.assertFalse(await self.verifier.validate(invalid))
        other = SigningFixture()
        self.assertFalse(await self.verifier.validate(other.token()))

    async def test_exact_issuer_audience_and_time_claims(self):
        for claims in ({'iss': ISSUER + '/'}, {'iss': 'https://other.cloudflareaccess.com'},
                       {'aud': ['other']}, {'aud': []}, {'aud': [AUDIENCE, 1]},
                       {'exp': NOW}, {'exp': NOW - 1}, {'nbf': NOW + 1},
                       {'exp': None}, {'nbf': None}, {'exp': True}, {'nbf': '0'},
                       {'exp': float('inf')}):
            with self.subTest(claims=claims):
                self.assertFalse(await self.verifier.validate(self.fixture.token(claims=claims)))
        self.assertTrue(await self.verifier.validate(self.fixture.token(claims={'aud': AUDIENCE})))
        self.wall = NOW + 600
        self.assertFalse(await self.verifier.validate(self.fixture.token()))

    async def test_algorithm_and_untrusted_key_location_are_not_used(self):
        for header in ({'alg': 'none'}, {'alg': 'HS256'}, {'alg': 'RS512'},
                       {'crit': ['custom']}, {'b64': False}, {'kid': ''}):
            self.assertFalse(await self.verifier.validate(self.fixture.token(header=header)))
        self.assertEqual(self.fixture.requests, [])
        self.assertTrue(await self.verifier.validate(self.fixture.token(header={
            'jku': 'https://evil.invalid/keys', 'x5u': 'https://evil.invalid/cert'})))
        self.assertEqual(str(self.fixture.requests[0].url), ISSUER + '/cdn-cgi/access/certs')

    async def test_unknown_key_refresh_is_rate_bounded_and_rotation_works(self):
        self.assertTrue(await self.verifier.validate(self.fixture.token()))
        unknown = self.fixture.token(header={'kid': 'rotated'})
        self.assertFalse(await self.verifier.validate(unknown))
        self.assertEqual(len(self.fixture.requests), 1)
        self.now += REFRESH_SECONDS
        self.fixture.jwk['kid'] = 'rotated'
        self.assertTrue(await self.verifier.validate(unknown))
        self.assertEqual(len(self.fixture.requests), 2)
        for index in range(10):
            self.assertFalse(await self.verifier.validate(self.fixture.token(header={'kid': str(index)})))
        self.assertEqual(len(self.fixture.requests), 2)

    async def test_expired_cache_outage_fails_closed_and_is_rate_bounded(self):
        token = self.fixture.token()
        self.assertTrue(await self.verifier.validate(token))
        self.now += CACHE_SECONDS
        self.fixture.error = True
        self.assertFalse(await self.verifier.validate(token))
        self.assertFalse(await self.verifier.validate(token))
        self.assertEqual(len(self.fixture.requests), 2)
        self.now += REFRESH_SECONDS
        self.fixture.error = False
        self.assertTrue(await self.verifier.validate(token))

    async def test_concurrent_validation_shares_one_fetch(self):
        results = await asyncio.gather(*(self.verifier.validate(self.fixture.token()) for _ in range(4)))
        self.assertEqual(results, [True] * 4)
        self.assertEqual(len(self.fixture.requests), 1)

    async def test_bad_key_responses_fail_closed(self):
        cases = [
            (302, {'Location': 'https://evil.invalid'}, b''),
            (500, {}, b'{}'),
            (200, {'Content-Length': str(MAX_JWKS + 1)}, b'{}'),
            (200, {}, b'x' * (MAX_JWKS + 1)),
            (200, {'Content-Encoding': 'gzip'}, b'{}'),
            (200, {}, b'{"keys":[],"keys":[]}'),
            (200, {}, json.dumps({'keys': [self.fixture.jwk] * 9}).encode()),
            (200, {}, json.dumps({'keys': [self.fixture.jwk, self.fixture.jwk]}).encode()),
            (200, {}, json.dumps({'keys': [{**self.fixture.jwk, 'alg': 'HS256'}]}).encode()),
            (200, {}, json.dumps({'keys': [{**self.fixture.jwk, 'n': 'AQAB'}]}).encode()),
        ]
        for status, headers, body in cases:
            with self.subTest(status=status, headers=headers, body_size=len(body)):
                self.fixture.status, self.fixture.headers, self.fixture.body = status, headers, body
                verifier = AccessVerifier(ISSUER, AUDIENCE, transport=self.fixture.transport,
                                          wall_clock=lambda: NOW)
                self.assertFalse(await verifier.validate(self.fixture.token()))

    def test_configuration_rejects_non_public_or_inexact_issuers(self):
        for issuer in (None, '', 'http://synthetic-team.cloudflareaccess.com',
                       ISSUER + '/', ISSUER + ':443', ISSUER + '/keys',
                       'https://127.0.0.1', 'https://evil.invalid',
                       'https://user@synthetic-team.cloudflareaccess.com'):
            with self.subTest(issuer=issuer), self.assertRaises(ValueError):
                AccessVerifier(issuer, AUDIENCE)
        for audience in (None, '', 'bad audience', 'x' * 257):
            with self.subTest(audience=audience), self.assertRaises(ValueError):
                AccessVerifier(ISSUER, audience)


if __name__ == '__main__':
    unittest.main()
