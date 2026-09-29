# Program integration matrix

The executable host tests cover the corrected capped-Pareto outcome, exact discrete gross-payout expectation, instant and cap thresholds, fixed HMAC vectors, Merkle domain separation, derived path directions, payout reservation, backing invariants, cooldown, checked arithmetic, and minimum finalization age. Instruction-level cases run against the shipped SBF artifact in two tiers.

## Harness

Two tiers, because the SPL Token program is the only missing piece.

In process, `tests/program-in-process.test.ts` uses `litesvm` 1.4 with the workspace `@solana/kit` 8.3 types. It loads `target/deploy/crash_bankroll.so` at its declared id `8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd`, funds a generated authority and payer, places the house, vault, and mint PDAs, and warps the Clock with `setClock` to cross the betting, minimum-finalization, and expiry boundaries. The vault is a native lamport account owned by the system program, which is what `validate_vault` requires. LiteSVM's default genesis already ships the SPL Token and associated-token programs as executable upgradeable accounts, so the deposit, escrow, and redemption paths run in-process too, with no artifact to fetch and no validator. Failures are read from the Anchor log line, so assertions name the exact error. A transaction that fails without a custom code would otherwise read as a success, so the harness also returns the raw failure text and the happy-path assertions check it is null.

The earlier `DeclaredProgramIdMismatch` was a mistyped program id in the probe, not a LiteSVM incompatibility. Passing the id that the artifact actually declares loads it without error.

`scripts/relayer-e2e.ts` is the third tier: it drives the relayer's own resolver against the local validator and now covers `deposit`, `request_withdraw`, and `cancel_withdraw`, asserting the escrow debit, the decoded request account, that `unlock_at - requested_at` is exactly 86400, the escrow return, and that the cancellation closes the request account and returns its rent. The validator tier also proves a withdraw inside the cooldown is rejected with `CooldownNotElapsed`.

Bet placement and settlement run in process as well, since the vault is native lamports and the round needs no token account from the player. They are also kept on the local validator tier: `scripts/local-smoke.ts` plus `bun run smoke:local`, which boots `solana-test-validator`, deploys the same artifact, and runs seven rounds covering settlement, expiry refunds, zero-bet completion, Merkle rejection, and dust sweeping. Keeping them there exercises a real cluster's account and rent behaviour rather than the VM's model of it.

The 24 hour withdrawal cooldown is covered in process. `setClock` makes the boundary reachable without waiting a day: the test deposits, escrows, reads the request account, asserts a withdraw one second early fails with `CooldownNotElapsed`, then warps exactly onto `unlock_at` and asserts the redemption. The withdrawal burns the escrowed hSOL, debits the native vault, returns lamports to the owner, reclaims the request account, and leaves the vault covering the remaining supply.

## Outcome cases

| Case | Input | Required assertion |
| --- | --- | --- |
| Instant threshold | `u = floor(2^53 * 150 / 10000) - 1` and threshold | Below is `instant_crash=true`, 10000 bps, time 0; threshold is normal with 1000000 bps |
| Fixed instant vector | seed `[0; 32]`, round 10 | `u=69626504525288`, instant, 10000 bps, time 0 |
| Fixed normal vector | seed `[0; 32]`, round 0 | `u=3449671850749236`, 26766 bps, time 16409 ms |
| Corrected law | `Q=2^53`, `T=floor(Q*150/10000)`, `N=Q-T`, non-instant `d=u-T+1` | `crash_bps=min(1000000,floor(10000*N/d))` |
| Cap boundary | `d=1` through `floor(10000*N/1000000)` | Crash point is capped at 1000000 bps; the next denominator is 999999 bps |
| Last HMAC value | `u=2^53-1` | Crash point is 10000 bps |
| Representative EV targets | Targets 10000, 10001, 15000, 20000, 100000, and 999999 bps | Exact discrete oracle gives gross EV approximately 9850 bps and edge approximately 150 bps |
| One-times sample | Uniform high-sample `u` | Instant rounds lose; non-instant rounds pay 10000 bps; total expectation is within 2 bps of 9850 |
| Higher targets | Targets 1.00x through 99.9999x | Gross expectation remains approximately 9850 bps under the corrected `N` numerator |
| Curve time | Any finalized `crash_bps` | `round(1000*ln(crash_bps/10000)/0.06)` matches stored milliseconds |

