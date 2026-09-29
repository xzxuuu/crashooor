use {
    crate::{
        constants::{
            BPS_DENOMINATOR, INSTANT_CRASH_BPS, MAX_CRASH_BPS, MAX_MERKLE_PROOF_LEVELS,
            OUTCOME_DOMAIN,
        },
        error::CrashBankrollError,
    },
    anchor_lang::{error::Error, require, Result},
    hmac::{Hmac, Mac},
    sha2::{Digest, Sha256},
};

const Q: u128 = 1u128 << 53;
const Q_ONE: u128 = 1u128 << 48;
type HmacSha256 = Hmac<Sha256>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct GameOutcome {
    pub outcome_u: u64,
    pub crash_bps: u32,
    pub instant_crash: bool,
    pub crash_time_millis: u64,
}

pub fn checked_add_u64(left: u64, right: u64) -> Result<u64> {
    left.checked_add(right)
        .ok_or_else(|| Error::from(CrashBankrollError::ArithmeticOverflow))
}

pub fn checked_sub_u64(left: u64, right: u64) -> Result<u64> {
    left.checked_sub(right)
        .ok_or_else(|| Error::from(CrashBankrollError::ArithmeticUnderflow))
}

pub fn mul_div_floor(value: u64, multiplier: u64, denominator: u64) -> Result<u64> {
    require_positive(denominator)?;
    let product = (value as u128)
        .checked_mul(multiplier as u128)
        .ok_or_else(|| Error::from(CrashBankrollError::ArithmeticOverflow))?;
    let result = product
        .checked_div(denominator as u128)
        .ok_or_else(|| Error::from(CrashBankrollError::ArithmeticOverflow))?;
    u64::try_from(result).map_err(|_| Error::from(CrashBankrollError::ValueOutOfRange))
}

pub fn round_payout_cap(vault_snapshot_lamports: u64) -> Result<u64> {
    mul_div_floor(
        vault_snapshot_lamports,
        crate::constants::PAYOUT_CAP_BPS,
        BPS_DENOMINATOR,
    )
}

pub fn requested_gross_payout(stake_lamports: u64, auto_cashout_bps: u64) -> Result<u64> {
    require_positive(stake_lamports)?;
    require!(
        auto_cashout_bps >= crate::constants::MIN_AUTO_CASH_OUT_BPS as u64
            && auto_cashout_bps <= crate::constants::MAX_AUTO_CASH_OUT_BPS as u64,
        CrashBankrollError::InvalidAutoCashOut
    );
    mul_div_floor(stake_lamports, auto_cashout_bps, BPS_DENOMINATOR)
}

pub fn reserve_round_payout(
    stake_lamports: u64,
    auto_cashout_bps: u64,
    current_reserved: u64,
    payout_cap: u64,
) -> Result<u64> {
    require!(
        stake_lamports <= payout_cap,
        CrashBankrollError::BetExceedsPayoutCap
    );
    let max_payout = requested_gross_payout(stake_lamports, auto_cashout_bps)?;
    require!(
        max_payout <= payout_cap,
        CrashBankrollError::BetExceedsPayoutCap
    );
    let next = checked_add_u64(current_reserved, max_payout)?;
    require!(next <= payout_cap, CrashBankrollError::PayoutCapExceeded);
    Ok(next)
}

pub fn add_actual_payout(current: u64, payout: u64, cap: u64) -> Result<u64> {
    let next = checked_add_u64(current, payout)?;
    require!(next <= cap, CrashBankrollError::AggregatePayoutCapExceeded);
    Ok(next)
}

pub fn bankroll_is_consistent(vault_lamports: u64, hsol_supply: u64, reserved: u64) -> bool {
    hsol_supply
        .checked_add(reserved)
        .map(|required| vault_lamports >= required)
        .unwrap_or(false)
}

pub fn is_winner(instant_crash: bool, crash_bps: u32, auto_cashout_bps: u32) -> bool {
    !instant_crash && crash_bps >= auto_cashout_bps
}

