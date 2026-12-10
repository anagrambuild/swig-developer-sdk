use solana_message::{compiled_instruction::CompiledInstruction, MessageHeader, VersionedMessage};
use solana_pubkey::Pubkey;
use solana_signature::Signature;
use solana_transaction::versioned::VersionedTransaction;
use thiserror::Error;

use super::quote::{OracleQuote, ED25519_PROGRAM, MESSAGE_AT, QUOTE_DOMAIN};
use crate::{
    signing::prepared::{SECP256R1_PROGRAM, SWIG_PROGRAM},
    PreparedTransaction,
};

const PACKET_DATA_SIZE: u64 = 1232;
const MAX_ACCOUNT_KEYS: usize = 256;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Error)]
pub enum AttachOracleQuoteError {
    #[error("attach the oracle quote before signing the transaction")]
    TransactionSigned,
    #[error("the transaction has no SignV2 instruction to quote")]
    SignV2Missing,
    #[error("the transaction has no room for the oracle quote within 1232 bytes and 256 accounts")]
    TransactionTooLarge,
}

/// Places the quote immediately before the first SignV2, or before the secp256r1
/// instruction that SignV2 reads right before itself, so the program finds it as the
/// nearest preceding ed25519 instruction. A quote already there is replaced in place.
/// A transaction with outer signatures is refused: ed25519 signers sign after attaching
/// or refreshing, while a passkey signature in the secp256r1 instruction data survives
/// a refresh.
pub fn attach_oracle_quote(
    prepared: &PreparedTransaction,
    quote: &OracleQuote,
) -> Result<PreparedTransaction, AttachOracleQuoteError> {
    if prepared
        .transaction
        .signatures
        .iter()
        .any(|signature| signature.as_ref().iter().any(|byte| *byte != 0))
    {
        return Err(AttachOracleQuoteError::TransactionSigned);
    }
    let mut message = prepared.transaction.message.clone();
    let (header, keys, instructions) = match &mut message {
        VersionedMessage::Legacy(message) => (
            &mut message.header,
            &mut message.account_keys,
            &mut message.instructions,
        ),
        VersionedMessage::V0(message) => (
            &mut message.header,
            &mut message.account_keys,
            &mut message.instructions,
        ),
    };
    place_quote(header, keys, instructions, &quote.instruction_data)?;

    let lookup_keys: usize = message
        .address_table_lookups()
        .unwrap_or_default()
        .iter()
        .map(|lookup| lookup.writable_indexes.len() + lookup.readonly_indexes.len())
        .sum();
    if message.static_account_keys().len() + lookup_keys > MAX_ACCOUNT_KEYS {
        return Err(AttachOracleQuoteError::TransactionTooLarge);
    }
    let transaction = VersionedTransaction {
        signatures: vec![
            Signature::default();
            usize::from(message.header().num_required_signatures)
        ],
        message,
    };
    let size = bincode::serialized_size(&transaction)
        .map_err(|_| AttachOracleQuoteError::TransactionTooLarge)?;
    if size > PACKET_DATA_SIZE {
        return Err(AttachOracleQuoteError::TransactionTooLarge);
    }
    Ok(PreparedTransaction {
        transaction,
        oracle_quote: Some(quote.clone()),
        ..prepared.clone()
    })
}

fn place_quote(
    header: &mut MessageHeader,
    keys: &mut Vec<Pubkey>,
    instructions: &mut Vec<CompiledInstruction>,
    quote: &[u8],
) -> Result<(), AttachOracleQuoteError> {
    let program = |instruction: &CompiledInstruction| {
        keys.get(usize::from(instruction.program_id_index)).copied()
    };
    let sign_v2 = instructions
        .iter()
        .position(|instruction| {
            program(instruction) == Some(SWIG_PROGRAM)
                && instruction.data.get(..2) == Some([11, 0].as_slice())
        })
        .ok_or(AttachOracleQuoteError::SignV2Missing)?;
    let at = match sign_v2.checked_sub(1) {
        Some(before) if instructions.get(before).and_then(program) == Some(SECP256R1_PROGRAM) => {
            before
        }
        _ => sign_v2,
    };
    if let Some(previous) = at
        .checked_sub(1)
        .and_then(|before| instructions.get_mut(before))
        .filter(|previous| {
            program(previous) == Some(ED25519_PROGRAM)
                && previous
                    .data
                    .get(MESSAGE_AT..MESSAGE_AT + QUOTE_DOMAIN.len())
                    == Some(QUOTE_DOMAIN.as_slice())
        })
    {
        previous.data = quote.to_vec();
        return Ok(());
    }

    let program_id_index = match keys.iter().position(|key| *key == ED25519_PROGRAM) {
        Some(index) => index,
        None => {
            // A new read-only unsigned key goes last among the static keys; v0 indexes into
            // address lookup tables come after the static keys, so they move up by one.
            let index = keys.len();
            for account in instructions
                .iter_mut()
                .flat_map(|instruction| instruction.accounts.iter_mut())
            {
                if usize::from(*account) >= index {
                    *account = account
                        .checked_add(1)
                        .ok_or(AttachOracleQuoteError::TransactionTooLarge)?;
                }
            }
            keys.push(ED25519_PROGRAM);
            header.num_readonly_unsigned_accounts = header
                .num_readonly_unsigned_accounts
                .checked_add(1)
                .ok_or(AttachOracleQuoteError::TransactionTooLarge)?;
            index
        }
    };
    let program_id_index =
        u8::try_from(program_id_index).map_err(|_| AttachOracleQuoteError::TransactionTooLarge)?;
    instructions.insert(
        at,
        CompiledInstruction {
            program_id_index,
            accounts: Vec::new(),
            data: quote.to_vec(),
        },
    );
    Ok(())
}

#[cfg(test)]
#[path = "../../tests/oracle/attach.rs"]
mod tests;
