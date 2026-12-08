import { PublicKey } from '@solana/web3.js';
import type { HttpClient } from '../core/index.js';
import type {
  ApiPaymaster,
  GetPaymasterBalanceArgs,
  Network,
  PaymasterBalance,
  PaymasterBalanceWire,
  PaymasterKind,
  PaymasterKindWire,
} from '../types/index.js';

export interface DefaultPaymaster {
  paymasterId: string;
  address: string;
}

export class PaymasterClient {
  constructor(
    private readonly http: HttpClient,
    private readonly defaultNetwork?: Network,
  ) {}

  /** Read the organization's configured default without provisioning a payer. */
  getDefault = async (): Promise<DefaultPaymaster | null> => {
    return parseDefaultPaymaster(
      await this.http.get<unknown>('/paymaster/api/default'),
    );
  };

  /** Select an existing organization payer for future unprepared payments. */
  setDefault = async (args: {
    paymasterId: string;
  }): Promise<DefaultPaymaster> => {
    if (typeof args.paymasterId !== 'string' || !args.paymasterId) {
      throw new Error('paymasterId is required');
    }
    const selected = parseDefaultPaymaster(
      await this.http.put<unknown>('/paymaster/api/default', args),
    );
    if (!selected || selected.paymasterId !== args.paymasterId) {
      throw new Error(
        'Default paymaster selection response does not match the request',
      );
    }
    return selected;
  };

  /** Reuse the organization's API paymaster, or create its first one. Does not fund it. */
  getOrCreate = async (): Promise<ApiPaymaster> => {
    const response = await this.http.post<unknown>(
      '/paymaster/api/paymasters/get-or-create',
      {},
      { retry: true },
    );
    if (
      typeof response !== 'object' ||
      response === null ||
      !('id' in response) ||
      typeof response.id !== 'string' ||
      response.id.length === 0 ||
      !('address' in response) ||
      typeof response.address !== 'string' ||
      response.address.length === 0 ||
      ('label' in response && typeof response.label !== 'string') ||
      ('created' in response && typeof response.created !== 'boolean')
    ) {
      throw new Error('Paymaster initialization response is invalid');
    }
    return {
      id: response.id,
      address: new PublicKey(response.address).toBase58(),
      label:
        'label' in response && typeof response.label === 'string'
          ? response.label
          : '',
      created: 'created' in response ? response.created === true : false,
    };
  };

  getBalance = async (
    args: GetPaymasterBalanceArgs = {},
  ): Promise<PaymasterBalance> => {
    const response = await this.http.get<PaymasterBalanceWire>(
      paymasterBalancePath({
        network: args.network ?? this.defaultNetwork,
        kind: args.kind,
      }),
    );
    return normalizePaymasterBalance(response);
  };

  getIdpBalance = async (
    args: Omit<GetPaymasterBalanceArgs, 'kind'> = {},
  ): Promise<PaymasterBalance> => {
    return this.getBalance({ ...args, kind: 'idp' });
  };
}

function parseDefaultPaymaster(response: unknown): DefaultPaymaster | null {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Default paymaster response is invalid');
  }
  if (!('paymaster' in response) || response.paymaster === null) return null;
  const payer = response.paymaster;
  if (
    !payer ||
    typeof payer !== 'object' ||
    Array.isArray(payer) ||
    !('paymasterId' in payer) ||
    typeof payer.paymasterId !== 'string' ||
    !payer.paymasterId ||
    !('address' in payer) ||
    typeof payer.address !== 'string' ||
    !payer.address
  ) {
    throw new Error('Default paymaster response is invalid');
  }
  return {
    paymasterId: payer.paymasterId,
    address: new PublicKey(payer.address).toBase58(),
  };
}

function paymasterBalancePath(args: GetPaymasterBalanceArgs): string {
  const params = new URLSearchParams();
  if (args.network) {
    params.set('network', args.network);
  }
  if (args.kind) {
    params.set('kind', paymasterKindQueryValue(args.kind));
  }
  if (params.size === 0) {
    return '/paymaster/balance';
  }
  return `/paymaster/balance?${params.toString()}`;
}

function paymasterKindQueryValue(
  kind: NonNullable<GetPaymasterBalanceArgs['kind']>,
): string {
  switch (kind) {
    case 'api':
      return 'PAYMASTER_KIND_API';
    case 'idp':
      return 'PAYMASTER_KIND_IDP';
  }
}

function normalizePaymasterBalance(
  response: PaymasterBalanceWire,
): PaymasterBalance {
  return {
    configured: response.configured ?? false,
    kind: normalizePaymasterKind(response.kind),
    id: response.id ?? '',
    address: response.address ?? '',
    label: response.label ?? '',
    balanceLamports: stringField(
      response.balanceLamports ?? response.balance_lamports ?? '0',
    ),
    balanceSol: numberField(
      response.balanceSol ?? response.balance_sol ?? 0,
      'balanceSol',
    ),
  };
}

function normalizePaymasterKind(kind?: PaymasterKindWire): PaymasterKind {
  switch (kind) {
    case 'api':
    case 'PAYMASTER_KIND_API':
    case 1:
      return 'api';
    case 'idp':
    case 'PAYMASTER_KIND_IDP':
    case 2:
      return 'idp';
    case 'unspecified':
    case 'PAYMASTER_KIND_UNSPECIFIED':
    case 0:
    case undefined:
      return 'unspecified';
    default:
      throw new Error('Paymaster balance response has invalid kind');
  }
}

function stringField(value: number | string): string {
  return String(value);
}

function numberField(value: number | string, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const parsed = Number(value);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  throw new Error(`Paymaster balance response is missing ${field}`);
}
