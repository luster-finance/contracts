#!/usr/bin/env bash
# Run one share of the harnesses and of their mutations, then print how many had each result.
# Anyone can read the Actions logs of this repository. A name, a trace or a time of one proof can
# point at a program defect, so the public output has only the counts. When a result is not as
# expected, the details go to one encrypted file in RUNNER_TEMP. The skill says how to read it.
set +x -euo pipefail

if [[ ! ${1:-} =~ ^[1-9]$ || ! ${2:-} =~ ^[1-9]$ ]] || (( $# != 2 || $1 > $2 )); then
  echo "Usage: $0 <share> <number of shares>" >&2
  exit 2
fi

root=$(git rev-parse --show-toplevel)
spec="$root/.github/gacha-proofs"
saved="$RUNNER_TEMP/variant-$TRIAL_VARIANT-attempt-${GITHUB_RUN_ATTEMPT:-1}.p7m"
# With an empty third column, verify-harness.sh would run the mutated program as if it were a proof.
if ! awk -F '\t' 'NF != 3 || $1 == "" || $2 == "" || $3 == "" { bad = 1 } END { exit bad || NR == 0 }' "$spec/mutations.tsv"; then
  echo "Each line of mutations.tsv needs a mutation, a harness and assertions, separated by tabs." >&2
  exit 1
fi
mapfile -t rows < "$spec/mutations.tsv"
mapfile -t all < <(cut -f 2 "$spec/mutations.tsv" | awk '!seen[$0]++')
# One run is a proof or one of its mutations. The harnesses with the most runs come first, and each
# goes to the share with the fewest runs so far. A line of the plan has a share, runs and a harness.
mapfile -t plan < <(awk -F '\t' -v shares="$2" '
  !($2 in runs) { names[++count] = $2; runs[$2] = 1 }
  { if (++runs[$2] > most) most = runs[$2] }
  END {
    for (size = most; size > 0; size--) for (i = 1; i <= count; i++) if (runs[names[i]] == size) {
      least = 1
      for (share = 2; share <= shares; share++) if (load[share] + 0 < load[least] + 0) least = share
      load[least] += size
      print least "\t" size "\t" names[i]
    }
  }' <(grep -F 'proofs::inventory::record_win_' "$spec/mutations.tsv"))
harnesses=()
runs=0
for line in "${plan[@]}"; do
  IFS=$'\t' read -r share count harness <<<"$line"
  [[ $share == "$1" ]] || continue
  harnesses+=("$harness")
  runs=$((runs + count))
done

# A new AES-256-GCM key for each file, wrapped with the public key. A changed file does not decrypt.
encrypt() {
  openssl cms -encrypt -binary -aes-256-gcm -outform DER -recip "$spec/log-certificate.pem" \
    -keyopt rsa_padding_mode:oaep -keyopt rsa_oaep_md:sha256
}

# These errors are about the files in the repository. No proof has run yet.
if ! encrypt <<<test >/dev/null; then
  echo "log-certificate.pem cannot encrypt a log" >&2
  exit 1
fi
declared=$(grep -rh '^#\[kani::proof\]' "$root/programs/gacha/src" | wc -l)
if (( declared != ${#all[@]} )); then
  echo "mutations.tsv names ${#all[@]} harnesses, and the program has $((declared))" >&2
  exit 1
fi
if (( ${#harnesses[@]} < 3 )); then
  echo "A share needs at least 3 harnesses, or its counts name the proof. Use fewer shares." >&2
  exit 1
fi
# The workflow stops a job after 350 minutes. Its setup takes at most 60 of them, and a run at most 20.
if (( 60 + runs * 20 > 350 )); then
  echo "Share $1 has $runs runs, which could pass the time limit of its job. Use more shares." >&2
  exit 1
fi
for row in "${rows[@]}"; do
  git -C "$root" apply --check "$spec/mutations/${row%%$'\t'*}.patch"
done

umask 077
work=$(mktemp -d "$RUNNER_TEMP/proofs.XXXXXX")
# From here only file descriptor 3 is public, and no command inherits it.
exec 3>&1 >"$work/log" 2>&1 </dev/null
unset GITHUB_STEP_SUMMARY GITHUB_OUTPUT GITHUB_ENV GITHUB_PATH GITHUB_STATE
finished=0
finish() {
  local status=$?
  trap - EXIT
  exec >>"$work/log" 2>&1
  if (( ! finished )); then
    echo "The check stopped before every harness had a result." >&3
    status=1
  fi
  # This trial also keeps the log of a success, because its times are the result.
  if true; then
    # The size of an artifact is public, so zeros fill the log up to the next 32 MiB.
    if truncate -s %33554432 "$work/log" 3>&- && encrypt <"$work/log" >"$work/log.p7m" 3>&-; then
      mv "$work/log.p7m" "$saved"
    else
      echo "The encrypted log could not be made, so nothing was saved." >&3
    fi
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap finish EXIT
mkdir "$work/source"
git -C "$root" archive HEAD 3>&- | tar -xf - -C "$work/source" 3>&-
cd "$work/source"

# Sets `result` to good, bad, late or none.
verify() {
  local status=0 started=$SECONDS
  bash "$spec/verify-harness.sh" "$@" 3>&- || status=$?
  case $status in
    0) result=good ;;
    10) result=bad ;;
    124) result=late ;;
    *) result=none ;;
  esac
  echo "RESULT $result after $((SECONDS - started)) seconds: $1 ${2:+(mutation $mutation)}"
}

declare -A proofs=([good]=0 [bad]=0 [late]=0 [none]=0)
declare -A mutations=([good]=0 [bad]=0 [late]=0 [none]=0)
for harness in "${harnesses[@]}"; do
  verify "$harness"
  proofs[$result]=$((proofs[$result] + 1))
  for row in "${rows[@]}"; do
    IFS=$'\t' read -r mutation target assertions <<<"$row"
    [[ $target == "$harness" ]] || continue
    git apply "$spec/mutations/$mutation.patch" 3>&-
    verify "$harness" "$assertions"
    git apply --reverse "$spec/mutations/$mutation.patch" 3>&-
    mutations[$result]=$((mutations[$result] + 1))
  done
done

# The repository shows which harnesses a share has, so "all of them failed" would name each one. The
# same words for any failure keep that case from standing out.
show() { # <line> <word for good> <good> <word for bad> <bad> <late> <none>
  local good="$2 $3" bad="$4 $5"
  if (( $5 > 0 )); then
    good="$2 not shown"
    bad="$4 at least 1"
  fi
  echo "$1: $good, $bad, timed out $6, no result $7" >&3
}
finished=1
show proofs passed "${proofs[good]}" failed "${proofs[bad]}" "${proofs[late]}" "${proofs[none]}"
show mutations caught "${mutations[good]}" missed "${mutations[bad]}" "${mutations[late]}" "${mutations[none]}"
(( proofs[bad] + proofs[late] + proofs[none] + mutations[bad] + mutations[late] + mutations[none] == 0 ))
