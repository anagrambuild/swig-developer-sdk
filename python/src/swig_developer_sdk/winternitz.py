"""Winternitz (rotate-on-sign) authority digest and payload builders."""

from __future__ import annotations

import hashlib
import struct
from collections.abc import Callable

WINTERNITZ_DOMAIN = b"swig-winternitz-v1"
WINTERNITZ_PUBKEY_LEN = 41
WINTERNITZ_SIG_LEN = 849

SignFn = Callable[[bytes], bytes]


def winternitz_signing_digest(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    next_public_key: bytes,
) -> bytes:
    """Computes the 32-byte SHA-256 signing digest for a Winternitz authority."""
    h = hashlib.sha256()
    h.update(WINTERNITZ_DOMAIN)
    h.update(struct.pack("<I", role_id))
    h.update(data_payload)
    h.update(serialized_accounts)
    h.update(struct.pack("<Q", current_slot))
    h.update(next_public_key)
    return h.digest()


def build_winternitz_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    next_public_key: bytes,
    sign_fn: SignFn,
) -> bytes:
    if len(next_public_key) != WINTERNITZ_PUBKEY_LEN:
        raise ValueError(
            f"Invalid Winternitz next_public_key length: {len(next_public_key)}"
        )
    digest = winternitz_signing_digest(
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
        next_public_key=next_public_key,
    )
    sig = sign_fn(digest)
    if len(sig) != WINTERNITZ_SIG_LEN:
        raise ValueError(f"Invalid Winternitz signature length: {len(sig)}")
    return struct.pack("<Q", current_slot) + next_public_key + sig
