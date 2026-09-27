"use client";

import {
  type BrowserOutcome,
  bytesToHex,
  hexToBytes,
  type MerkleVerification,
  verifyMerkleInclusion,
  verifyOutcomeHex,
} from "@crashooor/protocol/browser-verifier";
import { BPS_DENOMINATOR, PROGRAM_ID } from "@crashooor/protocol/constants";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { useNetwork } from "@/components/NetworkProvider";
import { type RoundVerificationRead, readRoundVerification } from "@/lib/solana/round-verification";

function multiplier(value: bigint): string {
  const whole = value / BPS_DENOMINATOR;
  const fraction = (value % BPS_DENOMINATOR).toString().padStart(4, "0").replace(/0+$/, "");
  return `${whole.toString()}${fraction ? `.${fraction}` : ""}x`;
}

function duration(milliseconds: bigint): string {
  const seconds = Number(milliseconds) / 1_000;
  return `${milliseconds.toString()} ms (${seconds.toFixed(3)} s)`;
}

function unixTime(seconds: bigint): string {
  if (seconds === 0n) return "not recorded";
  return new Date(Number(seconds) * 1_000).toISOString();
}

function short(value: string, visible = 10): string {
  if (value.length <= visible * 2 + 3) return value;
  return `${value.slice(0, visible)}…${value.slice(-visible)}`;
}

type ChainComparison = {
  commitmentMatches: boolean;
  seedMatches: boolean | null;
  outcomeMatches: boolean | null;
  errors: string[];
};

function compareChain(outcome: BrowserOutcome, evidence: RoundVerificationRead): ChainComparison {
  const round = evidence.round;
  const errors: string[] = [];
  const commitmentMatches = bytesToHex(round.seedCommitment) === outcome.seedCommitmentHex;
  if (!commitmentMatches) errors.push("The seed commitment does not match the GameRound account.");
  const seedMatches = ["Finalized", "Completed"].includes(round.state)
    ? bytesToHex(round.seed) === outcome.seedHex
    : null;
  if (seedMatches === false)
    errors.push("The finalized GameRound seed differs from the submitted seed.");
  let outcomeMatches: boolean | null = null;
  if (["Finalized", "Completed"].includes(round.state)) {
    outcomeMatches =
      round.outcomeU === outcome.outcomeU &&
      BigInt(round.crashBps) === outcome.crashBps &&
      round.instantCrash === outcome.instantCrash &&
      round.crashTimeMillis === outcome.crashTimeMillis;
    if (!outcomeMatches)
      errors.push("The finalized on-chain outcome differs from the local calculation.");
  }
  return { commitmentMatches, seedMatches, outcomeMatches, errors };
}

function transactionLabel(transaction: RoundVerificationRead["commitTransaction"]): string {
  return transaction
    ? `${transaction.signature} · slot ${transaction.slot.toString()}`
    : "not found";
}

function transactionTime(transaction: RoundVerificationRead["commitTransaction"]): string | null {
  return transaction?.blockTime === null || transaction?.blockTime === undefined
    ? null
    : new Date(transaction.blockTime * 1_000).toISOString();
}