## Seed-chain cases

| Case | Flow | Required assertions |
| --- | --- | --- |
| Batch initialization | Authority initializes root/start/count/depth | Start equals House `next_round_id`, count is positive and at most `2^depth`, depth is at most 24 |
| Domain separation | Build a depth-2 tree | Leaves are `SHA256(0x00 || seed_commitment)`, parents are `SHA256(0x01 || left || right)` |
| Derived path | Commit leaves 0, 1, 2, and 3 | Program derives bits `00`, `01`, `10`, `11`; instruction accepts no path bits |
| Exact depth | Supply a proof matching a different depth | `MerkleProofMismatch` or `InvalidMerkleProofLength` |
| Leaf domain mutation | Alter the seed commitment | `MerkleProofMismatch` |
| Parent domain mutation | Alter either sibling or swap direction | `MerkleProofMismatch` |
| Cursor | Replay, skip, or consume beyond batch leaf count | `SeedBatchCursorMismatch`; Merkle cursor cannot advance twice |
| Commit authority | Commit with a non-authority signer | `Unauthorized`; arbitrary callers cannot consume leaves |
| Finalize revalidation | Finalize after account proof mutation | Stored tree size, derived path, depth, leaf, domains, root, and SHA-256 commitment must all pass |

## Round lifecycle cases

| Case | Flow | Required assertions |
| --- | --- | --- |
| Deposit issuance | Initialize, deposit `N` | Vault and hSOL supply rise by exactly `N`, decimals are 9 |
| Repeated deposit | Deposit twice to one ATA | Recipient balance and supply equal cumulative deposits |
| Duplicate request | Request twice | Second request fails because the owner request PDA exists |
| Duplicate bet | Place twice for one player/round | Second placement fails because the bet PDA exists |
| Request and cancel | Request then cancel | Escrow returns exact hSOL, supply is unchanged, request closes |
| Cooldown | Withdraw before and exactly at unlock | Before fails; exact timestamp succeeds |
| One active round | Attempt a second commit while round N is unresolved | `ActiveRoundExists`; no concurrent 1%-cap round |
| Sequential round IDs | Commit N+1 after N completes or fully expires | N+1 must equal House `next_round_id` |
| Betting window | Place at start, before end, and at end | First two succeed; end returns `BettingClosed` |
| Early finalize | Close betting and finalize before minimum age | `FinalizationTooEarly`, no reveal |
| Long minimum age | Set minimum age beyond betting duration plus timeout | `finalization_deadline == min_finalize_at` |
| Max payout reservation | Exceed stake cap, bet cap, aggregate cap, or backing | `BetExceedsPayoutCap`, `PayoutCapExceeded`, or `BankrollInsolvent` |
| Instant settlement | Settle target 1.00x on instant outcome | `Lost`, no payout, locked stake and reservation release |
| Normal winner | Crash point is at least target | `Pending -> Won -> Paid`; gross leaves the same vault |
| Normal loser | Crash point is below target | `Lost`, zero payout, locked stake and reservation release |
| Aggregate settlement | Settle every bet | Actual payout is at most snapshot 100 bps; final settlement clears the active round |
| Zero-bet completion | Finalize then call `complete_round` | Completion clears the active round |
| Expire transition | After deadline call `expire_round` before refunds | `Betting/AwaitingFinalization -> Expired`; zero-bet expiry clears active immediately |
| Partial refunds | Refund one bet in an expired round | Only one stake returns; active round remains |
| Full refunds | Refund every pending bet | Final refund clears active exactly once |
| Repeat expiry/refunds | Repeat terminal instructions | No duplicate CPI, transfer, counter, or active-round mutation |
| Finalized expiry | Call expiry after finalization | Rejected; finalized settlement remains permissionless |
| Withdrawal backing | Request/withdraw while supply plus reservations exceed available vault | `BankrollInsolvent` before burn or SOL movement |
| Withdrawal completion | Mature a solvent request | hSOL supply and vault fall by amount; owner lamports rise by amount |

## Misuse and guard cases

