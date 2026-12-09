import { SwigDeveloperSdkError } from '../core/errors.js';
import type { HttpClient } from '../core/index.js';
import { OracleClient } from '../oracle/client.js';
import { templateSetup } from '../policy-templates/codec.js';
import type {
  AddAuthorizationLockArgs,
  AddRecoveryAuthorityArgs,
  AddRoleArgs,
  AuthorizationLocksResult,
  AuthorizationLocksWire,
  BuildTransactionArgs,
  CancelRecoveryArgs,
  ConfigureRecoveryArgs,
  CreateWalletArgs,
  CreateWalletResponseWire,
  CreateWalletResult,
  ExecuteRecoveryArgs,
  GetAuthorizationLocksArgs,
  IdpWalletSession,
  ListSwigRolesResult,
  ListSwigRolesWire,
  ListSwigTokenBalancesResult,
  ListSwigTokenBalancesWire,
  ListSwigTokenTransactionsArgs,
  ListSwigTokenTransactionsResult,
  ListSwigTokenTransactionsWire,
  Network,
  OracleQuoteMode,
  PaymentRequiredV2,
  Policy,
  PrepareArgs,
  PreparedRecoverySetupResult,
  PreparedTransaction,
  PreparedTransactionsResult,
  PreparedTransactionWire,
  PrepareRecoverySetupArgs,
  PrepareTransactionsResponseWire,
  PrepareX402PaymentOptions,
  RemoveAuthorizationLockArgs,
  SetRentClaimerArgs,
  StartRecoveryArgs,
  SwapArgs,
  SwigUsdBalance,
  SwigUsdBalanceWire,
  TransferArgs,
  WalletHandleOptions,
  WalletReadArgs,
  WalletReference,
  X402PreparationResult,
} from '../types/index.js';
import {
  prepareX402Payment,
  prepareX402PaymentFromResponse,
} from '../x402/index.js';
import { WalletHandle } from './handle.js';
import {
  batchTransactions,
  normalizeAuthorizationLocks,
  normalizeCreateWalletResponse,
  normalizePreparedTransaction,
  normalizePrepareTransactionsResponse,
  normalizeSwigRoles,
  normalizeSwigTokenBalances,
  normalizeSwigTokenTransactions,
  normalizeSwigUsdBalance,
} from './normalizers.js';
import {
  addAuthorizationLockRequest,
  addRecoveryAuthorityRequest,
  addRoleRequest,
  buildTransactionRequest,
  cancelRecoveryRequest,
  configureRecoveryRequest,
  createWalletRequest,
  executeRecoveryRequest,
  isTokenTransfer,
  prepareRequest,
  removeAuthorizationLockRequest,
  setRentClaimerRequest,
  startRecoveryRequest,
  swapRequest,
  transferSolRequest,
  transferTokenRequest,
} from './requests.js';
import {
  normalizeWalletReservation,
  reservationRequest,
  type CreateReservedWalletArgs,
  type ReserveWalletAddressArgs,
  type WalletReservation,
} from './reservation.js';

const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';

/** Keeps the prepared transaction on a quote failure so the caller can quote it again later. */
function withPrepared(error: unknown, prepared: PreparedTransaction): unknown {
  return error instanceof SwigDeveloperSdkError
    ? new SwigDeveloperSdkError(
        error.message,
        error.code,
        error.statusCode,
        { cause: error.details, prepared },
        error.grpcCode,
      )
    : error;
}

export class WalletsClient {
  readonly #oracle: OracleClient;

  constructor(
    private readonly http: HttpClient,
    private readonly defaultNetwork?: Network,
  ) {
    this.#oracle = new OracleClient(http, defaultNetwork);
  }

