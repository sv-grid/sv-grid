#!/usr/bin/env bash
# Stop hook: keep Claude working while .claude/plan.md has unchecked phases.
#
# Plan format: one checkbox per phase, e.g.
#   - [x] Phase 1: add the row-model seam
#   - [ ] Phase 2: wire the demo
# Claude ticks a box when the phase is done. When no "- [ ]" is left, it may stop.
#
# Escape hatches:
#   - a line starting with "BLOCKED:" in the plan lets Claude stop and ask you
#   - if the plan file does not change across 3 blocked stops in a row, the
#     hook lets Claude stop (stuck, not progressing)
#   - delete the plan file to turn the gate off
set -u
dir="${CLAUDE_PROJECT_DIR:-$(pwd)}/.claude"
plan="$dir/plan.md"
state="$dir/.plan-gate-state"

[ -f "$plan" ] || exit 0
if grep -q '^BLOCKED:' "$plan"; then rm -f "$state"; exit 0; fi

next=$(grep -m1 -E '^\s*[-*] \[ \]' "$plan" | sed -E 's/^\s*[-*] \[ \] *//')
if [ -z "$next" ]; then rm -f "$state"; exit 0; fi

hash=$(sha1sum "$plan" | cut -d' ' -f1)
count=0
if [ -f "$state" ]; then
  read -r prev_hash prev_count < "$state" || true
  [ "${prev_hash:-}" = "$hash" ] && count=${prev_count:-0}
fi
count=$((count + 1))
if [ "$count" -gt 3 ]; then
  rm -f "$state"
  echo '{"systemMessage":"plan-gate: plan.md unchanged after 3 nudges, letting Claude stop."}'
  exit 0
fi
echo "$hash $count" > "$state"

remaining=$(grep -cE '^\s*[-*] \[ \]' "$plan")
reason="The plan in .claude/plan.md has $remaining unchecked phase(s). Continue with the next one: $next. Tick its box ([x]) when it is done. If you need a decision only the user can make, add a line starting with BLOCKED: to the plan explaining what, then stop."
reason_json=$(printf '%s' "$reason" | sed 's/\\/\\\\/g; s/"/\\"/g')
printf '{"decision":"block","reason":"%s"}\n' "$reason_json"
