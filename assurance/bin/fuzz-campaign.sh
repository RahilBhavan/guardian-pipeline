#!/usr/bin/env bash
# Run the InvariantVault campaign as N independent processes and merge the results.
#
# Usage: fuzz-campaign.sh <profile> <total-runs> <shards> <out-prefix>
# Writes <out-prefix>.txt (forge -vvv output) and <out-prefix>.json (forge JSON).
#
# Every invariant lives in one test contract, so one forge process uses one core for the whole
# campaign. The shards add up to the same number of runs, each with its own random seed. They are
# processes, not `--invariant-workers`: with forge 1.8.6 that flag gave one selector 30% of the calls.
set -euo pipefail
profile=$1 total=$2 shards=$3 out=$4

if [ $((total % shards)) -ne 0 ]; then
  echo "::error::$total runs do not divide into $shards shards"
  exit 2
fi
export FOUNDRY_PROFILE=$profile FOUNDRY_INVARIANT_RUNS=$((total / shards)) FOUNDRY_INVARIANT_WORKERS=1

# Compile once, so the shards only read the cache.
forge build
pids=()
for i in $(seq "$shards"); do
  FOUNDRY_INVARIANT_FAILURE_PERSIST_DIR="cache/invariant-$i" \
    forge test --match-contract InvariantVault -vvv --json-file "$out.$i.json" > "$out.$i.txt" 2>&1 &
  pids+=("$!")
done

# Trust forge's exit code. A violation prints "[FAIL: reason]", which a grep for "[FAIL]" misses.
failed=0
: > "$out.txt"
for i in $(seq "$shards"); do
  status=0
  wait "${pids[i - 1]}" || status=$?
  { echo "== shard $i of $shards (exit $status)"; cat "$out.$i.txt"; } | tee -a "$out.txt"
  [ "$status" -eq 0 ] || failed=1
done
if [ "$failed" -ne 0 ]; then
  echo "::error::Invariant violation or forge failure in at least one shard"
  exit 1
fi

# One JSON document, with the suite key made unique per shard so that calls are summed, not replaced.
shard_files=()
for i in $(seq "$shards"); do shard_files+=("$out.$i.json"); done
jq -s 'to_entries | map(.key as $i | .value | with_entries(.key += "#\($i + 1)")) | add' \
  "${shard_files[@]}" > "$out.json"
