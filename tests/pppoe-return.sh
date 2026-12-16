#!/bin/sh
# Real-kernel check of PPPoE inbound return routing (Linux root, iproute2, nft,
# Python 3): sudo sh tests/pppoe-return.sh [path/to/jp-ipoe-setup]
#
# Simulates a dual-uplink OpenWrt router (MAP-E default metric 0, PPPoE metric
# 200), a LAN host behind DNAT, and an external client behind a WAN namespace.
# Verifies baseline asymmetric MAP-E leakage under OpenWrt default rp_filter=0,
# then checks that enabling reply_via_pppoe:
#   1. Returns DNAT'd TCP/UDP replies over pppoe-wan (not map-wan6mape)
#   2. Returns router-local (OUTPUT) TCP/UDP replies over pppoe-wan
#   3. Preserves LAN outbound default routing via map-wan6mape
#   4. Keeps LAN delivery intact for marked packets (priority 4599 rule)
#   5. Never bypasses fw4 input/forward filtering on closed ports
#   6. Continues working under strict rp_filter=1 when src_valid_mark=1 is set
set -eu

SETUP="${1:-root/usr/sbin/jp-ipoe-setup}"
TAG="jpppr$$"
TMP="$(mktemp -d)"
PIDS=""

cleanup() {
	for pid in $PIDS; do kill "$pid" 2>/dev/null || true; done
	for n in w r l; do ip netns del "$TAG$n" 2>/dev/null || true; done
	rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() { echo "FAIL: $*" >&2; exit 1; }

# Extract render_udp_split_nft and udp_split_uci_state from $SETUP so tests stay coupled to production code.
awk '/^(render_udp_split_nft|udp_split_uci_state)\(\)/{p=1} p{print; if (!heredoc && /^}$/) p=0; else if (/<<EOF$/) heredoc=1; else if (heredoc && /^EOF$/) heredoc=0}' "$SETUP" > "$TMP/render.sh"
. "$TMP/render.sh"

UDP_SPLIT_MARK="0x10000000"
UDP_SPLIT_LOCAL_RULE="jp_ipoe_udp_local_rule"
UDP_SPLIT_LOCAL_PRIORITY="4599"
UDP_SPLIT_RULE="jp_ipoe_udp_rule"
UDP_SPLIT_ROUTE="jp_ipoe_udp_route"
UDP_SPLIT_TABLE="4600"
UDP_SPLIT_PRIORITY="4600"
UDP_VIA_PPPOE=0
OTHER_VIA_PPPOE=0
REPLY_VIA_PPPOE=1
UDP_PPPOE_EXCLUDE_PORTS=""
MAPE_IFACE=wan6mape

uci_state="$(udp_split_uci_state wan)"
printf '%s\n' "$uci_state" | grep -Fxq 'network.jp_ipoe_udp_local_rule.priority 4599' || fail "uci local priority drifted"
printf '%s\n' "$uci_state" | grep -Fxq 'network.jp_ipoe_udp_local_rule.suppress_prefixlength 0' || fail "uci suppress_prefixlength drifted"
printf '%s\n' "$uci_state" | grep -Fxq 'network.jp_ipoe_udp_rule.priority 4600' || fail "uci rule priority drifted"
printf '%s\n' "$uci_state" | grep -Fxq 'network.jp_ipoe_udp_rule.lookup 4600' || fail "uci lookup drifted"

{ echo 'table inet fw4 {'; render_udp_split_nft br-lan pppoe-wan; echo '}'; } > "$TMP/fw4_include.nft"
grep -Fq 'iifname "pppoe-wan" meta nfproto ipv4 ct state new ct mark set ct mark | 0x10000000' "$TMP/fw4_include.nft" ||
	fail "ingress mark rule not rendered from $SETUP"
grep -Fq 'chain jp_ipoe_udp_pppoe_out {' "$TMP/fw4_include.nft" ||
	fail "output route chain not rendered from $SETUP"

for n in w r l; do
	ip netns add "$TAG$n"
	ip -n "$TAG$n" link set lo up
done

ip -n "${TAG}w" link add w_map type veth peer name map-wan6mape netns "${TAG}r"
ip -n "${TAG}w" link add w_ppp type veth peer name pppoe-wan netns "${TAG}r"
ip -n "${TAG}l" link add l0 type veth peer name br-lan netns "${TAG}r"

ip -n "${TAG}w" addr add 203.0.113.2/24 dev w_map
ip -n "${TAG}w" addr add 198.51.100.2/24 dev w_ppp
ip -n "${TAG}w" addr add 192.0.2.10/32 dev lo

ip -n "${TAG}r" addr add 203.0.113.1/24 dev map-wan6mape
ip -n "${TAG}r" addr add 198.51.100.1/24 dev pppoe-wan
ip -n "${TAG}r" addr add 192.168.10.1/24 dev br-lan

ip -n "${TAG}l" addr add 192.168.10.2/24 dev l0

for dev in w_map w_ppp; do ip -n "${TAG}w" link set "$dev" up; done
for dev in map-wan6mape pppoe-wan br-lan; do ip -n "${TAG}r" link set "$dev" up; done
ip -n "${TAG}l" link set l0 up

ip -n "${TAG}l" route add default via 192.168.10.1
ip -n "${TAG}w" route add 192.168.10.0/24 via 198.51.100.1 dev w_ppp

ip -n "${TAG}r" route add default via 203.0.113.2 dev map-wan6mape metric 0
ip -n "${TAG}r" route add default via 198.51.100.2 dev pppoe-wan metric 200
ip -n "${TAG}r" route add default via 198.51.100.2 dev pppoe-wan table 4600
ip -n "${TAG}r" rule add fwmark 0x10000000/0x10000000 lookup main suppress_prefixlength 0 priority 4599
ip -n "${TAG}r" rule add fwmark 0x10000000/0x10000000 lookup 4600 priority 4600

ip netns exec "${TAG}w" sysctl -qw net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0 net.ipv4.conf.w_map.rp_filter=0 net.ipv4.conf.w_ppp.rp_filter=0 net.ipv4.conf.w_ppp.arp_announce=2
ip netns exec "${TAG}r" sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.pppoe-wan.rp_filter=0 net.ipv4.conf.map-wan6mape.arp_announce=2

ip netns exec "${TAG}r" nft -c -f "$TMP/fw4_include.nft" ||
	fail "include does not parse inside table inet fw4"

ip netns exec "${TAG}r" nft -f - <<'EOF'
table inet fw4 {
	counter closed_in { }
	counter closed_fwd { }
	chain input {
		type filter hook input priority filter; policy drop;
		ct state established,related accept
		iifname "lo" accept
		iifname "br-lan" accept
		iifname "pppoe-wan" tcp dport 18080 accept
		iifname "pppoe-wan" udp dport 18081 accept
		counter name closed_in drop
	}
	chain forward {
		type filter hook forward priority filter; policy drop;
		ct state established,related accept
		iifname "br-lan" accept
		ct status dnat accept
		counter name closed_fwd drop
	}
	chain dstnat {
		type nat hook prerouting priority dstnat; policy accept;
		iifname "pppoe-wan" tcp dport 28080 dnat ip to 192.168.10.2:28080
		iifname "pppoe-wan" udp dport 28081 dnat ip to 192.168.10.2:28081
		iifname "map-wan6mape" tcp dport 28082 dnat ip to 192.168.10.2:28080
	}
	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname { "map-wan6mape", "pppoe-wan" } masquerade
	}
}
EOF

