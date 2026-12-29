import asyncio
import base64
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
import httpx
from ldc_api import Credentials, DPAPICredentialStore, LenDenClient, LenDenAPIError, MemoryCredentialStore


def credentials(token='old'):
    return Credentials(mobile='9000000000', investor_id='test', access_token=token, refresh_token='refresh')


class AuthTests(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_401_single_refresh(self):
        refreshes, keys = [], []
        async def handler(r):
            keys.append(r.headers['x-ldc-key'])
            if r.url.path.endswith('generate-token'):
                refreshes.append(r)
                await asyncio.sleep(0.01)
                return httpx.Response(200, json={'success': 1, 'data': 'new'})
            return httpx.Response(200, json={'success': 1}) if r.headers['Authorization'] == 'Token new' else httpx.Response(401)
        store = MemoryCredentialStore(credentials())
        async with LenDenClient(credentials(), store=store, transport=httpx.MockTransport(handler)) as client:
            result = await asyncio.gather(*(client.get_account_status() for _ in range(12)))
        self.assertEqual(len(result), 12)
        self.assertEqual(len(refreshes), 1)
        self.assertEqual((await store.load()).access_token, 'new')
        self.assertEqual(len(set(keys)), len(keys))

    async def test_jwt_exp_only_scheduling_not_authorization(self):
        for expiry, expected in [(time.time() - 1, 1), (time.time() + 3600, 0)]:
            token = 'unverified.' + base64.urlsafe_b64encode(json.dumps({'exp': expiry}).encode()).decode().rstrip('=') + '.unsigned'
            refreshes = []
            def handler(r):
                if r.url.path.endswith('generate-token'):
                    refreshes.append(r)
                    return httpx.Response(200, json={'success': 1, 'data': 'new'})
                return httpx.Response(403, text='denied')
            async with LenDenClient(credentials(token), transport=httpx.MockTransport(handler)) as client:
                with self.assertRaises(LenDenAPIError) as caught: await client.get_account_status()
                self.assertEqual(caught.exception.code, 'forbidden')
            self.assertEqual(len(refreshes), expected)

    async def test_second_401_stops(self):
        paths = []
        def handler(r):
            paths.append(r.url.path)
            return httpx.Response(200, json={'success': 1, 'data': 'new'}) if r.url.path.endswith('generate-token') else httpx.Response(401)
        async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
            with self.assertRaises(LenDenAPIError) as caught: await client.get_account_status()
            self.assertEqual((caught.exception.code, caught.exception.status_code), ('unauthorized', 401))
        self.assertEqual(len(paths), 3)

    async def test_failed_persistence_blocks_token_publication_and_replay(self):
        class Failing(MemoryCredentialStore):
            def save_locked(self, credentials): raise OSError('private token disk path')
        calls = []
        def handler(r):
            calls.append(r)
            return httpx.Response(200, json={'success': 1, 'data': 'new'})
        async with LenDenClient(credentials(), store=Failing(credentials()), transport=httpx.MockTransport(handler)) as client:
            for _ in range(2):
                with self.assertRaises(LenDenAPIError) as caught: await client.refresh_session()
                self.assertEqual(caught.exception.code, 'store')
            self.assertEqual(client._auth.credentials.access_token, 'old')
        self.assertEqual(len(calls), 1)

    async def test_refresh_cancel_latches_uncertain_outcome(self):
        started = asyncio.Event()
        calls = []
        async def handler(r):
            calls.append(r)
            started.set()
            await asyncio.Event().wait()
        async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
            task = asyncio.create_task(client.refresh_session())
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError): await task
            with self.assertRaises(LenDenAPIError): await client.get_account_status()
        self.assertEqual(len(calls), 1)

    async def test_two_auth_owners_share_refresh_transaction(self):
        store = MemoryCredentialStore(credentials())
        refreshes = []
        async def handler(r):
            if r.url.path.endswith('generate-token'):
                refreshes.append(r)
                await asyncio.sleep(0.01)
                return httpx.Response(200, json={'success': 1, 'data': 'new'})
            return httpx.Response(200, json={'success': 1}) if r.headers['Authorization'] == 'Token new' else httpx.Response(401)
        async with LenDenClient(credentials(), store=store, transport=httpx.MockTransport(handler)) as a, LenDenClient(credentials(), store=store, transport=httpx.MockTransport(handler)) as b:
            await asyncio.gather(a.get_account_status(), b.get_account_status())
        self.assertEqual(len(refreshes), 1)

    async def test_refresh_denial_rate_limit_malformed_not_retried(self):
        for status, payload in [(403, b'secret'), (429, b''), (200, b'{}'), (200, b'{"success":1,"data":""}')]:
            calls = []
            def handler(r):
                calls.append(r)
                return httpx.Response(status, content=payload, headers={'Retry-After': '0'})
            async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
                for _ in range(2):
                    with self.assertRaises(LenDenAPIError): await client.refresh_session()
            self.assertEqual(len(calls), 1)

    async def test_explicit_concurrent_refresh_and_failure_single_flight(self):
        for status in (200, 403):
            calls = []
            async def handler(request):
                calls.append(request)
                await asyncio.sleep(0.01)
                return httpx.Response(status, json={'success': 1, 'data': 'new'})
            async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
                results = await asyncio.gather(*(client.refresh_session() for _ in range(12)), return_exceptions=True)
            self.assertEqual(len(calls), 1)
            if status == 403:
                self.assertTrue(all(isinstance(result, LenDenAPIError) and result.code == 'forbidden' for result in results))
            else:
                self.assertEqual(results, [None] * 12)

    async def test_rejects_changed_store_identity_without_network(self):
        original = credentials()
        changed = Credentials.from_mapping({**original.model_dump(), 'investor_id': 'different', 'access_token': 'new'})
        calls = []
        async with LenDenClient(original, store=MemoryCredentialStore(changed), transport=httpx.MockTransport(lambda r: calls.append(r))) as client:
            with self.assertRaises(LenDenAPIError) as caught:
                await client.refresh_session()
            self.assertEqual(caught.exception.code, 'credentials')
            self.assertEqual(client._auth.credentials, original)
        self.assertEqual(calls, [])

    async def test_uncertain_refresh_survives_new_auth_owner(self):
        for failure in ('transport', 'persistence', 'cancellation'):
            class Store(MemoryCredentialStore):
                def save_locked(self, value):
                    if failure == 'persistence':
                        raise OSError('private')
                    super().save_locked(value)
            store = Store(credentials())
            calls = []
            started = asyncio.Event()
            async def handler(request):
                calls.append(request)
                started.set()
                if failure == 'transport':
                    raise httpx.ReadError('private')
                if failure == 'cancellation':
                    await asyncio.Event().wait()
                return httpx.Response(200, json={'success': 1, 'data': 'new'})
            async with LenDenClient(credentials(), store=store, transport=httpx.MockTransport(handler)) as client:
                task = asyncio.create_task(client.refresh_session())
                await started.wait()
                if failure == 'cancellation':
                    task.cancel()
                with self.assertRaises((LenDenAPIError, asyncio.CancelledError)):
                    await task
            async with LenDenClient(credentials(), store=store, transport=httpx.MockTransport(handler)) as restarted:
                with self.assertRaises(LenDenAPIError) as caught:
                    await restarted.get_account_status()
                self.assertEqual(caught.exception.code, 'refresh')
                with self.assertRaises(LenDenAPIError) as caught:
                    await restarted.refresh_session()
                self.assertEqual(caught.exception.code, 'refresh')
            self.assertEqual(len(calls), 1)
            with self.assertRaises(LenDenAPIError):
                await store.load()

    @unittest.skipUnless(os.name == 'nt', 'Windows DPAPI required')
    async def test_dpapi_pending_claim_survives_store_recreation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'test.dpapi'
            store = DPAPICredentialStore(path)
            await store.save(credentials())
            async with store.locked():
                store.begin_refresh_locked()
            restarted = DPAPICredentialStore(path)
            with self.assertRaises(LenDenAPIError) as caught:
                await restarted.load()
            self.assertEqual(caught.exception.code, 'refresh')
            # Ordinary saving must never silently resolve an uncertain refresh.
            await restarted.save(credentials('new'))
            with self.assertRaises(LenDenAPIError):
                await restarted.load()

    async def test_total_deadline_includes_rate_limit_wait(self):
        calls = []
        async def handler(request):
            calls.append(request)
            return httpx.Response(429, headers={'Retry-After': '1'})
        async with LenDenClient(credentials(), request_timeout=0.03, transport=httpx.MockTransport(handler)) as client:
            with self.assertRaises(LenDenAPIError) as caught:
                await client.get_account_status()
            self.assertEqual(caught.exception.code, 'transport')
        self.assertEqual(len(calls), 1)

    async def test_credential_repr_and_explicit_dotenv(self):
        value = credentials()
        self.assertNotIn('9000000000', repr(value))
        self.assertNotIn('refresh', repr(value))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'explicit.env'
            path.write_text('LENDEN_MOBILE_NUMBER=9000000000\nLENDEN_INVESTOR_ID=test\nLENDEN_ACCESS_TOKEN=old\nLENDEN_REFRESH_TOKEN=refresh\n')
            before = dict(os.environ)
            self.assertEqual(Credentials.from_dotenv(path), value)
            self.assertEqual(dict(os.environ), before)

    @unittest.skipUnless(os.name == 'nt', 'Windows DPAPI required')
    async def test_dpapi_roundtrip_atomic_failure_and_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'test.dpapi'
            store = DPAPICredentialStore(path)
            await store.save(credentials())
            ciphertext = path.read_bytes()
            self.assertNotIn(b'9000000000', ciphertext)
            self.assertEqual(await store.load(), credentials())
            with patch('ldc_api.store.os.replace', side_effect=OSError('private')):
                with self.assertRaises(LenDenAPIError): await store.save(credentials('new'))
            self.assertEqual(path.read_bytes(), ciphertext)
            competitor = DPAPICredentialStore(path, lock_timeout=0.05)
            async with store.locked():
                with self.assertRaises(LenDenAPIError) as caught: await competitor.load()
                self.assertEqual(caught.exception.code, 'store_locked')
            self.assertEqual(await competitor.load(), credentials())
            self.assertEqual(list(Path(directory).glob('.session-*')), [])
            with patch('ldc_api.store._restrict_user_acl', side_effect=LenDenAPIError('store')):
                with self.assertRaises(LenDenAPIError):
                    await store.save(credentials('blocked'))
            self.assertEqual(path.read_bytes(), ciphertext)


if __name__ == '__main__': unittest.main()
