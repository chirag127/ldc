"""Thin stdio adapter. No credentials are loaded until an authorized tool call."""
from __future__ import annotations

import asyncio
import os
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager, AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import Annotated, Any

from fastmcp import FastMCP
from pydantic import Field
from ldc_api import LenDenAPIError

from .projection import project

Identifier = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]
PageSize = Annotated[int, Field(ge=1, le=20)]
Start = Annotated[int, Field(ge=0, le=100000)]
Text = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]
Amount = Annotated[float, Field(gt=0, le=1e9, allow_inf_nan=False)]
ClientFactory = Callable[[], AbstractAsyncContextManager[Any]]
DEFAULT_CREDENTIAL_PATH = Path(__file__).resolve().parents[1] / ".runtime" / "auth" / "session.dpapi"
READ_ANNOTATIONS = {"readOnlyHint": True, "destructiveHint": False,
                    "idempotentHint": True, "openWorldHint": True}
REFRESH_ANNOTATIONS = {"readOnlyHint": False, "destructiveHint": False,
                       "idempotentHint": False, "openWorldHint": True}
SAFE_CODES = frozenset("credentials store store_locked unsupported_platform input origin operation unauthorized forbidden rate_limited http transport body too_large application refresh".split())


def create_server(*, client_factory: ClientFactory | None = None,
                  credential_path: Path | str | None = None,
                  key_path: Path | str | None = None) -> FastMCP:
    """Create without touching storage; injected factories own their client lifetime.

    Explicit paths take precedence over LDC_CREDENTIAL_PATH and LDC_KEY_PATH.
    Only Windows permits a repository-default credential path; POSIX requires both paths.
    Paths are process configuration, never tool arguments.
    """
    path = credential_path if credential_path is not None else os.environ.get("LDC_CREDENTIAL_PATH")
    key = key_path if key_path is not None else os.environ.get("LDC_KEY_PATH")

    @asynccontextmanager
    async def live_client():
        from ldc_api import LenDenClient
        from ldc_api.store_config import credential_store
        store = credential_store(path, key_path=key, default_path=DEFAULT_CREDENTIAL_PATH)
        credentials = await store.load()
        async with LenDenClient(credentials, store=store) as client:
            yield client

    factory = client_factory or live_client
    lifetime: dict[str, Any] = {}

    @asynccontextmanager
    async def lifespan(_server):
        # One auth owner per server lifetime retains uncertain-refresh failures.
        async with AsyncExitStack() as stack:
            lifetime.update(stack=stack, lock=asyncio.Lock(), client=None)
            try:
                yield
            finally:
                lifetime.clear()

    async def get_client():
        async with lifetime["lock"]:
            if lifetime["client"] is None:
                lifetime["client"] = await lifetime["stack"].enter_async_context(factory())
            return lifetime["client"]

    server = FastMCP("LenDen read tools", lifespan=lifespan, mask_error_details=True, instructions=(
        "Unofficial source-inferred API, not live verified. Outputs are deliberately lossy "
        "financial allowlists, not raw records. Missing fields are unknown, never zero. "
        "Lists cover one bounded response, not an entire portfolio. Inspect truncated, "
        "partial_failure and omitted_fields. refresh_session explicitly rotates and persists "
        "credentials; do not call without user authorization. No financial writes or email dispatch."))

    async def invoke(operation: str, **parameters: Any) -> dict[str, Any]:
        try:
            client = await get_client()
            value = await getattr(client, operation)(**parameters)
            if operation == "refresh_session":
                return {"ok": True, "refreshed": True, "credentials_returned": False}
            return project(value)
        except LenDenAPIError as exc:
            code = exc.code if exc.code in SAFE_CODES else "http"
            status = exc.status_code if type(exc.status_code) is int and 0 <= exc.status_code <= 599 else 0
            retry = exc.retry_after
            if not isinstance(retry, (int, float)) or isinstance(retry, bool) or not 0 <= retry <= 86400:
                retry = None
            return {"ok": False, "data": None, "partial_failure": True, "truncated": False,
                    "error": {"code": code, "status_code": status, "retry_after": retry}}
        except Exception:
            # Tool boundaries must not leak paths, upstream text, headers or exceptions.
            return {"ok": False, "data": None, "partial_failure": True, "truncated": False,
                    "error": {"code": "internal", "status_code": 0, "retry_after": None}}

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_account_status() -> dict[str, Any]:
        """Read allowlisted account status; no identity/contact fields."""
        return await invoke("get_account_status")

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_account_balance() -> dict[str, Any]:
        """Read allowlisted account balances; absent amounts remain absent."""
        return await invoke("get_account_balance")

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_wallet_details() -> dict[str, Any]:
        """Read financial wallet fields, excluding payment/contact identifiers."""
        return await invoke("get_wallet_details")

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_other_portfolio() -> dict[str, Any]:
        """Read allowlisted other-portfolio figures."""
        return await invoke("get_other_portfolio")

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_portfolio_summary(investment_type: Text | None = None,
                                    loan_type: Text | None = None) -> dict[str, Any]:
        """Read portfolio summary using optional investment/loan filters."""
        return await invoke("get_portfolio_summary", **{k: v for k, v in {
            "investment_type": investment_type, "loan_type": loan_type}.items() if v is not None})

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_portfolio_loans(start: Start = 0, page_size: PageSize = 20,
                                 loan_type: Text = "OPEN",
                                 investment_type: Text = "MANUAL_LENDING") -> dict[str, Any]:
        """Read one page of portfolio loans, at most 20 projected records."""
        return await invoke("get_portfolio_loans", start=start, page_size=page_size,
                            loan_type=loan_type, investment_type=investment_type)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_available_loans(start: Start = 0, page_size: PageSize = 10,
                                  collection_id: Identifier | None = None) -> dict[str, Any]:
        """Read one page of available loans; not an instruction to invest."""
        params: dict[str, int | str] = {"start": start, "page_size": page_size}
        if collection_id is not None:
            params["collection_id"] = collection_id
        return await invoke("get_available_loans", **params)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_available_loan_filters() -> dict[str, Any]:
        """Read allowlisted numeric/enum loan filters; arbitrary labels are omitted."""
        return await invoke("get_available_loan_filters")

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_available_loan_details(loan_id: Identifier) -> dict[str, Any]:
        """Read allowlisted loan financial terms, excluding personal data and documents."""
        return await invoke("get_available_loan_details", loan_id=loan_id)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_borrower_details(loan_id: Identifier,
                                  source: Text = "MANUAL_LENDING") -> dict[str, Any]:
        """Read only borrower credit/financial fields; no names, contact, address or URLs."""
        return await invoke("get_borrower_details", loan_id=loan_id, source=source)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_orders(start: Start = 0, page_size: PageSize = 20,
                         status: Text = "ALL") -> dict[str, Any]:
        """Read one page of orders, not order placement."""
        return await invoke("get_orders", start=start, page_size=page_size, status=status)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_order_loans(order_id: Identifier, start: Start = 0,
                              page_size: PageSize = 20) -> dict[str, Any]:
        """Read one bounded page of financial fields for an order's loans."""
        return await invoke("get_order_loans", order_id=order_id, start=start, page_size=page_size)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_repayment_summary() -> dict[str, Any]:
        """Read repayment summary without arbitrary extra request parameters."""
        return await invoke("get_repayment_summary")

    @server.tool(annotations=READ_ANNOTATIONS)
    async def get_transactions(start: Start = 0, page_size: PageSize = 20) -> dict[str, Any]:
        """Read one transactions page. Email dispatch is not exposed."""
        return await invoke("get_transactions", start=start, page_size=page_size)

    @server.tool(annotations=READ_ANNOTATIONS)
    async def calculate_illustrative_returns(selected_amount: Amount,
            loan_roi_data: Annotated[list[dict[str, float]], Field(min_length=1, max_length=20)]) -> dict[str, Any]:
        """Calculate illustrative returns, not a guarantee or financial instruction.

        loan_roi_data accepts only loan_roi, roi, tenure and amount numeric fields.
        """
        import math
        allowed = {"loan_roi", "roi", "tenure", "amount"}
        if any(not item or set(item) - allowed or any(not math.isfinite(v) or abs(v) > 1e9
                for v in item.values()) for item in loan_roi_data):
            return {"ok": False, "data": None, "partial_failure": True, "truncated": False,
                    "error": {"code": "input", "status_code": 0, "retry_after": None}}
        return await invoke("calculate_illustrative_returns", selected_amount=selected_amount,
                            loan_roi_data=loan_roi_data)

    @server.tool(annotations=REFRESH_ANNOTATIONS)
    async def refresh_session() -> dict[str, Any]:
        """Explicit side effect: rotate session tokens and persist encrypted credentials.

        Requires user authorization. Never returns tokens. Not automatically retried.
        """
        return await invoke("refresh_session")

    return server


def main() -> None:
    """Run only stdio; protocol messages alone are written to stdout."""
    import argparse
    parser = argparse.ArgumentParser(description="LenDen read-only MCP stdio adapter")
    parser.add_argument("--credential-path", type=Path, default=None)
    parser.add_argument("--key-path", type=Path, default=None)
    args = parser.parse_args()
    create_server(credential_path=args.credential_path, key_path=args.key_path).run(transport="stdio", show_banner=False)