ip netns exec "${TAG}w" nft -f - <<'EOF'
table inet obs {
	counter fwd_tcp_ppp { }
	counter fwd_tcp_map { }
	counter fwd_udp_ppp { }
	counter fwd_udp_map { }
	counter loc_tcp_ppp { }
	counter loc_tcp_map { }
	counter loc_udp_ppp { }
	counter loc_udp_map { }
	counter out_tcp_map { }
	counter out_tcp_ppp { }
	counter out_udp_map { }
	counter out_udp_ppp { }
	counter out_udp_ppp_wrong_src { }
	counter mape_dn_map { }
	counter mape_dn_ppp { }
	chain in {
		type filter hook input priority 0; policy accept;
		iifname "w_ppp" ip saddr 198.51.100.1 tcp sport 28080 counter name fwd_tcp_ppp
		iifname "w_map" tcp sport 28080 counter name fwd_tcp_map
		iifname "w_ppp" ip saddr 198.51.100.1 udp sport 28081 counter name fwd_udp_ppp
		iifname "w_map" udp sport 28081 counter name fwd_udp_map
		iifname "w_ppp" ip saddr 198.51.100.1 tcp sport 18080 counter name loc_tcp_ppp
		iifname "w_map" tcp sport 18080 counter name loc_tcp_map
		iifname "w_ppp" ip saddr 198.51.100.1 udp sport 18081 counter name loc_udp_ppp
		iifname "w_map" udp sport 18081 counter name loc_udp_map
		iifname "w_map" ip saddr 203.0.113.1 tcp dport 38080 counter name out_tcp_map
		iifname "w_ppp" tcp dport 38080 counter name out_tcp_ppp
		iifname "w_map" ip saddr 203.0.113.1 udp dport { 38081, 38082 } counter name out_udp_map
		iifname "w_ppp" ip saddr 198.51.100.1 udp dport { 38081, 38082 } counter name out_udp_ppp
		iifname "w_ppp" ip saddr 203.0.113.1 udp dport { 38081, 38082 } counter name out_udp_ppp_wrong_src
		iifname "w_map" ip saddr 203.0.113.1 tcp sport 28082 counter name mape_dn_map
		iifname "w_ppp" tcp sport 28082 counter name mape_dn_ppp
	}
}
EOF

