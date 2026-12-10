from __future__ import annotations

import base64
import json
import struct
from collections.abc import Awaitable, Callable
from dataclasses import replace
from pathlib import Path
from typing import Literal

import httpx
import pytest
from solders.hash import Hash
from solders.instruction import AccountMeta, Instruction
from solders.message import Message
from solders.pubkey import Pubkey
from solders.signature import Signature
from solders.sysvar import INSTRUCTIONS
from solders.transaction import VersionedTransaction

from swig_developer_sdk import (
    ED25519_PROGRAM_ID,
    OracleQuoteRequirement,
    PasskeySigningResult,
    PreparedTransaction,
    SolanaInstructionInput,
    SwigClient,
    SwigDeveloperSdkError,
    SwigOracleQuoteError,
    SwigProxyConfig,
    SwigResponseError,
    TransferSolOperation,
    TransferTokenOperation,
    WalletAuthority,
    WalletHandle,
    create_swig_proxy_handler,
    sign_prepared_swig_transaction,
)

FIXTURE = json.loads(
    (
        Path(__file__).parents[2] / "test-fixtures/oracle/quote-response-reference.json"
    ).read_text()
)
QUOTE_SLOT = 400_000_000
USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
SWIG = Pubkey.from_string("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB")
SECP256R1 = Pubkey.from_string("Secp256r1SigVerify1111111111111111111111111")
ED25519 = Pubkey.from_string(ED25519_PROGRAM_ID)
FEE_PAYER, REQUESTER, CONFIG, WALLET, DEVELOPER_ACCOUNT, K = (
    Pubkey.new_unique() for _ in range(6)
)
DESTINATION = str(Pubkey.new_unique())
UNPRICED_MINT = str(Pubkey.new_unique())
QUOTES = "/wallet/api/oracle/quotes"
# api_transaction.v1.OracleQuoteRequirement as Envoy renders it in proto3 JSON.
REQUIREMENT = {
    "swigConfigAddress": str(CONFIG),
    "writableAccounts": [str(CONFIG), str(WALLET)],
    "developerAccount": str(DEVELOPER_ACCOUNT),
    "developerSigner": str(K),
}
EXPECTED_REQUIREMENT = OracleQuoteRequirement(
    swig_config_address=str(CONFIG),
    writable_accounts=(str(CONFIG), str(WALLET)),
    developer_account=str(DEVELOPER_ACCOUNT),
    developer_signer=str(K),
)
ED25519_REQUESTER: WalletAuthority = {"ed25519": {"public_key": str(REQUESTER)}}
PASSKEY = bytes([2]) + bytes([0x11]) * 32
PASSKEY_REQUESTER: WalletAuthority = {"secp256r1": {"public_key": PASSKEY.hex()}}
MESSAGE_HASH = bytes([0x22]) * 32


def _sign_v2(data: bytes = bytes([11, 0, 1]), *, passkey: bool = False) -> Instruction:
    """A SignV2 the backend ended with the oracle accounts."""
    return Instruction(
        SWIG,
        data,
        [
            AccountMeta(CONFIG, False, True),
            AccountMeta(WALLET, False, True),
            AccountMeta(REQUESTER, not passkey, False),
            AccountMeta(INSTRUCTIONS, False, False),
            AccountMeta(DEVELOPER_ACCOUNT, False, False),
            AccountMeta(K, True, False),
        ],
    )


def _secp256r1_verify() -> Instruction:
    """The verify instruction SignV2 reads for a passkey, not yet signed: the
    public key, an empty signature, then the message hash."""
    signature_at = 16 + len(PASSKEY)
    message_at = signature_at + 64
    offsets = struct.pack(
        "<BB7H", 1, 0, signature_at, 0xFFFF, 16, 0xFFFF, message_at, 32, 0xFFFF
    )
    return Instruction(SECP256R1, offsets + PASSKEY + bytes(64) + MESSAGE_HASH, [])


def _unsigned(*instructions: Instruction) -> str:
    message = Message.new_with_blockhash(
        list(instructions), FEE_PAYER, Hash.new_unique()
    )
    signatures = [Signature.default()] * message.header.num_required_signatures
    transaction = VersionedTransaction.populate(message, signatures)
    return base64.b64encode(bytes(transaction)).decode("ascii")