export function VerifyRound() {
  const { cluster, config } = useNetwork();
  const [seedHex, setSeedHex] = useState("");
  const [roundId, setRoundId] = useState("");
  const [target, setTarget] = useState("");
  const [outcome, setOutcome] = useState<BrowserOutcome | null>(null);
  const [evidence, setEvidence] = useState<RoundVerificationRead | null>(null);
  const [merkle, setMerkle] = useState<MerkleVerification | null>(null);
  const [comparison, setComparison] = useState<ChainComparison | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  function clearResults(): void {
    setOutcome(null);
    setEvidence(null);
    setMerkle(null);
    setComparison(null);
  }

  useEffect(() => {
    if (config.rpcUrl.length === 0) return;
    setEvidence(null);
    setMerkle(null);
    setComparison(null);
  }, [config.rpcUrl]);

  async function calculate(): Promise<void> {
    setError(null);
    setEvidence(null);
    setMerkle(null);
    setComparison(null);
    setWorking(true);
    try {
      setOutcome(await verifyOutcomeHex(seedHex, roundId, target || null));
    } catch (cause) {
      setOutcome(null);
      setError(cause instanceof Error ? cause.message : "Unable to verify the supplied inputs");
    } finally {
      setWorking(false);
    }
  }

  async function fetchChain(): Promise<void> {
    if (!outcome) {
      setError("Run the local calculation before fetching the canonical round.");
      return;
    }
    setError(null);
    setWorking(true);
    try {
      const nextEvidence = await readRoundVerification(config.rpcUrl, outcome.roundId);
      const nextComparison = compareChain(outcome, nextEvidence);
      const nextMerkle = await verifyMerkleInclusion({
        seed: hexToBytes(outcome.seedHex, 32),
        commitment: nextEvidence.round.seedCommitment,
        proof: nextEvidence.round.merkleSiblings,
        depth: nextEvidence.round.merkleDepth,
        leafIndex: nextEvidence.round.merkleLeafIndex,
        pathBits: nextEvidence.round.merklePathBits,
        expectedRoot: nextEvidence.round.merkleRoot,
      });
      setEvidence(nextEvidence);
      setComparison(nextComparison);
      setMerkle(nextMerkle);
      if (!nextMerkle.verified) {
        setError(nextMerkle.error ?? "The Merkle proof did not verify.");
      } else if (nextComparison.errors.length > 0) {
        setError(nextComparison.errors.join(" "));
      }
    } catch (cause) {
      setEvidence(null);
      setMerkle(null);
      setComparison(null);
      setError(
        cause instanceof Error ? cause.message : "Unable to read the canonical GameRound account",
      );
    } finally {
      setWorking(false);
    }
  }

  const round = evidence?.round ?? null;
  const targetValue = outcome?.targetBps ?? null;
  const outcomeIsVisible = outcome !== null;

  return (
    <AppShell>
      <div className="space-y-5">
        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">Provable fairness</p>
          <h1 className="mt-2 text-2xl font-semibold text-ink">Round verifier</h1>
          <p className="mt-2 max-w-3xl text-sm leading-relaxed text-ink-muted">
            Recompute the frozen outcome in your browser with Web Crypto. A seed and round ID prove
            a deterministic calculation only; canonical inclusion requires the on-chain GameRound
            account and its Merkle proof.
          </p>
          <div className="mt-5 grid gap-4 lg:grid-cols-[2fr_1fr_1fr]">
            <label className="grid gap-2 text-xs font-semibold text-ink-soft">
              Server seed hex
              <input
                aria-invalid={error !== null && seedHex.length > 0}
                className="input font-mono text-xs"
                onChange={(event) => {
                  setSeedHex(event.target.value);
                  clearResults();
                }}
                placeholder="64 hexadecimal characters"
                spellCheck={false}
                value={seedHex}
              />
            </label>
            <label className="grid gap-2 text-xs font-semibold text-ink-soft">
              Decimal round ID
              <input
                className="input"
                inputMode="numeric"
                onChange={(event) => {
                  setRoundId(event.target.value);
                  clearResults();
                }}
                placeholder="0"
                value={roundId}
              />
            </label>
            <label className="grid gap-2 text-xs font-semibold text-ink-soft">
              Target (optional)
              <input
                className="input"
                inputMode="decimal"
                onChange={(event) => {
                  setTarget(event.target.value);
                  clearResults();
                }}
                placeholder="2.0000"
                value={target}
              />
            </label>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              className="button button-primary"
              disabled={working}
              onClick={() => void calculate()}
              type="button"
            >
              {working ? "Working…" : "Verify outcome"}
            </button>
            <button
              className="button"
              disabled={working || !outcomeIsVisible}
              onClick={() => void fetchChain()}
              type="button"
            >
              Fetch canonical round
            </button>
            <span className="self-center text-xs text-ink-muted">Network: {config.label}</span>
          </div>
          {error && (
            <p
              className="mt-4 rounded-xl border border-rose/30 bg-rose/10 p-3 text-sm text-rose-soft"
              role="alert"
            >
              {error}
            </p>
          )}
        </section>

        <section aria-live="polite" className="panel p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="eyebrow">Local calculation</p>
              <h2 className="mt-2 text-lg font-semibold text-ink">
                {outcome ? `Round ${outcome.roundId.toString()}` : "Awaiting inputs"}
              </h2>
            </div>
            {outcome && (
              <span className="rounded-full border border-mint/30 bg-mint/10 px-3 py-1 text-xs font-bold text-mint">
                Outcome calculation verified
              </span>
            )}
          </div>
          {outcome ? (
            <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Metric label="Seed commitment" value={short(outcome.seedCommitmentHex, 8)} />
              <Metric label="Outcome U" value={outcome.outcomeU.toString()} />
              <Metric label="Instant threshold U" value={outcome.instantThreshold.toString()} />
              <Metric
                label="Instant branch"
                value={outcome.instantCrash ? "yes · 1.00x · zero payout" : "no"}
              />
              <Metric label="Crash bps" value={outcome.crashBps.toString()} />
              <Metric label="Crash multiplier" value={multiplier(outcome.crashBps)} />
              <Metric label="Crash time" value={duration(outcome.crashTimeMillis)} />
              <Metric label="Digest" value={short(outcome.digestHex, 8)} />
            </div>
          ) : (
            <p className="mt-4 text-sm text-ink-muted">
              No result is displayed until Web Crypto completes.
            </p>
          )}
          {outcome && targetValue !== null && (
            <div className="mt-4 rounded-xl border border-hairline bg-void/40 p-3 text-sm text-ink-soft">
              <span className="font-semibold text-ink">Target {multiplier(targetValue)}:</span>{" "}
              {outcome.targetWins ? `gross payout ${multiplier(targetValue)}` : "no gross payout"} ·
              fee 0
            </div>
          )}
        </section>

        {evidence && round && (
          <section className="panel p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="eyebrow">Canonical chain evidence</p>
                <h2 className="mt-2 text-lg font-semibold text-ink">
                  GameRound PDA #{round.roundId.toString()}
                </h2>
              </div>
              <span className="rounded-full border border-magenta/30 bg-magenta/10 px-3 py-1 text-xs font-bold text-magenta-soft">
                Root fetched from {cluster}
              </span>
            </div>
            <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Metric label="Program ID" value={PROGRAM_ID} />
              <Metric label="Account read slot" value={evidence.accountSlot.toString()} />
              <Metric
                label="Commitment slot"
                value={evidence.commitTransaction?.slot.toString() ?? "not stored in GameRound"}
              />
              <Metric
                label="Commitment time"
                value={
                  transactionTime(evidence.commitTransaction) ?? unixTime(round.bettingStartsAt)
                }
              />
              <Metric
                label="Commit transaction"
                value={transactionLabel(evidence.commitTransaction)}
              />
              <Metric
                label="Reveal signature"
                value={transactionLabel(evidence.revealTransaction)}
              />
              <Metric label="State" value={round.state} />
              <Metric label="Merkle index" value={round.merkleLeafIndex.toString()} />
              <Metric
                label="Merkle depth / tree size"
                value={`${round.merkleDepth} / ${round.merkleTreeSize.toString()}`}
              />
              <Metric label="Merkle path bits" value={round.merklePathBits.toString()} />
              <Metric label="Seed commitment" value={bytesToHex(round.seedCommitment)} />
              <Metric label="Authenticated root" value={bytesToHex(round.merkleRoot)} />
              <Metric label="Payout cap" value={`${round.payoutCapLamports.toString()} lamports`} />
            </div>
            <div className="mt-4 grid gap-3 text-sm md:grid-cols-2">
              <StatusLine
                status={comparison?.commitmentMatches ?? null}
                label="Seed commitment matches GameRound"
              />
              <StatusLine
                status={comparison?.seedMatches ?? null}
                label={
                  comparison?.seedMatches === null
                    ? "Finalized seed comparison is not applicable before reveal"
                    : "Finalized seed matches submitted seed"
                }
              />
              <StatusLine
                status={comparison?.outcomeMatches ?? null}
                label={
                  comparison?.outcomeMatches === null
                    ? "On-chain outcome comparison awaits finalization"
                    : "On-chain outcome matches local calculation"
                }
              />
              <StatusLine
                status={merkle?.verified ?? null}
                label="Seed included in committed Merkle root"
              />
            </div>
            <details className="mt-4 rounded-xl border border-hairline bg-void/40 p-3 text-xs text-ink-muted">
              <summary className="cursor-pointer font-semibold text-ink">
                Merkle proof siblings
              </summary>
              <div className="mt-3 grid gap-2 break-all font-mono text-[0.68rem]">
                {round.merkleSiblings.slice(0, round.merkleDepth).map((sibling, index) => (
                  <div key={bytesToHex(sibling)}>
                    {index}: {bytesToHex(sibling)}
                  </div>
                ))}
              </div>
            </details>
            <p className="mt-4 text-xs leading-relaxed text-amber/80">
              A GameRound account stores the betting-start timestamp, not the original commit slot
              or transaction signature. The verifier labels those fields unavailable rather than
              treating a later round transaction as proof of commit timing.
            </p>
          </section>
        )}

        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">Security limits</p>
          <h2 className="mt-2 text-lg font-semibold text-ink">
            What this verifier does and does not prove
          </h2>
          <ul className="mt-4 grid gap-3 text-sm leading-relaxed text-ink-muted md:grid-cols-2">
            <li>
              Commit integrity is not seed-generation fairness: the house, upgrade authority, or
              entropy operator can still be centralized.
            </li>
            <li>
              The sequential chain leaks future seeds to anyone who learns a current seed;
              historical commitment does not erase that limitation.
            </li>
            <li>
              A 50ms client animation is presentation, not cryptographic timing evidence. A signed
              tick stream or VRF-style construction would be required for stronger timing claims.
            </li>
            <li>
              The on-chain root authenticates inclusion only after it is fetched from the selected
              cluster. A server-supplied root is never treated as authenticated.
            </li>
            <li>
              Protocol upgrades, hSOL backing, and operational liveness remain trust boundaries even
              when the deterministic outcome matches.
            </li>
          </ul>
        </section>
      </div>
    </AppShell>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-hairline bg-void/40 p-3">
      <p className="text-[0.68rem] font-bold uppercase tracking-[0.08em] text-ink-muted">{label}</p>
      <p className="mt-1 break-all text-sm text-ink">{value}</p>
    </div>
  );
}

function StatusLine({ status, label }: { status: boolean | null; label: string }) {
  const state = status === null ? "pending" : status ? "pass" : "fail";
  return (
    <div className="flex items-start gap-2 rounded-xl border border-hairline bg-void/40 p-3">
      <span
        className={
          state === "pass" ? "text-mint" : state === "fail" ? "text-rose-soft" : "text-amber"
        }
        aria-hidden="true"
      >
        {state === "pass" ? "PASS" : state === "fail" ? "FAIL" : "PENDING"}
      </span>
      <span
        className={
          state === "pass" ? "text-mint" : state === "fail" ? "text-rose-soft" : "text-amber"
        }
      >
        {label}
      </span>
    </div>
  );
}
