import bs58 from 'bs58';
import type {
  Amount,
  AuthorizationLock,
  AuthorizationLocksResult,
  AuthorizationLocksWire,
  AuthorizationLockWire,
  ClientSignatureRequest,
  ClientSignatureRequestWire,
  CreateWalletResponseWire,
  CreateWalletResult,
  ListSwigRolesResult,
  ListSwigRolesWire,
  ListSwigTokenBalancesResult,
  ListSwigTokenBalancesWire,
  ListSwigTokenTransactionsResult,
  ListSwigTokenTransactionsWire,
  Network,
  NetworkWire,
  OracleQuoteRequirement,
  ParticipantApprovalRequest,
  ParticipantApprovalRequestWire,
  ParticipantSetApprovalPlan,
  ParticipantSetApprovalPlanWire,
  ParticipantSetMember,
  ParticipantSetMemberWire,
  PreparedTransaction,
  PreparedTransactionKind,
  PreparedTransactionKindWire,
  PreparedTransactionsResult,
  PreparedTransactionWire,
  PrepareTransactionsResponseWire,
  SolanaInstruction,
  SolanaInstructionInput,
  SubmittedTransaction,
  SubmittedTransactionWire,
  SwigAssetKind,
  SwigAssetKindWire,
  SwigRole,
  SwigRoleAction,
  SwigTokenBalance,
  SwigTokenBalanceWire,
  SwigTokenTransaction,
  SwigTokenTransactionDirection,
  SwigTokenTransactionDirectionWire,
  SwigTokenTransactionWire,
  SwigUsdBalance,
  SwigUsdBalanceWire,
  TransactionEncoding,
  TransactionEncodingWire,
} from '../types/index.js';

export function normalizePreparedTransaction(
  response: PreparedTransactionWire,
): PreparedTransaction {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Invalid prepared transaction response');
  }
  const transaction =
    response.transaction ??
    response.unsignedTransaction ??
    response.unsigned_transaction;
  if (transaction === undefined || transaction === null || transaction === '') {
    throw new Error('Prepared transaction response is missing transaction');
  }
  if (typeof transaction !== 'string') {
    throw new Error('Prepared transaction response has invalid transaction');
  }

  const participantSetApprovalPlan = normalizeParticipantSetApprovalPlan(
    response.participantSetApprovalPlan ??
      response.participant_set_approval_plan,
  );
  const oracleQuoteRequirement = normalizeOracleQuoteRequirement(
    response.oracleQuoteRequirement ?? response.oracle_quote_requirement,
  );

  return {
    wallet: response.wallet,
    transaction,
    transactionEncoding: normalizeTransactionEncoding(
      response.transactionEncoding ?? response.transaction_encoding,
    ),
    expiresAt: response.expiresAt ?? response.expires_at,
    network: normalizeNetwork(response.network),
    recentBlockhash: response.recentBlockhash ?? response.recent_blockhash,
    kind: normalizePreparedTransactionKind(response.kind),
    signatureRequests: normalizeSignatureRequests(
      response.signatureRequests ?? response.signature_requests,
    ),
    ...(participantSetApprovalPlan ? { participantSetApprovalPlan } : {}),
    ...(oracleQuoteRequirement ? { oracleQuoteRequirement } : {}),
  };
}

function normalizeOracleQuoteRequirement(
  value: unknown,
): OracleQuoteRequirement | undefined {
  if (value === undefined || value === null) return undefined;
  const requirement = value as Record<string, unknown>;
  const keys = [
    requirement.swigConfigAddress,
    requirement.developerAccount,
    requirement.developerSigner,
  ];
  const writableAccounts = requirement.writableAccounts;
  if (
    typeof value !== 'object' ||
    Array.isArray(value) ||
    keys.some((key) => typeof key !== 'string' || !isPublicKey(key)) ||
    !Array.isArray(writableAccounts) ||
    writableAccounts.length < 1 ||
    writableAccounts.length > 100 ||
    writableAccounts.some(
      (account) => typeof account !== 'string' || !isPublicKey(account),
    )
  )
    throw new Error(
      'Prepared transaction has an invalid oracle quote requirement',
    );
  return {
    swigConfigAddress: requirement.swigConfigAddress as string,
    writableAccounts: writableAccounts as string[],
    developerAccount: requirement.developerAccount as string,
    developerSigner: requirement.developerSigner as string,
  };
}

