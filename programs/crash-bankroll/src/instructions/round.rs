use {
    super::util::{timestamp_after, validate_vault},
    crate::{
        constants::*,
        error::CrashBankrollError,
        events::{GameRoundCommittedEvent, GameRoundFinalizedEvent, RoundStateChangedEvent},
        math::{
            deadline_at_or_after, derive_outcome, merkle_path_bits, round_payout_cap,
            seed_commitment, verify_merkle_chain,
        },
        state::{GameRound, HouseBankroll, LazyGameRound, RoundState},
    },
    anchor_lang::prelude::*,
};

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct CommitGameRound<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        has_one = authority,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_VAULT_SEED],
        bump = house.vault_bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + GameRound::INIT_SPACE,
        seeds = [GAME_ROUND_SEED, round_id.to_le_bytes().as_ref()],
        bump
    )]
    pub round: Account<'info, GameRound>,
    pub system_program: Program<'info, System>,
}

pub fn handle_commit_game_round(
    ctx: Context<CommitGameRound>,
    round_id: u64,
    seed_commitment: [u8; 32],
    merkle_siblings: [[u8; 32]; MAX_MERKLE_PROOF_LEVELS],
    betting_duration_seconds: u64,
) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.house.authority,
        ctx.accounts.authority.key(),
        CrashBankrollError::Unauthorized
    );
    require!(
        !ctx.accounts.house.has_active_round,
        CrashBankrollError::ActiveRoundExists
    );
    require!(
        round_id == ctx.accounts.house.next_round_id,
        CrashBankrollError::SeedBatchCursorMismatch
    );
    require!(
        ctx.accounts.house.batch_initialized,
        CrashBankrollError::SeedBatchNotInitialized
    );
    require!(
        round_id == ctx.accounts.house.batch_next_index,
        CrashBankrollError::SeedBatchCursorMismatch
    );
    let merkle_leaf_index = round_id
        .checked_sub(ctx.accounts.house.batch_start_index)
        .ok_or(CrashBankrollError::SeedBatchCursorMismatch)?;
    require!(
        merkle_leaf_index < ctx.accounts.house.batch_leaf_count,
        CrashBankrollError::SeedBatchCursorMismatch
    );
    let merkle_depth = ctx.accounts.house.batch_depth;
    let merkle_tree_size = ctx.accounts.house.batch_tree_size;
    let merkle_path_bits = merkle_path_bits(merkle_leaf_index, merkle_depth)?;
    require!(
        betting_duration_seconds > 0,
        CrashBankrollError::ValueOutOfRange
    );
    verify_merkle_chain(
        &seed_commitment,
        &merkle_siblings,
        merkle_depth,
        merkle_leaf_index,
        &ctx.accounts.house.batch_root,
    )?;
    validate_vault(&ctx.accounts.vault.to_account_info())?;

    let now = Clock::get()?.unix_timestamp;
    let betting_ends_at = timestamp_after(now, betting_duration_seconds)?;
    let min_finalize_at = timestamp_after(now, ctx.accounts.house.min_round_duration_seconds)?;
    let timeout_deadline = timestamp_after(
        betting_ends_at,
        ctx.accounts.house.finalization_timeout_seconds,
    )?;
    let finalization_deadline = deadline_at_or_after(timeout_deadline, min_finalize_at);
    let vault_snapshot_lamports = ctx.accounts.vault.lamports();
    let payout_cap_lamports = round_payout_cap(vault_snapshot_lamports)?;
    let merkle_root = ctx.accounts.house.batch_root;

    require_eq!(
        ctx.accounts.round.version,
        0,
        CrashBankrollError::InvalidStateTransition
    );
    *ctx.accounts.round = GameRound {
        version: 1,
        bump: ctx.bumps.round,
        round_id,
        state: RoundState::Betting,
        authority: ctx.accounts.house.authority,
        seed_commitment,
        merkle_root,
        merkle_leaf_index,
        merkle_depth,
        merkle_tree_size,
        merkle_siblings,
        merkle_path_bits,
        betting_starts_at: now,
        betting_ends_at,
        min_finalize_at,
        finalization_deadline,
        vault_snapshot_lamports,
        payout_cap_lamports,
        total_stake: 0,
        reserved_payout: 0,
        actual_payout: 0,
        house_pnl: 0,
        bet_count: 0,
        settled_bets: 0,
        refunded_bets: 0,
        seed: [0u8; 32],
        outcome_u: 0,
        crash_bps: 0,
        instant_crash: false,
        crash_time_millis: 0,
        finalized_at: 0,
    };

    let next_index = ctx
        .accounts
        .house
        .batch_next_index
        .checked_add(1)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    let next_round_id = round_id
        .checked_add(1)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    ctx.accounts.house.batch_next_index = next_index;
    ctx.accounts.house.next_round_id = next_round_id;
    ctx.accounts.house.has_active_round = true;
    ctx.accounts.house.active_round_id = round_id;
    if next_index == ctx.accounts.house.batch_end_index {
        ctx.accounts.house.batch_initialized = false;
    }
    emit!(GameRoundCommittedEvent {
        round_id,
        authority: ctx.accounts.house.authority,
        seed_commitment,
        merkle_root,
        merkle_leaf_index,
        merkle_depth,
        merkle_tree_size,
        merkle_path_bits,
        vault_snapshot_lamports,
        payout_cap_lamports,
        betting_ends_at,
        finalization_deadline,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct CloseBetting<'info> {
    #[account(
        mut,
        seeds = [GAME_ROUND_SEED, round_id.to_le_bytes().as_ref()],
        bump
    )]
    pub round: LazyAccount<'info, GameRound>,
}

