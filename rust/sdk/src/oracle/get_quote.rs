use solana_pubkey::Pubkey;
use thiserror::Error;

use super::quote::OracleQuote;
use crate::{
    api::{
        create_oracle_quote::create_oracle_quote, error::ApiConversionError,
        types::oracle::CreateOracleQuoteRequest,
    },
    http::HttpError,
    BackendRefusal, Network, WalletClient,
};

#[derive(Clone)]
pub struct GetOracleQuoteArgs {
    pub swig_config_address: Pubkey,
    /// The SignV2's writable accounts; the service prices the wallet and its token accounts.
    pub writable_accounts: Vec<Pubkey>,
}

#[derive(Debug, Error)]
pub enum GetOracleQuoteError {
    #[error("invalid oracle quote input: {0}")]
    InvalidInput(&'static str),

    #[error("authentication failed")]
    AuthenticationFailed,

    #[error("oracle quotes require a Pro, Ultra or Enterprise plan")]
    PlanRequired,

    #[error("no oracle quote is available for this network or these accounts")]
    NotAvailable,

    #[error("request refused: {0}")]
    Refused(BackendRefusal),

    #[error("the service rejected the oracle quote request")]
    InvalidRequest,

    #[error("oracle quote rate limit exceeded")]
    RateLimited,

    #[error("service unavailable")]
    ServiceUnavailable,

    #[error("request timed out")]
    RequestTimedOut,

    #[error("request could not be completed")]
    RequestFailed,

    #[error("invalid oracle quote: {0}")]
    InvalidResponse(&'static str),

    #[error("unexpected service failure")]
    UnexpectedServiceFailure,
}

impl WalletClient {
    /// Requests a signed USD price quote on the client's network. The request runs once.
    pub async fn get_oracle_quote(
        &self,
        args: GetOracleQuoteArgs,
    ) -> Result<OracleQuote, GetOracleQuoteError> {
        self.oracle_quote_on(self.network, args).await
    }

    pub(super) async fn oracle_quote_on(
        &self,
        network: Network,
        args: GetOracleQuoteArgs,
    ) -> Result<OracleQuote, GetOracleQuoteError> {
        if !(1..=100).contains(&args.writable_accounts.len()) {
            return Err(GetOracleQuoteError::InvalidInput(
                "an oracle quote prices 1 to 100 writable accounts",
            ));
        }
        let request = CreateOracleQuoteRequest {
            network: network.into(),
            swig_config_address: args.swig_config_address,
            writable_accounts: args.writable_accounts,
        };
        let response =
            create_oracle_quote(&self.http, request)
                .await
                .map_err(|error| match error {
                    HttpError::InvalidUrl | HttpError::RequestFailed => {
                        GetOracleQuoteError::RequestFailed
                    }
                    HttpError::Timeout => GetOracleQuoteError::RequestTimedOut,
                    HttpError::InvalidResponse(message) => {
                        GetOracleQuoteError::InvalidResponse(message)
                    }
                    HttpError::ResponseTooLarge => {
                        GetOracleQuoteError::InvalidResponse("response exceeds size limit")
                    }
                    HttpError::Unauthenticated => GetOracleQuoteError::AuthenticationFailed,
                    HttpError::PermissionDenied => GetOracleQuoteError::PlanRequired,
                    HttpError::FailedPrecondition => GetOracleQuoteError::NotAvailable,
                    HttpError::Refused(reason) => GetOracleQuoteError::Refused(reason),
                    HttpError::InvalidArgument => GetOracleQuoteError::InvalidRequest,
                    HttpError::ResourceExhausted => GetOracleQuoteError::RateLimited,
                    HttpError::Unavailable => GetOracleQuoteError::ServiceUnavailable,
                    HttpError::NotFound
                    | HttpError::AlreadyExists
                    | HttpError::Aborted
                    | HttpError::UnexpectedStatus(_) => {
                        GetOracleQuoteError::UnexpectedServiceFailure
                    }
                })?;
        OracleQuote::try_from(response).map_err(|ApiConversionError::Invalid(message)| {
            GetOracleQuoteError::InvalidResponse(message)
        })
    }
}

#[cfg(test)]
#[path = "../../tests/oracle/get_quote.rs"]
mod tests;
