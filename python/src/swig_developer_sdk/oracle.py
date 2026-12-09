from __future__ import annotations

import base64
import re
import struct
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Literal, TypeAlias

from solders.message import MessageV0
from solders.pubkey import Pubkey
from solders.signature import Signature
from solders.transaction_status import (
    InstructionErrorCustom,
    TransactionErrorInstructionError,
)

from .common import Amount, Network, require_network, to_proto_network
from .core import HttpClient
from .errors import SwigDeveloperSdkError, SwigOracleQuoteError, SwigResponseError
from .signing import (
    SECP256R1_PROGRAM_ID,
    SIGN_V2_DISCRIMINATOR,
    SWIG_PROGRAM_ID,
    _MutableTransaction,
)
from .transactions import _MAX_QUOTED_ACCOUNTS, PreparedTransaction, _is_public_key

if TYPE_CHECKING:
    # The wallets module quotes through this one; the role is only an annotation.
    from .wallets import SwigRole

ED25519_PROGRAM_ID = "Ed25519SigVerify111111111111111111111111111"
# A quote is accepted for this many slots after the slot it was stamped with.
ORACLE_QUOTE_MAX_AGE_SLOTS = 16

_MICRO_USD_PER_USD = 1_000_000
_MAX_UINT64 = 2**64 - 1
_ALL = 7
_ALL_BUT_MANAGE_AUTHORITY = 15
_ORACLE_LIMIT = 28
_ORACLE_RECURRING_LIMIT = 29
_USD = re.compile(r"(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?")
_UINT = re.compile(r"0|[1-9][0-9]*")
_ED25519_PROGRAM = Pubkey.from_string(ED25519_PROGRAM_ID)
_SIGN_V2 = SIGN_V2_DISCRIMINATOR.to_bytes(2, "little")
_QUOTE_DOMAIN = b"SWIGQT01"
_PUBLIC_KEY_AT = 16
_MESSAGE_AT = 112
_QUOTE_HEADER_LEN = 17
_PRICE_LEN = 41
_MAX_PRICES = 10
_MAX_ACCOUNT_KEYS = 256
_PACKET_DATA_SIZE = 1232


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


@dataclass(frozen=True, slots=True)
class OracleQuotePrice:
    """One base unit of `mint` is worth `usd_rate / 2**usd_shift` micro-USD."""

    mint: str
    usd_rate: int
    usd_shift: int


@dataclass(frozen=True, slots=True)
class OracleQuote:
    """A signed USD price quote for the SignV2 of a role with an oracle limit.

    `instruction_data` is the ed25519 instruction to place before SignV2,
    unmodified. `expires_after_slot` is the last slot at which the program
    still accepts the quote. `omitted_mints` were requested but not priced;
    spending them fails on chain.
    """

    instruction_data: bytes
    signer: str
    slot: int
    expires_after_slot: int
    prices: tuple[OracleQuotePrice, ...]
    omitted_mints: tuple[str, ...]

    def charge(self, mint: str, amount: Amount) -> int:
        """Micro-USD the program charges to spend `amount` base units of `mint`."""
        price = next((price for price in self.prices if price.mint == mint), None)
        if price is None:
            raise SwigOracleQuoteError(
                f"The quote does not price {mint}; spending it would fail on chain",
                "ORACLE_MINT_NOT_QUOTED",
                400,
            )
        divisor = 1 << price.usd_shift
        charge = (_amount(amount) * price.usd_rate + divisor - 1) // divisor
        if charge > _MAX_UINT64:
            raise SwigOracleQuoteError(
                "The spend is worth more micro-USD than fits in 64 bits",
                "ORACLE_VALUE_TOO_LARGE",
                400,
            )
        return charge

    def is_fresh(self, slot: int) -> bool:
        """Whether the program accepts the quote in a transaction landing at `slot`."""
        if isinstance(slot, bool) or not isinstance(slot, int):
            raise ValueError("slot must be an integer")
        return self.slot <= slot <= self.expires_after_slot


@dataclass(frozen=True, slots=True)
class SwigOracleFailure:
    code: str
    message: str