UNSIGNED = _unsigned(_sign_v2())
PREPARED: dict[str, object] = {
    "transaction": UNSIGNED,
    "transactionEncoding": "TRANSACTION_ENCODING_BASE64",
    "network": "NETWORK_DEVNET",
    "oracleQuoteRequirement": REQUIREMENT,
}
WITHOUT_REQUIREMENT = {
    key: value for key, value in PREPARED.items() if key != "oracleQuoteRequirement"
}
PASSKEY_PREPARED: dict[str, object] = {
    **PREPARED,
    "transaction": _unsigned(_secp256r1_verify(), _sign_v2(passkey=True)),
    "signatureRequests": [
        {
            "scheme": "AUTHORITY_SIGNATURE_SCHEME_SECP256R1",
            "signer": PASSKEY.hex(),
            "messageHash": MESSAGE_HASH.hex(),
            "slot": "1",
            "counter": 1,
        }
    ],
}
# The largest transaction the backend prepares for an oracle-limited role
# leaves room for a one-mint quote (206 bytes), not the reference's three.
BULKY = _unsigned(_sign_v2(bytes([11, 0]) + bytes(528)))


def _envoy_error(status: int, grpc_code: int, message: str) -> httpx.Response:
    # Envoy's body for a REST error: the gRPC status with error_code prepended.
    return httpx.Response(
        status,
        json={
            "error_code": f"HTTP_{status}",
            "code": grpc_code,
            "message": message,
            "details": [],
        },
    )


def _backend(
    prepared: object, *quotes: httpx.Response
) -> tuple[SwigClient, list[httpx.Request]]:
    """A client whose backend answers a prepare call with `prepared`, and quote
    requests with `quotes` in turn, then with the reference quote."""
    requests: list[httpx.Request] = []
    pending = list(quotes)

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == QUOTES:
            return pending.pop(0) if pending else httpx.Response(200, json=FIXTURE)
        if isinstance(prepared, httpx.Response):
            return prepared
        return httpx.Response(200, json=prepared)

    # No client network: a quote can only take the prepared transaction's.
    return SwigClient(api_key="test", transport=httpx.MockTransport(handler)), requests


def _wallet(
    client: SwigClient, requester: WalletAuthority = ED25519_REQUESTER
) -> WalletHandle:
    return client.wallets.use(
        str(CONFIG), network="devnet", requester_authority=requester
    )


def _transfer_sol(
    wallet: WalletHandle, oracle_quote: Literal["auto", "defer"] = "auto"
) -> Awaitable[PreparedTransaction]:
    return wallet.transfer.sol(
        fee_payer=str(FEE_PAYER),
        destination=DESTINATION,
        amount=1_000_000,
        oracle_quote=oracle_quote,
    )


def _programs(prepared: PreparedTransaction) -> list[Pubkey]:
    message = VersionedTransaction.from_bytes(
        base64.b64decode(prepared.transaction)
    ).message
    return [
        message.account_keys[instruction.program_id_index]
        for instruction in message.instructions
    ]


def _instruction_data(transaction: str) -> list[bytes]:
    message = VersionedTransaction.from_bytes(base64.b64decode(transaction)).message
    return [bytes(instruction.data) for instruction in message.instructions]


SPENDS: dict[str, Callable[[WalletHandle], Awaitable[PreparedTransaction]]] = {
    "/transaction/transfer/sol": _transfer_sol,
    "/transaction/transfer/spl-token": lambda wallet: wallet.transfer.token(
        fee_payer=str(FEE_PAYER),
        mint=USDC,
        destination_owner=DESTINATION,
        amount=1_000_000,
    ),
    "/transaction/prepare/custom": lambda wallet: wallet.build_transaction(
        fee_payer=str(FEE_PAYER),
        instructions=(
            SolanaInstructionInput(program_id=str(SWIG), accounts=(), data=b"\x01"),
        ),
    ),
}


