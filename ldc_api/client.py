"""Source-inferred read API. Live compatibility is not established."""
from __future__ import annotations
import asyncio
import hashlib
import json
import math
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Literal, TypedDict
import httpx
from .auth import AuthOwner
from .credentials import Credentials
from .errors import LenDenAPIError

API_BASE_URL = 'https://investor-api.lendenclub.com/api/'
APP_ORIGIN = 'https://app.lendenclub.com'
READ_OPERATIONS = {
    'account_status': ('GET', 'ios/retail-investor/v5/web/account-status'),
    'account_balance': ('GET', 'ims/retail-investor/v5/web/account-balance'),
    'wallet_details': ('GET', 'ims/retail-investor/v5/web/wallet-details'),
    'other_portfolio': ('GET', 'ims/retail-investor/v5/web/other-portfolio'),
    'portfolio_summary': ('POST', 'ims/retail-investor/v6/web/portfolio'),
    'portfolio_loans': ('POST', 'ims/retail-investor/v7/web/portfolio-loan-list'),
    'available_loans': ('POST', 'ims/retail-investor/v7/web/available-loans'),
    'available_loan_filters': ('GET', 'ims/retail-investor/v5/web/available-loan-filters'),
    'available_loan_details': ('GET', 'ims/retail-investor/v5/web/available-loan-details'),
    'borrower_details': ('GET', 'ims/retail-investor/v6/web/borrower-details'),
    'illustrative_returns': ('POST', 'ims/retail-investor/v5/web/bulk-lending/calculate-illustrative-returns'),
    'orders': ('GET', 'ims/retail-investor/v7/web/orders/order-list'),
    'order_loans': ('GET', 'ims/retail-investor/v7/web/orders/loan-list'),
    'repayment_summary': ('GET', 'ims/retail-investor/v8/web/repayment-summary'),
    'repayment_summary_filtered': ('POST', 'ims/retail-investor/v8/web/repayment-summary'),
    'transactions': ('POST', 'ims/retail-investor/v7/web/transactions-list'),
}
_ALLOWED = frozenset(READ_OPERATIONS.values())
_FIELDS = {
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
_PAGED = frozenset({'portfolio_loans', 'available_loans', 'orders', 'order_loans', 'transactions'})


def _validate_tree(value, depth=0):
    if depth > 8:
        raise LenDenAPIError('input')
    if value is None or type(value) is bool:
        return
    if type(value) in (int, float):
        if not math.isfinite(value) or abs(value) > 1e15:
            raise LenDenAPIError('input')
    elif isinstance(value, str):
        if len(value) > 512 or any(ord(c) < 32 for c in value):
            raise LenDenAPIError('input')
    elif isinstance(value, (list, dict)):
        if len(value) > 100:
            raise LenDenAPIError('input')
        if isinstance(value, dict):
            for key in value:
                if not isinstance(key, str):
                    raise LenDenAPIError('input')
                _validate_tree(key, depth + 1)
            value = value.values()
        for item in value:
            _validate_tree(item, depth + 1)
    else:
        raise LenDenAPIError('input')


def _retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            when = parsedate_to_datetime(value)
            seconds = (when - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError, OverflowError):
            return None
    return min(3600.0, max(0.0, seconds)) if math.isfinite(seconds) else None


class PageResult(TypedDict):
    items: list[Any]
    pages: int
    truncated: bool
    reason: Literal['repeated_page', 'item_limit', 'page_limit'] | None


class LenDenClient:
    def __init__(self, credentials: Credentials, *, store=None, transport=None,
                 base_url: str = API_BASE_URL, max_response_bytes: int = 2_000_000,
                 request_timeout: float = 25.0):
        if base_url != API_BASE_URL:
            raise LenDenAPIError('origin')
        if type(max_response_bytes) is not int or not 128 <= max_response_bytes <= 10_000_000:
            raise LenDenAPIError('input')
        if not 0 < request_timeout <= 120:
            raise LenDenAPIError('input')
        self._auth = AuthOwner(credentials, store)
        self._max_bytes = max_response_bytes
        self._timeout = request_timeout
        self._http = httpx.AsyncClient(base_url=base_url, transport=transport,
            timeout=httpx.Timeout(request_timeout, connect=min(request_timeout, 10)),
            follow_redirects=False, trust_env=False,
            headers={'Accept': 'application/json', 'Accept-Encoding': 'identity',
                     'Origin': APP_ORIGIN, 'Referer': APP_ORIGIN + '/', 'User-Agent': 'ldc-api/0.1'})

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.aclose()

    async def aclose(self):
        await self._http.aclose()

    async def refresh_session(self) -> None:
        """Refresh through the single-flight coordinator; never attempts OTP or browser login."""
        try:
            async with asyncio.timeout(self._timeout):
                await self._auth.refresh(self._send)
        except TimeoutError:
            raise LenDenAPIError('transport') from None

    async def _send(self, method, path, *, headers, params=None, json_body=None):
        if (method, path) not in _ALLOWED and (method, path) != ('POST', 'ios/common/generate-token'):
            raise LenDenAPIError('operation')
        try:
            async with asyncio.timeout(self._timeout):
                async with self._http.stream(method, path, headers=headers, params=params, json=json_body) as response:
                    status = response.status_code
                    if status == 401:
                        raise LenDenAPIError('unauthorized', status_code=401)
                    if status == 403:
                        raise LenDenAPIError('forbidden', status_code=403)
                    if status == 429:
                        raise LenDenAPIError('rate_limited', status_code=429, retry_after=_retry_after(response.headers.get('retry-after')))
                    if not 200 <= status < 300:
                        raise LenDenAPIError('http', status_code=status)
                    if response.headers.get('content-encoding', 'identity').lower() != 'identity':
                        raise LenDenAPIError('body', status_code=status)
                    length = response.headers.get('content-length')
                    if length:
                        try:
                            if int(length) > self._max_bytes:
                                raise LenDenAPIError('too_large', status_code=status)
                        except ValueError:
                            raise LenDenAPIError('body', status_code=status) from None
                    body = bytearray()
                    async for chunk in response.aiter_bytes(chunk_size=16384):
                        if len(body) + len(chunk) > self._max_bytes:
                            raise LenDenAPIError('too_large', status_code=status)
                        body.extend(chunk)
                    try:
                        payload = json.loads(body, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
                    except (ValueError, UnicodeError, RecursionError):
                        raise LenDenAPIError('body', status_code=status) from None
                    if not isinstance(payload, dict) or not payload:
                        raise LenDenAPIError('body', status_code=status)
                    if payload.get('success') == 0:
                        raise LenDenAPIError('application', status_code=status)
                    return payload
        except (httpx.HTTPError, TimeoutError):
            raise LenDenAPIError('transport') from None

    async def _request(self, method, path, *, params=None, json_body=None):
        try:
            async with asyncio.timeout(self._timeout):
                return await self._request_with_refresh(method, path, params=params, json_body=json_body)
        except TimeoutError:
            raise LenDenAPIError('transport') from None

    async def _request_with_refresh(self, method, path, *, params=None, json_body=None):
        if (method, path) not in _ALLOWED:
            raise LenDenAPIError('operation')
        credentials = await self._auth.prepare(self._send)
        refreshed = False
        rate_retried = False
        while True:
            try:
                return await self._send(method, path, params=params, json_body=json_body,
                                        headers=self._auth.headers(credentials))
            except LenDenAPIError as error:
                if error.status_code == 401 and not refreshed:
                    refreshed = True
                    await self._auth.refresh(self._send, observed=credentials.access_token)
                    credentials = self._auth.credentials
                elif error.status_code == 429 and not rate_retried and error.retry_after is not None and error.retry_after <= 2:
                    rate_retried = True
                    await asyncio.sleep(error.retry_after)
                else:
                    raise

    def _identity(self):
        c = self._auth.credentials
        return {'investor_id': c.investor_id, 'partner_code': c.partner_code, 'partner_id': ''}

    async def read(self, operation: str, **inputs) -> dict[str, Any]:
        """Named operations only; never accepts an arbitrary URL, method or headers."""
        if operation not in READ_OPERATIONS:
            raise LenDenAPIError('operation')
        _validate_tree(inputs)
        if set(inputs) - _FIELDS.get(operation, set()):
            raise LenDenAPIError('input')
        for key in ('investment_type', 'loan_type', 'scheme_id', 'collection_id', 'order_status', 'status', 'source', 'order_id', 'loan_id', 'purpose'):
            if key in inputs and not isinstance(inputs[key], str):
                raise LenDenAPIError('input')
        for key in ('loan_id', 'order_id'):
            if operation in {'available_loan_details', 'borrower_details', 'order_loans'} and key in ('loan_id' if operation != 'order_loans' else 'order_id',):
                if not inputs.get(key):
                    raise LenDenAPIError('input')
        for key in ('order_ids', 'loan_ids'):
            if key in inputs and (not isinstance(inputs[key], list) or any(not isinstance(x, str) or not x for x in inputs[key])):
                raise LenDenAPIError('input')
        for key in ('product_breakdown', 'check_platform_fee'):
            if key in inputs and type(inputs[key]) is not bool:
                raise LenDenAPIError('input')
        for key in ('sort_by', 'loan_roi_data'):
            if key in inputs and (not isinstance(inputs[key], list) or any(not isinstance(x, dict) for x in inputs[key])):
                raise LenDenAPIError('input')
        if 'filters' in inputs and not isinstance(inputs['filters'], (dict, list)):
            raise LenDenAPIError('input')
        if operation in _PAGED:
            inputs.setdefault('start', 0)
            inputs.setdefault('page_size', 20)
            if type(inputs['start']) is not int or not 0 <= inputs['start'] <= 100000:
                raise LenDenAPIError('input')
            if type(inputs['page_size']) is not int or not 1 <= inputs['page_size'] <= 20:
                raise LenDenAPIError('input')
        if operation == 'portfolio_loans':
            loan_type = inputs.get('loan_type', 'OPEN').upper()
            if loan_type not in {'ACTIVE', 'OPEN', 'CLOSED'}:
                raise LenDenAPIError('input')
            inputs['loan_type'] = 'OPEN' if loan_type == 'ACTIVE' else loan_type
            inputs.setdefault('investment_type', 'MANUAL_LENDING')
        if operation == 'illustrative_returns':
            amount = inputs.get('selected_amount')
            if type(amount) not in (int, float) or not 0 < amount <= 1_000_000_000 or not inputs.get('loan_roi_data'):
                raise LenDenAPIError('input')
            inputs['loan_roi_data'] = [dict(item, loan_roi=item.get('loan_roi', item.get('roi'))) for item in inputs['loan_roi_data']]
        body = {**self._identity(), **inputs}
        if operation in {'portfolio_summary', 'repayment_summary'}:
            body = inputs
        if operation == 'available_loan_filters':
            body.pop('partner_id')
        if operation == 'available_loans':
            body.setdefault('filters', [])
            body.setdefault('sort_by', [])
            body.setdefault('loan_ids', [])
        if operation == 'available_loan_details':
            body.pop('partner_id')
            body['check_platform_fee'] = 'true' if inputs.get('check_platform_fee', True) else 'false'
        if operation == 'borrower_details':
            body.setdefault('source', 'MANUAL_LENDING')
            body['is_upcoming_investments_details'] = 'False'
        if operation in {'orders', 'order_loans'}:
            body['status'] = '' if inputs.get('status', '').upper() == 'ALL' else inputs.get('status', '')
        if operation == 'order_loans':
            body = {**inputs, 'status': body['status'], 'is_order_summary': 'true'}
        if operation == 'transactions':
            body['send_email'] = False
        method, path = READ_OPERATIONS[operation]
        return await self._request(method, path, **({'params': body} if method == 'GET' else {'json_body': body}))

    async def get_account_status(self): return await self.read('account_status')
    async def get_account_balance(self): return await self.read('account_balance')
    async def get_wallet_details(self): return await self.read('wallet_details')
    async def get_other_portfolio(self): return await self.read('other_portfolio')
    async def get_portfolio_summary(self, **kwargs): return await self.read('portfolio_summary', **kwargs)
    async def get_portfolio_loans(self, **kwargs): return await self.read('portfolio_loans', **kwargs)
    async def get_available_loans(self, **kwargs): return await self.read('available_loans', **kwargs)
    async def get_available_loan_filters(self): return await self.read('available_loan_filters')
    async def get_available_loan_details(self, loan_id: str, **kwargs): return await self.read('available_loan_details', loan_id=loan_id, **kwargs)
    async def get_borrower_details(self, loan_id: str, **kwargs): return await self.read('borrower_details', loan_id=loan_id, **kwargs)
    async def calculate_illustrative_returns(self, *, loan_roi_data, selected_amount): return await self.read('illustrative_returns', loan_roi_data=loan_roi_data, selected_amount=selected_amount)
    async def get_order_loans(self, order_id: str, **kwargs): return await self.read('order_loans', order_id=order_id, **kwargs)
    async def get_orders(self, *, order_id='', **kwargs):
        return await self.get_order_loans(order_id, **kwargs) if order_id else await self.read('orders', **kwargs)
    async def get_repayment_summary(self, *, extra=None):
        return await self.read('repayment_summary_filtered', **extra) if extra else await self.read('repayment_summary')
    async def get_transactions(self, **kwargs): return await self.read('transactions', **kwargs)

    async def get_wallet_balance(self):
        return {'account_balance': await self.get_account_balance(), 'wallet_details': await self.get_wallet_details()}

    async def get_loan_details(self, loan_id: str, *, source='MANUAL_LENDING', check_platform_fee=True, include_borrower_details=True):
        if type(include_borrower_details) is not bool:
            raise LenDenAPIError('input')
        result = {'loan_id': loan_id, 'available_loan_details': await self.get_available_loan_details(loan_id, check_platform_fee=check_platform_fee)}
        if include_borrower_details:
            result['borrower_details'] = await self.get_borrower_details(loan_id, source=source)
        return result

    async def paginate(self, operation: str, *, items_path: tuple[str, ...] | list[str], max_pages=25, max_items=500, **kwargs) -> PageResult:
        if operation not in _PAGED or type(max_pages) is not int or not 1 <= max_pages <= 100 or type(max_items) is not int or not 1 <= max_items <= 2000:
            raise LenDenAPIError('input')
        if not isinstance(items_path, (list, tuple)) or not items_path or any(not isinstance(x, str) for x in items_path):
            raise LenDenAPIError('input')
        items, seen = [], set()
        start = kwargs.pop('start', 0)
        size = kwargs.pop('page_size', 20)
        for page in range(1, max_pages + 1):
            response = await self.read(operation, start=start, page_size=size, **kwargs)
            batch = response
            for key in items_path:
                if not isinstance(batch, dict) or key not in batch:
                    raise LenDenAPIError('body')
                batch = batch[key]
            if not isinstance(batch, list):
                raise LenDenAPIError('body')
            digest = hashlib.sha256(json.dumps(batch, sort_keys=True, separators=(',', ':')).encode()).digest()
            if batch and digest in seen:
                return {'items': items, 'pages': page, 'truncated': True, 'reason': 'repeated_page'}
            seen.add(digest)
            remaining = max_items - len(items)
            items.extend(batch[:remaining])
            if len(batch) > remaining or (len(items) == max_items and len(batch) >= size):
                return {'items': items, 'pages': page, 'truncated': True, 'reason': 'item_limit'}
            if len(batch) < size:
                return {'items': items, 'pages': page, 'truncated': False, 'reason': None}
            start += len(batch)
        return {'items': items, 'pages': max_pages, 'truncated': True, 'reason': 'page_limit'}
