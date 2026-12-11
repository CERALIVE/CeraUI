#!/usr/bin/env bash
set -euo pipefail

ruleset=$1
commands=$2
mode=$3
directory=$(dirname "$ruleset")
mkfifo "$directory/hold" "$directory/ready"
exec 8<>"$directory/hold"
start_peer() {
	unshare -n -- bash -c 'echo ready >"$1"; read -r' bash "$directory/ready" <&8 &
	peer_pid=$!
	read -r <"$directory/ready"
}
start_peer; client_pid=$peer_pid
start_peer; wan_pid=$peer_pid
cleanup() {
	kill "$client_pid" "$wan_pid" 2>/dev/null || true
	wait "$client_pid" "$wan_pid" 2>/dev/null || true
}
trap cleanup EXIT

ip link set lo up
ip link add client0 type veth peer name client_peer
ip link add wan0 type veth peer name wan_peer
ip link set client_peer netns "$client_pid"
ip link set wan_peer netns "$wan_pid"
sysctl -q -w net.ipv6.conf.client0.disable_ipv6=1
sysctl -q -w net.ipv6.conf.wan0.disable_ipv6=1
nsenter -t "$client_pid" -n sysctl -q -w net.ipv6.conf.client_peer.disable_ipv6=1
nsenter -t "$wan_pid" -n sysctl -q -w net.ipv6.conf.wan_peer.disable_ipv6=1
ip addr add 10.42.0.1/24 dev client0
ip addr add 192.0.2.1/24 dev wan0
ip link set client0 up
ip link set wan0 up
nsenter -t "$client_pid" -n ip link set lo up
nsenter -t "$client_pid" -n ip addr add 10.42.0.2/24 dev client_peer
nsenter -t "$client_pid" -n ip link set client_peer up
nsenter -t "$client_pid" -n ip route add default via 10.42.0.1
nsenter -t "$wan_pid" -n ip link set lo up
nsenter -t "$wan_pid" -n ip addr add 192.0.2.2/24 dev wan_peer
nsenter -t "$wan_pid" -n ip link set wan_peer up
mac() {
	python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["address"])'
}
ip neigh replace 192.0.2.2 lladdr "$(nsenter -t "$wan_pid" -n ip -j link show dev wan_peer | mac)" nud permanent dev wan0
nsenter -t "$client_pid" -n ip neigh replace 10.42.0.1 lladdr "$(ip -j link show dev client0 | mac)" nud permanent dev client_peer
ip route add 203.0.113.10/32 via 192.0.2.2 dev wan0
ip route add default via 192.0.2.2 dev wan0
sysctl -q -w net.ipv4.ip_forward=1
sysctl -q -w net.ipv4.conf.all.rp_filter=0
sysctl -q -w net.ipv4.conf.default.rp_filter=0
sysctl -q -w net.ipv4.conf.client0.rp_filter=0
sysctl -q -w net.ipv4.conf.wan0.rp_filter=0
if [[ "$mode" == collision ]]; then
	# The cold refusal has no steering rules: NetworkManager provides ordinary NAT.
	nft -f - <<'NFT'
table ip nm_shared_fixture {
	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "wan0" masquerade
	}
}
NFT
	nsenter -t "$client_pid" -n ip addr add 10.43.0.2/32 dev client_peer
fi
routes=$(ip -4 route show table all)
rules=$(ip -4 rule show)
nft --check --file "$ruleset"
nft --file "$ruleset"
python3 - "$commands" <<'PY'
import json, subprocess, sys
for argv in json.load(open(sys.argv[1], encoding="utf-8")):
    subprocess.run(["tc", *argv], check=True)
PY

counts() {
	tc -s qdisc show dev wan0 | python3 -c '
import re, sys
text = sys.stdin.read()
def packets(handle):
    match = re.search(r"qdisc \S+ " + re.escape(handle) + r"[^\n]*\n Sent \d+ bytes (\d+) pkt", text)
    return int(match.group(1)) if match else 0
print(packets("ca10:"), packets("ca30:"))
'
}
read -r -d '' SEND <<'PY' || true
import socket, sys
source = sys.argv[1]
for index in range(20):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((source, 0))
    sock.sendto(bytes(512), ("203.0.113.10", 9000 + index))
    sock.close()
PY
python3 -c "$SEND" 192.0.2.1
if [[ "$mode" == collision ]]; then
	nsenter -t "$client_pid" -n python3 -c "$SEND" 10.43.0.2
fi
read -r local_before client_before <<<"$(counts)"
nsenter -t "$client_pid" -n python3 -c "$SEND" 10.42.0.2
read -r local_after client_after <<<"$(counts)"

[[ "$(ip -4 route show table all)" == "$routes" && "$(ip -4 rule show)" == "$rules" ]]
printf '{"localPackets":%d,"clientPackets":%d,"clientBandBeforeClient":%d,"localBandAfterClient":%d}\n' \
	"$local_before" "$client_after" "$client_before" "$local_after"
