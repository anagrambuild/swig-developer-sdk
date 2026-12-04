"""ML-DSA-44 (FIPS 204) authority digest and payload builders."""

from __future__ import annotations

import hashlib
import struct
from collections.abc import Callable

MLDSA44_DOMAIN = b"swig-mldsa44-v1"
MLDSA44_PUBKEY_LEN = 1312
MLDSA44_SIG_LEN = 2420

SignFn = Callable[[bytes], bytes]


def mldsa44_signing_digest(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    counter: int,
) -> bytes:
    """Computes the 32-byte SHA-256 signing digest for an ML-DSA-44 authority."""
    h = hashlib.sha256()
    h.update(MLDSA44_DOMAIN)
    h.update(struct.pack("<I", role_id))
    h.update(data_payload)
    h.update(serialized_accounts)
    h.update(struct.pack("<QI", current_slot, counter))
    return h.digest()


def build_mldsa44_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    counter: int,
    sign_fn: SignFn,
) -> bytes:
    digest = mldsa44_signing_digest(
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
        counter=counter,
    )
    sig = sign_fn(digest)
    if len(sig) != MLDSA44_SIG_LEN:
        raise ValueError(f"Invalid ML-DSA-44 signature length: {len(sig)}")
    return struct.pack("<QI", current_slot, counter) + sig
