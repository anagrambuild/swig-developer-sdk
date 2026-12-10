from __future__ import annotations

import base64
import json
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from solders.address_lookup_table_account import AddressLookupTableAccount
from solders.compute_budget import ID as COMPUTE_BUDGET
from solders.compute_budget import set_compute_unit_limit
from solders.hash import Hash
from solders.instruction import AccountMeta, Instruction
from solders.message import Message, MessageHeader, MessageV0
from solders.pubkey import Pubkey
from solders.signature import Signature
from solders.sysvar import INSTRUCTIONS
from solders.transaction import VersionedTransaction
from solders.transaction_status import (
    InstructionErrorCustom,
    InstructionErrorFieldless,
    TransactionErrorInstructionError,
)

from swig_developer_sdk import (
    ED25519_PROGRAM_ID,
    OracleQuote,
    OracleQuotePrice,
    PreparedTransaction,
    RetryOptions,
    SwigClient,
    SwigDeveloperSdkError,
    SwigOracleFailure,
    SwigOracleQuoteError,
    SwigResponseError,
    attach_oracle_quote,
    decode_swig_oracle_failure,
    parse_oracle_quote,
)

FIXTURE = json.loads(
    (
        Path(__file__).parents[2] / "test-fixtures/oracle/quote-response-reference.json"
    ).read_text()
)
REFERENCE = base64.b64decode(FIXTURE["instructionData"])
QUOTE = parse_oracle_quote(FIXTURE)
FIRST_PRICE = 112 + 17
WSOL = "So11111111111111111111111111111111111111112"
USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
SWIG = Pubkey.from_string("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB")
SECP256R1 = Pubkey.from_string("Secp256r1SigVerify1111111111111111111111111")
ED25519 = Pubkey.from_string(ED25519_PROGRAM_ID)
BLOCKHASH = Hash.new_unique()
FEE_PAYER, REQUESTER, CONFIG, WALLET, RECIPIENT, DEVELOPER_ACCOUNT, K = (
    Pubkey.new_unique() for _ in range(7)
)


def _with_data(data: bytes) -> dict[str, object]:
    return {**FIXTURE, "instructionData": base64.b64encode(data).decode("ascii")}


def _with_byte(offset: int, value: int) -> dict[str, object]:
    data = bytearray(REFERENCE)
    data[offset] = value
    return _with_data(bytes(data))


def _one_byte_short() -> dict[str, object]:
    data = bytearray(REFERENCE[:-1])
    data[12] -= 1
    return _with_data(bytes(data))


def _first_mint_twice() -> dict[str, object]:
    data = bytearray(REFERENCE)
    second = FIRST_PRICE + 41
    data[second : second + 32] = data[FIRST_PRICE : FIRST_PRICE + 32]
    return _with_data(bytes(data))


def test_parses_the_reference_quote() -> None:
    assert parse_oracle_quote(FIXTURE) == OracleQuote(
        instruction_data=REFERENCE,
        signer="GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB",
        slot=400_000_000,
        expires_after_slot=400_000_016,
        prices=(
            OracleQuotePrice(WSOL, 40_757_576_640_696, 49),
            OracleQuotePrice(USDC, 549_645_862_857, 39),
            OracleQuotePrice(BONK, 8_479_984, 36),
        ),
        omitted_mints=(),
    )


def test_reads_omitted_mints_and_an_absent_list_as_empty() -> None:
    unpriced = str(Pubkey.new_unique())
    without = {key: value for key, value in FIXTURE.items() if key != "omittedMints"}

    assert parse_oracle_quote(
        {**FIXTURE, "omittedMints": [unpriced]}
    ).omitted_mints == (unpriced,)
    assert parse_oracle_quote(without).omitted_mints == ()


