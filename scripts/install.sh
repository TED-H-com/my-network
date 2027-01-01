#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
	printf '%s\n' "$*" >&2
	exit 1
}

usage() {
	printf '%s\n' 'Usage: scripts/install.sh [--yes] [--data DIR] [--bind IP] [--port PORT] [--time-zone ZONE] [--setup-origin URL]' \
		'Defaults for a new install are ~/my-network-data, 127.0.0.1, 8787 and the host time zone.' \
		'Use --setup-origin with a trusted address reachable from your phone, e.g. https://cards.example.net.' \
		'It only changes the printed link and QR for this run. It does not change network access.' \
		'With an existing .env, only --data, --bind and --port override settings for this run.' \
		'Use --time-zone on first install only. To change MYNETWORK_TIME_ZONE, edit .env and recreate the container.'
}

yes=false
setup_origin=""
data=${MYNETWORK_DATA_PATH:-}
bind=${MYNETWORK_BIND:-}
port=${MYNETWORK_HOST_PORT:-}
zone=${MYNETWORK_TIME_ZONE:-}
zone_given=false
while (($#)); do
	case "$1" in
		--help|-h) usage; exit 0 ;;
		--yes) yes=true ;;
		--data|--bind|--port|--time-zone|--setup-origin)
			[[ -n ${2:-} && $2 != --* ]] || fail "$1 requires a value"
			case "$1" in
				--data) data=$2 ;;
				--bind) bind=$2 ;;
				--port) port=$2 ;;
				--time-zone) zone=$2; zone_given=true ;;
				--setup-origin) setup_origin=$2 ;;
			esac
			shift ;;
		*) usage >&2; fail "Unknown option: $1" ;;
	esac
	shift
done

