use anchor_lang::prelude::*;

#[constant]
pub const HOUSE_BANKROLL_SEED: &[u8] = b"house_bankroll";
#[constant]
pub const HOUSE_BANKROLL_VAULT_SEED: &[u8] = b"house_bankroll_vault";
#[constant]
pub const HSOL_MINT_SEED: &[u8] = b"hsol_mint";
#[constant]
pub const GAME_ROUND_SEED: &[u8] = b"game_round";
#[constant]
pub const USER_BET_SEED: &[u8] = b"user_bet";
#[constant]
pub const WITHDRAWAL_ESCROW_SEED: &[u8] = b"withdrawal_escrow";
#[constant]
pub const WITHDRAWAL_REQUEST_SEED: &[u8] = b"withdrawal";
#[constant]
pub const OUTCOME_DOMAIN: &[u8] = b"crash_bankroll/outcome/v1";
#[constant]
pub const CHAIN_DOMAIN: &[u8] = b"crash_bankroll/seed_chain/v1";
#[constant]
pub const BPS_DENOMINATOR: u64 = 10_000;
#[constant]
pub const PAYOUT_CAP_BPS: u64 = 100;
#[constant]
pub const INSTANT_CRASH_BPS: u64 = 150;
#[constant]
pub const MIN_AUTO_CASH_OUT_BPS: u32 = 10_000;
#[constant]
pub const MAX_AUTO_CASH_OUT_BPS: u32 = 999_999;
#[constant]
pub const MAX_CRASH_BPS: u32 = 1_000_000;
#[constant]
pub const WITHDRAWAL_COOLDOWN_SECONDS: i64 = 86_400;
/// The shortest cooldown a request may be created with. Kept far above zero so
/// an override can never turn the withdrawal path into an instant drain, and
/// well above the few seconds a test needs.
pub const MIN_WITHDRAWAL_COOLDOWN_SECONDS: i64 = 60;
#[constant]
pub const MAX_ROUND_DURATION_SECONDS: u64 = 604_800;
pub const MAX_MERKLE_PROOF_LEVELS: usize = 24;