| Case | Required assertion |
| --- | --- |
| Omit player, owner, or authority signer | Anchor signer validation fails |
| PDA substitution | Derived seed constraint fails |
| Foreign mint/token/escrow authority | Mint, token-authority, or manual validation fails |
| Duplicate mutable account | Anchor duplicate mutable-account validation fails |
| Processing guard | A stale `processing=true` HouseBankroll returns `HouseBusy`; successful CPI paths restore false |
| Arithmetic boundaries | Zero amount, `u64::MAX`, Merkle depth 25, count above tree size, timestamp overflow, and batch cursor overflow return errors without panic |

## In process release artifact cases

Run with `bun test tests/program-in-process.test.ts`.

| Case | Expectation |
| --- | --- |
| Load | The shipped bytes load at the declared id with no loader mismatch |
| House init | Authority, durations, `next_round_id` 0, no active round, batch not initialized |
| Batch init | Root, depth, leaf count, and cursor recorded; a second init raises `SeedBatchAlreadyInitialized` |
| Commit proof | A mutated sibling raises `MerkleProofMismatch`; the client refuses a proof that is not 24 entries |
| One active round | A second commit raises `ActiveRoundExists` |
| Betting window | `BettingStillOpen` before the boundary, `AwaitingFinalization` at it, and the repeat close is an idempotent no-op |
| Finalize | `FinalizationTooEarly` before `min_finalize_at`, `SeedCommitmentMismatch` for a mutated seed, then success |
| Outcome | The release artifact's `crash_bps`, `crash_time_ms`, and instant flag equal `deriveOutcome` in `@crashooor/protocol` |
| Zero bet | A round with no bets reaches `Completed` at finalize |
| Expiry | `FinalizationTooEarly` before the deadline, then `Expired` with the active round and cursor handled |
| Expired terminal | `complete_round` on an expired round raises `ActiveRoundMismatch`; the next commit needs the next leaf |
| Round id binding | A stale `round_id` fails Anchor `ConstraintSeeds` and leaves the round untouched |
| Deposit | The player's hSOL is minted against the vault, and the vault backs the supply |
| Bet reserve | The bet's `max_payout` matches the cashout multiple, and the house's locked, reserved, and staked totals plus the vault balance all move together |
| Bet guards | `ZeroAmount`, `InvalidAutoCashOut` below 1.0x and at or above the maximum, `BetExceedsPayoutCap`, and `PayoutCapExceeded` once the cap is full |
| Duplicate bet | `DuplicateBet`, not a generic state error |
| Settlement | `RoundNotFinalized` before finalize, then the winner is paid in lamports, the escrow and reserve are released, and the round's settled and payout counters advance |
| Settlement repeat | A second settle is a no-op that does not pay twice |
| Refund | `FinalizationTooEarly` before the deadline, then the stake returns, the lock and reserve release, and `total_refunded` advances |
| Refund repeat | A second refund moves nothing out of the vault, even though the player still pays the crank fee |
| Sweep | `ActiveRoundExists` while a round is live or a stake is locked, then the surplus moves and a second sweep reports `NoHouseSurplus` |
| Cancel | Cancelling with no live request fails, then the escrow empties, the owner is made whole, and the request rent returns |
| Coverage guard | A test fails if any instruction in the IDL stops being built by this suite |
| Withdrawal cooldown | `CooldownNotElapsed` at `unlock_at - 1`, success at `unlock_at`, escrow burned, vault debited, request reclaimed, supply still fully backed |

## Deployment identity

The program has been re-keyed twice. The first re-key produced `5pmwPBDnW4kCxKkzZL51UmQxc9fDrFu4Jt8uEf97rJ6B`, but devnet SOL sent directly to a program address permanently breaks that address: a system account can never be drained below the rent floor, so the upgradeable loader refuses to deploy into it. The canonical id is now `8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd`, controlled by `target/deploy/crash_bankroll-keypair.json`, and it has never received lamports.

Rent belongs in a separate fee wallet, `runtime/ops-fee-keypair.json` (`3ZJc3MjLugwn1wd9EX6mBcp5pmStkndgdr4fR75qnoK5`). A deploy peaks at roughly double the program size because the upload buffer and the program data account both hold rent at the same time: about 7.60 SOL for the current 546 KB artifact, 3.80 for each account. That peak is transient: the upload buffer is closed when the deploy lands, so only the program data account's 3.80 SOL plus fees stays locked. A deploy verified against a local validator moved a 20 SOL fee wallet to 16.19 SOL, and `deploy:program` now reports the live program data size, the upgrade authority, and the remaining wallet balance.

