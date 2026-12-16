#!/bin/sh
# Real-kernel check of the MAP-E MSS clamp include (Linux root, iproute2, nft,
# Python 3): sudo sh tests/mss-clamp.sh [path/to/jp-ipoe-setup]
#
# A client reaches a server through a router whose upstream device is named
# like the MAP-E tunnel (map-wan6mape) and has its 1460-byte MTU. The rendered
# include must parse inside "table inet fw4", and once loaded both endpoints
# must see incoming SYNs with MSS 1420 instead of 1460. Three temporary
# namespaces isolate all traffic and firewall rules.
set -eu

SETUP="${1:-root/usr/sbin/jp-ipoe-setup}"
TAG="jpmss$$"
TMP="$(mktemp -d)"

cleanup() {
	for n in c r s; do ip netns del "$TAG$n" 2>/dev/null || true; done
	rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() { echo "FAIL: $*" >&2; exit 1; }

# The function body holds a heredoc whose closing brace sits in column 0.
{ sed -n '/^render_mss_clamp_nft()/,/^EOF$/p' "$SETUP"; echo '}'; } > "$TMP/render.sh"
. "$TMP/render.sh"
MAPE_IFACE=wan6mape
{ echo 'table inet fw4 {'; render_mss_clamp_nft; echo '}'; } > "$TMP/fw4.nft"
grep -q 'oifname "map-wan6mape"' "$TMP/fw4.nft" || fail "include not rendered from $SETUP"

for n in c r s; do
	ip netns add "$TAG$n"
	ip -n "$TAG$n" link set lo up
done
# Keep both endpoints at 1500: ingress must lower MSS using the reverse path.
ip -n "${TAG}c" link add c0 type veth peer name r0 netns "${TAG}r"
ip -n "${TAG}r" link add map-wan6mape mtu 1460 type veth peer name s0 netns "${TAG}s"
ip -n "${TAG}c" addr add 10.0.1.2/24 dev c0
ip -n "${TAG}r" addr add 10.0.1.1/24 dev r0
ip -n "${TAG}r" addr add 10.0.2.1/24 dev map-wan6mape
ip -n "${TAG}s" addr add 10.0.2.2/24 dev s0
ip -n "${TAG}c" link set c0 up
ip -n "${TAG}r" link set r0 up
ip -n "${TAG}r" link set map-wan6mape up
ip -n "${TAG}s" link set s0 up
ip -n "${TAG}c" route add default via 10.0.1.1
ip -n "${TAG}s" route add default via 10.0.2.1
ip netns exec "${TAG}r" sysctl -qw net.ipv4.ip_forward=1

ip netns exec "${TAG}r" nft -c -f "$TMP/fw4.nft" || fail "include does not parse inside table inet fw4"

for n in c s; do
	ip netns exec "$TAG$n" nft -f - <<'EOF'
table inet t {
	counter mss1420 { }
	counter mss1460 { }
	chain in {
		type filter hook input priority 0; policy accept;
		tcp dport 8080 tcp flags syn / fin,syn,rst tcp option maxseg size 1420 counter name mss1420
		tcp dport 8080 tcp flags syn / fin,syn,rst tcp option maxseg size 1460 counter name mss1460
	}
}
EOF
done

# Neither destination listens: each SYN is answered with RST.
syn() {
	ip netns exec "$TAG$1" python3 -c '
import socket, sys
s = socket.socket()
s.settimeout(2)
try:
    s.connect((sys.argv[1], 8080))
except OSError:
    pass' "$2"
}
count() {
	ip netns exec "$TAG$1" nft list counter inet t "$2" | awk '$1 == "packets" { print $2 }'
}

check_both() {
	syn c 10.0.2.2
	syn s 10.0.1.2
	for n in s c; do
		got="$(count "$n" mss1460)/$(count "$n" mss1420)"
		[ "$got" = "$1" ] || fail "$n: MSS 1460/1420 counts $got, expected $1"
	done
}
check_both 1/0
ip netns exec "${TAG}r" nft -f "$TMP/fw4.nft"
check_both 1/1
echo "PASS MSS clamp lowers forwarded SYNs from 1460 to 1420 in both directions"
