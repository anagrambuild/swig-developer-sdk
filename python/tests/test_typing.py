from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize(
    ("source", "valid"),
    [
        (
            """from swig_developer_sdk import (
    SwigClient, WalletAuthority, SponsorSignedTransactionArgs,
    PaymasterSignedTransaction,
)
from swig_developer_sdk.signers import sign_prepared_transaction

authority: WalletAuthority = {"ed25519": {"public_key": "key"}}
legacy: WalletAuthority = {"secp256r1": {"publicKey": "key"}}
participant: WalletAuthority = {"participant_set": {"address": "set", "role_id": 1}}
proof: WalletAuthority = {"program_exec_proof": {"role_id": 1, "zk_proof": "proof"}}

async def use_sdk() -> str:
    async with SwigClient(api_key="key", network="devnet") as client:
        wallet = client.wallets.use("wallet", requester_authority=authority)
        prepared = await wallet.transfer.sol(
            fee_payer="payer", destination="dest", amount=1,
        )
        signed: PaymasterSignedTransaction = await client.transactions.sign(
            transaction=prepared.transaction, network="devnet", external_id="order-1",
        )
        submitted = await client.transactions.sponsor(
            transaction=signed.signed_transaction,
        )
        await client.transactions.sponsor(
            SponsorSignedTransactionArgs(transaction="YQ=="),
        )
        await client.transactions.sponsor_bundle(
            transactions=["YQ=="], network="mainnet",
        )
        return submitted.signature
""",
            True,
        ),
        (
            """from swig_developer_sdk import (
    OracleLimitAction, OracleRecurringLimitAction, SwigRole,
    micro_usd_to_usd, remaining_oracle_budget, usd_to_micro_usd,
)

actions = (
    OracleLimitAction(amount=usd_to_micro_usd("25")),
    OracleRecurringLimitAction(recurring_amount=usd_to_micro_usd("50"), window=216_000),
)

def remaining(role: SwigRole, slot: int) -> str:
    budget = remaining_oracle_budget(role, slot)
    if budget.status == "limited":
        return micro_usd_to_usd(budget.remaining_micro_usd)
    return budget.status
""",
            True,
        ),
        (
            """from swig_developer_sdk import SwigRole, remaining_oracle_budget
def invalid(role: SwigRole) -> int:
    return remaining_oracle_budget(role, 1).remaining_micro_usd
""",
            False,
        ),
        (
            """from swig_developer_sdk import (
    OracleQuote, PreparedTransaction, SwigClient, SwigOracleFailure,
    SwigOracleQuoteError, attach_oracle_quote, decode_swig_oracle_failure,
)

async def quote(
    client: SwigClient, prepared: PreparedTransaction, slot: int
) -> PreparedTransaction:
    try:
        fetched: OracleQuote = await client.oracle.get_quote(
            swig_config_address="config", writable_accounts=["config", "wallet"],
        )
    except SwigOracleQuoteError as error:
        raise RuntimeError(error.code) from error
    if not fetched.is_fresh(slot):
        raise RuntimeError("stale")
    micro_usd: int = fetched.charge(fetched.prices[0].mint, "1000000")
    print(micro_usd, fetched.expires_after_slot, fetched.omitted_mints)
    return attach_oracle_quote(prepared, fetched)

def explain(transaction: str, error: object) -> str | None:
    failure: SwigOracleFailure | None = decode_swig_oracle_failure(transaction, error)
    return failure.message if failure is not None else None
""",
            True,
        ),
        (
            """from swig_developer_sdk import (
    OracleQuoteMode, OracleQuoteRequirement, PreparedTransaction, SwigClient,
    SwigDeveloperSdkError, WalletAuthority,
)

agent: WalletAuthority = {"ed25519": {"public_key": "key"}}

async def spend(client: SwigClient, mode: OracleQuoteMode) -> PreparedTransaction:
    wallet = client.wallets.use("config", requester_authority=agent)
    try:
        prepared = await wallet.transfer.sol(
            fee_payer="payer", destination="dest", amount=1, oracle_quote=mode,
        )
    except SwigDeveloperSdkError as error:
        if error.prepared is None:
            raise
        return await client.oracle.refresh_quote(error.prepared)
    requirement: OracleQuoteRequirement | None = prepared.oracle_quote_requirement
    if requirement is not None:
        print(requirement.developer_signer, requirement.writable_accounts[0])
    await wallet.prepare(fee_payer="payer", operations=[], oracle_quote="defer")
    return prepared
""",
            True,
        ),
        (
            """from swig_developer_sdk import SwigClient
async def invalid(client: SwigClient) -> None:
    await client.wallets.use("config").transfer.sol(
        fee_payer="payer", destination="dest", amount=1, oracle_quote="later",
    )
""",
            False,
        ),
        (
            """from swig_developer_sdk import PreparedTransaction
def invalid(prepared: PreparedTransaction) -> int:
    return prepared.oracle_quote.slot
""",
            False,
        ),
        (
            """from swig_developer_sdk import Ed25519Authority
invalid: Ed25519Authority = {"ed25519": {"publik_key": "key"}}
""",
            False,
        ),
        (
            """from swig_developer_sdk import ProgramExecAuthority
invalid: ProgramExecAuthority = {
    "program_exec_proof": {"role_id": "1", "zk_proof": "proof"},
}
""",
            False,
        ),
        (
            """from swig_developer_sdk import SwigClient
async def invalid(client: SwigClient) -> None:
    await client.transactions.sponsor()
""",
            False,
        ),
        (
            """from swig_developer_sdk import SwigClient
async def invalid(client: SwigClient) -> None:
    await client.transactions.sign(transaction="tx", idempotency_key="key")
""",
            False,
        ),
        (
            """from swig_developer_sdk import SwigClient, SponsorSignedTransactionArgs
async def invalid(client: SwigClient) -> None:
    await client.transactions.sponsor(
        SponsorSignedTransactionArgs(transaction="YQ=="), transaction="Yg==",
    )
""",
            False,
        ),
    ],
)
def test_consumer_type_contract(tmp_path: Path, source: str, valid: bool) -> None:
    """Check public imports without the repository's mypy_path override."""
    consumer = tmp_path / "consumer.py"
    consumer.write_text(source)
    config = tmp_path / "mypy.ini"
    config.write_text("[mypy]\nstrict = True\ndisallow_any_expr = True\n")
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "mypy",
            "--config-file",
            str(config),
            "--no-incremental",
            str(consumer),
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == (0 if valid else 1), result.stdout + result.stderr
    if not valid:
        assert "consumer.py:" in result.stdout
        assert "import-untyped" not in result.stdout