cat > "$TMP/srv.py" <<'EOF'
import socket, sys, threading

ready_file, ip, tcp_port, udp_port = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])

ts = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
ts.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
ts.bind((ip, tcp_port))
ts.listen(16)

us = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
us.bind((ip, udp_port))

def serve_tcp():
    while True:
        conn, _ = ts.accept()
        try:
            data = conn.recv(64)
            conn.sendall(b"ok:" + data)
        finally:
            conn.close()

def serve_udp():
    while True:
        data, addr = us.recvfrom(64)
        us.sendto(b"ok:" + data, addr)

threading.Thread(target=serve_tcp, daemon=True).start()
threading.Thread(target=serve_udp, daemon=True).start()
open(ready_file, "w").close()
threading.Event().wait()
EOF

start_srv() {
	ns="$1"; ip_addr="$2"; tport="$3"; uport="$4"; tag="$5"
	ip netns exec "$TAG$ns" python3 "$TMP/srv.py" "$TMP/$tag.ready" "$ip_addr" "$tport" "$uport" &
	PIDS="$PIDS $!"
	i=0
	while [ ! -e "$TMP/$tag.ready" ]; do
		i=$((i + 1))
		[ "$i" -lt 40 ] || fail "server $tag failed to start"
		sleep 0.05
	done
}

start_srv l 192.168.10.2 28080 28081 lan
start_srv r 198.51.100.1 18080 18081 router
start_srv w 192.0.2.10 38080 38081 wan

probe() {
	ns="$1"; proto="$2"; src="$3"; dst="$4"; port="$5"; mark="${6:-0}"; timeout="${7:-2}"
	ip netns exec "$TAG$ns" python3 -c '
import socket, sys
proto, src, dst, port, mark, timeout = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]), float(sys.argv[6])
kind = socket.SOCK_STREAM if proto == "tcp" else socket.SOCK_DGRAM
s = socket.socket(socket.AF_INET, kind)
s.settimeout(timeout)
if mark:
    s.setsockopt(socket.SOL_SOCKET, 36, mark)
if src:
    s.bind((src, 0))
if proto == "tcp":
    s.connect((dst, port))
    s.sendall(b"ping")
    data = s.recv(64)
else:
    s.sendto(b"ping", (dst, port))
    data, _ = s.recvfrom(64)
sys.exit(0 if data == b"ok:ping" else 1)
' "$proto" "$src" "$dst" "$port" "$mark" "$timeout" 2>/dev/null
}

obs_count() {
	ip netns exec "${TAG}w" nft list counter inet obs "$1" | awk '$1 == "packets" { print $2 }'
}

