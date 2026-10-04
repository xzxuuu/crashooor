"use client";

import { MAX_AUTO_CASHOUT_BPS, MIN_AUTO_CASHOUT_BPS } from "@crashooor/protocol/constants";
import { useWallet } from "@solana/wallet-adapter-react";
import { useMemo, useRef, useState } from "react";
import { TransactionStatus } from "@/components/game/TransactionStatus";
import { useNetwork } from "@/components/NetworkProvider";
import { useCanonicalRound, useUserBalances, useUserBet } from "@/hooks/useChainData";
import { useTransactionAction } from "@/hooks/useTransactionAction";
import {
  describeBetOutcome,
  formatMultiplierBps,
  formatSol,
  hasBetForRound,
  maxPayoutForStake,
  parseAutoCashoutBps,
  parseBaseUnits,
  remainingPayoutCapacity,
} from "@/lib/format/amount";
import { useGameStore } from "@/state/game-store";

function inputClass(error: string | null): string {
  return `input ${error ? "border-rose/70" : ""}`;
}

export function BetPanel() {
  const wallet = useWallet();
  const { config } = useNetwork();
  const roundId = useGameStore((state) => state.protocolState.round?.roundId ?? null);
  const phase = useGameStore((state) => state.protocolState.round?.phase ?? "offline");
  const connectionStatus = useGameStore((state) => state.status);
  const streamTotalCap = useGameStore((state) => state.roundCapacity.totalCapLamports);
  const streamReservedPayout = useGameStore((state) => state.roundCapacity.reservedPayoutLamports);
  const canonicalRoundQuery = useCanonicalRound(roundId);
  const canonicalRound =
    canonicalRoundQuery.data?.roundId.toString() === roundId ? canonicalRoundQuery.data : null;
  const balances = useUserBalances();
  // A bet is keyed by round and player, so a second one in the same round cannot succeed.
  // The chain already knows, so ask it rather than letting the user pay a fee to find out.
  const userBetQuery = useUserBet(roundId);
  // Recorded locally the moment a bet is accepted, so the panel stops selling the round
  // before the chain read comes back. Without it there is a window between the signature
  // landing and the next poll, and in that window the button invites the one transaction
  // the program must reject. The chain read still wins: it is what this falls back to
  // across reloads.
  const [locallyBetRoundId, setLocallyBetRoundId] = useState<string | null>(null);
  const existingBet =
    userBetQuery.data !== undefined && hasBetForRound(userBetQuery.data, roundId)
      ? userBetQuery.data
      : null;
  const roundAlreadyBetted = existingBet !== null || locallyBetRoundId === roundId;
  const {
    run,
    actionState,
    error: actionError,
    busy,
    canSign,
    networkMatches,
    readOnly,
  } = useTransactionAction();
  const [amount, setAmount] = useState("0.10");
  const [target, setTarget] = useState("2.00");
  const [validationError, setValidationError] = useState<string | null>(null);
  const lock = useRef(false);

  const amountParsed = useMemo(() => {
    try {
      return { value: parseBaseUnits(amount, 9), error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : "Invalid amount" };
    }
  }, [amount]);
  const targetParsed = useMemo(() => {
    try {
      return { value: parseAutoCashoutBps(target), error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : "Invalid target" };
    }
  }, [target]);
  const amountError = amountParsed.error;
  const targetError = targetParsed.error;
  const availableLamports = balances.data?.solLamports ?? null;
  const totalCap = canonicalRound?.payoutCapLamports ?? streamTotalCap;
  const reservedPayout = canonicalRound?.reservedPayout ?? streamReservedPayout;
  const remainingCapacity = remainingPayoutCapacity(totalCap, reservedPayout);
  const capacityUnavailable = totalCap === null || remainingCapacity === null;
  // Total by construction. maxPayoutForStake throws on a non-positive stake or target, and
  // this runs during render, so a field holding zero threw inside React and took the whole
  // page down to the error boundary. Typing 0 into the stake field is not an exotic thing
  // for a player to do, and the cost was losing the app mid round.
  const quote =
    amountParsed.value !== null &&
    amountParsed.value > 0n &&
    targetParsed.value !== null &&
    targetParsed.value > 0
      ? maxPayoutForStake(amountParsed.value, targetParsed.value)
      : null;
  /**
   * Why the form cannot be submitted, when the reason is something about the input.
   *
   * A disabled button with no stated reason is its own failure: the player cannot tell
   * whether the app is broken, the round is closed, or the number they typed is wrong. The
   * capacity case was the worst of them, because a target that looked reasonable could be
   * refused for a payout the round cannot cover, with nothing on screen saying so.
   *
   * Only input problems are reported here. Connection and stream problems are already
   * named on the button itself.
   */
  const inputBlockedReason = (() => {
    if (amountError !== null) return amountError;
    if (targetError !== null) return targetError;
    if (amountParsed.value === 0n) return "Enter a stake greater than zero.";
    if (
      amountParsed.value !== null &&
      availableLamports !== null &&
      amountParsed.value > availableLamports
    ) {
      return "Stake exceeds the connected wallet SOL balance.";
    }
    if (quote !== null && remainingCapacity !== null && quote > remainingCapacity) {
      return "The requested maximum payout exceeds the remaining round capacity.";
    }
    return null;
  })();

  const canBet =
    phase === "betting" &&
    // Already bet this round. The program would reject the second attempt, so the button
    // says so instead of taking a fee for a transaction that cannot land.
    !roundAlreadyBetted &&
    !readOnly &&
    !capacityUnavailable &&
    wallet.connected &&
    canSign &&
    networkMatches &&
    amountParsed.value !== null &&
    targetParsed.value !== null &&
    quote !== null &&
    (remainingCapacity === null || quote <= remainingCapacity) &&
    (availableLamports === null || amountParsed.value <= availableLamports);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (lock.current) return;
    setValidationError(null);
    if (readOnly) {
      setValidationError(
        connectionStatus === "demo"
          ? "Demo mode is read-only. A production live stream is required to sign."
          : "Betting is read-only until a production live stream is available.",
      );
      return;
    }
    if (!wallet.connected) {
      setValidationError("Connect a wallet before placing a bet.");
      return;
    }
    if (!wallet.publicKey) {
      setValidationError("The connected wallet has no public key.");
      return;
    }
    if (!networkMatches) {
      setValidationError(`Switch your wallet to ${config.label} before placing a bet.`);
      return;
    }
    if (capacityUnavailable) {
      setValidationError(
        "Remaining round capacity is unavailable; wait for the canonical round read.",
      );
      return;
    }
    if (phase !== "betting") {
      setValidationError("Betting is closed for the current round.");
      return;
    }
    if (amountParsed.value === null || targetParsed.value === null) {
      setValidationError(amountError ?? targetError ?? "Enter a valid stake and target.");
      return;
    }
    if (inputBlockedReason !== null) {
      setValidationError(inputBlockedReason);
      return;
    }

    if (roundId === null) {
      setValidationError("No active round is available.");
      return;
    }
    lock.current = true;
    const accepted = await run("bet", {
      amount: amountParsed.value,
      roundId: BigInt(roundId),
      autoCashoutBps: targetParsed.value,
    });
    // Only on acceptance. A rejected or failed attempt leaves the round open, which is
    // right: the chain read decides, and a local flag that outlived a failed bet would
    // lock a player out of a round they never entered.
    if (accepted) setLocallyBetRoundId(roundId);
    lock.current = false;
  };

  return (
    <section className="panel p-4 sm:p-5" aria-labelledby="bet-heading">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="eyebrow">Player action</p>
          <h2 id="bet-heading" className="mt-1 text-lg font-semibold text-ink">
            Place a bet
          </h2>
        </div>
        <span className="rounded-full border border-hairline px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
          SOL stake
        </span>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-ink-muted">
        The target is recorded on-chain. It is not an unattended signature and reaching it is not a
        guarantee.
      </p>
      <form className="mt-5 space-y-4" onSubmit={submit} noValidate>
        <div>
          <label className="text-xs font-semibold text-ink-soft" htmlFor="stake">
            Stake amount
          </label>
          <div className="mt-1 flex gap-2">
            <input
              id="stake"
              className={inputClass(amountError)}
              inputMode="decimal"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              aria-invalid={Boolean(amountError)}
              aria-describedby="stake-help stake-error"
            />
            <span className="grid min-w-16 place-items-center rounded-lg border border-hairline bg-white/5 px-3 font-mono text-xs text-ink-muted">
              SOL
            </span>
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-ink-muted">
            <span id="stake-help">Exact base units; network fees are separate.</span>
            <span>
              {availableLamports === null
                ? "Balance unavailable"
                : `${formatSol(availableLamports, 4)} available`}
            </span>
          </div>
          {amountError && (
            <p id="stake-error" className="mt-1 text-xs text-rose-soft">
              {amountError}
            </p>
          )}
        </div>
        <div>
          <label className="text-xs font-semibold text-ink-soft" htmlFor="target">
            Auto-cashout target
          </label>
          <div className="mt-1 flex gap-2">
            <input
              id="target"
              className={inputClass(targetError)}
              inputMode="decimal"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              aria-invalid={Boolean(targetError)}
              aria-describedby="target-help target-error"
            />
            <span className="grid min-w-16 place-items-center rounded-lg border border-hairline bg-white/5 px-3 font-mono text-xs text-ink-muted">
              multiplier
            </span>
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-ink-muted">
            <span id="target-help">
              Protocol range {formatMultiplierBps(MIN_AUTO_CASHOUT_BPS)}–
              {formatMultiplierBps(MAX_AUTO_CASHOUT_BPS)}
            </span>
            <span>
              {targetParsed.value === null ? "—" : formatMultiplierBps(BigInt(targetParsed.value))}
            </span>
          </div>
          {targetError && (
            <p id="target-error" className="mt-1 text-xs text-rose-soft">
              {targetError}
            </p>
          )}
        </div>
        <div className="rounded-xl border border-magenta/15 bg-magenta/5 p-3 text-xs">
          <div className="flex justify-between gap-3">
            <span className="text-ink-muted">Maximum on-chain payout quote</span>
            <span className="font-mono text-magenta-soft">
              {quote === null ? "—" : `${formatSol(quote, 4)} SOL`}
            </span>
          </div>
          <div className="mt-2 flex justify-between gap-3">
            <span className="text-ink-muted">Remaining round capacity</span>
            <span className="font-mono text-ink">
              {remainingCapacity === null
                ? "Unavailable"
                : `${formatSol(remainingCapacity, 4)} SOL`}
            </span>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
            Estimated as round cap minus reserved payout; canonical chain state is preferred. The
            program and cluster simulation remain authoritative.
          </p>
        </div>
        {(validationError ?? inputBlockedReason) && (
          <p
            className="rounded-lg border border-rose/25 bg-rose/10 px-3 py-2 text-xs text-rose-soft"
            role="alert"
          >
            {validationError ?? inputBlockedReason}
          </p>
        )}
        {existingBet !== null && (
          <div
            className="rounded-xl border border-hairline bg-white/3 p-3"
            role="status"
            data-testid="existing-bet"
          >
            <p className="text-xs text-ink-muted">Your bet this round</p>
            <p className="mt-1 text-sm text-ink">{describeBetOutcome(existingBet)}</p>
            {roundId !== null && (
              <a
                className="mt-2 inline-block text-xs text-amber underline"
                href={`/rounds/${roundId}`}
              >
                View round {roundId}
              </a>
            )}
          </div>
        )}
        <button
          className="button button-primary w-full"
          type="submit"
          disabled={!canBet || busy || lock.current}
        >
          {busy
            ? "Transaction in progress…"
            : readOnly
              ? connectionStatus === "demo"
                ? "Read-only demo"
                : "Read-only until live"
              : roundAlreadyBetted
                ? "Already bet this round"
                : !networkMatches
                  ? `Switch wallet to ${config.label}`
                  : capacityUnavailable
                    ? "Capacity unavailable"
                    : phase !== "betting"
                      ? "Betting closed"
                      : "Review bet in wallet"}
        </button>
        <p className="text-center text-[11px] text-ink-muted">
          Selected network: {config.label}. Confirm your wallet is on the same network.
        </p>
      </form>
      <div className="mt-4 border-t border-hairline pt-4">
        <TransactionStatus localError={actionError} />
        <p className="mt-3 text-[11px] leading-relaxed text-ink-muted">
          This interface does not present authority-only settlement instructions as user actions. A
          cashout target becomes actionable only when the chain program exposes a user-signed path.
        </p>
        <p className="mt-1 font-mono text-[10px] text-ink-faint">
          action: {actionState.kind ?? "none"}
        </p>
      </div>
    </section>
  );
}
