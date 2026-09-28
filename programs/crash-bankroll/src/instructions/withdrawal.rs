use {
    super::{
        admin::assert_bankroll_consistent,
        util::{
            sweep_native_escrow, timestamp_after, validate_hsol_token_account,
            validate_native_escrow, validate_vault,
        },
    },
    crate::{
        constants::*,
        error::CrashBankrollError,
        events::{WithdrawalCanceledEvent, WithdrawalCompletedEvent, WithdrawalRequestedEvent},
        math::{checked_add_u64, checked_sub_u64},
        state::{HouseBankroll, WithdrawalRequest, WithdrawalState},
    },
    anchor_lang::{prelude::*, system_program},
    anchor_spl::{
        associated_token::AssociatedToken,
        token::{self, Burn, CloseAccount, Mint, Token, TokenAccount, TransferChecked},
    },
};

#[derive(Accounts)]
pub struct RequestWithdraw<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_VAULT_SEED],
        bump = house.vault_bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        seeds = [HSOL_MINT_SEED],
        bump = house.mint_bump,
        mint::decimals = 9,
        mint::authority = house
    )]
    pub hsol_mint: Account<'info, Mint>,
    #[account(
        mut,
        token::mint = hsol_mint,
        token::authority = owner
    )]
    pub owner_hsol: Account<'info, TokenAccount>,
    #[account(
        mut,
        seeds = [WITHDRAWAL_ESCROW_SEED, owner.key().as_ref()],
        bump
    )]
    pub escrow: SystemAccount<'info>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = hsol_mint,
        associated_token::authority = escrow
    )]
    pub escrow_hsol: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + WithdrawalRequest::INIT_SPACE,
        seeds = [WITHDRAWAL_REQUEST_SEED, owner.key().as_ref()],
        bump
    )]
    pub request: Account<'info, WithdrawalRequest>,
    pub system_program: Program<'info, System>,
    #[account(address = token::ID)]
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

pub fn handle_request_withdraw(ctx: Context<RequestWithdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, CrashBankrollError::ZeroAmount);
    validate_vault(&ctx.accounts.vault.to_account_info())?;
    validate_native_escrow(&ctx.accounts.escrow.to_account_info())?;
    assert_bankroll_consistent(
        ctx.accounts.vault.lamports(),
        ctx.accounts.hsol_mint.supply,
        ctx.accounts.house.reserved_payout,
    )?;
    let owner_balance = validate_hsol_token_account(
        &ctx.accounts.owner_hsol.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.owner.key(),
    )?;
    require!(
        owner_balance >= amount,
        CrashBankrollError::InsufficientTokenBalance
    );
    validate_native_escrow(&ctx.accounts.escrow.to_account_info())?;
    let escrow_balance = validate_hsol_token_account(
        &ctx.accounts.escrow_hsol.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.escrow.key(),
    )?;
    let owner_key = ctx.accounts.owner.key();
    let escrow_bump = [ctx.bumps.escrow];
    let escrow_seeds: &[&[u8]] = &[WITHDRAWAL_ESCROW_SEED, owner_key.as_ref(), &escrow_bump];
    let escrow_signer_seeds: &[&[&[u8]]] = &[escrow_seeds];
    ctx.accounts.house.enter_processing()?;
    let native_swept = sweep_native_escrow(
        &ctx.accounts.escrow.to_account_info(),
        &ctx.accounts.owner.to_account_info(),
        &ctx.accounts.system_program.key(),
        escrow_signer_seeds,
    );
    ctx.accounts.house.exit_processing();
    native_swept?;
    if escrow_balance > 0 {
        ctx.accounts.house.enter_processing()?;
        let sweep_result = token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.escrow_hsol.to_account_info(),
                    mint: ctx.accounts.hsol_mint.to_account_info(),
                    to: ctx.accounts.owner_hsol.to_account_info(),
                    authority: ctx.accounts.escrow.to_account_info(),
                },
                escrow_signer_seeds,
            ),
            escrow_balance,
            9,
        );
        ctx.accounts.house.exit_processing();
        sweep_result?;
        let remaining = validate_hsol_token_account(
            &ctx.accounts.escrow_hsol.to_account_info(),
            &ctx.accounts.hsol_mint.key(),
            &ctx.accounts.escrow.key(),
        )?;
        require_eq!(remaining, 0, CrashBankrollError::InvalidTokenAccount);
    }

    ctx.accounts.house.enter_processing()?;
    let transfer_result = token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.owner_hsol.to_account_info(),
                mint: ctx.accounts.hsol_mint.to_account_info(),
                to: ctx.accounts.escrow_hsol.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        amount,
        9,
    );
    ctx.accounts.house.exit_processing();
    transfer_result?;

    let now = Clock::get()?.unix_timestamp;
    // The cooldown is a per request field so a deployment can shorten it for
    // testing without the override becoming a house wide lever. It is floored at
    // MIN_WITHDRAWAL_COOLDOWN_SECONDS so a shortened cooldown can never be an
    // instant drain, and the default is the full 24 hours.
    let cooldown_seconds = resolve_cooldown_seconds(ctx.accounts.house.cooldown_override_seconds)?;
    let unlock_at = timestamp_after(now, cooldown_seconds as u64)?;
    require_eq!(
        ctx.accounts.request.version,
        0,
        CrashBankrollError::InvalidStateTransition
    );
    *ctx.accounts.request = WithdrawalRequest {
        version: 1,
        bump: ctx.bumps.request,
        owner: ctx.accounts.owner.key(),
        amount,
        requested_at: now,
        unlock_at,
        cooldown_seconds,
        state: WithdrawalState::Requested,
    };
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(WithdrawalRequestedEvent {
        owner: ctx.accounts.owner.key(),
        amount,
        requested_at: now,
        unlock_at,
    });
    Ok(())
}