def test_charges_what_the_program_charges_rounded_up() -> None:
    assert QUOTE.charge(WSOL, 1_000_000_000) == 72_400_001
    assert QUOTE.charge(USDC, 1_000_000) == 999_801
    assert QUOTE.charge(BONK, "100000000000") == 12_340_001
    assert QUOTE.charge(WSOL, 0) == 0
    with pytest.raises(SwigOracleQuoteError) as unpriced:
        QUOTE.charge("unpriced", 1)
    assert unpriced.value.code == "ORACLE_MINT_NOT_QUOTED"
    expensive = replace(QUOTE, prices=(OracleQuotePrice(WSOL, 1 << 62, 1),))
    with pytest.raises(SwigOracleQuoteError) as too_large:
        expensive.charge(WSOL, 2**64 - 1)
    assert too_large.value.code == "ORACLE_VALUE_TOO_LARGE"
    for invalid in (-1, 2**64, "01", "1.5", True):
        with pytest.raises(ValueError, match="unsigned 64-bit"):
            QUOTE.charge(WSOL, invalid)


def test_a_quote_is_fresh_from_its_slot_through_16_slots_later() -> None:
    assert QUOTE.is_fresh(400_000_000)
    assert QUOTE.is_fresh(400_000_016)
    assert not QUOTE.is_fresh(400_000_017)
    assert not QUOTE.is_fresh(399_999_999)


@pytest.mark.parametrize(
    ("response", "reason"),
    [
        (None, "not an object"),
        ({**FIXTURE, "programId": WSOL}, "not for the ed25519 program"),
        ({**FIXTURE, "instructionData": "!!!"}, "not base64"),
        ({**FIXTURE, "instructionData": None}, "instructionData is missing"),
        (_with_data(REFERENCE[:10]), "single-signature layout"),
        (_with_byte(0, 2), "single-signature layout"),
        (_with_byte(2, 49), "single-signature layout"),
        (_with_byte(4, 0), "single-signature layout"),
        (_with_byte(12, REFERENCE[12] ^ 1), "single-signature layout"),
        (_with_byte(112, REFERENCE[112] ^ 1), "not a Swig quote"),
        (_with_byte(128, 0), "1 to 10 mints"),
        (_with_byte(128, 11), "1 to 10 mints"),
        (_one_byte_short(), "length does not match"),
        (_with_byte(FIRST_PRICE + 40, 0), "shift is out of range"),
        (_with_byte(FIRST_PRICE + 40, 64), "shift is out of range"),
        (_first_mint_twice(), "priced twice"),
        ({**FIXTURE, "omittedMints": ["not-a-key"]}, "omittedMints"),
        ({**FIXTURE, "omittedMints": [WSOL]}, "omittedMints"),
        ({**FIXTURE, "omittedMints": "nope"}, "omittedMints"),
    ],
)
def test_refuses_anything_but_the_single_signature_quote_layout(
    response: object, reason: str
) -> None:
    with pytest.raises(SwigResponseError, match=reason) as raised:
        parse_oracle_quote(response)
    assert (raised.value.code, raised.value.status_code) == (
        "ORACLE_QUOTE_INVALID",
        502,
    )


async def test_requests_a_quote_for_the_writable_accounts() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json=FIXTURE)

    async with SwigClient(
        api_key="test", network="devnet", transport=httpx.MockTransport(handler)
    ) as client:
        quote = await client.oracle.get_quote(
            swig_config_address="config", writable_accounts=("config", "wallet")
        )
        await client.oracle.get_quote(
            swig_config_address="config",
            writable_accounts=["wallet"],
            network="mainnet",
        )

    assert quote == QUOTE
    assert [(r.method, r.url.path, json.loads(r.content)) for r in requests] == [
        (
            "POST",
            "/wallet/api/oracle/quotes",
            {
                "network": "NETWORK_DEVNET",
                "swigConfigAddress": "config",
                "writableAccounts": ["config", "wallet"],
            },
        ),
        (
            "POST",
            "/wallet/api/oracle/quotes",
            {
                "network": "NETWORK_MAINNET",
                "swigConfigAddress": "config",
                "writableAccounts": ["wallet"],
            },
        ),
    ]