export function normalizeCreateWalletResponse(
  response: CreateWalletResponseWire,
): CreateWalletResult {
  const topLevelNetwork = normalizeNetwork(response.network);
  const transactions = Array.isArray(response.transactions)
    ? response.transactions.map((transaction) =>
        normalizePreparedTransaction({
          ...transaction,
          network: transaction.network ?? response.network,
        }),
      )
    : [normalizePreparedTransaction(response)];
  const creationTransaction =
    transactions.find(
      (transaction) => transaction.kind === 'create-swig-wallet',
    ) ?? transactions[0];
  const addAuthorityTransaction = transactions.find(
    (transaction) => transaction.kind === 'add-authority',
  );
  const configureRecoveryTransaction = transactions.find(
    (transaction) => transaction.kind === 'configure-recovery',
  );
  const wallet = response.wallet ?? creationTransaction?.wallet;

  if (!wallet) {
    throw new Error('Create wallet response is missing wallet');
  }

  return {
    wallet,
    transactions,
    clientAuthorityTransactions: transactions.filter(
      (transaction) => transaction.signatureRequests.length > 0,
    ),
    operatorSignedTransactions: transactions.filter(
      (transaction) => transaction.kind === 'configure-recovery',
    ),
    feePayerOnlyTransactions: transactions.filter(
      (transaction) =>
        transaction.kind !== 'add-authority' &&
        transaction.kind !== 'configure-recovery',
    ),
    creationTransaction,
    addAuthorityTransaction,
    configureRecoveryTransaction,
    network: topLevelNetwork ?? creationTransaction?.network,
  };
}

export function normalizePrepareTransactionsResponse(
  response: PrepareTransactionsResponseWire,
): PreparedTransactionsResult {
  const network = normalizeNetwork(response.network);
  const transactions = Array.isArray(response.transactions)
    ? response.transactions.map((transaction) =>
        normalizePreparedTransaction({
          ...transaction,
          network: transaction.network ?? response.network,
        }),
      )
    : [];
  const wallet = response.wallet
    ? {
        ...response.wallet,
        ...(network ? { network } : {}),
      }
    : undefined;

  return {
    ...(wallet ? { wallet } : {}),
    ...batchTransactions(transactions),
    network,
  };
}

/** A batch's transactions, plus the views of them by who must sign. */
export function batchTransactions(transactions: PreparedTransaction[]) {
  return {
    transactions,
    clientAuthorityTransactions: transactions.filter(
      (transaction) => transaction.signatureRequests.length > 0,
    ),
    feePayerOnlyTransactions: transactions.filter(
      (transaction) => transaction.signatureRequests.length === 0,
    ),
  };
}

export function normalizeSubmittedTransaction(
  response: SubmittedTransactionWire,
): SubmittedTransaction {
  if (!response.signature) {
    throw new Error('Sponsor response is missing signature');
  }

  return {
    requestId: readString(
      response.requestId ?? response.request_id,
      'requestId',
    ),
    signature: response.signature,
    spentByPaymaster: String(
      response.spentByPaymaster ?? response.spent_by_paymaster ?? '0',
    ),
  };
}

export function normalizeSwigUsdBalance(
  response: SwigUsdBalanceWire,
): SwigUsdBalance {
  return {
    swigConfigAddress: readString(
      response.swigConfigAddress ?? response.swig_config_address,
      'swigConfigAddress',
    ),
    walletAddress: readString(
      response.walletAddress ?? response.wallet_address,
      'walletAddress',
    ),
    usdValue: readNumber(response.usdValue ?? response.usd_value, 'usdValue'),
  };
}

export function normalizeSwigTokenBalances(
  response: ListSwigTokenBalancesWire,
): ListSwigTokenBalancesResult {
  return {
    swigConfigAddress: readString(
      response.swigConfigAddress ?? response.swig_config_address,
      'swigConfigAddress',
    ),
    walletAddress: readString(
      response.walletAddress ?? response.wallet_address,
      'walletAddress',
    ),
    balances: (response.balances ?? []).map(normalizeSwigTokenBalance),
    totalUsdValue: readNumber(
      response.totalUsdValue ?? response.total_usd_value,
      'totalUsdValue',
    ),
  };
}

