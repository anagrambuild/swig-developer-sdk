from __future__ import annotations

import base64
import inspect
import struct
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Protocol, TypeAlias, TypeVar, cast

from solders.instruction import CompiledInstruction
from solders.message import Message, MessageHeader, MessageV0
from solders.pubkey import Pubkey
from solders.signature import Signature
from solders.transaction import VersionedTransaction

from .transactions import (
    ClientSignatureRequest,
    PreparedTransaction,
    SignedPreparedTransaction,
)

SECP256R1_PROGRAM_ID = Pubkey.from_string("Secp256r1SigVerify1111111111111111111111111")
SWIG_PROGRAM_ID = Pubkey.from_string("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB")
ADD_AUTHORITY_V1_DISCRIMINATOR = 1
SIGN_V2_DISCRIMINATOR = 11
ADD_AUTHORIZATION_LOCK_V1_DISCRIMINATOR = 25
REMOVE_AUTHORIZATION_LOCK_V1_DISCRIMINATOR = 26
# Fixed-size args that precede the authority payload in each lock instruction.
ADD_AUTHORIZATION_LOCK_V1_ARGS_SIZE = 88
REMOVE_AUTHORIZATION_LOCK_V1_ARGS_SIZE = 16
SECP256R1_AUTHORITY_PAYLOAD_SIZE = 17
SECP256R1_PUBLIC_KEY_SIZE = 33
SECP256R1_SIGNATURE_SIZE = 64
SECP256R1_HEADER_SIZE = 16
SECP256K1_AUTHORITY_PAYLOAD_SIZE = 77
SECP256K1_SIGNATURE_SIZE = 65
SECP256K1_SIGNATURE_OFFSET = 12
U16_MAX = 65535


@dataclass(frozen=True, slots=True)
class PasskeySigningResult:
    signature: bytes
    prefix: bytes | None = None
    message: bytes | None = None


@dataclass(frozen=True, slots=True)
class Secp256k1SigningResult:
    signature: bytes
    prefix: bytes | None = None
    message: bytes | None = None


T = TypeVar("T")
MaybeAwaitable: TypeAlias = T | Awaitable[T]
PasskeySigningFn: TypeAlias = Callable[[bytes], MaybeAwaitable[PasskeySigningResult]]
Secp256k1SigningFn: TypeAlias = Callable[
    [bytes], MaybeAwaitable[Secp256k1SigningResult]
]
PreparedTransactionSigningFn: TypeAlias = Callable[
    [str, PreparedTransaction], MaybeAwaitable[str]
]
Secp256r1SigningFns: TypeAlias = PasskeySigningFn | Mapping[str, PasskeySigningFn]
Secp256k1SigningFns: TypeAlias = Secp256k1SigningFn | Mapping[str, Secp256k1SigningFn]


class PreparedTransactionSigner(Protocol):
    def sign_prepared_transaction(
        self, prepared: PreparedTransaction
    ) -> MaybeAwaitable[SignedPreparedTransaction]: ...


async def sign_prepared_transaction(
    prepared: PreparedTransaction,
    *,
    sign_transaction: PreparedTransactionSigningFn,
) -> SignedPreparedTransaction:
    """Sign a prepared transaction with an application-owned callback.

    The callback receives base64 transaction text and preparation metadata, and
    returns signed base64 text, synchronously or asynchronously. This helper
    makes no hosted request, submits nothing, and propagates callback errors."""
    transaction = await _resolve(sign_transaction(prepared.transaction, prepared))
    return SignedPreparedTransaction(
        transaction=transaction,
        transaction_encoding=prepared.transaction_encoding,
        network=prepared.network,
    )


async def sign_prepared_transaction_with_signer(
    prepared: PreparedTransaction,
    signer: PreparedTransactionSigner,
) -> SignedPreparedTransaction:
    """Delegate to an application-owned signer without hosted API calls.

    Return its signed transaction and propagate its errors; no submission occurs."""
    return await _resolve(signer.sign_prepared_transaction(prepared))