pub fn seed_commitment(seed: &[u8; 32]) -> [u8; 32] {
    sha256(seed)
}

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(bytes);
    let mut output = [0u8; 32];
    output.copy_from_slice(&digest);
    output
}

pub fn chain_leaf_hash(seed_commitment: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update([0u8]);
    hasher.update(seed_commitment);
    let digest = hasher.finalize();
    let mut output = [0u8; 32];
    output.copy_from_slice(&digest);
    output
}

pub fn hash_pair(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update([1u8]);
    hasher.update(left);
    hasher.update(right);
    let digest = hasher.finalize();
    let mut output = [0u8; 32];
    output.copy_from_slice(&digest);
    output
}

pub fn merkle_path_bits(leaf_index: u64, depth: u8) -> Result<u32> {
    require!(
        (depth as usize) <= MAX_MERKLE_PROOF_LEVELS,
        CrashBankrollError::InvalidMerkleProofLength
    );
    if depth == 0 {
        return Ok(0);
    }
    let mask = (1u64 << depth) - 1;
    Ok((leaf_index & mask) as u32)
}

pub fn verify_merkle_chain(
    seed_commitment: &[u8; 32],
    siblings: &[[u8; 32]; MAX_MERKLE_PROOF_LEVELS],
    depth: u8,
    leaf_index: u64,
    expected_root: &[u8; 32],
) -> Result<()> {
    let levels = depth as usize;
    require!(
        levels <= MAX_MERKLE_PROOF_LEVELS,
        CrashBankrollError::InvalidMerkleProofLength
    );
    let tree_size = 1u64
        .checked_shl(depth as u32)
        .ok_or(CrashBankrollError::ArithmeticOverflow)?;
    require!(
        leaf_index < tree_size,
        CrashBankrollError::SeedBatchCursorMismatch
    );
    let mut computed = chain_leaf_hash(seed_commitment);
    for (level, sibling) in siblings.iter().take(levels).enumerate() {
        let direction = (leaf_index >> level) & 1;
        computed = if direction == 0 {
            hash_pair(&computed, sibling)
        } else {
            hash_pair(sibling, &computed)
        };
    }
    require!(
        computed == *expected_root,
        CrashBankrollError::MerkleProofMismatch
    );
    Ok(())
}

pub fn derive_outcome(seed: &[u8; 32], round_id: u64) -> Result<GameOutcome> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(seed)
        .map_err(|_| Error::from(CrashBankrollError::ValueOutOfRange))?;
    mac.update(OUTCOME_DOMAIN);
    mac.update(&round_id.to_le_bytes());
    let output = mac.finalize().into_bytes();
    let mut prefix = [0u8; 8];
    prefix.copy_from_slice(&output[..8]);
    let outcome_u = u64::from_be_bytes(prefix) >> 11;
    Ok(outcome_from_u(outcome_u))
}

pub fn instant_threshold() -> u64 {
    (Q * INSTANT_CRASH_BPS as u128 / BPS_DENOMINATOR as u128) as u64
}

pub fn non_instant_outcome_count() -> u128 {
    Q - instant_threshold() as u128
}

pub fn crash_point_bps(outcome_u: u64) -> Option<u32> {
    let threshold = instant_threshold() as u128;
    let value = outcome_u as u128;
    if value < threshold {
        return None;
    }
    let denominator = value - threshold + 1;
    let crash_bps = ((BPS_DENOMINATOR as u128 * non_instant_outcome_count()) / denominator)
        .min(MAX_CRASH_BPS as u128);
    u32::try_from(crash_bps).ok()
}

pub fn outcome_from_u(outcome_u: u64) -> GameOutcome {
    match crash_point_bps(outcome_u) {
        None => GameOutcome {
            outcome_u,
            crash_bps: BPS_DENOMINATOR as u32,
            instant_crash: true,
            crash_time_millis: 0,
        },
        Some(crash_bps) => GameOutcome {
            outcome_u,
            crash_bps,
            instant_crash: false,
            crash_time_millis: crash_time_millis(crash_bps),
        },
    }
}

