//! Winternitz (rotate-on-sign) authority digest and payload builders.

use sha2::{Digest, Sha256};

pub const WINTERNITZ_DOMAIN: &[u8] = b"swig-winternitz-v1";
pub const WINTERNITZ_PUBKEY_LEN: usize = 41;
pub const WINTERNITZ_SIG_LEN: usize = 849;

pub fn winternitz_signing_digest(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    next_public_key: &[u8; WINTERNITZ_PUBKEY_LEN],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(WINTERNITZ_DOMAIN);
    hasher.update(role_id.to_le_bytes());
    hasher.update(data_payload);
    hasher.update(serialized_accounts);
    hasher.update(current_slot.to_le_bytes());
    hasher.update(next_public_key);
    hasher.finalize().into()
}

pub fn build_winternitz_authority_payload<F>(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    next_public_key: &[u8; WINTERNITZ_PUBKEY_LEN],
    mut sign_fn: F,
) -> Vec<u8>
where
    F: FnMut(&[u8; 32]) -> [u8; WINTERNITZ_SIG_LEN],
{
    let digest = winternitz_signing_digest(
        role_id,
        data_payload,
        serialized_accounts,
        current_slot,
        next_public_key,
    );
    let sig = sign_fn(&digest);
    let mut payload = Vec::with_capacity(8 + WINTERNITZ_PUBKEY_LEN + WINTERNITZ_SIG_LEN);
    payload.extend_from_slice(&current_slot.to_le_bytes());
    payload.extend_from_slice(next_public_key);
    payload.extend_from_slice(&sig);
    payload
}