fw_count() {
	ip netns exec "${TAG}r" nft list counter inet fw4 "$1" | awk '$1 == "packets" { print $2 }'
}

# Baseline before loading the include (OpenWrt default rp_filter=0): replies
# to PPPoE inbound connections leak asymmetrically via MAP-E (w_map).
probe w tcp 192.0.2.10 198.51.100.1 28080 || fail "baseline DNAT TCP probe failed"
probe w tcp 192.0.2.10 198.51.100.1 18080 || fail "baseline router TCP probe failed"
[ "$(obs_count fwd_tcp_map)" -gt 0 ] && [ "$(obs_count fwd_tcp_ppp)" = 0 ] ||
	fail "expected baseline DNAT reply to leak over MAP-E"
[ "$(obs_count loc_tcp_map)" -gt 0 ] && [ "$(obs_count loc_tcp_ppp)" = 0 ] ||
	fail "expected baseline router reply to leak over MAP-E"
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null

# Load rendered include into table inet fw4.
ip netns exec "${TAG}r" nft -f "$TMP/fw4_include.nft"

# 1. DNAT TCP and UDP inbound over PPPoE return over pppoe-wan.
probe w tcp 192.0.2.10 198.51.100.1 28080 || fail "DNAT TCP failed after include"
probe w udp 192.0.2.10 198.51.100.1 28081 || fail "DNAT UDP failed after include"
[ "$(obs_count fwd_tcp_ppp)" -gt 0 ] && [ "$(obs_count fwd_tcp_map)" = 0 ] || fail "DNAT TCP reply leaked to MAP-E"
[ "$(obs_count fwd_udp_ppp)" -gt 0 ] && [ "$(obs_count fwd_udp_map)" = 0 ] || fail "DNAT UDP reply leaked to MAP-E"

# 2. Router-local TCP and UDP inbound over PPPoE return over pppoe-wan.
probe w tcp 192.0.2.10 198.51.100.1 18080 || fail "router TCP failed after include"
probe w udp 192.0.2.10 198.51.100.1 18081 || fail "router UDP failed after include"
[ "$(obs_count loc_tcp_ppp)" -gt 0 ] && [ "$(obs_count loc_tcp_map)" = 0 ] || fail "router TCP reply leaked to MAP-E"
[ "$(obs_count loc_udp_ppp)" -gt 0 ] && [ "$(obs_count loc_udp_map)" = 0 ] || fail "router UDP reply leaked to MAP-E"

# 3. Normal outbound LAN traffic still leaves over MAP-E.
probe l tcp "" 192.0.2.10 38080 || fail "outbound MAP-E TCP failed"
[ "$(obs_count out_tcp_map)" -gt 0 ] && [ "$(obs_count out_tcp_ppp)" = 0 ] || fail "outbound TCP used PPPoE unexpectedly"

# 4. Priority-4599 local rule keeps marked router-to-LAN traffic on br-lan.
probe r udp 192.168.10.1 192.168.10.2 28081 $((0x10000000)) ||
	fail "marked packet to LAN did not stay in main table (suppress_prefixlength 0)"

# 5. Firewall still blocks closed router and non-DNAT forwarded ports.
if probe w tcp 192.0.2.10 198.51.100.1 19999 0 0.3; then
	fail "closed router port was reachable"
fi
[ "$(fw_count closed_in)" -ge 1 ] || fail "closed router probe did not hit fw4 input drop"

if probe w tcp 192.0.2.10 192.168.10.2 28080 0 0.3; then
	fail "non-DNAT LAN forward bypassed fw4"
fi
[ "$(fw_count closed_fwd)" -ge 1 ] || fail "non-DNAT LAN forward did not hit fw4 forward drop"