def parse_oracle_quote(value: object) -> OracleQuote:
    """Read a quote response as strictly as the program reads the quote."""
    if not isinstance(value, Mapping):
        raise _invalid("the response is not an object")
    if value.get("programId") != ED25519_PROGRAM_ID:
        raise _invalid("the instruction is not for the ed25519 program")
    encoded = value.get("instructionData")
    if not isinstance(encoded, str):
        raise _invalid("instructionData is missing")
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError as error:
        raise _invalid("instructionData is not base64") from error
    message = data[_MESSAGE_AT:]
    # One signature and no padding, then the signature, public key and message
    # offsets, each followed by its instruction index (0xFFFF: this instruction),
    # with the message size before the last index.
    layout = (
        1,
        0,
        48,
        0xFFFF,
        _PUBLIC_KEY_AT,
        0xFFFF,
        _MESSAGE_AT,
        len(message),
        0xFFFF,
    )
    if (
        len(data) < _MESSAGE_AT + _QUOTE_HEADER_LEN
        or struct.unpack_from("<BBHHHHHHH", data) != layout
    ):
        raise _invalid("the instruction does not have the single-signature layout")
    if not message.startswith(_QUOTE_DOMAIN):
        raise _invalid("the message is not a Swig quote")
    count = message[16]
    if not 1 <= count <= _MAX_PRICES:
        raise _invalid("the quote must price 1 to 10 mints")
    if len(message) != _QUOTE_HEADER_LEN + _PRICE_LEN * count:
        raise _invalid("the message length does not match its entries")
    prices = tuple(
        _price(message, _QUOTE_HEADER_LEN + _PRICE_LEN * index)
        for index in range(count)
    )
    mints = {price.mint for price in prices}
    if len(mints) != len(prices):
        raise _invalid("a mint is priced twice")
    omitted = value.get("omittedMints")
    if omitted is None:
        omitted = []
    if not isinstance(omitted, (list, tuple)) or not all(
        isinstance(mint, str) and mint not in mints and _is_public_key(mint)
        for mint in omitted
    ):
        raise _invalid("omittedMints must be public keys the quote does not price")
    slot = int.from_bytes(message[8:16], "little")
    return OracleQuote(
        instruction_data=data,
        signer=str(Pubkey.from_bytes(data[_PUBLIC_KEY_AT : _PUBLIC_KEY_AT + 32])),
        slot=slot,
        expires_after_slot=slot + ORACLE_QUOTE_MAX_AGE_SLOTS,
        prices=prices,
        omitted_mints=tuple(omitted),
    )


class OracleClient:
    def __init__(
        self,
        http: HttpClient,
        default_network: Network | None = None,
    ) -> None:
        self._http = http
        self._default_network = default_network

    async def get_quote(
        self,
        *,
        swig_config_address: str,
        writable_accounts: Sequence[str],
        network: Network | None = None,
    ) -> OracleQuote:
        """Fetch a signed USD price quote for the SignV2 of an oracle-limited role.

        Pass the SignV2's writable accounts; the service prices the wallet and
        its token accounts. Network resolves from the call then client. This
        POST does not retry; the endpoint's refusals raise SwigOracleQuoteError.
        """
        resolved_network = require_network(network, self._default_network)
        if isinstance(writable_accounts, str):
            raise TypeError("writable_accounts must be a sequence of addresses")
        if not 1 <= len(writable_accounts) <= _MAX_QUOTED_ACCOUNTS:
            raise ValueError("an oracle quote prices 1 to 100 writable accounts")
        try:
            response = await self._http.post(
                "/wallet/api/oracle/quotes",
                {
                    "network": to_proto_network(resolved_network),
                    "swigConfigAddress": swig_config_address,
                    "writableAccounts": list(writable_accounts),
                },
            )
        except SwigDeveloperSdkError as error:
            code = _quote_failure_code(error)
            if code is None:
                raise
            raise SwigOracleQuoteError(
                str(error), code, error.status_code, error.details, error.grpc_code
            ) from error
        return parse_oracle_quote(response)

    async def refresh_quote(self, prepared: PreparedTransaction) -> PreparedTransaction:
        """Fetch a fresh quote for a prepared transaction and attach it.

        The quote replaces an older one. A passkey (secp256r1) signature already
        in the transaction stays valid; ed25519 signatures go on after the
        refresh, since the quote is part of the message they sign. Network
        resolves from the prepared transaction then client.
        """
        requirement = prepared.oracle_quote_requirement
        if requirement is None:
            raise ValueError("The prepared transaction has no oracle quote requirement")
        quote = await self.get_quote(
            swig_config_address=requirement.swig_config_address,
            writable_accounts=requirement.writable_accounts,
            network=prepared.network,
        )
        return attach_oracle_quote(prepared, quote)


