use crate::{accounts::create_pda, error::MarketError, state::*};
use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, program::invoke_signed,
    program_error::ProgramError, program_pack::Pack, pubkey::Pubkey,
};

#[inline(never)]
pub fn process(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [payer, wallet, portfolio, market, mint, cash, token, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (market_key, market_bump) = Pubkey::find_program_address(&[b"market"], program_id);
    let (mint_key, _) = Pubkey::find_program_address(&[b"cash"], program_id);
    let (portfolio_key, bump) =
        Pubkey::find_program_address(&[b"portfolio", wallet.key.as_ref()], program_id);
    if !wallet.is_signer
        || !cash.is_writable
        || !mint.is_writable
        || market.key != &market_key
        || market.owner != program_id
        || portfolio.key != &portfolio_key
        || mint.key != &mint_key
        || mint.owner != &spl_token::ID
        || token.key != &spl_token::ID
        || !token.executable
        || cash.owner != &spl_token::ID
    {
        return Err(MarketError::InvalidAccount.into());
    }
    let board = Market::try_from_slice(&market.try_borrow_data()?)
        .map_err(|_| MarketError::InvalidState)?;
    let cash_state = spl_token::state::Account::unpack(&cash.try_borrow_data()?)?;
    if board.tag != MARKET_TAG || cash_state.mint != mint_key || cash_state.owner != *wallet.key {
        return Err(MarketError::InvalidAccount.into());
    }
    create_pda(
        &[payer.clone(), portfolio.clone(), system.clone()],
        &[b"portfolio", wallet.key.as_ref(), &[bump]],
        Portfolio::LEN,
        program_id,
    )?;
    invoke_signed(
        &spl_token::instruction::mint_to_checked(
            &spl_token::ID,
            mint.key,
            cash.key,
            market.key,
            &[],
            STARTING_CASH,
            6,
        )?,
        &[mint.clone(), cash.clone(), market.clone(), token.clone()],
        &[&[b"market", &[market_bump]]],
    )?;
    Portfolio {
        tag: PORTFOLIO_TAG,
        wallet: wallet.key.to_bytes(),
        trades: 0,
        shares: [0; ASSET_COUNT],
    }
    .serialize(&mut &mut portfolio.try_borrow_mut_data()?[..])?;
    Ok(())
}
