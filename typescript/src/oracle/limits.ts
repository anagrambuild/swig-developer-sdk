import type { SwigRole } from '../types/wallet.js';

const MICRO_USD_PER_USD = 1_000_000n;
const MAX_UINT64 = 18_446_744_073_709_551_615n;
const ALL = 7;
const ALL_BUT_MANAGE_AUTHORITY = 15;
const ORACLE_LIMIT = 28;
const ORACLE_RECURRING_LIMIT = 29;

export type OracleLimitState =
  | { type: 'oracleLimit'; amount: bigint }
  | {
      type: 'oracleRecurringLimit';
      recurringAmount: bigint;
      window: bigint;
      lastReset: bigint;
      currentAmount: bigint;
    };

export type OracleBudget =
  | { status: 'notLimited' }
  | { status: 'notEnforced' }
  | { status: 'limited'; remainingMicroUsd: bigint };

export function usdToMicroUsd(usd: string): bigint {
  const match =
    typeof usd === 'string'
      ? /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/.exec(usd)
      : null;
  if (!match)
    throw new Error(
      'USD amount must be a decimal string with at most 6 decimal places',
    );
  const micros =
    BigInt(match[1]) * MICRO_USD_PER_USD +
    BigInt((match[2] ?? '').padEnd(6, '0'));
  if (micros > MAX_UINT64)
    throw new Error('USD amount must fit in 64 bits of micro-USD');
  return micros;
}

export function microUsdToUsd(microUsd: bigint): string {
  if (microUsd < 0n || microUsd > MAX_UINT64)
    throw new Error('micro-USD amount must fit in an unsigned 64-bit integer');
  const fraction = (microUsd % MICRO_USD_PER_USD)
    .toString()
    .padStart(6, '0')
    .replace(/0+$/, '');
  const whole = (microUsd / MICRO_USD_PER_USD).toString();
  return fraction ? `${whole}.${fraction}` : whole;
}

export function oracleLimits(role: SwigRole): OracleLimitState[] {
  return role.actions.flatMap((action): OracleLimitState[] => {
    const data = action.actionData;
    switch (action.actionCode) {
      case ORACLE_LIMIT:
        return [{ type: 'oracleLimit', amount: uint64(data.amount) }];
      case ORACLE_RECURRING_LIMIT:
        return [
          {
            type: 'oracleRecurringLimit',
            recurringAmount: uint64(data.recurring_amount),
            window: uint64(data.window),
            lastReset: uint64(data.last_reset),
            currentAmount: uint64(data.current_amount),
          },
        ];
      default:
        return [];
    }
  });
}

/** What the role can still spend at `slot`, charged the way SignV2 charges it. */
export function remainingOracleBudget(
  role: SwigRole,
  slot: bigint | number,
): OracleBudget {
  if (
    role.actions.some(
      (action) =>
        action.actionCode === ALL ||
        action.actionCode === ALL_BUT_MANAGE_AUTHORITY,
    )
  )
    return { status: 'notEnforced' };
  const limits = oracleLimits(role);
  if (limits.length === 0) return { status: 'notLimited' };
  if (typeof slot === 'number' && !Number.isSafeInteger(slot))
    throw new Error('slot must be a non-negative integer');
  const now = BigInt(slot);
  if (now < 0n) throw new Error('slot must be a non-negative integer');
  const remaining = limits.map((limit) =>
    limit.type === 'oracleLimit'
      ? limit.amount
      : now - limit.lastReset > limit.window
        ? limit.recurringAmount
        : limit.currentAmount,
  );
  return {
    status: 'limited',
    remainingMicroUsd: remaining.reduce((lowest, value) =>
      value < lowest ? value : lowest,
    ),
  };
}

function uint64(value: unknown): bigint {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]*)$/.test(value) ||
    BigInt(value) > MAX_UINT64
  )
    throw new Error('Invalid oracle limit in role actions');
  return BigInt(value);
}