`deploy:program` verifies the deployment over RPC rather than through the CLI, so it needs no wallet config: it requires the program account to exist and be executable, requires its program data account to be visible and to hold at least the artifact's size, and reports the data size and upgrade authority. `check:deploy` separately proves the artifact matches the declared program id.

The id is declared in `Anchor.toml`, `declare_id!` in `programs/crash-bankroll/src/lib.rs`, `PROGRAM_ID` in `packages/protocol/src/constants.ts`, and both IDL copies. `bun run check:deploy` fails the build if any of them drift, if the packaged and target IDLs disagree, if the SBF artifact is older than the newest source, or if the configured deploy keypair does not control the canonical id.

```sh
DEPLOY_KEYPAIR=target/deploy/crash_bankroll-keypair.json bun run check:deploy
DEPLOY_URL=devnet \
  DEPLOY_KEYPAIR=target/deploy/crash_bankroll-keypair.json \
  DEPLOY_FEE_PAYER=runtime/ops-fee-keypair.json \
  bun run deploy:program
```

`deploy:program` re-derives the address from the keypair, refuses to proceed when the program address already holds a non program account, refuses to upload when the fee wallet cannot cover the peak rent, uploads, and verifies the program is visible on the cluster before reporting success.


## Devnet deploy: what is actually known

### Corrected

An earlier version of this document claimed devnet imposes a program size ceiling,
established from a padded no-op program. **That was wrong**, and it was wrong
because the measuring harness still passed `--use-rpc`, the very flag causing the
failures. Re-running the identical bisect with that flag removed inverts every
result:

| Size | Result |
|---|---|
| 267,440 B | deployed |
| 367,440 B | deployed |
| 467,440 B | deployed |
| 517,440 B | deployed |

There is no size ceiling. The "547,440 fails / 64,120 succeeds" result was an
artefact of the flag, not a limit.

### The actual known cause

`Data writes to account failed: Custom error: Max retries exceeded` is **client
side**. `strings` on the `solana` binary places it in
`send_and_confirm_transactions_in_parallel.rs`, next to "Blockhash expired.
retries remaining". It is the confirmation retry loop giving up, not an on-chain
loader rejection.

`--use-rpc` causes it. That flag routes every program write transaction to the
configured RPC endpoint instead of straight to validator TPUs; a large artifact is
hundreds of write transactions, and pushing them through the rate limited public
devnet RPC exhausts the retry budget. `scripts/deploy-program.ts` no longer passes
it and a regression test asserts it stays out.

### Verified: a shrinking upgrade does replace the code

Tested on a local validator with a 604,968 B build then a 58,848 B build of the
same program, each carrying a distinct marker byte so the live code could be
identified:

| Step | Result |
|---|---|
| fresh deploy 604,968 B | `Data Length: 604968` |
| upgrade to 58,848 B | reported success, slot advanced |
| read the ProgramData account | 605,013 bytes, code region holds the **new** 0xCD build |

The ProgramData header was read from the live account rather than assumed. It is
**45 bytes**: a 4 byte enum, an 8 byte last deployed slot, a 1 byte Option tag for
the authority, and 32 bytes of authority. The ELF therefore starts at offset 45,
and 605,013 - 45 = 604,968, matching the `Data Length` the CLI printed. An earlier
version of this file described a 77 byte header; that was wrong, and the code
region it implied did not reconcile with the reported size.

Offset 4 also holds the deploy slot, which the loader advanced from the fresh
deploy to the upgrade, independently confirming the upgrade landed.

A 45 byte header is also what `PROGRAM_DATA_OVERHEAD_BYTES` in the deploy script
already used for the rent estimate, so the rent arithmetic was correct even though
the description of the layout here was not.

So the account keeps its original allocation and its original rent, and the
loader writes the smaller code over the old. It does not need a bigger account and
it does not need new program data rent. `Data Length` staying at the old value is
expected and does not mean the upgrade failed, which is worth stating because
`solana program show` reporting the old size is exactly what a failed upgrade
would also look like.

### Still unexplained

