import pytest

from swig_developer_sdk import (
    OracleLimited,
    OracleLimitState,
    OracleNotEnforced,
    OracleNotLimited,
    OracleRecurringLimitState,
    SwigResponseError,
    micro_usd_to_usd,
    oracle_limits,
    remaining_oracle_budget,
    usd_to_micro_usd,
)
from swig_developer_sdk.wallets import SwigRole, SwigRoleAction

PROGRAM_ALL = SwigRoleAction(action_index=0, action_code=13, action_data={})


def _role(*actions: SwigRoleAction) -> SwigRole:
    return SwigRole(
        role_id=1, authority_type=1, authority_value="agent", actions=actions
    )


def _oracle_limit(amount: str) -> SwigRoleAction:
    return SwigRoleAction(
        action_index=1, action_code=28, action_data={"amount": amount}
    )


def _recurring(current: str) -> SwigRoleAction:
    return SwigRoleAction(
        action_index=2,
        action_code=29,
        action_data={
            "recurring_amount": "50000000",
            "window": "100",
            "last_reset": "1000",
            "current_amount": current,
        },
    )


def test_usd_strings_convert_to_micro_usd_exactly() -> None:
    assert usd_to_micro_usd("25") == 25_000_000
    assert usd_to_micro_usd("25.5") == 25_500_000
    assert usd_to_micro_usd("0.000001") == 1
    assert usd_to_micro_usd("18446744073709.551615") == 2**64 - 1
    for invalid in [
        "",
        "-1",
        "01",
        ".5",
        "1.",
        "1e3",
        "1.0000001",
        " 1",
        "18446744073709.551616",
    ]:
        with pytest.raises(ValueError):
            usd_to_micro_usd(invalid)


def test_micro_usd_formats_without_trailing_zeros() -> None:
    assert micro_usd_to_usd(25_500_000) == "25.5"
    assert micro_usd_to_usd(1) == "0.000001"
    assert micro_usd_to_usd(0) == "0"
    assert micro_usd_to_usd(usd_to_micro_usd("19.99")) == "19.99"
    with pytest.raises(ValueError):
        micro_usd_to_usd(-1)


def test_oracle_limits_decode_from_role_actions() -> None:
    assert oracle_limits(
        _role(PROGRAM_ALL, _oracle_limit("10000000"), _recurring("40"))
    ) == (
        OracleLimitState(amount=10_000_000),
        OracleRecurringLimitState(
            recurring_amount=50_000_000, window=100, last_reset=1000, current_amount=40
        ),
    )
    for malformed in [
        _oracle_limit("-5"),
        SwigRoleAction(action_index=0, action_code=28, action_data={}),
        SwigRoleAction(action_index=0, action_code=28, action_data={"amount": 5}),
    ]:
        with pytest.raises(SwigResponseError):
            oracle_limits(_role(malformed))


def test_a_recurring_budget_refills_only_once_the_window_has_passed() -> None:
    limited = _role(PROGRAM_ALL, _recurring("40"))
    assert remaining_oracle_budget(limited, 1100) == OracleLimited(40)
    assert remaining_oracle_budget(limited, 1101) == OracleLimited(50_000_000)
    assert remaining_oracle_budget(limited, 0) == OracleLimited(40)
    for invalid in (-1, 1.5, True):
        with pytest.raises(ValueError):
            remaining_oracle_budget(limited, invalid)  # type: ignore[arg-type]


def test_a_role_holding_both_oracle_limits_can_spend_the_lower_of_them() -> None:
    for limit, current, slot, remaining in [
        ("7000000", "9000000", 1050, 7_000_000),
        ("9000000", "7000000", 1050, 7_000_000),
        ("60000000", "7000000", 1101, 50_000_000),
    ]:
        both = _role(_oracle_limit(limit), _recurring(current))
        assert remaining_oracle_budget(both, slot) == OracleLimited(remaining)


def test_unrestricted_roles_and_roles_without_an_oracle_limit_are_not_limited() -> None:
    for code in (7, 15):
        unrestricted = SwigRoleAction(action_index=0, action_code=code, action_data={})
        assert (
            remaining_oracle_budget(_role(unrestricted, _oracle_limit("1")), 1)
            == OracleNotEnforced()
        )
    assert remaining_oracle_budget(_role(PROGRAM_ALL), 1) == OracleNotLimited()
