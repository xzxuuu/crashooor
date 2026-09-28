use {
    super::util::{validate_hsol_token_account, validate_mint_account, validate_vault},
    crate::{
        constants::*,
        error::CrashBankrollError,
        events::{DepositEvent, HouseSweptEvent, SeedBatchInitializedEvent},
        math::{bankroll_is_consistent, checked_add_u64, checked_sub_u64},
        state::{HouseBankroll, SystemVault},
    },
    anchor_lang::{prelude::*, system_program},
    anchor_spl::{
        associated_token::AssociatedToken,
        token::{self, Mint, MintTo, Token, TokenAccount},
    },
};

#[derive(Accounts)]
pub struct InitializeHouse<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub authority: Signer<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + HouseBankroll::INIT_SPACE,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 0,
        owner = system_program::ID,
        seeds = [HOUSE_BANKROLL_VAULT_SEED],
        bump
    )]
    pub vault: Account<'info, SystemVault>,
    #[account(
        init_if_needed,
        payer = payer,
        mint::decimals = 9,
        mint::authority = house,
        seeds = [HSOL_MINT_SEED],
        bump
    )]
    pub hsol_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
    #[account(address = token::ID)]
    pub token_program: Program<'info, Token>,
}

pub fn handle_initialize_house(
    ctx: Context<InitializeHouse>,
    min_round_duration_seconds: u64,
    finalization_timeout_seconds: u64,
) -> Result<()> {
    require!(
        min_round_duration_seconds > 0,
        CrashBankrollError::ValueOutOfRange
    );
    require!(
        finalization_timeout_seconds > 0,
        CrashBankrollError::ValueOutOfRange
    );
    require!(
        min_round_duration_seconds <= MAX_ROUND_DURATION_SECONDS
            && finalization_timeout_seconds <= MAX_ROUND_DURATION_SECONDS,
        CrashBankrollError::ValueOutOfRange
    );

    let house = &mut ctx.accounts.house;
    require_eq!(house.version, 0, CrashBankrollError::InvalidStateTransition);
    house.version = 1;
    house.bump = ctx.bumps.house;
    house.vault_bump = ctx.bumps.vault;
    house.mint_bump = ctx.bumps.hsol_mint;
    house.authority = ctx.accounts.authority.key();
    house.min_round_duration_seconds = min_round_duration_seconds;
    house.finalization_timeout_seconds = finalization_timeout_seconds;
    house.active_round_id = 0;
    house.has_active_round = false;
    house.next_round_id = 0;
    house.processing = false;
    house.batch_initialized = false;
    house.batch_root = [0u8; 32];
    house.batch_start_index = 0;
    house.batch_next_index = 0;
    house.batch_end_index = 0;
    house.batch_depth = 0;
    house.batch_tree_size = 0;
    house.batch_leaf_count = 0;
    house.locked_sol = 0;
    house.reserved_payout = 0;
    house.total_deposited = 0;
    house.total_withdrawn = 0;
    house.total_stake = 0;
    house.total_payout = 0;
    house.total_refunded = 0;
    house.house_pnl = 0;
    house.cooldown_override_seconds = 0;

    validate_vault(&ctx.accounts.vault.to_account_info())?;
    validate_mint_account(&ctx.accounts.hsol_mint.to_account_info(), &house.key())?;
    require!(!house.processing, CrashBankrollError::HouseBusy);
    Ok(())
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub depositor: Signer<'info>,
    #[account(
        init_if_needed,
        payer = depositor,
        associated_token::mint = hsol_mint,
        associated_token::authority = depositor
    )]
    pub recipient: Account<'info, TokenAccount>,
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
    pub system_program: Program<'info, System>,
    #[account(address = token::ID)]
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

