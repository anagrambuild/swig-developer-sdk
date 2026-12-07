import type { WalletTemplate } from '@swig-wallet/developer-sdk';
import { AGENT_BUDGET, WINDOW } from './market';

export function validateMarketPolicy(
  template: WalletTemplate,
  mint: string,
): void {
  const role = template.additionalRoles[0];
  if (
    template.initialRole.keySource !== 'atCreation' ||
    template.initialRole.permissions.length !== 1 ||
    template.initialRole.permissions[0]?.type !== 'all' ||
    template.additionalRoles.length !== 1 ||
    !role ||
    role.keySource !== 'atCreation' ||
    template.rentClaimer ||
    template.recovery ||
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
      'Use the workshop policy: owner control, and an agent with 250 PLAY per 216000-slot window. No SOL allowance.',
    );
  }
}
