use crate::{accounts::create_pda, error::MarketError, state::Market};
use borsh::BorshSerialize;
use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, program::invoke,
    program_error::ProgramError, program_pack::Pack, pubkey::Pubkey,
};

#[inline(never)]
pub fn process(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [payer, market, mint, token, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (market_key, market_bump) = Pubkey::find_program_address(&[b"market"], program_id);
    let (mint_key, mint_bump) = Pubkey::find_program_address(&[b"cash"], program_id);
    if market.key != &market_key
        || mint.key != &mint_key
        || token.key != &spl_token::ID
        || !token.executable
        || !mint.is_writable
        || !market.is_writable
    {
        return Err(MarketError::InvalidAccount.into());
    }
    create_pda(
        &[payer.clone(), market.clone(), system.clone()],
        &[b"market", &[market_bump]],
        Market::LEN,
        program_id,
    )?;
    create_pda(
        &[payer.clone(), mint.clone(), system.clone()],
        &[b"cash", &[mint_bump]],
        spl_token::state::Mint::LEN,
        &spl_token::ID,
    )?;
    invoke(
        &spl_token::instruction::initialize_mint2(&spl_token::ID, mint.key, market.key, None, 6)?,
        &[mint.clone(), token.clone()],
    )?;
    Market::new().serialize(&mut &mut market.try_borrow_mut_data()?[..])?;
    Ok(())
}
