import asyncio
import json
import unittest
import httpx
from ldc_api import Credentials, LenDenClient, LenDenAPIError


def credentials(token='access'):
    return Credentials(mobile='9000000000', investor_id='test', access_token=token, refresh_token='refresh')


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_all_read_operations_and_unknown_fields(self):
        from ldc_api import READ_OPERATIONS
        requests = []
        def handler(request):
            requests.append(request)
            return httpx.Response(200, json={'success': 1, 'future': {'unknown': 17}})
        async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
            for operation in READ_OPERATIONS:
                args = {}
                if operation in ('available_loan_details', 'borrower_details'): args['loan_id'] = 'loan'
                if operation == 'order_loans': args['order_id'] = 'order'
                if operation == 'illustrative_returns': args = {'selected_amount': 100, 'loan_roi_data': [{'roi': 10}]}
                result = await client.read(operation, **args)
                self.assertEqual(result['future'], {'unknown': 17})
            await client.get_wallet_balance()
            await client.get_loan_details('loan')
        self.assertEqual(len({r.headers['x-ldc-key'] for r in requests}), len(requests))
        transaction = next(r for r in requests if r.url.path.endswith('transactions-list'))
        self.assertIs(json.loads(transaction.content)['send_email'], False)

    async def test_repayment_filter_positive_allowlist(self):
        calls = []
        def handler(request):
            calls.append(request)
            return httpx.Response(200, json={'success': 1})
        async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
            for key in ('export', 'email', 'action', 'send_email', 'investor_id', 'unknown'):
                with self.assertRaises(LenDenAPIError) as caught:
                    await client.read('repayment_summary_filtered', **{key: 'value'})
                self.assertEqual(caught.exception.code, 'input')
            self.assertEqual(calls, [])
            await client.read('repayment_summary_filtered', purpose='summary')
        self.assertEqual(json.loads(calls[0].content)['purpose'], 'summary')

    async def test_unsafe_origin_and_financial_replay_rejected(self):
        for origin in ('http://investor-api.lendenclub.com/api/', 'https://evil.invalid/api/', 'https://investor-api.lendenclub.com/api/../'):
            with self.assertRaises(LenDenAPIError): LenDenClient(credentials(), base_url=origin)
        calls = []
        async with LenDenClient(credentials(), transport=httpx.MockTransport(lambda r: calls.append(r))) as client:
            for method, path in [('POST', 'ims/withdraw'), ('GET', 'https://evil.invalid/'), ('GET', '../account-status')]:
                with self.assertRaises(LenDenAPIError): await client._request(method, path)
            for args in ({'page_size': 21}, {'start': -1}, {'loan_type': 'typo'}, {'send_email': True}):
                with self.assertRaises(LenDenAPIError): await client.get_portfolio_loans(**args)
        self.assertEqual(calls, [])

    async def test_malformed_empty_and_oversized_streams(self):
        for body, code in [(b'', 'body'), (b'<html>private</html>', 'body'), (b'[]', 'body'), (b'{}', 'body'), (b'{"n":NaN}', 'body'), (b'x' * 200, 'too_large')]:
            async with LenDenClient(credentials(), max_response_bytes=128, transport=httpx.MockTransport(lambda _: httpx.Response(200, content=body))) as client:
                with self.assertRaises(LenDenAPIError) as caught: await client.get_account_status()
                self.assertEqual(caught.exception.code, code)
                self.assertNotIn('private', str(caught.exception))
        class Chunks(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b'x' * 90
                yield b'x' * 90
        async with LenDenClient(credentials(), max_response_bytes=128, transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=Chunks()))) as client:
            with self.assertRaises(LenDenAPIError) as caught: await client.get_account_status()
            self.assertEqual(caught.exception.code, 'too_large')

    async def test_denial_redirect_transport_never_replayed(self):
        for status in (403, 302, 500):
            calls = []
            def handler(r):
                calls.append(r)
                return httpx.Response(status, headers={'Location': 'https://evil.invalid'}, text='secret-token')
            async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
                with self.assertRaises(LenDenAPIError) as caught: await client.get_transactions()
                self.assertNotIn('secret-token', str(caught.exception))
            self.assertEqual(len(calls), 1)
        calls = []
        def broken(r):
            calls.append(r)
            raise httpx.ReadTimeout('private')
        async with LenDenClient(credentials(), transport=httpx.MockTransport(broken)) as client:
            with self.assertRaises(LenDenAPIError) as caught: await client.get_transactions()
            self.assertEqual(caught.exception.code, 'transport')
        self.assertEqual(len(calls), 1)

    async def test_rate_limit_bounded(self):
        for retry_after, expected_calls in [('0', 2), ('500000', 1), ('garbage', 1)]:
            calls = []
            def handler(r):
                calls.append(r)
                return httpx.Response(429, headers={'Retry-After': retry_after})
            async with LenDenClient(credentials(), transport=httpx.MockTransport(handler)) as client:
                with self.assertRaises(LenDenAPIError): await client.get_account_status()
            self.assertEqual(len(calls), expected_calls)

    async def test_cancellation_closes_stream(self):
        started = asyncio.Event()
        closed = []
        class Hanging(httpx.AsyncByteStream):
            async def __aiter__(self):
                started.set()
                await asyncio.Event().wait()
                yield b''
            async def aclose(self): closed.append(True)
        async with LenDenClient(credentials(), transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=Hanging()))) as client:
            task = asyncio.create_task(client.get_account_status())
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError): await task
        self.assertEqual(closed, [True])

    async def test_pagination_repeat_and_caps(self):
        async with LenDenClient(credentials(), transport=httpx.MockTransport(lambda _: httpx.Response(200, json={'data': [{'id': 1}, {'id': 2}]}))) as client:
            result = await client.paginate('orders', items_path=['data'], page_size=2)
            self.assertEqual(result, {'items': [{'id': 1}, {'id': 2}], 'pages': 2, 'truncated': True, 'reason': 'repeated_page'})
            result = await client.paginate('orders', items_path=['data'], page_size=2, max_items=1)
            self.assertEqual((len(result['items']), result['reason']), (1, 'item_limit'))
            result = await client.paginate('orders', items_path=['data'], page_size=2, max_pages=1)
            self.assertEqual(result['reason'], 'page_limit')
        async with LenDenClient(credentials(), transport=httpx.MockTransport(lambda _: httpx.Response(200, json={'data': []}))) as client:
            self.assertFalse((await client.paginate('orders', items_path=['data']))['truncated'])


if __name__ == '__main__': unittest.main()