  /** Attaches a quote when the backend reports the role's oracle USD limit needs one. */
  #quote = async (
    prepared: PreparedTransaction,
    mode: OracleQuoteMode | undefined,
    debitedMints: string[],
  ): Promise<PreparedTransaction> => {
    if (!prepared.oracleQuoteRequirement || mode === 'defer') return prepared;
    let quoted: PreparedTransaction;
    try {
      quoted = await this.#oracle.refreshQuote(prepared);
    } catch (error) {
      throw withPrepared(error, prepared);
    }
    const unpriced = debitedMints.find(
      (mint) =>
        !quoted.oracleQuote?.prices.some((price) => price.mint === mint),
    );
    if (unpriced)
      throw withPrepared(
        new SwigDeveloperSdkError(
          `The quote service did not price ${unpriced}, so the spend would fail on chain`,
          'ORACLE_MINT_NOT_QUOTED',
          400,
        ),
        quoted,
      );
    return quoted;
  };

  /** Derive a reserved address without creating or submitting a transaction. */
  reserveAddress = async (
    args: ReserveWalletAddressArgs,
  ): Promise<WalletReservation> => {
    const request = reservationRequest(args, this.defaultNetwork);
    const response = await this.http.post<unknown>(
      '/transaction/api/wallet/reserve',
      request,
    );
    return normalizeWalletReservation(response, request.network);
  };

  /** Prepare activation at the same authority/index or salt. Only the fee payer signs. */
  createReserved = async (
    args: CreateReservedWalletArgs,
  ): Promise<CreateWalletResult> => {
    const request = reservationRequest(args, this.defaultNetwork);
    if (typeof args.feePayer !== 'string' || !args.feePayer)
      throw new Error('feePayer is required');
    const response = await this.http.post<CreateWalletResponseWire>(
      '/transaction/api/wallet/create-reserved',
      { ...request, feePayer: args.feePayer },
    );
    const reservation = normalizeWalletReservation(response, request.network);
    const created = normalizeCreateWalletResponse(response);
    if (
      created.transactions.length !== 1 ||
      created.creationTransaction?.kind !== 'create-swig-wallet' ||
      created.creationTransaction.network !== reservation.network ||
      created.creationTransaction.signatureRequests.length !== 0 ||
      created.creationTransaction.participantSetApprovalPlan !== undefined ||
      created.creationTransaction.wallet?.swigConfigAddress !==
        reservation.wallet.swigConfigAddress ||
      created.creationTransaction.wallet?.walletAddress !==
        reservation.wallet.walletAddress
    ) {
      throw new Error('Invalid reserved wallet creation response');
    }
    return { ...created, ...reservation };
  };

  create = async (args: CreateWalletArgs): Promise<CreateWalletResult> => {
    const response = await this.http.post<CreateWalletResponseWire>(
      '/transaction/wallet/create',
      createWalletRequest(args, this.defaultNetwork),
    );
    const created = normalizeCreateWalletResponse(response);
    const setup =
      response.templateSetup === undefined
        ? undefined
        : templateSetup(response.templateSetup);
    if (args.policyId && !setup)
      throw new Error('Wallet creation response is missing template setup');
    if (args.policyId && setup?.template.id !== args.policyId)
      throw new Error('Wallet template response ID mismatch');
    const recovery = setup?.template.recovery;
    const initialAuthority = setup?.authorities.find(
      (binding) => binding.roleTemplateId === setup.template.initialRole.id,
    )?.authority;
    const guardian = setup?.guardianAuthority;
    if (
      recovery &&
      args.recovery?.delaySeconds !== undefined &&
      args.recovery.delaySeconds !== recovery.delaySeconds
    )
      throw new Error('Recovery delay is defined by the wallet template');
    if (
      args.recovery?.targetRoleId !== undefined &&
      args.recovery.targetRoleId !== 0
    )
      throw new Error('Template recovery targets the initial role');
    const network = created.network ?? args.network ?? this.defaultNetwork;

    return {
      ...created,
      wallet: {
        ...created.wallet,
        network,
      },
      ...(setup ? { templateSetup: setup } : {}),
      ...(recovery && initialAuthority && guardian && 'ed25519' in guardian
        ? {
            recoverySetup: {
              requesterAuthority: initialAuthority,
              guardianPubkey: guardian.ed25519.publicKey,
              delaySeconds: recovery.delaySeconds,
              targetRoleId: 0,
            },
          }
        : {}),
      network,
    };
  };

  getPolicy = async (policyId: string): Promise<Policy> => {
    return this.http.get<Policy>(
      `/wallet/policies/${encodeURIComponent(policyId)}`,
    );
  };

  setRentClaimer = async (
    wallet: WalletHandle,
    args: SetRentClaimerArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<{
      transaction?: PreparedTransactionWire;
    }>(
      '/transaction/wallet/rent-claimer/set',
      setRentClaimerRequest(wallet, args, this.defaultNetwork),
    );
    if (!response.transaction) {
      throw new Error('Set rent claimer response is missing transaction');
    }
    return normalizePreparedTransaction(response.transaction);
  };

  getRentClaimer = async (
    wallet: WalletHandle,
    args: WalletReadArgs = {},
  ): Promise<string | null> => {
    const network = args.network ?? wallet.network ?? this.defaultNetwork;
    if (!network) throw new Error('network is required');
    const response = await this.http.get<{
      rentClaimer?: string | null;
      rent_claimer?: string | null;
    }>(
      `/transaction/wallet/${encodeURIComponent(wallet.swigConfigAddress)}/rent-claimer?network=${networkParam(network)}`,
    );
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw new Error('Invalid rent-claimer response');
    }
    const rentClaimer = response.rentClaimer ?? response.rent_claimer ?? null;
    if (
      rentClaimer !== null &&
      (typeof rentClaimer !== 'string' || !rentClaimer)
    ) {
      throw new Error('Invalid rent-claimer response');
    }
    return rentClaimer;
  };

  addAuthorizationLock = async (
    wallet: WalletHandle,
    args: AddAuthorizationLockArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<{
      transaction?: PreparedTransactionWire;
    }>(
      '/transaction/wallet/authorization-lock/add',
      addAuthorizationLockRequest(wallet, args, this.defaultNetwork),
    );
    if (!response.transaction) {
      throw new Error('Add authorization lock response is missing transaction');
    }
    return normalizePreparedTransaction(response.transaction);
  };

  removeAuthorizationLock = async (
    wallet: WalletHandle,
    args: RemoveAuthorizationLockArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<{
      transaction?: PreparedTransactionWire;
    }>(
      '/transaction/wallet/authorization-lock/remove',
      removeAuthorizationLockRequest(wallet, args, this.defaultNetwork),
    );
    if (!response.transaction) {
      throw new Error(
        'Remove authorization lock response is missing transaction',
      );
    }
    return normalizePreparedTransaction(response.transaction);
  };

  getAuthorizationLocks = async (
    wallet: WalletHandle,
    args: GetAuthorizationLocksArgs = {},
  ): Promise<AuthorizationLocksResult> => {
    const network = args.network ?? wallet.network ?? this.defaultNetwork;
    if (!network) throw new Error('network is required');
    const includeExpired =
      args.includeExpired === undefined
        ? ''
        : `&include_expired=${String(args.includeExpired)}`;
    const response = await this.http.get<AuthorizationLocksWire>(
      `/transaction/wallet/${encodeURIComponent(wallet.swigConfigAddress)}/authorization-locks?network=${networkParam(network)}${includeExpired}`,
    );
    return normalizeAuthorizationLocks(response);
  };

  getUsdBalance = async (
    wallet: WalletHandle,
    args: WalletReadArgs = {},
  ): Promise<SwigUsdBalance> => {
    const response = await this.http.get<SwigUsdBalanceWire>(
      walletReadPath(wallet, 'balance/usd', {
        network: args.network ?? wallet.network ?? this.defaultNetwork,
      }),
    );
    return normalizeSwigUsdBalance(response);
  };

  listTokenBalances = async (
    wallet: WalletHandle,
    args: WalletReadArgs = {},
  ): Promise<ListSwigTokenBalancesResult> => {
    const response = await this.http.get<ListSwigTokenBalancesWire>(
      walletReadPath(wallet, 'token-balances', {
        network: args.network ?? wallet.network ?? this.defaultNetwork,
      }),
    );
    return normalizeSwigTokenBalances(response);
  };

  listTokenTransactions = async (
    wallet: WalletHandle,
    args: ListSwigTokenTransactionsArgs = {},
  ): Promise<ListSwigTokenTransactionsResult> => {
    const response = await this.http.get<ListSwigTokenTransactionsWire>(
      walletReadPath(wallet, 'token-transactions', {
        network: args.network ?? wallet.network ?? this.defaultNetwork,
        limit: args.limit,
      }),
    );
    return normalizeSwigTokenTransactions(response);
  };

  listRoles = async (
    wallet: WalletHandle,
    args: WalletReadArgs = {},
  ): Promise<ListSwigRolesResult> => {
    const response = await this.http.get<ListSwigRolesWire>(
      walletReadPath(wallet, 'roles', {
        network: args.network ?? wallet.network ?? this.defaultNetwork,
      }),
    );
    return normalizeSwigRoles(response);
  };

  addRole = async (
    wallet: WalletHandle,
    args: AddRoleArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<{
      transaction?: PreparedTransactionWire;
    }>(
      '/transaction/wallet/role/add',
      addRoleRequest(wallet, args, this.defaultNetwork),
    );
    if (!response.transaction) {
      throw new Error('Add role response is missing transaction');
    }
    return normalizePreparedTransaction(response.transaction);
  };

  use = (
    wallet: string | WalletReference,
    options: WalletHandleOptions = {},
  ): WalletHandle => {
    if (typeof wallet === 'string') {
      return new WalletHandle(this, {
        swigConfigAddress: wallet,
        network: options.network ?? this.defaultNetwork,
        requesterAuthority: options.requesterAuthority,
      });
    }

    return new WalletHandle(this, {
      swigConfigAddress: wallet.swigConfigAddress,
      walletAddress: wallet.walletAddress,
      network: options.network ?? wallet.network ?? this.defaultNetwork,
      requesterAuthority:
        options.requesterAuthority ?? wallet.requesterAuthority,
    });
  };

  fromIdpSession = (
    session: IdpWalletSession,
    options: WalletHandleOptions = {},
  ): WalletHandle => {
    return new WalletHandle(this, {
      swigConfigAddress: session.configAddress,
      walletAddress: session.walletAddress,
      network: options.network ?? this.defaultNetwork,
      requesterAuthority:
        options.requesterAuthority ?? session.requesterAuthority,
    });
  };

  transfer = async (
    wallet: WalletHandle,
    args: TransferArgs,
  ): Promise<PreparedTransaction> => {
    return isTokenTransfer(args)
      ? this.transferToken(wallet, args)
      : this.transferSol(wallet, args);
  };

  prepare = async (
    wallet: WalletHandle,
    args: PrepareArgs,
  ): Promise<PreparedTransactionsResult> => {
    const response = await this.http.post<PrepareTransactionsResponseWire>(
      '/transaction/prepare/batch',
      prepareRequest(wallet, args, this.defaultNetwork),
    );
    const result = normalizePrepareTransactionsResponse(response);
    const debitedMints = args.operations.map((operation) =>
      operation.type === 'transferToken' ? operation.mint : WRAPPED_SOL_MINT,
    );
    const quoted = await Promise.all(
      result.transactions.map((transaction) =>
        this.#quote(transaction, args.oracleQuote, debitedMints),
      ),
    );
    return { ...result, ...batchTransactions(quoted) };
  };

  prepareX402PaymentFromResponse = (
    wallet: WalletHandle,
    response: Response,
    options: PrepareX402PaymentOptions = {},
  ): Promise<X402PreparationResult> =>
    prepareX402PaymentFromResponse(
      this.http,
      wallet,
      this.defaultNetwork,
      response,
      options,
    );

  prepareX402Payment = (
    wallet: WalletHandle,
    paymentRequired: PaymentRequiredV2,
    acceptedIndex?: number,
  ): Promise<X402PreparationResult> =>
    prepareX402Payment(
      this.http,
      wallet,
      this.defaultNetwork,
      paymentRequired,
      acceptedIndex,
    );

  transferSol = async (
    wallet: WalletHandle,
    args: Extract<TransferArgs, { destination: string }>,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/transfer/sol',
      transferSolRequest(wallet, args, this.defaultNetwork),
    );
    return this.#quote(
      normalizePreparedTransaction(response),
      args.oracleQuote,
      [WRAPPED_SOL_MINT],
    );
  };

  transferToken = async (
    wallet: WalletHandle,
    args: Extract<TransferArgs, { mint: string }>,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/transfer/spl-token',
      transferTokenRequest(wallet, args, this.defaultNetwork),
    );
    return this.#quote(
      normalizePreparedTransaction(response),
      args.oracleQuote,
      [args.mint],
    );
  };

  swap = async (
    wallet: WalletHandle,
    args: SwapArgs,
  ): Promise<PreparedTransaction> => {
    return this.jupiterSwap(wallet, args);
  };

  jupiterSwap = async (
    wallet: WalletHandle,
    args: SwapArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/swap/jupiter',
      swapRequest(wallet, args, this.defaultNetwork),
    );
    return normalizePreparedTransaction(response);
  };

  startRecovery = async (
    wallet: WalletHandle,
    args: StartRecoveryArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/recovery/start',
      startRecoveryRequest(wallet, args, this.defaultNetwork),
    );
    return normalizePreparedTransaction(response);
  };

  addRecoveryAuthority = async (
    wallet: WalletHandle,
    args: AddRecoveryAuthorityArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/wallet/recovery-authority/add',
      addRecoveryAuthorityRequest(wallet, args, this.defaultNetwork),
    );
    return normalizePreparedTransaction(response);
  };

  configureRecovery = async (
    wallet: WalletHandle,
    args: ConfigureRecoveryArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/recovery/configure',
      configureRecoveryRequest(wallet, args, this.defaultNetwork),
    );
    return normalizePreparedTransaction(response);
  };

  prepareRecoverySetup = async (
    wallet: WalletHandle,
    args: PrepareRecoverySetupArgs,
  ): Promise<PreparedRecoverySetupResult> => {
    const addAuthorityTransaction = await this.addRecoveryAuthority(
      wallet,
      args,
    );
    const configureRecoveryTransaction = await this.configureRecovery(
      wallet,
      args,
    );
    return recoverySetupResult(
      [addAuthorityTransaction, configureRecoveryTransaction],
      wallet,
      args.network ?? wallet.network ?? this.defaultNetwork,
    );
  };

  cancelRecovery = async (
    wallet: WalletHandle,
    args: CancelRecoveryArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/recovery/cancel',
      cancelRecoveryRequest(wallet, args, this.defaultNetwork),
    );
    return normalizePreparedTransaction(response);
  };

  executeRecovery = async (
    wallet: WalletHandle,
    args: ExecuteRecoveryArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/recovery/execute',
      executeRecoveryRequest(wallet, args, this.defaultNetwork),
    );
    return normalizePreparedTransaction(response);
  };

  buildTransaction = async (
    wallet: WalletHandle,
    args: BuildTransactionArgs,
  ): Promise<PreparedTransaction> => {
    const response = await this.http.post<PreparedTransactionWire>(
      '/transaction/prepare/custom',
      buildTransactionRequest(wallet, args, this.defaultNetwork),
    );
    return this.#quote(
      normalizePreparedTransaction(response),
      args.oracleQuote,
      [],
    );
  };
}

