from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Literal, TypeAlias, cast
from urllib.parse import quote, urlencode

import base58
from solders.pubkey import Pubkey

from .common import (
    Amount,
    Ed25519Authority,
    Network,
    Secp256k1Authority,
    Secp256r1Authority,
    WalletAddressInfo,
    WalletAuthority,
    normalize_amount,
    normalize_network,
    require_network,
    to_proto_network,
    wallet_address_info_from_wire,
    wallet_authority_to_wire,
)
from .core import HttpClient
from .errors import SwigDeveloperSdkError, SwigOracleQuoteError, SwigResponseError
from .oracle import OracleClient
from .transactions import (
    PreparedTransaction,
    PreparedTransactionsResult,
    normalize_prepared_transaction,
    normalize_prepared_transactions_result,
    prepared_transactions_result,
)
from .x402 import WalletX402Client

# An oracle USD limit charges SOL at the wrapped SOL price.
_WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112"


@dataclass(frozen=True, slots=True)
class WalletReservation:
    wallet: WalletAddressInfo
    network: Network


@dataclass(frozen=True, slots=True)
class WalletReference:
    swig_config_address: str
    wallet_address: str | None = None
    network: Network | None = None
    requester_authority: WalletAuthority | None = None


@dataclass(frozen=True, slots=True)
class IdpWalletSession:
    config_address: str
    wallet_address: str
    auth_flow: Literal["session", "role"] | None = None
    updated_at: int | None = None
    requester_authority: WalletAuthority | None = None
    authority_public_key: str | None = None
    role_id: int | None = None


@dataclass(frozen=True, slots=True)
class RecoveryOptions:
    guardian_pubkey: str | None = None
    delay_seconds: int | None = None
    target_role_id: int | None = None


@dataclass(frozen=True, slots=True)
class RecoverySetupPlan:
    requester_authority: WalletAuthority
    guardian_pubkey: str
    delay_seconds: int
    target_role_id: int | None = None


@dataclass(frozen=True, slots=True)
class CreateWalletResult:
    wallet: WalletAddressInfo
    transactions: tuple[PreparedTransaction, ...]
    client_authority_transactions: tuple[PreparedTransaction, ...]
    operator_signed_transactions: tuple[PreparedTransaction, ...]
    fee_payer_only_transactions: tuple[PreparedTransaction, ...]
    creation_transaction: PreparedTransaction | None = None
    add_authority_transaction: PreparedTransaction | None = None
    configure_recovery_transaction: PreparedTransaction | None = None
    recovery_setup: RecoverySetupPlan | None = None
    network: Network | None = None


@dataclass(frozen=True, slots=True)
class PreparedRecoverySetupResult:
    transactions: tuple[PreparedTransaction, ...]
    client_authority_transactions: tuple[PreparedTransaction, ...]
    operator_signed_transactions: tuple[PreparedTransaction, ...]
    fee_payer_only_transactions: tuple[PreparedTransaction, ...]
    wallet: WalletAddressInfo | None = None
    add_authority_transaction: PreparedTransaction | None = None
    configure_recovery_transaction: PreparedTransaction | None = None
    network: Network | None = None


@dataclass(frozen=True, slots=True)
class SolanaAccountMeta:
    pubkey: str
    is_signer: bool = False
    is_writable: bool = False


@dataclass(frozen=True, slots=True)
class SolanaInstructionInput:
    program_id: str
    accounts: tuple[SolanaAccountMeta, ...]
    data: str | bytes


@dataclass(frozen=True, slots=True)
class TransferSolOperation:
    destination: str
    amount: Amount
    type: Literal["transferSol"] = "transferSol"


@dataclass(frozen=True, slots=True)
class TransferTokenOperation:
    mint: str
    destination_owner: str
    amount: Amount
    type: Literal["transferToken"] = "transferToken"


PrepareOperation: TypeAlias = TransferSolOperation | TransferTokenOperation
WalletAuthorityKind: TypeAlias = Literal["ed25519", "secp256k1", "secp256r1"]
SwigAssetKind: TypeAlias = Literal["unspecified", "token", "native-sol"]
# How a spend by a role with an oracle USD limit gets its price quote: attached
# at once ("auto"), or left for OracleClient.refresh_quote after slow signing
# such as a passkey prompt ("defer").
OracleQuoteMode: TypeAlias = Literal["auto", "defer"]


@dataclass(frozen=True, slots=True)
class AllAction:
    pass


@dataclass(frozen=True, slots=True)
class AllButManageAuthorityAction:
    pass


@dataclass(frozen=True, slots=True)
class ManageAuthorityAction:
    pass


@dataclass(frozen=True, slots=True)
class SolLimitAction:
    amount: Amount


@dataclass(frozen=True, slots=True)
class SolRecurringLimitAction:
    recurring_amount: Amount
    window: Amount


@dataclass(frozen=True, slots=True)
class SolDestinationLimitAction:
    amount: Amount
    destination: str


@dataclass(frozen=True, slots=True)
class SolRecurringDestinationLimitAction:
    recurring_amount: Amount
    window: Amount
    destination: str


@dataclass(frozen=True, slots=True)
class TokenLimitAction:
    mint: str
    amount: Amount


@dataclass(frozen=True, slots=True)
class TokenRecurringLimitAction:
    mint: str
    recurring_amount: Amount
    window: Amount


@dataclass(frozen=True, slots=True)
class TokenDestinationLimitAction:
    mint: str
    amount: Amount
    destination: str


@dataclass(frozen=True, slots=True)
class TokenRecurringDestinationLimitAction:
    mint: str
    recurring_amount: Amount
    window: Amount
    destination: str


@dataclass(frozen=True, slots=True)
class ProgramAction:
    program_id: str


@dataclass(frozen=True, slots=True)
class ProgramAllAction:
    pass


@dataclass(frozen=True, slots=True)
class ProgramCuratedAction:
    pass


@dataclass(frozen=True, slots=True)
class StakeLimitAction:
    amount: Amount


@dataclass(frozen=True, slots=True)
class StakeRecurringLimitAction:
    recurring_amount: Amount
    window: Amount


@dataclass(frozen=True, slots=True)
class StakeAllAction:
    pass


@dataclass(frozen=True, slots=True)
class SubAccountAction:
    pass


@dataclass(frozen=True, slots=True)
class OracleLimitAction:
    """A USD budget in micro-USD (1 USD is 1,000,000)."""

    amount: Amount


@dataclass(frozen=True, slots=True)
class OracleRecurringLimitAction:
    """A micro-USD budget that refills once `window` slots have passed."""

    recurring_amount: Amount
    window: Amount


AddRoleAction: TypeAlias = (
    AllAction
    | AllButManageAuthorityAction
    | ManageAuthorityAction
    | SolLimitAction
    | SolRecurringLimitAction
    | SolDestinationLimitAction
    | SolRecurringDestinationLimitAction
    | TokenLimitAction
    | TokenRecurringLimitAction
    | TokenDestinationLimitAction
    | TokenRecurringDestinationLimitAction
    | ProgramAction
    | ProgramAllAction
    | ProgramCuratedAction
    | StakeLimitAction
    | StakeRecurringLimitAction
    | StakeAllAction
    | SubAccountAction
    | OracleLimitAction
    | OracleRecurringLimitAction
)


@dataclass(frozen=True, slots=True)
class SwigUsdBalance:
    swig_config_address: str
    wallet_address: str
    usd_value: float


@dataclass(frozen=True, slots=True)
class SwigTokenBalance:
    mint_address: str
    token_program: int
    token_symbol: str
    token_name: str
    decimals: int
    amount_raw: str
    ui_amount: float
    usd_price: float
    usd_value: float
    asset_kind: SwigAssetKind | None = None


@dataclass(frozen=True, slots=True)
class ListSwigTokenBalancesResult:
    swig_config_address: str
    wallet_address: str
    balances: tuple[SwigTokenBalance, ...]
    total_usd_value: float


@dataclass(frozen=True, slots=True)
class SwigTokenTransaction:
    transaction_signature: str
    slot: int
    owner_address: str
    wallet_address: str
    is_subaccount: bool
    token_account_address: str
    mint_address: str
    token_program: int
    direction: Literal["inflow", "outflow"]
    amount_raw: str
    decimals: int
    ui_amount: float
    usd_price: float
    usd_value: float
    token_symbol: str
    token_name: str
    block_time: str | None = None
    asset_kind: SwigAssetKind | None = None


@dataclass(frozen=True, slots=True)
class ListSwigTokenTransactionsResult:
    swig_config_address: str
    wallet_address: str
    transactions: tuple[SwigTokenTransaction, ...]


@dataclass(frozen=True, slots=True)
class SwigRoleAction:
    action_index: int
    action_code: int
    action_data: Mapping[str, object]