async def sign_prepared_swig_transaction(
    prepared: PreparedTransaction,
    *,
    secp256r1: Secp256r1SigningFns | None = None,
    secp256k1: Secp256k1SigningFns | None = None,
) -> SignedPreparedTransaction:
    """Patch requested secp256r1/secp256k1 signatures into a base64 transaction.

    Callbacks may be sync or async, or mapped by signer public key. Remaining
    transaction signatures belong to the application. This makes no hosted
    request; invalid preparation or signature data raises ValueError."""
    if prepared.transaction_encoding not in (None, "base64"):
        raise ValueError("Only base64 prepared transactions can be signed")

    transaction = _MutableTransaction.from_bytes(base64.b64decode(prepared.transaction))
    for request in prepared.signature_requests:
        if request.scheme == "secp256r1":
            await _apply_secp256r1(transaction, request, secp256r1)
        elif request.scheme == "secp256k1":
            await _apply_secp256k1(transaction, request, secp256k1)

    return SignedPreparedTransaction(
        transaction=base64.b64encode(transaction.serialize()).decode("ascii"),
        transaction_encoding=prepared.transaction_encoding or "base64",
        network=prepared.network,
    )


async def sign_prepared_swig_transactions(
    prepared_transactions: Sequence[PreparedTransaction],
    *,
    secp256r1: Secp256r1SigningFns | None = None,
    secp256k1: Secp256k1SigningFns | None = None,
) -> tuple[SignedPreparedTransaction, ...]:
    """Sign an ordered sequence using sign_prepared_swig_transaction.

    Stops at the first failure and returns a tuple on success. This helper
    makes no hosted API requests and does not submit transactions."""
    signed: list[SignedPreparedTransaction] = []
    for prepared in prepared_transactions:
        signed.append(
            await sign_prepared_swig_transaction(
                prepared,
                secp256r1=secp256r1,
                secp256k1=secp256k1,
            )
        )
    return tuple(signed)


async def _apply_secp256r1(
    transaction: _MutableTransaction,
    request: ClientSignatureRequest,
    signing_fns: Secp256r1SigningFns | None,
) -> None:
    if signing_fns is None:
        raise ValueError("No secp256r1 signing function registered")
    public_key = _hex_to_bytes(request.signer)
    if len(public_key) != SECP256R1_PUBLIC_KEY_SIZE:
        raise ValueError("Secp256r1 signature request signer must be 33 bytes")
    message_hash = _hex_to_bytes(request.message_hash)
    signing_fn = _resolve_passkey_signing_fn(request, signing_fns)
    result = await _resolve(signing_fn(message_hash))
    if len(result.signature) != SECP256R1_SIGNATURE_SIZE:
        raise ValueError("Secp256r1 signature must be 64 bytes")

    instruction_index = _find_secp256r1_instruction(
        transaction, public_key, message_hash
    )
    transaction.set_instruction_data(
        instruction_index,
        _encode_secp256r1_instruction(
            public_key,
            result.signature,
            result.message or message_hash,
        ),
    )
    if result.prefix is not None:
        swig_index = _find_following_secp256r1_swig_instruction(
            transaction, instruction_index
        )
        transaction.set_instruction_data(
            swig_index,
            _patch_authority_prefix(
                transaction.instruction_data(swig_index),
                result.prefix,
            ),
        )


async def _apply_secp256k1(
    transaction: _MutableTransaction,
    request: ClientSignatureRequest,
    signing_fns: Secp256k1SigningFns | None,
) -> None:
    if signing_fns is None:
        raise ValueError("No secp256k1 signing function registered")
    signing_fn = _resolve_secp256k1_signing_fn(request, signing_fns)
    message = _normalize_hex(request.message_hash).encode("ascii")
    result = await _resolve(signing_fn(message))
    if len(result.signature) != SECP256K1_SIGNATURE_SIZE:
        raise ValueError("Secp256k1 signature must be 65 bytes")
    index = _find_secp256k1_swig_instruction(transaction, request)
    transaction.set_instruction_data(
        index,
        _patch_secp256k1_payload(transaction.instruction_data(index), request, result),
    )