export function normalizeSwigTokenTransactions(
  response: ListSwigTokenTransactionsWire,
): ListSwigTokenTransactionsResult {
  return {
    swigConfigAddress: readString(
      response.swigConfigAddress ?? response.swig_config_address,
      'swigConfigAddress',
    ),
    walletAddress: readString(
      response.walletAddress ?? response.wallet_address,
      'walletAddress',
    ),
    transactions: (response.transactions ?? []).map(
      normalizeSwigTokenTransaction,
    ),
  };
}

export function normalizeSwigRoles(
  response: ListSwigRolesWire,
): ListSwigRolesResult {
  return {
    swigConfigAddress: readString(
      response.swigConfigAddress ?? response.swig_config_address,
      'swigConfigAddress',
    ),
    walletAddress: readString(
      response.walletAddress ?? response.wallet_address,
      'walletAddress',
    ),
    roles: (response.roles ?? []).map(normalizeSwigRole),
  };
}

export function normalizeAuthorizationLocks(
  response: AuthorizationLocksWire,
): AuthorizationLocksResult {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Invalid authorization-lock response');
  }
  const locks = response.locks ?? [];
  if (!Array.isArray(locks)) {
    throw new Error('Invalid authorization-lock response');
  }
  return {
    locks: locks.map(normalizeAuthorizationLock),
    currentSlot: readUint64(
      response.currentSlot ?? response.current_slot,
      'currentSlot',
    ),
    nextLockId: readUint32(
      response.nextLockId ?? response.next_lock_id,
      'nextLockId',
    ),
  };
}

function normalizeAuthorizationLock(
  response: AuthorizationLockWire,
): AuthorizationLock {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Invalid authorization-lock response');
  }
  const mint = response.mint;
  if (
    mint !== undefined &&
    mint !== null &&
    (typeof mint !== 'string' || !mint)
  ) {
    throw new Error('Invalid authorization-lock response');
  }
  return {
    lockId: readUint32(response.lockId ?? response.lock_id, 'lockId'),
    roleId: readUint32(response.roleId ?? response.role_id, 'roleId'),
    assetAccount: readString(
      response.assetAccount ?? response.asset_account,
      'assetAccount',
    ),
    ...(mint ? { mint } : {}),
    amount: readUint64(response.amount, 'amount'),
    expirySlot: readUint64(
      response.expirySlot ?? response.expiry_slot,
      'expirySlot',
    ),
    active: readBoolean(response.active, 'active'),
  };
}

function normalizeSwigRole(
  response: NonNullable<ListSwigRolesWire['roles']>[number],
): SwigRole {
  return {
    roleId: readUint32(response.roleId ?? response.role_id, 'roleId'),
    authorityType: readNumber(
      response.authorityType ?? response.authority_type,
      'authorityType',
    ),
    authorityValue: readString(
      response.authorityValue ?? response.authority_value,
      'authorityValue',
    ),
    actions: (response.actions ?? []).map(normalizeSwigRoleAction),
  };
}

function normalizeSwigRoleAction(
  response: NonNullable<
    NonNullable<ListSwigRolesWire['roles']>[number]['actions']
  >[number],
): SwigRoleAction {
  return {
    actionIndex: readNumber(
      response.actionIndex ?? response.action_index,
      'actionIndex',
    ),
    actionCode: readNumber(
      response.actionCode ?? response.action_code,
      'actionCode',
    ),
    actionData: response.actionData ?? response.action_data ?? {},
  };
}

