#!/bin/sh
# Run with sh tests/event-wait.sh on a Linux test host, not on the router.
set -eu
helper="$(dirname "$0")/../root/usr/libexec/jp-ipoe-wait.uc"
d="$(mktemp -d)"
cleanup() {
	for pid in ${server:-} ${daemon:-}; do
		kill "$pid" 2>/dev/null || true
		wait "$pid" 2>/dev/null || true
	done
	rm -rf "$d"
}
trap cleanup EXIT
ubusd -s "$d/bus" & daemon=$!
# Only change the socket path. No contact with the system ubus daemon.
sed 's/connect(null, 1)/connect(ARGV[3], 1)/' "$helper" > "$d/wait.uc"
cat > "$d/mock.uc" <<'UC'
const loop = require('uloop');
loop.init();
const bus = require('ubus').connect(ARGV[0], 1);
let status = { up: false };
const obj = bus.publish('network.interface.test', {
	status: { call: (req) => req.reply(status) },
	ready: { call: (req) => {
		status = { up: true, 'ipv6-address': [{ address: '2001:db8::42', mask: 64 }] };
		bus.event('network.interface', { interface: 'test', action: 'ifup' });
		req.reply({});
	} }
});
if (!obj) exit(1);
loop.run();
UC
for _ in $(seq 50); do [ ! -S "$d/bus" ] || break; sleep .02; done
ucode "$d/mock.uc" "$d/bus" & server=$!
for _ in $(seq 50); do
	ubus -s "$d/bus" list network.interface.test >/dev/null 2>&1 && break
	sleep .02
done
[ "$(ucode "$d/wait.uc" map test 1 "$d/bus")" = timeout ]
(sleep .2; ubus -s "$d/bus" call network.interface.test ready >/dev/null) & change=$!
[ "$(ucode "$d/wait.uc" map test 2 "$d/bus")" = wake ]
wait "$change"
[ "$(ucode "$d/wait.uc" wan6 test 2 "$d/bus")" = wake ]
echo 'PASS: private ubus timeout, event and already-ready interface'

# No interface creation outside the isolated namespaces.
unshare -n sh -es -- "$helper" <<'NETNS'
ip link add name wan0 type veth peer name wan1
unshare -n sleep 20 & peer=$!
trap 'kill "$peer" 2>/dev/null || true; wait "$peer" 2>/dev/null || true' EXIT
for _ in $(seq 50); do
	[ "$(readlink /proc/self/ns/net)" = "$(readlink /proc/$peer/ns/net)" ] || break
	sleep .02
done
ip link set wan0 up
ip link set wan1 netns "$peer"
nsenter -t "$peer" -n ip link set wan1 up
nsenter -t "$peer" -n ip -6 addr add 2001:db8::2/128 dev wan1 nodad
for addr in 2001:db8::1 2001:db8::2; do
	(sleep .2; ip -6 addr add "$addr/128" dev wan0) & change=$!
	[ "$(ucode "$1" dad "$addr" 5)" = wake ]
	wait "$change"
	state="$(ip -6 addr show dev wan0 to "$addr/128")"
	case "$addr:$state" in
		2001:db8::1:*tentative*) exit 1 ;;
		2001:db8::1:*inet6*|2001:db8::2:*dadfailed*) ;;
		*) exit 1 ;;
	esac
done
echo 'PASS: Netlink wakeup on successful and failed IPv6 DAD'
NETNS
