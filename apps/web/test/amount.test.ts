import { describe, expect, test } from "bun:test";
import {
  bankrollHeadroom,
  describeBetOutcome,
  formatBaseUnits,
  formatCountdown,
  formatDurationSeconds,
  formatIntegerRatio,
  formatMultiplierBps,
  hasBetForRound,
  maxPayoutForStake,
  parseAutoCashoutBps,
  parseBaseUnits,
  remainingPayoutCapacity,
  roundPayoutCapacity,
  U64_MAX,
} from "../src/lib/format/amount";

describe("exact amount formatting", () => {
  test("parses and formats nine-decimal base units", () => {
    expect(parseBaseUnits("1.234567891")).toBe(1_234_567_891n);
    expect(formatBaseUnits(1_234_567_891n, 9, 9)).toBe("1.234567891");
  });

  test("rejects excess precision and malformed values", () => {
    expect(() => parseBaseUnits("1.0000000001")).toThrow("decimal places");
    expect(() => parseBaseUnits("1e-3")).toThrow("valid");
    expect(() => parseBaseUnits("-1")).toThrow("valid");
  });

  test("validates protocol auto-cashout bounds", () => {
    expect(parseAutoCashoutBps("2")).toBe(20_000);
    expect(parseAutoCashoutBps("2.3456")).toBe(23_456);
    expect(() => parseAutoCashoutBps("0.99")).toThrow("between");
    expect(() => parseAutoCashoutBps("100")).toThrow("between");
  });

  test("calculates reserves and capacity with integers", () => {
    expect(maxPayoutForStake(2_000_000_000n, 20_000)).toBe(4_000_000_000n);
    expect(roundPayoutCapacity(123_456_789n)).toBe(1_234_567n);
    expect(formatMultiplierBps(20_000n)).toBe("2x");
    expect(formatCountdown(3_661_000)).toBe("01:01:01");
  });

  test("formats ratios without converting large integers through Number", () => {
    expect(
      formatIntegerRatio(42_000_000_000n * 1_000_000_000n, 41_000_000_000n * 1_000_000_000n),
    ).toBe("1.024390");
    expect(formatIntegerRatio(9_007_199_254_740_993n, 9_007_199_254_740_992n, 18)).toBe(
      "1.000000000000000111",
    );
    expect(formatIntegerRatio(1n, 0n)).toBeNull();
  });

  test("derives remaining round capacity without double-subtracting", () => {
    expect(remainingPayoutCapacity(1_000n, 250n)).toBe(750n);
    expect(remainingPayoutCapacity(1_000n, 1_000n)).toBe(0n);
    expect(remainingPayoutCapacity(1_000n, 1_001n)).toBe(0n);
    expect(remainingPayoutCapacity(1_000n, null)).toBeNull();
    expect(bankrollHeadroom(10_000n, 4_000n, 2_000n)).toBe(4_000n);
    expect(bankrollHeadroom(5_000n, 4_000n, 2_000n)).toBe(0n);
  });

  test("rejects an amount the program could not encode as a u64", () => {
    // Every amount reaches the program as a u64. Without a bound the form
    // accepted the value and the failure surfaced later as "unsigned
    // instruction value is out of range" from the instruction builder, with no
    // field to point at.
    const ceiling = `${U64_MAX / 10n ** 9n}.${(U64_MAX % 10n ** 9n).toString().padStart(9, "0")}`;
    expect(ceiling).toBe("18446744073.709551615");
    expect(parseBaseUnits(ceiling, 9)).toBe(U64_MAX);

    // The bound is the real u64 edge and not a convenient round number: the
    // largest representable value parses, and exactly one lamport more does not.
    const overByOne = "18446744073.709551616";
    expect(() => parseBaseUnits(overByOne, 9)).toThrow("larger than");
    expect(() => parseBaseUnits("20000000000", 9)).toThrow("larger than");
    expect(() => parseBaseUnits("18446744074", 9)).toThrow("larger than");

    // Normal amounts are unaffected.
    expect(parseBaseUnits("1.5", 9)).toBe(1_500_000_000n);
    expect(parseBaseUnits("0.000000001", 9)).toBe(1n);
  });
});

describe("formatDurationSeconds", () => {
  // The withdrawal panel prints the cooldown it recovered from the chain. It used to
  // label the raw seconds count as hours, so the twenty four hour cooldown the contract
  // actually applied was shown to the user as 86400 h. These pin the units, because the
  // failure mode is a plausible looking number that is wrong by three thousand six
  // hundred, which is exactly the kind of thing a transparency panel must not do.
  test("renders the real withdrawal cooldown as a day, not as eighty six thousand hours", () => {
    expect(formatDurationSeconds(86_400n)).toBe("1 d");
    expect(formatDurationSeconds(86_400)).toBe("1 d");
  });

  test("scales units instead of assuming hours", () => {
    expect(formatDurationSeconds(604_800n)).toBe("7 d");
    expect(formatDurationSeconds(3_661n)).toBe("1 h 1 m");
    expect(formatDurationSeconds(45n)).toBe("45 s");
    expect(formatDurationSeconds(0n)).toBe("0 s");
  });

  test("refuses to render a value it cannot represent", () => {
    // Better an explicit dash than a number that implies a duration nobody applied.
    expect(formatDurationSeconds(-1)).toBe("—");
    expect(formatDurationSeconds(Number.NaN)).toBe("—");
    expect(formatDurationSeconds(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("a bet already placed in this round", () => {
  const bet = {
    roundId: 977n,
    stakeLamports: 10_000_000n,
    autoCashoutBps: 20_000,
    maxPayoutLamports: 20_000_000n,
    status: "Paid" as const,
  };

  // A bet is keyed by round and player, so a second one in the same round cannot succeed.
  // The panel used to keep offering the button anyway, which cost the user a fee to
  // discover something the chain already knew.
  test("recognises a bet belonging to the round on screen", () => {
    expect(hasBetForRound(bet, "977")).toBe(true);
  });

  test("does not mistake another round's bet, or an absent read, for one", () => {
    expect(hasBetForRound({ ...bet, roundId: 976n }, "977")).toBe(false);
    expect(hasBetForRound(null, "977")).toBe(false);
    expect(hasBetForRound(undefined, "977")).toBe(false);
    expect(hasBetForRound(bet, null)).toBe(false);
  });

  test("describes each outcome without claiming a transfer that has not happened", () => {
    expect(describeBetOutcome(bet)).toBe("Paid 0.02 SOL at 2x.");
    // Won has reached the target but the chain has not marked it Paid yet, so calling it
    // paid would be claiming a transfer that has not occurred.
    expect(describeBetOutcome({ ...bet, status: "Won" })).toContain("awaiting settlement");
    expect(describeBetOutcome({ ...bet, status: "Won" })).not.toMatch(/^Paid/);
    expect(describeBetOutcome({ ...bet, status: "Pending" })).toContain("0.01 SOL at 2x");
    expect(describeBetOutcome({ ...bet, status: "Lost" })).toContain("Lost");
    expect(describeBetOutcome({ ...bet, status: "Refunded" })).toContain("returned");
  });
});
