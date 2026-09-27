use {
    crate::error::CrashBankrollError,
    anchor_lang::{
        prelude::*,
        solana_program::{program_option::COption, program_pack::Pack},
        system_program,
    },
    anchor_spl::token,
};

pub fn validate_vault(vault: &AccountInfo) -> Result<()> {
    require_keys_eq!(
        *vault.owner,
        system_program::ID,
        CrashBankrollError::InvalidVault
    );
    require_eq!(vault.data_len(), 0, CrashBankrollError::InvalidVault);
    Ok(())
}

pub fn sweep_native_escrow<'info>(
    escrow: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    system_program_key: &Pubkey,
    signer_seeds: &[&[&[u8]]],
) -> Result<u64> {
    let balance = escrow.lamports();
    if balance == 0 {
        return Ok(0);
    }
    system_program::transfer(
        CpiContext::new_with_signer(
            *system_program_key,
            system_program::Transfer {
                from: escrow.to_account_info(),
                to: owner.to_account_info(),
            },
            signer_seeds,
        ),
        balance,
    )?;
    Ok(balance)
}

pub fn validate_native_escrow(escrow: &AccountInfo) -> Result<()> {
    require_keys_eq!(
        *escrow.owner,
        system_program::ID,
        CrashBankrollError::InvalidEscrow
    );
    require_eq!(escrow.data_len(), 0, CrashBankrollError::InvalidEscrow);
    Ok(())
}

pub fn validate_mint_account(
    mint_account: &AccountInfo,
    expected_authority: &Pubkey,
) -> Result<token::spl_token::state::Mint> {
    require_keys_eq!(
        *mint_account.owner,
        token::ID,
        CrashBankrollError::InvalidMint
    );
    let data = mint_account.try_borrow_data()?;
    let mint = token::spl_token::state::Mint::unpack(&data)?;
    require_eq!(mint.decimals, 9, CrashBankrollError::InvalidMint);
    require!(mint.is_initialized, CrashBankrollError::InvalidMint);
    require!(
        mint.mint_authority == COption::Some(*expected_authority),
        CrashBankrollError::InvalidMint
    );
    require!(
        mint.freeze_authority.is_none(),
        CrashBankrollError::InvalidMint
    );
    Ok(mint)
}

pub fn validate_hsol_token_account(
    token_account: &AccountInfo,
    expected_mint: &Pubkey,
    expected_authority: &Pubkey,
) -> Result<u64> {
    require_keys_eq!(
        *token_account.owner,
        token::ID,
        CrashBankrollError::InvalidTokenAccount
    );
    let amount = token::accessor::amount(token_account)?;
    let account_mint = token::accessor::mint(token_account)?;
    let authority = token::accessor::authority(token_account)?;
    require_keys_eq!(
        account_mint,
        *expected_mint,
        CrashBankrollError::InvalidTokenAccount
    );
    require_keys_eq!(
        authority,
        *expected_authority,
        CrashBankrollError::InvalidTokenAccount
    );
    Ok(amount)
}

pub fn timestamp_after(now: i64, seconds: u64) -> Result<i64> {
    let delta = i64::try_from(seconds).map_err(|_| error!(CrashBankrollError::ValueOutOfRange))?;
    now.checked_add(delta)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))
}
