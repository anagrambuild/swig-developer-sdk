//! Compile-only. An agent with a daily USD budget: the wallet's root authority grants an agent
//! key $50 a day for SOL and every token, and the agent spends from it with the same calls as
//! any other role. The SDK attaches the signed price quote the budget is charged against.
//!
//! Devnet only for now. The organization needs a Pro, Ultra or Enterprise plan, with its
//! paymaster registered as the developer signer in the dashboard.

use anyhow::{ensure, Result};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::{null_signer::NullSigner, Signer};
use solana_transaction::versioned::VersionedTransaction;
use swig_developer_sdk::{
    micro_usd_to_usd, remaining_oracle_budget, usd_to_micro_usd, OracleBudget, OracleQuoteMode,
    PaymasterClient, PrepareAddRoleArgs, PrepareTransferSolArgs, PreparedTransaction,
    SponsorSignedTransactionArgs, SubmittedTransaction, WalletAuthority, WalletClient,
    WalletPermission,
};

/// About a day of slots.
const DAY_IN_SLOTS: u64 = 216_000;

/// Prepares the role. The wallet's root authority signs it like any other change of roles.
pub async fn grant_daily_budget(
    client: &WalletClient,
    swig_config_address: Pubkey,
    fee_payer: Pubkey,
    root_authority: WalletAuthority,
    agent: Pubkey,
    usd_per_day: &str,
) -> Result<PreparedTransaction> {
    let prepared = client
        .prepare_add_role(PrepareAddRoleArgs {
            swig_config_address,
            fee_payer,
            authority: WalletAuthority::Ed25519 { public_key: agent },
            actions: vec![
                WalletPermission::ProgramAll,
                WalletPermission::OracleRecurringLimit {
                    recurring_amount: usd_to_micro_usd(usd_per_day)?,
                    window: DAY_IN_SLOTS,
                },
            ],
            requester_authority: root_authority,
        })
        .await?;
    Ok(prepared)
}

/// The agent pays from its budget. The transfer comes back with a fresh quote attached; the
/// agent signs it and the paymaster, which is also the developer signer, sponsors it. Both
/// have to happen within the quote's 16 slots.
pub async fn agent_pays(
    client: &WalletClient,
    paymaster: &PaymasterClient,
    swig_config_address: Pubkey,
    agent: &Keypair,
    destination: Pubkey,
    lamports: u64,
) -> Result<SubmittedTransaction> {
    let fee_payer = paymaster.get_balance().await?.address;
    let prepared = client
        .prepare_transfer_sol(PrepareTransferSolArgs {
            swig_config_address,
            fee_payer,
            destination,
            amount: lamports,
            requester_authority: WalletAuthority::Ed25519 {
                public_key: agent.pubkey(),
            },
            oracle_quote: OracleQuoteMode::Auto,
        })
        .await?;
    // A developer signer other than the paymaster would have to sign as well.
    ensure!(
        prepared
            .oracle_quote_requirement
            .as_ref()
            .is_none_or(|requirement| requirement.developer_signer == fee_payer),
        "This flow expects the paymaster to be the developer signer"
    );
    let unsigned_paymaster = NullSigner::new(&fee_payer);
    let signers: [&dyn Signer; 2] = [&unsigned_paymaster, agent];
    let transaction = VersionedTransaction::try_new(prepared.transaction.message, &signers)?;
    let receipt = paymaster
        .sponsor(SponsorSignedTransactionArgs {
            transaction,
            idempotency_key: None,
        })
        .await?;
    Ok(receipt)
}

pub struct RemainingBudget {
    pub role_id: u32,
    pub usd: String,
}

/// What each budgeted role can still spend at `slot`, in dollars.
pub async fn remaining_budgets(
    client: &WalletClient,
    swig_config_address: Pubkey,
    slot: u64,
) -> Result<Vec<RemainingBudget>> {
    let roles = client.list_roles(&swig_config_address).await?;
    Ok(roles
        .roles
        .iter()
        .filter_map(|role| match remaining_oracle_budget(role, slot) {
            OracleBudget::Limited {
                remaining_micro_usd,
            } => Some(RemainingBudget {
                role_id: role.role_id,
                usd: micro_usd_to_usd(remaining_micro_usd),
            }),
            OracleBudget::NotLimited | OracleBudget::NotEnforced => None,
        })
        .collect())
}