def _resolve_passkey_signing_fn(
    request: ClientSignatureRequest,
    signing_fns: Secp256r1SigningFns,
) -> PasskeySigningFn:
    if callable(signing_fns):
        return signing_fns
    normalized = _normalize_hex(request.signer)
    signing_fn = (
        signing_fns.get(normalized)
        or signing_fns.get(f"0x{normalized}")
        or signing_fns.get(request.signer)
    )
    if signing_fn is None:
        raise ValueError(
            f"No secp256r1 signing function registered for signer {request.signer}"
        )
    return signing_fn


def _resolve_secp256k1_signing_fn(
    request: ClientSignatureRequest,
    signing_fns: Secp256k1SigningFns,
) -> Secp256k1SigningFn:
    if callable(signing_fns):
        return signing_fns
    normalized = _normalize_hex(request.signer)
    signing_fn = (
        signing_fns.get(normalized)
        or signing_fns.get(f"0x{normalized}")
        or signing_fns.get(request.signer)
    )
    if signing_fn is None:
        raise ValueError(
            f"No secp256k1 signing function registered for signer {request.signer}"
        )
    return signing_fn


class _MutableTransaction:
    def __init__(
        self,
        message: Message | MessageV0,
        signatures: Sequence[Signature],
    ) -> None:
        self.message = message
        self.signatures = list(signatures)
        self.instructions = list(message.instructions)
        self.account_keys = list(message.account_keys)
        self.num_readonly_unsigned_accounts = (
            message.header.num_readonly_unsigned_accounts
        )

    @classmethod
    def from_bytes(cls, value: bytes) -> _MutableTransaction:
        transaction = VersionedTransaction.from_bytes(value)
        return cls(transaction.message, transaction.signatures)

    def program_id(self, index: int) -> Pubkey:
        instruction = self.instructions[index]
        if instruction.program_id_index >= len(self.account_keys):
            raise ValueError(
                "Versioned transaction program id is not statically available"
            )
        return self.account_keys[instruction.program_id_index]

    def instruction_data(self, index: int) -> bytes:
        return bytes(self.instructions[index].data)

    def set_instruction_data(self, index: int, data: bytes) -> None:
        instruction = self.instructions[index]
        self.instructions[index] = CompiledInstruction(
            instruction.program_id_index,
            data,
            bytes(instruction.accounts),
        )

    def insert_instruction(self, index: int, program_id: Pubkey, data: bytes) -> None:
        """Insert an instruction that takes no accounts.

        A program id not yet in the message becomes the last static key, read-only
        and unsigned. Lookup-table indexes follow the static keys, so they move up.
        """
        if program_id not in self.account_keys:
            added = len(self.account_keys)
            self.instructions = [
                CompiledInstruction(
                    instruction.program_id_index,
                    instruction.data,
                    bytes(
                        account + 1 if account >= added else account
                        for account in instruction.accounts
                    ),
                )
                for instruction in self.instructions
            ]
            self.account_keys.append(program_id)
            self.num_readonly_unsigned_accounts += 1
        self.instructions.insert(
            index,
            CompiledInstruction(self.account_keys.index(program_id), data, b""),
        )

    def serialize(self) -> bytes:
        header = self.message.header
        if isinstance(self.message, MessageV0):
            message: Message | MessageV0 = MessageV0(
                MessageHeader(
                    header.num_required_signatures,
                    header.num_readonly_signed_accounts,
                    self.num_readonly_unsigned_accounts,
                ),
                self.account_keys,
                self.message.recent_blockhash,
                self.instructions,
                self.message.address_table_lookups,
            )
        else:
            message = Message.new_with_compiled_instructions(
                header.num_required_signatures,
                header.num_readonly_signed_accounts,
                self.num_readonly_unsigned_accounts,
                self.account_keys,
                self.message.recent_blockhash,
                self.instructions,
            )
        return bytes(VersionedTransaction.populate(message, self.signatures))


def _find_secp256r1_instruction(
    transaction: _MutableTransaction,
    public_key: bytes,
    message_hash: bytes,
) -> int:
    for index in range(len(transaction.instructions)):
        if transaction.program_id(index) != SECP256R1_PROGRAM_ID:
            continue
        parsed = _parse_secp256r1_instruction(transaction.instruction_data(index))
        if parsed is not None and parsed == (public_key, message_hash):
            return index
    raise ValueError("Matching secp256r1 signature instruction not found")


