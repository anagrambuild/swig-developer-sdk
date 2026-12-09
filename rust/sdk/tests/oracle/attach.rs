use std::error::Error;

use solana_message::{legacy, v0, AddressLookupTableAccount, MessageHeader, VersionedMessage};
use solana_pubkey::Pubkey;
use solana_signature::Signature;
use solana_transaction::versioned::VersionedTransaction;

use super::{attach_oracle_quote, AttachOracleQuoteError};
use crate::{
    oracle_test_support::reference_quote, AccountMeta, Instruction, PreparedTransaction,
    RecentBlockhash,
};

const SWIG: Pubkey = Pubkey::from_str_const("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB");
const ED25519: Pubkey = Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");
const SECP256R1: Pubkey = Pubkey::from_str_const("Secp256r1SigVerify1111111111111111111111111");
const COMPUTE_BUDGET: Pubkey =
    Pubkey::from_str_const("ComputeBudget111111111111111111111111111111");
const INSTRUCTIONS_SYSVAR: Pubkey =
    Pubkey::from_str_const("Sysvar1nstructions1111111111111111111111111");
const FEE_PAYER: Pubkey = Pubkey::new_from_array([1; 32]);
const REQUESTER: Pubkey = Pubkey::new_from_array([2; 32]);
const CONFIG: Pubkey = Pubkey::new_from_array([3; 32]);
const WALLET: Pubkey = Pubkey::new_from_array([4; 32]);
const RECIPIENT: Pubkey = Pubkey::new_from_array([5; 32]);
const DEVELOPER_ACCOUNT: Pubkey = Pubkey::new_from_array([6; 32]);
const DEVELOPER_SIGNER: Pubkey = Pubkey::new_from_array([7; 32]);
const BLOCKHASH: RecentBlockhash = RecentBlockhash::new_from_array([8; 32]);

fn sign_v2(writable: &[Pubkey]) -> Instruction {
    let mut accounts = vec![
        AccountMeta::new(CONFIG, false),
        AccountMeta::new(WALLET, false),
        AccountMeta::new_readonly(REQUESTER, true),
    ];
    accounts.extend(writable.iter().map(|key| AccountMeta::new(*key, false)));
    accounts.extend([
        AccountMeta::new_readonly(INSTRUCTIONS_SYSVAR, false),
        AccountMeta::new_readonly(DEVELOPER_ACCOUNT, false),
        AccountMeta::new_readonly(DEVELOPER_SIGNER, true),
    ]);
    Instruction {
        program_id: SWIG,
        accounts,
        data: vec![11, 0, 1, 2, 3],
    }
}

fn compute_unit_limit() -> Instruction {
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data: vec![2, 1, 0, 0, 0],
    }
}

fn prepared(message: VersionedMessage) -> PreparedTransaction {
    PreparedTransaction {
        transaction: VersionedTransaction {
            signatures: vec![
                Signature::default();
                usize::from(message.header().num_required_signatures)
            ],
            message,
        },
        wallet: None,
        expires_at: None,
        network: None,
        recent_blockhash: Some(BLOCKHASH),
        signature_requests: vec![],
        participant_set_approval_plan: None,
        oracle_quote_requirement: None,
        oracle_quote: None,
    }
}

fn legacy(instructions: &[Instruction]) -> PreparedTransaction {
    prepared(VersionedMessage::Legacy(
        legacy::Message::new_with_blockhash(instructions, Some(&FEE_PAYER), &BLOCKHASH),
    ))
}

fn programs(prepared: &PreparedTransaction) -> Option<Vec<Pubkey>> {
    let message = &prepared.transaction.message;
    message
        .instructions()
        .iter()
        .map(|instruction| {
            message
                .static_account_keys()
                .get(usize::from(instruction.program_id_index))
                .copied()
        })
        .collect()
}

/// The attached transaction passes the runtime's structural checks and survives the wire.
fn assert_wire_form(prepared: &PreparedTransaction) -> Result<(), Box<dyn Error>> {
    prepared.transaction.sanitize()?;
    let decoded: VersionedTransaction =
        bincode::deserialize(&bincode::serialize(&prepared.transaction)?)?;
    assert_eq!(decoded, prepared.transaction);
    Ok(())
}

fn instruction_data(prepared: &PreparedTransaction, index: usize) -> Option<&[u8]> {
    prepared
        .transaction
        .message
        .instructions()
        .get(index)
        .map(|instruction| instruction.data.as_slice())
}