/// Resolves the cooldown a new request should use. 0 means the 24 hour default;
/// anything else is a testing override and is floored so it can never be an
/// instant drain.
pub fn resolve_cooldown_seconds(house_override_seconds: i64) -> Result<i64> {
    if house_override_seconds == 0 {
        return Ok(WITHDRAWAL_COOLDOWN_SECONDS);
    }
    require!(
        house_override_seconds >= MIN_WITHDRAWAL_COOLDOWN_SECONDS,
        CrashBankrollError::InvalidWithdrawalCooldown
    );
    Ok(house_override_seconds)
}

#[derive(Accounts)]
pub struct CancelWithdraw<'info> {
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    #[account(
        mut,
        close = owner,
        seeds = [WITHDRAWAL_REQUEST_SEED, owner.key().as_ref()],
        bump = request.bump
    )]
    pub request: Account<'info, WithdrawalRequest>,
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [HSOL_MINT_SEED],
        bump = house.mint_bump,
        mint::decimals = 9,
        mint::authority = house
    )]
    pub hsol_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
    #[account(
        mut,
        associated_token::mint = hsol_mint,
        associated_token::authority = escrow,
        token::authority = escrow
    )]
    pub escrow_hsol: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = hsol_mint,
        token::authority = owner
    )]
    pub owner_hsol: Account<'info, TokenAccount>,
    #[account(
        mut,
        seeds = [WITHDRAWAL_ESCROW_SEED, owner.key().as_ref()],
        bump
    )]
    pub escrow: SystemAccount<'info>,
    #[account(address = token::ID)]
    pub token_program: Program<'info, Token>,
}