def attach_oracle_quote(
    prepared: PreparedTransaction, quote: OracleQuote
) -> PreparedTransaction:
    """Return `prepared` with the quote placed before its first SignV2.

    The quote goes immediately before SignV2, or before the secp256r1
    instruction SignV2 reads right before itself, so the program finds it as
    the nearest preceding ed25519 instruction. A quote already there is
    replaced, which is how a stale quote is refreshed. Attach before any
    transaction signature: a signed transaction is refused, and ed25519
    signers sign after every refresh. A passkey signature lives in the
    secp256r1 instruction data, so it survives attaching and refreshing.
    """
    transaction = _MutableTransaction.from_bytes(
        base64.b64decode(prepared.transaction, validate=True)
    )
    if any(signature != Signature.default() for signature in transaction.signatures):
        raise SwigOracleQuoteError(
            "Attach the oracle quote before signing the transaction",
            "ORACLE_TRANSACTION_SIGNED",
            400,
        )
    programs = [
        transaction.program_id(index) for index in range(len(transaction.instructions))
    ]
    sign_v2 = next(
        (
            index
            for index, program in enumerate(programs)
            if program == SWIG_PROGRAM_ID
            and transaction.instruction_data(index).startswith(_SIGN_V2)
        ),
        None,
    )
    if sign_v2 is None:
        raise SwigOracleQuoteError(
            "The transaction has no SignV2 instruction to quote",
            "ORACLE_SIGN_V2_MISSING",
            400,
        )
    at = (
        sign_v2 - 1
        if sign_v2 > 0 and programs[sign_v2 - 1] == SECP256R1_PROGRAM_ID
        else sign_v2
    )
    refresh = (
        at > 0
        and programs[at - 1] == _ED25519_PROGRAM
        and transaction.instruction_data(at - 1).startswith(_QUOTE_DOMAIN, _MESSAGE_AT)
    )
    message = transaction.message
    lookups = message.address_table_lookups if isinstance(message, MessageV0) else []
    accounts = len(transaction.account_keys) + sum(
        len(lookup.writable_indexes) + len(lookup.readonly_indexes)
        for lookup in lookups
    )
    if not refresh and _ED25519_PROGRAM not in transaction.account_keys:
        accounts += 1
    if accounts > _MAX_ACCOUNT_KEYS:
        raise SwigOracleQuoteError(
            "The transaction has no room for the oracle quote program",
            "ORACLE_TRANSACTION_TOO_LARGE",
            400,
        )
    if refresh:
        transaction.set_instruction_data(at - 1, quote.instruction_data)
    else:
        transaction.insert_instruction(at, _ED25519_PROGRAM, quote.instruction_data)
    signers = message.header.num_required_signatures
    transaction.signatures = [Signature.default()] * signers
    serialized = transaction.serialize()
    if len(serialized) > _PACKET_DATA_SIZE:
        raise SwigOracleQuoteError(
            f"The transaction is over {_PACKET_DATA_SIZE} bytes with the oracle quote",
            "ORACLE_TRANSACTION_TOO_LARGE",
            400,
        )
    return replace(
        prepared,
        transaction=base64.b64encode(serialized).decode("ascii"),
        oracle_quote=quote,
    )


_FAILURES = {
    3040: SwigOracleFailure(
        "ORACLE_QUOTE_MISSING",
        "No signed quote precedes the Swig instruction; attach one with "
        "attach_oracle_quote",
    ),
    3041: SwigOracleFailure(
        "ORACLE_QUOTE_MALFORMED",
        "The quote instruction was modified; send the service bytes unchanged",
    ),
    3042: SwigOracleFailure(
        "ORACLE_QUOTE_UNTRUSTED_SIGNER",
        "The program does not trust the quote signer: check the network, and that "
        "no other ed25519 instruction sits between the quote and the Swig "
        "instruction",
    ),
    3043: SwigOracleFailure(
        "ORACLE_QUOTE_STALE",
        "The quote expired before the transaction landed; refresh it, sign again "
        "and resend",
    ),
    3044: SwigOracleFailure(
        "ORACLE_MINT_NOT_QUOTED",
        "The transaction spends a mint the quote does not price",
    ),
    3045: SwigOracleFailure(
        "ORACLE_VALUE_TOO_LARGE",
        "The spend is worth more micro-USD than fits in 64 bits",
    ),
    3046: SwigOracleFailure(
        "ORACLE_LIMIT_EXCEEDED",
        "The spend is worth more than the role's remaining USD budget",
    ),
    91: SwigOracleFailure(
        "DEVELOPER_ACCOUNT_WRITABLE",
        "The Developer Account must be read-only in the transaction",
    ),
    92: SwigOracleFailure(
        "DEVELOPER_ACCOUNT_INVALID",
        "The Developer Account is not a valid registry account",
    ),
    93: SwigOracleFailure(
        "DEVELOPER_ACCOUNT_EXPIRED",
        "The organization's Developer Account has expired; renew the plan",
    ),
    94: SwigOracleFailure(
        "DEVELOPER_TIER_INSUFFICIENT",
        "Oracle USD limits need a Pro, Ultra or Enterprise plan",
    ),
    95: SwigOracleFailure(
        "DEVELOPER_SIGNER_UNSET",
        "Register a developer signer for the Developer Account in the dashboard",
    ),
    96: SwigOracleFailure(
        "DEVELOPER_SIGNER_MISMATCH",
        "The developer signer in the transaction is not the registered one; "
        "prepare it again",
    ),
    97: SwigOracleFailure(
        "DEVELOPER_SIGNATURE_MISSING",
        "The developer signer did not sign the transaction",
    ),
    98: SwigOracleFailure(
        "ORACLE_ACCOUNTS_MISSING",
        "The Swig instruction lacks the oracle accounts; prepare it again",
    ),
}


