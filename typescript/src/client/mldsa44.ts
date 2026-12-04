import {
  concatBytes,
  sha256RoleDigest,
  u32Le,
  u64Le,
  type SchemeSignFn,
} from './digest.js';

export const MLDSA44_DOMAIN = new TextEncoder().encode('swig-mldsa44-v1');
export const MLDSA44_PUBKEY_LEN = 1312;
export const MLDSA44_SIG_LEN = 2420;

export async function mldsa44SigningDigest(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  counter: number;
}): Promise<Uint8Array> {
  return sha256RoleDigest({
    domain: MLDSA44_DOMAIN,
    roleId: params.roleId,
    dataPayload: params.dataPayload,
    serializedAccounts: params.serializedAccounts,
    currentSlot: params.currentSlot,
    extra: u32Le(params.counter),
  });
}

export async function buildMlDsa44AuthorityPayload(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  counter: number;
  sign: SchemeSignFn;
}): Promise<Uint8Array> {
  const digest = await mldsa44SigningDigest(params);
  const sig = await params.sign(digest);
  if (sig.length !== MLDSA44_SIG_LEN) {
    throw new Error(`Invalid ML-DSA-44 signature length: ${sig.length}`);
  }
  return concatBytes([u64Le(params.currentSlot), u32Le(params.counter), sig]);
}
