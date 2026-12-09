from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal, TypeAlias

from .errors import SwigResponseError
from .wallets import SwigRole

_MICRO_USD_PER_USD = 1_000_000
_MAX_UINT64 = 2**64 - 1
_ALL = 7
_ALL_BUT_MANAGE_AUTHORITY = 15
_ORACLE_LIMIT = 28
_ORACLE_RECURRING_LIMIT = 29
_USD = re.compile(r"(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?")
_UINT = re.compile(r"0|[1-9][0-9]*")


@dataclass(frozen=True, slots=True)
class OracleLimitState:
    amount: int
    type: Literal["oracleLimit"] = "oracleLimit"


@dataclass(frozen=True, slots=True)
class OracleRecurringLimitState:
    recurring_amount: int
    window: int
    last_reset: int
    current_amount: int
    type: Literal["oracleRecurringLimit"] = "oracleRecurringLimit"


@dataclass(frozen=True, slots=True)
class OracleNotLimited:
    status: Literal["not_limited"] = "not_limited"


@dataclass(frozen=True, slots=True)
class OracleNotEnforced:
    status: Literal["not_enforced"] = "not_enforced"


@dataclass(frozen=True, slots=True)
class OracleLimited:
    remaining_micro_usd: int
    status: Literal["limited"] = "limited"


OracleBudget: TypeAlias = OracleNotLimited | OracleNotEnforced | OracleLimited


def usd_to_micro_usd(usd: str) -> int:
    match = _USD.fullmatch(usd) if isinstance(usd, str) else None
    if match is None:
        raise ValueError(
            "USD amount must be a decimal string with at most 6 decimal places"
        )
    micros = int(match[1]) * _MICRO_USD_PER_USD + int((match[2] or "").ljust(6, "0"))
    if micros > _MAX_UINT64:
        raise ValueError("USD amount must fit in 64 bits of micro-USD")
    return micros


def micro_usd_to_usd(micro_usd: int) -> str:
    if (
        isinstance(micro_usd, bool)
        or not isinstance(micro_usd, int)
        or not 0 <= micro_usd <= _MAX_UINT64
    ):
        raise ValueError("micro-USD amount must fit in an unsigned 64-bit integer")
    whole, fraction = divmod(micro_usd, _MICRO_USD_PER_USD)
    fraction_text = f"{fraction:06d}".rstrip("0")
    return f"{whole}.{fraction_text}" if fraction_text else str(whole)


def oracle_limits(
    role: SwigRole,
) -> tuple[OracleLimitState | OracleRecurringLimitState, ...]:
    limits: list[OracleLimitState | OracleRecurringLimitState] = []
    for action in role.actions:
        data = action.action_data
        if action.action_code == _ORACLE_LIMIT:
            limits.append(OracleLimitState(amount=_uint64(data.get("amount"))))
        elif action.action_code == _ORACLE_RECURRING_LIMIT:
            limits.append(
                OracleRecurringLimitState(
                    recurring_amount=_uint64(data.get("recurring_amount")),
                    window=_uint64(data.get("window")),
                    last_reset=_uint64(data.get("last_reset")),
                    current_amount=_uint64(data.get("current_amount")),
                )
            )
    return tuple(limits)


def remaining_oracle_budget(role: SwigRole, slot: int) -> OracleBudget:
    """What the role can still spend at `slot`, charged the way SignV2 charges it."""
    if any(
        action.action_code in (_ALL, _ALL_BUT_MANAGE_AUTHORITY)
        for action in role.actions
    ):
        return OracleNotEnforced()
    if isinstance(slot, bool) or not isinstance(slot, int) or slot < 0:
        raise ValueError("slot must be a non-negative integer")
    remaining = [
        limit.amount
        if isinstance(limit, OracleLimitState)
        else limit.recurring_amount
        if slot - limit.last_reset > limit.window
        else limit.current_amount
        for limit in oracle_limits(role)
    ]
    return OracleLimited(min(remaining)) if remaining else OracleNotLimited()


def _uint64(value: object) -> int:
    if (
        not isinstance(value, str)
        or _UINT.fullmatch(value) is None
        or int(value) > _MAX_UINT64
    ):
        raise SwigResponseError("Invalid oracle limit in role actions")
    return int(value)
