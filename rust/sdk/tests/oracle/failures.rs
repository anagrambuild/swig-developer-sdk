use std::error::Error;

use solana_message::{legacy, VersionedMessage};
use solana_pubkey::Pubkey;
use solana_signature::Signature;
use solana_transaction::{versioned::VersionedTransaction, InstructionError, TransactionError};

use super::{decode_swig_oracle_failure, SwigOracleFailure};
use crate::Instruction;

const SWIG: Pubkey = Pubkey::from_str_const("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB");
const ED25519: Pubkey = Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");

fn transaction() -> VersionedTransaction {
    let instructions = [
        Instruction {
            program_id: ED25519,
            accounts: vec![],
            data: vec![1],
        },
        Instruction {
            program_id: SWIG,
            accounts: vec![],
            data: vec![11, 0],
        },
    ];
    VersionedTransaction {
        signatures: vec![Signature::default()],
        message: VersionedMessage::Legacy(legacy::Message::new(
            &instructions,
            Some(&Pubkey::new_from_array([1; 32])),
        )),
    }
}

fn custom(index: u8, code: u32) -> TransactionError {
    TransactionError::InstructionError(index, InstructionError::Custom(code))
}

#[test]
fn explains_oracle_limit_failures_of_the_swig_instruction() {
    let transaction = transaction();
    for (code, failure) in [
        (3040, SwigOracleFailure::QuoteMissing),
        (3041, SwigOracleFailure::QuoteMalformed),
        (3042, SwigOracleFailure::QuoteUntrustedSigner),
        (3043, SwigOracleFailure::QuoteStale),
        (3044, SwigOracleFailure::MintNotQuoted),
        (3045, SwigOracleFailure::ValueTooLarge),
        (3046, SwigOracleFailure::LimitExceeded),
        (91, SwigOracleFailure::DeveloperAccountWritable),
        (92, SwigOracleFailure::DeveloperAccountInvalid),
        (93, SwigOracleFailure::DeveloperAccountExpired),
        (94, SwigOracleFailure::DeveloperTierInsufficient),
        (95, SwigOracleFailure::DeveloperSignerUnset),
        (96, SwigOracleFailure::DeveloperSignerMismatch),
        (97, SwigOracleFailure::DeveloperSignatureMissing),
        (98, SwigOracleFailure::OracleAccountsMissing),
    ] {
        assert_eq!(
            decode_swig_oracle_failure(&transaction, &custom(1, code)),
            Some(failure),
            "{code}"
        );
    }
    assert_eq!(
        SwigOracleFailure::QuoteStale.to_string(),
        "the quote expired before the transaction landed; refresh it, sign again and resend"
    );
}

#[test]
fn leaves_other_failures_alone() -> Result<(), Box<dyn Error>> {
    let transaction = transaction();
    for error in [
        custom(0, 3043),
        custom(1, 1),
        custom(1, 90),
        custom(1, 99),
        custom(1, 3039),
        custom(1, 3047),
        TransactionError::InstructionError(1, InstructionError::InvalidAccountData),
        custom(5, 3043),
        TransactionError::AccountNotFound,
    ] {
        assert_eq!(
            decode_swig_oracle_failure(&transaction, &error),
            None,
            "{error:?}"
        );
    }

    let mut malformed = transaction.clone();
    let VersionedMessage::Legacy(message) = &mut malformed.message else {
        return Err("expected a legacy message".into());
    };
    message.instructions[1].program_id_index = 200;
    assert_eq!(
        decode_swig_oracle_failure(&malformed, &custom(1, 3043)),
        None
    );
    Ok(())
}