#[test]
fn inserts_the_quote_right_before_sign_v2_as_a_read_only_unsigned_program(
) -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;
    let before = legacy(&[sign_v2(&[RECIPIENT])]);

    let result = attach_oracle_quote(&before, &quote)?;

    let original = &before.transaction.message;
    let attached = &result.transaction.message;
    assert_eq!(programs(&result), Some(vec![ED25519, SWIG]));
    let [quote_instruction, swig_instruction] = attached.instructions() else {
        return Err("expected two instructions".into());
    };
    assert!(quote_instruction.accounts.is_empty());
    assert_eq!(quote_instruction.data, quote.instruction_data);
    assert_eq!(Some(swig_instruction), original.instructions().first());
    assert_eq!(
        *attached.header(),
        MessageHeader {
            num_readonly_unsigned_accounts: original.header().num_readonly_unsigned_accounts + 1,
            ..*original.header()
        }
    );
    assert_eq!(
        attached.static_account_keys(),
        [original.static_account_keys(), &[ED25519]].concat()
    );
    assert_eq!(result.oracle_quote, Some(quote.clone()));
    assert_eq!(result.recent_blockhash, Some(BLOCKHASH));
    assert_wire_form(&result)?;

    let mut unsigned = before.clone();
    unsigned.transaction.signatures.clear();
    assert_eq!(
        attach_oracle_quote(&unsigned, &quote)?
            .transaction
            .signatures,
        vec![Signature::default(); 3]
    );
    Ok(())
}

#[test]
fn places_the_quote_before_the_secp256r1_instruction_sign_v2_reads_right_before_it(
) -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;
    let verify = Instruction {
        program_id: SECP256R1,
        accounts: vec![],
        data: vec![1, 0, 7, 7],
    };

    let once = attach_oracle_quote(
        &legacy(&[compute_unit_limit(), verify, sign_v2(&[])]),
        &quote,
    )?;

    assert_eq!(
        programs(&once),
        Some(vec![COMPUTE_BUDGET, ED25519, SECP256R1, SWIG])
    );
    let mut newer = quote.clone();
    newer.instruction_data[200] ^= 1;
    let twice = attach_oracle_quote(&once, &newer)?;
    assert_eq!(programs(&twice), programs(&once));
    assert_eq!(
        instruction_data(&twice, 1),
        Some(newer.instruction_data.as_slice())
    );
    assert_eq!(instruction_data(&twice, 2), Some([1, 0, 7, 7].as_slice()));
    assert_wire_form(&twice)
}

#[test]
fn refreshing_replaces_the_quote_in_place() -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;
    let once = attach_oracle_quote(&legacy(&[sign_v2(&[])]), &quote)?;
    let mut newer = quote.clone();
    newer.instruction_data[200] ^= 1;

    let twice = attach_oracle_quote(&once, &newer)?;

    assert_eq!(programs(&twice), Some(vec![ED25519, SWIG]));
    assert_eq!(
        instruction_data(&twice, 0),
        Some(newer.instruction_data.as_slice())
    );
    assert_eq!(
        twice.transaction.message.static_account_keys(),
        once.transaction.message.static_account_keys()
    );
    assert_eq!(
        twice.transaction.message.header(),
        once.transaction.message.header()
    );
    assert_eq!(twice.oracle_quote, Some(newer));
    assert_wire_form(&twice)
}

#[test]
fn keeps_an_ed25519_instruction_that_is_not_a_quote_and_reuses_its_program_key(
) -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;
    let other = Instruction {
        program_id: ED25519,
        accounts: vec![],
        data: vec![1],
    };
    let before = legacy(&[other, sign_v2(&[])]);

    let result = attach_oracle_quote(&before, &quote)?;

    assert_eq!(programs(&result), Some(vec![ED25519, ED25519, SWIG]));
    assert_eq!(instruction_data(&result, 0), Some([1].as_slice()));
    assert_eq!(
        instruction_data(&result, 1),
        Some(quote.instruction_data.as_slice())
    );
    assert_eq!(
        result.transaction.message.static_account_keys(),
        before.transaction.message.static_account_keys()
    );
    assert_eq!(
        result.transaction.message.header(),
        before.transaction.message.header()
    );
    assert_wire_form(&result)
}

