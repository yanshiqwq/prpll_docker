#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export LOG="$tmp/log"
cat > "$tmp/docker" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
if [[ "$*" == *"--entrypoint sh"* ]]; then exit "$PROBE"; fi
exit 0
MOCK
chmod +x "$tmp/docker"
export PATH="$tmp:$PATH"
PROBE=42 bash start.sh
grep -q '^volume create gimps-data' "$LOG"
grep -q 'test -s /opt/autoprimenet/data/prime.ini' "$LOG"
grep -q -- '--setup' "$LOG"
if grep -q 'compose up' "$LOG"; then exit 1; fi
: > "$LOG"
PROBE=0 bash start.sh
grep -q 'compose up' "$LOG"
if grep -q -- '--setup' "$LOG"; then exit 1; fi
: > "$LOG"
if PROBE=125 bash start.sh; then exit 1; fi
if grep -qE 'compose up|--setup' "$LOG"; then exit 1; fi
grep -q 'gimps-data:/opt/autoprimenet/data' docker-compose.yml
grep -qx '          push: true' .github/workflows/cd.yml
grep -q 'master' .github/workflows/cd.yml
grep -q 'pull_request:' .github/workflows/cd.yml
grep -q 'needs: test' .github/workflows/cd.yml
grep -q 'node --test' .github/workflows/cd.yml
echo 'startup and workflow checks passed'
