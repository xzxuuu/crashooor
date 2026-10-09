# Crash Bankroll

A crash-style betting game on Solana. An Anchor program mints the outcome from a
committed seed, the relayer drives the round lifecycle, the engine keeps an
authoritative view of chain state, and a Next.js client renders it live.

**Status:** audited and fully tested locally. Deployed to devnet pending a
successful upload; see [Deployment](#deployment).

## How a round works

1. **Commit.** The authority initializes a *seed batch* (a Merkle root over N
   seeds), then commits a round with a seed commitment and the Merkle proof that
   ties it to that root. The seed itself is withheld.
2. **Bet.** Players commit native SOL against the round. Each bet reserves its
   maximum payout immediately, so the house can never over-commit.
3. **Close.** Betting closes on the chain clock; nobody can bet late.
4. **Finalize.** The authority reveals the seed. The program checks it against
   the commitment, derives the outcome by HMAC over `(seed, round_id)`, and
   records the crash point.
5. **Settle.** Winning bets are paid in lamports; losing stakes stay in the
   vault. Unfinalized rounds expire and every stake is refunded.

## Safety properties

These are the invariants the tests exist to defend.

- **The seed is committed before it is used.** A round cannot be opened without
  a Merkle proof to the authority-signed batch root, and the batch cursor only
  moves forward, so a seed can never be reused or silently swapped.
- **The crash point is unforgeable until finalization.** The outcome is an HMAC
  keyed by the seed. The wire protocol refuses to carry crash fields on any event
  before `round_finalized`, so a client cannot be shown a curve that the chain
  has not committed to.
- **Payouts are capped and pre-reserved.** Each round snapshots the vault and
  caps total payouts at 1% of it. A bet that would exceed the cap is rejected,
  and `bankroll_is_consistent` is re-checked on every mutation.
- **The engine never invents state.** It reveals only on *finalized* chain
  evidence with a signature, starts a curve only when it holds the seed
  preimage, and renders no crash point before the chain confirms one.
- **The relayer fails closed.** Player-authority actions require an explicit
  player signature that must match the job's player. The relay authority is
  never placed in a player signed slot, and a player action with no signer is
  rejected rather than signed with the wrong key.
- **Withdrawals are time-locked.** Funds move into an escrow and can only be
  withdrawn at or after `unlock_at = requested_at + 86400`, and only in a single
  terminal transition that reclaims the request account's rent.

## Architecture

| Package | Role |
| --- | --- |
| `programs/crash-bankroll` | Anchor program: rounds, bets, escrow, payouts |
| `packages/protocol` | Outcome math, Merkle tree, wire protocol, event sequencing |
| `packages/chain` | IDL, account decoders, instruction builders, PDA derivation |
| `services/relayer` | Fail-closed instruction resolver, job store, worker, HTTP API |
| `services/engine` | Round state machine, chain observer, reconciler, broadcaster |
| `apps/web` | Next.js client: live game, history, wallet actions |

The relayer never holds a player's key. It exposes a token-authenticated HTTP
API, resolves jobs to instructions, and signs only with the authority key.

## Testing

Everything below runs offline against a local validator or in process.

```bash
bun run check          # lint, both typechecks, all tests, SBPF stack guard, deploy preflight
bun run smoke:local    # 7-round lifecycle + relayer deposit/withdraw against a test validator
```

Three tiers of coverage:

- **In process** (`tests/program-in-process.test.ts`): the exact bytes that get
  deployed, executed in a LiteSVM with the real system programs. Covers every
  instruction, Merkle rejection, betting windows, payout reservation and
  release, the 1% cap, expiry refunds, the 24h withdrawal cooldown, and a
  cross-check that the release artifact agrees with the reference outcome
  implementation.
- **Local validator** (`bun run smoke:local`): a real cluster. Settlement, expiry
  refunds, zero-bet completion, dust sweeping, and the relayer's deposit,
  withdraw request, and cancellation.
- **End to end** (`apps/web/test/handshake.test.ts`, `engine-round.test.ts`):
  the real engine over a real socket into the real client and store, including
  the handshake, a full round, and a reconnect.

## Deployment

Live on devnet at `9yRyfQnLjSZMj8P2bDtLRVZHkv9ccnenYkg9okie9x6f`, upgrade
authority that same program keypair, so the program can be upgraded and its rent
reclaimed. The running build is the current 465,400 byte artifact, which added
`fund_house`. Verification compares the deployed program's leading bytes against
the local `.so`, never its length: the program data account is allocated once and
does not shrink, so `solana program show` still reports 546,000 bytes and always
will. A full round has been rehearsed there, with both settle outcomes
observed (round 2 lost, rounds 3 and 4 paid out). See `scripts/rehearse-round.ts`.

Two more rehearsals cover the paths a single round does not reach. All three are
run by hand against devnet, because each one moves real SOL and the ops one waits
out the house's own finalization timeout.

| Script | What it proves |
|---|---|
| `scripts/rehearse-round.ts` | a full round, both settle outcomes |
| `scripts/rehearse-withdrawal.ts` | the cooldown floor, the lock before the unlock, `withdraw` after it, and `cancel` |
| `scripts/rehearse-ops.ts` | an abandoned round expiring on its deadline with its bet refunded and the house released |

```bash
KEY=runtime/ops-fee-keypair.json
RPC=https://api.devnet.solana.com

REHEARSAL_AUTHORITY_KEYPAIR=$KEY REHEARSAL_RPC_URL=$RPC bun run smoke:withdrawal-rehearsal
REHEARSAL_AUTHORITY_KEYPAIR=$KEY REHEARSAL_RPC_URL=$RPC bun run smoke:ops-rehearsal
```

The withdrawal path passed against the upgraded program on devnet in 12 steps.
The ops path passed in 24 steps on round 11: a sweep during a live round was
refused and the vault did not move, the round expired on its own deadline, expire
was accepted twice without changing anything, the stranded bet was refunded, and
the house was left with no active round and nothing locked.

One property from that run is worth stating, because it is not obvious from the
code: **the house's betting headroom is its surplus over the hSOL supply, not its
vault.** `place_bet` requires `vault + stake` to cover `supply + reserved +
max_payout`, and at 20000 bps the payout is twice the stake, so the largest stake
the live house accepts is about half its surplus. Against the 15.3 SOL devnet
vault that is roughly 0.000025 SOL, a real limit on the house rather than an
artefact of the rehearsal.

Account layout is a permanent on-chain commitment: a struct that grows breaks
deserialization of every instance already deployed, so new persistent state
belongs in a new account rather than in an existing one.

The program is deployed with a separate fee payer. **Never send lamports to a
program address**: a program account that has ever held a balance can never be
drained below the rent floor, so the upgradeable loader refuses to deploy into
it. That mistake cost one previous re-key.

```bash
DEPLOY_KEYPAIR=target/deploy/crash_bankroll-keypair.json \
DEPLOY_FEE_PAYER=runtime/ops-fee-keypair.json \
DEPLOY_URL=devnet \
bun run deploy:program
```

Rent is `650240 + bytes x 5080` lamports, which is what devnet charges. That rate
came from asking the cluster, not from a formula: `getMinimumBalanceForRentExemption`
returns 650240 at n = 0 and 2774558840 at n = 546045, and those two points fit it
exactly. An earlier `bytes x 13920` figure over-stated every estimate by 37%.

A **fresh** deploy holds the upload buffer and a brand new program data account at
the same time, so it peaks near twice the program size. An **upgrade** differs: the
program data account already exists and needs no new rent, so the peak is the
buffer alone, sized for the *old, larger* program because the CLI's `--max-len`
defaults to the deployed length.

| Operation | Peak |
|---|---|
| Upgrade 546,000 B → 458,088 B | **2.774 SOL** |
| Fresh deploy of 458,088 B | 5.520 SOL |

`deploy:program` works out which case it is by asking the cluster for the deployed
length, so the preflight prices the transaction it is actually about to run. If
the program exists but its length cannot be read, it stops rather than assuming a
fresh deploy and asking for rent the upgrade does not need.

Only the program data account's rent stays locked; the buffer is closed when the
deploy lands, and if an upload fails the error names the buffer and the
`solana program close` command to reclaim it.

`bun run check:deploy` refuses to deploy unless the artifact matches the declared
program id, the packaged IDL matches a fresh build, the keypair controls the
canonical id, and the toolchain is pinned. `deploy:program` additionally refuses
a program address that already holds a non-program account, refuses to upload
when the fee payer cannot cover the peak, and verifies the deployment over RPC
afterwards, reporting the live program data size and the upgrade authority.

**Do not pass `--use-rpc`.** It routes every program write transaction to the
configured RPC endpoint instead of straight to validator TPUs. A ~460 KB artifact
is several hundred write transactions, and pushing them through the rate limited
public devnet RPC exhausts the client's confirmation retry budget and reports
`Data writes to account failed: Max retries exceeded`. That error is client side
and misleading: it reads like an on-chain size limit, and a padded no-op program
of the same size deploys cleanly on the default TPU/QUIC path. There is a
regression test asserting `--use-rpc` stays out of the command.

## Key management

Keypairs are gitignored and never printed by any script. `runtime/` and
`target/` are excluded, and `*-keypair.json` is ignored globally. Addresses are
always re-derived from the keypair rather than trusted from documentation:

```bash
solana-keygen pubkey runtime/ops-fee-keypair.json
```

## Development

```bash
bun install
anchor build                     # builds target/deploy/crash_bankroll.so
bun run check:program            # SBPF stack frame budget
bun run seed:generate            # local seed manifests
bun run dev:engine               # engine server, websocket on 8787
bun run dev:relayer              # relayer HTTP API
bun run dev:web                  # Next.js client
```

### Running the whole stack

`bun run dev:devnet` starts the relayer, the engine and the web app together, generates a
seed batch if one is missing, and supervises them: a service that dies is restarted, and a
crash loop is reported rather than hidden. Use it rather than the three commands above when
you want a working game.

```bash
bun run dev:devnet
# web        http://localhost:3000
# engine     ws://127.0.0.1:8787   health: curl -s localhost:8787/health
# relayer    http://127.0.0.1:8788  health: curl -s localhost:8788/health
```

Both health endpoints are worth knowing. They answer the question you actually have when
nothing is happening, which is not "is it up" but "what is it waiting for": the engine
lists what it cannot do and what the relayer refused on its behalf, and the relayer reports
the authority's balance as **rounds remaining**, next to its failure count.

### Two things that will stop it, and neither is a bug

**The relayer authority runs out of SOL.** Every round creates a `GameRound` account that the
authority pays rent for, `0.0061214` SOL, so a wallet funds roughly 163 rounds per SOL and
drains at a rate nothing displays. When it is empty, rounds stop opening and the chain's only
complaint is a bare `Custom: 1`. The launcher re-checks every two minutes and reports rounds
remaining; `curl -s localhost:8788/health` reports `feePayer.canFundRound`. Top it up from a
devnet faucet: `solana airdrop` against the public endpoint is rate limited and answers
"airdrop request failed", so use a faucet web UI.

**The seed batch runs out.** The batch is finite, and the last round that can be revealed from
it is the last one that opens. The engine stops with a blockage naming the cursor it needs and
prints the command that fixes it; run it and restart the engine, which reads the manifest once
at startup.

```bash
bun run scripts/generate-seeds.ts --output seed-data/batch-0 --count 64 \
  --dev --start-index <cursor from the blockage> --random-master-seed
```

Pinned toolchain: Anchor 1.2.0, Solana/Agave 3.1.10, Bun 1.4.2.
