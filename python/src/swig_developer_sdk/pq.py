"""Post-quantum authority digest and payload builders (Falcon-512, Winternitz, XMSS, ML-DSA-44)."""

from __future__ import annotations

import hashlib
import struct
from typing import Callable

FALCON512_DOMAIN = b"swig-falcon512-v1"
WINTERNITZ_DOMAIN = b"swig-winternitz-v1"
XMSS_DOMAIN = b"swig-xmss-v1"
MLDSA44_DOMAIN = b"swig-mldsa44-v1"

FALCON512_PUBKEY_LEN = 897
FALCON512_SIG_MAX_LEN = 666
WINTERNITZ_PUBKEY_LEN = 41
WINTERNITZ_SIG_LEN = 849
XMSS_PUBKEY_LEN = 41
XMSS_SIG_LEN = 1037
MLDSA44_PUBKEY_LEN = 1312
MLDSA44_SIG_LEN = 2420

PqSignFn = Callable[[bytes], bytes]


def pq_signing_digest(
    *,
    domain: bytes,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    extra: bytes = b"",
) -> bytes:
    """Computes SHA-256(domain || role_id_le || data_payload || serialized_accounts || slot_le || extra)."""
    h = hashlib.sha256()
    h.update(domain)
    h.update(struct.pack("<I", role_id))
    h.update(data_payload)
    h.update(serialized_accounts)
    h.update(struct.pack("<Q", current_slot))
    h.update(extra)
    return h.digest()


def build_falcon512_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    counter: int,
    sign_fn: PqSignFn,
) -> bytes:
    digest = pq_signing_digest(
        domain=FALCON512_DOMAIN,
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
        extra=struct.pack("<I", counter),
    )
    sig = sign_fn(digest)
    if not (1 <= len(sig) <= FALCON512_SIG_MAX_LEN):
        raise ValueError(f"Invalid Falcon-512 signature length: {len(sig)}")
    padded = sig.ljust(FALCON512_SIG_MAX_LEN, b"\x00")
    return struct.pack("<QI", current_slot, counter) + padded


def build_winternitz_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    next_public_key: bytes,
    sign_fn: PqSignFn,
) -> bytes:
    if len(next_public_key) != WINTERNITZ_PUBKEY_LEN:
        raise ValueError(f"Invalid Winternitz next_public_key length: {len(next_public_key)}")
    digest = pq_signing_digest(
        domain=WINTERNITZ_DOMAIN,
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
        extra=next_public_key,
    )
    sig = sign_fn(digest)
    if len(sig) != WINTERNITZ_SIG_LEN:
        raise ValueError(f"Invalid Winternitz signature length: {len(sig)}")
    return struct.pack("<Q", current_slot) + next_public_key + sig


def build_xmss_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    sign_fn: PqSignFn,
) -> bytes:
    digest = pq_signing_digest(
        domain=XMSS_DOMAIN,
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
    )
    sig = sign_fn(digest)
    if len(sig) != XMSS_SIG_LEN:
        raise ValueError(f"Invalid XMSS signature length: {len(sig)}")
    return struct.pack("<Q", current_slot) + sig


def build_mldsa44_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    counter: int,
    sign_fn: PqSignFn,
) -> bytes:
    digest = pq_signing_digest(
        domain=MLDSA44_DOMAIN,
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
        extra=struct.pack("<I", counter),
    )
    sig = sign_fn(digest)
    if len(sig) != MLDSA44_SIG_LEN:
        raise ValueError(f"Invalid ML-DSA-44 signature length: {len(sig)}")
    return struct.pack("<QI", current_slot, counter) + sig