pub fn crash_time_millis(crash_bps: u32) -> u64 {
    if crash_bps <= BPS_DENOMINATOR as u32 {
        return 0;
    }
    let numerator = crash_bps as u128;
    let mut denominator = BPS_DENOMINATOR as u128;
    let ratio = numerator / denominator;
    let powers_of_two = u128::BITS - ratio.leading_zeros() - 1;
    denominator <<= powers_of_two;
    let reduced_ln = fixed_ln_ratio(numerator, denominator);
    let ln_two = fixed_ln_ratio(2, 1);
    let logarithm_q = powers_of_two as u128 * ln_two + reduced_ln;
    let millis = logarithm_q * 50_000 / (3 * Q_ONE);
    u64::try_from(millis).unwrap_or(u64::MAX)
}

pub fn deadline_at_or_after(deadline: i64, minimum: i64) -> i64 {
    if deadline < minimum {
        minimum
    } else {
        deadline
    }
}

fn fixed_ln_ratio(numerator: u128, denominator: u128) -> u128 {
    let difference = numerator - denominator;
    let sum = numerator + denominator;
    let z = difference * Q_ONE / sum;
    let z_squared = q48_mul(z, z);
    let mut term = z;
    let mut series = 0u128;
    let mut divisor = 1u128;
    for _ in 0..16 {
        series += term * 2 / divisor;
        term = q48_mul(term, z_squared);
        divisor += 2;
    }
    series
}

fn q48_mul(left: u128, right: u128) -> u128 {
    left.checked_mul(right)
        .map(|product| product >> 48)
        .unwrap_or(0)
}