function walletReadPath(
  wallet: WalletHandle,
  route: 'balance/usd' | 'token-balances' | 'token-transactions' | 'roles',
  query: { network?: Network; limit?: number },
): string {
  const params = new URLSearchParams();
  if (query.network) {
    params.set('network', networkParam(query.network));
  }
  if (query.limit !== undefined) {
    params.set('limit', String(query.limit));
  }
  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  return `/wallet/swig/${encodeURIComponent(wallet.swigConfigAddress)}/${route}${suffix}`;
}

function networkParam(network: Network): string {
  return network === 'mainnet' ? 'NETWORK_MAINNET' : 'NETWORK_DEVNET';
}

function recoverySetupResult(
  transactions: PreparedTransaction[],
  wallet: WalletHandle,
  network?: Network,
): PreparedRecoverySetupResult {
  const addAuthorityTransaction = transactions.find(
    (transaction) => transaction.kind === 'add-authority',
  );
  const configureRecoveryTransaction = transactions.find(
    (transaction) => transaction.kind === 'configure-recovery',
  );
  const walletInfo =
    addAuthorityTransaction?.wallet ?? configureRecoveryTransaction?.wallet;

  return {
    ...(walletInfo ? { wallet: { ...walletInfo, network } } : {}),
    transactions,
    clientAuthorityTransactions: transactions.filter(
      (transaction) => transaction.signatureRequests.length > 0,
    ),
    operatorSignedTransactions: transactions.filter(
      (transaction) => transaction.kind === 'configure-recovery',
    ),
    feePayerOnlyTransactions: transactions.filter(
      (transaction) =>
        transaction.signatureRequests.length === 0 &&
        transaction.kind !== 'configure-recovery',
    ),
    ...(addAuthorityTransaction ? { addAuthorityTransaction } : {}),
    ...(configureRecoveryTransaction ? { configureRecoveryTransaction } : {}),
    network: network ?? wallet.network,
  };
}
