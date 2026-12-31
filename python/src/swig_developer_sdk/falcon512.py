"""Falcon-512 authority digest and payload builders."""

from __future__ import annotations

import hashlib
import struct
from collections.abc import Callable

FALCON512_DOMAIN = b"swig-falcon512-v1"
FALCON512_PUBKEY_LEN = 897
FALCON512_SIG_MAX_LEN = 666

SignFn = Callable[[bytes], bytes]


def falcon512_signing_digest(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    counter: int,
) -> bytes:
    """Computes the 32-byte SHA-256 signing digest for a Falcon-512 authority."""
    h = hashlib.sha256()
    h.update(FALCON512_DOMAIN)
    h.update(struct.pack("<I", role_id))
    h.update(data_payload)
    h.update(serialized_accounts)
    h.update(struct.pack("<QI", current_slot, counter))
    return h.digest()


def build_falcon512_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    counter: int,
    sign_fn: SignFn,
) -> bytes:
    digest = falcon512_signing_digest(
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
        counter=counter,
    )
    sig = sign_fn(digest)
    if not (1 <= len(sig) <= FALCON512_SIG_MAX_LEN):
        raise ValueError(f"Invalid Falcon-512 signature length: {len(sig)}")
    padded = sig.ljust(FALCON512_SIG_MAX_LEN, b"\x00")
    return struct.pack("<QI", current_slot, counter) + padded