fn require_positive(value: u64) -> Result<()> {
    require!(value > 0, CrashBankrollError::ZeroAmount);
    Ok(())
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::constants::{
            CHAIN_DOMAIN, MIN_WITHDRAWAL_COOLDOWN_SECONDS, WITHDRAWAL_COOLDOWN_SECONDS,
        },
    };

    #[test]
    fn instant_and_pareto_boundaries_are_exact() {
        let threshold = instant_threshold();
        let below = outcome_from_u(threshold - 1);
        let first = outcome_from_u(threshold);
        let cap_denominator = ((BPS_DENOMINATOR as u128 * non_instant_outcome_count())
            / MAX_CRASH_BPS as u128) as u64;
        let cap_boundary = outcome_from_u(threshold + cap_denominator - 1);
        let after_cap = outcome_from_u(threshold + cap_denominator);
        let last = outcome_from_u((Q - 1) as u64);
        assert!(below.instant_crash);
        assert_eq!(below.crash_bps, 10_000);
        assert_eq!(below.crash_time_millis, 0);
        assert_eq!(first.crash_bps, 1_000_000);
        assert_eq!(first.crash_time_millis, 76_752);
        assert_eq!(cap_boundary.crash_bps, 1_000_000);
        assert_eq!(after_cap.crash_bps, 999_999);
        assert_eq!(last.crash_bps, 10_000);
    }

    #[test]
    fn deterministic_vectors_match_reference() {
        let vectors = [
            (
                [0u8; 32],
                0u64,
                3_449_671_850_749_236,
                26_766,
                false,
                16_409,
            ),
            ([0u8; 32], 10u64, 69_626_504_525_288, 10_000, true, 0),
            ([7u8; 32], 1u64, 6_664_571_911_272_216, 13_587, false, 5_108),
            (
                [255u8; 32],
                42u64,
                3_865_699_746_210_917,
                23_781,
                false,
                14_438,
            ),
        ];
        for (seed, round_id, expected_u, expected_bps, expected_instant, expected_ms) in vectors {
            let outcome = derive_outcome(&seed, round_id).unwrap();
            assert_eq!(outcome.outcome_u, expected_u);
            assert_eq!(outcome.crash_bps, expected_bps);
            assert_eq!(outcome.instant_crash, expected_instant);
            assert_eq!(outcome.crash_time_millis, expected_ms);
        }
    }

    #[test]
    fn sampled_one_x_gross_expectation_is_near_9850_bps() {
        let samples = 1_000_000u128;
        let mut gross_bps = 0u128;
        for sample in 0..samples {
            let outcome_u = ((Q - 1) * sample / (samples - 1)) as u64;
            if crash_point_bps(outcome_u).is_some() {
                gross_bps += BPS_DENOMINATOR as u128;
            }
        }
        let expected_bps = gross_bps as f64 / samples as f64;
        assert!((expected_bps - 9_850.0).abs() < 2.0);
    }

    #[test]
    fn exact_discrete_gross_ev_is_9850_bps_for_representative_targets() {
        let non_instant_count = non_instant_outcome_count();
        let crash_numerator = BPS_DENOMINATOR as u128 * non_instant_count;
        let gross_ev_center = 9_850u128 * Q;
        let edge_center = 150u128 * Q;
        let targets = [10_000u64, 10_001, 15_000, 20_000, 100_000, 999_999];
        for target_bps in targets {
            let winning_denominators =
                (crash_numerator / target_bps as u128).min(non_instant_count);
            let gross_ev_numerator = target_bps as u128 * winning_denominators;
            let edge_numerator = BPS_DENOMINATOR as u128 * Q - gross_ev_numerator;
            assert!(gross_ev_numerator > 0);
            assert!(edge_numerator > 0);
            assert!(gross_ev_numerator.abs_diff(gross_ev_center) <= MAX_CRASH_BPS as u128);
            assert!(edge_numerator.abs_diff(edge_center) <= MAX_CRASH_BPS as u128);
        }
        assert!(!is_winner(true, 10_000, 10_000));
    }

    #[test]
    fn merkle_domains_depth_and_directions_are_enforced() {
        let commitments = [[1u8; 32], [2u8; 32], [3u8; 32], [4u8; 32]];
        let leaves = commitments.map(|seed_commitment| chain_leaf_hash(&seed_commitment));
        let left = hash_pair(&leaves[0], &leaves[1]);
        let right = hash_pair(&leaves[2], &leaves[3]);
        let root = hash_pair(&left, &right);
        let mut proof_zero = [[0u8; 32]; MAX_MERKLE_PROOF_LEVELS];
        let mut proof_one = [[0u8; 32]; MAX_MERKLE_PROOF_LEVELS];
        let mut proof_two = [[0u8; 32]; MAX_MERKLE_PROOF_LEVELS];
        let mut proof_three = [[0u8; 32]; MAX_MERKLE_PROOF_LEVELS];
        proof_zero[0] = leaves[1];
        proof_zero[1] = right;
        proof_one[0] = leaves[0];
        proof_one[1] = right;
        proof_two[0] = leaves[3];
        proof_two[1] = left;
        proof_three[0] = leaves[2];
        proof_three[1] = left;
        verify_merkle_chain(&commitments[0], &proof_zero, 2, 0, &root).unwrap();
        verify_merkle_chain(&commitments[1], &proof_one, 2, 1, &root).unwrap();
        verify_merkle_chain(&commitments[2], &proof_two, 2, 2, &root).unwrap();
        verify_merkle_chain(&commitments[3], &proof_three, 2, 3, &root).unwrap();
        assert!(verify_merkle_chain(&commitments[1], &proof_one, 2, 0, &root).is_err());
        assert!(verify_merkle_chain(&commitments[0], &proof_zero, 1, 0, &root).is_err());
        assert_eq!(merkle_path_bits(0, 2).unwrap(), 0);
        assert_eq!(merkle_path_bits(1, 2).unwrap(), 1);
        assert_eq!(merkle_path_bits(2, 2).unwrap(), 2);
        assert_eq!(merkle_path_bits(3, 2).unwrap(), 3);
        assert_eq!(CHAIN_DOMAIN, b"crash_bankroll/seed_chain/v1");
    }

    #[test]
    fn payout_reservation_has_stake_and_aggregate_caps() {
        let cap = round_payout_cap(1_000_000).unwrap();
        assert_eq!(cap, 10_000);
        assert_eq!(
            reserve_round_payout(5_000, 15_000, 1_000, cap).unwrap(),
            8_500
        );
        assert!(reserve_round_payout(10_001, 10_000, 0, cap).is_err());
        assert!(reserve_round_payout(5_000, 15_000, 5_000, cap).is_err());
        assert!(add_actual_payout(9_000, 1_001, cap).is_err());
    }

    #[test]
    fn arithmetic_boundaries_are_checked() {
        assert_eq!(mul_div_floor(u64::MAX, 10_000, 10_000).unwrap(), u64::MAX);
        assert!(mul_div_floor(u64::MAX, 999_999, 10_000).is_err());
        assert!(checked_add_u64(u64::MAX, 1).is_err());
        assert!(checked_sub_u64(0, 1).is_err());
        assert_eq!(round_payout_cap(99).unwrap(), 0);
        assert_eq!(round_payout_cap(100).unwrap(), 1);
    }

    #[test]
    fn settlement_winner_and_loser_are_derived_without_iteration() {
        assert!(is_winner(false, 15_000, 14_999));
        assert!(!is_winner(true, 999_999, 10_000));
        assert!(!is_winner(false, 13_000, 14_000));
        assert_eq!(requested_gross_payout(101, 15_000).unwrap(), 151);
    }

    #[test]
    fn deposit_share_issuance_is_one_to_one() {
        let initial_supply = 700u64;
        let initial_vault = 1_000u64;
        let deposit = 300u64;
        let final_supply = checked_add_u64(initial_supply, deposit).unwrap();
        let final_vault = checked_add_u64(initial_vault, deposit).unwrap();
        assert_eq!(final_supply, 1_000);
        assert_eq!(final_vault, 1_300);
        assert!(bankroll_is_consistent(final_vault, final_supply, 0));
    }

    #[test]
    fn withdrawal_cooldown_is_exactly_twenty_four_hours() {
        let requested_at = 1_700_000_000i64;
        let unlock_at = requested_at + WITHDRAWAL_COOLDOWN_SECONDS;
        assert_eq!(unlock_at - requested_at, 86_400);
    }

    #[test]
    fn the_withdrawal_cooldown_floor_is_enforced_by_the_constant() {
        // request_withdraw rejects anything below MIN_WITHDRAWAL_COOLDOWN_SECONDS,
        // which is what stops a shortened cooldown from becoming an instant
        // drain. The in-process tests exercise the instruction, so pin the
        // constants themselves here: a lowered floor would otherwise only show up
        // as an instruction test that still passes.
        // Both pinned exactly. The invariant that the floor sits below the
        // default follows from 60 < 86,400, and a relational assert between two
        // literals is folded away by the compiler, so it would test nothing.
        assert_eq!(WITHDRAWAL_COOLDOWN_SECONDS, 86_400);
        assert_eq!(MIN_WITHDRAWAL_COOLDOWN_SECONDS, 60);
    }

    #[test]
    fn finalization_deadline_uses_minimum_age() {
        assert_eq!(deadline_at_or_after(200, 300), 300);
        assert_eq!(deadline_at_or_after(400, 300), 400);
        assert_eq!(deadline_at_or_range(i64::MAX, i64::MAX), i64::MAX);
    }

    fn deadline_at_or_range(deadline: i64, minimum: i64) -> i64 {
        deadline_at_or_after(deadline, minimum)
    }

    #[test]
    fn bankroll_consistency_reserves_supply_and_payouts() {
        assert!(bankroll_is_consistent(1_000, 700, 300));
        assert!(!bankroll_is_consistent(999, 700, 300));
        assert!(!bankroll_is_consistent(u64::MAX, 1, u64::MAX));
    }

    #[test]
    fn crash_time_tracks_exponential_curve() {
        let two_x = crash_time_millis(20_000);
        let one_hundred_x = crash_time_millis(1_000_000);
        assert!((two_x as i64 - 11_552).abs() <= 2);
        assert!((one_hundred_x as i64 - 76_753).abs() <= 2);
        assert_eq!(crash_time_millis(10_000), 0);
    }
}