function normalizeSwigTokenBalance(
  response: SwigTokenBalanceWire,
): SwigTokenBalance {
  const assetKind = normalizeSwigAssetKind(
    response.assetKind ?? response.asset_kind,
  );
  return {
    mintAddress: readString(
      response.mintAddress ?? response.mint_address,
      'mintAddress',
    ),
    tokenProgram: readNumber(
      response.tokenProgram ?? response.token_program,
      'tokenProgram',
    ),
    tokenSymbol: readString(
      response.tokenSymbol ?? response.token_symbol ?? '',
      'tokenSymbol',
    ),
    tokenName: readString(
      response.tokenName ?? response.token_name ?? '',
      'tokenName',
    ),
    decimals: readNumber(response.decimals, 'decimals'),
    amountRaw: readString(
      response.amountRaw ?? response.amount_raw,
      'amountRaw',
    ),
    uiAmount: readNumber(response.uiAmount ?? response.ui_amount, 'uiAmount'),
    usdPrice: readNumber(response.usdPrice ?? response.usd_price, 'usdPrice'),
    usdValue: readNumber(response.usdValue ?? response.usd_value, 'usdValue'),
    ...(assetKind ? { assetKind } : {}),
  };
}

function normalizeSwigTokenTransaction(
  response: SwigTokenTransactionWire,
): SwigTokenTransaction {
  const blockTime = response.blockTime ?? response.block_time;
  const assetKind = normalizeSwigAssetKind(
    response.assetKind ?? response.asset_kind,
  );
  return {
    transactionSignature: readString(
      response.transactionSignature ?? response.transaction_signature,
      'transactionSignature',
    ),
    slot: readNumber(response.slot, 'slot'),
    ...(blockTime ? { blockTime } : {}),
    ownerAddress: readString(
      response.ownerAddress ?? response.owner_address,
      'ownerAddress',
    ),
    walletAddress: readString(
      response.walletAddress ?? response.wallet_address,
      'walletAddress',
    ),
    isSubaccount: readBoolean(
      response.isSubaccount ?? response.is_subaccount,
      'isSubaccount',
    ),
    tokenAccountAddress: readString(
      response.tokenAccountAddress ?? response.token_account_address,
      'tokenAccountAddress',
    ),
    mintAddress: readString(
      response.mintAddress ?? response.mint_address,
      'mintAddress',
    ),
    tokenProgram: readNumber(
      response.tokenProgram ?? response.token_program,
      'tokenProgram',
    ),
    direction: normalizeTokenTransactionDirection(response.direction),
    amountRaw: readString(
      response.amountRaw ?? response.amount_raw,
      'amountRaw',
    ),
    decimals: readNumber(response.decimals, 'decimals'),
    uiAmount: readNumber(response.uiAmount ?? response.ui_amount, 'uiAmount'),
    usdPrice: readNumber(response.usdPrice ?? response.usd_price, 'usdPrice'),
    usdValue: readNumber(response.usdValue ?? response.usd_value, 'usdValue'),
    tokenSymbol: readString(
      response.tokenSymbol ?? response.token_symbol ?? '',
      'tokenSymbol',
    ),
    tokenName: readString(
      response.tokenName ?? response.token_name ?? '',
      'tokenName',
    ),
    ...(assetKind ? { assetKind } : {}),
  };
}

function normalizeSwigAssetKind(
  assetKind?: SwigAssetKindWire,
): SwigAssetKind | undefined {
  switch (assetKind) {
    case undefined:
      return undefined;
    case 'unspecified':
    case 'ASSET_KIND_UNSPECIFIED':
    case 0:
      return 'unspecified';
    case 'token':
    case 'ASSET_KIND_TOKEN':
    case 1:
      return 'token';
    case 'native-sol':
    case 'ASSET_KIND_NATIVE_SOL':
    case 2:
      return 'native-sol';
    default:
      throw new Error('Wallet response has invalid assetKind');
  }
}

export function normalizeInstruction(
  instruction: SolanaInstructionInput,
): SolanaInstruction {
  return {
    programId: instruction.programId,
    accounts: instruction.accounts.map((account) => ({
      pubkey: account.pubkey,
      isSigner: account.isSigner ?? false,
      isWritable: account.isWritable ?? false,
    })),
    data:
      typeof instruction.data === 'string'
        ? instruction.data
        : bytesToBase64(instruction.data),
  };
}

export function normalizeAmount(amount: Amount): string {
  return amount.toString();
}

export function toProtoNetwork(network: Network): Exclude<NetworkWire, number> {
  switch (network) {
    case 'devnet':
      return 'NETWORK_DEVNET';
    case 'mainnet':
      return 'NETWORK_MAINNET';
  }
}

