export const PROGRAM_ID = "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd";
export const PROTOCOL_NAME = "crash_bankroll.realtime";
export const PROTOCOL_VERSION = 1;

export const CHAIN_DOMAIN = new TextEncoder().encode("crash_bankroll/seed_chain/v1");
export const OUTCOME_DOMAIN = new TextEncoder().encode("crash_bankroll/outcome/v1");

export const DEFAULT_SEED_COUNT = 10_000_000n;
export const DEFAULT_SEED_BYTES = 320_000_000;
export const MAX_MERKLE_DEPTH = 24;
export const MAX_MERKLE_TREE_SIZE = 1 << MAX_MERKLE_DEPTH;
export const MERKLE_LEAF_PREFIX = 0;
export const MERKLE_NODE_PREFIX = 1;

export const Q = 1n << 53n;
export const BPS_DENOMINATOR = 10_000n;
export const INSTANT_CRASH_BPS = 150n;
export const MAX_CRASH_BPS = 1_000_000n;
export const MIN_AUTO_CASHOUT_BPS = 10_000n;
export const MAX_AUTO_CASHOUT_BPS = 999_999n;
export const PAYOUT_CAP_BPS = 100n;

export const TICK_PERIOD_MS = 50;
export const CURVE_RATE_PER_SECOND = 0.06;
export const HEARTBEAT_PERIOD_MS = 1_000;
export const INTERPOLATION_DELAY_MS = 100;

export const PROGRAM_IDL_FILE = "packages/chain/idl/crash_bankroll.json";