A 458,088 B upgrade of the live program failed with the same error on the **TPU**
path, minutes after a 517,440 B fresh deploy succeeded on the same path. The
failed upload's buffer was left holding roughly 334 KB of the 546 KB it needed, so
it died partway through rather than at a boundary.

Since the upgrade path itself is sound, the remaining candidates are a write that
never completes against the rate limited public devnet endpoint, or something
specific to this program. The buffer dying mid-write points at the former, but that
is inference, not measurement.

### Retracted: the live program is below rent exempt

An earlier version of this file claimed the deployed `ProgramData` account
`4fqEV9vx6udBqLfjU2Esopm4TThUEAVttvqtLSn8fWLa` was 1.027 SOL short of rent
exemption, and that a future upgrade might trip over it. **That was wrong.**

The claim came from computing rent in the script rather than asking the cluster.
Queried directly:

```
solana account 4fqEV9vx...  ->  Balance: 2.77455884 SOL   Length: 546045 bytes
getMinimumBalanceForRentExemption(546045) -> 2774558840
```

Held 2,774,558,840 lamports, required 2,774,558,840. The account is **exactly** rent
exempt, which is what the loader funds. The erroneous figure came from assuming the
formula `(n + 128) * 3480 * 2`; the deploy script's own `rent()` helper uses a
different per-byte rate, and the real number matches neither hand calculation. Only
`getMinimumBalanceForRentExemption` is authoritative, and it has now been used.

This mattered: an operator sizing an upgrade would have set aside 1.027 SOL for a
top-up that does not exist, and would have treated a non-problem as a risk in the
retry. No top-up is needed before the upgrade.

### Toolchain note

The artifact shrank to 458,088 bytes purely from pinning `cargo-build-sbf` to
platform-tools v1.57. The default v1.52 toolchain (rustc 1.89) cannot parse
edition2024 manifests, and `anchor-syn` pulls `sha2 0.11 -> digest 0.11 ->
block-buffer 0.12.1`, which requires it, so the default toolchain could not resolve
the dependency tree at all. Building with a working toolchain produced a smaller
binary. Worth recording because the artifact under test is only the artifact under
deploy if the toolchain matches.

## Devnet rehearsal (2026-09-28)

Run against the deployed program on devnet, exercising the whole round against
real chain state rather than a local validator.

| Round | Crash (bps) | Settle | Notes |
|---|---|---|---|
| 2 | 17,510 | Lost, payout 0 | first complete round |
| 3 | 27,832 | **Paid, 600,000** | winner balance increase asserted |
| 4 | 101,840 | **Paid, 600,000** | fresh seed batch, chosen winning seed |

Instructions confirmed on chain: `initialize_house`, `initialize_seed_batch`,
`deposit`, `place_bet`, `close_betting`, `finalize_round`, `settle_cashout`.

Constraints the rehearsal ran into, all of them real properties of the design
rather than harness bugs:

- **A deposit creates no bankroll margin.** `bankroll_is_consistent` requires
  `vault >= hsol_supply + reserved`, and a deposit mints hSOL 1:1 against the SOL
  it adds, so the only slack is the vault rent buffer (650,240 lamports at 10 SOL
  of supply). A 0.001 SOL bet at 2x reserves 0.002 SOL and is correctly rejected
  with `BankrollInsolvent`; 0.0003 SOL reserves 0.0006 and fits.
- **The seed cannot be chosen after the fact.** `initialize_seed_batch` commits a
  merkle root on chain and `commit_game_round` verifies the chain against it, so
  a seed that is not a leaf of the committed root is rejected at preflight. A
  rehearsal that wants a specific outcome must build the root around the seed.
- **A live seed batch holds exactly the two leaves it was built from.** Whether a
  win is reachable depends on which leaf the cursor lands on, so the rehearsal
  reports `winning_seed` or `losing_seed` rather than implying a guaranteed win.
- **Each round costs its deposit.** Deposited SOL becomes hSOL collateral and
  only returns through the 24 hour withdrawal cooldown, so the rehearsal is run
  by hand and never wired into a gate.

### Withdrawal cooldown testing

`request_withdraw` now takes an explicit `cooldown_seconds` argument, defaulting
to 24 hours in clients. This is what makes the withdrawal path rehearsable
without a day long wait, and it is deliberately a **per request argument rather
than a field on `HouseBankroll`**: growing a live account struct changes its
layout, and a deployed 232 byte instance read by a 240 byte struct fails to
deserialize. Keeping the account layout byte identical to the deployed program
means the new build can upgrade in place.

