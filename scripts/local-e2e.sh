#!/usr/bin/env bash
set -euo pipefail

PROGRAM_ID="${PROGRAM_ID:-8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd}"
PORT="${SMOKE_PORT:-}"
GOSSIP_PORT=""
FAUCET_PORT=""
DYNAMIC_PORTS=""
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROGRAM_SO="$PROJECT_ROOT/target/deploy/crash_bankroll.so"

free_port() {
  python3 -c 'import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()'
}

for tool in solana solana-keygen solana-test-validator python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "smoke:local requires '$tool' on PATH (install the Solana/Agave toolchain)" >&2
    exit 127
  fi
done

if [ ! -f "$PROGRAM_SO" ]; then
  echo "smoke:local requires $PROGRAM_SO (run 'cargo-build-sbf' first)" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/crashooor-smoke.XXXXXX")"
validator_pid=""

validator_exit=""
cleanup() {
  if [ -n "$validator_pid" ] && kill -0 "$validator_pid" 2>/dev/null; then
    kill "$validator_pid" 2>/dev/null || true
  fi
  if [ -n "$validator_pid" ]; then
    set +e
    wait "$validator_pid" 2>/dev/null
    validator_exit="$?"
    set -e
    validator_pid=""
  fi
}

fail_with_log() {
  echo "$1" >&2
  if [ -f "$work/validator.log" ]; then
    echo "--- validator log (tail) ---" >&2
    tail -20 "$work/validator.log" >&2
  fi
  if [ -n "$validator_pid" ] && ! kill -0 "$validator_pid" 2>/dev/null; then
    set +e
    wait "$validator_pid" 2>/dev/null
    status="$?"
    set -e
    echo "--- validator exited with status $status (128+n means signal n) ---" >&2
    validator_pid=""
  fi
  echo "--- workdir: $work ---" >&2
  exit 1
}

trap cleanup EXIT

for _ in $(seq 1 30); do
  holders="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)"
  [ -z "$holders" ] && break
  echo "$holders" | xargs kill 2>/dev/null || true
  sleep 1
done
if [ -n "$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)" ]; then
  echo "smoke:local could not free rpc port $PORT" >&2
  exit 1
fi

key="$work/fee.json"
solana-keygen new --no-bip39-passphrase --silent -o "$key"
pubkey="$(solana-keygen pubkey "$key")"
funded_account() {
  python3 - "$1" "$2" <<'PYTHON'
import json, sys
path, pubkey = sys.argv[1], sys.argv[2]
with open(path, "w") as handle:
    json.dump(
        {
            "pubkey": pubkey,
            "account": {
                "lamports": 1_000_000_000_000,
                "data": ["", "base64"],
                "owner": "11111111111111111111111111111111",
                "executable": False,
                "rentEpoch": 0,
            },
        },
        handle,
    )
PYTHON
}

funded_account "$work/funded.json" "$pubkey"

port_is_serving() {
  python3 -c 'import socket,sys
s = socket.socket()
s.settimeout(0.5)
sys.exit(0 if s.connect_ex(("127.0.0.1", int(sys.argv[1]))) == 0 else 1)' "$1"
}

start_validator() {
  [ -n "$PORT" ] || PORT="$(free_port)"
  GOSSIP_PORT="$(free_port)"
  FAUCET_PORT="${SMOKE_FAUCET_PORT:-9900}"
  local dynamic_base
  dynamic_base="$(free_port)"
  if [ "$dynamic_base" -lt $((PORT + 400)) ]; then
    dynamic_base=$((PORT + 400))
  fi
  if [ "$((dynamic_base + 200))" -gt 65000 ]; then
    dynamic_base=62000
  fi
  DYNAMIC_PORTS="$((dynamic_base))-$((dynamic_base + 200))"
  for _ in $(seq 1 40); do
    if ! port_is_serving "$PORT"; then
      break
    fi
    cleanup
    sleep 0.25
  done
  if port_is_serving "$PORT"; then
    echo "smoke:local: rpc port $PORT is already serving; refusing to reuse a validator this run did not start" >&2
    exit 1
  fi
  echo "smoke:local: starting validator (rpc $PORT, gossip $GOSSIP_PORT, faucet $FAUCET_PORT)"
  solana-test-validator --reset --quiet --ledger "$work/ledger" --rpc-port "$PORT" \
    --gossip-port "$GOSSIP_PORT" --faucet-port "$FAUCET_PORT" --dynamic-port-range "$DYNAMIC_PORTS" \
    --account "$pubkey" "$work/funded.json" \
    --bpf-program "$PROGRAM_ID" "$PROGRAM_SO" >"$work/validator.log" 2>&1 &
  validator_pid=$!
}

