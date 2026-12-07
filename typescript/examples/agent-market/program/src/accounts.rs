use crate::error::MarketError;
use solana_program::{
    account_info::AccountInfo, program::invoke_signed, program_error::ProgramError, pubkey::Pubkey,
    rent::Rent, sysvar::Sysvar,
};
use solana_system_interface::{instruction, program as system_program};

// Supports pre-funded PDAs so an unsolicited lamport cannot block enrollment.
// Caller supplies payer, target, System Program, and the complete PDA seeds.
pub fn create_pda(
    accounts: &[AccountInfo],
    seeds: &[&[u8]],
    size: usize,
    owner: &Pubkey,
) -> Result<(), ProgramError> {
    let [payer, target, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer
        || !payer.is_writable
        || !target.is_writable
        || payer.key == target.key
        || system.key != &system_program::ID
        || !system.executable
        || target.owner != &system_program::ID
        || !target.data_is_empty()
    {
        return Err(MarketError::InvalidAccount.into());
    }
    let minimum = Rent::get()?.minimum_balance(size);
    let top_up = minimum.saturating_sub(target.lamports());
    if top_up > 0 {
        invoke_signed(
            &instruction::transfer(payer.key, target.key, top_up),
            accounts,
            &[],
        )?;
    }
    invoke_signed(
        &instruction::allocate(
            target.key,
            u64::try_from(size).map_err(|_| MarketError::Overflow)?,
        ),
        accounts,
        &[seeds],
    )?;
    invoke_signed(&instruction::assign(target.key, owner), accounts, &[seeds])
}