The program floors the value at `MIN_WITHDRAWAL_COOLDOWN_SECONDS` (60) with
`InvalidWithdrawalCooldown`, so it can shorten a test wait but can never become an
instant drain. The cooldown a request was created under stays auditable as
`unlock_at - requested_at`, both of which are already stored.

This grants the caller no new authority: the house authority can already drain
surplus from the vault with `sweep_house`, so it never needed protection from a
shortened cooldown.

The engine's expired-round path was found to be unreachable and is now covered:
`ChainReconciler` returned `awaiting_finalization` for any state that was not
`Finalized` or `Completed`, so it never reached the expired phase, and
`refundBet` refuses unless the round is already expired. A round the chain
expired therefore left the engine holding locked stake and reserved payout
indefinitely, even though the observer emitted refund steps correctly. The
reconciler now expires the round, refunds one pending bet per pass, and treats a
refund rejection as the engine being ahead of the chain snapshot rather than an
error to throw.

Still unexercised against a live cluster: `cancel_withdraw`, and
`refund_expired_round` with real bets in flight.

## Economic finding: deposits do not create betting headroom

`deposit` moves `amount` lamports into the vault and mints exactly `amount` of
hSOL. Both sides of the solvency invariant therefore rise by the same amount and
the surplus never changes:

    surplus = vault_lamports - hsol_supply

`place_bet` requires `vault + stake >= supply + reserved + max_payout`, and at
20000 bps `max_payout` is twice the stake. Working backwards, the stake cannot
exceed the surplus, so **the largest stake the house accepts is about half its
surplus, not a share of its vault.**

The live devnet house holds a 15.3 SOL vault and a 15.3 SOL supply, leaving
50,240 lamports of surplus, so its largest acceptable bet is about 0.000025 SOL.

Where surplus comes from, and does not:

| Source | Effect on surplus |
|---|---|
| `deposit` | none, mints 1:1 |
| `withdraw` | none, burns hSOL and returns lamports together |
| losing round | **increases** it, the stake stays and the reserve is released |
| winning round | **decreases** it by the payout, which leaves the vault without a matching burn |
| `sweep_house` | **removes** it, transferring the surplus to the beneficiary |

`settle_cashout` and `refund_expired_round` move lamports out of the vault and
burn no hSOL, so a winning round leaves the house permanently poorer in surplus
terms than a losing one. That is the intended house edge, but it has two
consequences worth stating plainly:

1. A freshly funded house has only the vault's rent dust as surplus, so it cannot
   place a bet of any useful size. Headroom has to be seeded by sending lamports
   to the vault address directly, which `deposit` will not do, or by accruing
   losses over many rounds.
2. `sweep_house` extracts surplus to the beneficiary, so sweeping and betting are
   in direct competition for the same lamports. An operator that sweeps
   everything leaves the house unable to accept the next bet.

Neither is a bug in the sense of a broken invariant, and every path refuses
correctly. It is a bootstrapping requirement, and the operators of a live house
need to know it. Pinned by `deposits create no betting headroom, so the house
cannot bootstrap`.

## Resolution: fund_house

Rather than leave the operator to discover that sending lamports to the vault
address works, the house now has an explicit instruction for it. `fund_house`
transfers lamports from the house authority into the vault and mints no hSOL, so
the surplus that `place_bet` is measured against is created deliberately. It is
the mirror image of `sweep_house`, which takes surplus away.

Both are authority only and are excluded from the relayer's job actions, so a
relayer acting for a player cannot move the house's own bankroll in or out. The
event `HouseFundedEvent` carries the amount, the surplus before, and the supply,
so a funding is visible in the same way a sweep is.

It adds no account field and changes no existing signature, so it is an
additive upgrade. `fund_house creates the surplus that lets the house accept a
real bet` asserts the whole chain: a stake refused before funding is accepted
after it, no hSOL is minted, and the surplus rises by exactly the amount funded.

The artifact is now 465,400 bytes and the live program is still the 546,000 byte
build, so the client is ahead again until this is deployed. The README records
that and `check:deploy` enforces the note either way.
