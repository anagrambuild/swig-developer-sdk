use solana_transaction::{versioned::VersionedTransaction, InstructionError, TransactionError};
use thiserror::Error;

use crate::signing::prepared::SWIG_PROGRAM;

/// An oracle-limit failure of a Swig instruction, named after the program's custom error.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Error)]
pub enum SwigOracleFailure {
    #[error("no signed quote precedes the Swig instruction; attach one with attach_oracle_quote")]
    QuoteMissing,
    #[error("the quote instruction was modified; send the service bytes unchanged")]
    QuoteMalformed,
    #[error(
        "the program does not trust the quote signer: check the network, and that no other ed25519 instruction sits between the quote and the Swig instruction"
    )]
    QuoteUntrustedSigner,
    #[error("the quote expired before the transaction landed; refresh it, sign again and resend")]
    QuoteStale,
    #[error("the transaction spends a mint the quote does not price")]
    MintNotQuoted,
    #[error("the spend is worth more micro-USD than fits in 64 bits")]
    ValueTooLarge,
    #[error("the spend is worth more than the role's remaining USD budget")]
    LimitExceeded,
    #[error("the Developer Account must be read-only in the transaction")]
    DeveloperAccountWritable,
    #[error("the Developer Account is not a valid registry account")]
    DeveloperAccountInvalid,
    #[error("the organization's Developer Account has expired; renew the plan")]
    DeveloperAccountExpired,
    #[error("oracle USD limits need a Pro, Ultra or Enterprise plan")]
    DeveloperTierInsufficient,
    #[error("register a developer signer for the Developer Account in the dashboard")]
    DeveloperSignerUnset,
    #[error("the developer signer in the transaction is not the registered one; prepare it again")]
    DeveloperSignerMismatch,
    #[error("the developer signer did not sign the transaction")]
    DeveloperSignatureMissing,
    #[error("the Swig instruction lacks the oracle accounts; prepare it again")]
    OracleAccountsMissing,
}

/// Explains a failed transaction's error when it is an oracle-limit failure of a Swig
/// instruction: `InstructionError(index, Custom(code))` for a Swig instruction at `index`.
pub fn decode_swig_oracle_failure(
    transaction: &VersionedTransaction,
    error: &TransactionError,
) -> Option<SwigOracleFailure> {
    let TransactionError::InstructionError(index, InstructionError::Custom(code)) = error else {
        return None;
    };
    let instruction = transaction
        .message
        .instructions()
        .get(usize::from(*index))?;
    let program = transaction
        .message
        .static_account_keys()
        .get(usize::from(instruction.program_id_index))?;
    if *program != SWIG_PROGRAM {
        return None;
    }
    Some(match code {
        3040 => SwigOracleFailure::QuoteMissing,
        3041 => SwigOracleFailure::QuoteMalformed,
        3042 => SwigOracleFailure::QuoteUntrustedSigner,
        3043 => SwigOracleFailure::QuoteStale,
        3044 => SwigOracleFailure::MintNotQuoted,
        3045 => SwigOracleFailure::ValueTooLarge,
        3046 => SwigOracleFailure::LimitExceeded,
        91 => SwigOracleFailure::DeveloperAccountWritable,
        92 => SwigOracleFailure::DeveloperAccountInvalid,
        93 => SwigOracleFailure::DeveloperAccountExpired,
        94 => SwigOracleFailure::DeveloperTierInsufficient,
        95 => SwigOracleFailure::DeveloperSignerUnset,
        96 => SwigOracleFailure::DeveloperSignerMismatch,
        97 => SwigOracleFailure::DeveloperSignatureMissing,
        98 => SwigOracleFailure::OracleAccountsMissing,
        _ => return None,
    })
}

#[cfg(test)]
#[path = "../../tests/oracle/failures.rs"]
mod tests;
