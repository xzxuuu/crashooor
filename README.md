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
  deployed, executed in a LiteSVM with the real system programs. Covers all 15
  instructions, Merkle rejection, betting windows, payout reservation and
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

The deploy peaks at roughly twice the program size, because the upload buffer and
the program data account hold rent at the same time. For the current 546 KB
artifact that is **7.602 SOL** (3.801 for each), and only the program data
account's rent stays locked: the buffer is closed when the deploy lands. Measured
on a local validator, a successful deploy moved a 20 SOL wallet to 16.19 SOL.

`bun run check:deploy` refuses to deploy unless the artifact matches the declared
program id, the packaged IDL matches a fresh build, the keypair controls the
canonical id, and the toolchain is pinned. `deploy:program` additionally refuses
a program address that already holds a non-program account, refuses to upload
when the fee payer cannot cover the peak, and verifies the deployment over RPC
afterwards, reporting the live program data size and the upgrade authority.

Large programs should be uploaded with `--use-rpc`; the default TPU path
fragments a 546 KB write and can fail with `Max retries exceeded`.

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

Pinned toolchain: Anchor 1.2.0, Solana/Agave 3.1.10, Bun 1.4.2.