pub fn handle_close_betting(ctx: Context<CloseBetting>, round_id: u64) -> Result<()> {
    let (stored_round_id, stored_state, betting_ends_at) = {
        let round = ctx.accounts.round.load()?;
        (round.round_id, round.state, round.betting_ends_at)
    };
    require_eq!(
        stored_round_id,
        round_id,
        CrashBankrollError::InvalidStateTransition
    );
    match stored_state {
        RoundState::AwaitingFinalization | RoundState::Finalized | RoundState::Completed => {
            return Ok(())
        }
        RoundState::Expired => return Err(error!(CrashBankrollError::RoundExpired)),
        RoundState::Betting => {}
    }
    let now = Clock::get()?.unix_timestamp;
    require!(now >= betting_ends_at, CrashBankrollError::BettingStillOpen);
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.state = RoundState::AwaitingFinalization;
    }
    emit!(RoundStateChangedEvent {
        round_id,
        previous_state: stored_state,
        current_state: RoundState::AwaitingFinalization,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct FinalizeRound<'info> {
    #[account(
        mut,
        has_one = authority,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [GAME_ROUND_SEED, round_id.to_le_bytes().as_ref()],
        bump
    )]
    pub round: LazyAccount<'info, GameRound>,
}

pub fn handle_finalize_round(
    ctx: Context<FinalizeRound>,
    round_id: u64,
    seed: [u8; 32],
) -> Result<()> {
    let (
        stored_authority,
        stored_round_id,
        stored_state,
        min_finalize_at,
        finalization_deadline,
        merkle_root,
        merkle_depth,
        merkle_tree_size,
        merkle_leaf_index,
        stored_path_bits,
        merkle_siblings,
        committed_seed_commitment,
        bet_count,
    ) = {
        let round = ctx.accounts.round.load()?;
        (
            round.authority,
            round.round_id,
            round.state,
            round.min_finalize_at,
            round.finalization_deadline,
            round.merkle_root,
            round.merkle_depth,
            round.merkle_tree_size,
            round.merkle_leaf_index,
            round.merkle_path_bits,
            round.merkle_siblings,
            round.seed_commitment,
            round.bet_count,
        )
    };
    require_keys_eq!(
        stored_authority,
        ctx.accounts.authority.key(),
        CrashBankrollError::Unauthorized
    );
    require_eq!(
        stored_round_id,
        round_id,
        CrashBankrollError::InvalidStateTransition
    );
    match stored_state {
        RoundState::Finalized | RoundState::Completed => return Ok(()),
        RoundState::Expired => return Err(error!(CrashBankrollError::RoundExpired)),
        RoundState::Betting => return Err(error!(CrashBankrollError::BettingStillOpen)),
        RoundState::AwaitingFinalization => {}
    }
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= min_finalize_at,
        CrashBankrollError::FinalizationTooEarly
    );
    require!(
        now < finalization_deadline,
        CrashBankrollError::FinalizationWindowClosed
    );
    require!(
        ctx.accounts.house.has_active_round && ctx.accounts.house.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        merkle_root != [0u8; 32],
        CrashBankrollError::InvalidMerkleRoot
    );
    let expected_tree_size = 1u64
        .checked_shl(merkle_depth as u32)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    require_eq!(
        merkle_tree_size,
        expected_tree_size,
        CrashBankrollError::InvalidMerkleProofLength
    );
    let expected_path_bits = merkle_path_bits(merkle_leaf_index, merkle_depth)?;
    require_eq!(
        stored_path_bits,
        expected_path_bits,
        CrashBankrollError::InvalidMerklePathBits
    );
    verify_merkle_chain(
        &committed_seed_commitment,
        &merkle_siblings,
        merkle_depth,
        merkle_leaf_index,
        &merkle_root,
    )?;
    require!(
        seed_commitment(&seed) == committed_seed_commitment,
        CrashBankrollError::SeedCommitmentMismatch
    );
    let outcome = derive_outcome(&seed, round_id)?;
    let next_state = if bet_count == 0 {
        RoundState::Completed
    } else {
        RoundState::Finalized
    };
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.seed = seed;
        round.outcome_u = outcome.outcome_u;
        round.crash_bps = outcome.crash_bps;
        round.instant_crash = outcome.instant_crash;
        round.crash_time_millis = outcome.crash_time_millis;
        round.finalized_at = now;
        round.state = next_state;
    }
    if bet_count == 0 {
        ctx.accounts.house.clear_active_round(round_id)?;
    }
    emit!(GameRoundFinalizedEvent {
        round_id,
        seed,
        seed_commitment: committed_seed_commitment,
        outcome_u: outcome.outcome_u,
        crash_bps: outcome.crash_bps,
        instant_crash: outcome.instant_crash,
        crash_time_millis: outcome.crash_time_millis,
        finalized_at: now,
    });
    if bet_count == 0 {
        emit!(RoundStateChangedEvent {
            round_id,
            previous_state: stored_state,
            current_state: RoundState::Completed,
        });
    }
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct ExpireRound<'info> {
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    #[account(
        mut,
        seeds = [GAME_ROUND_SEED, round_id.to_le_bytes().as_ref()],
        bump
    )]
    pub round: LazyAccount<'info, GameRound>,
}

