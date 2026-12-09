import type { RoleTemplate, WalletTemplate } from '@swig-wallet/developer-sdk';
import { AGENT_BUDGET, WINDOW } from './market';
import { agents } from '../src/assets';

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

export function validateWalletPolicy(
  template: WalletTemplate,
  mint: string,
): void {
  if (
    template.recovery ||
    template.rentClaimer ||
    template.initialRole.keySource !== 'atCreation' ||
    template.initialRole.permissions.length !== 1 ||
    template.initialRole.permissions[0]?.type !== 'all' ||
    template.additionalRoles.length !== agents.length ||
    new Set([
      template.initialRole.id,
      ...template.additionalRoles.map((role) => role.id),
    ]).size !== 4
  )
    throw new Error(
      'Use a wallet policy with one full-control owner and Scout, Sage and Spark, all bound at creation.',
    );
  for (const agent of agents) {
    const role = template.additionalRoles[agent.id];
    if (!role || role.name !== agent.name)
      throw new Error(
        'Order the saved agent role templates as Scout, Sage and Spark.',
      );
    validateMarketPolicy(role, mint);
  }
}
