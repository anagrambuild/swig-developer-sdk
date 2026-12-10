import {
  concatBytes,
  sha256RoleDigest,
  u64Le,
  type SchemeSignFn,
} from './digest.js';

export const XMSS_DOMAIN = new TextEncoder().encode('swig-xmss-v1');
export const XMSS_PUBKEY_LEN = 41;
export const XMSS_SIG_LEN = 1037;

export async function xmssSigningDigest(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
}): Promise<Uint8Array> {
  return sha256RoleDigest({
    domain: XMSS_DOMAIN,
    roleId: params.roleId,
    dataPayload: params.dataPayload,
    serializedAccounts: params.serializedAccounts,
    currentSlot: params.currentSlot,
  });
}

export async function buildXmssAuthorityPayload(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  sign: SchemeSignFn;
}): Promise<Uint8Array> {
  const digest = await xmssSigningDigest(params);
  const sig = await params.sign(digest);
  if (sig.length !== XMSS_SIG_LEN) {
    throw new Error(`Invalid XMSS signature length: ${sig.length}`);
  }
  return concatBytes([u64Le(params.currentSlot), sig]);
}
