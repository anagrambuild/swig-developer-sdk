use crate::{error::MarketError, market::move_prices, state::*};
use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    sysvar::Sysvar,
};

#[inline(never)]
pub fn process(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    asset: u8,
    buy: bool,
    quantity: u64,
    limit: u64,
    nonce: u64,
) -> ProgramResult {
    let [wallet, portfolio, market, mint, cash, token] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (market_key, market_bump) = Pubkey::find_program_address(&[b"market"], program_id);
    let (mint_key, _) = Pubkey::find_program_address(&[b"cash"], program_id);
    let (portfolio_key, _) =
        Pubkey::find_program_address(&[b"portfolio", wallet.key.as_ref()], program_id);
    if !wallet.is_signer
        || !portfolio.is_writable
        || !market.is_writable
        || !mint.is_writable
        || !cash.is_writable
        || market.key != &market_key
        || market.owner != program_id
        || portfolio.key != &portfolio_key
        || portfolio.owner != program_id
        || mint.key != &mint_key
        || mint.owner != &spl_token::ID
        || cash.owner != &spl_token::ID
        || token.key != &spl_token::ID
        || !token.executable
    {
        return Err(MarketError::InvalidAccount.into());
    }
    if usize::from(asset) >= ASSET_COUNT || quantity == 0 || quantity > 1000 {
        return Err(MarketError::InvalidTrade.into());
    }
    let mut board = Market::try_from_slice(&market.try_borrow_data()?)
        .map_err(|_| MarketError::InvalidState)?;
    let mut position = Portfolio::try_from_slice(&portfolio.try_borrow_data()?)
        .map_err(|_| MarketError::InvalidState)?;
    let cash_state = spl_token::state::Account::unpack(&cash.try_borrow_data()?)?;
    if board.tag != MARKET_TAG
        || position.tag != PORTFOLIO_TAG
        || position.wallet != wallet.key.to_bytes()
        || cash_state.mint != mint_key
        || cash_state.owner != *wallet.key
    {
        return Err(MarketError::InvalidAccount.into());
    }
    if position.trades.checked_add(1) != Some(nonce) {
        return Err(MarketError::StaleNonce.into());
    }
    let price = *board
        .prices
        .get(usize::from(asset))
        .ok_or(MarketError::InvalidTrade)?;
    let amount = price.checked_mul(quantity).ok_or(MarketError::Overflow)?;
    if (buy && amount > limit) || (!buy && amount < limit) {
        return Err(MarketError::Slippage.into());
    }
    let shares = position
        .shares
        .get_mut(usize::from(asset))
        .ok_or(MarketError::InvalidTrade)?;
    *shares = if buy {
        shares.checked_add(quantity).ok_or(MarketError::Overflow)?
    } else {
        shares
            .checked_sub(quantity)
            .ok_or(MarketError::InsufficientShares)?
    };
    position.trades = nonce;
    board.trades = board.trades.checked_add(1).ok_or(MarketError::Overflow)?;
    let slot = Clock::get()?.slot;
    move_prices(&mut board, asset, buy, slot)?;
    let index = board.prices.iter().try_fold(0_u64, |sum, price| {
        sum.checked_add(*price).ok_or(MarketError::Overflow)
    })?;
    let history_index = usize::try_from(
        board.trades.checked_sub(1).ok_or(MarketError::Overflow)?
            % u64::try_from(HISTORY).map_err(|_| MarketError::Overflow)?,
    )
    .map_err(|_| MarketError::Overflow)?;
    *board
        .history
        .get_mut(history_index)
        .ok_or(MarketError::InvalidState)? = Trade {
        wallet: wallet.key.to_bytes(),
        sequence: board.trades,
        slot,
        asset,
        buy,
        quantity,
        price,
        index,
    };
    // Check all state and arithmetic before CPI. Solana rolls back the token
    // movement and these writes together if Swig rejects the enclosing call.
    if buy {
        invoke(
            &spl_token::instruction::burn_checked(
                &spl_token::ID,
                cash.key,
                mint.key,
                wallet.key,
                &[],
                amount,
                6,
            )?,
            &[cash.clone(), mint.clone(), wallet.clone(), token.clone()],
        )?;
    } else {
        invoke_signed(
            &spl_token::instruction::mint_to_checked(
                &spl_token::ID,
                mint.key,
                cash.key,
                market.key,
                &[],
                amount,
                6,
            )?,
            &[mint.clone(), cash.clone(), market.clone(), token.clone()],
            &[&[b"market", &[market_bump]]],
        )?;
    }
    board.serialize(&mut &mut market.try_borrow_mut_data()?[..])?;
    position.serialize(&mut &mut portfolio.try_borrow_mut_data()?[..])?;
    Ok(())
}
