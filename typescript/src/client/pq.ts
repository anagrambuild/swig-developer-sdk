export const FALCON512_DOMAIN = new TextEncoder().encode('swig-falcon512-v1');
export const WINTERNITZ_DOMAIN = new TextEncoder().encode('swig-winternitz-v1');
export const XMSS_DOMAIN = new TextEncoder().encode('swig-xmss-v1');
export const MLDSA44_DOMAIN = new TextEncoder().encode('swig-mldsa44-v1');

export const FALCON512_PUBKEY_LEN = 897;
export const FALCON512_SIG_MAX_LEN = 666;
export const WINTERNITZ_PUBKEY_LEN = 41;
export const WINTERNITZ_SIG_LEN = 849;
export const XMSS_PUBKEY_LEN = 41;
export const XMSS_SIG_LEN = 1037;
export const MLDSA44_PUBKEY_LEN = 1312;
export const MLDSA44_SIG_LEN = 2420;

export type PqAuthorityScheme = 'falcon512' | 'winternitz' | 'xmss' | 'mldsa44';

export type PqSignFn = (digest: Uint8Array) => Promise<Uint8Array> | Uint8Array;

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function u32Le(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, true);
  return buf;
}

function u64Le(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

export async function pqSigningDigest(params: {
  domain: Uint8Array;
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  extra?: Uint8Array;
}): Promise<Uint8Array> {
  const preimage = concatBytes([
    params.domain,
    u32Le(params.roleId),
    params.dataPayload,
    params.serializedAccounts,
    u64Le(params.currentSlot),
    params.extra ?? new Uint8Array(0),
  ]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    preimage as BufferSource,
  );
  return new Uint8Array(digest);
}

export async function buildFalcon512AuthorityPayload(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  counter: number;
  sign: PqSignFn;
}): Promise<Uint8Array> {
  const digest = await pqSigningDigest({
    domain: FALCON512_DOMAIN,
    roleId: params.roleId,
    dataPayload: params.dataPayload,
    serializedAccounts: params.serializedAccounts,
    currentSlot: params.currentSlot,
    extra: u32Le(params.counter),
  });
  const sig = await params.sign(digest);
  if (sig.length === 0 || sig.length > FALCON512_SIG_MAX_LEN) {
    throw new Error(`Invalid Falcon-512 signature length: ${sig.length}`);
  }
  const padded = new Uint8Array(FALCON512_SIG_MAX_LEN);
  padded.set(sig, 0);
  return concatBytes([
    u64Le(params.currentSlot),
    u32Le(params.counter),
    padded,
  ]);
}

export async function buildWinternitzAuthorityPayload(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  nextPublicKey: Uint8Array;
  sign: PqSignFn;
}): Promise<Uint8Array> {
  if (params.nextPublicKey.length !== WINTERNITZ_PUBKEY_LEN) {
    throw new Error(
      `Invalid Winternitz nextPublicKey length: ${params.nextPublicKey.length}`,
    );
  }
  const digest = await pqSigningDigest({
    domain: WINTERNITZ_DOMAIN,
    roleId: params.roleId,
    dataPayload: params.dataPayload,
    serializedAccounts: params.serializedAccounts,
    currentSlot: params.currentSlot,
    extra: params.nextPublicKey,
  });
  const sig = await params.sign(digest);
  if (sig.length !== WINTERNITZ_SIG_LEN) {
    throw new Error(`Invalid Winternitz signature length: ${sig.length}`);
  }
  return concatBytes([u64Le(params.currentSlot), params.nextPublicKey, sig]);
}

export async function buildXmssAuthorityPayload(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  sign: PqSignFn;
}): Promise<Uint8Array> {
  const digest = await pqSigningDigest({
    domain: XMSS_DOMAIN,
    roleId: params.roleId,
    dataPayload: params.dataPayload,
    serializedAccounts: params.serializedAccounts,
    currentSlot: params.currentSlot,
  });
  const sig = await params.sign(digest);
  if (sig.length !== XMSS_SIG_LEN) {
    throw new Error(`Invalid XMSS signature length: ${sig.length}`);
  }
  return concatBytes([u64Le(params.currentSlot), sig]);
}

export async function buildMlDsa44AuthorityPayload(params: {
  roleId: number;
  dataPayload: Uint8Array;
  serializedAccounts: Uint8Array;
  currentSlot: bigint;
  counter: number;
  sign: PqSignFn;
}): Promise<Uint8Array> {
  const digest = await pqSigningDigest({
    domain: MLDSA44_DOMAIN,
    roleId: params.roleId,
    dataPayload: params.dataPayload,
    serializedAccounts: params.serializedAccounts,
    currentSlot: params.currentSlot,
    extra: u32Le(params.counter),
  });
  const sig = await params.sign(digest);
  if (sig.length !== MLDSA44_SIG_LEN) {
    throw new Error(`Invalid ML-DSA-44 signature length: ${sig.length}`);
  }
  return concatBytes([u64Le(params.currentSlot), u32Le(params.counter), sig]);
}