pub fn handle_deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    require!(amount > 0, CrashBankrollError::ZeroAmount);
    validate_vault(&ctx.accounts.vault.to_account_info())?;
    let mint_before = validate_mint_account(
        &ctx.accounts.hsol_mint.to_account_info(),
        &ctx.accounts.house.key(),
    )?;
    let recipient_before = validate_hsol_token_account(
        &ctx.accounts.recipient.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.depositor.key(),
    )?;

    let house = &mut ctx.accounts.house;
    house.enter_processing()?;
    let transfer_result = system_program::transfer(
        CpiContext::new(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.depositor.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
            },
        ),
        amount,
    );
    house.exit_processing();
    transfer_result?;

    let house_bump = [house.bump];
    let house_seeds: &[&[u8]] = &[HOUSE_BANKROLL_SEED, &house_bump];
    let house_signer_seeds: &[&[&[u8]]] = &[house_seeds];
    house.enter_processing()?;
    let mint_result = token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.hsol_mint.to_account_info(),
                to: ctx.accounts.recipient.to_account_info(),
                authority: house.to_account_info(),
            },
            house_signer_seeds,
        ),
        amount,
    );
    house.exit_processing();
    mint_result?;

    let recipient_amount = validate_hsol_token_account(
        &ctx.accounts.recipient.to_account_info(),
        &ctx.accounts.hsol_mint.key(),
        &ctx.accounts.depositor.key(),
    )?;
    let expected_recipient_amount = checked_add_u64(recipient_before, amount)?;
    require_eq!(
        recipient_amount,
        expected_recipient_amount,
        CrashBankrollError::InvalidTokenAccount
    );
    let mint_after =
        validate_mint_account(&ctx.accounts.hsol_mint.to_account_info(), &house.key())?;
    let expected_supply = checked_add_u64(mint_before.supply, amount)?;
    require_eq!(
        mint_after.supply,
        expected_supply,
        CrashBankrollError::BankrollInsolvent
    );
    house.total_deposited = checked_add_u64(house.total_deposited, amount)?;
    require!(!house.processing, CrashBankrollError::HouseBusy);
    emit!(DepositEvent {
        depositor: ctx.accounts.depositor.key(),
        hsol_mint: ctx.accounts.hsol_mint.key(),
        recipient: ctx.accounts.recipient.key(),
        amount,
        hsol_supply: mint_after.supply,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct InitializeSeedBatch<'info> {
    #[account(
        mut,
        has_one = authority,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    pub authority: Signer<'info>,
}

pub fn handle_initialize_seed_batch(
    ctx: Context<InitializeSeedBatch>,
    root: [u8; 32],
    start_index: u64,
    leaf_count: u64,
    depth: u8,
) -> Result<()> {
    require!(root != [0u8; 32], CrashBankrollError::InvalidMerkleRoot);
    require!(leaf_count > 0, CrashBankrollError::SeedBatchTooLarge);
    require!(
        (depth as usize) <= MAX_MERKLE_PROOF_LEVELS,
        CrashBankrollError::InvalidMerkleProofLength
    );
    let tree_size = 1u64
        .checked_shl(depth as u32)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    require!(
        leaf_count <= tree_size,
        CrashBankrollError::SeedBatchTooLarge
    );
    let house = &mut ctx.accounts.house;
    require!(
        !house.batch_initialized,
        CrashBankrollError::SeedBatchAlreadyInitialized
    );
    require!(
        start_index == house.next_round_id,
        CrashBankrollError::SeedBatchCursorMismatch
    );
    let end_index = start_index
        .checked_add(leaf_count)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    house.batch_initialized = true;
    house.batch_root = root;
    house.batch_start_index = start_index;
    house.batch_next_index = start_index;
    house.batch_end_index = end_index;
    house.batch_depth = depth;
    house.batch_tree_size = tree_size;
    house.batch_leaf_count = leaf_count;
    emit!(SeedBatchInitializedEvent {
        chain_domain: CHAIN_DOMAIN.to_vec(),
        root,
        start_index,
        end_index,
        depth,
        tree_size,
        leaf_count,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SweepHouse<'info> {
    #[account(
        mut,
        has_one = authority,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    pub authority: Signer<'info>,
    #[account(mut)]
    pub beneficiary: Signer<'info>,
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
    pub system_program: Program<'info, System>,
}

pub fn handle_sweep_house(ctx: Context<SweepHouse>) -> Result<()> {
    require!(
        !ctx.accounts.house.has_active_round && ctx.accounts.house.locked_sol == 0,
        CrashBankrollError::ActiveRoundExists
    );
    require_eq!(
        ctx.accounts.house.reserved_payout,
        0,
        CrashBankrollError::InvalidStateTransition
    );
    validate_vault(&ctx.accounts.vault.to_account_info())?;
    let required = checked_add_u64(
        ctx.accounts.hsol_mint.supply,
        ctx.accounts.house.reserved_payout,
    )?;
    let required = checked_add_u64(required, Rent::get()?.minimum_balance(0))?;
    let surplus = checked_sub_u64(ctx.accounts.vault.lamports(), required)?;
    require!(surplus > 0, CrashBankrollError::NoHouseSurplus);
    let vault_bump = [ctx.accounts.house.vault_bump];
    let vault_seeds: &[&[u8]] = &[HOUSE_BANKROLL_VAULT_SEED, &vault_bump];
    let vault_signer_seeds: &[&[&[u8]]] = &[vault_seeds];
    ctx.accounts.house.enter_processing()?;
    let transfer_result = system_program::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.beneficiary.to_account_info(),
            },
            vault_signer_seeds,
        ),
        surplus,
    );
    ctx.accounts.house.exit_processing();
    transfer_result?;
    require!(
        !ctx.accounts.house.processing,
        CrashBankrollError::HouseBusy
    );
    emit!(HouseSweptEvent {
        beneficiary: ctx.accounts.beneficiary.key(),
        amount: surplus,
        remaining_supply: ctx.accounts.hsol_mint.supply,
    });
    Ok(())
}

pub fn assert_bankroll_consistent(
    vault_lamports: u64,
    hsol_supply: u64,
    reserved_payout: u64,
) -> Result<()> {
    require!(
        bankroll_is_consistent(vault_lamports, hsol_supply, reserved_payout),
        CrashBankrollError::BankrollInsolvent
    );
    Ok(())
}

/// Sets the per house withdrawal cooldown override. Authority only, and clamped
/// so it can never be 0 or negative: this is a testing lever, not a way to turn
/// the withdrawal path into an instant drain. Passing 0 restores the full 24 hour
/// default.
pub fn handle_set_withdrawal_cooldown(
    ctx: Context<SetWithdrawalCooldown>,
    cooldown_seconds: i64,
) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.house.authority,
        ctx.accounts.authority.key(),
        CrashBankrollError::Unauthorized
    );
    if cooldown_seconds != 0 {
        require!(
            cooldown_seconds >= MIN_WITHDRAWAL_COOLDOWN_SECONDS,
            CrashBankrollError::InvalidWithdrawalCooldown
        );
    }
    ctx.accounts.house.cooldown_override_seconds = cooldown_seconds;
    Ok(())
}

#[derive(Accounts)]
pub struct SetWithdrawalCooldown<'info> {
    #[account(
        mut,
        has_one = authority,
        seeds = [HOUSE_BANKROLL_SEED],
        bump
    )]
    pub house: Account<'info, HouseBankroll>,
    pub authority: Signer<'info>,
}
