"use client";

// Imported from the submodule, not the package root. The root re-exports
// ./crypto, which imports node:crypto, and bundling that into a browser throws
// "Synchronous Node crypto is unavailable in the browser" the moment anything
// touches it. That took the whole bankroll page down with it, because the error
// escaped as an unhandled rejection and the page rendered its failure state
// instead of the table. The submodule has no node dependency, so this is safe in
// both environments.
import { withdrawalCooldownSeconds } from "@crashooor/protocol/withdrawal";
import { useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useMemo, useState } from "react";
import { TransactionStatus } from "@/components/game/TransactionStatus";
import { useNetwork } from "@/components/NetworkProvider";
import {
  useCanonicalBankroll,
  useCanonicalRound,
  useUserBalances,
  useWithdrawal,
} from "@/hooks/useChainData";
import { useTransactionAction } from "@/hooks/useTransactionAction";
import {
  bankrollHeadroom,
  formatBaseUnits,
  formatCountdown,
  formatDurationSeconds,
  formatSol,
  parseBaseUnits,
  remainingPayoutCapacity,
} from "@/lib/format/amount";
import { useGameStore } from "@/state/game-store";

function metricSource(status: string, slot: string | null): string {
  if (status === "live") return slot ? `RPC slot ${slot}` : "RPC confirmed";
  if (status === "loading") return "Reading canonical account";
  if (status === "error") return "Unavailable";
  return "Waiting for account read";
}

