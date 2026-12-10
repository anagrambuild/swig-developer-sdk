# @swig-wallet/developer-sdk

API-key SDK for preparing Swig wallet operations on a server, with a separate
entrypoint for application-owned signing.

- Version: `0.12.0`
- Source: <https://github.com/anagrambuild/swig-developer-sdk>
- Default API base URL: `https://api.onswig.com`

```bash
bun add @swig-wallet/developer-sdk
```

## How it works

The SDK is prepare-first:

1. Your server creates a `SwigClient` with an API key.
2. Your server prepares a wallet operation and receives one or more unsigned
   transactions.
3. Your application obtains every required transaction-level and embedded
   signature.
4. Your app submits the transactions in order, directly or through Swig's
   paymaster sponsorship.

The API key never leaves your server. The `/signers` entrypoint accepts no API
key and does not call Swig's hosted API.

## Entrypoints

| Import path                          | Use it for                                        |
| ------------------------------------ | ------------------------------------------------- |
| `@swig-wallet/developer-sdk`         | `SwigClient` and shared types                     |
| `@swig-wallet/developer-sdk/signers` | application-owned transaction signing helpers     |
| `@swig-wallet/developer-sdk/core`    | `DEFAULT_BACKEND_URL` and `SwigDeveloperSdkError` |

## Create a server client