@dataclass(frozen=True, slots=True)
class SwigRole:
    role_id: int
    authority_type: int
    authority_value: str
    actions: tuple[SwigRoleAction, ...]


@dataclass(frozen=True, slots=True)
class ListSwigRolesResult:
    swig_config_address: str
    wallet_address: str
    roles: tuple[SwigRole, ...]


@dataclass(frozen=True, slots=True)
class AuthorizationLock:
    lock_id: int
    role_id: int
    asset_account: str
    amount: str
    """Remaining held lamports for native SOL, or token base units, as a decimal
    string. The holder's spends capture (lower) it; "0" once fully captured."""
    expiry_slot: str
    active: bool
    """True while unexpired with a non-zero amount."""
    mint: str | None = None
    """SPL mint; None for native SOL."""


@dataclass(frozen=True, slots=True)
class AuthorizationLocksResult:
    locks: tuple[AuthorizationLock, ...]
    current_slot: str
    next_lock_id: int


@dataclass(frozen=True, slots=True)
class Policy:
    id: str
    name: str
    description: str | None
    authority: Mapping[str, object] | None = None
    actions: tuple[Mapping[str, object], ...] = ()
    guardian_enabled: bool = False
    initial_key_source: str | None = None
    guardian_authority: Mapping[str, object] | None = None
    guardian_key_source: str | None = None
    guardian_delay_seconds: int | str | None = None