export function BankrollDashboard() {
  const wallet = useWallet();
  const { config } = useNetwork();
  const bankrollQuery = useCanonicalBankroll();
  const balances = useUserBalances();
  const withdrawal = useWithdrawal();
  const protocolBankroll = useGameStore((state) => state.protocolState.bankroll);
  const roundId = useGameStore((state) => state.protocolState.round?.roundId ?? null);
  const streamTotalCap = useGameStore((state) => state.roundCapacity.totalCapLamports);
  const streamReservedPayout = useGameStore((state) => state.roundCapacity.reservedPayoutLamports);
  const canonicalRoundQuery = useCanonicalRound(roundId);
  const canonicalRound =
    canonicalRoundQuery.data?.roundId.toString() === roundId ? canonicalRoundQuery.data : null;
  const {
    run,
    actionState,
    error: actionError,
    busy,
    canSign,
    networkMatches,
    readOnly,
  } = useTransactionAction();
  const [depositAmount, setDepositAmount] = useState("1.00");
  const [withdrawAmount, setWithdrawAmount] = useState("0.10");
  const [now, setNow] = useState(() => Date.now());
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const canonical = bankrollQuery.data;
  const vaultLamports =
    canonical?.vaultLamports ?? (protocolBankroll?.vault ? BigInt(protocolBankroll.vault) : null);
  const hsolSupply =
    canonical?.hsolSupply ?? (protocolBankroll?.mint ? BigInt(protocolBankroll.mint) : null);
  const exchangeRate = canonical?.exchangeRate ?? null;
  const reservedPayoutLiabilities =
    canonical?.house?.reservedPayout ??
    (protocolBankroll?.reserved === undefined ? null : BigInt(protocolBankroll.reserved));
  const contractHeadroom =
    vaultLamports !== null && hsolSupply !== null && reservedPayoutLiabilities !== null
      ? bankrollHeadroom(vaultLamports, hsolSupply, reservedPayoutLiabilities)
      : null;
  const totalCap = canonicalRound?.payoutCapLamports ?? streamTotalCap;
  const reservedPayout = canonicalRound?.reservedPayout ?? streamReservedPayout;
  const remainingCapacity = remainingPayoutCapacity(totalCap, reservedPayout);
  const unlockAt =
    withdrawal.data?.unlockAt === undefined ? null : Number(withdrawal.data.unlockAt) * 1_000;
  const cooldownRemaining = unlockAt === null ? null : Math.max(0, unlockAt - now);
  const canWithdraw = withdrawal.data?.state === "Requested" && cooldownRemaining === 0;
  // Recover the cooldown that was actually applied from the request's own
  // timestamps, rather than assuming the 24 hour default.
  const appliedCooldown = useMemo(() => {
    if (withdrawal.data?.requestedAt === undefined || withdrawal.data?.unlockAt === undefined) {
      return null;
    }
    try {
      return formatDurationSeconds(
        withdrawalCooldownSeconds(withdrawal.data.requestedAt, withdrawal.data.unlockAt),
      );
    } catch {
      return null;
    }
  }, [withdrawal.data?.requestedAt, withdrawal.data?.unlockAt]);
  const canCancel = withdrawal.data?.state === "Requested";
  // One request per wallet. Asking again does not queue a second one: the program returns
  // the locked hSOL and re-locks the new amount, which restarts the twenty four hour
  // cooldown from now. That is the user's own protection being silently reset by a button
  // that gave no hint it would do that, so it is refused here instead and the pending
  // request below is the place to act on it.
  const requestPending = canCancel;

  const depositParsed = useMemo(() => {
    try {
      return { value: parseBaseUnits(depositAmount, 9), error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : "Invalid deposit" };
    }
  }, [depositAmount]);
  const withdrawalParsed = useMemo(() => {
    try {
      return { value: parseBaseUnits(withdrawAmount, 9), error: null };
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : "Invalid withdrawal" };
    }
  }, [withdrawAmount]);

  const submitDeposit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    if (readOnly) {
      setFormError("This screen is read-only until a production live stream is available.");
      return;
    }
    if (!wallet.connected) {
      setFormError("Connect a wallet before depositing.");
      return;
    }
    if (depositParsed.value === null || depositParsed.value <= 0n) {
      setFormError(depositParsed.error ?? "Enter a positive deposit amount.");
      return;
    }
    const balance = balances.data?.solLamports;
    if (balance !== undefined && balance !== null && depositParsed.value > balance) {
      setFormError("Deposit exceeds the connected SOL balance.");
      return;
    }
    await run("deposit", { amount: depositParsed.value });
  };

  const submitWithdrawal = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    if (readOnly) {
      setFormError("This screen is read-only until a production live stream is available.");
      return;
    }
    if (!wallet.connected) {
      setFormError("Connect a wallet before requesting a withdrawal.");
      return;
    }
    // Checked here as well as on the button, because a disabled button is not a guarantee:
    // submitting the form with Enter still reaches this handler, and a stale render can
    // still show an enabled one.
    if (requestPending) {
      setFormError(
        "A withdrawal is already requested. Requesting again would return the locked hSOL and restart the cooldown.",
      );
      return;
    }
    if (withdrawalParsed.value === null || withdrawalParsed.value <= 0n) {
      setFormError(withdrawalParsed.error ?? "Enter a positive withdrawal amount.");
      return;
    }
    const balance = balances.data?.hsolBaseUnits;
    if (balance !== undefined && balance !== null && withdrawalParsed.value > balance) {
      setFormError("Withdrawal exceeds the connected hSOL balance.");
      return;
    }
    await run("request_withdraw", { amount: withdrawalParsed.value });
  };

  return (
    <div className="space-y-5">
      <section className="panel p-4 sm:p-6" aria-labelledby="bankroll-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="eyebrow">Canonical account state</p>
            <h1 id="bankroll-heading" className="mt-2 text-2xl font-semibold text-ink">
              Bankroll dashboard
            </h1>
            <p className="mt-1 text-sm text-ink-muted">
              {/*
                This used to say the metrics were read-only unconditionally, which
                stopped being true the moment the stream went live and the page became
                writable. A caption that contradicts the controls under it is worse
                than no caption, because it makes a working button look broken.
              */}
              {readOnly
                ? "Read-only metrics refresh from the selected Solana cluster."
                : "Live metrics from the selected Solana cluster. Connect a matching wallet to deposit or withdraw."}
            </p>
          </div>
          <div className="text-right text-xs text-ink-muted">
            <p>
              {metricSource(
                bankrollQuery.isError ? "error" : canonical ? "live" : "loading",
                canonical?.slot ?? null,
              )}
            </p>
            <p className="mt-1">Network: {config.label}</p>
          </div>
        </div>
        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-hairline bg-white/3 p-4">
            <p className="text-xs text-ink-muted">Vault SOL</p>
            <p className="metric-value mt-2 font-mono">
              {vaultLamports === null ? "—" : `${formatSol(vaultLamports, 4)} SOL`}
            </p>
            <p className="mt-2 text-[11px] text-ink-muted">System vault balance</p>
          </div>
          <div className="rounded-xl border border-hairline bg-white/3 p-4">
            <p className="text-xs text-ink-muted">TVL proxy</p>
            <p className="metric-value mt-2 font-mono">
              {vaultLamports === null ? "—" : `${formatSol(vaultLamports, 4)} SOL`}
            </p>
            <p className="mt-2 text-[11px] text-ink-muted">Gross vault backing proxy</p>
          </div>
          <div className="rounded-xl border border-hairline bg-white/3 p-4">
            <p className="text-xs text-ink-muted">hSOL supply</p>
            <p className="metric-value mt-2 font-mono">
              {hsolSupply === null
                ? "—"
                : `${formatBaseUnits(hsolSupply, canonical?.hsolDecimals ?? 9, 4)} hSOL`}
            </p>
            <p className="mt-2 text-[11px] text-ink-muted">Mint supply at canonical slot</p>
          </div>
          <div className="rounded-xl border border-hairline bg-white/3 p-4">
            <p className="text-xs text-ink-muted">Exchange rate</p>
            <p className="metric-value mt-2 font-mono">
              {exchangeRate === null ? "Unavailable" : `${exchangeRate} SOL/hSOL`}
            </p>
            <p className="mt-2 text-[11px] text-ink-muted">Vault backing divided by supply</p>
          </div>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-magenta/20 bg-magenta/5 p-4">
            <p className="text-xs text-ink-muted">Remaining round payout capacity</p>
            <p className="mt-2 font-mono text-xl text-magenta-soft">
              {remainingCapacity === null
                ? "Unavailable"
                : `${formatSol(remainingCapacity, 4)} SOL`}
            </p>
            <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
              Estimated as round cap minus reserved payout; canonical chain state is preferred.
              Total cap: {totalCap === null ? "Unavailable" : `${formatSol(totalCap, 4)} SOL`} ·{" "}
              reserved:{" "}
              {reservedPayout === null ? "Unavailable" : `${formatSol(reservedPayout, 4)} SOL`}.
              Round: {roundId ?? "—"}.
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
              Contract headroom after hSOL supply and reserves:{" "}
              {contractHeadroom === null ? "Unavailable" : `${formatSol(contractHeadroom, 4)} SOL`}.
            </p>
          </div>
          <div className="rounded-xl border border-hairline bg-white/3 p-4">
            <p className="text-xs text-ink-muted">Estimated APY</p>
            <p className="mt-2 text-lg font-semibold text-amber">
              Unavailable — insufficient observed history
            </p>
            <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
              No versioned backend methodology is present. This dashboard does not invent or
              annualize a yield number.
            </p>
          </div>
        </div>
        {bankrollQuery.isError && (
          <p className="mt-3 text-xs text-rose-soft" role="alert">
            Canonical RPC read failed:{" "}
            {bankrollQuery.error instanceof Error ? bankrollQuery.error.message : "unknown error"}
          </p>
        )}
      </section>

      <div className="grid gap-5 lg:grid-cols-2">
        <section className="panel p-4 sm:p-5" aria-labelledby="deposit-heading">
          <p className="eyebrow">User-signed action</p>
          <h2 id="deposit-heading" className="mt-1 text-lg font-semibold text-ink">
            Deposit SOL
          </h2>
          <p className="mt-2 text-xs leading-relaxed text-ink-muted">
            The program mints hSOL to your derived legacy SPL Token ATA after your signature.
          </p>
          <form className="mt-4 space-y-3" onSubmit={submitDeposit}>
            <label className="block text-xs font-semibold text-ink-soft" htmlFor="deposit-amount">
              SOL amount
              <input
                id="deposit-amount"
                className="input mt-1"
                inputMode="decimal"
                value={depositAmount}
                onChange={(event) => setDepositAmount(event.target.value)}
                aria-invalid={Boolean(depositParsed.error)}
              />
            </label>
            <div className="flex justify-between text-[11px] text-ink-muted">
              <span>Available SOL</span>
              <span>
                {balances.data?.solLamports === null || balances.data?.solLamports === undefined
                  ? "Unavailable"
                  : formatSol(balances.data.solLamports, 4)}
              </span>
            </div>
            <button
              className="button button-primary w-full"
              type="submit"
              disabled={readOnly || !wallet.connected || !canSign || !networkMatches || busy}
            >
              {busy ? "Transaction in progress…" : "Review deposit"}
            </button>
          </form>
        </section>
        <section className="panel p-4 sm:p-5" aria-labelledby="withdraw-heading">
          <p className="eyebrow">User-signed action</p>
          <h2 id="withdraw-heading" className="mt-1 text-lg font-semibold text-ink">
            Withdraw hSOL
          </h2>
          <p className="mt-2 text-xs leading-relaxed text-ink-muted">
            Requests lock hSOL in escrow for a 24 hour cooldown. The unlock time below is read from
            the request on chain, so it always reflects the cooldown that was actually applied.
          </p>
          <form className="mt-4 space-y-3" onSubmit={submitWithdrawal}>
            <label className="block text-xs font-semibold text-ink-soft" htmlFor="withdraw-amount">
              hSOL amount
              <input
                id="withdraw-amount"
                className="input mt-1"
                inputMode="decimal"
                value={withdrawAmount}
                onChange={(event) => setWithdrawAmount(event.target.value)}
                aria-invalid={Boolean(withdrawalParsed.error)}
              />
            </label>
            <div className="flex justify-between text-[11px] text-ink-muted">
              <span>Available hSOL</span>
              <span>
                {balances.data?.hsolBaseUnits === null || balances.data?.hsolBaseUnits === undefined
                  ? "Unavailable"
                  : formatBaseUnits(balances.data.hsolBaseUnits, 9, 4)}
              </span>
            </div>
            <button
              className="button button-primary w-full"
              type="submit"
              disabled={
                readOnly ||
                !wallet.connected ||
                !canSign ||
                !networkMatches ||
                busy ||
                requestPending
              }
            >
              {busy
                ? "Transaction in progress…"
                : requestPending
                  ? "Withdrawal already requested"
                  : "Request withdrawal"}
            </button>
          </form>
        </section>
      </div>

      <section className="panel p-4 sm:p-5" aria-labelledby="withdrawal-state-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="eyebrow">Withdrawal request</p>
            <h2 id="withdrawal-state-heading" className="mt-1 text-lg font-semibold text-ink">
              Cooldown and terminal actions
            </h2>
          </div>
          <span className="rounded-full border border-hairline px-2 py-1 text-xs text-ink-muted">
            {withdrawal.data?.state ?? "none"}
          </span>
        </div>
        {withdrawal.data ? (
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-hairline bg-white/3 p-3">
              <p className="text-xs text-ink-muted">Amount</p>
              <p className="mt-1 font-mono text-ink">
                {formatBaseUnits(withdrawal.data.amount, 9, 4)} hSOL
              </p>
            </div>
            <div className="rounded-xl border border-hairline bg-white/3 p-3">
              <p className="text-xs text-ink-muted">Unlock</p>
              <p className="mt-1 font-mono text-ink">
                {unlockAt === null ? "Unavailable" : new Date(unlockAt).toLocaleString()}
              </p>
            </div>
            <div className="rounded-xl border border-hairline bg-white/3 p-3">
              <p className="text-xs text-ink-muted">Remaining</p>
              <p className="mt-1 font-mono text-amber">
                {cooldownRemaining === null ? "—" : formatCountdown(cooldownRemaining)}
              </p>
            </div>
            <div className="rounded-xl border border-hairline bg-white/3 p-3">
              <p className="text-xs text-ink-muted">Cooldown applied</p>
              <p className="mt-1 font-mono text-ink">{appliedCooldown}</p>
            </div>
          </div>
        ) : (
          <p className="mt-4 text-sm text-ink-muted">
            No withdrawal request account was found for this wallet.
          </p>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            className="button button-danger"
            type="button"
            disabled={
              readOnly || !wallet.connected || !canSign || !networkMatches || !canCancel || busy
            }
            onClick={() => void run("cancel_withdraw")}
          >
            Cancel request
          </button>
          <button
            className="button button-primary"
            type="button"
            disabled={
              readOnly || !wallet.connected || !canSign || !networkMatches || !canWithdraw || busy
            }
            onClick={() => void run("withdraw")}
          >
            Withdraw after unlock
          </button>
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-ink-muted">
          The countdown is read from the canonical WithdrawalRequest account and refreshed on chain.
          Client timers never unlock funds by themselves.
        </p>
      </section>

      {formError && (
        <p
          className="rounded-xl border border-rose/25 bg-rose/10 px-4 py-3 text-sm text-rose-soft"
          role="alert"
        >
          {formError}
        </p>
      )}
      <TransactionStatus localError={actionError} />
      <p className="text-center text-[11px] text-ink-faint">
        Current action: {actionState.kind ?? "none"}
      </p>
    </div>
  );
}