def decode_swig_oracle_failure(
    transaction: str, error: object
) -> SwigOracleFailure | None:
    """Explain an oracle-limit failure of a Swig instruction in a sent transaction.

    `transaction` is the base64 transaction as sent. `error` is the error RPC
    reports for it: the JSON form, such as
    ``{"InstructionError": [1, {"Custom": 3043}]}``, or the solders error
    solana-py returns. Any other failure, or a transaction that does not
    decode, gives None.
    """
    if isinstance(error, TransactionErrorInstructionError):
        index: object = error.index
        code: object = (
            error.err.code if isinstance(error.err, InstructionErrorCustom) else None
        )
    else:
        failed = error.get("InstructionError") if isinstance(error, Mapping) else None
        if not isinstance(failed, (list, tuple)) or len(failed) != 2:
            return None
        index, detail = failed
        code = detail.get("Custom") if isinstance(detail, Mapping) else None
    if (
        isinstance(index, bool)
        or not isinstance(index, int)
        or isinstance(code, bool)
        or not isinstance(code, int)
    ):
        return None
    try:
        parsed = _MutableTransaction.from_bytes(
            base64.b64decode(transaction, validate=True)
        )
        if (
            not 0 <= index < len(parsed.instructions)
            or parsed.program_id(index) != SWIG_PROGRAM_ID
        ):
            return None
    except (ValueError, TypeError):
        return None
    return _FAILURES.get(code)


def _uint64(value: object) -> int:
    if (
        not isinstance(value, str)
        or _UINT.fullmatch(value) is None
        or int(value) > _MAX_UINT64
    ):
        raise SwigResponseError("Invalid oracle limit in role actions")
    return int(value)


def _amount(amount: Amount) -> int:
    units = (
        int(amount) if isinstance(amount, str) and _UINT.fullmatch(amount) else amount
    )
    if (
        isinstance(units, bool)
        or not isinstance(units, int)
        or not 0 <= units <= _MAX_UINT64
    ):
        raise ValueError("amount must fit in an unsigned 64-bit integer")
    return units


def _price(message: bytes, start: int) -> OracleQuotePrice:
    usd_shift = message[start + 40]
    if not 1 <= usd_shift <= 63:
        raise _invalid("a price shift is out of range")
    return OracleQuotePrice(
        mint=str(Pubkey.from_bytes(message[start : start + 32])),
        usd_rate=int.from_bytes(message[start + 32 : start + 40], "little"),
        usd_shift=usd_shift,
    )


def _invalid(reason: str) -> SwigResponseError:
    return SwigResponseError(f"Invalid oracle quote: {reason}", "ORACLE_QUOTE_INVALID")


def _quote_failure_code(error: SwigDeveloperSdkError) -> str | None:
    match (error.status_code, error.grpc_code):
        case (403, _):
            return "ORACLE_PLAN_REQUIRED"
        case (429, _):
            return "ORACLE_QUOTE_RATE_LIMITED"
        case (503, _):
            return "ORACLE_QUOTE_UNAVAILABLE"
        # FAILED_PRECONDITION and INVALID_ARGUMENT both arrive as HTTP 400.
        case (_, 9):
            return "ORACLE_QUOTE_NOT_AVAILABLE"
        case (_, 3):
            return "ORACLE_QUOTE_INVALID_REQUEST"
        case _:
            return None
