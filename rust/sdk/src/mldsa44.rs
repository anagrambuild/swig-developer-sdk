//! ML-DSA-44 (FIPS 204) authority digest and payload builders.

use sha2::{Digest, Sha256};

pub const MLDSA44_DOMAIN: &[u8] = b"swig-mldsa44-v1";
pub const MLDSA44_PUBKEY_LEN: usize = 1312;
pub const MLDSA44_SIG_LEN: usize = 2420;

pub fn mldsa44_signing_digest(
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    counter: u32,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(MLDSA44_DOMAIN);
    hasher.update(role_id.to_le_bytes());
    hasher.update(data_payload);
    hasher.update(serialized_accounts);
    hasher.update(current_slot.to_le_bytes());
    hasher.update(counter.to_le_bytes());
    hasher.finalize().into()
}

pub fn build_mldsa44_authority_payload<F>(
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
    let digest = mldsa44_signing_digest(
        role_id,
        data_payload,
        serialized_accounts,
        current_slot,
        counter,
    );
    let sig = sign_fn(&digest);
    if sig.len() != MLDSA44_SIG_LEN {
        return Err("invalid ML-DSA-44 signature length");
    }
    let mut payload = Vec::with_capacity(8 + 4 + MLDSA44_SIG_LEN);
    payload.extend_from_slice(&current_slot.to_le_bytes());
    payload.extend_from_slice(&counter.to_le_bytes());
    payload.extend_from_slice(&sig);
    Ok(payload)
}