# 6. Strict rp_filter=1 also works when src_valid_mark=1 honors fwmark 0x10000000.
ip netns exec "${TAG}r" sysctl -qw net.ipv4.conf.pppoe-wan.rp_filter=1 net.ipv4.conf.pppoe-wan.src_valid_mark=1
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null
probe w tcp 192.0.2.10 198.51.100.1 28080 || fail "DNAT TCP failed under rp_filter=1 + src_valid_mark=1"
probe w udp 192.0.2.10 198.51.100.1 28081 || fail "DNAT UDP failed under rp_filter=1 + src_valid_mark=1"
probe w tcp 192.0.2.10 198.51.100.1 18080 || fail "router TCP failed under rp_filter=1 + src_valid_mark=1"
probe w udp 192.0.2.10 198.51.100.1 18081 || fail "router UDP failed under rp_filter=1 + src_valid_mark=1"
[ "$(obs_count fwd_tcp_ppp)" -gt 0 ] && [ "$(obs_count fwd_tcp_map)" = 0 ] || fail "DNAT TCP reply leaked under rp_filter=1"
[ "$(obs_count fwd_udp_ppp)" -gt 0 ] && [ "$(obs_count fwd_udp_map)" = 0 ] || fail "DNAT UDP reply leaked under rp_filter=1"
[ "$(obs_count loc_tcp_ppp)" -gt 0 ] && [ "$(obs_count loc_tcp_map)" = 0 ] || fail "router TCP reply leaked under rp_filter=1"
[ "$(obs_count loc_udp_ppp)" -gt 0 ] && [ "$(obs_count loc_udp_map)" = 0 ] || fail "router UDP reply leaked under rp_filter=1"

# 7. MAP-E inbound DNAT keeps returning via MAP-E (never marked for PPPoE).
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null
probe w tcp 192.0.2.10 203.0.113.1 28082 || fail "MAP-E inbound DNAT failed"
[ "$(obs_count mape_dn_map)" -gt 0 ] && [ "$(obs_count mape_dn_ppp)" = 0 ] || fail "MAP-E inbound DNAT leaked to PPPoE"

# 8. Combined mode (reply_via_pppoe=1 + udp_via_pppoe=1): LAN UDP goes via PPPoE
# and its return reply reaches LAN, while PPPoE inbound DNAT and MAP-E TCP stay intact.
UDP_VIA_PPPOE=1
UDP_PPPOE_EXCLUDE_PORTS="53 123 443"
{ echo 'table inet fw4 {'; render_udp_split_nft br-lan pppoe-wan; echo '}'; } > "$TMP/fw4_combined.nft"
ip netns exec "${TAG}r" nft delete chain inet fw4 jp_ipoe_udp_pppoe
ip netns exec "${TAG}r" nft delete chain inet fw4 jp_ipoe_udp_pppoe_out
ip netns exec "${TAG}r" nft -f "$TMP/fw4_combined.nft"
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null
probe l udp "" 192.0.2.10 38081 || fail "combined mode LAN outbound UDP via PPPoE failed"
[ "$(obs_count out_udp_ppp)" -gt 0 ] && [ "$(obs_count out_udp_map)" = 0 ] || fail "combined mode LAN UDP did not take PPPoE"
probe l tcp "" 192.0.2.10 38080 || fail "combined mode LAN outbound TCP failed"
[ "$(obs_count out_tcp_map)" -gt 0 ] && [ "$(obs_count out_tcp_ppp)" = 0 ] || fail "combined mode LAN TCP leaked to PPPoE"
probe w udp 192.0.2.10 198.51.100.1 28081 || fail "combined mode PPPoE inbound DNAT UDP failed"
[ "$(obs_count fwd_udp_ppp)" -gt 0 ] && [ "$(obs_count fwd_udp_map)" = 0 ] || fail "combined mode PPPoE DNAT UDP leaked to MAP-E"

# 9. PPPoE outage fallback to MAP-E must clear bit 0x10000000 and never
# re-mark already-confirmed flows once PPPoE recovers (both established and
# still-unreplied UDP flows stay on MAP-E without leaking MAP-E source IP onto
# pppoe-wan, while brand-new UDP flows after recovery route via pppoe-wan).
grep -Fxq 'chain jp_ipoe_udp_pppoe_post {' "$TMP/fw4_combined.nft" ||
	fail "combined mode missing jp_ipoe_udp_pppoe_post chain"

# Drop table 4600 default route to simulate PPPoE down (boot window or flap).
ip -n "${TAG}r" route del default table 4600
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null