class WalletsClient:
    def __init__(
        self,
        http: HttpClient,
        default_network: Network | None = None,
    ) -> None:
        self._http = http
        self._default_network = default_network
        self._oracle = OracleClient(http, default_network)

    async def _quote(
        self,
        prepared: PreparedTransaction,
        mode: OracleQuoteMode,
        debited_mints: Sequence[str],
    ) -> PreparedTransaction:
        """Attach a quote when the backend reports the role's oracle limit needs one.

        A quoting failure keeps the unquoted transaction on the error as
        ``prepared``, so the caller can quote it again with
        ``OracleClient.refresh_quote``. A debited mint the quote does not price
        raises ORACLE_MINT_NOT_QUOTED with the quoted transaction instead.
        """
        if prepared.oracle_quote_requirement is None or mode == "defer":
            return prepared
        try:
            quoted = await self._oracle.refresh_quote(prepared)
        except SwigDeveloperSdkError as error:
            error.prepared = prepared
            raise
        quote = quoted.oracle_quote
        for mint in debited_mints:
            if quote is None or all(price.mint != mint for price in quote.prices):
                raise SwigOracleQuoteError(
                    f"The quote service did not price {mint}, so the spend would "
                    "fail on chain",
                    "ORACLE_MINT_NOT_QUOTED",
                    400,
                    prepared=quoted,
                )
        return quoted

    async def create(
        self,
        *,
        fee_payer: str,
        policy_id: str | None = None,
        initial_user: WalletAuthority | None = None,
        recovery: RecoveryOptions | None = None,
        network: Network | None = None,
    ) -> CreateWalletResult:
        """Prepare wallet creation transactions without signing or submitting.

        Network resolves from the call then client and is required. The fee payer
        pays creation fees; initial_user supplies a typed authority, or policy_id
        selects a hosted policy. The result separates transactions by signer.
        Invalid inputs raise ValueError; API/response errors are SDK errors."""
        if initial_user is not None:
            _reject_participant_set_authority(initial_user, "initial_user")
        policy = await self.get_policy(policy_id) if policy_id else None
        response = await self._http.post(
            "/transaction/wallet/create",
            {
                "network": to_proto_network(
                    require_network(network, self._default_network)
                ),
                "feePayer": fee_payer,
                "policyId": policy_id,
                "initialUser": (
                    wallet_authority_to_wire(initial_user)
                    if initial_user is not None
                    else None
                ),
            },
        )
        created = normalize_create_wallet_response(response)
        resolved_network = created.network or network or self._default_network
        recovery_setup = (
            _recovery_setup_plan(policy, initial_user, recovery)
            if policy is not None
            else None
        )
        return replace(
            created,
            wallet=replace(created.wallet, network=resolved_network),
            network=resolved_network,
            recovery_setup=recovery_setup,
        )

    async def reserve_address(
        self,
        *,
        root_authority: Ed25519Authority | Secp256k1Authority | Secp256r1Authority,
        account_index: int | None = None,
        salt: bytes | None = None,
        network: Network | None = None,
    ) -> WalletReservation:
        """Derive an address without a transaction; defaults to index zero."""
        resolved_network = require_network(network, self._default_network)
        body = _reservation_request(
            root_authority, account_index, salt, resolved_network
        )
        response = await self._http.post("/transaction/api/wallet/reserve", body)
        return _normalize_wallet_reservation(response, resolved_network)

    async def create_reserved(
        self,
        *,
        root_authority: Ed25519Authority | Secp256k1Authority | Secp256r1Authority,
        fee_payer: str,
        account_index: int | None = None,
        salt: bytes | None = None,
        network: Network | None = None,
    ) -> CreateWalletResult:
        """Prepare activation with the same authority/options; only the payer signs."""
        resolved_network = require_network(network, self._default_network)
        body = _reservation_request(
            root_authority, account_index, salt, resolved_network
        )
        if not isinstance(fee_payer, str) or not fee_payer:
            raise ValueError("fee_payer is required")
        body["feePayer"] = fee_payer
        response = await self._http.post(
            "/transaction/api/wallet/create-reserved", body
        )
        reservation = _normalize_wallet_reservation(response, resolved_network)
        created = normalize_create_wallet_response(response)
        transaction = created.creation_transaction
        if (
            len(created.transactions) != 1
            or transaction is None
            or transaction.kind != "create-swig-wallet"
            or transaction.network != resolved_network
            or transaction.signature_requests
            or transaction.participant_set_approval_plan is not None
            or transaction.wallet is None
            or transaction.wallet.swig_config_address
            != reservation.wallet.swig_config_address
            or transaction.wallet.wallet_address != reservation.wallet.wallet_address
        ):
            raise SwigResponseError("Invalid reserved wallet creation response")
        return replace(created, wallet=reservation.wallet, network=resolved_network)

    async def get_policy(self, policy_id: str) -> Policy:
        """Fetch a hosted policy by ID; the GET uses the client retry policy."""
        return _normalize_policy(
            await self._http.get(f"/wallet/policies/{quote(policy_id, safe='')}")
        )

    def use(
        self,
        wallet: str | WalletReference,
        *,
        network: Network | None = None,
        requester_authority: WalletAuthority | None = None,
    ) -> WalletHandle:
        """Bind a wallet handle locally without an HTTP request.

        Network resolves from the override, wallet reference, then client.
        The handle shares the parent client and cannot outlive its connections."""
        if isinstance(wallet, str):
            reference = WalletReference(
                swig_config_address=wallet,
                network=network or self._default_network,
                requester_authority=requester_authority,
            )
        else:
            reference = WalletReference(
                swig_config_address=wallet.swig_config_address,
                wallet_address=wallet.wallet_address,
                network=network or wallet.network or self._default_network,
                requester_authority=(requester_authority or wallet.requester_authority),
            )
        return WalletHandle(self, reference)

    def from_idp_session(
        self,
        session: IdpWalletSession,
        *,
        network: Network | None = None,
        requester_authority: WalletAuthority | None = None,
    ) -> WalletHandle:
        """Bind an IDP session locally without an HTTP request.

        The explicit network and authority override session/client defaults.
        The handle shares the parent client lifetime."""
        return WalletHandle(
            self,
            WalletReference(
                swig_config_address=session.config_address,
                wallet_address=session.wallet_address,
                network=network or self._default_network,
                requester_authority=(
                    requester_authority or session.requester_authority
                ),
            ),
        )

    async def prepare(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        operations: Sequence[PrepareOperation],
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransactionsResult:
        """Prepare an ordered group of operations without signing or submitting.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transactions come back quoted unless
        oracle_quote is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        authority = _requester_authority(wallet, requester_authority)
        response = await self._http.post(
            "/transaction/prepare/batch",
            {
                **_base_write_request(
                    wallet, fee_payer, network, self._default_network
                ),
                "requesterAuthority": wallet_authority_to_wire(authority),
                "operations": [_operation_to_wire(item) for item in operations],
            },
        )
        result = normalize_prepared_transactions_result(response)
        debited_mints = tuple(
            item.mint if isinstance(item, TransferTokenOperation) else _WRAPPED_SOL_MINT
            for item in operations
        )
        transactions = tuple(
            [
                await self._quote(transaction, oracle_quote, debited_mints)
                for transaction in result.transactions
            ]
        )
        return prepared_transactions_result(
            transactions, wallet=result.wallet, network=result.network
        )

    async def transfer_sol(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        destination: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Prepare a SOL transfer. amount is lamports as an integer or decimal string.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transfer comes back quoted unless oracle_quote
        is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        authority = _requester_authority(wallet, requester_authority)
        prepared = normalize_prepared_transaction(
            await self._http.post(
                "/transaction/transfer/sol",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "requesterAuthority": wallet_authority_to_wire(authority),
                    "destination": destination,
                    "lamports": normalize_amount(amount),
                },
            )
        )
        return await self._quote(prepared, oracle_quote, (_WRAPPED_SOL_MINT,))

    async def transfer_token(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        mint: str,
        destination_owner: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Prepare an SPL-token transfer. amount is in token base units.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transfer comes back quoted unless oracle_quote
        is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        authority = _requester_authority(wallet, requester_authority)
        prepared = normalize_prepared_transaction(
            await self._http.post(
                "/transaction/transfer/spl-token",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "requesterAuthority": wallet_authority_to_wire(authority),
                    "mint": mint,
                    "destinationOwner": destination_owner,
                    "amount": normalize_amount(amount),
                },
            )
        )
        return await self._quote(prepared, oracle_quote, (mint,))

    async def jupiter_swap(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        input_mint: str,
        output_mint: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        slippage_bps: int | None = None,
        destination_account: str | None = None,
        wrap_and_unwrap_sol: bool | None = None,
        tip_amount_lamports: Amount | None = None,
        compute_unit_price_percentile: str | None = None,
        max_accounts: int | None = None,
        mode: str | None = None,
        blockhash_slots_to_expiry: int | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a Jupiter swap using input base units and basis-point slippage.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        authority = _requester_authority(wallet, requester_authority)
        _reject_participant_set_authority(authority, "requester_authority")
        return normalize_prepared_transaction(
            await self._http.post(
                "/transaction/swap/jupiter",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "requesterAuthority": wallet_authority_to_wire(authority),
                    "inputMint": input_mint,
                    "outputMint": output_mint,
                    "amount": normalize_amount(amount),
                    "slippageBps": slippage_bps,
                    "destinationAccount": destination_account,
                    "wrapAndUnwrapSol": wrap_and_unwrap_sol,
                    "tipAmountLamports": (
                        normalize_amount(tip_amount_lamports)
                        if tip_amount_lamports is not None
                        else None
                    ),
                    "computeUnitPricePercentile": compute_unit_price_percentile,
                    "maxAccounts": max_accounts,
                    "mode": mode,
                    "blockhashSlotsToExpiry": blockhash_slots_to_expiry,
                },
            )
        )

    async def add_recovery_authority(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        authority = _requester_authority(wallet, requester_authority)
        _reject_participant_set_authority(authority, "requester_authority")
        return normalize_prepared_transaction(
            await self._http.post(
                "/transaction/wallet/recovery-authority/add",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "requesterAuthority": wallet_authority_to_wire(authority),
                },
            )
        )

    async def configure_recovery(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        guardian_pubkey: str,
        delay_seconds: int | None = None,
        target_role_id: int | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        return normalize_prepared_transaction(
            await self._http.post(
                "/transaction/recovery/configure",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "guardianPubkey": guardian_pubkey,
                    "delaySeconds": delay_seconds,
                    "targetRoleId": target_role_id,
                },
            )
        )

    async def prepare_recovery_setup(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        guardian_pubkey: str,
        requester_authority: WalletAuthority | None = None,
        delay_seconds: int | None = None,
        target_role_id: int | None = None,
        network: Network | None = None,
    ) -> PreparedRecoverySetupResult:
        add_authority = await self.add_recovery_authority(
            wallet,
            fee_payer=fee_payer,
            requester_authority=requester_authority,
            network=network,
        )
        configure = await self.configure_recovery(
            wallet,
            fee_payer=fee_payer,
            guardian_pubkey=guardian_pubkey,
            delay_seconds=delay_seconds,
            target_role_id=target_role_id,
            network=network,
        )
        transactions = (add_authority, configure)
        resolved_network = network or wallet.network or self._default_network
        wallet_info = add_authority.wallet or configure.wallet
        return PreparedRecoverySetupResult(
            wallet=(
                replace(wallet_info, network=resolved_network)
                if wallet_info is not None
                else None
            ),
            transactions=transactions,
            client_authority_transactions=tuple(
                item for item in transactions if item.signature_requests
            ),
            operator_signed_transactions=tuple(
                item for item in transactions if item.kind == "configure-recovery"
            ),
            fee_payer_only_transactions=tuple(
                item
                for item in transactions
                if not item.signature_requests and item.kind != "configure-recovery"
            ),
            add_authority_transaction=add_authority,
            configure_recovery_transaction=configure,
            network=resolved_network,
        )

    async def start_recovery(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        new_authority: str,
        new_authority_kind: WalletAuthorityKind,
        guardian_pubkey: str | None = None,
        guardian_swig_address: str | None = None,
        guardian_requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        _validate_guardian_source(
            guardian_pubkey,
            guardian_swig_address,
            guardian_requester_authority,
        )
        if guardian_requester_authority is not None:
            _reject_participant_set_authority(
                guardian_requester_authority,
                "guardian_requester_authority",
            )
        return normalize_prepared_transaction(
            await self._http.post(
                "/transaction/recovery/start",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "guardianPubkey": guardian_pubkey,
                    "newAuthority": new_authority,
                    "newAuthorityKind": _wallet_authority_kind_to_wire(
                        new_authority_kind
                    ),
                    "guardianSwigAddress": guardian_swig_address,
                    "guardianRequesterAuthority": (
                        wallet_authority_to_wire(guardian_requester_authority)
                        if guardian_requester_authority is not None
                        else None
                    ),
                },
            )
        )

    async def cancel_recovery(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        authority = _requester_authority(wallet, requester_authority)
        _reject_participant_set_authority(authority, "requester_authority")
        return normalize_prepared_transaction(
            await self._http.post(
                "/transaction/recovery/cancel",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "requesterAuthority": wallet_authority_to_wire(authority),
                },
            )
        )

    async def execute_recovery(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        new_authority: str,
        new_authority_kind: WalletAuthorityKind,
        guardian_swig_address: str | None = None,
        guardian_requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        if (guardian_swig_address is None) != (guardian_requester_authority is None):
            raise ValueError(
                "guardian_swig_address and guardian_requester_authority "
                "must be provided together"
            )
        if guardian_requester_authority is not None:
            _reject_participant_set_authority(
                guardian_requester_authority,
                "guardian_requester_authority",
            )
        return normalize_prepared_transaction(
            await self._http.post(
                "/transaction/recovery/execute",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "newAuthority": new_authority,
                    "newAuthorityKind": _wallet_authority_kind_to_wire(
                        new_authority_kind
                    ),
                    "guardianSwigAddress": guardian_swig_address,
                    "guardianRequesterAuthority": (
                        wallet_authority_to_wire(guardian_requester_authority)
                        if guardian_requester_authority is not None
                        else None
                    ),
                },
            )
        )

    async def build_transaction(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        instructions: Sequence[SolanaInstructionInput],
        requester_authority: WalletAuthority | None = None,
        address_lookup_table_accounts: Sequence[str] | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Prepare a transaction from custom instructions and optional lookup tables.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transaction comes back quoted unless
        oracle_quote is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        authority = _requester_authority(wallet, requester_authority)
        if address_lookup_table_accounts and _participant_set_authority(authority):
            raise ValueError(
                "ParticipantSet requester_authority does not support "
                "address_lookup_table_accounts"
            )
        prepared = normalize_prepared_transaction(
            await self._http.post(
                "/transaction/prepare/custom",
                {
                    **_base_write_request(
                        wallet, fee_payer, network, self._default_network
                    ),
                    "requesterAuthority": wallet_authority_to_wire(authority),
                    "instructions": [
                        _instruction_to_wire(item) for item in instructions
                    ],
                    "addressLookupTableAccounts": address_lookup_table_accounts,
                },
            )
        )
        return await self._quote(prepared, oracle_quote, ())

    async def get_usd_balance(
        self,
        wallet: WalletHandle,
        *,
        network: Network | None = None,
    ) -> SwigUsdBalance:
        """Fetch the wallet USD valuation snapshot using the client retry policy.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return _normalize_usd_balance(
            await self._http.get(
                _wallet_read_path(
                    wallet,
                    "balance/usd",
                    network or wallet.network or self._default_network,
                )
            )
        )

    async def list_token_balances(
        self,
        wallet: WalletHandle,
        *,
        network: Network | None = None,
    ) -> ListSwigTokenBalancesResult:
        """Fetch token balances and valuations in one response; no automatic paging.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return _normalize_token_balances(
            await self._http.get(
                _wallet_read_path(
                    wallet,
                    "token-balances",
                    network or wallet.network or self._default_network,
                )
            )
        )

    async def list_token_transactions(
        self,
        wallet: WalletHandle,
        *,
        network: Network | None = None,
        limit: int | None = None,
    ) -> ListSwigTokenTransactionsResult:
        """Fetch recent token activity bounded by limit, without automatic paging.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return _normalize_token_transactions(
            await self._http.get(
                _wallet_read_path(
                    wallet,
                    "token-transactions",
                    network or wallet.network or self._default_network,
                    limit,
                )
            )
        )

    async def list_roles(
        self,
        wallet: WalletHandle,
        *,
        network: Network | None = None,
    ) -> ListSwigRolesResult:
        """Fetch the wallet roles using the client retry policy.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return _normalize_roles(
            await self._http.get(
                _wallet_read_path(
                    wallet,
                    "roles",
                    network or wallet.network or self._default_network,
                )
            )
        )

    async def add_role(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        authority: WalletAuthority,
        actions: Sequence[AddRoleAction],
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a role with typed authority and actions for local signing.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        requester = _requester_authority(wallet, requester_authority)
        requester_wire = wallet_authority_to_wire(requester)
        if not any(scheme in requester_wire for scheme in ("ed25519", "secp256r1")):
            raise ValueError(
                "Add role requester_authority must use ed25519 or secp256r1"
            )
        authority_wire = wallet_authority_to_wire(authority)
        if "programExecProof" in authority_wire:
            raise ValueError("Add role authority does not support programExecProof")
        participant_set = _participant_set_authority(authority)
        if participant_set is not None and any(
            key in participant_set for key in ("roleId", "role_id")
        ):
            raise ValueError("Add role ParticipantSet authority must omit role_id")
        if not actions:
            raise ValueError("Add role actions must not be empty")
        response = await self._http.post(
            "/transaction/wallet/role/add",
            {
                **_base_write_request(
                    wallet, fee_payer, network, self._default_network
                ),
                "requesterAuthority": requester_wire,
                "authority": authority_wire,
                "actions": [_add_role_action_to_wire(action) for action in actions],
            },
        )
        if not isinstance(response, Mapping) or response.get("transaction") is None:
            raise SwigResponseError("Add role response is missing transaction")
        return normalize_prepared_transaction(response["transaction"])

    async def add_authorization_lock(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        amount: Amount,
        mint: str | None = None,
        expiry_slot: Amount | None = None,
        duration_slots: Amount | None = None,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a card-authorization-style hold on part of the wallet balance.

        Other roles can't spend held funds; the holder can, and each spend
        captures its lock.

        amount is lamports for native SOL (mint omitted) or token base units.
        Pass exactly one of expiry_slot or duration_slots.
        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        if (expiry_slot is None) == (duration_slots is None):
            raise ValueError(
                "provide exactly one authorization lock expiry: expiry_slot "
                "or duration_slots"
            )
        if mint is not None and not _is_public_key(mint):
            raise ValueError("mint must be a base58-encoded 32-byte public key")
        amount_wire = _normalize_uint64(amount, "amount")
        if int(amount_wire) == 0:
            raise ValueError("amount must be greater than zero")
        expiry: dict[str, object] = (
            {"expirySlot": _normalize_uint64(expiry_slot, "expiry_slot")}
            if expiry_slot is not None
            else {
                "durationSlots": _normalize_uint64(
                    cast(Amount, duration_slots), "duration_slots"
                )
            }
        )
        authority = _authorization_lock_requester(wallet, requester_authority)
        response = await self._http.post(
            "/transaction/wallet/authorization-lock/add",
            {
                **_base_write_request(
                    wallet, fee_payer, network, self._default_network
                ),
                "requesterAuthority": wallet_authority_to_wire(authority),
                **({"mint": mint} if mint is not None else {}),
                "amount": amount_wire,
                **expiry,
            },
        )
        if not isinstance(response, Mapping) or response.get("transaction") is None:
            raise SwigResponseError(
                "Add authorization lock response is missing transaction"
            )
        return normalize_prepared_transaction(response["transaction"])

    async def remove_authorization_lock(
        self,
        wallet: WalletHandle,
        *,
        fee_payer: str,
        lock_id: int,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a release of the caller's own lock, or a prune of an inactive one.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        if (
            not isinstance(lock_id, int)
            or isinstance(lock_id, bool)
            or not 0 <= lock_id <= _MAX_UINT32
        ):
            raise ValueError("lock_id must be an unsigned 32-bit integer")
        authority = _authorization_lock_requester(wallet, requester_authority)
        response = await self._http.post(
            "/transaction/wallet/authorization-lock/remove",
            {
                **_base_write_request(
                    wallet, fee_payer, network, self._default_network
                ),
                "requesterAuthority": wallet_authority_to_wire(authority),
                "lockId": lock_id,
            },
        )
        if not isinstance(response, Mapping) or response.get("transaction") is None:
            raise SwigResponseError(
                "Remove authorization lock response is missing transaction"
            )
        return normalize_prepared_transaction(response["transaction"])

    async def get_authorization_locks(
        self,
        wallet: WalletHandle,
        *,
        network: Network | None = None,
        include_expired: bool | None = None,
    ) -> AuthorizationLocksResult:
        """Read the wallet's live on-chain authorization locks.

        include_expired also returns inactive (expired or fully captured) locks.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        resolved = require_network(network, wallet.network, self._default_network)
        query = {"network": to_proto_network(resolved)}
        if include_expired is not None:
            query["include_expired"] = "true" if include_expired else "false"
        return _normalize_authorization_locks(
            await self._http.get(
                f"/transaction/wallet/{quote(wallet.swig_config_address, safe='')}"
                f"/authorization-locks?{urlencode(query)}"
            )
        )


class WalletHandle:
    def __init__(self, wallets: WalletsClient, reference: WalletReference) -> None:
        self._wallets = wallets
        self.swig_config_address = reference.swig_config_address
        self.wallet_address = reference.wallet_address
        self.network = reference.network
        self.requester_authority = reference.requester_authority
        self.transfer = WalletTransferClient(wallets, self)
        self.swap = WalletSwapClient(wallets, self)
        self.recovery = WalletRecoveryClient(wallets, self)
        self.roles = WalletRolesClient(wallets, self)
        self.x402 = WalletX402Client(
            wallets._http,
            swig_config_address=self.swig_config_address,
            wallet_network=self.network,
            default_network=wallets._default_network,
            requester_authority=self.requester_authority,
        )

    async def prepare(
        self,
        *,
        fee_payer: str,
        operations: Sequence[PrepareOperation],
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransactionsResult:
        """Prepare an ordered group of operations without signing or submitting.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transactions come back quoted unless
        oracle_quote is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.prepare(
            self,
            fee_payer=fee_payer,
            operations=operations,
            requester_authority=requester_authority,
            network=network,
            oracle_quote=oracle_quote,
        )

    async def build_transaction(
        self,
        *,
        fee_payer: str,
        instructions: Sequence[SolanaInstructionInput],
        requester_authority: WalletAuthority | None = None,
        address_lookup_table_accounts: Sequence[str] | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Prepare a transaction from custom instructions and optional lookup tables.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transaction comes back quoted unless
        oracle_quote is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.build_transaction(
            self,
            fee_payer=fee_payer,
            instructions=instructions,
            requester_authority=requester_authority,
            address_lookup_table_accounts=address_lookup_table_accounts,
            network=network,
            oracle_quote=oracle_quote,
        )

    async def get_usd_balance(
        self, *, network: Network | None = None
    ) -> SwigUsdBalance:
        """Fetch the wallet USD valuation snapshot using the client retry policy.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return await self._wallets.get_usd_balance(self, network=network)

    async def list_token_balances(
        self, *, network: Network | None = None
    ) -> ListSwigTokenBalancesResult:
        """Fetch token balances and valuations in one response; no automatic paging.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return await self._wallets.list_token_balances(self, network=network)

    async def list_token_transactions(
        self,
        *,
        network: Network | None = None,
        limit: int | None = None,
    ) -> ListSwigTokenTransactionsResult:
        """Fetch recent token activity bounded by limit, without automatic paging.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return await self._wallets.list_token_transactions(
            self, network=network, limit=limit
        )

    async def list_roles(
        self, *, network: Network | None = None
    ) -> ListSwigRolesResult:
        """Fetch the wallet roles using the client retry policy.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return await self._wallets.list_roles(self, network=network)

    async def add_authorization_lock(
        self,
        *,
        fee_payer: str,
        amount: Amount,
        mint: str | None = None,
        expiry_slot: Amount | None = None,
        duration_slots: Amount | None = None,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a card-authorization-style hold on part of the wallet balance.

        Other roles can't spend held funds; the holder can, and each spend
        captures its lock.

        amount is lamports for native SOL (mint omitted) or token base units.
        Pass exactly one of expiry_slot or duration_slots.
        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.add_authorization_lock(
            self,
            fee_payer=fee_payer,
            amount=amount,
            mint=mint,
            expiry_slot=expiry_slot,
            duration_slots=duration_slots,
            requester_authority=requester_authority,
            network=network,
        )

    async def remove_authorization_lock(
        self,
        *,
        fee_payer: str,
        lock_id: int,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a release of the caller's own lock, or a prune of an inactive one.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.remove_authorization_lock(
            self,
            fee_payer=fee_payer,
            lock_id=lock_id,
            requester_authority=requester_authority,
            network=network,
        )

    async def get_authorization_locks(
        self,
        *,
        network: Network | None = None,
        include_expired: bool | None = None,
    ) -> AuthorizationLocksResult:
        """Read the wallet's live on-chain authorization locks.

        include_expired also returns inactive (expired or fully captured) locks.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return await self._wallets.get_authorization_locks(
            self, network=network, include_expired=include_expired
        )


class WalletRolesClient:
    def __init__(self, wallets: WalletsClient, wallet: WalletHandle) -> None:
        self._wallets = wallets
        self._wallet = wallet

    async def add(
        self,
        *,
        fee_payer: str,
        authority: WalletAuthority,
        actions: Sequence[AddRoleAction],
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a role with typed authority and actions for local signing.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.add_role(
            self._wallet,
            fee_payer=fee_payer,
            authority=authority,
            actions=actions,
            requester_authority=requester_authority,
            network=network,
        )

    async def list(self, *, network: Network | None = None) -> ListSwigRolesResult:
        """Fetch the wallet roles using the client retry policy.

        Network resolves from the call, handle, then client.
        This GET uses the client retry policy. API failures raise SDK errors."""
        return await self._wallets.list_roles(self._wallet, network=network)


class WalletTransferClient:
    def __init__(self, wallets: WalletsClient, wallet: WalletHandle) -> None:
        self._wallets = wallets
        self._wallet = wallet

    async def __call__(
        self,
        *,
        fee_payer: str,
        amount: Amount,
        destination: str | None = None,
        mint: str | None = None,
        destination_owner: str | None = None,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        if mint:
            if destination_owner is None:
                raise ValueError("destination_owner is required for a token transfer")
            return await self.token(
                fee_payer=fee_payer,
                mint=mint,
                destination_owner=destination_owner,
                amount=amount,
                requester_authority=requester_authority,
                network=network,
                oracle_quote=oracle_quote,
            )
        if destination is None:
            raise ValueError("destination is required for a SOL transfer")
        return await self.sol(
            fee_payer=fee_payer,
            destination=destination,
            amount=amount,
            requester_authority=requester_authority,
            network=network,
            oracle_quote=oracle_quote,
        )

    async def sol(
        self,
        *,
        fee_payer: str,
        destination: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Prepare a SOL transfer. amount is lamports as an integer or decimal string.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transfer comes back quoted unless oracle_quote
        is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.transfer_sol(
            self._wallet,
            fee_payer=fee_payer,
            destination=destination,
            amount=amount,
            requester_authority=requester_authority,
            network=network,
            oracle_quote=oracle_quote,
        )

    async def token(
        self,
        *,
        fee_payer: str,
        mint: str,
        destination_owner: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Prepare an SPL-token transfer. amount is in token base units.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        An oracle-limited role's transfer comes back quoted unless oracle_quote
        is "defer".
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.transfer_token(
            self._wallet,
            fee_payer=fee_payer,
            mint=mint,
            destination_owner=destination_owner,
            amount=amount,
            requester_authority=requester_authority,
            network=network,
            oracle_quote=oracle_quote,
        )

    async def spl_token(
        self,
        *,
        fee_payer: str,
        mint: str,
        destination_owner: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
        oracle_quote: OracleQuoteMode = "auto",
    ) -> PreparedTransaction:
        """Compatibility alias for token(); amount is in token base units.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self.token(
            fee_payer=fee_payer,
            mint=mint,
            destination_owner=destination_owner,
            amount=amount,
            requester_authority=requester_authority,
            network=network,
            oracle_quote=oracle_quote,
        )


class WalletSwapClient:
    def __init__(self, wallets: WalletsClient, wallet: WalletHandle) -> None:
        self._wallets = wallets
        self._wallet = wallet

    async def __call__(
        self,
        *,
        fee_payer: str,
        input_mint: str,
        output_mint: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        slippage_bps: int | None = None,
        destination_account: str | None = None,
        wrap_and_unwrap_sol: bool | None = None,
        tip_amount_lamports: Amount | None = None,
        compute_unit_price_percentile: str | None = None,
        max_accounts: int | None = None,
        mode: str | None = None,
        blockhash_slots_to_expiry: int | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        return await self.jupiter(
            fee_payer=fee_payer,
            input_mint=input_mint,
            output_mint=output_mint,
            amount=amount,
            requester_authority=requester_authority,
            slippage_bps=slippage_bps,
            destination_account=destination_account,
            wrap_and_unwrap_sol=wrap_and_unwrap_sol,
            tip_amount_lamports=tip_amount_lamports,
            compute_unit_price_percentile=compute_unit_price_percentile,
            max_accounts=max_accounts,
            mode=mode,
            blockhash_slots_to_expiry=blockhash_slots_to_expiry,
            network=network,
        )

    async def jupiter(
        self,
        *,
        fee_payer: str,
        input_mint: str,
        output_mint: str,
        amount: Amount,
        requester_authority: WalletAuthority | None = None,
        slippage_bps: int | None = None,
        destination_account: str | None = None,
        wrap_and_unwrap_sol: bool | None = None,
        tip_amount_lamports: Amount | None = None,
        compute_unit_price_percentile: str | None = None,
        max_accounts: int | None = None,
        mode: str | None = None,
        blockhash_slots_to_expiry: int | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        """Prepare a Jupiter swap using input base units and basis-point slippage.

        Network resolves from the call, handle, then client.
        Sign and submit separately; preparation does not retry automatically.
        Invalid inputs raise ValueError; API failures raise SDK errors."""
        return await self._wallets.jupiter_swap(
            self._wallet,
            fee_payer=fee_payer,
            input_mint=input_mint,
            output_mint=output_mint,
            amount=amount,
            requester_authority=requester_authority,
            slippage_bps=slippage_bps,
            destination_account=destination_account,
            wrap_and_unwrap_sol=wrap_and_unwrap_sol,
            tip_amount_lamports=tip_amount_lamports,
            compute_unit_price_percentile=compute_unit_price_percentile,
            max_accounts=max_accounts,
            mode=mode,
            blockhash_slots_to_expiry=blockhash_slots_to_expiry,
            network=network,
        )


class WalletRecoveryClient:
    def __init__(self, wallets: WalletsClient, wallet: WalletHandle) -> None:
        self._wallets = wallets
        self._wallet = wallet

    async def prepare_setup(
        self,
        *,
        fee_payer: str,
        guardian_pubkey: str,
        requester_authority: WalletAuthority | None = None,
        delay_seconds: int | None = None,
        target_role_id: int | None = None,
        network: Network | None = None,
    ) -> PreparedRecoverySetupResult:
        return await self._wallets.prepare_recovery_setup(
            self._wallet,
            fee_payer=fee_payer,
            guardian_pubkey=guardian_pubkey,
            requester_authority=requester_authority,
            delay_seconds=delay_seconds,
            target_role_id=target_role_id,
            network=network,
        )

    async def start(
        self,
        *,
        fee_payer: str,
        new_authority: str,
        new_authority_kind: WalletAuthorityKind,
        guardian_pubkey: str | None = None,
        guardian_swig_address: str | None = None,
        guardian_requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        return await self._wallets.start_recovery(
            self._wallet,
            fee_payer=fee_payer,
            new_authority=new_authority,
            new_authority_kind=new_authority_kind,
            guardian_pubkey=guardian_pubkey,
            guardian_swig_address=guardian_swig_address,
            guardian_requester_authority=guardian_requester_authority,
            network=network,
        )

    async def cancel(
        self,
        *,
        fee_payer: str,
        requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        return await self._wallets.cancel_recovery(
            self._wallet,
            fee_payer=fee_payer,
            requester_authority=requester_authority,
            network=network,
        )

    async def execute(
        self,
        *,
        fee_payer: str,
        new_authority: str,
        new_authority_kind: WalletAuthorityKind,
        guardian_swig_address: str | None = None,
        guardian_requester_authority: WalletAuthority | None = None,
        network: Network | None = None,
    ) -> PreparedTransaction:
        return await self._wallets.execute_recovery(
            self._wallet,
            fee_payer=fee_payer,
            new_authority=new_authority,
            new_authority_kind=new_authority_kind,
            guardian_swig_address=guardian_swig_address,
            guardian_requester_authority=guardian_requester_authority,
            network=network,
        )


def normalize_create_wallet_response(response: object) -> CreateWalletResult:
    body = _mapping(response, "Create wallet response")
    raw_transactions = body.get("transactions")
    if isinstance(raw_transactions, Sequence) and not isinstance(
        raw_transactions, (str, bytes)
    ):
        transactions = tuple(
            normalize_prepared_transaction(item) for item in raw_transactions
        )
    else:
        transactions = (normalize_prepared_transaction(body),)
    creation = next(
        (item for item in transactions if item.kind == "create-swig-wallet"),
        transactions[0] if transactions else None,
    )
    add_authority = next(
        (item for item in transactions if item.kind == "add-authority"), None
    )
    configure = next(
        (item for item in transactions if item.kind == "configure-recovery"), None
    )
    wallet_value = body.get("wallet")
    wallet = (
        wallet_address_info_from_wire(wallet_value)
        if wallet_value is not None
        else creation.wallet
        if creation is not None
        else None
    )
    if wallet is None:
        raise SwigResponseError("Create wallet response is missing wallet")
    return CreateWalletResult(
        wallet=wallet,
        transactions=transactions,
        client_authority_transactions=tuple(
            item for item in transactions if item.signature_requests
        ),
        operator_signed_transactions=tuple(
            item for item in transactions if item.kind == "configure-recovery"
        ),
        fee_payer_only_transactions=tuple(
            item
            for item in transactions
            if item.kind not in ("add-authority", "configure-recovery")
        ),
        creation_transaction=creation,
        add_authority_transaction=add_authority,
        configure_recovery_transaction=configure,
        network=creation.network if creation else None,
    )


def _base_write_request(
    wallet: WalletHandle,
    fee_payer: str,
    network: Network | None,
    default_network: Network | None,
) -> dict[str, object]:
    return {
        "network": to_proto_network(
            require_network(network, wallet.network, default_network)
        ),
        "feePayer": fee_payer,
        "swigAddress": wallet.swig_config_address,
    }


def _requester_authority(
    wallet: WalletHandle,
    authority: WalletAuthority | None,
) -> WalletAuthority:
    resolved = authority or wallet.requester_authority
    if resolved is None:
        raise ValueError("requester_authority is required")
    return resolved


def _participant_set_authority(
    authority: WalletAuthority,
) -> Mapping[str, object] | None:
    value = authority.get("participantSet", authority.get("participant_set"))
    return value if isinstance(value, Mapping) else None


def _reject_participant_set_authority(
    authority: WalletAuthority,
    field: str,
) -> None:
    if _participant_set_authority(authority) is not None:
        raise ValueError(f"{field} does not support ParticipantSet authority")


def _operation_to_wire(operation: PrepareOperation) -> dict[str, object]:
    if isinstance(operation, TransferSolOperation):
        return {
            "transferSol": {
                "destination": operation.destination,
                "lamports": normalize_amount(operation.amount),
            }
        }
    return {
        "transferToken": {
            "mint": operation.mint,
            "destinationOwner": operation.destination_owner,
            "amount": normalize_amount(operation.amount),
        }
    }


def _instruction_to_wire(value: SolanaInstructionInput) -> dict[str, object]:
    data = (
        value.data
        if isinstance(value.data, str)
        else base64.b64encode(value.data).decode("ascii")
    )
    return {
        "programId": value.program_id,
        "accounts": [
            {
                "pubkey": account.pubkey,
                "isSigner": account.is_signer,
                "isWritable": account.is_writable,
            }
            for account in value.accounts
        ],
        "data": data,
    }


def _wallet_read_path(
    wallet: WalletHandle,
    route: str,
    network: Network | None,
    limit: int | None = None,
) -> str:
    query: dict[str, str] = {}
    if network is not None:
        query["network"] = to_proto_network(network)
    if limit is not None:
        query["limit"] = str(limit)
    suffix = f"?{urlencode(query)}" if query else ""
    return f"/wallet/swig/{quote(wallet.swig_config_address, safe='')}/{route}{suffix}"


def _normalize_usd_balance(value: object) -> SwigUsdBalance:
    body = _mapping(value, "USD balance response")
    return SwigUsdBalance(
        swig_config_address=_required_string(
            _pick(body, "swigConfigAddress", "swig_config_address"),
            "swigConfigAddress",
        ),
        wallet_address=_required_string(
            _pick(body, "walletAddress", "wallet_address"), "walletAddress"
        ),
        usd_value=_required_number(_pick(body, "usdValue", "usd_value"), "usdValue"),
    )


def _normalize_token_balances(value: object) -> ListSwigTokenBalancesResult:
    body = _mapping(value, "Token balances response")
    balances = body.get("balances", [])
    if not isinstance(balances, Sequence) or isinstance(balances, (str, bytes)):
        raise SwigResponseError("Token balances response has invalid balances")
    return ListSwigTokenBalancesResult(
        swig_config_address=_required_string(
            _pick(body, "swigConfigAddress", "swig_config_address"),
            "swigConfigAddress",
        ),
        wallet_address=_required_string(
            _pick(body, "walletAddress", "wallet_address"), "walletAddress"
        ),
        balances=tuple(_normalize_token_balance(item) for item in balances),
        total_usd_value=_required_number(
            _pick(body, "totalUsdValue", "total_usd_value"), "totalUsdValue"
        ),
    )


def _normalize_token_balance(value: object) -> SwigTokenBalance:
    body = _mapping(value, "Token balance")
    return SwigTokenBalance(
        mint_address=_required_string(
            _pick(body, "mintAddress", "mint_address"), "mintAddress"
        ),
        token_program=_required_int(
            _pick(body, "tokenProgram", "token_program"), "tokenProgram"
        ),
        token_symbol=_required_string(
            _pick(body, "tokenSymbol", "token_symbol") or "", "tokenSymbol"
        ),
        token_name=_required_string(
            _pick(body, "tokenName", "token_name") or "", "tokenName"
        ),
        decimals=_required_int(body.get("decimals"), "decimals"),
        amount_raw=_required_string(
            _pick(body, "amountRaw", "amount_raw"), "amountRaw"
        ),
        ui_amount=_required_number(_pick(body, "uiAmount", "ui_amount"), "uiAmount"),
        usd_price=_required_number(_pick(body, "usdPrice", "usd_price"), "usdPrice"),
        usd_value=_required_number(_pick(body, "usdValue", "usd_value"), "usdValue"),
        asset_kind=_normalize_asset_kind(_pick(body, "assetKind", "asset_kind")),
    )


def _normalize_token_transactions(
    value: object,
) -> ListSwigTokenTransactionsResult:
    body = _mapping(value, "Token transactions response")
    transactions = body.get("transactions", [])
    if not isinstance(transactions, Sequence) or isinstance(transactions, (str, bytes)):
        raise SwigResponseError("Token transactions response has invalid transactions")
    return ListSwigTokenTransactionsResult(
        swig_config_address=_required_string(
            _pick(body, "swigConfigAddress", "swig_config_address"),
            "swigConfigAddress",
        ),
        wallet_address=_required_string(
            _pick(body, "walletAddress", "wallet_address"), "walletAddress"
        ),
        transactions=tuple(_normalize_token_transaction(item) for item in transactions),
    )


def _normalize_token_transaction(value: object) -> SwigTokenTransaction:
    body = _mapping(value, "Token transaction")
    direction = body.get("direction")
    if direction in ("inflow", "SWIG_TOKEN_TRANSACTION_DIRECTION_INFLOW", 1):
        normalized_direction: Literal["inflow", "outflow"] = "inflow"
    elif direction in (
        "outflow",
        "SWIG_TOKEN_TRANSACTION_DIRECTION_OUTFLOW",
        2,
    ):
        normalized_direction = "outflow"
    else:
        raise SwigResponseError("Token transaction response has invalid direction")
    is_subaccount = _pick(body, "isSubaccount", "is_subaccount")
    if not isinstance(is_subaccount, bool):
        raise SwigResponseError("Response is missing isSubaccount")
    return SwigTokenTransaction(
        transaction_signature=_required_string(
            _pick(body, "transactionSignature", "transaction_signature"),
            "transactionSignature",
        ),
        slot=_required_int(body.get("slot"), "slot"),
        block_time=_optional_string(_pick(body, "blockTime", "block_time")),
        owner_address=_required_string(
            _pick(body, "ownerAddress", "owner_address"), "ownerAddress"
        ),
        wallet_address=_required_string(
            _pick(body, "walletAddress", "wallet_address"), "walletAddress"
        ),
        is_subaccount=is_subaccount,
        token_account_address=_required_string(
            _pick(body, "tokenAccountAddress", "token_account_address"),
            "tokenAccountAddress",
        ),
        mint_address=_required_string(
            _pick(body, "mintAddress", "mint_address"), "mintAddress"
        ),
        token_program=_required_int(
            _pick(body, "tokenProgram", "token_program"), "tokenProgram"
        ),
        direction=normalized_direction,
        amount_raw=_required_string(
            _pick(body, "amountRaw", "amount_raw"), "amountRaw"
        ),
        decimals=_required_int(body.get("decimals"), "decimals"),
        ui_amount=_required_number(_pick(body, "uiAmount", "ui_amount"), "uiAmount"),
        usd_price=_required_number(_pick(body, "usdPrice", "usd_price"), "usdPrice"),
        usd_value=_required_number(_pick(body, "usdValue", "usd_value"), "usdValue"),
        token_symbol=_required_string(
            _pick(body, "tokenSymbol", "token_symbol") or "", "tokenSymbol"
        ),
        token_name=_required_string(
            _pick(body, "tokenName", "token_name") or "", "tokenName"
        ),
        asset_kind=_normalize_asset_kind(_pick(body, "assetKind", "asset_kind")),
    )


def _normalize_asset_kind(value: object) -> SwigAssetKind | None:
    if value is None:
        return None
    if value in ("unspecified", "ASSET_KIND_UNSPECIFIED", 0):
        return "unspecified"
    if value in ("token", "ASSET_KIND_TOKEN", 1):
        return "token"
    if value in ("native-sol", "ASSET_KIND_NATIVE_SOL", 2):
        return "native-sol"
    raise SwigResponseError("Wallet response has invalid assetKind")


def _add_role_action_to_wire(action: AddRoleAction) -> dict[str, object]:
    if isinstance(action, AllAction):
        return {"all": {}}
    if isinstance(action, AllButManageAuthorityAction):
        return {"allButManageAuthority": {}}
    if isinstance(action, ManageAuthorityAction):
        return {"manageAuthority": {}}
    if isinstance(action, SolLimitAction):
        return {"solLimit": {"amount": normalize_amount(action.amount)}}
    if isinstance(action, SolRecurringLimitAction):
        return {
            "solRecurringLimit": {
                "recurringAmount": normalize_amount(action.recurring_amount),
                "window": normalize_amount(action.window),
            }
        }
    if isinstance(action, SolDestinationLimitAction):
        return {
            "solDestinationLimit": {
                "amount": normalize_amount(action.amount),
                "destination": action.destination,
            }
        }
    if isinstance(action, SolRecurringDestinationLimitAction):
        return {
            "solRecurringDestinationLimit": {
                "recurringAmount": normalize_amount(action.recurring_amount),
                "window": normalize_amount(action.window),
                "destination": action.destination,
            }
        }
    if isinstance(action, TokenLimitAction):
        return {
            "tokenLimit": {
                "mint": action.mint,
                "amount": normalize_amount(action.amount),
            }
        }
    if isinstance(action, TokenRecurringLimitAction):
        return {
            "tokenRecurringLimit": {
                "mint": action.mint,
                "recurringAmount": normalize_amount(action.recurring_amount),
                "window": normalize_amount(action.window),
            }
        }
    if isinstance(action, TokenDestinationLimitAction):
        return {
            "tokenDestinationLimit": {
                "mint": action.mint,
                "amount": normalize_amount(action.amount),
                "destination": action.destination,
            }
        }
    if isinstance(action, TokenRecurringDestinationLimitAction):
        return {
            "tokenRecurringDestinationLimit": {
                "mint": action.mint,
                "recurringAmount": normalize_amount(action.recurring_amount),
                "window": normalize_amount(action.window),
                "destination": action.destination,
            }
        }
    if isinstance(action, ProgramAction):
        return {"program": {"programId": action.program_id}}
    if isinstance(action, ProgramAllAction):
        return {"programAll": {}}
    if isinstance(action, ProgramCuratedAction):
        return {"programCurated": {}}
    if isinstance(action, StakeLimitAction):
        return {"stakeLimit": {"amount": normalize_amount(action.amount)}}
    if isinstance(action, StakeRecurringLimitAction):
        return {
            "stakeRecurringLimit": {
                "recurringAmount": normalize_amount(action.recurring_amount),
                "window": normalize_amount(action.window),
            }
        }
    if isinstance(action, StakeAllAction):
        return {"stakeAll": {}}
    if isinstance(action, SubAccountAction):
        return {"subAccount": {}}
    if isinstance(action, OracleLimitAction):
        return {"oracleLimit": {"amount": normalize_amount(action.amount)}}
    if isinstance(action, OracleRecurringLimitAction):
        return {
            "oracleRecurringLimit": {
                "recurringAmount": normalize_amount(action.recurring_amount),
                "window": normalize_amount(action.window),
            }
        }
    raise TypeError("Unsupported add role action")


def _normalize_roles(value: object) -> ListSwigRolesResult:
    body = _mapping(value, "Roles response")
    roles = body.get("roles", [])
    if not isinstance(roles, Sequence) or isinstance(roles, (str, bytes)):
        raise SwigResponseError("Roles response has invalid roles")
    return ListSwigRolesResult(
        swig_config_address=_required_string(
            _pick(body, "swigConfigAddress", "swig_config_address"),
            "swigConfigAddress",
        ),
        wallet_address=_required_string(
            _pick(body, "walletAddress", "wallet_address"), "walletAddress"
        ),
        roles=tuple(_normalize_role(role) for role in roles),
    )


def _normalize_role(value: object) -> SwigRole:
    body = _mapping(value, "Role")
    actions = body.get("actions", [])
    if not isinstance(actions, Sequence) or isinstance(actions, (str, bytes)):
        raise SwigResponseError("Role response has invalid actions")
    return SwigRole(
        role_id=_required_int(_pick(body, "roleId", "role_id"), "roleId"),
        authority_type=_required_int(
            _pick(body, "authorityType", "authority_type"), "authorityType"
        ),
        authority_value=_required_string(
            _pick(body, "authorityValue", "authority_value"), "authorityValue"
        ),
        actions=tuple(_normalize_role_action(action) for action in actions),
    )


def _normalize_role_action(value: object) -> SwigRoleAction:
    body = _mapping(value, "Role action")
    action_data = _pick(body, "actionData", "action_data")
    return SwigRoleAction(
        action_index=_required_int(
            _pick(body, "actionIndex", "action_index"), "actionIndex"
        ),
        action_code=_required_int(
            _pick(body, "actionCode", "action_code"), "actionCode"
        ),
        action_data=(
            _mapping(action_data, "Role action data") if action_data is not None else {}
        ),
    )


def _normalize_policy(value: object) -> Policy:
    body = _mapping(value, "Policy response")
    description = body.get("description")
    if description is not None and not isinstance(description, str):
        raise SwigResponseError("Policy response has invalid description")
    actions_value = body.get("actions", [])
    if not isinstance(actions_value, Sequence) or isinstance(
        actions_value, (str, bytes)
    ):
        raise SwigResponseError("Policy response has invalid actions")
    actions = tuple(_mapping(item, "Policy action") for item in actions_value)
    authority = body.get("authority")
    guardian_authority = body.get("guardianAuthority")
    guardian_delay_value = body.get("guardianDelaySeconds")
    guardian_delay = (
        guardian_delay_value if isinstance(guardian_delay_value, (int, str)) else None
    )
    return Policy(
        id=_required_string(body.get("id"), "id"),
        name=_required_string(body.get("name"), "name"),
        description=description,
        authority=(
            _mapping(authority, "Policy authority") if authority is not None else None
        ),
        actions=actions,
        guardian_enabled=body.get("guardianEnabled") is True,
        initial_key_source=_optional_string(body.get("initialKeySource")),
        guardian_authority=(
            _mapping(guardian_authority, "Policy guardian authority")
            if guardian_authority is not None
            else None
        ),
        guardian_key_source=_optional_string(body.get("guardianKeySource")),
        guardian_delay_seconds=guardian_delay,
    )


def _recovery_setup_plan(
    policy: Policy,
    initial_user: WalletAuthority | None,
    recovery: RecoveryOptions | None,
) -> RecoverySetupPlan | None:
    authority = initial_user or _authority_from_policy(policy.authority)
    guardian = (
        recovery.guardian_pubkey if recovery else None
    ) or _public_key_from_policy(policy.guardian_authority)
    if not policy.guardian_enabled or authority is None or guardian is None:
        return None
    return RecoverySetupPlan(
        requester_authority=authority,
        guardian_pubkey=guardian,
        delay_seconds=(
            recovery.delay_seconds
            if recovery and recovery.delay_seconds is not None
            else _policy_delay(policy.guardian_delay_seconds)
        ),
        target_role_id=(recovery.target_role_id if recovery else None),
    )


def _authority_from_policy(
    value: Mapping[str, object] | None,
) -> WalletAuthority | None:
    if value is None:
        return None
    for scheme in ("ed25519", "secp256k1", "secp256r1"):
        nested = value.get(scheme)
        if isinstance(nested, Mapping):
            public_key = nested.get("publicKey")
            if isinstance(public_key, str):
                return cast(WalletAuthority, {scheme: {"publicKey": public_key}})
    authority_type = value.get("type")
    public_key = value.get("publicKey")
    if not isinstance(public_key, str):
        return None
    schemes = {
        "Ed25519": "ed25519",
        "Secp256k1": "secp256k1",
        "Secp256r1": "secp256r1",
    }
    policy_scheme = (
        schemes.get(authority_type) if isinstance(authority_type, str) else None
    )
    return (
        cast(WalletAuthority, {policy_scheme: {"publicKey": public_key}})
        if policy_scheme
        else None
    )


def _public_key_from_policy(value: Mapping[str, object] | None) -> str | None:
    if value is None:
        return None
    direct = value.get("publicKey")
    if isinstance(direct, str):
        return direct
    for scheme in ("ed25519", "secp256k1", "secp256r1"):
        nested = value.get(scheme)
        if isinstance(nested, Mapping):
            public_key = nested.get("publicKey")
            if isinstance(public_key, str):
                return public_key
    return None


def _policy_delay(value: int | str | None) -> int:
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return 86_400


def _wallet_authority_kind_to_wire(kind: WalletAuthorityKind) -> str:
    return {
        "ed25519": "WALLET_AUTHORITY_KIND_ED25519",
        "secp256k1": "WALLET_AUTHORITY_KIND_SECP256K1",
        "secp256r1": "WALLET_AUTHORITY_KIND_SECP256R1",
    }[kind]


def _validate_guardian_source(
    guardian_pubkey: str | None,
    guardian_swig_address: str | None,
    guardian_requester_authority: WalletAuthority | None,
) -> None:
    has_swig_address = guardian_swig_address is not None
    has_swig_authority = guardian_requester_authority is not None
    if has_swig_address != has_swig_authority:
        raise ValueError(
            "guardian_swig_address and guardian_requester_authority "
            "must be provided together"
        )
    if (guardian_pubkey is None) == has_swig_address:
        raise ValueError(
            "provide exactly one guardian source: guardian_pubkey "
            "or guardian_swig_address"
        )


def _mapping(value: object, label: str) -> Mapping[str, object]:
    if isinstance(value, Mapping):
        return value
    raise SwigResponseError(f"{label} must be an object")


def _pick(value: Mapping[str, object], *keys: str) -> object:
    for key in keys:
        if key in value:
            return value[key]
    return None


def _required_string(value: object, field: str) -> str:
    if isinstance(value, str):
        return value
    raise SwigResponseError(f"Response is missing {field}")


def _optional_string(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _required_number(value: object, field: str) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str) and value.strip():
        try:
            return float(value)
        except ValueError:
            pass
    raise SwigResponseError(f"Response is missing {field}")


def _required_int(value: object, field: str) -> int:
    number = _required_number(value, field)
    if not number.is_integer():
        raise SwigResponseError(f"Response is missing {field}")
    return int(number)


_MAX_UINT32 = 4_294_967_295
_MAX_UINT64 = 18_446_744_073_709_551_615


def _authorization_lock_requester(
    wallet: WalletHandle, requester_authority: WalletAuthority | None
) -> WalletAuthority:
    authority = _requester_authority(wallet, requester_authority)
    wire = wallet_authority_to_wire(authority)
    if "programExecProof" in wire:
        raise ValueError(
            "Authorization lock requester_authority does not support programExecProof"
        )
    return authority


def _normalize_uint64(value: Amount, field: str) -> str:
    """uint64 crosses the wire as a decimal string."""
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError(f"{field} must be a non-negative decimal integer")
    normalized = normalize_amount(value)
    if not normalized.isascii() or not normalized.isdigit():
        raise ValueError(f"{field} must be a non-negative decimal integer")
    if int(normalized) > _MAX_UINT64:
        raise ValueError(f"{field} must fit in an unsigned 64-bit integer")
    return normalized


def _is_public_key(value: str) -> bool:
    try:
        return len(base58.b58decode(value)) == 32
    except ValueError:
        return False


def _normalize_authorization_locks(value: object) -> AuthorizationLocksResult:
    body = _mapping(value, "Authorization locks response")
    locks = body.get("locks", [])
    if not isinstance(locks, Sequence) or isinstance(locks, (str, bytes)):
        raise SwigResponseError("Authorization locks response has invalid locks")
    return AuthorizationLocksResult(
        locks=tuple(_normalize_authorization_lock(lock) for lock in locks),
        current_slot=_required_uint64(
            _pick(body, "currentSlot", "current_slot"), "currentSlot"
        ),
        next_lock_id=_required_uint32(
            _pick(body, "nextLockId", "next_lock_id"), "nextLockId"
        ),
    )


def _normalize_authorization_lock(value: object) -> AuthorizationLock:
    body = _mapping(value, "Authorization lock")
    mint = body.get("mint")
    if mint is not None and (not isinstance(mint, str) or not mint):
        raise SwigResponseError("Authorization lock response has invalid mint")
    active = body.get("active")
    if not isinstance(active, bool):
        raise SwigResponseError("Response is missing active")
    return AuthorizationLock(
        lock_id=_required_uint32(_pick(body, "lockId", "lock_id"), "lockId"),
        role_id=_required_uint32(_pick(body, "roleId", "role_id"), "roleId"),
        asset_account=_required_string(
            _pick(body, "assetAccount", "asset_account"), "assetAccount"
        ),
        amount=_required_uint64(body.get("amount"), "amount"),
        expiry_slot=_required_uint64(
            _pick(body, "expirySlot", "expiry_slot"), "expirySlot"
        ),
        active=active,
        mint=mint,
    )


def _required_uint32(value: object, field: str) -> int:
    parsed = _required_int(value, field)
    if 0 <= parsed <= 0xFFFFFFFF:
        return parsed
    raise SwigResponseError(f"Response is missing {field}")


def _required_uint64(value: object, field: str) -> str:
    """uint64 arrives as a ProtoJSON decimal string; keep it a string."""
    if (
        isinstance(value, str)
        and value.isascii()
        and value.isdigit()
        and int(value) <= _MAX_UINT64
    ):
        return value
    if (
        isinstance(value, int)
        and not isinstance(value, bool)
        and 0 <= value <= _MAX_UINT64
    ):
        return str(value)
    raise SwigResponseError(f"Response is missing {field}")


def _reservation_request(
    root_authority: Ed25519Authority | Secp256k1Authority | Secp256r1Authority,
    account_index: int | None,
    salt: bytes | None,
    network: Network,
) -> dict[str, object]:
    authority = wallet_authority_to_wire(root_authority)
    if len(authority) != 1 or not set(authority).issubset(
        {"ed25519", "secp256k1", "secp256r1"}
    ):
        raise ValueError("root_authority must be a direct signing-key authority")
    body: dict[str, object] = {
        "network": to_proto_network(network),
        "rootAuthority": authority,
    }
    if salt is not None:
        if account_index is not None or not isinstance(salt, bytes) or len(salt) != 32:
            raise ValueError("provide either a u32 account_index or a 32-byte salt")
        body["addressOptions"] = {"salt": base64.b64encode(salt).decode("ascii")}
    elif account_index is not None:
        if type(account_index) is not int or not 0 <= account_index <= 0xFFFFFFFF:
            raise ValueError("account_index must be a u32")
        body["addressOptions"] = {"accountIndex": account_index}
    return body


def _normalize_wallet_reservation(
    response: object, network: Network
) -> WalletReservation:
    body = _mapping(response, "Wallet reservation response")
    if normalize_network(body.get("network")) != network:
        raise SwigResponseError("Wallet reservation response has mismatched network")
    wallet = wallet_address_info_from_wire(body.get("wallet"))
    try:
        Pubkey.from_string(wallet.swig_config_address)
        Pubkey.from_string(wallet.wallet_address)
    except ValueError as exc:
        raise SwigResponseError(
            "Wallet reservation response has invalid addresses"
        ) from exc
    return WalletReservation(wallet=replace(wallet, network=network), network=network)
