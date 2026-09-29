pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd");

#[program]
pub mod crash_bankroll {
    use super::*;

    pub fn initialize_house(
        ctx: Context<InitializeHouse>,
        min_round_duration_seconds: u64,
        finalization_timeout_seconds: u64,
    ) -> Result<()> {
        instructions::handle_initialize_house(
            ctx,
            min_round_duration_seconds,
            finalization_timeout_seconds,
        )
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        instructions::handle_deposit(ctx, amount)
    }

    /// Adds lamports to the vault without minting hSOL, creating the surplus
    /// that place_bet is measured against. See `handle_fund_house` for why this
    /// is separate from deposit.
    pub fn fund_house(ctx: Context<FundHouse>, amount: u64) -> Result<()> {
        instructions::handle_fund_house(ctx, amount)
    }

    pub fn sweep_house(ctx: Context<SweepHouse>) -> Result<()> {
        instructions::handle_sweep_house(ctx)
    }

    pub fn initialize_seed_batch(
        ctx: Context<InitializeSeedBatch>,
        root: [u8; 32],
        start_index: u64,
        leaf_count: u64,
        depth: u8,
    ) -> Result<()> {
        instructions::handle_initialize_seed_batch(ctx, root, start_index, leaf_count, depth)
    }

    pub fn commit_game_round(
        ctx: Context<CommitGameRound>,
        round_id: u64,
        seed_commitment: [u8; 32],
        merkle_siblings: [[u8; 32]; MAX_MERKLE_PROOF_LEVELS],
        betting_duration_seconds: u64,
    ) -> Result<()> {
        instructions::handle_commit_game_round(
            ctx,
            round_id,
            seed_commitment,
            merkle_siblings,
            betting_duration_seconds,
        )
    }

    pub fn close_betting(ctx: Context<CloseBetting>, round_id: u64) -> Result<()> {
        instructions::handle_close_betting(ctx, round_id)
    }

    pub fn finalize_round(
        ctx: Context<FinalizeRound>,
        round_id: u64,
        seed: [u8; 32],
    ) -> Result<()> {
        instructions::handle_finalize_round(ctx, round_id, seed)
    }

    pub fn place_bet(
        ctx: Context<PlaceBet>,
        round_id: u64,
        stake_lamports: u64,
        auto_cashout_bps: u32,
    ) -> Result<()> {
        instructions::handle_place_bet(ctx, round_id, stake_lamports, auto_cashout_bps)
    }

    pub fn settle_cashout(ctx: Context<SettleCashout>, round_id: u64) -> Result<()> {
        instructions::handle_settle_cashout(ctx, round_id)
    }

    pub fn expire_round(ctx: Context<ExpireRound>, round_id: u64) -> Result<()> {
        instructions::handle_expire_round(ctx, round_id)
    }

    pub fn complete_round(ctx: Context<CompleteRound>, round_id: u64) -> Result<()> {
        instructions::handle_complete_round(ctx, round_id)
    }

    pub fn refund_expired_round(ctx: Context<RefundExpiredRound>, round_id: u64) -> Result<()> {
        instructions::handle_refund_expired_round(ctx, round_id)
    }

    /// Requests a withdrawal. cooldown_seconds defaults to 24 hours in clients;
    /// passing a shorter value is only meaningful for testing and the program
    /// floors it at MIN_WITHDRAWAL_COOLDOWN_SECONDS.
    pub fn request_withdraw(
        ctx: Context<RequestWithdraw>,
        amount: u64,
        cooldown_seconds: u64,
    ) -> Result<()> {
        instructions::handle_request_withdraw(ctx, amount, cooldown_seconds)
    }

    pub fn cancel_withdraw(ctx: Context<CancelWithdraw>) -> Result<()> {
        instructions::handle_cancel_withdraw(ctx)
    }

    pub fn withdraw(ctx: Context<Withdraw>) -> Result<()> {
        instructions::handle_withdraw(ctx)
    }
}

#[cfg(test)]
mod stack_budget {
    use {super::*, core::mem::size_of};

    const ACCOUNTS_BUDGET_BYTES: usize = 1_536;

    fn init_contexts() -> Vec<(&'static str, usize)> {
        vec![("CommitGameRound", size_of::<CommitGameRound<'static>>())]
    }

    fn accounts_frames() -> Vec<(&'static str, usize)> {
        let mut frames = init_contexts();
        frames.extend(vec![
            ("InitializeHouse", size_of::<InitializeHouse<'static>>()),
            ("Deposit", size_of::<Deposit<'static>>()),
            ("SweepHouse", size_of::<SweepHouse<'static>>()),
            (
                "InitializeSeedBatch",
                size_of::<InitializeSeedBatch<'static>>(),
            ),
            ("CommitGameRound", size_of::<CommitGameRound<'static>>()),
            ("CloseBetting", size_of::<CloseBetting<'static>>()),
            ("FinalizeRound", size_of::<FinalizeRound<'static>>()),
            ("PlaceBet", size_of::<PlaceBet<'static>>()),
            ("SettleCashout", size_of::<SettleCashout<'static>>()),
            ("ExpireRound", size_of::<ExpireRound<'static>>()),
            ("CompleteRound", size_of::<CompleteRound<'static>>()),
            (
                "RefundExpiredRound",
                size_of::<RefundExpiredRound<'static>>(),
            ),
            ("RequestWithdraw", size_of::<RequestWithdraw<'static>>()),
            ("CancelWithdraw", size_of::<CancelWithdraw<'static>>()),
            ("Withdraw", size_of::<Withdraw<'static>>()),
        ]);
        frames
    }

    #[test]
    fn accounts_structs_stay_within_the_stack_budget() {
        let mut oversized: Vec<(&str, usize)> = accounts_frames()
            .into_iter()
            .filter(|(_, bytes)| *bytes > ACCOUNTS_BUDGET_BYTES)
            .collect();
        oversized.sort();
        assert!(
            oversized.is_empty(),
            "accounts structs above their stack budget: {oversized:?}"
        );
    }

    #[test]
    fn hot_path_contexts_do_not_embed_round_state() {
        let round_bytes = size_of::<GameRound>();
        for (name, bytes) in [
            ("PlaceBet", size_of::<PlaceBet<'static>>()),
            ("SettleCashout", size_of::<SettleCashout<'static>>()),
            (
                "RefundExpiredRound",
                size_of::<RefundExpiredRound<'static>>(),
            ),
            ("CloseBetting", size_of::<CloseBetting<'static>>()),
            ("ExpireRound", size_of::<ExpireRound<'static>>()),
            ("CompleteRound", size_of::<CompleteRound<'static>>()),
            ("FinalizeRound", size_of::<FinalizeRound<'static>>()),
        ] {
            assert!(
                bytes < round_bytes,
                "{name} holds {bytes} bytes which is at least the {round_bytes} byte GameRound"
            );
        }
    }
}