Create an API key from the [Swig dashboard](https://dashboard.onswig.com), and
keep it in server-side configuration.

```typescript
import { SwigClient } from '@swig-wallet/developer-sdk';

const swig = new SwigClient({
  apiKey: process.env.SWIG_API_KEY!,
  network: 'mainnet',
});
```

Requests authenticate with `Authorization: Bearer <api-key>`. Override the base
URL when you target a non-production deployment:

```typescript
const swig = new SwigClient({
  apiKey: process.env.SWIG_API_KEY!,
  baseUrl: 'http://localhost:8080',
  network: 'devnet',
  retryOptions: { maxRetries: 3, retryDelay: 1000, backoffMultiplier: 2 },
});
```

### Retry behavior

- `GET` requests use the configured retry policy.
- `POST` requests do **not** retry by default, because replaying a preparation
  or submission request can duplicate work.
- Sponsorship `POST` requests retry only when you pass an `idempotencyKey`. A
  matching retry returns the original paymaster response.
- Ramp order creation retries because its required `requestId` makes replay
  safe. Transfer preparation and submission do not retry automatically.
- DEX transaction and position lists retry like `GET`s; they only read.
- `4xx` responses throw immediately as `SwigDeveloperSdkError`; `5xx` and
  network failures are what the retry policy covers.

## Create a wallet

```typescript
const created = await swig.wallets.create({
  feePayer,
  initialUser: {
    ed25519: { publicKey: userPublicKey },
  },
});

return {
  wallet: created.wallet,
  transactions: created.transactions,
  transactionsToSign: created.clientAuthorityTransactions,
};
```

Pass `secp256r1` for a passkey initial user or `secp256k1` for an EVM key:

```typescript
const created = await swig.wallets.create({
  feePayer,
  initialUser: {
    secp256r1: { publicKey: passkeyPublicKey },
  },
});
```

If `policyId` is omitted, the backend creates the wallet from the inline
`initialUser`. If `policyId` is provided, the SDK also reads the policy so it
can return policy-derived metadata alongside the transactions.

The response splits the prepared transactions so your app knows what to do
next:

| Field                         | What to do                                                   |
| ----------------------------- | ------------------------------------------------------------ |
| `wallet`                      | `swigConfigAddress`, `walletAddress`, and resolved `network` |
| `transactions`                | submit in this exact order                                   |
| `clientAuthorityTransactions` | get a client authority signature first                       |
| `feePayerOnlyTransactions`    | send or sponsor without a client authority signature         |
| `creationTransaction`         | the create transaction itself                                |

Check `signatureRequests` for embedded authority signatures and the serialized
transaction for required native Ed25519 signers.

## Attach to an existing wallet

```typescript
const wallet = swig.wallets.use({
  swigConfigAddress,
  walletAddress,
  requesterAuthority: {
    ed25519: { publicKey: userPublicKey },
  },
});
```

`swig.wallets.use` also accepts a bare `swigConfigAddress` string plus options,
and `swig.wallets.fromIdpSession(session)` builds the same handle from an IdP
session.

### Configure and use a ParticipantSet

Create the set, submit its prepared creation transaction, then attach it to one
Swig role with the permissions your application chooses:

```typescript
const createdSet = await swig.participantSets.create({
  swigConfigAddress,
  feePayer,
  threshold: 2,
  members: [
    { ed25519: { publicKey: recoveryPublicKey } },
    { secp256r1: { publicKey: clientPublicKey } },
    { secp256k1: { publicKey: serverPublicKey } },
  ],
});

const wallet = swig.wallets.use(swigConfigAddress, {
  requesterAuthority,
});
const addRole = await wallet.roles.add({
  feePayer,
  authority: {
    participantSet: { address: createdSet.participantSetAddress },
  },
  actions: [
    { type: 'solLimit', amount: 1_000_000n },
    { type: 'program', programId },
  ],
});
```

After those transactions land, use the set as the requester for a transaction
preparation route:

```typescript
const participantWallet = swig.wallets.use(swigConfigAddress, {
  requesterAuthority: {
    participantSet: { address: createdSet.participantSetAddress },
  },
});
const prepared = await participantWallet.transfer.sol({
  feePayer,
  destination,
  amount: 1_000_000n,
});

const compiled = await swig.transactions.compileParticipantSetApprovals({
  preparedTransaction: prepared,
  approvals,
});
```

Each member approval signs the challenge returned for that member and the plan
uses one shared nonce. Compilation validates the plan through the API and
returns `compiled.transaction`, an RPC-simulated unsigned transaction.
Sponsorship or submission remains a separate explicit call.

### Prepare a SOL transfer

```typescript
const preparedTransfer = await wallet.transfer.sol({
  feePayer,
  destination,
  amount: 1_000_000n,
});
```

### Prepare a token transfer

Token transfers are owner-based. The backend derives the token program, source
ATA, destination ATA, and any destination ATA creation.

```typescript
const preparedTokenTransfer = await wallet.transfer.token({
  feePayer,
  mint,
  destinationOwner,
  amount: 10_000n,
});
```

`wallet.transfer.splToken` is an alias, and calling `wallet.transfer(args)`
directly routes to the SOL or token endpoint based on whether `mint` is set.

### Prepare an x402 payment

Pass the resource provider's `402 Payment Required` response directly to the
wallet. When `acceptedIndex` is omitted, Swig selects the first eligible exact
Solana requirement and returns its original array index.

```typescript
import { SwigClient } from '@swig-wallet/developer-sdk';
import {
  createX402Payment,
  signPreparedTransaction,
} from '@swig-wallet/developer-sdk/signers';

const swig = new SwigClient({
  apiKey: process.env.SWIG_API_KEY!,
  network: 'devnet',
});
const wallet = swig.wallets.use({
  swigConfigAddress,
  walletAddress,
  requesterAuthority: {
    ed25519: {
      publicKey: userPublicKey,
    },
  },
});

const challenge = await fetch(resourceUrl);
const prepared = await wallet.x402.prepareFromResponse(challenge);
const signed = await signPreparedTransaction(prepared.preparedTransaction, {
  signTransaction,
});
const payment = createX402Payment(prepared, signed);

const paidResponse = await fetch(resourceUrl, {
  headers: payment.paymentSignatureHeaders,
});
```

To select a specific offer, pass its index from the original `accepts` array:

```typescript
const prepared = await wallet.x402.prepareFromResponse(challenge, {
  acceptedIndex,
});
```

Use `signPreparedTransaction` for Ed25519 authorities. For
Secp256r1/passkey authorities, use `signPreparedSwigTransaction` to fulfill
the prepared transaction's signature requests.

See the [complete runnable x402 example](https://github.com/anagrambuild/swig-developer-sdk/tree/main/typescript/examples/x402).

### Prepare a Jupiter swap

```typescript
const preparedSwap = await wallet.swap.jupiter({
  feePayer,
  inputMint: 'So11111111111111111111111111111111111111112',
  outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  amount: 10_000n,
  slippageBps: 100,
  destinationAccount,
  wrapAndUnwrapSol: true,
});
```

`destinationAccount` is the recipient owner. The backend derives the output
token ATA for SPL outputs, or the native destination for unwrapped SOL.

### Prepare grouped operations

Use `wallet.prepare` when several operations should be built into one
backend-shaped plan. The backend decides the final instruction layout and
derives token accounts for token transfers.

```typescript
const prepared = await wallet.prepare({
  feePayer,
  operations: [
    { type: 'transferSol', destination, amount: 1_000_000n },
    { type: 'transferToken', mint, destinationOwner, amount: 10_000n },
  ],
});

return {
  wallet: prepared.wallet,
  transactions: prepared.transactions,
  clientAuthorityTransactions: prepared.clientAuthorityTransactions,
  feePayerOnlyTransactions: prepared.feePayerOnlyTransactions,
};
```

### Build a custom transaction

Use `wallet.buildTransaction` when your application supplies raw Solana
instructions. The backend wraps them in the Swig signing flow and returns an
unsigned transaction; signing and submission stay in your app.

```typescript
const prepared = await wallet.buildTransaction({
  feePayer,
  instructions: [
    {
      programId,
      accounts: [{ pubkey: destination, isWritable: true }],
      data: instructionData,
    },
  ],
  addressLookupTableAccounts,
});
```

## Read wallet state

All wallet reads are API-key `GET` requests and follow the retry policy.

```typescript
const usd = await wallet.getUsdBalance();
// usd.swigConfigAddress, usd.walletAddress, usd.usdValue

const tokens = await wallet.listTokenBalances();
// tokens.balances[].mintAddress, assetKind, uiAmount, usdValue

const activity = await wallet.listTokenTransactions({ limit: 25 });
// activity.transactions[].transactionSignature, direction, assetKind, uiAmount
```

### Check the rent claimer

```typescript
const rentClaimer = await wallet.getRentClaimer({ network: 'mainnet' });
// A recipient public key string, or null when unset.
```

The backend fetches finalized V2 Swig state. A missing, malformed, unsupported,
or unavailable account produces an error, not `null`. The network may also be
inherited from the wallet or client. This read needs no requester authority.

### Prepare the rent-claimer setter

```typescript
const prepared = await wallet.setRentClaimer({
  network: 'mainnet',
  feePayer,
  rentClaimer: rentRecipientPublicKey,
  requesterAuthority: { ed25519: { publicKey: requesterPublicKey } },
});
```

Use your fee payer, recipient, and requester public keys. The requester must
match a direct Ed25519 role with `All` or `CloseSwigAuthority`;
`ManageAuthority` alone is insufficient. An existing recipient is rejected,
including one equal to the requested recipient. The zero public key, config
PDA, and wallet-address PDA are invalid destinations.

The backend builds the unsigned transaction, returned with kind
`set-rent-claimer`. Your application signs with both the requester and fee
payer, or one signature when they are the same key. `signatureRequests` is
empty because these are native Ed25519 signatures. The POST is not retried
automatically. After submission, wait for finality and reread the recipient
before relying on it for sponsorship decisions.

These methods require the backend rent-claimer routes. Python support is
pending. See the [rent-claimer guide](https://build.onswig.com/developer-sdk/rent-claimers)
for separate, complete server examples.

### Authorization locks

An authorization lock works like a card authorization hold on part of the
wallet's SOL or token balance, until an expiry slot:

- While it is active, every other role (including `All` and the owner) can
  spend only the balance minus the active locks it does not hold.
- The holding role can spend its locked funds. Each spend from the locked
  account captures the hold: the program lowers the holder's lock `amount` by
  the net outflow, oldest lock first.
- Creating a lock charges no spend limit; the holder's normal limits are
  charged when it spends. A limited holder's SignV2 fails if its remaining
  active locks would exceed what its limits still allow.
- A lock is active while it is unexpired and its `amount` is above zero. A
  fully captured lock stays stored with `amount` `"0"` and `active: false`.

The creating role can remove its lock at any time, which voids whatever is
left of it. Once a lock is inactive (expired or fully captured), a role with
`All`, `AllButManageAuthority`, `ManageAuthority`, or
`ManageAuthorizationLocks` can prune it too.

```typescript
const locks = await wallet.getAuthorizationLocks({ includeExpired: true });
// locks.locks[].lockId, roleId, assetAccount, mint, amount, expirySlot, active
// locks.currentSlot, locks.nextLockId
```

The backend reads live chain state. `mint` is absent for native SOL. `amount`
is what remains of the hold after captures. `amount`, `expirySlot`, and
`currentSlot` are decimal strings, so values above 2^53 survive. Inactive
locks (expired or fully captured) are returned only with `includeExpired`.

```typescript
const prepared = await wallet.addAuthorizationLock({
  feePayer,
  mint: usdcMint, // omit for native SOL
  amount: 25_000_000n, // token base units, or lamports for SOL
  durationSlots: 9_000, // or expirySlot, never both
});

const released = await wallet.removeAuthorizationLock({ feePayer, lockId: 0 });
```

`amount` must be positive, and number inputs must be safe integers; use a
`bigint` or decimal string for larger values. Pass exactly one of `expirySlot`
or `durationSlots`. A `mint`, when given, must be a base58 public key. The
requester's role needs `ManageAuthorizationLocks`, whose `max_duration_slots`
caps the lock's duration. The program enforces every lock rule; the SDK only
prepares transactions and reads state.

`requesterAuthority` may be:

- `ed25519`: a direct Ed25519 role key, or the session key of any session
  role (Ed25519, Secp256k1, Secp256r1, or ProgramExec session). It signs the
  transaction like any Ed25519 signer, and `signatureRequests` is empty.
- `secp256k1` or `secp256r1`: a direct role key. The response carries a
  signature request, which `signPreparedSwigTransaction` fulfills the same way
  it does for other routes. For secp256k1, the signer receives the
  64-character hex of `messageHash` (for example through `personal_sign` with
  `createSecp256k1EvmSigningFn`), and its signature goes into the lock
  instruction's authority payload. The backend already places the EIP-191
  prefix after the signature, and the SDK writes the signer's prefix there
  once, so the bytes stay the same. For secp256r1, the signature goes into the
  precompile instruction just before the lock.
- `participantSet` (optionally with `roleId`): a ProgramExec role bound to the
  set. The response carries `participantSetApprovalPlan`; collect member
  approvals and call `swig.transactions.compileParticipantSetApprovals`, as in
  [Configure and use a ParticipantSet](#configure-and-use-a-participantset).

`programExecProof` requesters are rejected before any request is sent.

```typescript
import { signPreparedSwigTransaction } from '@swig-wallet/developer-sdk/signers';

const prepared = await wallet.addAuthorizationLock({
  feePayer,
  amount: 1_000_000_000n,
  expirySlot,
  requesterAuthority: { secp256k1: { publicKey: evmPublicKey } },
});
const signed = await signPreparedSwigTransaction(prepared, {
  secp256k1: evmSigningFn, // or secp256r1: passkeySigningFn
});
```

Both setters return an unsigned prepared transaction with kind
`add-authorization-lock` or `remove-authorization-lock`. Fulfill any signature
requests or compile ParticipantSet approvals, sign with the fee payer (and the
Ed25519 requester, if that is the requester), then submit it. The POSTs are not retried automatically.

### Roles

`wallet.listRoles()` returns the on-chain roles attached to the Swig, which is
how you inspect who currently holds authority and what each authority may do.

```typescript
const { swigConfigAddress, walletAddress, roles } = await wallet.listRoles();

for (const role of roles) {
  console.log(role.roleId, role.authorityType, role.authorityValue);
  for (const action of role.actions) {
    console.log(action.actionIndex, action.actionCode, action.actionData);
  }
}
```

`authorityValue` is the authority's public key material and `authorityType` is
the protocol authority type discriminant. `actionData` is the raw per-action
payload, so read it against the protocol's action definitions rather than
assuming a fixed shape.

Policy metadata is a separate read:

```typescript
const policy = await swig.wallets.getPolicy(policyId);
```

## Oracle USD limits

A role can hold a USD budget that covers SOL and every token: `oracleLimit` for a
one-time budget, or `oracleRecurringLimit` for one that refills after `window`
slots. Amounts are micro-USD (1 USD is 1,000,000); `usdToMicroUsd` converts exact
decimal strings. The organization needs a Pro, Ultra or Enterprise plan, and its
Developer Account needs a registered developer signer (set in the dashboard).

Oracle-limited roles spend on devnet through SOL and token transfers, `prepare`
batches and custom transactions. Swaps, x402 payments and Yield refuse them for
now with `ORACLE_LIMIT_OPERATION_UNSUPPORTED`.

```typescript
import { usdToMicroUsd } from '@swig-wallet/developer-sdk';

await wallet.roles.add({
  feePayer,
  authority: { ed25519: { publicKey: agentPublicKey } },
  actions: [
    { type: 'programAll' },
    {
      type: 'oracleRecurringLimit',
      recurringAmount: usdToMicroUsd('50'),
      window: 216_000n,
    },
  ],
});
```

### Spend from an oracle-limited role

Spending uses the same calls as any other role. When the role has an oracle limit,
the backend adds the Developer Account and developer signer to the Swig
instruction and returns `oracleQuoteRequirement`; the SDK then fetches a signed
USD price quote and attaches it before returning. A quote is accepted for 16
slots, so sign and submit right away.

```typescript
const agentWallet = swig.wallets.use(swigConfigAddress, {
  requesterAuthority: { ed25519: { publicKey: agentPublicKey } },
});
const prepared = await agentWallet.transfer.sol({
  feePayer: paymasterAddress,
  destination,
  amount: 10_000_000n,
});
// prepared.oracleQuote.slot, prepared.oracleQuote.expiresAfterSlot
```

The developer signer signs the transaction too. When it is the project's
paymaster and the paymaster pays the fee, `swig.transactions.sponsor` signs for
both. Send these through `sponsor`: `sponsorBundle` refuses a transaction that
names the paymaster anywhere but its tip. When the developer signer is your own
key, sign with it as well as the role's key
(`prepared.oracleQuoteRequirement.developerSigner` names it).

`oracleQuoteCharge(prepared.oracleQuote, mint, amount)` gives the micro-USD the
spend will be charged. Transfers and `prepare` refuse a mint the quote does not
price with `ORACLE_MINT_NOT_QUOTED` before anything is signed.

### Sign slowly, quote late

For signing that waits on a person, such as a passkey prompt, prepare with
`oracleQuote: 'defer'`, sign, and refresh the quote just before submitting. A
passkey signature lives in the secp256r1 instruction and stays valid when the
quote is attached. Ed25519 signatures, such as the fee payer's or your developer
signer's, go on after the refresh: the quote is part of the message they sign,
and `refreshQuote` refuses a signed transaction with `ORACLE_TRANSACTION_SIGNED`.

```typescript
const prepared = await wallet.transfer.sol({
  feePayer,
  destination,
  amount,
  oracleQuote: 'defer',
});
const signed = await signPreparedSwigTransaction(prepared, { secp256r1 });
const quoted = await swig.oracle.refreshQuote({
  ...prepared,
  transaction: signed.transaction,
});
```

`swig.oracle.getQuote` and `attachOracleQuote` are exported for custom flows.

[examples/oracle-limit/agent.ts](examples/oracle-limit/agent.ts) grants an agent
key a daily budget, spends from it and reads what is left.

### Read the remaining budget

```typescript
import {
  microUsdToUsd,
  remainingOracleBudget,
} from '@swig-wallet/developer-sdk';

const { roles } = await wallet.listRoles();
const budget = remainingOracleBudget(roles[1], currentSlot);
if (budget.status === 'limited') {
  console.log(`$${microUsdToUsd(budget.remainingMicroUsd)} left`);
}
```

Roles with `all` or `allButManageAuthority` report `notEnforced`: the program
does not check their oracle limit.

### Oracle errors

| Code                                                                                                                                                                  | Meaning                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEVELOPER_ACCOUNT_MISSING`, `DEVELOPER_TIER_INSUFFICIENT`, `DEVELOPER_ACCOUNT_EXPIRED`, `DEVELOPER_SIGNER_UNSET`                                                     | The organization's Developer Account is not ready, so the prepare call is refused                                                                     |
| `ORACLE_LIMIT_MAINNET_UNSUPPORTED`, `ORACLE_LIMIT_PARTICIPANT_SET_UNSUPPORTED`, `ORACLE_LIMIT_OPERATION_UNSUPPORTED`                                                  | The spend cannot use an oracle limit yet: mainnet, a ParticipantSet role, or a swap, x402 payment or Yield transaction                                |
| `ORACLE_PLAN_REQUIRED`, `ORACLE_QUOTE_NOT_AVAILABLE`, `ORACLE_QUOTE_INVALID_REQUEST`, `ORACLE_QUOTE_UNAVAILABLE`, `ORACLE_QUOTE_RATE_LIMITED`, `ORACLE_QUOTE_INVALID` | The quote service refused, failed or returned a quote the program would not accept; `error.details.prepared` keeps the transaction for `refreshQuote` |
| `ORACLE_MINT_NOT_QUOTED`, `ORACLE_TRANSACTION_TOO_LARGE`                                                                                                              | The quoted transaction cannot succeed                                                                                                                 |
| `ORACLE_TRANSACTION_SIGNED`, `ORACLE_SIGN_V2_MISSING`                                                                                                                 | `refreshQuote` and `attachOracleQuote` take an unsigned transaction with a Swig SignV2                                                                |

When a submitted transaction fails, pass it with the `err` that RPC reports for it
(from `getSignatureStatuses`, `confirmTransaction` or `simulateTransaction`) to
`decodeSwigOracleFailure(transaction, err)`. It explains the program's oracle
errors, such as `ORACLE_QUOTE_STALE` (refresh, sign and resend) and
`ORACLE_LIMIT_EXCEEDED`, and returns `undefined` for anything else.

## DEX history and positions

`swig.dex` reads the DEX activity the backend indexed for a Swig your API key's
organization owns. The two lists are API-key `POST`s that carry their filters
in the body, and `get` is an API-key `GET`. All three only read, follow the
retry policy, and never call Solana themselves.

```typescript
const filters: ListDexTransactionsArgs = {
  swigConfigAddress,
  network: 'mainnet',
  startSlot: 357_000_000,
  endSlot: 358_000_000,
  protocol: 'raydium-clmm',
  actionType: 'swap',
  swigVaultAddress,
};

const page = await swig.dex.transactions.list({ ...filters, pageSize: 25 });

for (const transaction of page.transactions) {
  for (const { action, protocol } of transaction.actions) {
    if (action.type === 'swap') {
      console.log(protocol, action.input.amountRaw, action.output.amountRaw);
    }
  }
}

if (page.nextCursor) {
  const next = await swig.dex.transactions.list({
    ...filters,
    cursor: page.nextCursor,
  });
}

const transaction = await swig.dex.transactions.get({
  swigConfigAddress,
  network: 'mainnet',
  transactionSignature,
});
```

Transactions come newest first. Every filter is optional, and filters combine
with AND. `startSlot` and `endSlot` are inclusive, and `protocol`,
`actionType` and `swigVaultAddress` must all match the same action. A matching
transaction still carries every DEX action the Swig executed in it.
`pageSize` defaults to 25 and the backend caps it at 100. `nextCursor` is the
last transaction of the page and is absent on the last page; pass it back as
`cursor` with the same filters. Positions page the same way.

```typescript
const positions = await swig.dex.positions.list({
  swigConfigAddress,
  network: 'mainnet',
  positionStatus: 'open',
});

for (const position of positions.positions) {
  if (position.status === 'open') {
    console.log(position.dexPoolAddress, position.state.liquidityRaw);
  }
}
```

A position is the latest known on-chain state of a position held by the Swig's
vault or any of its sub-accounts, enabled or not; `closed` means the position
account no longer exists, and `updatedSlot` is the slot of the read the state
came from. Positions take `positionStatus`, `protocol` and `swigVaultAddress`
filters, each applied to the position. Latest state is currently recorded for
Raydium CLMM positions only.

Read the amounts as the venue saw them:

- `amountRaw` is a decimal integer string, signed for the action's
  `protocolActorAddress`: negative amounts left its accounts.
- `protocolActorAddress` is the Swig vault on a direct call, and the router's
  account when an aggregator such as Jupiter routed the trade. A routed swap is
  one action per venue hop, not the wallet's net trade.
- Only transactions the index interpreted are listed. One it could not
  interpret, or has not processed yet, is omitted, and `get` answers 404 for
  it.

## Yield

`swig.yield` earns on an existing Swig wallet. Native Solana staking to a
validator on the Swig allowlist is the first yield method. Every call is scoped
to one wallet config; prepare calls return an unsigned `PreparedTransaction`
that you authorize, sign, and submit exactly like a transfer.

| Client method              | Route                                                    |
| -------------------------- | -------------------------------------------------------- |
| `swig.yield.prepareRole`   | `POST /api/yield/{swig_config_address}/role/prepare`     |
| `swig.yield.deposit`       | `POST /api/yield/{swig_config_address}/deposit/prepare`  |
| `swig.yield.exit`          | `POST /api/yield/{swig_config_address}/exit/prepare`     |
| `swig.yield.withdraw`      | `POST /api/yield/{swig_config_address}/withdraw/prepare` |
| `swig.yield.listOptions`   | `GET /api/yield/{swig_config_address}/options`           |
| `swig.yield.estimate`      | `GET /api/yield/{swig_config_address}/estimate`          |
| `swig.yield.listPositions` | `GET /api/yield/{swig_config_address}/positions`         |
| `swig.yield.getSummary`    | `GET /api/yield/{swig_config_address}/summary`           |
| `swig.yield.listRewards`   | `GET /api/yield/{swig_config_address}/rewards`           |

Bind a wallet once with `forWallet` to drop the repeated fields:

```ts
const yieldClient = swig.yield.forWallet({
  swigConfigAddress: wallet.swigConfigAddress,
  network: 'mainnet',
});
const options = await yieldClient.listOptions();
const validator = options.find((option) => option.acceptsDeposits)!;
// validator.rate?.estimatedNetAprBps: 600 = 6% APR after commission
```

### Prepare a role that can stake

A role needs the Stake and System programs, a SOL allowance to fund deposits,
and stake allowance to exit and withdraw. `prepareRole` reuses the lowest
sufficient role, or prepares an AddRole transaction that creates one with
exactly `Program(System)`, `Program(Stake)`, `SolLimit(maxDeposit)` and
`StakeAll` — never `All` or `ManageAuthority`.

```ts
const role = await yieldClient.prepareRole({
  feePayer: paymaster.address,
  yieldAuthority: { ed25519: { publicKey: agentKey } },
  validatorVoteAddress: validator.voteAddress,
  maxDeposit: 10_000_000_000n,
  // Needed only to create a role: an existing role with All or ManageAuthority.
  roleManagerAuthority: { ed25519: { publicKey: adminKey } },
});
if (role.type === 'create') {
  // Sign with the role manager and fee payer, submit, and wait for confirmation,
  // then call prepareRole again (without roleId) to resolve the new role ID.
}
```

### Deposit, exit, and withdraw

```ts
const deposit = await yieldClient.deposit({
  feePayer: paymaster.address,
  requesterAuthority: { ed25519: { publicKey: agentKey } },
  amount: 5_000_000_000n, // principal, excluding rent and fees
  validatorVoteAddress: validator.voteAddress,
  positionSeed: 'deposit-2026-10-22', // reuse on retry; ALREADY_EXISTS if used
});
// deposit.positionAddress, deposit.rentLamports (funded by the fee payer)

const exit = await yieldClient.exit({
  feePayer: paymaster.address,
  requesterAuthority: { ed25519: { publicKey: agentKey } },
  positionAddress: deposit.positionAddress,
  amount: 'all', // or { lamports: 2_000_000_000n, positionSeed: 'exit-1' }
});

// After cooldown (about one epoch), the position is inactive:
const withdrawal = await yieldClient.withdraw({
  feePayer: paymaster.address,
  requesterAuthority: { ed25519: { publicKey: agentKey } },
  positionAddress: exit.exitingPositionAddress,
});
```

Each returns `{ transaction, ... }`; sign `transaction` with
`signPreparedTransaction` (and passkey or participant-set flows as usual), then
submit or sponsor it. Partial exits split a fully active position into a new
account and require both parts to meet the network minimum delegation.
Withdrawals currently return the position balance above its rent reserve; the
reserve stays in the position until the Swig program supports closing stake
accounts through SignV2.

### Read positions, rewards, and estimates

```ts
const { positions, nextPageToken, lastUpdatedAt } =
  await yieldClient.listPositions({ pageSize: 50 });
const summary = await yieldClient.getSummary();
const rewards = await yieldClient.listRewards();
const projection = await yieldClient.estimate({
  validatorVoteAddress: validator.voteAddress,
  principal: 5_000_000_000n,
  horizonDays: 365,
});
```

Positions and rewards come from the Swig index; amounts are lamport strings and
timestamps are RFC 3339 strings. Pages default to 50 entries (maximum 200) and
page tokens only work for the wallet and network that issued them. Estimates are
`principal × net APR × days / 365`, rounded down, with no compounding.

Errors follow the API: `INVALID_ARGUMENT` (bad input or unsupported validator),
`NOT_FOUND` (wallet not in your organization), `PERMISSION_DENIED` (role cannot
perform the operation), `FAILED_PRECONDITION` (funds, position state, or
lockup), `ALREADY_EXISTS` (position seed in use), and `UNAVAILABLE` (RPC, rate
source, or index outage).

## Fiat ramps

`swig.ramp` covers both directions. Direction is carried by the `buy` or `sell`
order you pass, so there is no separate on-ramp or off-ramp client.
`getOptions`, `getQuotes`, and `createOrder` require a `configurationId` and an
`environment` of `'sandbox'` or `'production'`. `getOrder`, `prepareTransfer`,
and `submitTransfer` use the stored order and require neither field.

Amounts are integers in the smallest unit the thing has — `minorUnits` for fiat
(cents for USD, whole yen for JPY) and `baseUnits` for crypto. They cross the
wire as decimal strings, so a value above 2^53 survives; pass a `bigint`, a
decimal `string`, or a safe integer `number`, and read a `string` back. Unsafe,
fractional, negative, and out-of-range numbers are rejected before a request is
sent. Crypto is a `CryptoAsset` of `{ type: 'sol' }` or
`{ type: 'token', mint }`.

| Client method               | Route                                                      |
| --------------------------- | ---------------------------------------------------------- |
| `swig.ramp.getOptions`      | `GET /wallet/api/ramp/options`                             |
| `swig.ramp.getQuotes`       | `POST /wallet/api/ramp/quotes`                             |
| `swig.ramp.createOrder`     | `POST /wallet/api/ramp/orders`                             |
| `swig.ramp.getOrder`        | `GET /wallet/api/ramp/orders/{order_id}`                   |
| `swig.ramp.prepareTransfer` | `POST /wallet/api/ramp/orders/{order_id}/transfer/prepare` |
| `swig.ramp.submitTransfer`  | `POST /wallet/api/ramp/orders/{order_id}/transfer/submit`  |

### Options and quotes

Read the options first, so currency, payment-method, and asset values come from
the API rather than a hardcoded list. `AssetOption.decimals` and
`FiatCurrencyOption.exponent` are the scales you need to build a valid amount.

```typescript
const options = await swig.ramp.getOptions({
  configurationId,
  environment: 'sandbox',
  direction: 'buy',
  countryCode: 'US',
});

const quotes = await swig.ramp.getQuotes({
  configurationId,
  environment: 'sandbox',
  location: { countryCode: 'US' },
  order: {
    type: 'buy',
    spend: { currencyCode: 'USD', minorUnits: 10_000n },
    receive: { type: 'token', mint: usdcMint },
  },
});
```

Quotes carry no identifier and must never be cached. Pick one and pass its
`route` to `createOrder`; the route is re-priced when the order is created.

### Orders

`requestId` is your idempotency key and is unique within the configuration.
Repeating it returns the stored order; repeating it with different inputs is
refused, so mint it once and reuse it across retries.

```typescript
const order = await swig.ramp.createOrder({
  requestId: crypto.randomUUID(),
  configurationId,
  environment: 'sandbox',
  context: {
    customerId,
    swigConfigAddress,
    location: { countryCode: 'US' },
  },
  route: quotes[0].route,
  order: {
    type: 'buy',
    spend: { currencyCode: 'USD', minorUnits: 10_000n },
    receive: { type: 'token', mint: usdcMint },
  },
});
```

A buy sends the customer to `order.launchUrl`. Poll `swig.ramp.getOrder` until
the status is final; a read of a non-final order also reconciles it against the
provider. `refunded` can follow `settled`.

> A `launchUrl` is a user-specific session URL. Hand it to the customer who owns
> the order and keep it out of logs and analytics.

### Selling

A sell is its own order, so quote the sell direction rather than reusing a buy.
Create it on `mainnet`: a transfer prepared on any other network is refused with
`ramp transfers settle on mainnet only`, and `context.network` wins over the
client's default.

```typescript
const sellQuotes = await swig.ramp.getQuotes({
  configurationId,
  environment: 'sandbox',
  location: { countryCode: 'US' },
  order: {
    type: 'sell',
    sell: { asset: { type: 'token', mint: usdcMint }, baseUnits: 10_000_000n },
    receiveFiatCurrencyCode: 'USD',
  },
});

const sellOrder = await swig.ramp.createOrder({
  requestId: crypto.randomUUID(),
  configurationId,
  environment: 'sandbox',
  context: {
    customerId,
    swigConfigAddress,
    network: 'mainnet',
    location: { countryCode: 'US' },
  },
  route: sellQuotes[0].route,
  order: {
    type: 'sell',
    sell: { asset: { type: 'token', mint: usdcMint }, baseUnits: 10_000_000n },
    receiveFiatCurrencyCode: 'USD',
  },
});
```

Send the customer to `sellOrder.launchUrl` and let them finish the provider's
checkout. The provider assigns the deposit there, so poll `getOrder` until the
order reaches `awaiting-transfer` and carries one; preparing earlier is refused
with `the deposit address is not ready`.

```typescript
const finished = ['settled', 'declined', 'cancelled', 'failed', 'refunded'];

let current = await swig.ramp.getOrder({ orderId: sellOrder.id });
while (current.type === 'sell' && !current.deposit) {
  if (finished.includes(current.status)) {
    throw new Error(`sell order ${current.status} before a deposit`);
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  current = await swig.ramp.getOrder({ orderId: sellOrder.id });
}
```

Now move the crypto out of the Swig. Your application owns the signing step.

```typescript
import { signPreparedTransaction } from '@swig-wallet/developer-sdk/signers';

const prepared = await swig.ramp.prepareTransfer({
  orderId: sellOrder.id,
  requesterAuthority: { ed25519: { publicKey: requester } },
  feePayer,
});

const signed = await signPreparedTransaction(prepared.preparedTransaction, {
  signTransaction,
});

const transfer = await swig.ramp.submitTransfer({
  orderId: sellOrder.id,
  transferId: prepared.transfer.transferId,
  signedTransaction: signed.transaction,
});
```

`submitTransfer` never retries on its own, and a response only ever comes back
`landed`. Keep `sellOrder.id` and `prepared.transfer.transferId` so you can
resolve the attempt you already made: `the transfer is still confirming` means
it is alive and the same call settles it, while `the transfer did not land;
prepare another` means it never will and the order is free again. Do not
prepare a replacement until you have seen the second.

The prepared transaction is handed over once. If you broadcast it and then lose
it, call `submitTransfer` again without `signedTransaction` to resolve the
attempt that is already live.

## Signing

Use the signing entrypoint with an application-owned wallet, passkey, hardware
device, or custody service. It accepts no API key and does not call the Swig
API.

### ParticipantSet approvals

Participant signers are detached from `SwigClient`. They receive one bound
member request and return its member index; the shared ParticipantSet nonce is
already committed by the challenge and never copied into an individual proof.

```typescript
import {
  createParticipantEd25519Signer,
  createParticipantPasskeySigner,
  createParticipantPersonalSignSigner,
  signParticipantSetApproval,
} from '@swig-wallet/developer-sdk/signers';

const recoverySigner = createParticipantEd25519Signer({
  publicKey: recoveryPublicKey,
  signMessage: signEd25519,
});
const recoveryApproval = await signParticipantSetApproval(
  prepared.participantSetApprovalPlan!.members[0]!,
  recoverySigner,
);

const passkeySigner = createParticipantPasskeySigner({
  publicKey: clientPublicKey,
  credentialId,
  userVerification: 'preferred',
});
const clientApproval = await signParticipantSetApproval(
  prepared.participantSetApprovalPlan!.members[1]!,
  passkeySigner,
);

const serverSigner = createParticipantPersonalSignSigner({
  publicKey: serverPublicKey,
  // personalSign must apply the EIP-191 personal-sign prefix to this exact
  // 64-character lowercase ASCII hex challenge.
  signMessage: personalSign,
});
const serverApproval = await signParticipantSetApproval(
  prepared.participantSetApprovalPlan!.members[2]!,
  serverSigner,
);
```

The Ed25519 callback receives the decoded 32-byte challenge. The passkey helper
returns raw authenticator data, exact `clientDataJSON`, and converts DER to a
raw low-S P-256 signature; compilation also defensively normalizes externally
constructed high-S P-256 approvals. The personal-sign helper validates the
compact k1 signature, normalizes it to low-S, and adjusts the recovery byte.
None of these helpers calls the hosted API or compiles the transaction.

### Ed25519

```typescript
import {
  signPreparedTransaction,
  type PreparedTransaction,
} from '@swig-wallet/developer-sdk/signers';
import { VersionedTransaction } from '@solana/web3.js';

declare const prepared: PreparedTransaction;

const signed = await signPreparedTransaction(prepared, {
  signTransaction: async (transaction) => {
    const versioned = VersionedTransaction.deserialize(
      Buffer.from(transaction, 'base64'),
    );
    versioned.sign([userKeypair]);
    return Buffer.from(versioned.serialize()).toString('base64');
  },
});
```

### Passkeys (secp256r1)

Use this for any prepared transaction whose `signatureRequests` contains a
`secp256r1` request. The same pattern applies to create, transfer, token
transfer, swap, ramp transfer, and authorization locks.

```typescript
import {
  createSecp256r1PasskeySigningFn,
  signPreparedSwigTransaction,
  signPreparedSwigTransactions,
  type PreparedTransaction,
} from '@swig-wallet/developer-sdk/signers';

const passkeySigningFn = createSecp256r1PasskeySigningFn({
  allowCredentials: [{ id: credentialId, type: 'public-key' }],
  userVerification: 'preferred',
});

// The signers entrypoint only signs. Your app owns fetching the prepared payload from
// your own route:
//
// const prepared = await fetch('/your-app-prepare-route').then((r) => r.json());
declare const prepared: PreparedTransaction;

const signed = await signPreparedSwigTransaction(prepared, {
  secp256r1: passkeySigningFn,
});

declare const created: { clientAuthorityTransactions: PreparedTransaction[] };
const signedCreateTransactions = await signPreparedSwigTransactions(
  created.clientAuthorityTransactions,
  { secp256r1: passkeySigningFn },
);
```

### EVM keys (secp256k1)

The helper wraps an EIP-1193 provider with `personal_sign` and adds the
Ethereum message prefix expected by Swig's secp256k1 authority payload.

```typescript
import {
  createSecp256k1EvmSigningFn,
  signPreparedSwigTransaction,
  type PreparedTransaction,
} from '@swig-wallet/developer-sdk/signers';

declare const prepared: PreparedTransaction;
declare const evmAddress: string;

const evmSigningFn = createSecp256k1EvmSigningFn({
  provider: window.ethereum,
  address: evmAddress,
});

const signed = await signPreparedSwigTransaction(prepared, {
  secp256k1: evmSigningFn,
});
```

For wallet creation, authority-sign only `created.clientAuthorityTransactions`.

## Submit and sponsor

After signing, submit through your own RPC path, or hand the signed transaction
to Swig's paymaster on the server.

```typescript
const submitted = await swig.transactions.sponsor({
  transaction: signed.transaction,
  network: 'mainnet',
  idempotencyKey,
});

// submitted.requestId, submitted.signature, submitted.spentByPaymaster
```

`sponsor` handles the deployed paymaster route and the base58 payload encoding
the backend expects. Pass `idempotencyKey` whenever your application may retry;
that is the only case in which the SDK retries a sponsorship POST.

For single-transaction sponsorship, `network` resolves from the call and then
the client default. If neither is set, the paymaster defaults to mainnet.

A returned signature means the Solana RPC accepted the transaction. It may
still be pending and is not confirmation or finality; track it through your
RPC provider when your product needs either.

### Bundle sponsorship

`sponsorBundle` submits one to five related transactions as a single bundle —
for example a create plus an add-authority transaction, or an ordered plan
returned by `wallet.prepare`.

```typescript
const bundle = await swig.transactions.sponsorBundle({
  transactions: [signedCreate.transaction, signedAddAuthority.transaction],
  network: 'mainnet',
  idempotencyKey,
});

// bundle.requestId, bundle.bundleId, bundle.signatures,
// bundle.estimatedSpentByPaymaster
```

Constraints enforced by the SDK before the request is sent:

- mainnet only — any other network throws
- one to five transactions per bundle
- `signatures` come back in bundle order
- `estimatedSpentByPaymaster` is an estimate, not a settled charge

A returned `bundleId` means Jito accepted the bundle. It may still be pending;
acceptance is not confirmation or finality.

## One Business grant access

Use this when a local app needs an admin to grant one of the app's keys access
to an existing One Business Swig. The local app sends the admin to One Business,
then reads the result on its callback page.

```typescript
import {
  buildOneBusinessGrantAccessUrl,
  completeOneBusinessGrantAccess,
} from '@swig-wallet/developer-sdk';

const grantUrl = buildOneBusinessGrantAccessUrl({
  swigPubkey,
  authorityPublicKey: appAuthorityPublicKey,
  appName: 'Local Trading App',
  redirectUri: 'http://localhost:5173/swig/grant/callback',
  state: crypto.randomUUID(),
  actions: [
    {
      type: 'transferToken',
      mint: usdcMint,
      amount: '10000000',
      cadence: 'daily',
    },
  ],
});

window.location.assign(grantUrl);

// In /swig/grant/callback:
const grant = completeOneBusinessGrantAccess(window.location.href);
// grant.roleId and grant.walletAddress identify the newly granted authority.
```

## Errors

Failed requests throw `SwigDeveloperSdkError` with a `code` and `statusCode`.

```typescript
import { SwigDeveloperSdkError } from '@swig-wallet/developer-sdk/core';

try {
  await wallet.transfer.sol({ feePayer, destination, amount: 1_000_000n });
} catch (error) {
  if (error instanceof SwigDeveloperSdkError) {
    console.error(error.statusCode, error.code, error.message);
  }
  throw error;
}
```

Keep API keys, signed transactions, and ramp launch URLs out of logs.
