use anchor_lang::prelude::*;

#[error_code]
pub enum CrashBankrollError {
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Arithmetic overflow")]
    ArithmeticOverflow,
    #[msg("Arithmetic underflow")]
    ArithmeticUnderflow,
    #[msg("Value exceeds the supported range")]
    ValueOutOfRange,
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("The house is already processing an external call")]
    HouseBusy,
    #[msg("Invalid native SOL vault")]
    InvalidVault,
    #[msg("Invalid hSOL mint")]
    InvalidMint,
    #[msg("Invalid hSOL token account")]
    InvalidTokenAccount,
    #[msg("Withdrawal cooldown override is below the minimum")]
    InvalidWithdrawalCooldown,
    #[msg("The token account is already initialized")]
    TokenAccountAlreadyInitialized,
    #[msg("The token account is not initialized")]
    TokenAccountNotInitialized,
    #[msg("An active round already exists")]
    ActiveRoundExists,
    #[msg("No matching active round exists")]
    ActiveRoundMismatch,
    #[msg("Round is not in the betting window")]
    BettingClosed,
    #[msg("Round betting window is still active")]
    BettingStillOpen,
    #[msg("Round cannot be finalized yet")]
    FinalizationTooEarly,
    #[msg("Round has already expired")]
    RoundExpired,
    #[msg("Round is not finalized")]
    RoundNotFinalized,
    #[msg("Round has unsettled bets")]
    RoundHasUnsettledBets,
    #[msg("Duplicate bet for player and round")]
    DuplicateBet,
    #[msg("Invalid auto cash-out")]
    InvalidAutoCashOut,
    #[msg("Bet exceeds the round payout cap")]
    BetExceedsPayoutCap,
    #[msg("Reserved payout would exceed the round cap")]
    PayoutCapExceeded,
    #[msg("Aggregate payout would exceed the round cap")]
    AggregatePayoutCapExceeded,
    #[msg("Bet is already terminal")]
    BetAlreadyTerminal,
    #[msg("Seed commitment mismatch")]
    SeedCommitmentMismatch,
    #[msg("Seed batch is already initialized")]
    SeedBatchAlreadyInitialized,
    #[msg("Seed batch is not initialized")]
    SeedBatchNotInitialized,
    #[msg("Seed batch cursor mismatch")]
    SeedBatchCursorMismatch,
    #[msg("Invalid Merkle proof length")]
    InvalidMerkleProofLength,
    #[msg("Invalid Merkle path bits")]
    InvalidMerklePathBits,
    #[msg("Merkle proof mismatch")]
    MerkleProofMismatch,
    #[msg("Merkle root cannot be zero")]
    InvalidMerkleRoot,
    #[msg("Seed batch is too large")]
    SeedBatchTooLarge,
    #[msg("Withdrawal is not active")]
    WithdrawalNotActive,
    #[msg("Withdrawal cooldown has not elapsed")]
    CooldownNotElapsed,
    #[msg("Withdrawal request already has a terminal state")]
    WithdrawalAlreadyTerminal,
    #[msg("Withdrawal would make bankroll accounting inconsistent")]
    BankrollInsolvent,
    #[msg("Invalid withdrawal escrow")]
    InvalidEscrow,
    #[msg("Escrow already holds native SOL")]
    EscrowNotEmpty,
    #[msg("Insufficient vault lamports")]
    InsufficientVaultLamports,
    #[msg("Insufficient hSOL token balance")]
    InsufficientTokenBalance,
    #[msg("Invalid round or player for bet")]
    InvalidBet,
    #[msg("Invalid state transition")]
    InvalidStateTransition,
    #[msg("The finalization window has closed")]
    FinalizationWindowClosed,
    #[msg("No withdrawable house surplus")]
    NoHouseSurplus,
}