pub fn handle_expire_round(ctx: Context<ExpireRound>, round_id: u64) -> Result<()> {
    let (stored_round_id, stored_state, finalization_deadline, bet_count) = {
        let round = ctx.accounts.round.load()?;
        (
            round.round_id,
            round.state,
            round.finalization_deadline,
            round.bet_count,
        )
    };
    require_eq!(
        stored_round_id,
        round_id,
        CrashBankrollError::InvalidStateTransition
    );
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= finalization_deadline,
        CrashBankrollError::FinalizationTooEarly
    );
    if stored_state == RoundState::Expired {
        if bet_count == 0
            && ctx.accounts.house.has_active_round
            && ctx.accounts.house.active_round_id == round_id
        {
            ctx.accounts.house.clear_active_round(round_id)?;
        }
        return Ok(());
    }
    require!(
        matches!(
            stored_state,
            RoundState::Betting | RoundState::AwaitingFinalization
        ),
        CrashBankrollError::RoundExpired
    );
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.state = RoundState::Expired;
    }
    if bet_count == 0 {
        ctx.accounts.house.clear_active_round(round_id)?;
    }
    emit!(RoundStateChangedEvent {
        round_id,
        previous_state: stored_state,
        current_state: RoundState::Expired,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct CompleteRound<'info> {
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    #[account(
        mut,
        seeds = [GAME_ROUND_SEED, round_id.to_le_bytes().as_ref()],
        bump
    )]
    pub round: LazyAccount<'info, GameRound>,
}

pub fn handle_complete_round(ctx: Context<CompleteRound>, round_id: u64) -> Result<()> {
    let (stored_state, all_bets_terminal) = {
        let round = ctx.accounts.round.load()?;
        (round.state, round.all_bets_terminal())
    };
    if stored_state == RoundState::Completed {
        return Ok(());
    }
    require!(
        ctx.accounts.house.has_active_round && ctx.accounts.house.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        stored_state == RoundState::Finalized,
        CrashBankrollError::InvalidStateTransition
    );
    require!(all_bets_terminal, CrashBankrollError::RoundHasUnsettledBets);
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.state = RoundState::Completed;
    }
    ctx.accounts.house.clear_active_round(round_id)?;
    emit!(RoundStateChangedEvent {
        round_id,
        previous_state: stored_state,
        current_state: RoundState::Completed,
    });
    Ok(())
}
