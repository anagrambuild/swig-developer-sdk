//! Falcon-512 authority digest and payload builders.

use sha2::{Digest, Sha256};

pub const FALCON512_DOMAIN: &[u8] = b"swig-falcon512-v1";
pub const FALCON512_PUBKEY_LEN: usize = 897;
pub const FALCON512_SIG_MAX_LEN: usize = 666;

pub fn falcon512_signing_digest(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    counter: u32,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(FALCON512_DOMAIN);
    hasher.update(role_id.to_le_bytes());
    hasher.update(data_payload);
    hasher.update(serialized_accounts);
    hasher.update(current_slot.to_le_bytes());
    hasher.update(counter.to_le_bytes());
    hasher.finalize().into()
}

pub fn build_falcon512_authority_payload<F>(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    counter: u32,
    mut sign_fn: F,
) -> Result<Vec<u8>, &'static str>
where
    F: FnMut(&[u8; 32]) -> Vec<u8>,
{
    let digest = falcon512_signing_digest(
        role_id,
        data_payload,
        serialized_accounts,
        current_slot,
        counter,
    );
    let sig = sign_fn(&digest);
    if sig.is_empty() || sig.len() > FALCON512_SIG_MAX_LEN {
        return Err("invalid Falcon-512 signature length");
    }
    let mut payload = vec![0u8; 8 + 4 + FALCON512_SIG_MAX_LEN];
    payload[0..8].copy_from_slice(&current_slot.to_le_bytes());
    payload[8..12].copy_from_slice(&counter.to_le_bytes());
    payload[12..12 + sig.len()].copy_from_slice(&sig);
    Ok(payload)
}