#[test]
fn keeps_address_lookup_table_accounts_pointing_at_the_same_keys() -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;
    let table = AddressLookupTableAccount {
        key: Pubkey::new_from_array([9; 32]),
        addresses: vec![RECIPIENT, Pubkey::new_from_array([10; 32])],
    };
    let before = prepared(VersionedMessage::V0(v0::Message::try_compile(
        &FEE_PAYER,
        &[sign_v2(&[RECIPIENT])],
        std::slice::from_ref(&table),
        BLOCKHASH,
    )?));

    let result = attach_oracle_quote(&before, &quote)?;

    assert_eq!(
        before
            .transaction
            .message
            .address_table_lookups()
            .map(<[_]>::len),
        Some(1)
    );
    assert_eq!(programs(&result), Some(vec![ED25519, SWIG]));
    assert_eq!(
        resolved_accounts(&result, 1, &table)?,
        resolved_accounts(&before, 0, &table)?
    );
    assert_eq!(
        result.transaction.message.address_table_lookups(),
        before.transaction.message.address_table_lookups()
    );
    assert_eq!(
        result.transaction.message.static_account_keys().last(),
        Some(&ED25519)
    );
    assert_wire_form(&result)
}

#[test]
fn refuses_a_transaction_whose_lookup_indexes_cannot_move_up() -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;
    let looked_up: Vec<Pubkey> = (0..248_u16)
        .map(|index| {
            let mut key = [11; 32];
            key[..2].copy_from_slice(&index.to_le_bytes());
            Pubkey::new_from_array(key)
        })
        .collect();
    let table = AddressLookupTableAccount {
        key: Pubkey::new_from_array([9; 32]),
        addresses: looked_up.clone(),
    };
    let before = prepared(VersionedMessage::V0(v0::Message::try_compile(
        &FEE_PAYER,
        &[sign_v2(&looked_up)],
        std::slice::from_ref(&table),
        BLOCKHASH,
    )?));
    let message = &before.transaction.message;
    let lookups: usize = message
        .address_table_lookups()
        .unwrap_or_default()
        .iter()
        .map(|lookup| lookup.writable_indexes.len() + lookup.readonly_indexes.len())
        .sum();
    assert_eq!(message.static_account_keys().len() + lookups, 256);

    assert_eq!(
        attach_oracle_quote(&before, &quote).err(),
        Some(AttachOracleQuoteError::TransactionTooLarge)
    );
    Ok(())
}

fn resolved_accounts(
    prepared: &PreparedTransaction,
    instruction: usize,
    table: &AddressLookupTableAccount,
) -> Result<Vec<Pubkey>, Box<dyn Error>> {
    let message = &prepared.transaction.message;
    let lookups = message.address_table_lookups().unwrap_or_default();
    let mut keys = message.static_account_keys().to_vec();
    for index in lookups
        .iter()
        .flat_map(|lookup| &lookup.writable_indexes)
        .chain(lookups.iter().flat_map(|lookup| &lookup.readonly_indexes))
    {
        keys.push(
            *table
                .addresses
                .get(usize::from(*index))
                .ok_or("table index")?,
        );
    }
    message
        .instructions()
        .get(instruction)
        .ok_or("instruction")?
        .accounts
        .iter()
        .map(|index| {
            keys.get(usize::from(*index))
                .copied()
                .ok_or_else(|| "account index".into())
        })
        .collect()
}

#[test]
fn refuses_a_signed_transaction_one_without_sign_v2_and_one_too_large() -> Result<(), Box<dyn Error>>
{
    let quote = reference_quote()?;
    let mut signed = legacy(&[sign_v2(&[])]);
    signed.transaction.signatures[0] = Signature::from([1; 64]);
    assert_eq!(
        attach_oracle_quote(&signed, &quote).err(),
        Some(AttachOracleQuoteError::TransactionSigned)
    );

    assert_eq!(
        attach_oracle_quote(&legacy(&[compute_unit_limit()]), &quote).err(),
        Some(AttachOracleQuoteError::SignV2Missing)
    );

    let bulky = Instruction {
        program_id: SWIG,
        accounts: vec![],
        data: vec![7; 650],
    };
    let bulky = legacy(&[bulky, sign_v2(&[])]);
    assert!(bincode::serialized_size(&bulky.transaction)? <= 1232);
    assert_eq!(
        attach_oracle_quote(&bulky, &quote).err(),
        Some(AttachOracleQuoteError::TransactionTooLarge)
    );
    Ok(())
}
