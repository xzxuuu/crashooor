use {
    super::util::validate_vault,
    crate::{
        constants::*,
        error::CrashBankrollError,
        events::{BetPlacedEvent, BetRefundedEvent, BetSettledEvent, RoundStateChangedEvent},
        math::{
            add_actual_payout, bankroll_is_consistent, checked_add_u64, checked_sub_u64, is_winner,
            requested_gross_payout, reserve_round_payout,
        },
        state::{BetStatus, GameRound, HouseBankroll, LazyGameRound, RoundState, UserBet},
    },
    anchor_lang::{prelude::*, system_program},
    anchor_spl::token::Mint,
};

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct PlaceBet<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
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
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_VAULT_SEED],
        bump = house.vault_bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        seeds = [HSOL_MINT_SEED],
        bump = house.mint_bump,
        mint::decimals = 9,
        mint::authority = house
    )]
    pub hsol_mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = player,
        space = 8 + UserBet::INIT_SPACE,
        seeds = [
            USER_BET_SEED,
            round_id.to_le_bytes().as_ref(),
            player.key().as_ref()
        ],
        bump
    )]
    pub bet: Account<'info, UserBet>,
    pub system_program: Program<'info, System>,
}

pub fn handle_place_bet(
    ctx: Context<PlaceBet>,
    round_id: u64,
    stake_lamports: u64,
    auto_cashout_bps: u32,
) -> Result<()> {
    require!(stake_lamports > 0, CrashBankrollError::ZeroAmount);
    let (
        stored_round_id,
        stored_state,
        betting_starts_at,
        betting_ends_at,
        round_reserved_payout,
        payout_cap_lamports,
        round_total_stake,
        round_bet_count,
    ) = {
        let round = ctx.accounts.round.load()?;
        (
            round.round_id,
            round.state,
            round.betting_starts_at,
            round.betting_ends_at,
            round.reserved_payout,
            round.payout_cap_lamports,
            round.total_stake,
            round.bet_count,
        )
    };
    require_eq!(
        stored_round_id,
        round_id,
        CrashBankrollError::InvalidStateTransition
    );
    require!(
        ctx.accounts.house.has_active_round && ctx.accounts.house.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        stored_state == RoundState::Betting,
        CrashBankrollError::BettingClosed
    );
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= betting_starts_at && now < betting_ends_at,
        CrashBankrollError::BettingClosed
    );
    validate_vault(&ctx.accounts.vault.to_account_info())?;
    let next_reserved = reserve_round_payout(
        stake_lamports,
        auto_cashout_bps as u64,
        round_reserved_payout,
        payout_cap_lamports,
    )?;
    let max_payout_lamports = requested_gross_payout(stake_lamports, auto_cashout_bps as u64)?;
    let next_house_reserved =
        checked_add_u64(ctx.accounts.house.reserved_payout, max_payout_lamports)?;
    let projected_vault = checked_add_u64(ctx.accounts.vault.lamports(), stake_lamports)?;
    require!(
        bankroll_is_consistent(
            projected_vault,
            ctx.accounts.hsol_mint.supply,
            next_house_reserved,
        ),
        CrashBankrollError::BankrollInsolvent
    );

    ctx.accounts.house.locked_sol = checked_add_u64(ctx.accounts.house.locked_sol, stake_lamports)?;
    ctx.accounts.house.reserved_payout = next_house_reserved;
    ctx.accounts.house.total_stake =
        checked_add_u64(ctx.accounts.house.total_stake, stake_lamports)?;
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.total_stake = checked_add_u64(round_total_stake, stake_lamports)?;
        round.reserved_payout = next_reserved;
        round.bet_count = round_bet_count
            .checked_add(1)
            .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    }

    require_eq!(
        ctx.accounts.bet.version,
        0,
        CrashBankrollError::DuplicateBet
    );
    *ctx.accounts.bet = UserBet {
        version: 1,
        bump: ctx.bumps.bet,
        round_id,
        player: ctx.accounts.player.key(),
        stake_lamports,
        auto_cashout_bps,
        max_payout_lamports,
        status: BetStatus::Pending,
        settled_at: 0,
    };

    ctx.accounts.house.enter_processing()?;
    let transfer_result = system_program::transfer(
        CpiContext::new(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.player.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
            },
        ),
        stake_lamports,
    );
    ctx.accounts.house.exit_processing();
    transfer_result?;
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(BetPlacedEvent {
        round_id,
        player: ctx.accounts.player.key(),
        stake_lamports,
        auto_cashout_bps,
        max_payout_lamports,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct SettleCashout<'info> {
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
    #[account(
        mut,
        seeds = [
            USER_BET_SEED,
            round_id.to_le_bytes().as_ref(),
            player.key().as_ref()
        ],
        bump = bet.bump
    )]
    pub bet: Account<'info, UserBet>,
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_VAULT_SEED],
        bump = house.vault_bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        seeds = [HSOL_MINT_SEED],
        bump = house.mint_bump,
        mint::decimals = 9,
        mint::authority = house
    )]
    pub hsol_mint: Account<'info, Mint>,
    #[account(mut)]
    pub player: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handle_settle_cashout(ctx: Context<SettleCashout>, round_id: u64) -> Result<()> {
    require_eq!(
        ctx.accounts.bet.round_id,
        round_id,
        CrashBankrollError::InvalidBet
    );
    require_keys_eq!(
        ctx.accounts.bet.player,
        ctx.accounts.player.key(),
        CrashBankrollError::InvalidBet
    );
    let (
        stored_round_id,
        stored_state,
        instant_crash,
        crash_bps,
        round_actual_payout,
        payout_cap_lamports,
        round_reserved_payout,
        round_house_pnl,
        round_settled_bets,
        round_refunded_bets,
        round_bet_count,
    ) = {
        let round = ctx.accounts.round.load()?;
        (
            round.round_id,
            round.state,
            round.instant_crash,
            round.crash_bps,
            round.actual_payout,
            round.payout_cap_lamports,
            round.reserved_payout,
            round.house_pnl,
            round.settled_bets,
            round.refunded_bets,
            round.bet_count,
        )
    };
    require_eq!(stored_round_id, round_id, CrashBankrollError::InvalidBet);
    if ctx.accounts.bet.is_terminal() {
        return Ok(());
    }
    require!(
        matches!(stored_state, RoundState::Finalized | RoundState::Completed),
        CrashBankrollError::RoundNotFinalized
    );
    require!(
        ctx.accounts.bet.status == BetStatus::Pending,
        CrashBankrollError::InvalidStateTransition
    );
    require!(
        ctx.accounts.house.has_active_round && ctx.accounts.house.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    validate_vault(&ctx.accounts.vault.to_account_info())?;

    let won = is_winner(instant_crash, crash_bps, ctx.accounts.bet.auto_cashout_bps);
    let gross_payout_lamports = if won {
        ctx.accounts.bet.max_payout_lamports
    } else {
        0
    };
    let actual_payout = add_actual_payout(
        round_actual_payout,
        gross_payout_lamports,
        payout_cap_lamports,
    )?;
    let next_house_reserved = checked_sub_u64(
        ctx.accounts.house.reserved_payout,
        ctx.accounts.bet.max_payout_lamports,
    )?;
    let next_round_reserved =
        checked_sub_u64(round_reserved_payout, ctx.accounts.bet.max_payout_lamports)?;
    let next_locked = checked_sub_u64(
        ctx.accounts.house.locked_sol,
        ctx.accounts.bet.stake_lamports,
    )?;
    require!(
        ctx.accounts.vault.lamports() >= gross_payout_lamports,
        CrashBankrollError::InsufficientVaultLamports
    );
    let projected_vault = checked_sub_u64(ctx.accounts.vault.lamports(), gross_payout_lamports)?;
    require!(
        bankroll_is_consistent(
            projected_vault,
            ctx.accounts.hsol_mint.supply,
            next_house_reserved,
        ),
        CrashBankrollError::BankrollInsolvent
    );
    let pnl_delta = ctx.accounts.bet.stake_lamports as i128 - gross_payout_lamports as i128;
    let next_house_pnl = ctx
        .accounts
        .house
        .house_pnl
        .checked_add(pnl_delta)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    let next_round_pnl = round_house_pnl
        .checked_add(pnl_delta)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;

    ctx.accounts.house.reserved_payout = next_house_reserved;
    ctx.accounts.house.locked_sol = next_locked;
    ctx.accounts.house.total_payout =
        checked_add_u64(ctx.accounts.house.total_payout, gross_payout_lamports)?;
    ctx.accounts.house.house_pnl = next_house_pnl;
    let next_settled_bets = round_settled_bets
        .checked_add(1)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    let all_bets_terminal =
        next_settled_bets.checked_add(round_refunded_bets) == Some(round_bet_count);
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.actual_payout = actual_payout;
        round.reserved_payout = next_round_reserved;
        round.house_pnl = next_round_pnl;
        round.settled_bets = next_settled_bets;
    }
    let now = Clock::get()?.unix_timestamp;
    ctx.accounts.bet.settled_at = now;
    ctx.accounts.bet.status = if won { BetStatus::Won } else { BetStatus::Lost };

    if won {
        if gross_payout_lamports > 0 {
            let vault_bump = [ctx.accounts.house.vault_bump];
            let vault_seeds: &[&[u8]] = &[HOUSE_BANKROLL_VAULT_SEED, &vault_bump];
            let vault_signer_seeds: &[&[&[u8]]] = &[vault_seeds];
            ctx.accounts.house.enter_processing()?;
            let transfer_result = system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    system_program::Transfer {
                        from: ctx.accounts.vault.to_account_info(),
                        to: ctx.accounts.player.to_account_info(),
                    },
                    vault_signer_seeds,
                ),
                gross_payout_lamports,
            );
            ctx.accounts.house.exit_processing();
            transfer_result?;
        }
        ctx.accounts.bet.status = BetStatus::Paid;
    }

    let final_status = ctx.accounts.bet.status;
    let previous_state = stored_state;
    if all_bets_terminal {
        {
            let mut round = ctx.accounts.round.load_mut()?;
            round.state = RoundState::Completed;
        }
        ctx.accounts.house.clear_active_round(round_id)?;
        emit!(RoundStateChangedEvent {
            round_id,
            previous_state,
            current_state: RoundState::Completed,
        });
    }
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(BetSettledEvent {
        round_id,
        player: ctx.accounts.bet.player,
        stake_lamports: ctx.accounts.bet.stake_lamports,
        gross_payout_lamports,
        status: final_status,
        house_pnl_delta: pnl_delta,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct RefundExpiredRound<'info> {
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
    #[account(
        mut,
        seeds = [
            USER_BET_SEED,
            round_id.to_le_bytes().as_ref(),
            player.key().as_ref()
        ],
        bump = bet.bump
    )]
    pub bet: Account<'info, UserBet>,
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_VAULT_SEED],
        bump = house.vault_bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        seeds = [HSOL_MINT_SEED],
        bump = house.mint_bump,
        mint::decimals = 9,
        mint::authority = house
    )]
    pub hsol_mint: Account<'info, Mint>,
    #[account(mut)]
    pub player: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handle_refund_expired_round(ctx: Context<RefundExpiredRound>, round_id: u64) -> Result<()> {
    require_eq!(
        ctx.accounts.bet.round_id,
        round_id,
        CrashBankrollError::InvalidBet
    );
    require_keys_eq!(
        ctx.accounts.bet.player,
        ctx.accounts.player.key(),
        CrashBankrollError::InvalidBet
    );
    let now = Clock::get()?.unix_timestamp;
    let (
        finalization_deadline,
        stored_state,
        round_reserved_payout,
        round_refunded_bets,
        round_bet_count,
    ) = {
        let round = ctx.accounts.round.load()?;
        (
            round.finalization_deadline,
            round.state,
            round.reserved_payout,
            round.refunded_bets,
            round.bet_count,
        )
    };
    require!(
        now >= finalization_deadline,
        CrashBankrollError::FinalizationTooEarly
    );
    require!(
        stored_state == RoundState::Expired,
        CrashBankrollError::InvalidStateTransition
    );
    if ctx.accounts.bet.is_terminal() {
        return Ok(());
    }
    require!(
        ctx.accounts.house.has_active_round && ctx.accounts.house.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        ctx.accounts.bet.status == BetStatus::Pending,
        CrashBankrollError::InvalidStateTransition
    );
    validate_vault(&ctx.accounts.vault.to_account_info())?;
    require!(
        ctx.accounts.vault.lamports() >= ctx.accounts.bet.stake_lamports,
        CrashBankrollError::InsufficientVaultLamports
    );
    let next_locked = checked_sub_u64(
        ctx.accounts.house.locked_sol,
        ctx.accounts.bet.stake_lamports,
    )?;
    let next_house_reserved = checked_sub_u64(
        ctx.accounts.house.reserved_payout,
        ctx.accounts.bet.max_payout_lamports,
    )?;
    let next_round_reserved =
        checked_sub_u64(round_reserved_payout, ctx.accounts.bet.max_payout_lamports)?;
    let projected_vault = checked_sub_u64(
        ctx.accounts.vault.lamports(),
        ctx.accounts.bet.stake_lamports,
    )?;
    require!(
        bankroll_is_consistent(
            projected_vault,
            ctx.accounts.hsol_mint.supply,
            next_house_reserved,
        ),
        CrashBankrollError::BankrollInsolvent
    );
    let next_refunded = checked_add_u64(
        ctx.accounts.house.total_refunded,
        ctx.accounts.bet.stake_lamports,
    )?;
    let next_refunded_bets = round_refunded_bets
        .checked_add(1)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    ctx.accounts.house.locked_sol = next_locked;
    ctx.accounts.house.reserved_payout = next_house_reserved;
    ctx.accounts.house.total_refunded = next_refunded;
    {
        let mut round = ctx.accounts.round.load_mut()?;
        round.reserved_payout = next_round_reserved;
        round.refunded_bets = next_refunded_bets;
    }
    if next_refunded_bets == round_bet_count {
        ctx.accounts.house.clear_active_round(round_id)?;
    }
    ctx.accounts.bet.status = BetStatus::Refunded;
    ctx.accounts.bet.settled_at = now;

    let vault_bump = [ctx.accounts.house.vault_bump];
    let vault_seeds: &[&[u8]] = &[HOUSE_BANKROLL_VAULT_SEED, &vault_bump];
    let vault_signer_seeds: &[&[&[u8]]] = &[vault_seeds];
    ctx.accounts.house.enter_processing()?;
    let transfer_result = system_program::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.player.to_account_info(),
            },
            vault_signer_seeds,
        ),
        ctx.accounts.bet.stake_lamports,
    );
    ctx.accounts.house.exit_processing();
    transfer_result?;
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(BetRefundedEvent {
        round_id,
        player: ctx.accounts.bet.player,
        stake_lamports: ctx.accounts.bet.stake_lamports,
    });
    Ok(())
}
