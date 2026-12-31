"""XMSS (256-leaf) authority digest and payload builders."""

from __future__ import annotations

import hashlib
import struct
from collections.abc import Callable

XMSS_DOMAIN = b"swig-xmss-v1"
XMSS_PUBKEY_LEN = 41
XMSS_SIG_LEN = 1037

SignFn = Callable[[bytes], bytes]


def xmss_signing_digest(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
) -> bytes:
    """Computes the 32-byte SHA-256 signing digest for an XMSS authority."""
    h = hashlib.sha256()
    h.update(XMSS_DOMAIN)
    h.update(struct.pack("<I", role_id))
    h.update(data_payload)
    h.update(serialized_accounts)
    h.update(struct.pack("<Q", current_slot))
    return h.digest()


def build_xmss_authority_payload(
    *,
    role_id: int,
    data_payload: bytes,
    serialized_accounts: bytes,
    current_slot: int,
    sign_fn: SignFn,
) -> bytes:
    digest = xmss_signing_digest(
        role_id=role_id,
        data_payload=data_payload,
        serialized_accounts=serialized_accounts,
        current_slot=current_slot,
    )
    sig = sign_fn(digest)
    if len(sig) != XMSS_SIG_LEN:
        raise ValueError(f"Invalid XMSS signature length: {len(sig)}")
    return struct.pack("<Q", current_slot) + sig
