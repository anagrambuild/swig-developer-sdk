use solana_pubkey::Pubkey;
use thiserror::Error;

use super::{
    attach::{attach_oracle_quote, AttachOracleQuoteError},
    get_quote::{GetOracleQuoteArgs, GetOracleQuoteError},
};
use crate::{PreparedTransaction, WalletClient};

/// The mint an oracle quote prices SOL under.
pub(crate) const WRAPPED_SOL_MINT: Pubkey =
    Pubkey::from_str_const("So11111111111111111111111111111111111111112");

/// How a spend by a role with an oracle USD limit gets its price quote: attached before the
/// call returns (`Auto`), or left for `refresh_oracle_quote` after slow signing such as a
/// passkey prompt (`Defer`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum OracleQuoteMode {
    #[default]
    Auto,
    Defer,
}

/// Failures returned by `refresh_oracle_quote`.
#[derive(Debug, Error)]
pub enum RefreshOracleQuoteError {
    #[error("the prepared transaction has no oracle quote requirement")]
    RequirementMissing,
    #[error(transparent)]
    Quote(#[from] GetOracleQuoteError),
    #[error(transparent)]
    Attach(#[from] AttachOracleQuoteError),
}

/// A prepared spend that came back without a usable quote. Both variants keep the
/// transaction the service prepared.
#[derive(Debug, Error)]
pub enum OracleQuoteError {
    /// The quote could not be fetched or attached. `prepared` is the unquoted transaction;
    /// pass it to `refresh_oracle_quote` to try again.
    #[error("the prepared transaction could not be quoted")]
    Failed {
        prepared: Box<PreparedTransaction>,
        #[source]
        cause: RefreshOracleQuoteError,
    },
    /// The quote does not price a mint the spend debits, so the program would refuse the
    /// spend. `prepared` carries the quote.
    #[error("the oracle quote does not price {mint}, so the spend would fail on chain")]
    MintNotQuoted {
        prepared: Box<PreparedTransaction>,
        mint: Pubkey,
    },
}

impl WalletClient {
    /// Fetches a fresh quote for the prepared transaction's requirement on its network and
    /// attaches it, replacing an older one. A passkey (secp256r1) signature already in the
    /// transaction stays valid; Ed25519 signatures go on after the refresh, since the quote is
    /// part of the message they sign.
    pub async fn refresh_oracle_quote(
        &self,
        prepared: &PreparedTransaction,
    ) -> Result<PreparedTransaction, RefreshOracleQuoteError> {
        let requirement = prepared
            .oracle_quote_requirement
            .as_ref()
            .ok_or(RefreshOracleQuoteError::RequirementMissing)?;
        let args = GetOracleQuoteArgs {
            swig_config_address: requirement.swig_config_address,
            writable_accounts: requirement.writable_accounts.clone(),
        };
        let quote = self
            .oracle_quote_on(prepared.network.unwrap_or(self.network), args)
            .await?;
        Ok(attach_oracle_quote(prepared, &quote)?)
    }

    /// Attaches a quote when the backend reports that the role's oracle USD limit needs one,
    /// and refuses a quote that does not price a mint the spend debits.
    pub(crate) async fn quote_prepared(
        &self,
        prepared: PreparedTransaction,
        mode: OracleQuoteMode,
        debited_mints: &[Pubkey],
    ) -> Result<PreparedTransaction, OracleQuoteError> {
        if prepared.oracle_quote_requirement.is_none() || mode == OracleQuoteMode::Defer {
            return Ok(prepared);
        }
        let quoted = self
            .refresh_oracle_quote(&prepared)
            .await
            .map_err(|cause| OracleQuoteError::Failed {
                prepared: Box::new(prepared),
                cause,
            })?;
        let priced = |mint: &Pubkey| {
            quoted
                .oracle_quote
                .iter()
                .flat_map(|quote| &quote.prices)
                .any(|price| price.mint == *mint)
        };
        match debited_mints.iter().find(|mint| !priced(mint)) {
            Some(mint) => Err(OracleQuoteError::MintNotQuoted {
                prepared: Box::new(quoted),
                mint: *mint,
            }),
            None => Ok(quoted),
        }
    }
}

#[cfg(test)]
#[path = "../../tests/oracle/auto.rs"]
mod tests;