program_ready=false
for attempt in 1 2; do
  start_validator
  for _ in $(seq 1 180); do
    if ! kill -0 "$validator_pid" 2>/dev/null; then
      break
    fi
    if curl -sS "http://127.0.0.1:$PORT" -H 'content-type: application/json' \
      --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$PROGRAM_ID\",{\"encoding\":\"jsonParsed\"}]}" \
      2>/dev/null | grep -q '"executable":true'; then
      program_ready=true
      break
    fi
    sleep 1
  done
  if [ "$program_ready" = true ]; then
    break
  fi
  cleanup
  PORT=""
  if [ "$attempt" = "2" ]; then
    fail_with_log "smoke:local: program $PROGRAM_ID never became executable (last validator exit: ${validator_exit:-unknown})"
  fi
done

funded=false
for _ in $(seq 1 30); do
  balance="$(solana --url "http://127.0.0.1:$PORT" balance "$pubkey" 2>/dev/null | tr -d ' ' | sed -E 's/[^0-9.]//g' || true)"
  if [ -n "$balance" ] && [ "${balance%%.*}" != "0" ]; then
    funded=true
    break
  fi
  sleep 1
done
[ "$funded" = true ] || fail_with_log "smoke:local: the genesis funded account $pubkey is empty"

# A fresh validator serves accounts before it starts producing blocks, and a
# transaction built against a not-yet-final blockhash is silently dropped. Wait
# for the slot to actually advance before anything is submitted.
slots_advancing=false
for _ in $(seq 1 120); do
  first="$(solana --url "http://127.0.0.1:$PORT" slot 2>/dev/null || echo 0)"
  sleep 1
  second="$(solana --url "http://127.0.0.1:$PORT" slot 2>/dev/null || echo 0)"
  if [ "$second" -gt "$first" ] && [ "$second" -gt 0 ]; then
    slots_advancing=true
    break
  fi
done
[ "$slots_advancing" = true ] || fail_with_log "smoke:local: the validator never produced a block"
echo "smoke:local: validator ready on port $PORT, $pubkey funded with $balance SOL"

cd "$PROJECT_ROOT"
if [ "${SMOKE_PHASE:-all}" = "rehearsal" ]; then
  set +e
  REHEARSAL_RPC_URL="http://127.0.0.1:$PORT" \
    REHEARSAL_AUTHORITY_KEYPAIR="$key" \
    REHEARSAL_LABEL=local \
    bun scripts/rehearse-round.ts
  rehearsal_status="$?"
  set -e
  cleanup
  if [ "$rehearsal_status" -ne 0 ]; then
    echo "smoke:local: the rehearsal phase failed" >&2
    exit "$rehearsal_status"
  fi
  exit 0
fi

LOCAL_RPC_URL="http://127.0.0.1:$PORT" LOCAL_KEYPAIR="$key" bun scripts/local-smoke.ts &
smoke_pid=$!
while kill -0 "$smoke_pid" 2>/dev/null; do
  if ! kill -0 "$validator_pid" 2>/dev/null; then
    set +e
    wait "$validator_pid" 2>/dev/null
    validator_status="$?"
    set -e
    echo "smoke:local: the validator exited with status $validator_status while the smoke was running" >&2
    kill "$smoke_pid" 2>/dev/null || true
    wait "$smoke_pid" 2>/dev/null || true
    validator_pid=""
    fail_with_log "smoke:local: aborted because the validator died"
  fi
  sleep 1
done
set +e
wait "$smoke_pid"
smoke_status="$?"
set -e
if [ "$smoke_status" -ne 0 ]; then
  if [ -n "$validator_exit" ]; then
    echo "smoke:local: the validator had already exited with status $validator_exit" >&2
  fi
  exit "$smoke_status"
fi

player_key="$work/relayer-player.json"
solana-keygen new --no-bip39-passphrase --silent -o "$player_key"
set +e
LOCAL_RPC_URL="http://127.0.0.1:$PORT" \
  RELAYER_AUTHORITY_KEYPAIR="$key" \
  RELAYER_PLAYER_KEYPAIR="$player_key" \
  bun scripts/relayer-e2e.ts
relayer_status="$?"
set -e
if [ "$relayer_status" -ne 0 ]; then
  if [ -n "$validator_exit" ]; then
    echo "smoke:relayer: the validator had already exited with status $validator_exit" >&2
  fi
  exit "$relayer_status"
fi