@pytest.mark.parametrize(
    ("status", "grpc_code", "code"),
    [
        (403, 7, "ORACLE_PLAN_REQUIRED"),
        (400, 9, "ORACLE_QUOTE_NOT_AVAILABLE"),
        (400, 3, "ORACLE_QUOTE_INVALID_REQUEST"),
        (429, 8, "ORACLE_QUOTE_RATE_LIMITED"),
        (503, 14, "ORACLE_QUOTE_UNAVAILABLE"),
    ],
)
async def test_names_the_quote_endpoint_failures_a_developer_acts_on(
    status: int, grpc_code: int, code: str
) -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        # Envoy's body for a REST error: the gRPC status with error_code prepended.
        return httpx.Response(
            status,
            json={
                "error_code": f"HTTP_{status}",
                "code": grpc_code,
                "message": "reason",
                "details": [],
            },
        )

    async with SwigClient(
        api_key="test",
        network="devnet",
        retry_options=RetryOptions(max_retries=2, retry_delay=0),
        transport=httpx.MockTransport(handler),
    ) as client:
        with pytest.raises(SwigOracleQuoteError) as raised:
            await client.oracle.get_quote(
                swig_config_address="config", writable_accounts=["config"]
            )

    error = raised.value
    assert (error.code, error.status_code, error.grpc_code, str(error)) == (
        code,
        status,
        grpc_code,
        "reason",
    )
    assert len(requests) == 1


async def test_leaves_other_quote_endpoint_failures_unchanged() -> None:
    body = {
        "error_code": "HTTP_401",
        "code": 16,
        "message": "unauthenticated",
        "details": [],
    }
    async with SwigClient(
        api_key="test",
        network="devnet",
        transport=httpx.MockTransport(lambda request: httpx.Response(401, json=body)),
    ) as client:
        with pytest.raises(SwigDeveloperSdkError) as raised:
            await client.oracle.get_quote(
                swig_config_address="config", writable_accounts=["config"]
            )

    assert not isinstance(raised.value, SwigOracleQuoteError)
    assert (raised.value.code, raised.value.grpc_code) == ("HTTP_401", 16)


async def test_refuses_a_malformed_quote_from_the_endpoint() -> None:
    malformed = {**FIXTURE, "programId": WSOL}
    async with SwigClient(
        api_key="test",
        network="devnet",
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, json=malformed)
        ),
    ) as client:
        with pytest.raises(SwigResponseError) as raised:
            await client.oracle.get_quote(
                swig_config_address="config", writable_accounts=["config"]
            )

    assert raised.value.code == "ORACLE_QUOTE_INVALID"


async def test_refuses_a_request_the_endpoint_would_refuse_before_sending_it() -> None:
    def unexpected_request(request: httpx.Request) -> httpx.Response:
        pytest.fail(f"unexpected request to {request.url.path}")

    async with SwigClient(
        api_key="test", transport=httpx.MockTransport(unexpected_request)
    ) as client:
        with pytest.raises(ValueError, match="network is required"):
            await client.oracle.get_quote(
                swig_config_address="config", writable_accounts=["config"]
            )
        for accounts in ([], [str(index) for index in range(101)]):
            with pytest.raises(ValueError, match="1 to 100"):
                await client.oracle.get_quote(
                    swig_config_address="config",
                    writable_accounts=accounts,
                    network="devnet",
                )
        with pytest.raises(TypeError, match="sequence"):
            await client.oracle.get_quote(
                swig_config_address="config",
                writable_accounts="config",
                network="devnet",
            )


def _sign_v2(*extra: Pubkey) -> Instruction:
    return Instruction(
        SWIG,
        bytes([11, 0, 1, 2, 3]),
        [
            AccountMeta(CONFIG, False, True),
            AccountMeta(WALLET, False, True),
            AccountMeta(REQUESTER, True, False),
            *(AccountMeta(key, False, True) for key in extra),
            AccountMeta(INSTRUCTIONS, False, False),
            AccountMeta(DEVELOPER_ACCOUNT, False, False),
            AccountMeta(K, True, False),
        ],
    )


def _prepared(transaction: VersionedTransaction) -> PreparedTransaction:
    return PreparedTransaction(
        transaction=base64.b64encode(bytes(transaction)).decode("ascii"),
        signature_requests=(),
        network="devnet",
    )


def _unsigned(message: Message | MessageV0) -> PreparedTransaction:
    signatures = [Signature.default()] * message.header.num_required_signatures
    return _prepared(VersionedTransaction.populate(message, signatures))


def _legacy(*instructions: Instruction) -> PreparedTransaction:
    return _unsigned(
        Message.new_with_blockhash(list(instructions), FEE_PAYER, BLOCKHASH)
    )


