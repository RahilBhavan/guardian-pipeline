#!/usr/bin/env bash
# Run the InvariantVault campaign as N independent processes and merge the results.
#
# Usage: fuzz-campaign.sh <profile> <total-runs> <shards> <out-prefix>
# Writes <out-prefix>.<shard>.txt and <out-prefix>.txt (forge -vvv output) and <out-prefix>.json.
#
# Every invariant lives in one test contract, so one forge process uses one core for the whole
# campaign. The shards add up to the same number of runs, each with its own random seed. They are
# processes, not `--invariant-workers`: with forge 1.8.6 that flag gave one selector 30% of the calls.
set -euo pipefail
profile=$1 total=$2 shards=$3 out=$4

if ! [[ $total =~ ^[1-9][0-9]*$ && $shards =~ ^[1-9][0-9]*$ ]] || [ $((total % shards)) -ne 0 ]; then
  echo "::error::cannot split '$total' runs into '$shards' equal shards"
  exit 2
fi
runs=$((total / shards))
export FOUNDRY_PROFILE=$profile FOUNDRY_INVARIANT_RUNS=$runs FOUNDRY_INVARIANT_WORKERS=1
unset FOUNDRY_INVARIANT_DEPTH  # the profile decides the depth

# Compile once, so the shards only read the cache.
forge build
seed=$(od -An -N8 -tx8 /dev/urandom | tr -d ' ')
pids=() seeds=() shard_files=()
for i in $(seq "$shards"); do
  shard_files+=("$out.$i.json")
  rm -f "$out.$i.json" "$out.$i.txt"
  # A seed for each shard, so a pinned seed cannot make them all run the same sequences.
  seeds+=("0x$seed$(printf '%02x' "$i")")
  FOUNDRY_INVARIANT_FAILURE_PERSIST_DIR="cache/invariant-$i" \
    forge test --match-contract InvariantVault -vvv --fuzz-seed "${seeds[i - 1]}" \
    --json-file "$out.$i.json" > "$out.$i.txt" 2>&1 &
  pids+=("$!")
done

# Trust forge's exit code. A violation prints "[FAIL: reason]", which a grep for "[FAIL]" misses.
failed=0
: > "$out.txt"
for i in $(seq "$shards"); do
  status=0
  wait "${pids[i - 1]}" || status=$?
  { echo "== shard $i of $shards (seed ${seeds[i - 1]}, exit $status)"; cat "$out.$i.txt"; } | tee -a "$out.txt"
  [ "$status" -eq 0 ] || failed=1
done
if [ "$failed" -ne 0 ]; then
  echo "::error::Invariant violation or forge failure in at least one shard"
  exit 1
fi

# forge exits 0 when no test matches, so check that each shard reports the runs it was given.
for file in "${shard_files[@]}"; do
  if ! jq -es --argjson runs "$runs" '
      length == 1 and ([.[0][].test_results[]] | length > 0 and
        all(.status == "Success" and .kind.Invariant.runs == $runs and .kind.Invariant.calls > 0))
    ' "$file" > /dev/null; then
    echo "::error::$file does not report $runs successful invariant runs"
    exit 1
  fi
done

# One JSON document, with the suite key made unique per shard so that calls are summed, not replaced.
jq -s 'to_entries | map(.key as $i | .value | with_entries(.key += "#\($i + 1)")) | add' \
  "${shard_files[@]}" > "$out.json"
