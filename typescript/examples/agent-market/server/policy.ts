import type {
  RoleTemplate,
  WalletTemplate,
  SwigClient,
} from '@swig-wallet/developer-sdk';
import { AGENT_BUDGET, WINDOW } from './market';
import { agents } from '../src/assets';

export async function loadWalletPolicy(
  client: SwigClient,
  walletTemplateId: string,
  mint: string,
  roleTemplateIds?: readonly string[],
): Promise<WalletTemplate> {
  if (!walletTemplateId)
    throw new Error(
      'Select the saved workshop policy with npm run setup -- --wallet-template-id <id>.',
    );
  const template = await client.walletTemplates.get(walletTemplateId);
  validateWalletPolicy(template, mint);
  const ids = [
    template.initialRole.id,
    ...template.additionalRoles.map((role) => role.id),
  ];
  if (
    roleTemplateIds &&
    (roleTemplateIds.length !== ids.length ||
      ids.some((id, index) => id !== roleTemplateIds[index]))
  )
    throw new Error(
      'The saved policy role IDs have changed. Select a new policy explicitly in setup.',
    );
  return template;
}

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
    template.initialRole.name !== 'Manager' ||
    template.initialRole.permissions[0]?.type !== 'manageAuthority' ||
    template.additionalRoles.length !== agents.length + 1 ||
    template.additionalRoles[0]?.name !== 'Owner' ||
    template.additionalRoles[0]?.keySource !== 'atCreation' ||
    template.additionalRoles[0]?.permissions.length !== 1 ||
    template.additionalRoles[0]?.permissions[0]?.type !== 'all' ||
    new Set([
      template.initialRole.id,
      ...template.additionalRoles.map((role) => role.id),
    ]).size !== 5
  )
    throw new Error(
      'Use a wallet policy with initial Manager (manageAuthority), Owner (all), then Scout, Sage and Spark, all bound at creation.',
    );
  for (const agent of agents) {
    const role = template.additionalRoles[agent.id + 1];
    if (!role || role.name !== agent.name)
      throw new Error(
        'Order the saved agent role templates as Scout, Sage and Spark.',
      );
    validateMarketPolicy(role, mint);
  }
}
