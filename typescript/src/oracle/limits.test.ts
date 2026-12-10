import { expect, test } from 'bun:test';
import type { SwigRole } from '../types/wallet.js';
import {
  microUsdToUsd,
  oracleLimits,
  remainingOracleBudget,
  usdToMicroUsd,
} from './limits.js';

function role(...actions: SwigRole['actions']): SwigRole {
  return { roleId: 1, authorityType: 1, authorityValue: 'agent', actions };
}

const programAll = { actionIndex: 0, actionCode: 13, actionData: {} };
const oracleLimit = (amount: string) => ({
  actionIndex: 1,
  actionCode: 28,
  actionData: { amount },
});
const oracleRecurringLimit = (current: string) => ({
  actionIndex: 2,
  actionCode: 29,
  actionData: {
    recurring_amount: '50000000',
    window: '100',
    last_reset: '1000',
    current_amount: current,
  },
});

test('converts USD decimal strings to micro-USD exactly', () => {
  expect(usdToMicroUsd('25')).toBe(25_000_000n);
  expect(usdToMicroUsd('25.5')).toBe(25_500_000n);
  expect(usdToMicroUsd('0.000001')).toBe(1n);
  expect(usdToMicroUsd('18446744073709.551615')).toBe(
    18_446_744_073_709_551_615n,
  );
  for (const invalid of [
    '',
    '-1',
    '01',
    '.5',
    '1.',
    '1e3',
    '1.0000001',
    '1.2.3',
    ' 1',
    '18446744073709.551616',
  ])
    expect(() => usdToMicroUsd(invalid)).toThrow();
  expect(() => usdToMicroUsd(25.5 as unknown as string)).toThrow();
});

test('formats micro-USD without trailing zeros', () => {
  expect(microUsdToUsd(25_500_000n)).toBe('25.5');
  expect(microUsdToUsd(1n)).toBe('0.000001');
  expect(microUsdToUsd(0n)).toBe('0');
  expect(microUsdToUsd(usdToMicroUsd('19.99'))).toBe('19.99');
  expect(microUsdToUsd(18_446_744_073_709_551_615n)).toBe(
    '18446744073709.551615',
  );
  expect(() => microUsdToUsd(18_446_744_073_709_551_616n)).toThrow();
  expect(() => microUsdToUsd(-1n)).toThrow();
});

test('decodes oracle limits from role actions', () => {
  expect(
    oracleLimits(
      role(programAll, oracleLimit('10000000'), oracleRecurringLimit('40')),
    ),
  ).toEqual([
    { type: 'oracleLimit', amount: 10_000_000n },
    {
      type: 'oracleRecurringLimit',
      recurringAmount: 50_000_000n,
      window: 100n,
      lastReset: 1000n,
      currentAmount: 40n,
    },
  ]);
  expect(() => oracleLimits(role(oracleLimit('-5')))).toThrow();
  expect(() =>
    oracleLimits(role({ actionIndex: 0, actionCode: 28, actionData: {} })),
  ).toThrow();
  const recurringWith = (data: Record<string, unknown>) =>
    role({ actionIndex: 0, actionCode: 29, actionData: data });
  expect(() =>
    oracleLimits(
      recurringWith({
        recurring_amount: '50000000',
        window: '100',
        last_reset: '1000',
      }),
    ),
  ).toThrow();
  expect(() =>
    oracleLimits(
      recurringWith({
        ...oracleRecurringLimit('40').actionData,
        current_amount: '18446744073709551616',
      }),
    ),
  ).toThrow();
});

test('a recurring budget refills only once the window has passed', () => {
  const limited = role(programAll, oracleRecurringLimit('40'));
  expect(remainingOracleBudget(limited, 1100)).toEqual({
    status: 'limited',
    remainingMicroUsd: 40n,
  });
  expect(remainingOracleBudget(limited, 1101n)).toEqual({
    status: 'limited',
    remainingMicroUsd: 50_000_000n,
  });
  expect(remainingOracleBudget(limited, 0)).toEqual({
    status: 'limited',
    remainingMicroUsd: 40n,
  });
  for (const invalid of [-1, 1.5, -1n])
    expect(() => remainingOracleBudget(limited, invalid)).toThrow();
});

test('a role holding both oracle limits can spend the lower of them', () => {
  const both = (limit: string, current: string) =>
    role(oracleLimit(limit), oracleRecurringLimit(current));
  expect(remainingOracleBudget(both('7000000', '9000000'), 1050)).toEqual({
    status: 'limited',
    remainingMicroUsd: 7_000_000n,
  });
  expect(remainingOracleBudget(both('9000000', '7000000'), 1050)).toEqual({
    status: 'limited',
    remainingMicroUsd: 7_000_000n,
  });
  expect(remainingOracleBudget(both('60000000', '7000000'), 1101)).toEqual({
    status: 'limited',
    remainingMicroUsd: 50_000_000n,
  });
});

test('unrestricted roles and roles without an oracle limit are not limited by it', () => {
  for (const actionCode of [7, 15])
    expect(
      remainingOracleBudget(
        role({ actionIndex: 0, actionCode, actionData: {} }, oracleLimit('1')),
        1,
      ),
    ).toEqual({ status: 'notEnforced' });
  expect(remainingOracleBudget(role(programAll), 1)).toEqual({
    status: 'notLimited',
  });
});