@pytest.mark.parametrize("route", SPENDS)
async def test_an_oracle_limited_spend_comes_back_with_a_fresh_quote_attached(
    route: str,
) -> None:
    client, requests = _backend(PREPARED)
    async with client:
        result = await SPENDS[route](_wallet(client))

    assert [request.url.path for request in requests] == [route, QUOTES]
    assert json.loads(requests[1].content) == {
        "network": "NETWORK_DEVNET",
        "swigConfigAddress": str(CONFIG),
        "writableAccounts": [str(CONFIG), str(WALLET)],
    }
    assert result.oracle_quote_requirement == EXPECTED_REQUIREMENT
    assert result.oracle_quote is not None
    assert result.oracle_quote.slot == QUOTE_SLOT
    assert _programs(result) == [ED25519, SWIG]


@pytest.mark.parametrize(
    ("prepared", "oracle_quote", "requirement"),
    [
        (PREPARED, "defer", EXPECTED_REQUIREMENT),
        (WITHOUT_REQUIREMENT, "auto", None),
    ],
)
async def test_defer_or_a_role_without_an_oracle_limit_makes_no_quote_request(
    prepared: dict[str, object],
    oracle_quote: Literal["auto", "defer"],
    requirement: OracleQuoteRequirement | None,
) -> None:
    client, requests = _backend(prepared)
    async with client:
        result = await _transfer_sol(_wallet(client), oracle_quote)

    assert len(requests) == 1
    assert result.transaction == UNSIGNED
    assert result.oracle_quote is None
    assert result.oracle_quote_requirement == requirement


async def _unpriced_token_transfer(wallet: WalletHandle) -> object:
    return await wallet.transfer.token(
        fee_payer=str(FEE_PAYER),
        mint=UNPRICED_MINT,
        destination_owner=DESTINATION,
        amount=1,
    )


async def _batch_with_an_unpriced_token(wallet: WalletHandle) -> object:
    return await wallet.prepare(
        fee_payer=str(FEE_PAYER),
        operations=(
            TransferSolOperation(destination=DESTINATION, amount=1),
            TransferTokenOperation(
                mint=UNPRICED_MINT, destination_owner=DESTINATION, amount=1
            ),
        ),
    )


@pytest.mark.parametrize(
    ("prepared", "spend"),
    [
        (PREPARED, _unpriced_token_transfer),
        (
            {"network": "NETWORK_DEVNET", "transactions": [PREPARED]},
            _batch_with_an_unpriced_token,
        ),
    ],
)
async def test_a_mint_the_quote_does_not_price_is_refused_keeping_the_quote(
    prepared: object, spend: Callable[[WalletHandle], Awaitable[object]]
) -> None:
    client, requests = _backend(prepared)
    async with client:
        with pytest.raises(SwigOracleQuoteError, match=UNPRICED_MINT) as raised:
            await spend(_wallet(client))

    assert len(requests) == 2
    error = raised.value
    assert (error.code, error.status_code) == ("ORACLE_MINT_NOT_QUOTED", 400)
    assert error.prepared is not None
    assert error.prepared.oracle_quote is not None
    assert error.prepared.oracle_quote.slot == QUOTE_SLOT
    assert _programs(error.prepared) == [ED25519, SWIG]


async def test_a_quote_outage_keeps_the_transaction_for_a_later_refresh() -> None:
    client, requests = _backend(PREPARED, _envoy_error(503, 14, "try later"))
    async with client:
        with pytest.raises(SwigOracleQuoteError) as raised:
            await _transfer_sol(_wallet(client))
        kept = raised.value.prepared
        assert kept is not None
        refreshed = await client.oracle.refresh_quote(kept)

    error = raised.value
    assert (error.code, error.status_code, error.grpc_code, str(error)) == (
        "ORACLE_QUOTE_UNAVAILABLE",
        503,
        14,
        "try later",
    )
    assert isinstance(error.__cause__, SwigDeveloperSdkError)
    assert error.__cause__.code == "HTTP_503"
    assert kept.transaction == UNSIGNED
    assert kept.oracle_quote is None
    assert kept.oracle_quote_requirement == EXPECTED_REQUIREMENT
    assert [request.url.path for request in requests] == [
        "/transaction/transfer/sol",
        QUOTES,
        QUOTES,
    ]
    assert refreshed.oracle_quote is not None
    assert refreshed.oracle_quote.slot == QUOTE_SLOT
    assert _programs(refreshed) == [ED25519, SWIG]


