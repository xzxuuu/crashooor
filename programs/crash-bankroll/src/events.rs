use {
    crate::state::{BetStatus, RoundState},
    anchor_lang::prelude::*,
};

#[event]
pub struct DepositEvent {
    pub depositor: Pubkey,
    pub hsol_mint: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub hsol_supply: u64,
}

#[event]
pub struct HouseFundedEvent {
    pub funder: Pubkey,
    pub amount: u64,
    pub previous_surplus: u64,
    pub remaining_supply: u64,
}

#[event]
pub struct HouseSweptEvent {
    pub beneficiary: Pubkey,
    pub amount: u64,
    pub remaining_supply: u64,
}

#[event]
pub struct WithdrawalRequestedEvent {
    pub owner: Pubkey,
    pub amount: u64,
    pub requested_at: i64,
    pub unlock_at: i64,
}

#[event]
pub struct WithdrawalCanceledEvent {
    pub owner: Pubkey,
    pub amount: u64,
}

#[event]
pub struct WithdrawalCompletedEvent {
    pub owner: Pubkey,
    pub amount: u64,
    pub remaining_hsol_supply: u64,
}

#[event]
pub struct SeedBatchInitializedEvent {
    pub chain_domain: Vec<u8>,
    pub root: [u8; 32],
    pub start_index: u64,
    pub end_index: u64,
    pub depth: u8,
    pub tree_size: u64,
    pub leaf_count: u64,
}

#[event]
pub struct GameRoundCommittedEvent {
    pub round_id: u64,
    pub authority: Pubkey,
    pub seed_commitment: [u8; 32],
    pub merkle_root: [u8; 32],
    pub merkle_leaf_index: u64,
    pub merkle_depth: u8,
    pub merkle_tree_size: u64,
    pub merkle_path_bits: u32,
    pub vault_snapshot_lamports: u64,
    pub payout_cap_lamports: u64,
    pub betting_ends_at: i64,
    pub finalization_deadline: i64,
}

#[event]
pub struct GameRoundFinalizedEvent {
    pub round_id: u64,
    pub seed: [u8; 32],
    pub seed_commitment: [u8; 32],
    pub outcome_u: u64,
    pub crash_bps: u32,
    pub instant_crash: bool,
    pub crash_time_millis: u64,
    pub finalized_at: i64,
}

#[event]
pub struct BetPlacedEvent {
    pub round_id: u64,
    pub player: Pubkey,
    pub stake_lamports: u64,
    pub auto_cashout_bps: u32,
    pub max_payout_lamports: u64,
}

#[event]
pub struct BetSettledEvent {
    pub round_id: u64,
    pub player: Pubkey,
    pub stake_lamports: u64,
    pub gross_payout_lamports: u64,
    pub status: BetStatus,
    pub house_pnl_delta: i128,
}

#[event]
pub struct BetRefundedEvent {
    pub round_id: u64,
    pub player: Pubkey,
    pub stake_lamports: u64,
}

#[event]
pub struct RoundStateChangedEvent {
    pub round_id: u64,
    pub previous_state: RoundState,
    pub current_state: RoundState,
}
