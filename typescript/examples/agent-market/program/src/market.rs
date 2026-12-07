use crate::{error::MarketError, state::*};
use solana_program::{hash::hashv, program_error::ProgramError};

// Deliberately predictable demo noise, NOT secure randomness or a price oracle.
// Every trade affects its own asset, its theme (4/3/3), and the whole board.
pub fn move_prices(
    market: &mut Market,
    asset: u8,
    buy: bool,
    slot: u64,
) -> Result<(), ProgramError> {
    let selected = usize::from(asset);
    if selected >= ASSET_COUNT {
        return Err(MarketError::InvalidTrade.into());
    }
    let noise = hashv(&[
        &slot.to_le_bytes(),
        &market.trades.to_le_bytes(),
        &[asset, u8::from(buy)],
    ])
    .to_bytes();
    let broad = i64::from(noise[0] % 31) - 15;
    let selected_theme = if selected < 4 {
        0
    } else if selected < 7 {
        1
    } else {
        2
    };
    market.previous = market.prices;
    for (index, price) in market.prices.iter_mut().enumerate() {
        let theme = if index < 4 {
            0
        } else if index < 7 {
            1
        } else {
            2
        };
        let feedback = if index == selected {
            35
        } else if theme == selected_theme {
            12
        } else {
            3
        };
        let shock = i64::from(*noise.get(index + 1).ok_or(MarketError::InvalidState)? % 17) - 8;
        let basis_points = 10_000 + broad + shock + if buy { feedback } else { -feedback };
        let moved = u128::from(*price)
            .checked_mul(u128::try_from(basis_points).map_err(|_| MarketError::Overflow)?)
            .and_then(|value| value.checked_div(10_000))
            .ok_or(MarketError::Overflow)?;
        *price = u64::try_from(moved)
            .map_err(|_| MarketError::Overflow)?
            .clamp(MIN_PRICE, MAX_PRICE);
    }
    Ok(())
}