export function normalizeNetwork(network?: NetworkWire): Network | undefined {
  switch (network) {
    case 'devnet':
    case 'NETWORK_DEVNET':
    case 1:
      return 'devnet';
    case 'mainnet':
    case 'NETWORK_MAINNET':
    case 2:
      return 'mainnet';
    default:
      return undefined;
  }
}

export function normalizeTransactionEncoding(
  encoding?: TransactionEncodingWire,
): TransactionEncoding | undefined {
  switch (encoding) {
    case 'base64':
    case 'TRANSACTION_ENCODING_BASE64':
    case 1:
      return 'base64';
    default:
      return undefined;
  }
}

function normalizePreparedTransactionKind(
  kind?: PreparedTransactionKindWire,
): PreparedTransactionKind | undefined {
  switch (kind) {
    case 'create-swig-wallet':
    case 'PREPARED_TRANSACTION_KIND_CREATE_SWIG_WALLET':
    case 1:
      return 'create-swig-wallet';
    case 'add-authority':
    case 'PREPARED_TRANSACTION_KIND_ADD_AUTHORITY':
    case 2:
      return 'add-authority';
    case 'configure-recovery':
    case 'PREPARED_TRANSACTION_KIND_CONFIGURE_RECOVERY':
    case 3:
      return 'configure-recovery';
    case 'create-participant-set':
    case 'PREPARED_TRANSACTION_KIND_CREATE_PARTICIPANT_SET':
    case 4:
      return 'create-participant-set';
    case 'set-rent-claimer':
    case 'PREPARED_TRANSACTION_KIND_SET_RENT_CLAIMER':
    case 6:
      return 'set-rent-claimer';
    case 'add-authorization-lock':
    case 'PREPARED_TRANSACTION_KIND_ADD_AUTHORIZATION_LOCK':
    case 10:
      return 'add-authorization-lock';
    case 'remove-authorization-lock':
    case 'PREPARED_TRANSACTION_KIND_REMOVE_AUTHORIZATION_LOCK':
    case 11:
      return 'remove-authorization-lock';
    case 'x402-payment':
    case 'PREPARED_TRANSACTION_KIND_X402_PAYMENT':
    case 5:
      return 'x402-payment';
    case 'yield-deposit':
    case 'PREPARED_TRANSACTION_KIND_YIELD_DEPOSIT':
    case 7:
      return 'yield-deposit';
    case 'yield-exit':
    case 'PREPARED_TRANSACTION_KIND_YIELD_EXIT':
    case 8:
      return 'yield-exit';
    case 'yield-withdrawal':
    case 'PREPARED_TRANSACTION_KIND_YIELD_WITHDRAWAL':
    case 9:
      return 'yield-withdrawal';
    default:
      return undefined;
  }
}

function normalizeParticipantSetApprovalPlan(
  plan?: ParticipantSetApprovalPlanWire,
): ParticipantSetApprovalPlan | undefined {
  if (!plan) {
    return undefined;
  }

  const expirationSlot = plan.expirationSlot ?? plan.expiration_slot;
  if (
    typeof expirationSlot !== 'string' &&
    typeof expirationSlot !== 'number'
  ) {
    throw new Error('ParticipantSet approval plan is missing expirationSlot');
  }
  if (!Array.isArray(plan.members) || plan.members.length === 0) {
    throw new Error('ParticipantSet approval plan is missing members');
  }

  return {
    type: 'participantSet',
    participantSetAddress: readString(
      plan.participantSetAddress ?? plan.participant_set_address,
      'participantSetAddress',
    ),
    roleId: readNumber(plan.roleId ?? plan.role_id, 'roleId'),
    expirationSlot: String(expirationSlot),
    nonce: readNumber(plan.nonce, 'nonce'),
    transactionDigest: readString(
      plan.transactionDigest ?? plan.transaction_digest,
      'transactionDigest',
    ),
    compilationEnvelope: readString(
      plan.compilationEnvelope ?? plan.compilation_envelope,
      'compilationEnvelope',
    ),
    threshold: readNumber(plan.threshold, 'threshold'),
    members: plan.members.map(normalizeParticipantApprovalRequest),
  };
}

