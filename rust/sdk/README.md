# Swig Developer SDK for Rust

Native Rust SDK for the Swig Developer API. Requires Rust 1.87 or later.

For Rust 1.87, set your application's `rust-version = "1.87"` and use
[Cargo resolver 3](https://doc.rust-lang.org/edition-guide/rust-2024/cargo-resolver.html)
in the consuming workspace so dependency resolution selects compatible versions.
Rust 2024 applications use resolver 3 by default; older editions can set
`resolver = "3"` under `[workspace]`. After changing the resolver, run
`cargo update` to refresh an existing lockfile. Newer dependency releases selected
by older resolvers can require a newer compiler.

```sh
cargo add swig-developer-sdk
```

Construct a reusable wallet client with an API key and an explicit network:

```rust
use swig_developer_sdk::{ClientConfig, Network, WalletClient};

let api_key = std::env::var("SWIG_API_KEY")?;
let client = WalletClient::new(ClientConfig::new(api_key, Network::Devnet))?;
# Ok::<(), Box<dyn std::error::Error>>(())
```

- Keep the API key on the server. Client construction validates configuration
  and makes no hosted request.
- The default URL is `https://api.onswig.com`. Local development can supply
  an explicit loopback HTTP URL through `config.http.base_url`.
- `config.http.request_timeout_ms` defaults to `None`. Set a positive timeout
  to bound each request, including its response body.
- Eligible operations use three retries by default, with delays of one, two,
  and four seconds. GETs retry transport failures and HTTP 5xx responses.
  Ordinary POSTs run once. Endpoints opt safe POSTs into retries.
  Requests follow no redirects.
- The SDK returns typed errors without emitting its own logs.

Use `WalletClient` to read roles, balances, history, and policies, or prepare
wallet creation, transfers, swaps, custom transactions, and role additions.
Prepared transactions are unsigned. Sign with your application's Ed25519 keypair
or the SDK's secp256r1/secp256k1 signing operations as supported by the prepared
transaction. Participant-set operations prepare sets and collect approvals.

Use `PaymasterClient` for funding balances and transaction or bundle sponsorship,
`RampClient` for quotes and order/transfer operations, and `x402` for payment
requirements and hosted payment preparation. Preserve submission IDs and
signatures to reconcile an uncertain result; API acceptance is separate from
chain confirmation or fiat settlement.

See the [Rust examples](https://github.com/anagrambuild/swig-developer-sdk/tree/main/rust/examples)
for complete configuration, signing, sponsorship, and confirmation flows.

## Oracle USD limits

A role can hold a USD budget that covers SOL and every token:
`WalletPermission::OracleLimit { amount }` for a one-time budget, or
`WalletPermission::OracleRecurringLimit { recurring_amount, window }` for one
that refills after `window` slots. Amounts are micro-USD (1 USD is 1,000,000);
`usd_to_micro_usd` converts an exact decimal string. The organization needs a
Pro, Ultra or Enterprise plan, and its Developer Account needs a registered
developer signer, set in the dashboard.

Oracle-limited roles spend on devnet through `prepare_transfer_sol`,
`prepare_transfer_token`, `prepare_transfers` and `prepare_transaction`. Swaps
and x402 payments refuse them for now with
`Refused(BackendRefusal::OracleLimitOperationUnsupported)`.

```rust
use swig_developer_sdk::{usd_to_micro_usd, PrepareAddRoleArgs, WalletAuthority, WalletPermission};

let prepared = client
    .prepare_add_role(PrepareAddRoleArgs {
        swig_config_address,
        fee_payer,
        authority: WalletAuthority::Ed25519 { public_key: agent },
        actions: vec![
            WalletPermission::ProgramAll,
            WalletPermission::OracleRecurringLimit {
                recurring_amount: usd_to_micro_usd("50")?,
                window: 216_000, // about a day of slots
            },
        ],
        requester_authority: root_authority,
    })
    .await?;
```

### Spend from an oracle-limited role

Spending uses the same calls as any other role. When the role has an oracle
limit, the backend adds the Developer Account and developer signer to the
SignV2 and sets `prepared.oracle_quote_requirement`. Unless the call passes
`OracleQuoteMode::Defer`, the SDK then fetches a signed USD price quote on the
prepared transaction's network and attaches it before returning, in
`prepared.oracle_quote`. The program accepts a quote from `quote.slot` through
`quote.expires_after_slot`, 16 slots later (`quote.is_fresh(slot)`), so sign
and submit right away.

```rust
use swig_developer_sdk::{OracleQuoteMode, PrepareTransferSolArgs, WalletAuthority};

let prepared = client
    .prepare_transfer_sol(PrepareTransferSolArgs {
        swig_config_address,
        fee_payer: paymaster_address,
        destination,
        amount: 10_000_000,
        requester_authority: WalletAuthority::Ed25519 { public_key: agent },
        oracle_quote: OracleQuoteMode::Auto,
    })
    .await?;
```

`quote.charge(&mint, amount)` gives the micro-USD the spend will be charged;
SOL is priced under the wrapped SOL mint. Transfers and `prepare_transfers`
check that the quote prices every mint they debit and fail with
`OracleQuoteError::MintNotQuoted` before anything is signed.

The developer signer signs the transaction too. When it is the project's
paymaster and the paymaster pays the fee, `PaymasterClient::sponsor` signs for
both. Send these through `sponsor`: `sponsor_bundle` refuses a transaction
that names the paymaster anywhere but its tip. When the developer signer is
your own key (`developer_signer` in `prepared.oracle_quote_requirement` names
it), sign with it as well as with the role's key.

[examples/src/oracle_limit_agent.rs](https://github.com/anagrambuild/swig-developer-sdk/blob/main/rust/examples/src/oracle_limit_agent.rs)
grants an agent key a daily budget, spends from it and reads what is left.

### Sign slowly, quote late

For signing that waits on a person, such as a passkey prompt, prepare with
`OracleQuoteMode::Defer`, sign, and call `client.refresh_oracle_quote(&prepared)`
just before submitting. It fetches a fresh quote for the prepared transaction's
requirement and attaches it, replacing an older one, and fails with
`RefreshOracleQuoteError::RequirementMissing` when there is no requirement. A
passkey (secp256r1) signature lives in the secp256r1 instruction data and stays
valid. Ed25519 signatures, such as the fee payer's or your developer signer's,
go on after the refresh: the quote is part of the message they sign, and a
transaction with outer signatures is refused with
`AttachOracleQuoteError::TransactionSigned`.

```rust
use swig_developer_sdk::{OracleQuoteMode, PrepareTransferSolArgs, PreparedTransaction, TransactionSigner};

let prepared = client
    .prepare_transfer_sol(PrepareTransferSolArgs {
        swig_config_address,
        fee_payer,
        destination,
        amount,
        requester_authority: passkey_authority,
        oracle_quote: OracleQuoteMode::Defer,
    })
    .await?;
let transaction = passkey_signer.sign_prepared_transaction(prepared.clone()).await?;
let quoted = client
    .refresh_oracle_quote(&PreparedTransaction { transaction, ..prepared })
    .await?;
```

`client.get_oracle_quote(GetOracleQuoteArgs { swig_config_address, writable_accounts })`
and `attach_oracle_quote(&prepared, &quote)` do the two steps separately for
custom flows. The first requests a quote for 1 to 100 writable accounts on the
client's network; the second places it right before the first SignV2, or before
the secp256r1 instruction that SignV2 reads, replacing a quote already there.

### Read the remaining budget

```rust
use swig_developer_sdk::{micro_usd_to_usd, remaining_oracle_budget, OracleBudget};

let list = client.list_roles(&swig_config_address).await?;
for role in &list.roles {
    if let OracleBudget::Limited { remaining_micro_usd } = remaining_oracle_budget(role, current_slot) {
        println!("role {}: ${} left", role.role_id, micro_usd_to_usd(remaining_micro_usd));
    }
}
```

Roles with `All` or `AllButManageAuthority` report `OracleBudget::NotEnforced`:
the program does not check their oracle limit.

### Oracle errors

- `Refused(BackendRefusal::…)`, on every operation's error: the backend refused
  the request and named why. `DeveloperAccountMissing`,
  `DeveloperTierInsufficient`, `DeveloperAccountExpired` and
  `DeveloperSignerUnset` mean the organization's Developer Account is not
  ready. `OracleLimitMainnetUnsupported`, `OracleLimitParticipantSetUnsupported`
  and `OracleLimitOperationUnsupported` mean the spend cannot use an oracle
  limit yet: mainnet, a ParticipantSet role, or a swap or x402 payment.
- `OracleQuote(OracleQuoteError::Failed { prepared, cause })`: the quote could
  not be fetched or attached, and `prepared` is the unquoted transaction for
  `refresh_oracle_quote`. `cause` is `RefreshOracleQuoteError::Quote` when the
  quote service refused or failed (`GetOracleQuoteError::PlanRequired`,
  `NotAvailable`, `InvalidRequest`, `RateLimited`, `ServiceUnavailable`) or
  returned a quote the program would not accept (`InvalidResponse`), and
  `RefreshOracleQuoteError::Attach` when the quote does not fit
  (`AttachOracleQuoteError::TransactionTooLarge`).
- `OracleQuote(OracleQuoteError::MintNotQuoted { prepared, mint })`: the quote
  does not price a mint the spend debits, so the program would refuse it.
  `prepared` carries the quote.
- `AttachOracleQuoteError::TransactionSigned` and `SignV2Missing`:
  `refresh_oracle_quote` and `attach_oracle_quote` take an unsigned transaction
  with a Swig SignV2.

When a submitted transaction fails, pass it with the `TransactionError` that
RPC reports for it (from `get_signature_status` or `get_signature_statuses`) to
`decode_swig_oracle_failure(&transaction, &error)`. It names the program's
oracle errors as a `SwigOracleFailure`, such as `QuoteStale` (refresh, sign and
resend) and `LimitExceeded`, and returns `None` for anything else.

## Releases

Merging a new version in `rust/sdk/Cargo.toml` to `main` runs formatting, tests,
Clippy, and package verification, then publishes to crates.io and creates a
`rust-v<version>` GitHub release. Update `rust/Cargo.lock` with the version bump.
An already published version is skipped. To recover after publication, rerun
the original failed workflow run so it retains the published commit.

The first publication uses `cargo login`, then
`cargo publish --locked -p swig-developer-sdk` from `rust/`.
For subsequent releases, configure the crate's
[trusted publisher](https://crates.io/docs/trusted-publishing) with repository
`anagrambuild/swig-developer-sdk`, workflow `rust.yml`, and environment `crates-io`.
Restrict that GitHub environment to the `main` branch. CI uses a short-lived
publishing token through GitHub OIDC.

## Authorization locks (draft)

This branch adds hosted lock preparation and reads. It requires the auth-lock
backend routes from portal PR #1170 and the corresponding on-chain program;
it does not depend on the Rust Protocol SDK or its crate publication.

```rust
use solana_pubkey::Pubkey;
use swig_developer_sdk::{
    AuthorizationLockError, AuthorizationLockExpiry, PrepareAddAuthorizationLockArgs,
    PreparedTransaction, WalletAuthority, WalletClient,
};

async fn prepare_hold(
    client: &WalletClient,
    swig_config_address: Pubkey,
    fee_payer: Pubkey,
    requester_authority: WalletAuthority,
) -> Result<PreparedTransaction, AuthorizationLockError> {
    client.prepare_add_authorization_lock(PrepareAddAuthorizationLockArgs {
        swig_config_address,
        fee_payer,
        requester_authority,
        mint: None,
        amount: 1_000_000,
        expiry: AuthorizationLockExpiry::DurationSlots(150),
    }).await
}
```

- Use `Some(mint)` for tokens and `None` for SOL. Amounts are `u64` base units.
- Choose `DurationSlots` or `ExpirySlot`; the enum prevents ambiguous expiry.
- Grant `Permission::ManageAuthorizationLocks { max_duration_slots }` through
  the Protocol SDK in addition to spending permissions, even for `All`. The
  hosted add-role API does not yet accept this permission. Role reads decode it
  as `SwigRolePermission::ManageAuthorizationLocks`.
- `get_authorization_locks(&swig_config_address, include_expired)` returns
  typed lock IDs, amounts, expiry slots, and the service's current slot.
  Set `include_expired` to include both expired and fully captured records.
- `prepare_remove_authorization_lock(PrepareRemoveAuthorizationLockArgs { ... })`
  prepares release by the holder, or pruning by an eligible role once inactive.
- Preparation returns an unsigned transaction. Complete its authority signing
  or ParticipantSet approvals, then fee-payer signing and submission. The Rust
  native secp256k1 and raw secp256r1 signers support both lock instructions.
- Capture happens through the holder's normal spending; there is no separate
  capture endpoint. A captured amount of zero is valid read state.

The existing Rust CI runs formatting, tests, Clippy, and package verification;
its configuration is unchanged in this draft. Run `cargo test --workspace --locked` and
`cargo clippy --workspace --all-targets --locked -- -D warnings` from `rust/`.
