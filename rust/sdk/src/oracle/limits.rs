use crate::types::{SwigRole, SwigRolePermission};

const MICRO_USD_PER_USD: u64 = 1_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
#[error(
    "USD amount must be a decimal string with at most 6 decimal places that fits in u64 micro-USD"
)]
pub struct InvalidUsdAmount;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OracleBudget {
    /// The role holds no oracle limit.
    NotLimited,
    /// All and AllButManageAuthority roles skip the oracle check.
    NotEnforced,
    Limited {
        remaining_micro_usd: u64,
    },
}

pub fn usd_to_micro_usd(usd: &str) -> Result<u64, InvalidUsdAmount> {
    let (whole, fraction) = usd.split_once('.').unwrap_or((usd, "0"));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole)
        || (whole.len() > 1 && whole.starts_with('0'))
        || !digits(fraction)
        || fraction.len() > 6
    {
        return Err(InvalidUsdAmount);
    }
    let whole: u64 = whole.parse().map_err(|_| InvalidUsdAmount)?;
    let fraction: u64 = format!("{fraction:0<6}")
        .parse()
        .map_err(|_| InvalidUsdAmount)?;
    whole
        .checked_mul(MICRO_USD_PER_USD)
        .and_then(|micros| micros.checked_add(fraction))
        .ok_or(InvalidUsdAmount)
}

pub fn micro_usd_to_usd(micro_usd: u64) -> String {
    let whole = micro_usd / MICRO_USD_PER_USD;
    let fraction = format!("{:06}", micro_usd % MICRO_USD_PER_USD);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        whole.to_string()
    } else {
        format!("{whole}.{fraction}")
    }
}

/// What the role can still spend at `slot`, charged the way SignV2 charges it.
pub fn remaining_oracle_budget(role: &SwigRole, slot: u64) -> OracleBudget {
    if role.actions.iter().any(|action| {
        matches!(
            action.permission,
            SwigRolePermission::All | SwigRolePermission::AllButManageAuthority
        )
    }) {
        return OracleBudget::NotEnforced;
    }
    role.actions
        .iter()
        .filter_map(|action| match action.permission {
            SwigRolePermission::OracleLimit { amount } => Some(amount),
            SwigRolePermission::OracleRecurringLimit {
                recurring_amount,
                window,
                last_reset,
                current_amount,
            } => Some(if slot.saturating_sub(last_reset) > window {
                recurring_amount
            } else {
                current_amount
            }),
            _ => None,
        })
        .min()
        .map_or(OracleBudget::NotLimited, |remaining_micro_usd| {
            OracleBudget::Limited {
                remaining_micro_usd,
            }
        })
}

#[cfg(test)]
#[path = "../../tests/oracle/limits.rs"]
mod tests;