def _decode(prepared: PreparedTransaction) -> VersionedTransaction:
    return VersionedTransaction.from_bytes(base64.b64decode(prepared.transaction))


def _programs(prepared: PreparedTransaction) -> list[Pubkey]:
    message = _decode(prepared).message
    return [
        message.account_keys[instruction.program_id_index]
        for instruction in message.instructions
    ]


def test_inserts_the_quote_before_sign_v2_as_a_read_only_program() -> None:
    before = _legacy(_sign_v2(RECIPIENT))
    result = attach_oracle_quote(before, QUOTE)
    original = _decode(before).message
    attached = _decode(result)

    assert _programs(result) == [ED25519, SWIG]
    assert attached.message.instructions[0].accounts == b""
    assert attached.message.instructions[0].data == QUOTE.instruction_data
    assert attached.message.instructions[1] == original.instructions[0]
    assert attached.message.header == MessageHeader(
        original.header.num_required_signatures,
        original.header.num_readonly_signed_accounts,
        original.header.num_readonly_unsigned_accounts + 1,
    )
    assert attached.message.account_keys == [*original.account_keys, ED25519]
    assert attached.signatures == [Signature.default()] * 3
    assert result.oracle_quote is QUOTE
    assert replace(result, transaction=before.transaction, oracle_quote=None) == before


def test_places_the_quote_before_the_secp256r1_instruction_sign_v2_reads() -> None:
    verify = Instruction(SECP256R1, bytes([1, 0]), [])
    result = attach_oracle_quote(
        _legacy(set_compute_unit_limit(1), verify, _sign_v2()), QUOTE
    )

    assert _programs(result) == [COMPUTE_BUDGET, ED25519, SECP256R1, SWIG]


def test_refreshing_replaces_the_quote_in_place() -> None:
    once = attach_oracle_quote(_legacy(_sign_v2()), QUOTE)
    data = bytearray(QUOTE.instruction_data)
    data[200] ^= 1
    newer = replace(QUOTE, instruction_data=bytes(data))
    twice = attach_oracle_quote(once, newer)

    assert _programs(twice) == [ED25519, SWIG]
    assert _decode(twice).message.instructions[0].data == newer.instruction_data
    assert _decode(twice).message.account_keys == _decode(once).message.account_keys
    assert _decode(twice).message.header == _decode(once).message.header
    assert twice.oracle_quote is newer


def test_keeps_another_ed25519_instruction_and_reuses_its_program_key() -> None:
    before = _legacy(Instruction(ED25519, bytes([1]), []), _sign_v2())
    result = attach_oracle_quote(before, QUOTE)
    original = _decode(before).message
    attached = _decode(result).message

    assert _programs(result) == [ED25519, ED25519, SWIG]
    assert attached.instructions[0] == original.instructions[0]
    assert attached.instructions[1].data == QUOTE.instruction_data
    assert attached.account_keys == original.account_keys
    assert attached.header == original.header


def test_keeps_address_lookup_table_accounts_pointing_at_the_same_keys() -> None:
    table = AddressLookupTableAccount(
        Pubkey.new_unique(), [RECIPIENT, Pubkey.new_unique()]
    )
    before = _unsigned(
        MessageV0.try_compile(FEE_PAYER, [_sign_v2(RECIPIENT)], [table], BLOCKHASH)
    )
    result = attach_oracle_quote(before, QUOTE)

    def resolved(prepared: PreparedTransaction, index: int) -> list[Pubkey]:
        message = _decode(prepared).message
        assert isinstance(message, MessageV0)
        keys = [*message.account_keys]
        for lookup in message.address_table_lookups:
            keys += [table.addresses[entry] for entry in lookup.writable_indexes]
        for lookup in message.address_table_lookups:
            keys += [table.addresses[entry] for entry in lookup.readonly_indexes]
        return [keys[account] for account in message.instructions[index].accounts]

    lookups = _decode(before).message.address_table_lookups
    assert len(lookups) == 1
    assert RECIPIENT not in _decode(before).message.account_keys
    assert resolved(result, 1) == resolved(before, 0)
    assert (
        _decode(result).message.instructions[1].accounts
        != _decode(before).message.instructions[0].accounts
    )
    assert _decode(result).message.address_table_lookups == lookups


