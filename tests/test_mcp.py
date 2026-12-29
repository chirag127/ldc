"""Offline MCP contract checks; never load a real credential store or use upstream HTTP."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import httpx
from ldc_api import Credentials, LenDenClient, MemoryCredentialStore

from fastmcp import Client
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from ldc_api.errors import LenDenAPIError
from ldc_mcp import create_server
from ldc_mcp.projection import project

ROOT = Path(__file__).resolve().parents[1]
TOOLS = {"get_account_status", "get_account_balance", "get_wallet_details", "get_other_portfolio",
         "get_portfolio_summary", "get_portfolio_loans", "get_available_loans", "get_available_loan_filters",
         "get_available_loan_details", "get_borrower_details", "get_orders", "get_order_loans",
         "get_repayment_summary", "get_transactions", "calculate_illustrative_returns", "refresh_session"}


class FakeClient:
    def __init__(self, *, error=None):
        self.calls = []
        self.error = error
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.closed = True

    def __getattr__(self, operation):
        async def call(**kwargs):
            self.calls.append((operation, kwargs))
            if self.error:
                raise self.error
            if operation == "refresh_session":
                return None
            return {"data": {"balance": None, "amount": 12.5, "name": "PRIVATE_PERSON",
                             "email": "PRIVATE_EMAIL", "address": "PRIVATE_ADDRESS",
                             "document_url": "https://private.invalid/?signature=SECRET",
                             "access_token": "SECRET"}}
        return call


class ProjectionTests(unittest.TestCase):
    def test_projection_import_without_fastmcp(self):
        code = '''
import sys
sys.modules["fastmcp"] = None
from ldc_mcp.projection import project
assert project({"amount": 7})["data"]["amount"] == 7
'''
        subprocess.run([sys.executable, "-c", code], cwd=ROOT, check=True,
                       capture_output=True, timeout=10)

    def test_failure_metadata_survives_exhausted_output_budget(self):
        records = [{"amount": i, "balance": i, "principal": i, "interest": i,
                    "roi": i, "tenure": i, "count": i, "total": i,
                    "min": i, "max": i, "outstanding": i, "repaid_amount": i,
                    "expected_returns": i, "returns": i, "loan_amount": i,
                    "total_amount": i, "available_amount": i, "invested": i,
                    "current_value": i, "net_returns": i} for i in range(20)]
        for marker in ({"success": False}, {"errors": ["PRIVATE"]},
                       {"partial_failure": True}):
            value = project({"data": records, **marker})
            self.assertTrue(value["truncated"])
            self.assertTrue(value["partial_failure"])
            self.assertFalse(value["ok"])
        self.assertFalse(project({"data": records})["ok"])

    def test_privacy_null_and_missing(self):
        value = project({"data": {"balance": None, "name": "PRIVATE_PERSON", "amount": "12.50",
                                  "loan_id": "LN_1", "status": "PRIVATE_PERSON",
                                  "roi": "https://private.invalid/SECRET"}})
        self.assertEqual(value["data"]["data"]["amount"], "12.50")
        self.assertIsNone(value["data"]["data"]["balance"])
        self.assertNotIn("interest", value["data"]["data"])
        self.assertNotIn("PRIVATE", json.dumps(value))
        self.assertNotIn("SECRET", json.dumps(value))
        self.assertGreater(value["omitted_fields"], 0)

    def test_source_list_containers_and_composites(self):
        for key in ("loan_list", "portfolio_loan_list", "available_loans_list", "order_list"):
            with self.subTest(container=key):
                value = project({"data": {key: [{"amount": 12, "name": "PRIVATE"}] * 21}})
                self.assertEqual(value["data"]["data"][key], [{"amount": 12}] * 20)
                self.assertTrue(value["truncated"])
                self.assertNotIn("PRIVATE", json.dumps(value))
        value = project({"account_balance": {"balance": None},
                         "wallet_details": {"amount": 7, "partial_failure": True}})
        self.assertIsNone(value["data"]["account_balance"]["balance"])
        self.assertEqual(value["data"]["wallet_details"]["amount"], 7)
        self.assertTrue(value["partial_failure"])
        self.assertFalse(value["ok"])

    def test_truncation_and_partial_failure(self):
        value = project({"data": {"loans": [{"amount": i} for i in range(30)],
                                  "errors": ["PRIVATE_ERROR"]}})
        self.assertEqual(len(value["data"]["data"]["loans"]), 20)
        self.assertTrue(value["truncated"])
        self.assertTrue(value["partial_failure"])
        self.assertFalse(value["ok"])
        self.assertNotIn("PRIVATE_ERROR", json.dumps(value))
        nested = {"data": {"data": {"data": {"data": {"data": {"data": {"amount": 1}}}}}}}
        self.assertTrue(project(nested)["truncated"])
        self.assertLess(len(json.dumps(project({"data": [{"loan_id": "L" * 64}] * 10000}))), 32768)


class AdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_tool_catalog_does_not_construct_client(self):
        def forbidden_factory():
            raise AssertionError("listing must not construct a client")
        async with Client(create_server(client_factory=forbidden_factory)) as client:
            tools = {tool.name: tool for tool in await client.list_tools()}
        self.assertEqual(set(tools), TOOLS)
        self.assertTrue(tools["get_account_balance"].annotations.read_only_hint)
        self.assertFalse(tools["refresh_session"].annotations.read_only_hint)
        self.assertFalse(tools["refresh_session"].annotations.idempotent_hint)
        self.assertTrue(tools["refresh_session"].annotations.open_world_hint)
        self.assertNotIn("credential_path", json.dumps([tool.input_schema for tool in tools.values()]))

    async def test_injected_calls_and_explicit_refresh(self):
        fake = FakeClient()
        async with Client(create_server(client_factory=lambda: fake)) as client:
            result = await client.call_tool("get_account_balance", {})
            self.assertEqual(result.data["data"]["data"]["amount"], 12.5)
            self.assertIsNone(result.data["data"]["data"]["balance"])
            self.assertNotIn("PRIVATE", json.dumps(result.data))
            self.assertNotIn("SECRET", json.dumps(result.data))
            refreshed = await client.call_tool("refresh_session", {})
            self.assertTrue(refreshed.data["refreshed"])
        self.assertEqual(fake.calls, [("get_account_balance", {}), ("refresh_session", {})])
        self.assertTrue(fake.closed)

    async def test_all_semantic_operations_dispatch(self):
        fake = FakeClient()
        required = {"get_available_loan_details": {"loan_id": "L1"},
                    "get_borrower_details": {"loan_id": "L1"},
                    "get_order_loans": {"order_id": "O1"},
                    "calculate_illustrative_returns": {"selected_amount": 1000,
                                                        "loan_roi_data": [{"roi": 12.0}]}}
        async with Client(create_server(client_factory=lambda: fake)) as client:
            for name in TOOLS:
                response = await client.call_tool(name, required.get(name, {}))
                self.assertTrue(response.data["ok"], name)
        self.assertEqual({op for op, _ in fake.calls}, TOOLS)

    async def test_safe_errors_and_invalid_inputs(self):
        for exc, code in [(RuntimeError("PRIVATE_TOKEN"), "internal"),
                          (LenDenAPIError("unauthorized", status_code=401), "unauthorized")]:
            fake = FakeClient(error=exc)
            async with Client(create_server(client_factory=lambda: fake)) as client:
                result = await client.call_tool("get_account_status", {})
                self.assertEqual(result.data["error"]["code"], code)
                self.assertNotIn("PRIVATE_TOKEN", json.dumps(result.data))
        fake = FakeClient()
        async with Client(create_server(client_factory=lambda: fake)) as client:
            result = await client.call_tool("get_transactions", {"page_size": 21}, raise_on_error=False)
            self.assertTrue(result.is_error)
            result = await client.call_tool("calculate_illustrative_returns", {
                "selected_amount": 100, "loan_roi_data": [{"arbitrary": 1}]})
            self.assertEqual(result.data["error"]["code"], "input")
        self.assertEqual(fake.calls, [])

    async def test_uncertain_refresh_retains_one_auth_owner(self):
        credentials = Credentials(mobile="9999999999", investor_id="offline",
                                  access_token="offline-access", refresh_token="offline-refresh")
        for concurrent in (False, True):
            with self.subTest(concurrent=concurrent):
                attempts = []
                instances = []
                async def handler(request):
                    attempts.append(request.url.path)
                    await asyncio.sleep(0)
                    raise httpx.ReadTimeout("PRIVATE", request=request)
                def factory():
                    instance = LenDenClient(credentials, store=MemoryCredentialStore(credentials),
                                            transport=httpx.MockTransport(handler))
                    instances.append(instance)
                    return instance
                async with Client(create_server(client_factory=factory)) as client:
                    if concurrent:
                        results = await asyncio.gather(
                            client.call_tool("refresh_session", {}),
                            client.call_tool("refresh_session", {}))
                    else:
                        results = [await client.call_tool("refresh_session", {}),
                                   await client.call_tool("refresh_session", {})]
                    results.append(await client.call_tool("get_account_balance", {}))
                    for result in results:
                        self.assertFalse(result.data["ok"])
                        self.assertNotIn("PRIVATE", json.dumps(result.data))
                self.assertEqual(len(instances), 1)
                self.assertEqual(len(attempts), 1)

    async def test_api_aligned_input_bounds(self):
        fake = FakeClient()
        async with Client(create_server(client_factory=lambda: fake)) as client:
            for name, args in (
                ("get_transactions", {"start": 100001}),
                ("calculate_illustrative_returns", {"selected_amount": 1000000001,
                                                     "loan_roi_data": [{"roi": 12}]}),
            ):
                result = await client.call_tool(name, args, raise_on_error=False)
                self.assertTrue(result.is_error)
        self.assertEqual(fake.calls, [])

    async def test_default_factory_loads_only_on_call(self):
        fake = FakeClient()
        credentials = object()
        loaded = []
        class OfflineStore:
            def __init__(self, path):
                loaded.append(path)
            async def load(self):
                loaded.append("load")
                return credentials
        def offline_client(value, *, store):
            self.assertIs(value, credentials)
            self.assertIsInstance(store, OfflineStore)
            return fake
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "absent.dpapi"
            def offline_store(selected, *, key_path, default_path):
                self.assertEqual(selected, path)
                self.assertIsNone(key_path)
                return OfflineStore(selected)
            with patch.dict(os.environ, {}, clear=True), patch(
                "ldc_api.store_config.credential_store", offline_store
            ), patch("ldc_api.LenDenClient", offline_client):
                async with Client(create_server(credential_path=path)) as client:
                    await client.list_tools()
                    self.assertEqual(loaded, [])
                    response = await client.call_tool("get_account_balance", {})
                    self.assertTrue(response.data["ok"])
            self.assertEqual(loaded, [path, "load"])
            self.assertEqual(list(Path(directory).iterdir()), [])

    async def test_configured_paths_explicit_values_override_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_path, env_key = root / "environment.enc", root / "environment.key"
            explicit_path, explicit_key = root / "explicit.enc", root / "explicit.key"
            for path in (None, explicit_path):
                for key in (None, explicit_key):
                    with self.subTest(path=path, key=key):
                        fake = FakeClient()
                        credentials = object()
                        loaded = []
                        class OfflineStore:
                            async def load(self):
                                loaded.append("load")
                                return credentials
                        def offline_store(selected, *, key_path, default_path):
                            loaded.append((selected, key_path))
                            return OfflineStore()
                        def offline_client(value, *, store):
                            self.assertIs(value, credentials)
                            self.assertIsInstance(store, OfflineStore)
                            return fake
                        with patch.dict(os.environ, {
                            "LDC_CREDENTIAL_PATH": str(env_path), "LDC_KEY_PATH": str(env_key)
                        }), patch("ldc_api.store_config.credential_store", offline_store), patch(
                            "ldc_api.LenDenClient", offline_client
                        ):
                            async with Client(create_server(credential_path=path, key_path=key)) as client:
                                await client.list_tools()
                                self.assertEqual(loaded, [])
                                response = await client.call_tool("get_account_balance", {})
                                self.assertTrue(response.data["ok"])
                                response = await client.call_tool("get_account_status", {})
                                self.assertTrue(response.data["ok"])
                        self.assertEqual(loaded, [(path if path is not None else str(env_path),
                                                   key if key is not None else str(env_key)), "load"])
                        self.assertTrue(fake.closed)
            self.assertEqual(list(root.iterdir()), [])

    async def test_default_catalog_never_accesses_storage(self):
        with patch.dict(os.environ, {}, clear=True), patch(
            "ldc_api.store_config.credential_store",
            side_effect=AssertionError("listing must not access storage")
        ) as store:
            async with Client(create_server()) as client:
                tools = await client.list_tools()
            self.assertEqual({tool.name for tool in tools}, TOOLS)
            store.assert_not_called()

    async def test_posix_configuration_errors_are_safe_and_lazy(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path, key = root / "PRIVATE_SESSION.enc", root / "PRIVATE_KEY.key"
            cases = (
                ({}, {}, "input"),
                ({"credential_path": path}, {}, "input"),
                ({"key_path": key}, {}, "input"),
                ({}, {"LDC_CREDENTIAL_PATH": str(path)}, "input"),
                ({}, {"LDC_KEY_PATH": str(key)}, "input"),
                ({"credential_path": path, "key_path": ""},
                 {"LDC_KEY_PATH": str(key)}, "store"),
                ({"credential_path": "", "key_path": key},
                 {"LDC_CREDENTIAL_PATH": str(path)}, "store"),
            )
            for options, environment, code in cases:
                with self.subTest(options=options, environment=environment), patch.dict(
                    os.environ, environment, clear=True
                ), patch("ldc_api.store_config.os", SimpleNamespace(name="posix")), patch(
                    "ldc_api.PosixCredentialStore.load",
                    side_effect=AssertionError("invalid configuration must not load storage")
                ) as load:
                    async with Client(create_server(**options)) as client:
                        tools = await client.list_tools()
                        self.assertEqual({tool.name for tool in tools}, TOOLS)
                        response = await client.call_tool("get_account_balance", {})
                    self.assertEqual(response.data, {
                        "ok": False, "data": None, "partial_failure": True, "truncated": False,
                        "error": {"code": code, "status_code": 0, "retry_after": None}
                    })
                    self.assertNotIn("PRIVATE", json.dumps(response.data))
                    load.assert_not_called()
            self.assertEqual(list(root.iterdir()), [])

    async def test_real_stdio_entrypoint_listing_is_credential_free(self):
        # Run production main with a definitely missing, isolated path. Listing must
        # not try DPAPI, open credentials or make HTTP calls.
        with tempfile.TemporaryDirectory() as directory:
            params = StdioServerParameters(command=sys.executable,
                args=[str(ROOT / "mcp_server.py"), "--credential-path", str(Path(directory) / "absent.dpapi")],
                cwd=str(ROOT), env={"PYTHONPATH": str(ROOT)})
            async with stdio_client(params) as (reader, writer):
                async with ClientSession(reader, writer) as session:
                    initialized = await session.initialize()
                    self.assertTrue(initialized.server_info.name)
                    listing = await session.list_tools()
                    self.assertEqual({tool.name for tool in listing.tools}, TOOLS)
            self.assertEqual(list(Path(directory).iterdir()), [])

    async def test_real_stdio_mocked_call(self):
        # The process imports production adapter code, but supplies only an offline
        # context manager. No production auth path or HTTP transport is constructed.
        program = '''
from ldc_mcp import create_server
class Offline:
    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass
    async def get_account_balance(self):
        return {"data": {"balance": 42, "name": "PRIVATE_PERSON", "token": "SECRET"}}
create_server(client_factory=Offline).run(transport="stdio", show_banner=False)
'''
        with tempfile.TemporaryDirectory() as directory:
            params = StdioServerParameters(command=sys.executable, args=["-c", program],
                cwd=directory, env={"PYTHONPATH": str(ROOT), "LDC_CREDENTIAL_PATH": str(Path(directory) / "absent.dpapi")})
            async with stdio_client(params) as (reader, writer):
                async with ClientSession(reader, writer) as session:
                    await session.initialize()
                    result = await session.call_tool("get_account_balance", {})
                    self.assertFalse(result.is_error)
                    self.assertEqual(result.structured_content["data"]["data"]["balance"], 42)
                    self.assertNotIn("PRIVATE", result.model_dump_json())
                    self.assertNotIn("SECRET", result.model_dump_json())
            self.assertEqual(list(Path(directory).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
