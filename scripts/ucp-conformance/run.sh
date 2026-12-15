#!/usr/bin/env bash
# Run the upstream UCP conformance suite against this storefront, once per
# served version, without touching a real Saleor:
#
#   1. start the fake Saleor (fake-saleor-server.ts): checkout, order and
#      catalog operations in memory, other read-only queries forwarded to
#      SALEOR_UPSTREAM_URL (for the pages `next build` prerenders), every
#      other mutation refused;
#   2. `next build` against it, then `next start` with UCP_ENABLED and
#      UCP_CONFORMANCE_MODE (unauthenticated loopback platform, mock payment
#      handler) and a throwaway ES256 signing key;
#   3. run the suite per version (`--discovery_url` names the leaf profile of
#      an older version) and compare each run with expected-failures.json.
#
# Required: UCP_CONFORMANCE_DIR, a checkout of
#   github.com/Universal-Commerce-Protocol/conformance with its python-sdk
#   sibling (see that repo's README), and a working `uv`.
# Optional: UCP_VERSIONS ("2026-08-25 2026-04-08"; empty runs none),
#   UCP_PLATFORM (e.g. google; an extra run whose result never fails this
#   script — google needs the google_pay handler, deferred, so it stops at the
#   platform check), SALEOR_UPSTREAM_URL,
#   UCP_CONFORMANCE_OUT (./ucp-conformance-results), PORT (3000),
#   FAKE_SALEOR_PORT (8300), SKIP_BUILD=1 (reuse .next from an earlier run of
#   this script), UCP_CONFORMANCE_RUNNER (default `uv run ucp-conformance`,
#   run inside UCP_CONFORMANCE_DIR).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$ROOT/scripts/ucp-conformance"
SUITE_DIR="${UCP_CONFORMANCE_DIR:?set UCP_CONFORMANCE_DIR to a checkout of the UCP conformance suite}"
OUT="${UCP_CONFORMANCE_OUT:-$ROOT/ucp-conformance-results}"
PORT="${PORT:-3000}"
FAKE_PORT="${FAKE_SALEOR_PORT:-8300}"
VERSIONS="${UCP_VERSIONS-2026-08-25 2026-04-08}" # set but empty: only the UCP_PLATFORM run
CURRENT="2026-08-25"
RUNNER="${UCP_CONFORMANCE_RUNNER:-uv run ucp-conformance}"
ORIGIN="http://localhost:$PORT"

mkdir -p "$OUT"
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT

wait_for() { # url, seconds
	for _ in $(seq "$2"); do
		curl -fsS -o /dev/null "$1" 2>/dev/null && return 0
		sleep 1
	done
	echo "timed out waiting for $1" >&2
	return 1
}

FAKE_SALEOR_PORT="$FAKE_PORT" node "$HERE/fake-saleor-server.ts" >"$OUT/fake-saleor.log" 2>&1 &
pids+=($!)
wait_for "http://127.0.0.1:$FAKE_PORT/healthz" 30

export NEXT_PUBLIC_SALEOR_API_URL="http://127.0.0.1:$FAKE_PORT/graphql/"
export NEXT_PUBLIC_STOREFRONT_URL="$ORIGIN"
# The build prerenders /[channel]/** and needs at least one channel; the
# public demo API behind SALEOR_UPSTREAM_URL serves "default-channel".
export NEXT_PUBLIC_DEFAULT_CHANNEL="${UCP_CONFORMANCE_CHANNEL:-default-channel}"
export UCP_ENABLED=true
export UCP_CONFORMANCE_MODE=true
if [ -z "${SKIP_BUILD:-}" ]; then
	if ! (cd "$ROOT" && pnpm run build) >"$OUT/next-build.log" 2>&1; then
		echo "next build failed; last lines of $OUT/next-build.log:" >&2
		tail -40 "$OUT/next-build.log" >&2
		exit 1
	fi
fi

UCP_SIGNING_KEY_ES256="$(node "$ROOT/scripts/generate-signing-keys.mjs" --es256-only |
	sed -n "s/^UCP_SIGNING_KEY_ES256='\(.*\)'$/\1/p")"
export UCP_SIGNING_KEY_ES256
(cd "$ROOT" && pnpm exec next start -p "$PORT") >"$OUT/next-start.log" 2>&1 &
pids+=($!)
wait_for "$ORIGIN/.well-known/ucp" 60 || { tail -40 "$OUT/next-start.log" >&2; exit 1; }

status=0
run_suite() { # version, label, extra runner args...
	local version="$1" label="$2"
	shift 2
	local input="$HERE/conformance_input.json"
	local discovery=()
	if [ "$version" != "$CURRENT" ]; then
		input="$HERE/conformance_input.$version.json"
		discovery=(--discovery_url="$ORIGIN/.well-known/ucp/$version")
	fi
	echo "== UCP conformance $label"
	(cd "$SUITE_DIR" && $RUNNER \
		--server_url="$ORIGIN" "${discovery[@]}" \
		--conformance_input="$input" \
		--fixture_config="$HERE/test_fixtures.json" \
		--test_data_dir="$HERE" \
		--suite=all \
		--requirements_report="$OUT/$label" "$@") >"$OUT/$label.log" 2>&1 || true
	tail -n 12 "$OUT/$label.log"
}

for version in $VERSIONS; do
	run_suite "$version" "$version"
	node "$HERE/check-results.mjs" "$OUT/$version.log" "$version" || status=1
done

if [ -n "${UCP_PLATFORM:-}" ]; then
	run_suite "$CURRENT" "$CURRENT+$UCP_PLATFORM" --platform="$UCP_PLATFORM"
	node "$HERE/check-results.mjs" "$OUT/$CURRENT+$UCP_PLATFORM.log" "$CURRENT" "$UCP_PLATFORM" ||
		echo "platform profile $UCP_PLATFORM: failures above are informational (allowed to fail)"
fi

exit "$status"
