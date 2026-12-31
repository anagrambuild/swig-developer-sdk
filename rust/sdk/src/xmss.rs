//! XMSS (256-leaf) authority digest and payload builders.

use sha2::{Digest, Sha256};

pub const XMSS_DOMAIN: &[u8] = b"swig-xmss-v1";
pub const XMSS_PUBKEY_LEN: usize = 41;
pub const XMSS_SIG_LEN: usize = 1037;

pub fn xmss_signing_digest(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(XMSS_DOMAIN);
    hasher.update(role_id.to_le_bytes());
    hasher.update(data_payload);
    hasher.update(serialized_accounts);
    hasher.update(current_slot.to_le_bytes());
    hasher.finalize().into()
}

pub fn build_xmss_authority_payload<F>(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    mut sign_fn: F,
) -> Vec<u8>
where
    F: FnMut(&[u8; 32]) -> [u8; XMSS_SIG_LEN],
{
    let digest = xmss_signing_digest(role_id, data_payload, serialized_accounts, current_slot);
    let sig = sign_fn(&digest);
    let mut payload = Vec::with_capacity(8 + XMSS_SIG_LEN);
    payload.extend_from_slice(&current_slot.to_le_bytes());
    payload.extend_from_slice(&sig);
    payload
}