def _find_following_secp256r1_swig_instruction(
    transaction: _MutableTransaction,
    secp_instruction_index: int,
) -> int:
    for index in range(secp_instruction_index + 1, len(transaction.instructions)):
        program_id = transaction.program_id(index)
        if program_id == SECP256R1_PROGRAM_ID:
            break
        if program_id != SWIG_PROGRAM_ID:
            continue
        discriminator = _read_u16(transaction.instruction_data(index), 0)
        if discriminator in (
            SIGN_V2_DISCRIMINATOR,
            ADD_AUTHORITY_V1_DISCRIMINATOR,
            ADD_AUTHORIZATION_LOCK_V1_DISCRIMINATOR,
            REMOVE_AUTHORIZATION_LOCK_V1_DISCRIMINATOR,
        ):
            return index
        raise ValueError("Unsupported Swig instruction following secp256r1 precompile")
    raise ValueError("Swig instruction following secp256r1 precompile not found")


def _find_secp256k1_swig_instruction(
    transaction: _MutableTransaction,
    request: ClientSignatureRequest,
) -> int:
    fallback: list[int] = []
    for index in range(len(transaction.instructions)):
        if transaction.program_id(index) != SWIG_PROGRAM_ID:
            continue
        data = transaction.instruction_data(index)
        offset = _authority_payload_offset(data)
        if offset is None or len(data) < offset + SECP256K1_AUTHORITY_PAYLOAD_SIZE:
            continue
        fallback.append(index)
        if (
            _read_u64(data, offset) == request.slot
            and _read_u32(data, offset + 8) == request.counter
        ):
            return index
    if len(fallback) == 1:
        return fallback[0]
    raise ValueError(
        "Matching secp256k1 Swig SignV2 or authorization-lock instruction not found"
    )


def _encode_secp256r1_instruction(
    public_key: bytes,
    signature: bytes,
    message: bytes,
) -> bytes:
    message_offset = (
        SECP256R1_HEADER_SIZE + SECP256R1_PUBLIC_KEY_SIZE + SECP256R1_SIGNATURE_SIZE
    )
    data = bytearray(message_offset + len(message))
    data[0] = 1
    struct.pack_into(
        "<7H",
        data,
        2,
        SECP256R1_HEADER_SIZE + SECP256R1_PUBLIC_KEY_SIZE,
        U16_MAX,
        SECP256R1_HEADER_SIZE,
        U16_MAX,
        message_offset,
        len(message),
        U16_MAX,
    )
    data[SECP256R1_HEADER_SIZE : SECP256R1_HEADER_SIZE + 33] = public_key
    signature_start = SECP256R1_HEADER_SIZE + SECP256R1_PUBLIC_KEY_SIZE
    data[signature_start : signature_start + 64] = signature
    data[message_offset:] = message
    return bytes(data)


def _parse_secp256r1_instruction(data: bytes) -> tuple[bytes, bytes] | None:
    if len(data) < SECP256R1_HEADER_SIZE or data[0] != 1:
        return None
    public_key_offset = _read_u16(data, 6)
    message_offset = _read_u16(data, 10)
    message_size = _read_u16(data, 12)
    if (
        len(data) < public_key_offset + SECP256R1_PUBLIC_KEY_SIZE
        or len(data) < message_offset + message_size
    ):
        return None
    return (
        data[public_key_offset : public_key_offset + SECP256R1_PUBLIC_KEY_SIZE],
        data[message_offset : message_offset + message_size],
    )


