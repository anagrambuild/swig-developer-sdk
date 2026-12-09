use solana_pubkey::Pubkey;

use super::{
    micro_usd_to_usd, remaining_oracle_budget, usd_to_micro_usd, InvalidUsdAmount, OracleBudget,
};
use crate::types::{SwigRole, SwigRoleAction, SwigRoleAuthority, SwigRolePermission};

fn role(permissions: Vec<SwigRolePermission>) -> SwigRole {
    SwigRole {
        role_id: 1,
        authority: SwigRoleAuthority::Ed25519 {
            public_key: Pubkey::new_from_array([1; 32]),
        },
        actions: permissions
            .into_iter()
            .enumerate()
            .map(|(index, permission)| SwigRoleAction {
                action_index: index as u32,
                permission,
            })
            .collect(),
    }
}

fn recurring(current_amount: u64) -> SwigRolePermission {
    SwigRolePermission::OracleRecurringLimit {
        recurring_amount: 50_000_000,
        window: 100,
        last_reset: 1_000,
        current_amount,
    }
}

#[test]
fn usd_strings_convert_to_micro_usd_exactly() {
    assert_eq!(usd_to_micro_usd("25"), Ok(25_000_000));
    assert_eq!(usd_to_micro_usd("25.5"), Ok(25_500_000));
    assert_eq!(usd_to_micro_usd("0.000001"), Ok(1));
    assert_eq!(usd_to_micro_usd("18446744073709.551615"), Ok(u64::MAX));
    for invalid in [
        "",
        "-1",
        "01",
        ".5",
        "1.",
        "1e3",
        "1.0000001",
        "1.2.3",
        " 1",
        "18446744073709.551616",
    ] {
        assert_eq!(
            usd_to_micro_usd(invalid),
            Err(InvalidUsdAmount),
            "{invalid}"
        );
    }
}

#[test]
fn micro_usd_formats_without_trailing_zeros() {
    assert_eq!(micro_usd_to_usd(25_500_000), "25.5");
    assert_eq!(micro_usd_to_usd(1), "0.000001");
    assert_eq!(micro_usd_to_usd(0), "0");
    assert_eq!(micro_usd_to_usd(u64::MAX), "18446744073709.551615");
}

#[test]
fn a_recurring_budget_refills_only_once_the_window_has_passed() {
    let limited = role(vec![SwigRolePermission::ProgramAll, recurring(40)]);
    assert_eq!(
        remaining_oracle_budget(&limited, 1_100),
        OracleBudget::Limited {
            remaining_micro_usd: 40
        }
    );
    assert_eq!(
        remaining_oracle_budget(&limited, 1_101),
        OracleBudget::Limited {
            remaining_micro_usd: 50_000_000
        }
    );
    assert_eq!(
        remaining_oracle_budget(&limited, 0),
        OracleBudget::Limited {
            remaining_micro_usd: 40
        }
    );
}

#[test]
fn a_role_holding_both_oracle_limits_can_spend_the_lower_of_them() {
    let both = |amount, current| {
        role(vec![
            SwigRolePermission::OracleLimit { amount },
            recurring(current),
        ])
    };
    for (amount, current, slot, remaining_micro_usd) in [
        (7_000_000, 9_000_000, 1_050, 7_000_000),
        (9_000_000, 7_000_000, 1_050, 7_000_000),
        (60_000_000, 7_000_000, 1_101, 50_000_000),
    ] {
        assert_eq!(
            remaining_oracle_budget(&both(amount, current), slot),
            OracleBudget::Limited {
                remaining_micro_usd
            }
        );
    }
}

#[test]
fn unrestricted_roles_and_roles_without_an_oracle_limit_are_not_limited_by_it() {
    for unrestricted in [
        SwigRolePermission::All,
        SwigRolePermission::AllButManageAuthority,
    ] {
        let role = role(vec![
            unrestricted,
            SwigRolePermission::OracleLimit { amount: 1 },
        ]);
        assert_eq!(remaining_oracle_budget(&role, 1), OracleBudget::NotEnforced);
    }
    assert_eq!(
        remaining_oracle_budget(&role(vec![SwigRolePermission::ProgramAll]), 1),
        OracleBudget::NotLimited
    );
}
