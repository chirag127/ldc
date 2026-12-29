"""Deliberately lossy financial projection; never forward arbitrary upstream text."""
from __future__ import annotations

import json
import math
import re
from typing import Any

# Unknown fields (including messages, names, contact data and URLs) are omitted.
_CONTAINERS = frozenset("data items results loans orders transactions portfolio summary wallet account filters repayments breakdown product_breakdown loan_roi_data loan_list portfolio_loan_list available_loans_list order_list account_balance wallet_details".split())
_NUMBERS = frozenset("amount balance available_balance wallet_balance invested_amount total_investment principal interest interest_amount principal_amount outstanding outstanding_amount total_amount repayment_amount repaid_amount expected_returns returns roi loan_roi tenure loan_amount selected_amount total count total_count start page_size pages credit_score cibil_score interest_rate invested total_returns available_amount locked_amount withdrawn_amount current_value net_returns annualized_returns xirr emi funded_amount remaining_amount min max minimum maximum".split())
_IDS = frozenset("loan_id order_id transaction_id scheme_id collection_id".split())
_FLAGS = frozenset("success has_more truncated partial_failure active verified".split())
_ENUMS = frozenset("status account_status loan_status order_status investment_type loan_type risk_category repayment_status transaction_type type currency".split())
_ENUM_VALUES = frozenset("ACTIVE INACTIVE OPEN CLOSED PENDING SUCCESS FAILED COMPLETED CANCELLED APPROVED REJECTED OVERDUE PAID UNPAID PARTIALLY_PAID PROCESSING MANUAL_LENDING AUTO_LENDING FLEXI FIXED HIGH MEDIUM LOW INR CREDIT DEBIT DEPOSIT WITHDRAWAL REPAYMENT INTEREST PRINCIPAL".split())
_DATES = frozenset("date created_at updated_at due_date repayment_date transaction_date disbursal_date maturity_date".split())
_NUMBER = re.compile(r"-?\d{1,18}(?:\.\d{1,10})?\Z")
_IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})?)?\Z")


def project(payload: Any) -> dict[str, Any]:
    """Preserve null/absent fields while exposing loss and bounded response scope."""
    state = {"truncated": False, "partial_failure": False, "omitted_fields": 0}
    remaining = 400

    def inspect_metadata(value: Any, depth: int = 0) -> None:
        # Envelope metadata is checked before projecting any sibling data. This
        # pass has no output-node budget and never returns upstream diagnostics.
        if depth > 6:
            state["truncated"] = True
            return
        if isinstance(value, dict):
            for key, item in value.items():
                if not isinstance(key, str):
                    continue
                normalized = re.sub(r"(?<!^)(?=[A-Z])", "_", key).lower()
                if normalized in {"error", "errors"} and item:
                    state["partial_failure"] = True
                if normalized in {"success", "ok"} and (item is False or item == 0):
                    state["partial_failure"] = True
                if normalized == "partial_failure" and item is True:
                    state["partial_failure"] = True
                if normalized in {"truncated", "has_more"} and item is True:
                    state["truncated"] = True
                if normalized in _CONTAINERS:
                    inspect_metadata(item, depth + 1)
        elif isinstance(value, list):
            if len(value) > 20:
                state["truncated"] = True
            for item in value[:20]:
                inspect_metadata(item, depth + 1)

    inspect_metadata(payload)

    def visit(value: Any, depth: int = 0, field: str = "data") -> Any:
        nonlocal remaining
        if remaining <= 0 or depth > 6:
            state["truncated"] = True
            return None
        remaining -= 1
        if value is None:
            return None
        if isinstance(value, dict) and field in _CONTAINERS:
            out = {}
            for key, item in value.items():
                if remaining <= 0:
                    state["truncated"] = True
                    break
                if not isinstance(key, str):
                    state["omitted_fields"] += 1
                    continue
                normalized = re.sub(r"(?<!^)(?=[A-Z])", "_", key).lower()
                if normalized in {"errors", "error"} and item:
                    state["partial_failure"] = True
                if normalized == "success" and (item is False or item == 0):
                    state["partial_failure"] = True
                if normalized == "partial_failure" and item is True:
                    state["partial_failure"] = True
                if normalized == "truncated" and item is True:
                    state["truncated"] = True
                if normalized not in _CONTAINERS | _NUMBERS | _IDS | _FLAGS | _ENUMS | _DATES:
                    state["omitted_fields"] += 1
                    continue
                out[key] = visit(item, depth + 1, normalized)
            return out
        if isinstance(value, list) and field in _CONTAINERS:
            if len(value) > 20:
                state["truncated"] = True
            return [visit(item, depth + 1, field) for item in value[:20]]
        if field in _NUMBERS and not isinstance(value, bool):
            if isinstance(value, (int, float)) and math.isfinite(value) and abs(value) < 1e18:
                return value
            if isinstance(value, str) and _NUMBER.fullmatch(value):
                return value
        if field in _FLAGS and (isinstance(value, bool) or type(value) is int and value in (0, 1)):
            return value
        if field in _IDS and isinstance(value, str) and _IDENTIFIER.fullmatch(value):
            return value
        if field in _ENUMS and isinstance(value, str) and value in _ENUM_VALUES:
            return value
        if field in _DATES and isinstance(value, str) and _DATE.fullmatch(value):
            return value
        state["omitted_fields"] += 1
        return None

    data = visit(payload)
    result = {"ok": not (state["partial_failure"] or state["truncated"]), "data": data, **state,
              "scope": "single_response", "live_verified": False}
    if len(json.dumps(result, ensure_ascii=True)) > 32768:
        result["data"] = None
        result["truncated"] = True
        result["ok"] = False
    return result
