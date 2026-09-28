use {anchor_lang::prelude::*, std::io::Write};

#[derive(Clone, Copy)]
pub struct SystemVault;

impl Discriminator for SystemVault {
    const DISCRIMINATOR: &'static [u8] = &[];
}

impl Owner for SystemVault {
    fn owner() -> Pubkey {
        anchor_lang::solana_program::system_program::ID
    }
}

impl AccountSerialize for SystemVault {
    fn try_serialize<W: Write>(&self, _writer: &mut W) -> anchor_lang::Result<()> {
        Ok(())
    }
}

impl AccountDeserialize for SystemVault {
    fn try_deserialize(buf: &mut &[u8]) -> anchor_lang::Result<Self> {
        if !buf.is_empty() {
            return Err(anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch.into());
        }
        Ok(Self)
    }

    fn try_deserialize_unchecked(buf: &mut &[u8]) -> anchor_lang::Result<Self> {
        if !buf.is_empty() {
            return Err(anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch.into());
        }
        Ok(Self)
    }
}

#[cfg(feature = "idl-build")]
impl anchor_lang::IdlBuild for SystemVault {}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum RoundState {
    Betting,
    AwaitingFinalization,
    Finalized,
    Completed,
    Expired,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum BetStatus {
    Pending,
    Won,
    Lost,
    Paid,
    Refunded,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum WithdrawalState {
    Requested,
    Withdrawn,
    Canceled,
}

#[account]
#[derive(InitSpace)]
pub struct HouseBankroll {
    pub version: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub mint_bump: u8,
    pub authority: Pubkey,
    pub min_round_duration_seconds: u64,
    pub finalization_timeout_seconds: u64,
    pub active_round_id: u64,
    pub has_active_round: bool,
    pub next_round_id: u64,
    pub processing: bool,
    pub batch_initialized: bool,
    pub batch_root: [u8; 32],
    pub batch_start_index: u64,
    pub batch_next_index: u64,
    pub batch_end_index: u64,
    pub batch_depth: u8,
    pub batch_tree_size: u64,
    pub batch_leaf_count: u64,
    pub locked_sol: u64,
    pub reserved_payout: u64,
    pub total_deposited: u64,
    pub total_withdrawn: u64,
    pub total_stake: u64,
    pub total_payout: u64,
    pub total_refunded: u64,
    pub house_pnl: i128,
    /// Seconds to use instead of the 24 hour default when 0, otherwise clamped
    /// to at least MIN_WITHDRAWAL_COOLDOWN_SECONDS. Exists so a test cluster can
    /// exercise the withdrawal path without a day long wait. On a real
    /// deployment this stays 0 and the full cooldown always applies.
    pub cooldown_override_seconds: i64,
}

#[account]
#[derive(InitSpace)]
pub struct GameRound {
    pub version: u8,
    pub bump: u8,
    pub round_id: u64,
    pub state: RoundState,
    pub authority: Pubkey,
    pub seed_commitment: [u8; 32],
    pub merkle_root: [u8; 32],
    pub merkle_leaf_index: u64,
    pub merkle_depth: u8,
    pub merkle_tree_size: u64,
    pub merkle_siblings: [[u8; 32]; crate::constants::MAX_MERKLE_PROOF_LEVELS],
    pub merkle_path_bits: u32,
    pub betting_starts_at: i64,
    pub betting_ends_at: i64,
    pub min_finalize_at: i64,
    pub finalization_deadline: i64,
    pub vault_snapshot_lamports: u64,
    pub payout_cap_lamports: u64,
    pub total_stake: u64,
    pub reserved_payout: u64,
    pub actual_payout: u64,
    pub house_pnl: i128,
    pub bet_count: u64,
    pub settled_bets: u64,
    pub refunded_bets: u64,
    pub seed: [u8; 32],
    pub outcome_u: u64,
    pub crash_bps: u32,
    pub instant_crash: bool,
    pub crash_time_millis: u64,
    pub finalized_at: i64,
}

#[account]
#[derive(InitSpace)]
pub struct UserBet {
    pub version: u8,
    pub bump: u8,
    pub round_id: u64,
    pub player: Pubkey,
    pub stake_lamports: u64,
    pub auto_cashout_bps: u32,
    pub max_payout_lamports: u64,
    pub status: BetStatus,
    pub settled_at: i64,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalRequest {
    pub version: u8,
    pub bump: u8,
    pub owner: Pubkey,
    pub amount: u64,
    pub requested_at: i64,
    pub unlock_at: i64,
    pub cooldown_seconds: i64,
    pub state: WithdrawalState,
}

impl HouseBankroll {
    pub fn enter_processing(&mut self) -> anchor_lang::Result<()> {
        require!(
            !self.processing,
            crate::error::CrashBankrollError::HouseBusy
        );
        self.processing = true;
        Ok(())
    }

    pub fn exit_processing(&mut self) {
        self.processing = false;
    }

    pub fn clear_active_round(&mut self, round_id: u64) -> anchor_lang::Result<()> {
        require!(
            self.has_active_round && self.active_round_id == round_id,
            crate::error::CrashBankrollError::InvalidStateTransition
        );
        self.has_active_round = false;
        self.active_round_id = 0;
        Ok(())
    }
}

impl GameRound {
    pub fn all_bets_terminal(&self) -> bool {
        self.settled_bets.checked_add(self.refunded_bets) == Some(self.bet_count)
    }
}

impl UserBet {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self.status,
            BetStatus::Lost | BetStatus::Paid | BetStatus::Refunded
        )
    }
}