def test_refuses_a_signed_transaction_one_without_sign_v2_and_one_too_large() -> None:
    unsigned = _decode(_legacy(_sign_v2()))
    signed = VersionedTransaction.populate(
        unsigned.message,
        [Signature.from_bytes(bytes([1]) * 64), *unsigned.signatures[1:]],
    )
    bulky = _legacy(Instruction(SWIG, bytes([7]) * 650, []), _sign_v2())
    # 248 lookup-table accounts and 8 static keys leave no index for the program.
    crowded_accounts = [Pubkey.new_unique() for _ in range(248)]
    crowded = _unsigned(
        MessageV0.try_compile(
            FEE_PAYER,
            [_sign_v2(*crowded_accounts)],
            [AddressLookupTableAccount(Pubkey.new_unique(), crowded_accounts)],
            BLOCKHASH,
        )
    )
    assert len(base64.b64decode(bulky.transaction)) <= 1232
    assert len(base64.b64decode(crowded.transaction)) <= 1232

    for prepared, code, reason in [
        (_prepared(signed), "ORACLE_TRANSACTION_SIGNED", "before signing"),
        (_legacy(set_compute_unit_limit(1)), "ORACLE_SIGN_V2_MISSING", "no SignV2"),
        (bulky, "ORACLE_TRANSACTION_TOO_LARGE", "over 1232 bytes"),
        (crowded, "ORACLE_TRANSACTION_TOO_LARGE", "no room"),
    ]:
        with pytest.raises(SwigOracleQuoteError, match=reason) as raised:
            attach_oracle_quote(prepared, QUOTE)
        assert (raised.value.code, raised.value.status_code) == (code, 400)


FAILED = base64.b64encode(
    bytes(
        VersionedTransaction.populate(
            Message.new_with_blockhash(
                [
                    Instruction(ED25519, bytes([1]), []),
                    Instruction(SWIG, bytes([11, 0]), []),
                ],
                FEE_PAYER,
                BLOCKHASH,
            ),
            [Signature.default()],
        )
    )
).decode("ascii")


def test_explains_oracle_limit_failures_of_the_swig_instruction() -> None:
    assert decode_swig_oracle_failure(
        FAILED, {"InstructionError": [1, {"Custom": 3043}]}
    ) == SwigOracleFailure(
        "ORACLE_QUOTE_STALE",
        "The quote expired before the transaction landed; refresh it, sign again "
        "and resend",
    )
    developer = decode_swig_oracle_failure(
        FAILED, {"InstructionError": [1, {"Custom": 97}]}
    )
    assert developer is not None
    assert developer.code == "DEVELOPER_SIGNATURE_MISSING"


def test_explains_the_solders_error_solana_py_returns() -> None:
    stale = decode_swig_oracle_failure(
        FAILED, TransactionErrorInstructionError(1, InstructionErrorCustom(3043))
    )
    assert stale is not None
    assert stale.code == "ORACLE_QUOTE_STALE"


@pytest.mark.parametrize(
    ("transaction", "error"),
    [
        (FAILED, {"InstructionError": [0, {"Custom": 3043}]}),
        (FAILED, {"InstructionError": [1, {"Custom": 1}]}),
        (FAILED, {"InstructionError": [1, "InvalidAccountData"]}),
        (FAILED, {"InstructionError": [5, {"Custom": 3043}]}),
        (FAILED, {"InstructionError": [-1, {"Custom": 3043}]}),
        (FAILED, {"InstructionError": [True, {"Custom": 3043}]}),
        (FAILED, "AccountNotFound"),
        (FAILED, None),
        ("!!!", {"InstructionError": [1, {"Custom": 3043}]}),
        ("AQID", {"InstructionError": [1, {"Custom": 3043}]}),
        (None, {"InstructionError": [1, {"Custom": 3043}]}),
        (FAILED, TransactionErrorInstructionError(0, InstructionErrorCustom(3043))),
        (
            FAILED,
            TransactionErrorInstructionError(
                1, InstructionErrorFieldless.InvalidAccountData
            ),
        ),
    ],
)
def test_leaves_other_failures_alone(transaction: str, error: object) -> None:
    assert decode_swig_oracle_failure(transaction, error) is None