# Reject credentials or an existing setup link before forwarding the origin to Compose.
if [[ -n $setup_origin ]]; then
	origin_pattern='^https?://([A-Za-z0-9.-]+|\[[a-fA-F0-9:.]+\])(:([0-9]{1,5}))?/?$'
	[[ $setup_origin =~ $origin_pattern ]] ||
		fail "Use an HTTP or HTTPS origin for --setup-origin without credentials, path, query or fragment."
	setup_port=${BASH_REMATCH[3]:-80}
	(( 10#$setup_port > 0 && 10#$setup_port <= 65535 )) ||
		fail "Choose a setup origin port from 1 to 65535."
fi

# Resolve a relative --data from the caller's directory before switching to the Compose project.
if [[ -n $data && $data != /* ]]; then data=$PWD/$data; fi
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ $zone_given == true && ( -e .env || -L .env ) ]]; then
	fail "For an existing installation, set MYNETWORK_TIME_ZONE in .env and recreate the container."
fi

# The container's own clock is UTC. Received dates and follow-up reminders follow the owner's
# day, so a new install takes the host's IANA zone unless one is given.
host_zone() {
	local found=""
	if command -v timedatectl >/dev/null 2>&1; then
		found=$(timedatectl show -p Timezone --value 2>/dev/null || true)
	fi
	if [[ -z $found && -r /etc/timezone ]]; then found=$(head -n 1 /etc/timezone); fi
	if [[ -z $found && -L /etc/localtime ]]; then
		found=$(readlink /etc/localtime)
		found=${found##*/zoneinfo/}
	fi
	printf '%s' "$found"
}
valid_zone() {
	[[ $1 =~ ^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$ ]] || return 1
	# The server checks the name again; this catches a typo before anything is built.
	[[ ! -d /usr/share/zoneinfo || -f /usr/share/zoneinfo/$1 ]]
}
if [[ -n $zone ]]; then
	valid_zone "$zone" || fail "Not an IANA time zone name: $zone (for example Asia/Taipei)."
else
	zone=$(host_zone)
	valid_zone "$zone" || zone=""
fi

command -v docker >/dev/null || fail "Install Docker and Docker Compose v2 first."
version=$(docker compose version --short) || fail "Install the Docker Compose plugin, v2.24 or newer."
# Optional env_file entries require Compose 2.24 or later.
major=0
minor=0
if [[ $version =~ ^v?([0-9]+)\.([0-9]+)\. ]]; then
	major=${BASH_REMATCH[1]}
	minor=${BASH_REMATCH[2]}
fi
(( 10#$major > 2 || (10#$major == 2 && 10#$minor >= 24) )) ||
	fail "Docker Compose v2.24 or newer is required (found $version)."
docker info >/dev/null 2>&1 ||
	fail "Start Docker and run 'docker info'. If only 'sudo docker info' works, ask your administrator for Docker access and rerun the installer as your regular user."

if [[ -e .env || -L .env ]]; then
	[[ -f .env && -r .env ]] || fail "Cannot read the existing .env file."
	# Let Compose parse quotes and expansion. Never execute a user's .env as shell code.
	settings=$(docker compose config --environment | sed -n -E '/^MYNETWORK_(DATA_PATH|BIND|HOST_PORT)=/p')
	while IFS= read -r line; do
		case "$line" in
			MYNETWORK_DATA_PATH=*) data=${data:-${line#*=}} ;;
			MYNETWORK_BIND=*) bind=${bind:-${line#*=}} ;;
			MYNETWORK_HOST_PORT=*) port=${port:-${line#*=}} ;;
		esac
	done <<< "$settings"
	data=${data:-./data}
	printf '%s\n' 'Keeping .env unchanged. Command-line overrides apply to this run only.'
fi
data=${data:-"$HOME/my-network-data"}
bind=${bind:-127.0.0.1}
port=${port:-8787}
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail "Choose a port from 1 to 65535."
if [[ $bind == *:* && $bind != \[*\] ]]; then bind="[$bind]"; fi
[[ $bind =~ ^[0-9.]+$ || $bind =~ ^\[[a-fA-F0-9:.]+\]$ ]] || fail "Use an IPv4 or IPv6 address for --bind."
[[ $data != *:* && $data != *[[:cntrl:]]* ]] || fail "Choose a folder without colons or control characters."

# Let Compose validate the address and bind mount before saving first-run options.
export MYNETWORK_DATA_PATH="$data" MYNETWORK_BIND="$bind" MYNETWORK_HOST_PORT="$port"
docker compose config --quiet

printf 'Data folder: %s\nBind address: %s:%s\n' "$data" "$bind" "$port"
if [[ ! -e .env ]]; then printf 'Time zone: %s\n' "${zone:-UTC (none found on this host)}"; fi
if [[ $yes == false ]]; then
	read -r -p "Build and start My Network? [y/N] " answer
	[[ $answer == [yY] || $answer == [yY][eE][sS] ]] || exit 0
fi

mkdir -p -- "$data"
data=$(cd -- "$data" && pwd -P)
MYNETWORK_DATA_PATH=$data
if [[ ! -e .env ]]; then
	user=${MYNETWORK_CONTAINER_USER:-node}
	# A bind mount on Linux preserves numeric ownership, even inside the container.
	if [[ -z ${MYNETWORK_CONTAINER_USER:-} && $(uname -s) == Linux && $EUID != 1000 && $EUID != 0 ]]; then
		user="$EUID:$(id -g)"
	fi
	# Single quotes keep spaces, # and dollar signs literal in Compose.
	(
		set -C
		while IFS= read -r line; do
			case "$line" in
				MYNETWORK_DATA_PATH=*) printf "MYNETWORK_DATA_PATH='%s'\n" "${data//\'/\\\'}" ;;
				MYNETWORK_BIND=*) printf 'MYNETWORK_BIND=%s\n' "$bind" ;;
				MYNETWORK_HOST_PORT=*) printf 'MYNETWORK_HOST_PORT=%s\n' "$port" ;;
				MYNETWORK_CONTAINER_USER=*) printf 'MYNETWORK_CONTAINER_USER=%s\n' "$user" ;;
				MYNETWORK_TIME_ZONE=*) printf 'MYNETWORK_TIME_ZONE=%s\n' "$zone" ;;
				*) printf '%s\n' "$line" ;;
			esac
		done < .env.example > .env
	)
fi

docker compose up -d --build --wait --wait-timeout 120 ||
	fail "Startup failed. Check 'docker compose logs my-network' and write access to $data."
case "$bind" in
	0.0.0.0) bind=127.0.0.1 ;;
	'[::]') bind='[::1]' ;;
esac
printf 'Open http://%s:%s/\n' "$bind" "$port"

# A reused container can have old, expired codes in its log. Only show the newest run's code.
code=$(docker compose logs --no-color --no-log-prefix my-network | awk '
	/^My Network is running at / { code = "" }
	NF == 1 && length($1) == 14 && $1 ~ /^[0-9A-Z]+-[0-9A-Z]+-[0-9A-Z]+$/ &&
		substr($1, 5, 1) == "-" && substr($1, 10, 1) == "-" { code = $1 }
	END { print code }
')
if [[ -n $code ]]; then
	# Keep the code off the command line and the link and QR out of the server logs.
	setup_origin=${setup_origin:-"http://$bind:$port"}
	if ! printf '%s\n' "$code" | docker compose exec -T my-network mynetwork setup-link "$setup_origin"; then
		printf '%s\n' 'Could not print a setup link. Use the one-time code below.' >&2
	fi
	printf 'One-time setup code: %s\n' "$code"
else
	printf '%s\n' "No new setup code. If setup is pending, check 'docker compose logs my-network'."
fi
