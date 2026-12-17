#!/usr/bin/env bash
# Runs and verifies one follow-up session: follow-up.sh TASK PAIR SETUP REPETITION NOTE_PATHS CREDENTIALS_FILE
set -euo pipefail
cd "$(dirname "$0")/.."
task=$1 pair=$2 setup=$3 rep=$4 paths=$5 credentials=$6
arm=bare note=()
case $setup in
  none) ;;
  native) note=(--note "memory/notes/$pair.md" --note-store native --note-paths "$paths") ;;
  prompt) note=(--note "memory/notes/$pair.md" --note-store prompt) ;;
  threadnote-empty) arm=threadnote ;;
  threadnote-note) arm=threadnote note=(--note "memory/notes/$pair.md" --note-store threadnote --note-paths "$paths") ;;
  *) echo "unknown setup $setup" >&2; exit 2 ;;
esac
bun tools/run.ts --study-dir memory --task "vue#$task" --arm "$arm" --repetition "$rep" \
  --runs "memory/runs/$setup" --credentials-file "$credentials" ${note[@]+"${note[@]}"}
bun tools/verify.ts --study-dir memory --run "memory/runs/$setup/vue-$task/$arm/rep-$rep/attempt-1"
