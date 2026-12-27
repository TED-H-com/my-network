#!/usr/bin/env bash
set -euo pipefail

readonly cli_version=3.8.0
readonly network=my-network-test-net
readonly binding=com.docker.network.bridge.host_binding_ipv4
readonly names=(MYNETWORK_TEST_SUPABASE_URL MYNETWORK_TEST_SUPABASE_SERVICE_KEY MYNETWORK_TEST_SUPABASE_DB_URL)

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

fail() {
	printf '%s\n' "$*" >&2
	exit 1
}

supabase_cli() {
	npx --yes "supabase@$cli_version" "$1" --agent no --workdir test/supabase "${@:2}"
}

stack_status() {
	supabase_cli status -o env --override-name \
		api.url=MYNETWORK_TEST_SUPABASE_URL,auth.secret_key=MYNETWORK_TEST_SUPABASE_SERVICE_KEY,db.url=MYNETWORK_TEST_SUPABASE_DB_URL
}

network_info() {
	docker network inspect --format "{{.Driver}} {{index .Options \"$binding\"}} {{len .Containers}}" "$network" 2>/dev/null
}

start_stack() {
	local info
	if info=$(network_info); then
		[[ $info == "bridge 127.0.0.1 "* ]] ||
			fail "Refusing to use $network without a loopback-only host binding."
	else
		docker network create -o "$binding=127.0.0.1" "$network" >/dev/null
	fi
	if stack_status >/dev/null 2>&1; then
		echo "Supabase test stack is already running."
		return
	fi
	# The CLI start summary includes credentials, before GitHub can mask them. Keep it out of the log,
	# but show what went wrong, without any line that names a key or secret, when the start fails.
	echo "Starting the Supabase test stack…"
	local log
	log=$(mktemp)
	if ! supabase_cli start --network-id "$network" \
		-x realtime,imgproxy,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor \
		>"$log" 2>&1; then
		grep -v -i -E 'key|secret|jwt|token|password' "$log" >&2 || true
		rm -f "$log"
		fail "Supabase failed to start. Check Docker and the stack container logs."
	fi
	rm -f "$log"
	echo "Supabase test stack is running."
}

load_env() {
	local output line name
	output=$(stack_status) || fail "Supabase test stack is not running. Run npm run test:supabase:up first."
	# Never fall back to inherited credentials or evaluate shell code from the CLI.
	unset "${names[@]}"
	local assignment='^(MYNETWORK_TEST_SUPABASE_(URL|SERVICE_KEY|DB_URL))="([[:alnum:]_.~:/?@%+,=&-]+)"$'
	while IFS= read -r line; do
		if [[ $line =~ $assignment ]]; then
			export "${BASH_REMATCH[1]}=${BASH_REMATCH[3]}"
		fi
	done <<< "$output"
	for name in "${names[@]}"; do
		[[ -n ${!name:-} ]] || fail "Missing or invalid $name in Supabase status."
	done
}

case "$*" in
	up) start_stack ;;
	status)
		stack_status >/dev/null 2>&1 || fail "Supabase test stack is not running."
		echo "Supabase test stack is running."
		;;
	env)
		load_env
		for name in "${names[@]}"; do
			printf 'export %s="%s"\n' "$name" "${!name}"
		done
		;;
	"env --github-env")
		: "${GITHUB_ENV:?Set GITHUB_ENV to the GitHub Actions environment file}"
		load_env
		printf '::add-mask::%s\n' "$MYNETWORK_TEST_SUPABASE_SERVICE_KEY"
		for name in "${names[@]}"; do
			printf '%s=%s\n' "$name" "${!name}"
		done >> "$GITHUB_ENV"
		;;
	test)
		load_env
		export MYNETWORK_REQUIRE_SUPABASE=1
		unset MYNETWORK_TEST_PG_URL
		npx vitest run test/integration/supabase.test.ts
		MYNETWORK_TEST_PG_URL=$MYNETWORK_TEST_SUPABASE_DB_URL npx vitest run
		;;
	down)
		supabase_cli stop --no-backup
		if [[ $(network_info) == "bridge 127.0.0.1 0" ]]; then
			docker network rm "$network"
		fi
		;;
	*) fail "Usage: scripts/supabase-test.sh {up|env [--github-env]|test|down|status}" ;;
esac
