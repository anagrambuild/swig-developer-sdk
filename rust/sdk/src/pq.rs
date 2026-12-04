//! Post-quantum authority digest and payload builders (Falcon-512, Winternitz, XMSS, ML-DSA-44).

use sha2::{Digest, Sha256};

pub const FALCON512_DOMAIN: &[u8] = b"swig-falcon512-v1";
pub const WINTERNITZ_DOMAIN: &[u8] = b"swig-winternitz-v1";
pub const XMSS_DOMAIN: &[u8] = b"swig-xmss-v1";
pub const MLDSA44_DOMAIN: &[u8] = b"swig-mldsa44-v1";

pub const FALCON512_PUBKEY_LEN: usize = 897;
pub const FALCON512_SIG_MAX_LEN: usize = 666;
pub const WINTERNITZ_PUBKEY_LEN: usize = 41;
pub const WINTERNITZ_SIG_LEN: usize = 849;
pub const XMSS_PUBKEY_LEN: usize = 41;
pub const XMSS_SIG_LEN: usize = 1037;
pub const MLDSA44_PUBKEY_LEN: usize = 1312;
pub const MLDSA44_SIG_LEN: usize = 2420;

/// Computes `SHA-256(domain || role_id_le || data_payload || serialized_accounts || slot_le || extra)`.
pub fn pq_signing_digest(
    domain: &[u8],
    role_id: u32,
    data_payload: &[u8],
    serialized_accounts: &[u8],
    current_slot: u64,
    extra: &[u8],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update(role_id.to_le_bytes());
    hasher.update(data_payload);
    hasher.update(serialized_accounts);
    hasher.update(current_slot.to_le_bytes());
    hasher.update(extra);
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
    let digest = pq_signing_digest(
        FALCON512_DOMAIN,
        role_id,
        data_payload,
        serialized_accounts,
        current_slot,
        &counter.to_le_bytes(),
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
    let digest = pq_signing_digest(
        WINTERNITZ_DOMAIN,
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
    let digest = pq_signing_digest(
        XMSS_DOMAIN,
        role_id,
        data_payload,
        serialized_accounts,
        current_slot,
        &[],
    );
    let sig = sign_fn(&digest);
    let mut payload = Vec::with_capacity(8 + XMSS_SIG_LEN);
    payload.extend_from_slice(&current_slot.to_le_bytes());
    payload.extend_from_slice(&sig);
    payload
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
    let digest = pq_signing_digest(
        MLDSA44_DOMAIN,
        role_id,
        data_payload,
        serialized_accounts,
        current_slot,
        &counter.to_le_bytes(),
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