pub fn handle_cancel_withdraw(ctx: Context<CancelWithdraw>) -> Result<()> {
    require!(
        ctx.accounts.request.state == WithdrawalState::Requested,
        CrashBankrollError::WithdrawalAlreadyTerminal
    );
    require_keys_eq!(
        ctx.accounts.request.owner,
        ctx.accounts.owner.key(),
        CrashBankrollError::Unauthorized
    );
    validate_native_escrow(&ctx.accounts.escrow.to_account_info())?;
    let escrow_balance = validate_hsol_token_account(
        &ctx.accounts.escrow_hsol.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.escrow.key(),
    )?;
    require!(
        escrow_balance >= ctx.accounts.request.amount,
        CrashBankrollError::InvalidTokenAccount
    );
    let owner_key = ctx.accounts.owner.key();
    let escrow_bump = [ctx.bumps.escrow];
    let escrow_seeds: &[&[u8]] = &[WITHDRAWAL_ESCROW_SEED, owner_key.as_ref(), &escrow_bump];
    let escrow_signer_seeds: &[&[&[u8]]] = &[escrow_seeds];
    ctx.accounts.house.enter_processing()?;
    let native_result = sweep_native_escrow(
        &ctx.accounts.escrow.to_account_info(),
        &ctx.accounts.owner.to_account_info(),
        &ctx.accounts.system_program.key(),
        escrow_signer_seeds,
    );
    let transfer_result = native_result.and_then(|_| {
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.escrow_hsol.to_account_info(),
                    mint: ctx.accounts.hsol_mint.to_account_info(),
                    to: ctx.accounts.owner_hsol.to_account_info(),
                    authority: ctx.accounts.escrow.to_account_info(),
                },
                escrow_signer_seeds,
            ),
            escrow_balance,
            9,
        )
    });
    ctx.accounts.house.exit_processing();
    transfer_result?;
    let remaining_escrow = validate_hsol_token_account(
        &ctx.accounts.escrow_hsol.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.escrow.key(),
    )?;
    require_eq!(remaining_escrow, 0, CrashBankrollError::InvalidTokenAccount);
    ctx.accounts.house.enter_processing()?;
    let close_result = token::close_account(CpiContext::new_with_signer(
        ctx.accounts.token_program.key(),
        CloseAccount {
            account: ctx.accounts.escrow_hsol.to_account_info(),
            destination: ctx.accounts.owner.to_account_info(),
            authority: ctx.accounts.escrow.to_account_info(),
        },
        escrow_signer_seeds,
    ));
    ctx.accounts.house.exit_processing();
    close_result?;
    ctx.accounts.request.state = WithdrawalState::Canceled;
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(WithdrawalCanceledEvent {
        owner: ctx.accounts.owner.key(),
        amount: ctx.accounts.request.amount,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(
        mut,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    #[account(
        mut,
        close = owner,
        seeds = [WITHDRAWAL_REQUEST_SEED, owner.key().as_ref()],
        bump = request.bump
    )]
    pub request: Account<'info, WithdrawalRequest>,
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [HSOL_MINT_SEED],
        bump = house.mint_bump,
        mint::decimals = 9,
        mint::authority = house
    )]
    pub hsol_mint: Account<'info, Mint>,
    #[account(mut, seeds = [HOUSE_BANKROLL_VAULT_SEED], bump = house.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        seeds = [WITHDRAWAL_ESCROW_SEED, owner.key().as_ref()],
        bump
    )]
    pub escrow: SystemAccount<'info>,
    #[account(
        mut,
        associated_token::mint = hsol_mint,
        associated_token::authority = escrow,
        token::authority = escrow
    )]
    pub escrow_hsol: Account<'info, TokenAccount>,
    #[account(address = token::ID)]
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_withdraw(ctx: Context<Withdraw>) -> Result<()> {
    require!(
        ctx.accounts.request.state == WithdrawalState::Requested,
        CrashBankrollError::WithdrawalAlreadyTerminal
    );
    require_keys_eq!(
        ctx.accounts.request.owner,
        ctx.accounts.owner.key(),
        CrashBankrollError::Unauthorized
    );
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= ctx.accounts.request.unlock_at,
        CrashBankrollError::CooldownNotElapsed
    );
    validate_vault(&ctx.accounts.vault.to_account_info())?;
    validate_native_escrow(&ctx.accounts.escrow.to_account_info())?;
    let escrow_balance = validate_hsol_token_account(
        &ctx.accounts.escrow_hsol.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.escrow.key(),
    )?;
    require!(
        escrow_balance >= ctx.accounts.request.amount,
        CrashBankrollError::InvalidTokenAccount
    );
    require!(
        ctx.accounts.vault.lamports() >= ctx.accounts.request.amount,
        CrashBankrollError::InsufficientVaultLamports
    );
    let remaining_supply =
        checked_sub_u64(ctx.accounts.hsol_mint.supply, ctx.accounts.request.amount)?;
    let required_after_withdrawal =
        checked_add_u64(remaining_supply, ctx.accounts.house.reserved_payout)?;
    let vault_after_withdrawal =
        checked_sub_u64(ctx.accounts.vault.lamports(), ctx.accounts.request.amount)?;
    require!(
        vault_after_withdrawal >= required_after_withdrawal,
        CrashBankrollError::BankrollInsolvent
    );

    let owner_key = ctx.accounts.owner.key();
    let escrow_bump = [ctx.bumps.escrow];
    let escrow_seeds: &[&[u8]] = &[WITHDRAWAL_ESCROW_SEED, owner_key.as_ref(), &escrow_bump];
    let escrow_signer_seeds: &[&[&[u8]]] = &[escrow_seeds];
    ctx.accounts.house.enter_processing()?;
    let burn_result = token::burn(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Burn {
                mint: ctx.accounts.hsol_mint.to_account_info(),
                from: ctx.accounts.escrow_hsol.to_account_info(),
                authority: ctx.accounts.escrow.to_account_info(),
            },
            escrow_signer_seeds,
        ),
        ctx.accounts.request.amount,
    );
    ctx.accounts.house.exit_processing();
    burn_result?;
    let escrow_excess = checked_sub_u64(escrow_balance, ctx.accounts.request.amount)?;
    if escrow_excess == 0 {
        ctx.accounts.house.enter_processing()?;
        let close_result = token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            CloseAccount {
                account: ctx.accounts.escrow_hsol.to_account_info(),
                destination: ctx.accounts.owner.to_account_info(),
                authority: ctx.accounts.escrow.to_account_info(),
            },
            escrow_signer_seeds,
        ));
        ctx.accounts.house.exit_processing();
        close_result?;
    }

    let vault_bump = [ctx.accounts.house.vault_bump];
    let vault_seeds: &[&[u8]] = &[HOUSE_BANKROLL_VAULT_SEED, &vault_bump];
    let vault_signer_seeds: &[&[&[u8]]] = &[vault_seeds];
    ctx.accounts.house.enter_processing()?;
    let payout_result = system_program::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.owner.to_account_info(),
            },
            vault_signer_seeds,
        ),
        ctx.accounts.request.amount,
    );
    ctx.accounts.house.exit_processing();
    payout_result?;

    ctx.accounts.house.total_withdrawn = checked_add_u64(
        ctx.accounts.house.total_withdrawn,
        ctx.accounts.request.amount,
    )?;
    ctx.accounts.request.state = WithdrawalState::Withdrawn;
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(WithdrawalCompletedEvent {
        owner: ctx.accounts.owner.key(),
        amount: ctx.accounts.request.amount,
        remaining_hsol_supply: remaining_supply,
    });
    Ok(())
}
