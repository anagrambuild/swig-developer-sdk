export function play(value: bigint): string {
  const absolute = value < 0n ? -value : value;
  const whole = (absolute / 1_000_000n).toLocaleString('en-US');
  const cents = ((absolute % 1_000_000n) / 10_000n).toString().padStart(2, '0');
  return `${value < 0n ? '−' : ''}${whole}.${cents}`;
}

export function percent(current: bigint, previous: bigint): string {
  if (previous === 0n) return '—';
  const points = ((current - previous) * 10_000n) / previous;
  const abs = points < 0n ? -points : points;
  return `${points < 0n ? '−' : '+'}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}%`;
}