def _patch_authority_prefix(instruction_data: bytes, prefix: bytes) -> bytes:
    discriminator = _read_u16(instruction_data, 0)
    if discriminator == SIGN_V2_DISCRIMINATOR:
        if len(instruction_data) < 8:
            raise ValueError("Truncated SignV2 header")
        offset = _require_authority_payload_offset(instruction_data)
    elif discriminator == ADD_AUTHORITY_V1_DISCRIMINATOR:
        if len(instruction_data) < 16:
            raise ValueError("Truncated AddAuthorityV1 header")
        # Header, new authority bytes, permissions, then the manager's payload.
        offset = 16 + _read_u16(instruction_data, 2) + _read_u16(instruction_data, 4)
    elif discriminator == ADD_AUTHORIZATION_LOCK_V1_DISCRIMINATOR:
        offset = ADD_AUTHORIZATION_LOCK_V1_ARGS_SIZE
    elif discriminator == REMOVE_AUTHORIZATION_LOCK_V1_DISCRIMINATOR:
        offset = REMOVE_AUTHORIZATION_LOCK_V1_ARGS_SIZE
    else:
        raise ValueError("Unsupported Swig instruction for secp256r1 signing")
    end = offset + SECP256R1_AUTHORITY_PAYLOAD_SIZE
    if len(instruction_data) < end:
        raise ValueError("Swig instruction is missing secp256r1 authority payload")
    return instruction_data[:end] + prefix


def _patch_secp256k1_payload(
    instruction_data: bytes,
    request: ClientSignatureRequest,
    result: Secp256k1SigningResult,
) -> bytes:
    offset = _require_authority_payload_offset(instruction_data)
    if len(instruction_data) < offset + SECP256K1_AUTHORITY_PAYLOAD_SIZE:
        raise ValueError("Swig instruction is missing secp256k1 authority payload")
    if request.slot < 0 or request.slot > 0xFFFFFFFFFFFFFFFF:
        raise ValueError("Secp256k1 signature request slot must fit in u64")
    if request.counter < 0 or request.counter > 0xFFFFFFFF:
        raise ValueError("Secp256k1 signature request counter must fit in u32")
    end = offset + SECP256K1_AUTHORITY_PAYLOAD_SIZE
    patched = bytearray(instruction_data[:end])
    struct.pack_into("<QI", patched, offset, request.slot, request.counter)
    start = offset + SECP256K1_SIGNATURE_OFFSET
    patched[start : start + SECP256K1_SIGNATURE_SIZE] = result.signature
    if result.prefix is not None:
        patched.extend(result.prefix)
    return bytes(patched)


def _authority_payload_offset(data: bytes) -> int | None:
    """Where the authority payload starts in a Swig instruction that carries a
    client signature: SignV2 after its inner instructions, and the
    authorization-lock instructions after their fixed-size args."""
    discriminator = _read_u16(data, 0)
    if discriminator == SIGN_V2_DISCRIMINATOR:
        return 8 + _read_u16(data, 2)
    if discriminator == ADD_AUTHORIZATION_LOCK_V1_DISCRIMINATOR:
        return ADD_AUTHORIZATION_LOCK_V1_ARGS_SIZE
    if discriminator == REMOVE_AUTHORIZATION_LOCK_V1_DISCRIMINATOR:
        return REMOVE_AUTHORIZATION_LOCK_V1_ARGS_SIZE
    return None


def _require_authority_payload_offset(data: bytes) -> int:
    offset = _authority_payload_offset(data)
    if offset is None:
        raise ValueError("Swig instruction does not carry an authority payload")
    return offset


def _normalize_hex(value: str) -> str:
    normalized = value[2:] if value.startswith("0x") else value
    if not normalized or any(
        char not in "0123456789abcdefABCDEF" for char in normalized
    ):
        raise ValueError("Invalid hex string")
    return normalized.lower()


def _hex_to_bytes(value: str) -> bytes:
    normalized = _normalize_hex(value)
    if len(normalized) % 2:
        raise ValueError("Hex strings must contain an even number of characters")
    return bytes.fromhex(normalized)


def _read_u16(data: bytes, offset: int) -> int:
    if len(data) < offset + 2:
        raise ValueError("Instruction data is too short")
    return int(struct.unpack_from("<H", data, offset)[0])


def _read_u32(data: bytes, offset: int) -> int:
    if len(data) < offset + 4:
        raise ValueError("Instruction data is too short")
    return int(struct.unpack_from("<I", data, offset)[0])


def _read_u64(data: bytes, offset: int) -> int:
    if len(data) < offset + 8:
        raise ValueError("Instruction data is too short")
    return int(struct.unpack_from("<Q", data, offset)[0])


async def _resolve(value: MaybeAwaitable[T]) -> T:
    if inspect.isawaitable(value):
        return await cast(Awaitable[T], value)
    return value
