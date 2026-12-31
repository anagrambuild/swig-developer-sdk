export type SchemeSignFn = (
  digest: Uint8Array,
) => Promise<Uint8Array> | Uint8Array;

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function u32Le(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, true);
  return buf;
}

export function u64Le(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

export async function sha256RoleDigest(params: {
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