# Start a one-shot UDP helper on port 38082 that silently drops the 1st packet
# (keeping the conntrack entry confirmed-but-unreplied / ct state new) and
# replies to the 2nd packet.
ip netns exec "${TAG}w" python3 -c '
import socket, sys
ready, ip, port = sys.argv[1], sys.argv[2], int(sys.argv[3])
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(5)
s.bind((ip, port))
open(ready, "w").close()
d1, a1 = s.recvfrom(64)
open(ready + ".got1", "w").close()
d2, a2 = s.recvfrom(64)
if a1 == a2:
    s.sendto(b"ok:" + d2, a2)
' "$TMP/unrep.ready" 192.0.2.10 38082 &
UNREP_PID=$!
PIDS="$PIDS $UNREP_PID"
i=0
while [ ! -e "$TMP/unrep.ready" ]; do
	i=$((i + 1))
	[ "$i" -lt 40 ] || fail "unreplied helper failed to start"
	sleep 0.05
done

# Drive both established (38081) and unreplied (38082) sockets from LAN across
# PPPoE recovery via a single Python process that pauses on a signal file.
ip netns exec "${TAG}l" python3 -c '
import os, socket, sys, time
step_a, go_b, done_b = sys.argv[1], sys.argv[2], sys.argv[3]
s_est = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s_est.settimeout(2)
s_est.sendto(b"ping1", ("192.0.2.10", 38081))
assert s_est.recvfrom(64)[0] == b"ok:ping1"

s_unrep = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s_unrep.settimeout(2)
s_unrep.sendto(b"ping1", ("192.0.2.10", 38082))

open(step_a, "w").close()
deadline = time.monotonic() + 5
while not os.path.exists(go_b):
    if time.monotonic() > deadline:
        sys.exit(2)
    time.sleep(0.02)

s_est.sendto(b"ping2", ("192.0.2.10", 38081))
assert s_est.recvfrom(64)[0] == b"ok:ping2"

s_unrep.sendto(b"ping2", ("192.0.2.10", 38082))
assert s_unrep.recvfrom(64)[0] == b"ok:ping2"

open(done_b, "w").close()
' "$TMP/fb.step_a" "$TMP/fb.go_b" "$TMP/fb.done_b" &
FB_PID=$!
PIDS="$PIDS $FB_PID"

i=0
while [ ! -e "$TMP/fb.step_a" ] || [ ! -e "$TMP/unrep.ready.got1" ]; do
	i=$((i + 1))
	[ "$i" -lt 60 ] || fail "fallback phase 1 did not reach WAN via MAP-E"
	sleep 0.05
done
[ "$(obs_count out_udp_map)" -ge 2 ] && [ "$(obs_count out_udp_ppp)" = 0 ] ||
	fail "PPPoE-down UDP flows did not fall back to MAP-E"

# Restore PPPoE route in table 4600 and reset counters before phase 2.
ip -n "${TAG}r" route add default via 198.51.100.2 dev pppoe-wan table 4600
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null
: > "$TMP/fb.go_b"

wait "$FB_PID" || fail "fallback UDP sockets failed after PPPoE recovery"
wait "$UNREP_PID" || fail "unreplied UDP helper did not see matching MAP-E source after PPPoE recovery"
[ "$(obs_count out_udp_map)" -ge 2 ] && [ "$(obs_count out_udp_ppp)" = 0 ] && [ "$(obs_count out_udp_ppp_wrong_src)" = 0 ] ||
	fail "fallback MAP-E flows leaked onto PPPoE after recovery (map=$(obs_count out_udp_map) ppp=$(obs_count out_udp_ppp) wrong_src=$(obs_count out_udp_ppp_wrong_src))"

# Fresh UDP flow after PPPoE recovery must still take pppoe-wan.
ip netns exec "${TAG}w" nft reset counters table inet obs >/dev/null
probe l udp "" 192.0.2.10 38081 || fail "new LAN UDP after PPPoE recovery failed"
[ "$(obs_count out_udp_ppp)" -gt 0 ] && [ "$(obs_count out_udp_map)" = 0 ] ||
	fail "new LAN UDP after PPPoE recovery did not use PPPoE"

echo "PASS PPPoE inbound return routing (DNAT, router OUTPUT, rp_filter=0/1, MAP-E isolation, combined mode, PPPoE outage fallback recovery, fw4 isolation)"
