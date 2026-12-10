"""An agent with a daily USD budget.

The wallet's root authority grants an agent key $50 a day for SOL and every
token, and the agent spends from it with the same calls as any other role: the
SDK attaches the signed price quote the budget is charged against.

Devnet only for now. The organization needs a Pro, Ultra or Enterprise plan,
with its paymaster registered as the developer signer in the dashboard.
"""

from __future__ import annotations

import base64

from solders.keypair import Keypair
from solders.message import to_bytes_versioned
from solders.transaction import VersionedTransaction

from swig_developer_sdk import (
    OracleRecurringLimitAction,
    PreparedTransaction,
    ProgramAllAction,
    SubmittedTransaction,
    SwigClient,
    WalletAuthority,
    micro_usd_to_usd,
    remaining_oracle_budget,
    usd_to_micro_usd,
)
from swig_developer_sdk.signers import sign_prepared_transaction

# About a day of slots.
DAY_IN_SLOTS = 216_000


async def grant_daily_budget(
    swig: SwigClient,
    *,
    swig_config_address: str,
    root_authority: WalletAuthority,
    fee_payer: str,
    agent_public_key: str,
    usd_per_day: str,
) -> PreparedTransaction:
    """Prepare the role; the root authority signs it like any change of roles."""
    wallet = swig.wallets.use(swig_config_address, requester_authority=root_authority)
    return await wallet.roles.add(
        fee_payer=fee_payer,
        authority={"ed25519": {"public_key": agent_public_key}},
        actions=(
            ProgramAllAction(),
            OracleRecurringLimitAction(
                recurring_amount=usd_to_micro_usd(usd_per_day),
                window=DAY_IN_SLOTS,
            ),
        ),
    )


async def agent_pays(
    swig: SwigClient,
    *,
    swig_config_address: str,
    paymaster: str,
    agent: Keypair,
    destination: str,
    lamports: int,
) -> SubmittedTransaction:
    """The agent pays from its budget.

    The transfer comes back with a fresh quote attached; the agent signs it and
    the paymaster, which is also the developer signer, sponsors it. Both have
    to happen within the quote's 16 slots.
    """
    wallet = swig.wallets.use(
        swig_config_address,
        requester_authority={"ed25519": {"public_key": str(agent.pubkey())}},
    )
    prepared = await wallet.transfer.sol(
        fee_payer=paymaster, destination=destination, amount=lamports
    )

    def sign_as_agent(transaction: str, _prepared: PreparedTransaction) -> str:
        unsigned = VersionedTransaction.from_bytes(base64.b64decode(transaction))
        message = unsigned.message
        signers = message.account_keys[: message.header.num_required_signatures]
        signatures = list(unsigned.signatures)
        signatures[signers.index(agent.pubkey())] = agent.sign_message(
            to_bytes_versioned(message)
        )
        signed = VersionedTransaction.populate(message, signatures)
        return base64.b64encode(bytes(signed)).decode("ascii")

    signed = await sign_prepared_transaction(prepared, sign_transaction=sign_as_agent)
    return await swig.transactions.sponsor(
        transaction=signed.transaction, network="devnet"
    )


async def remaining_budgets(
    swig: SwigClient, swig_config_address: str, slot: int
) -> dict[int, str]:
    """What each budgeted role can still spend at `slot`, in dollars, by role ID."""
    result = await swig.wallets.use(swig_config_address).list_roles()
    remaining: dict[int, str] = {}
    for role in result.roles:
        budget = remaining_oracle_budget(role, slot)
        if budget.status == "limited":
            remaining[role.role_id] = micro_usd_to_usd(budget.remaining_micro_usd)
    return remaining
