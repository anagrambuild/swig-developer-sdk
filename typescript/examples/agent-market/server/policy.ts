import type { RoleTemplate } from '@swig-wallet/developer-sdk';
import { AGENT_BUDGET, WINDOW } from './market';

export function validateMarketPolicy(role: RoleTemplate, mint: string): void {
  if (
    role.keySource !== 'atCreation' ||
    role.permissions.length !== 2 ||
    !role.permissions.some((permission) => permission.type === 'programAll') ||
    !role.permissions.some(
      (permission) =>
        permission.type === 'tokenRecurringLimit' &&
        permission.mint === mint &&
        String(permission.recurringAmount) === String(AGENT_BUDGET) &&
        String(permission.window) === String(WINDOW),
    )
  ) {
    throw new Error(
      'Use an agent role policy with 250 PLAY per 216000-slot window and program execution. No SOL allowance or authority management.',
    );
  }
}