function normalizeParticipantApprovalRequest(
  request: ParticipantApprovalRequestWire,
): ParticipantApprovalRequest {
  return {
    memberIndex: readNumber(
      request.memberIndex ?? request.member_index,
      'memberIndex',
    ),
    authority: normalizeParticipantSetMember(request.authority),
    challenge: readString(request.challenge, 'challenge'),
  };
}

function normalizeParticipantSetMember(
  authority?: ParticipantSetMemberWire,
): ParticipantSetMember {
  if (!authority || typeof authority !== 'object') {
    throw new Error('ParticipantSet approval request is missing authority');
  }

  const variants = [
    ['ed25519', authority.ed25519],
    ['secp256k1', authority.secp256k1],
    ['secp256r1', authority.secp256r1],
  ] as const;
  const selected = variants.filter(([, value]) => value !== undefined);
  const selectedAuthority = selected[0];
  if (selected.length !== 1 || !selectedAuthority) {
    throw new Error('ParticipantSet approval request has invalid authority');
  }

  const [scheme, value] = selectedAuthority;
  const publicKey = readString(
    value?.publicKey ?? value?.public_key,
    'authority.publicKey',
  );
  switch (scheme) {
    case 'ed25519':
      return { ed25519: { publicKey } };
    case 'secp256k1':
      return { secp256k1: { publicKey } };
    case 'secp256r1':
      return { secp256r1: { publicKey } };
  }
}

function normalizeTokenTransactionDirection(
  direction?: SwigTokenTransactionDirectionWire,
): SwigTokenTransactionDirection {
  switch (direction) {
    case 'inflow':
    case 'SWIG_TOKEN_TRANSACTION_DIRECTION_INFLOW':
    case 1:
      return 'inflow';
    case 'outflow':
    case 'SWIG_TOKEN_TRANSACTION_DIRECTION_OUTFLOW':
    case 2:
      return 'outflow';
    default:
      throw new Error('Token transaction response has invalid direction');
  }
}

function readString(value: unknown, field: string): string {
  if (typeof value === 'string') {
    return value;
  }
  throw new Error(`Response is missing ${field}`);
}

function readNumber(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  throw new Error(`Response is missing ${field}`);
}

function readUint32(value: unknown, field: string): number {
  const parsed = readNumber(value, field);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff) {
    return parsed;
  }
  throw new Error(`Response is missing ${field}`);
}

/** uint64 arrives as a ProtoJSON decimal string; keep it a string. */
function readUint64(value: unknown, field: string): string {
  if (
    typeof value === 'string' &&
    /^\d+$/.test(value) &&
    BigInt(value) <= 0xffffffffffffffffn
  ) {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  throw new Error(`Response is missing ${field}`);
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  throw new Error(`Response is missing ${field}`);
}

function normalizeSignatureRequests(
  requests?: ClientSignatureRequestWire[],
): ClientSignatureRequest[] {
  if (!requests) {
    return [];
  }

  return requests.map((request) => {
    const messageHash = request.messageHash ?? request.message_hash;
    const scheme = normalizeAuthoritySignatureScheme(request.scheme);

    if (
      !scheme ||
      !request.signer ||
      !messageHash ||
      request.slot === undefined ||
      request.counter === undefined
    ) {
      throw new Error('Prepared transaction has invalid signature request');
    }

    return {
      scheme,
      signer: request.signer,
      messageHash,
      slot:
        typeof request.slot === 'string'
          ? Number.parseInt(request.slot, 10)
          : request.slot,
      counter: request.counter,
    };
  });
}

function normalizeAuthoritySignatureScheme(
  scheme: ClientSignatureRequestWire['scheme'],
): ClientSignatureRequest['scheme'] | undefined {
  switch (scheme) {
    case 'secp256r1':
    case 'AUTHORITY_SIGNATURE_SCHEME_SECP256R1':
    case 1:
      return 'secp256r1';
    case 'secp256k1':
    case 'AUTHORITY_SIGNATURE_SCHEME_SECP256K1':
    case 2:
      return 'secp256k1';
    default:
      return undefined;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isPublicKey(value: string): boolean {
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}