@pytest.mark.parametrize(
    ("transaction", "quote", "error_type", "code"),
    [
        (
            UNSIGNED,
            httpx.Response(200, json={**FIXTURE, "programId": USDC}),
            SwigResponseError,
            "ORACLE_QUOTE_INVALID",
        ),
        (
            BULKY,
            httpx.Response(200, json=FIXTURE),
            SwigOracleQuoteError,
            "ORACLE_TRANSACTION_TOO_LARGE",
        ),
    ],
)
async def test_a_quote_that_cannot_be_used_keeps_the_unquoted_transaction(
    transaction: str,
    quote: httpx.Response,
    error_type: type[SwigDeveloperSdkError],
    code: str,
) -> None:
    assert len(base64.b64decode(BULKY)) == 1232 - 206
    client, _ = _backend({**PREPARED, "transaction": transaction}, quote)
    async with client:
        with pytest.raises(error_type) as raised:
            await _transfer_sol(_wallet(client))

    assert raised.value.code == code
    assert raised.value.prepared is not None
    assert raised.value.prepared.transaction == transaction
    assert raised.value.prepared.oracle_quote is None


async def test_a_passkey_signature_survives_a_late_quote() -> None:
    signature = bytes(range(64))
    client, requests = _backend(PASSKEY_PREPARED)
    async with client:
        prepared = await _transfer_sol(_wallet(client, PASSKEY_REQUESTER), "defer")
        signed = await sign_prepared_swig_transaction(
            prepared, secp256r1=lambda _: PasskeySigningResult(signature=signature)
        )
        quoted = await client.oracle.refresh_quote(
            replace(prepared, transaction=signed.transaction)
        )

    assert [request.url.path for request in requests] == [
        "/transaction/transfer/sol",
        QUOTES,
    ]
    assert _programs(quoted) == [ED25519, SECP256R1, SWIG]
    after = _instruction_data(quoted.transaction)
    assert after[1:] == _instruction_data(signed.transaction)
    assert signature in after[1]


async def test_refresh_quote_needs_a_quote_requirement() -> None:
    client, requests = _backend(PREPARED)
    async with client:
        with pytest.raises(ValueError, match="no oracle quote requirement"):
            await client.oracle.refresh_quote(
                PreparedTransaction(
                    transaction=UNSIGNED, signature_requests=(), network="devnet"
                )
            )

    assert requests == []


async def test_a_refused_prepare_call_carries_its_reason_as_the_error_code() -> None:
    message = (
        "developer_signer_unset: register a developer signer for the Developer "
        "Account in the dashboard"
    )
    client, requests = _backend(_envoy_error(400, 9, message))
    async with client:
        with pytest.raises(SwigDeveloperSdkError) as raised:
            await _transfer_sol(_wallet(client))

    error = raised.value
    assert (error.code, error.status_code, error.grpc_code, str(error)) == (
        "DEVELOPER_SIGNER_UNSET",
        400,
        9,
        message,
    )
    assert error.prepared is None
    assert len(requests) == 1


@pytest.mark.parametrize(
    ("body", "code"),
    [
        *(
            ({"code": 9, "message": f"{reason}: detail"}, reason.upper())
            for reason in (
                "oracle_limit_mainnet_unsupported",
                "oracle_limit_participant_set_unsupported",
                "oracle_limit_operation_unsupported",
                "developer_account_missing",
                "developer_tier_insufficient",
                "developer_account_expired",
                "developer_signer_unset",
            )
        ),
        ({"code": 9, "message": "developer_signer_unset"}, "HTTP_400"),
        ({"code": 9, "message": "not found: developer_signer_unset: x"}, "HTTP_400"),
        ({"code": "NAMED", "message": "developer_signer_unset: x"}, "NAMED"),
    ],
)
def test_only_a_leading_reason_token_names_the_error(
    body: dict[str, object], code: str
) -> None:
    assert SwigDeveloperSdkError.from_response(httpx.Response(400), body).code == code


@pytest.mark.parametrize(
    "requirement",
    [
        {**REQUIREMENT, "developerSigner": "not-a-key"},
        {**REQUIREMENT, "developerAccount": None},
        {
            key: value
            for key, value in REQUIREMENT.items()
            if key != "swigConfigAddress"
        },
        {**REQUIREMENT, "writableAccounts": []},
        {**REQUIREMENT, "writableAccounts": [str(WALLET)] * 101},
        {**REQUIREMENT, "writableAccounts": str(WALLET)},
        {**REQUIREMENT, "writableAccounts": [str(WALLET), 5]},
        "nope",
    ],
)
async def test_an_invalid_quote_requirement_is_refused(requirement: object) -> None:
    client, requests = _backend({**PREPARED, "oracleQuoteRequirement": requirement})
    async with client:
        with pytest.raises(SwigResponseError, match="Oracle quote requirement"):
            await _transfer_sol(_wallet(client))

    assert len(requests) == 1


async def test_reads_a_snake_case_quote_requirement() -> None:
    snake_case = {
        "swig_config_address": str(CONFIG),
        "writable_accounts": [str(CONFIG), str(WALLET)],
        "developer_account": str(DEVELOPER_ACCOUNT),
        "developer_signer": str(K),
    }
    client, _ = _backend(
        {**WITHOUT_REQUIREMENT, "oracle_quote_requirement": snake_case}
    )
    async with client:
        result = await _transfer_sol(_wallet(client), "defer")

    assert result.oracle_quote_requirement == EXPECTED_REQUIREMENT


@pytest.mark.parametrize(
    ("prepared", "requester", "programs", "client_signs"),
    [
        (PREPARED, ED25519_REQUESTER, [ED25519, SWIG], False),
        (PASSKEY_PREPARED, PASSKEY_REQUESTER, [ED25519, SECP256R1, SWIG], True),
    ],
)
async def test_a_batch_lists_its_quoted_transaction_under_who_must_sign_it(
    prepared: dict[str, object],
    requester: WalletAuthority,
    programs: list[Pubkey],
    client_signs: bool,
) -> None:
    client, requests = _backend(
        {"network": "NETWORK_DEVNET", "transactions": [prepared]}
    )
    async with client:
        result = await _wallet(client, requester).prepare(
            fee_payer=str(FEE_PAYER),
            operations=(
                TransferSolOperation(destination=DESTINATION, amount=1),
                TransferTokenOperation(
                    mint=USDC, destination_owner=DESTINATION, amount=1
                ),
            ),
        )

    assert [request.url.path for request in requests] == [
        "/transaction/prepare/batch",
        QUOTES,
    ]
    (quoted,) = result.transactions
    assert quoted.oracle_quote is not None
    assert quoted.oracle_quote.slot == QUOTE_SLOT
    assert _programs(quoted) == programs
    assert result.network == "devnet"
    if client_signs:
        assert result.client_authority_transactions == (quoted,)
        assert result.fee_payer_only_transactions == ()
    else:
        assert result.fee_payer_only_transactions == (quoted,)
        assert result.client_authority_transactions == ()


async def test_the_proxy_returns_a_quoted_transfer_as_json() -> None:
    def backend(request: httpx.Request) -> httpx.Response:
        if request.url.path == QUOTES:
            return httpx.Response(200, json=FIXTURE)
        return httpx.Response(200, json=PREPARED)

    async with create_swig_proxy_handler(
        SwigProxyConfig(
            api_key="test",
            network="devnet",
            fee_payer=str(FEE_PAYER),
            resolve_requester_pubkey=lambda _context: str(REQUESTER),
            transport=httpx.MockTransport(backend),
        )
    ) as handler:
        response = await handler.handle(
            method="POST",
            path="/api/swig/transfer/sol",
            body={
                "wallet": {"swigConfigAddress": str(CONFIG)},
                "destination": DESTINATION,
                "amount": "1",
            },
        )

    assert response.status == 200
    prepared = json.loads(json.dumps(response.body))["prepared"]
    assert prepared["oracleQuoteRequirement"] == REQUIREMENT
    assert prepared["oracleQuote"]["instructionData"] == FIXTURE["instructionData"]
    assert prepared["oracleQuote"]["slot"] == QUOTE_SLOT
