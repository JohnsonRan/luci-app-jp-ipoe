// Dependency-free checks: node tests/port-forwarding.cjs (requires POSIX sh + awk).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-forward-')).replace(/\\/g, '/');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const stripSources = s => s.replace(/^\. .*$/gm, '');
const library = stripSources(read('root/usr/share/jp-ipoe/config.sh'))
  .replaceAll('/tmp/map-', tmp + '/map-')
  .replaceAll('/sys/kernel/debug/hnat/', tmp + '/hnat/')
  .replaceAll('/var/run/jp-ipoe-hnat-mape', tmp + '/hnat-owner') + '\n' +
  stripSources(read('root/usr/share/jp-ipoe/forward.sh')).replaceAll('/proc/net/', tmp + '/proc/');
const command = stripSources(read('root/usr/libexec/jp-ipoe-forward')).split('\njp_ipoe_config_load\ncase ')[0]
  .replaceAll('/proc/sys/kernel/random/uuid', tmp + '/uuid');
const nft = stripSources(read('root/usr/libexec/jp-ipoe-map-nft')).split('\ncase "$1" in')[0];
const info = stripSources(read('root/usr/libexec/jp-ipoe-info')).split('\ncase "$1" in')[0]
  .replaceAll('/proc/sys/net/netfilter/', tmp + '/netfilter/')
  .replaceAll('/tmp/map-', tmp + '/map-');
let count = 0;

// config_load deliberately replaces current sections, as on OpenWrt. This
// catches callbacks accidentally losing their own fields during nested loads.
const mocks = `
fail() { echo "FAIL: $*" >&2; exit 1; }
append() { local old; eval "old=\\\"\\\${$1-}\\\""; eval "$1=\\\"\\$old\\\${old:+\\\${3:- }}\\$2\\\""; }
list_contains() { local value; eval "value=\\\"\\\${$1-}\\\""; case " $value " in *" $2 "*) return 0;; *) return 1;; esac; }
config_load() { CURRENT_PACKAGE="$1"; eval "CONFIG_SECTIONS=\\\"\\\${DB_@PACKAGE@sections-}\\\""; }
config_get() { local v; eval "v=\\\"\\\${DB_@PACKAGE@$2_$3-\\$4}\\\""; export "$1=$v"; }
config_get_bool() { config_get "$@"; }
config_foreach() { local cb="$1" type="$2" section kind sections="$CONFIG_SECTIONS"; shift 2
 for section in $sections; do config_get kind "$section" TYPE ''; if [ "$kind" = "$type" ]; then "$cb" "$section" "$@"; fi; done; return 0; }
network_get_subnet() { export "$1=192.168.1.1/24"; }
network_get_ipaddr() { export "$1=192.168.1.1"; }
network_get_device() { [ "$2" = lan ] || return 1; export "$1=br-lan"; }
ip() { [ "$1 $2 $3" = '-4 route get' ] || fail "unexpected ip $*"; printf '%s dev br-lan src 192.168.1.1\\n' "$4"; }
network_flush_cache() { :; }
network_is_up() { return 0; }
logger() { :; }
pidof() { return 1; }
json_init() { :; }
json_add_object() { echo object; }
json_add_string() { printf '%s=%s\\n' "$1" "$2"; }
json_add_boolean() { json_add_string "$@"; }
json_add_array() { :; }
json_close_array() { :; }
json_close_object() { echo end; }
json_dump() { :; }
ubus() { case "$*" in *"status"*) echo '{"up":true,"data":{"firewall":[]}}';; *) return 0;; esac; }
ucode() { if [ "$1" = /usr/libexec/jp-ipoe-wait.uc ]; then echo 0; return; fi; [ -z "$MOCK_JSON_FAIL" ] || return 1; node "$TEST_TMP/ucode-mock.cjs" "$@"; }
jsonfilter() {
 [ -z "$MOCK_JSON_FAIL" ] || return 1
 awk -v pat="$2" '
 BEGIN { RS = "" }
 {
  str = $0
  if (str !~ /^[{].*[}]$/) exit 126
  if (pat == "@") exit 0
  if (pat == "@.up") {
   if (str ~ /"up"[ \t]*:[ \t]*(true|1)/) { print "1"; exit 0 }
   if (str ~ /"up"[ \t]*:[ \t]*(false|0)/) { print "0"; exit 0 }
   exit 1
  }
  if (pat == "@.errors[0].code") {
   if (match(str, /"code"[ 	]*:[ 	]*"[^"]+"/)) {
    matched = substr(str, RSTART, RLENGTH)
    sub(/^"code"[ 	]*:[ 	]*"/, "", matched)
    sub(/"$/, "", matched)
    print matched
    exit 0
   }
   exit 1
  }
  if (pat == "@.data.firewall[*].name" || pat == "@.firewall[0].name") {
   count = 0
   while (match(str, /"name"[ \t]*:[ \t]*"([^"]+)"/)) {
    matched = substr(str, RSTART, RLENGTH)
    sub(/^"name"[ \t]*:[ \t]*"/, "", matched)
    sub(/"$/, "", matched)
    print matched
    count++
    str = substr(str, RSTART + RLENGTH)
    if (pat == "@.firewall[0].name") break
   }
   exit (count > 0 ? 0 : 1)
  }
  exit 1
 }'
}
DB_jp_ipoe_sections='config saved other'
DB_jp_ipoe_config_TYPE=jp_ipoe
DB_jp_ipoe_config_dont_snat_to=1000
DB_jp_ipoe_saved_TYPE=forward
DB_jp_ipoe_saved_iface=wan6mape
DB_jp_ipoe_saved_public_ip=203.0.113.1
DB_jp_ipoe_saved_external_port=1001
DB_jp_ipoe_saved_internal_ip=192.168.1.10
DB_jp_ipoe_saved_internal_port=8080
DB_jp_ipoe_saved_proto=tcp
DB_jp_ipoe_other_TYPE=forward
DB_jp_ipoe_other_iface=another
DB_jp_ipoe_other_external_port=1003
DB_firewall_sections='wan lan redirect'
DB_firewall_wan_TYPE=zone
DB_firewall_wan_name=wan
DB_firewall_wan_network='wan wan6 wan6mape'
DB_firewall_lan_TYPE=zone
DB_firewall_lan_name=lan
DB_firewall_lan_network=lan
DB_firewall_redirect_TYPE=redirect
DB_firewall_redirect_src_dport=1002:1003
DB_firewall_redirect_proto=udp
JP_FORWARD_BUSY='tcp 1004
udp 1005'
MAPE_IFACE=wan6mape
`.replaceAll('@PACKAGE@', '${CURRENT_PACKAGE}_');

function run(name, body, extra = '') {
  const r = cp.spawnSync('sh', ['-s'], {
    cwd: root, input: mocks + '\n' + library + '\n' + extra + '\n' + body,
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TEST_TMP: tmp, TEST_REPO: root }
  });
  assert.equal(r.status, 0, `${name}\n${r.stdout}\n${r.stderr}\n${r.error || ''}`);
  count++;
  console.log('PASS', name);
  return r.stdout;
}

async function main() {
try {
  // Execute the JS-compatible runtime inspector verbatim with ucode builtin
  // equivalents. This covers its decisions, not native ucode compilation.
  fs.writeFileSync(tmp + '/ucode-mock.cjs', `
const args = process.argv.slice(2);
if (args[0] !== '-e') process.exit(1);
new Function('ARGV', 'json', 'type', 'filter', 'map', 'length', 'join', 'print', 'exit', args[1])(
 args.slice(2), JSON.parse, v => v == null ? null : Array.isArray(v) ? 'array' : typeof v === 'boolean' ? 'bool' : typeof v,
 (a, fn) => a.filter(fn), (a, fn) => a.map(fn), a => a.length,
 (sep, a) => a.join(sep), s => process.stdout.write(String(s)), n => process.exit(n));
`);
  fs.writeFileSync(tmp + '/uuid', '00000000-0000-0000-0000-000000000001\n');
  fs.mkdirSync(tmp + '/proc');
  fs.mkdirSync(tmp + '/netfilter');
  fs.writeFileSync(tmp + '/netfilter/nf_conntrack_count', '0\n');
  fs.writeFileSync(tmp + '/netfilter/nf_conntrack_max', '30720\n');
  for (const p of ['tcp', 'tcp6', 'udp', 'udp6']) fs.writeFileSync(tmp + '/proc/' + p,
    'sl local_address rem_address st\n' + (p === 'tcp6' ? '0: 00000000000000000000000000000000:1F90 0:0000 0A\n' : ''));

  run('ports: bounds, strict input, noncontiguous ranges, exhaustion', `
for p in 1 8080 65535; do jp_forward_port_valid "$p" || fail "$p"; done
for p in '' 0 65536 01 1.5 -1 '1;id' '1000-1001'; do jp_forward_port_valid "$p" && fail "accepted $p"; done
[ "$(jp_forward_select '1000-1003 2000-2001' '1000 1001:1003' '')" = 2000 ] || fail select
jp_forward_select '1000-1003 2000-2001' '' 1500 && fail gap
jp_forward_select '1000-1001' '1000-1001' '' && fail exhaustion
for bad in '0-2' '3-2' '1-65536' '1;id' '01' '!1000' '1-2-3'; do
 jp_forward_select "$bad" '' '' && fail "accepted $bad"
done
jp_forward_select '1-3' '!2' '' && fail malformed-blocked
exit 0
`);

  run('IPv4: strict syntax and LAN host boundary', `
for ip in 192.168.1.10 203.0.113.1; do jp_forward_ipv4_valid "$ip" || fail "$ip"; done
for ip in '' 1.2.3 1.2.3.256 01.2.3.4 '1.2.3.4;id' 127.0.0.1 224.0.0.1; do jp_forward_ipv4_valid "$ip" && fail "$ip"; done
jp_forward_ipv4_valid '192.168.1.10
192.168.1.11' && fail multiline
jp_forward_lan_valid 192.168.1.10 || fail lan
for ip in 192.168.2.10 192.168.1.0 192.168.1.255 192.168.1.1; do jp_forward_lan_valid "$ip" && fail "$ip"; done
exit 0
`);

  run('IPv4 FIB: direct LAN only; reject gateways, local/foreign/unknown routes and failed inspection', `
ip() { printf '%s\\n' "$ROUTE"; }
ROUTE='192.168.1.10 dev br-lan src 192.168.1.1 uid 0'
jp_forward_lan_valid 192.168.1.10 || fail direct
for ROUTE in '' 'local 192.168.1.10 dev lo' 'broadcast 192.168.1.10 dev br-lan' \
 '192.168.1.10 dev eth0' '192.168.1.10 via 192.168.1.2 dev br-lan' \
 '192.168.1.10 dev br-lan via 192.168.1.2' 'unreachable 192.168.1.10' \
 '192.168.1.11 dev br-lan' '192.168.1.10 src 192.168.1.1'; do
 jp_forward_lan_valid 192.168.1.10 && fail "unsafe route $ROUTE"
done
ip() { return 1; }
jp_forward_lan_valid 192.168.1.10 && fail failed-query
network_get_device() { return 1; }
ip() { fail should-not-query; }
jp_forward_lan_valid 192.168.1.10 && fail missing-device
exit 0
`);

  const stats = run('conntrack diagnostics: complete per-CPU sums preserve zero and large counters', `
conntrack() { [ "$*" = -S ] || fail mutation; printf '%s\\n' \
 'cpu=0 insert_failed=3000000000 drop=2 early_drop=0 found=8' \
 'cpu=1 early_drop=0 drop=3 insert_failed=4000000000'; }
jp_ipoe_info_conntrack
`, info);
  assert.match(stats, /^count=0$/m);
  assert.match(stats, /^max=30720$/m);
  assert.match(stats, /^insert_failed=7000000000$/m);
  assert.match(stats, /^drop=5$/m);
  assert.match(stats, /^early_drop=0$/m);

  run('conntrack diagnostics: empty, partial, malformed and failed dumps remain unavailable', `
conntrack() { printf '%s\\n' "$STATS"; }
for STATS in '' 'error reading stats' 'cpu=0 insert_failed=0 drop=0' \
 'cpu=0 insert_failed=-1 drop=0 early_drop=0' 'cpu=0 insert_failed=1.5 drop=0 early_drop=0' \
 'cpu=0 insert_failed=bad drop=0 early_drop=0' 'cpu=0 insert_failed=0 drop=0 early_drop=0 drop=1' \
 'cpu=0 insert_failed=0 drop=0 early_drop=0
cpu=0 insert_failed=0 drop=0 early_drop=0' \
 'cpu=0 insert_failed=0 drop=0 early_drop=0
cpu=1 drop=0 early_drop=0'; do
 output="$(jp_ipoe_info_conntrack)" || fail unavailable-broke-status
 for key in insert_failed drop early_drop; do
  printf '%s\\n' "$output" | grep -q "^$key=$" || fail "guessed $key from $STATS"
 done
done
for rc in 1 127; do
 conntrack() { echo 'cpu=0 insert_failed=0 drop=0 early_drop=0'; return "$rc"; }
 output="$(jp_ipoe_info_conntrack)" || fail command-failure
 printf '%s\\n' "$output" | grep -q '^insert_failed=$' || fail partial-command-output
done
`, info);

  run('conntrack diagnostics: missing or malformed sysctls do not become zero', `
conntrack() { return 1; }
printf 'invalid\\n' > "$TEST_TMP/netfilter/nf_conntrack_count"
rm "$TEST_TMP/netfilter/nf_conntrack_max"
output="$(jp_ipoe_info_conntrack)" || fail unavailable-broke-status
printf '%s\\n' "$output" | grep -q '^count=$' || fail malformed-count
printf '%s\\n' "$output" | grep -q '^max=$' || fail absent-limit
printf '0\\n' > "$TEST_TMP/netfilter/nf_conntrack_count"
printf '30720\\n' > "$TEST_TMP/netfilter/nf_conntrack_max"
`, info);

  // Rule data: every line is a self-consistent, aligned BMR and no prefix
  // contains another, so lookup order cannot change a result.
  const top48 = s => { const g = s.replace(/::$/, '').split(':'); while (g.length < 3) g.push('0');
    return g.slice(0, 3).reduce((v, x) => v * 65536 + parseInt(x, 16), 0); };
  const v4num = s => s.split('.').reduce((v, x) => v * 256 + Number(x), 0);
  const rules = read('root/usr/share/jp-ipoe/mape-rules').split('\n').filter(l => !/^\s*(?:#|$)/.test(l)).map(l => {
    const f = l.split(' ');
    assert.equal(f.length, 6, l);
    const [p6, l6] = f[0].split('/'), [p4, l4] = f[1].split('/'), [ea, psid, off] = f.slice(2, 5).map(Number);
    const r = { line: l, p6, len: Number(l6), base: top48(p6), p4, l4: Number(l4), ea, psid, off, br: f[5] };
    assert.match(f[0], /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){0,2}::\/\d+$/, l);
    assert.match(f[1], /^(?:\d+\.){3}\d+\/\d+$/, l);
    assert.ok(net.isIPv4(p4), l);
    assert.ok(r.l4 <= 32, l);
    for (const value of f.slice(2, 5)) assert.match(value, /^\d+$/, l);
    assert.ok(r.len >= 16 && r.len <= 48 && r.len + ea <= 64, l);
    assert.equal(r.base % 2 ** (48 - r.len), 0, `unaligned IPv6 ${l}`);
    assert.equal(v4num(p4) % 2 ** (32 - r.l4), 0, `unaligned IPv4 ${l}`);
    assert.equal(psid, ea - (32 - r.l4), `PSID length ${l}`);
    assert.ok(off + psid <= 16, l);
    assert.match(r.br, /^[0-9a-f:]+$/, l);
    assert.ok(net.isIPv6(r.br), l);
    return r;
  });
  assert.ok(rules.length > 400);
  assert.doesNotMatch(info.slice(info.indexOf('jp_ipoe_resolve_params()')), /[\w)]\s*\^\s*[\w(]/,
    'rule lookup must not use awk "^": BusyBox awk without FEATURE_AWK_LIBM rejects it');
  for (const a of rules) for (const b of rules)
    assert.ok(a === b || a.len > b.len || Math.floor(b.base / 2 ** (48 - a.len)) !== a.base / 2 ** (48 - a.len),
      `overlapping rules ${a.line} / ${b.line}`);
  const inside = r => { const v = r.base + Math.floor(2 ** (48 - r.len) * 2 / 3); // exercise the upper half, including odd /32s
    return [Math.floor(v / 2 ** 32), Math.floor(v / 65536) % 65536, v % 65536].map(x => x.toString(16)).join(':') + ':1234::/64'; };
  const sample = rules.filter((r, i) => r.len === 31 || r.len >= 39 || i % 9 === 0);
  const expect = r => [`JP_AUTO_IPADDR='${r.p4}'`, `JP_AUTO_IP4PREFIXLEN='${r.l4}'`, `JP_AUTO_IP6PREFIX='${r.p6}'`,
    `JP_AUTO_IP6PREFIXLEN='${r.len}'`, `JP_AUTO_EALEN='${r.ea}'`, `JP_AUTO_PSIDLEN='${r.psid}'`,
    `JP_AUTO_OFFSET='${r.off}'`, `JP_AUTO_BR='${r.br}'`].join('\n');
  fs.writeFileSync(tmp + '/resolve-expect', sample.map(r => inside(r) + '\n' + expect(r)).join('\n') + '\n');
  fs.writeFileSync(tmp + '/rules-lpm', '# order must not matter\n240b:10::/31 106.72.0.0/15 25 8 4 2404:9200:225:100::64\n' +
    '240b:10:3000::/36 192.0.2.0/24 20 12 4 2001:db8::1\n240b:10:2000::/35 198.51.100.0/24 21 13 3 2001:db8::2\n' +
    '240b:14:3000::/31 106.72.0.0/15 25 8 4 2001:db8::4\n240b:16:1::/32 106.72.0.0/16 24 8 4 2001:db8::5\n' +
    "240b:12::/31 14.8.0.0/15 25 8 4 2404:9200:225:100::64'$(id)'\n" +
    '240b:250::/31 14.10.0.0/15 25 8 4\n2400:4000::/15 10.0.0.0/8 33 0 0 2001:db8::3\n');
  run('MAP rule lookup: longest prefix wins for /31 through /40 OCN, v6plus and IPv6 Option rules', `
JP_IPOE_RULES=root/usr/share/jp-ipoe/mape-rules
while read -r addr; do
 want=''; for i in 1 2 3 4 5 6 7 8; do read -r l; want="$want$l
"; done
 got="$(jp_ipoe_resolve_params "$addr")" || fail "no rule for $addr"
 [ "$got
" = "$want" ] || fail "$addr: $got"
done < "$TEST_TMP/resolve-expect"
got="$(jp_ipoe_resolve_params 240b:10:30::1)"
printf '%s\\n' "$got" | grep -qx "JP_AUTO_IP6PREFIX='240b:10::'" || fail v6plus-prefix
printf '%s\\n' "$got" | grep -qx "JP_AUTO_IPADDR='106.72.0.0'" || fail v6plus-ipv4
got="$(jp_ipoe_resolve_params 2400:4050:4400:1200::/64)"
printf '%s\\n' "$got" | grep -qx "JP_AUTO_IP6PREFIXLEN='35'" || fail ocn-native-rule
printf '%s\\n' "$got" | grep -qx "JP_AUTO_EALEN='21'" || fail ocn-native-ealen
got="$(jp_ipoe_resolve_params 2400:4152:b3ff:ff00::1)"
printf '%s\\n' "$got" | grep -qx "JP_AUTO_IPADDR='118.7.0.0'" || fail ocn-39
got="$(jp_ipoe_resolve_params 2400:4152:f8ff::)"
printf '%s\\n' "$got" | grep -qx "JP_AUTO_IP6PREFIX='2400:4152:f800::'" || fail ocn-40
for addr in 2400:4152:f900:: 2001:db8::1 240c:10:: '' ::; do
 jp_ipoe_resolve_params "$addr" >/dev/null && fail "resolved uncovered $addr"
done
JP_IPOE_RULES="$TEST_TMP/rules-lpm"
jp_ipoe_resolve_params 240b:10:3123::1 | grep -qx "JP_AUTO_BR='2001:db8::1'" || fail longest-prefix
jp_ipoe_resolve_params 240b:10:2000::1 | grep -qx "JP_AUTO_BR='2001:db8::2'" || fail middle-prefix
jp_ipoe_resolve_params 240b:10:4000::1 | grep -qx "JP_AUTO_BR='2404:9200:225:100::64'" || fail shorter-prefix
for addr in 240b:12:: 240b:14:: 240b:16:: 240b:250:: 2400:4000::; do
 jp_ipoe_resolve_params "$addr" >/dev/null && fail "accepted malformed rule for $addr"
done
JP_IPOE_RULES="$TEST_TMP/missing"
jp_ipoe_resolve_params 240b:10::1 && fail missing-file
exit 0
`, info);

  const partialStatus = run('status remains readable when optional conntrack inspection fails', `
network_get_subnet6() { export "$1=2001:db8::/64"; }
uci() { return 1; }
conntrack() { return 1; }
jp_ipoe_info_status wan6 wan6mape 2001:db8::1
`, info);
  assert.match(partialStatus, /^mape_state=up$/m);
  assert.match(partialStatus, /^wan6_ipv6=2001:db8::\/64$/m);
  assert.match(partialStatus, /^insert_failed=$/m);

  for (const [bmr, expected] of [['2', '2000-2015 3000-3015'], ['9', '1000-1015'], ['', '1000-1015']]) {
    fs.writeFileSync(tmp + '/map-wan6mape.rules', 'rule=type=map-e\n' +
      `RULE_1_PORTSETS='1000-1015'\nRULE_2_PORTSETS='2000-2015 3000-3015'\n` +
      (bmr ? `RULE_BMR=${bmr}\n` : ''));
    const status = run('status portsets: BMR ' + (bmr || 'default'), `
uci() { return 1; }
conntrack() { return 1; }
jp_ipoe_info_status wan6 wan6mape ''
`, info);
    assert.match(status, new RegExp('^port_info=' + expected + '$', 'm'));
  }
  fs.unlinkSync(tmp + '/map-wan6mape.rules');

  run('reservation union preserves manual ports and interface scope', `
jp_forward_reserved wan6mape
[ "$JP_FORWARD_RESERVED" = '1000 1001' ] || fail "$JP_FORWARD_RESERVED"
[ "$DB_jp_ipoe_config_dont_snat_to" = 1000 ] || fail changed-manual
jp_forward_reserved another
[ "$JP_FORWARD_RESERVED" = '1000 1003' ] || fail other-interface
jp_forward_reserved wan6mape 203.0.113.2
[ "$JP_FORWARD_RESERVED" = 1000 ] || fail stale-allocation
`);

  run('protocol-aware conflicts, ranges, disabled rules and self exclusion', `
jp_forward_blocked wan6mape tcp ''
[ "$(jp_forward_select '1001-1005' "$JP_FORWARD_BLOCKED" '')" = 1002 ] || fail tcp
jp_forward_blocked wan6mape udp ''
[ "$(jp_forward_select '1001-1005' "$JP_FORWARD_BLOCKED" '')" = 1001 ] || fail udp-share
jp_forward_blocked wan6mape tcpudp ''
jp_forward_select '1001-1005' "$JP_FORWARD_BLOCKED" '' && fail combined
jp_forward_blocked wan6mape tcp saved
jp_forward_select '1001-1005' "$JP_FORWARD_BLOCKED" 1001 >/dev/null || fail self
DB_firewall_redirect_enabled=0
jp_forward_blocked wan6mape udp ''
jp_forward_select '1002-1003' "$JP_FORWARD_BLOCKED" '' >/dev/null || fail disabled
DB_firewall_redirect_enabled=1; DB_firewall_redirect_src_dport=''
jp_forward_blocked wan6mape udp ''
jp_forward_select '1001-1005' "$JP_FORWARD_BLOCKED" '' && fail wildcard
exit 0
`);

  run('kernel snapshot: NAT reply port, original source, IPv6 bindings, failure', `
conntrack() { printf '%s\\n' \
 'tcp 6 100 ESTABLISHED src=192.168.1.20 dst=1.1.1.1 sport=50000 dport=443 src=1.1.1.1 dst=203.0.113.1 sport=443 dport=24080 [ASSURED]' \
 'udp 17 100 src=203.0.113.1 dst=1.1.1.1 sport=24081 dport=53 src=1.1.1.1 dst=203.0.113.1 sport=53 dport=24081' \
 'tcp 6 100 src=1.1.1.1 dst=203.0.113.1 sport=50000 dport=24082 src=192.168.1.10 dst=1.1.1.1 sport=8080 dport=50000'; }
jp_forward_busy 203.0.113.1 || fail snapshot
printf '%s\\n' "$JP_FORWARD_BUSY" | grep -q '^tcp 24080$' || fail reply-port
printf '%s\\n' "$JP_FORWARD_BUSY" | grep -q '^udp 24081$' || fail original-port
printf '%s\\n' "$JP_FORWARD_BUSY" | grep -q '^tcp 8080$' || fail ipv6-bind
printf '%s\\n' "$JP_FORWARD_BUSY" | grep -q '24082' && fail inbound-not-outbound
conntrack() { return 1; }
jp_forward_busy 203.0.113.1 && fail unavailable
pidof() { return 0; }
# Keep inspection healthy so a missing UPnP guard cannot pass via another failure.
conntrack() { return 0; }
jp_forward_busy 203.0.113.1 && fail upnp
exit 0
`);

  const emitted = run('netifd redirects: valid only; incompatible allocation and conflicts suspended', `
jp_forward_busy() { JP_FORWARD_BUSY=''; }
echo VALID
jp_forward_emit wan6mape 203.0.113.1 '1000-1005'
echo WRONG_IP
jp_forward_emit wan6mape 203.0.113.2 '1000-1005'
echo WRONG_PORT
jp_forward_emit wan6mape 203.0.113.1 '2000-2005'
echo WRONG_ROUTE
ip() { echo '192.168.1.10 dev eth0'; }
jp_forward_emit wan6mape 203.0.113.1 '1000-1005'
echo BUSY
ip() { printf '%s dev br-lan\\n' "$4"; }
jp_forward_busy() { JP_FORWARD_BUSY='tcp 1001'; }
jp_forward_emit wan6mape 203.0.113.1 '1000-1005'
echo UNAVAILABLE
jp_forward_busy() { return 1; }
jp_forward_emit wan6mape 203.0.113.1 '1000-1005'
`);
  assert.match(emitted, /name=jp_ipoe_saved/);
  assert.match(emitted, /src=wan\ndest=lan\nsrc_dip=203.0.113.1\nsrc_dport=1001\ndest_ip=192.168.1.10\ndest_port=8080/);
  assert.equal((emitted.match(/type=redirect/g) || []).length, 1);

  const rendered = run('shared render: explicit bounds, stable sections, single-rule scope and empty list', `
json_init() { echo INIT; }
json_add_array() { echo "$1["; }
json_close_array() { echo ']'; }
json_dump() { echo DUMP; }
jp_forward_busy() { :; }
jp_forward_emit_cb() {
 [ "$JP_EMIT_IFACE/$JP_EMIT_PUBLIC/$JP_EMIT_RANGES" = 'wan6mape/203.0.113.1/1000-1005' ] || fail bounds
 echo "$1"
 config_load firewall
}
jp_forward_render wan6mape 203.0.113.1 '1000-1005'
jp_forward_render wan6mape 203.0.113.1 '1000-1005' saved
DB_jp_ipoe_sections=config
jp_forward_busy() { fail unexpected-inspection; }
jp_forward_render wan6mape 203.0.113.1 '1000-1005'
`);
  assert.equal(rendered, 'INIT\nfirewall[\nsaved\nother\n]\nDUMP\nINIT\nfirewall[\nsaved\n]\nDUMP\nINIT\nfirewall[\n]\nDUMP\n');

  const protocol = read('root/lib/netifd/proto/jpipoe.sh')
    .replace(/^\. \/usr\/share\/jp-ipoe\/forward\.sh$/m, '')
    .replaceAll('/tmp/map-', tmp + '/map-');
  const protocolMocks = `
json_get_vars() { local v; for v in "$@"; do case "$v" in
 tunlink) export "$v=wan6";; zone) export "$v=wan";; *) export "$v=";; esac; done; }
mapcalc() { echo 'RULE_BMR=1 RULE_COUNT=1 RULE_1_IPV4ADDR=203.0.113.1 RULE_1_IPV6ADDR=2001:db8::1 RULE_1_BR=2001:db8::2 RULE_1_PD6IFACE=wan6 RULE_1_PORTSETS="1000-1005"'; }
for fn in proto_add_host_dependency proto_init_update proto_add_ipv4_address proto_add_tunnel proto_close_tunnel proto_add_ipv4_route proto_add_data proto_close_data proto_block_restart; do eval "$fn() { :; }"; done
proto_notify_error() { echo "ERROR=$2"; }
proto_send_update() { echo PUBLISHED; }
ubus() { [ "$1 $2 $3" = 'call network add_dynamic' ] || fail "unexpected ubus $*"; echo "ALIAS" $4; }
ip() { case "$*" in
 '-6 addr show to 2001:db8::1/128') echo '    inet6 2001:db8::1/128 scope global';;
 '-4 route get '*) printf '%s dev br-lan src 192.168.1.1\\n' "$4";;
 *) fail "unexpected ip $*";; esac; }
sleep() { echo SLEPT; }
jp_forward_busy() { JP_FORWARD_BUSY=''; }
nft() { cat > "$TEST_TMP/protocol-nft"; echo SNAT_COMMIT; }
jp_ipoe_run_helper() { shift; apply_rules "$@"; }
`;
  const integration = run('full protocol: commit reserved SNAT before dynamic redirect and update', protocolMocks + `
echo SUCCESS
proto_jpipoe_setup wan6mape wan6mape
echo NFT_FAILURE
nft() { cat >/dev/null; return 1; }
proto_jpipoe_setup wan6mape wan6mape
`, nft + '\nINCLUDE_ONLY=1\n' + protocol);
  assert(integration.indexOf('SNAT_COMMIT') < integration.indexOf('type=redirect'));
  assert(integration.indexOf('type=redirect') < integration.indexOf('PUBLISHED'));
  assert.match(integration, /ERROR=INVALID_PORTSETS/);
  assert.equal((integration.match(/PUBLISHED/g) || []).length, 1);
  assert.match(fs.readFileSync(tmp + '/protocol-nft', 'utf8'), /snat ip to 203\.0\.113\.1 : 1002-1005/);
  // The CE alias goes out (its JSON built inside the ubus argument, not on the
  // caller's jshn buffer) before the tunnel is published, and never on a
  // failed setup. A ready address means no DAD wait.
  const alias = 'ALIAS name=wan6mape_ ifname=@wan6 proto=static =2001:db8::1 end';
  assert.equal(integration.split(alias).length - 1, 1, integration);
  assert(integration.indexOf(alias) < integration.indexOf('PUBLISHED'));
  assert.doesNotMatch(integration, /SLEPT/);

  run('CE DAD conflict unwinds only this setup; timeout still publishes', protocolMocks + `
proto_send_update() { PUBLISHED=1; }
proto_notify_error() { ERROR="$1:$2"; }
proto_block_restart() { BLOCKED="$1"; }
ifdown() { DOWN="$1"; }
jp_ipoe_run_helper() {
 case "$1" in
  setup) INSTALLED="$2";;
  teardown) REMOVED="$2";;
  *) fail unexpected-helper;;
 esac
}
jp_ipoe_ce_address_state() { echo "$STATE"; }
STATE=dadfailed
proto_jpipoe_setup wan6mape wan6mape && fail accepted-duplicate
[ "$INSTALLED/$REMOVED/$DOWN" = "wan6mape/wan6mape/wan6mape_" ] || fail missing-cleanup
[ "$ERROR/$BLOCKED" = "wan6mape:CE_DAD_FAILED/wan6mape" ] || fail missing-error
[ -z "$PUBLISHED" ] && [ ! -e "$TEST_TMP/map-wan6mape.rules" ] || fail leaked-state

STATE=tentative; JP_IPOE_CE_DAD_WAIT=1
ERROR=; BLOCKED=; DOWN=; REMOVED=
proto_jpipoe_setup wan6mape wan6mape || fail timeout-rejected
[ "$PUBLISHED" = 1 ] && [ -z "$ERROR$BLOCKED$DOWN$REMOVED" ] || fail timeout-cleanup

PUBLISHED=
ucode() { return 1; }
proto_jpipoe_setup wan6mape wan6mape && fail published-after-listener-failure
[ "$ERROR/$BLOCKED" = "wan6mape:CE_DAD_LISTENER_FAILED/wan6mape" ] || fail listener-error
[ "$REMOVED/$DOWN" = "wan6mape/wan6mape_" ] && [ -z "$PUBLISHED" ] || fail listener-cleanup
REMOVED=; DOWN=
# No helper on a full-IPv4 map; a rejected alias may belong to another setup.
STATE=dadfailed; PUBLISHED=; INSTALLED=
ubus() { return 1; }
mapcalc() { echo 'RULE_BMR=1 RULE_COUNT=1 RULE_1_IPV4ADDR=203.0.113.1 RULE_1_IPV6ADDR=2001:db8::1 RULE_1_BR=2001:db8::2 RULE_1_PD6IFACE=wan6 RULE_1_PORTSETS=""'; }
proto_jpipoe_setup wan6mape wan6mape && fail accepted-duplicate-no-ports
[ -z "$INSTALLED$REMOVED$DOWN$PUBLISHED" ] || fail foreign-cleanup
[ "$ERROR" = "wan6mape:CE_DAD_FAILED" ] || fail missing-full-map-error
exit 0
`, nft + '\nINCLUDE_ONLY=1\n' + protocol);

  run('MAP teardown skips only a confirmed missing CE alias', `
ubus() { [ "$*" = '-S list network.interface.test_' ] || return 1; return "$STATUS"; }
ifdown() { DOWN="$1"; }
jp_ipoe_run_helper() { CLEAN="$*"; }
for STATUS in 4 0 1; do
 DOWN=; CLEAN=
 proto_jpipoe_teardown test
 [ "$CLEAN" = 'teardown test' ] || fail missing-snat-cleanup
 if [ "$STATUS" = 4 ]; then [ -z "$DOWN" ] || fail missing-alias; else [ "$DOWN" = test_ ] || fail skipped-cleanup; fi
done
`, nft + '\nINCLUDE_ONLY=1\n' + protocol);

  run('MAP-E setup switches mtkhnat to MAP-E mode before publishing; a failed switch only warns', protocolMocks + `
jp_ipoe_run_helper() { :; }
DUMP='{"interface":[]}'
ubus() {
 case "$*" in
  'call network.interface dump') echo "$DUMP";;
  '-S list '*) return 4;;
  'call network add_dynamic '*) return 0;;
  *) fail "unexpected ubus $*";;
 esac
}
T="$TEST_TMP/hnat/mape_toggle"
mkdir -p "$TEST_TMP/hnat"; echo 0 > "$T"
proto_send_update() { [ "$(cat "$T")" = 1 ] || fail published-before-hnat-switch; PUBLISHED=1; }
proto_jpipoe_setup wan6mape wan6mape >/dev/null || fail setup
[ "$PUBLISHED" = 1 ] || fail not-published
[ -f "$JP_IPOE_HNAT_OWNED" ] || fail missing-owner
proto_send_update() { PUBLISHED=1; }
DUMP='{"interface":[{"interface":"other","proto":"jpipoe","up":true,"pending":false}]}'
proto_jpipoe_teardown wan6mape || fail first-teardown
[ "$(cat "$T")" = 1 ] && [ -f "$JP_IPOE_HNAT_OWNED" ] || fail disrupted-other-map
proto_jpipoe_teardown other || fail last-teardown
[ "$(cat "$T")" = 0 ] && [ ! -e "$JP_IPOE_HNAT_OWNED" ] || fail last-map-did-not-restore
DUMP='{"interface":[]}'
jp_ipoe_hnat_enable other wan6
jp_ipoe_hnat_enable wan6mape foreign
[ "$(cat "$T")" = 0 ] || fail unmanaged-switch
DUMP='{"interface":[{"interface":"ds","proto":"dslite","up":true,"pending":false}]}'
jp_ipoe_hnat_enable wan6mape wan6
[ "$(cat "$T")" = 0 ] && [ ! -e "$JP_IPOE_HNAT_OWNED" ] || fail disrupted-dslite
DUMP='{"interface":[]}'
echo 1 > "$T"
jp_ipoe_hnat_enable wan6mape wan6
jp_ipoe_hnat_release
[ "$(cat "$T")" = 1 ] && [ ! -e "$JP_IPOE_HNAT_OWNED" ] || fail took-over-preset
: > "$T" # vendor seq_read reports the mode only to the kernel log
jp_ipoe_hnat_enable wan6mape wan6
DUMP='{}'
jp_ipoe_hnat_release
[ "$(cat "$T")" = 1 ] && [ -f "$JP_IPOE_HNAT_OWNED" ] || fail reset-on-unknown-state
DUMP='{"interface":[{"interface":"other","proto":"jpipoe","up":false,"pending":true}]}'
jp_ipoe_hnat_release
[ "$(cat "$T")" = 1 ] || fail reset-while-pending
DUMP='{"interface":[]}'
rm "$T"; mkdir "$T"
jp_ipoe_hnat_release
[ -f "$JP_IPOE_HNAT_OWNED" ] || fail lost-owner-on-reset-failure
rmdir "$T"; echo 1 > "$T"
jp_ipoe_hnat_release
[ "$(cat "$T")" = 0 ] && [ ! -e "$JP_IPOE_HNAT_OWNED" ] || fail ignored-retry
DUMP='{"interface":[]}'
rm -f "$T"; PUBLISHED=
proto_jpipoe_setup wan6mape wan6mape >/dev/null || fail setup-without-hnat
[ "$PUBLISHED" = 1 ] && [ ! -e "$T" ] || fail created-hnat-switch
mkdir "$T"; PUBLISHED=
proto_jpipoe_setup wan6mape wan6mape >/dev/null 2>"$TEST_TMP/hnat-warn" || fail hnat-failure-fatal
[ "$PUBLISHED" = 1 ] || fail hnat-failure-blocked-publish
warn="$(cat "$TEST_TMP/hnat-warn")"
case "$warn" in *'Cannot switch MediaTek HNAT'*) ;; *) fail "silent hnat failure: $warn";; esac
[ ! -e "$JP_IPOE_HNAT_OWNED" ] || fail claimed-failed-switch
rmdir "$T"; echo 1 > "$T"; : > "$JP_IPOE_HNAT_OWNED"
# Another jpipoe tunnel keeps MAP-E mode; DS-Lite does not.
DUMP='{"interface":[{"interface":"second","proto":"jpipoe","up":true,"pending":false}]}'
jp_ipoe_hnat_release wan6mape
[ "$(cat "$T")" = 1 ] && [ -f "$JP_IPOE_HNAT_OWNED" ] || fail disrupted-jpipoe-peer
DUMP='{"interface":[{"interface":"ds","proto":"dslite","up":true,"pending":false}]}'
jp_ipoe_hnat_release wan6mape
[ "$(cat "$T")" = 0 ] && [ ! -e "$JP_IPOE_HNAT_OWNED" ] || fail kept-mode-for-dslite
exit 0
`, nft + '\nINCLUDE_ONLY=1\n' + protocol);

  run('CE address state parsing and DAD wait bound', `
ip() { [ "$*" = '-6 addr show to 2001:db8::1/128' ] || return 1; [ -z "$IP_OUT" ] || printf '%s\\n' "$IP_OUT"; }
head='2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP'
IP_OUT=''
[ "$(jp_ipoe_ce_address_state 2001:db8::1)" = missing ] || fail missing
IP_OUT="$head
    inet6 2001:db8::1/128 scope global tentative
       valid_lft forever preferred_lft forever"
[ "$(jp_ipoe_ce_address_state 2001:db8::1)" = tentative ] || fail tentative
IP_OUT="$head
    inet6 2001:db8::1/128 scope global dadfailed tentative"
[ "$(jp_ipoe_ce_address_state 2001:db8::1)" = dadfailed ] || fail dadfailed
IP_OUT="$head
    inet6 2001:db8::1/128 scope global
       valid_lft forever preferred_lft forever"
[ "$(jp_ipoe_ce_address_state 2001:db8::1)" = ready ] || fail ready

sleep() { SLEEPS=$((SLEEPS + 1)); }
jp_ipoe_ce_address_state() { case "$SLEEPS" in 0) echo missing;; 1|2) echo tentative;; *) echo ready;; esac; }
SLEEPS=0
jp_ipoe_wait_ce_address 2001:db8::1 > "$TEST_TMP/ce-wait" || fail not-ready
[ "$SLEEPS" = 3 ] && [ ! -s "$TEST_TMP/ce-wait" ] || fail "ready after $SLEEPS sleeps"
jp_ipoe_ce_address_state() { echo dadfailed; }
SLEEPS=0
jp_ipoe_wait_ce_address 2001:db8::1 > "$TEST_TMP/ce-wait"
[ "$?" = 2 ] || fail dadfailed-status
[ "$SLEEPS" = 0 ] || fail "waited on dadfailed $SLEEPS"
grep -q 'failed DAD; refusing to publish' "$TEST_TMP/ce-wait" || fail dadfailed-message
jp_ipoe_ce_address_state() { echo tentative; }
JP_IPOE_CE_DAD_WAIT=3; SLEEPS=0
jp_ipoe_wait_ce_address 2001:db8::1 > "$TEST_TMP/ce-wait" && fail timeout-ready
[ "$SLEEPS" = 3 ] || fail "timeout after $SLEEPS sleeps"
grep -q 'is tentative after 3s; publishing MAP-E anyway' "$TEST_TMP/ce-wait" || fail timeout-message
exit 0
`, nft + '\nINCLUDE_ONLY=1\n' + protocol);

  const batch = run('SNAT excludes manual and managed ports, keeps all other ranges, atomic replace', `
nft() { [ "$1" = '-f' ] || fail "non-atomic $*"; cat; }
apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' || fail apply
`, nft);
  assert.match(batch, /add table inet jpipoe_wan6mape\ndelete table inet jpipoe_wan6mape\nadd table inet jpipoe_wan6mape/);
  // One slot per port (2 + 2), interleaved.
  assert.match(batch, /numgen inc mod 4 vmap \{ 0 : jump pool_0, 1 : jump pool_1, 2 : jump pool_0, 3 : jump pool_1 \}/);
  assert.equal((batch.match(/snat ip to 203\.0\.113\.1 : 1002-1003/g) || []).length, 3);
  assert.equal((batch.match(/snat ip to 203\.0\.113\.1 : 2000-2001/g) || []).length, 3);
  assert.doesNotMatch(batch, / : 100[01](?:,| |\n)/);
  assert.doesNotMatch(batch, /jhash|snat ip to [^\n]+ : (?:tcp|udp) sport/);

  run('SNAT rejects incomplete rotations before submitting any nft transaction', `
nft() { touch "$TEST_TMP/nft-called"; cat >/dev/null; }
sort() { head -n 1; return 1; }
apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' && fail truncated
# Also reject a short stream with a successful exit, not just a failed sort.
sort() { head -n 1; }
apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' && fail short
[ ! -e "$TEST_TMP/nft-called" ] || fail "submitted a sparse vmap"
exit 0
`, nft);

  run('SNAT grouping splits reservations, normalizes overlaps, handles singleton and bounds', `
DONT_SNAT_TO='1001 1003'
build_ranges '2000 1000-1005 1004-1005' || fail group
[ "$(echo $RANGES)" = '1000-1000 1002-1002 1004-1005 2000-2000' ] || fail "$RANGES"
[ "$RANGECOUNT" = 4 ] || fail count
DONT_SNAT_TO=''
build_ranges '65534-65535 1 2' || fail bounds
[ "$(echo $RANGES)" = '1-2 65534-65535' ] || fail "$RANGES"
DONT_SNAT_TO='1 2'
build_ranges '1-2' && fail empty
exit 0
`, nft);

  // Forwards on 1248/1249/1251/1253 cut a 16-port run into 1 + 1 + 10 ports.
  // An even rotation sent as many flows to each one-port pool as to a 16-port
  // one; those collided and were dropped (conntrack insert_failed).
  run('SNAT pool rotation is weighted by port count and interleaved', `
DONT_SNAT_TO='1248 1249 1251 1253'
build_ranges '1248-1263 2272-2287' || fail build
[ "$(echo $RANGES)" = '1250-1250 1252-1252 1254-1263 2272-2287' ] || fail "$RANGES"
[ "$RANGECOUNT" = 4 ] && [ "$RANGETOTAL" = 28 ] || fail "count $RANGECOUNT total $RANGETOTAL"
echo "$RANGEMAP" | tr ',' '\\n' | awk '
 $2 != ":" || $3 != "jump" || $1 != NR - 1 { print "bad slot " NR ": " $0; bad = 1 }
 { n[$4]++; run = ($4 == last) ? run + 1 : 1; if (run > maxrun) maxrun = run; last = $4 }
 END {
  if (NR != 28 || n["pool_0"] != 1 || n["pool_1"] != 1 || n["pool_2"] != 10 || n["pool_3"] != 16) { print "weights", NR, n["pool_0"], n["pool_1"], n["pool_2"], n["pool_3"]; bad = 1 }
  if (maxrun > 2) { print "run " maxrun; bad = 1 }
  exit bad
 }' || fail weighting
DONT_SNAT_TO=''
build_ranges '100-115 200-215 300-315' || fail even
echo "$RANGEMAP" | tr ',' '\\n' | awk '{ run = ($4 == last) ? run + 1 : 1; if (run > 1) exit 1; last = $4 }' || fail adjacent-equal-pools
exit 0
`, nft);

  run('SNAT exhaustion and nft failure propagate without a separate delete command', `
nft() { [ "$1" = '-f' ] || fail non-atomic; cat >/dev/null; return 1; }
apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1001' && fail empty
apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' && fail nft-error
exit 0
`, nft);

  const cliMocks = command + `
uci() { printf '%s\\n' "$*" >> "$TEST_TMP/uci-log"; [ "$1" != add ] || echo created;
 case "$*" in '-q get network.wan6mape.proto') echo jpipoe;; esac; return 0; }
jp_forward_runtime() { JP_PUBLIC=203.0.113.1; JP_RANGES='1000-1005'; JP_LINK=map-wan6mape; }
jp_forward_busy() { JP_FORWARD_BUSY='tcp 1004'; }
jp_forward_refresh_snat() { echo snat >> "$TEST_TMP/uci-log"; }
jp_forward_render() { echo ready; }
jp_forward_contains() { [ "$1" = ready ]; }
jp_forward_publish() { case "$2" in
 '{"firewall":[]}') echo "withdraw:$1" >> "$TEST_TMP/uci-log"; JP_ACTIVE='';;
 *) echo "publish:$1" >> "$TEST_TMP/uci-log"; JP_ACTIVE="jp_ipoe_$1";; esac; }
jp_forward_active() { :; }
ifdown() { fail unexpected-ifdown; }
ifup() { fail unexpected-ifup; }
`;
  fs.writeFileSync(tmp + '/uci-log', '');
  const added = run('add: automatic selection and persisted scoped rule', `jp_forward_add tcp 192.168.1.10 8080 '' || fail add`, cliMocks);
  assert.match(added, /external_port=1002/);
  let log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.match(log, /set jp_ipoe.created.public_ip=203.0.113.1/);
  assert.match(log, /set jp_ipoe.created.external_port=1002/);
  assert.doesNotMatch(log, /set .*dont_snat_to|set firewall/);
  assert(log.indexOf('snat') < log.indexOf('publish:created'), 'reserve before publish');

  fs.writeFileSync(tmp + '/uci-log', '');
  run('add: apply race rolls back only new rule', `
jp_forward_active() { JP_ACTIVE=''; }
jp_forward_add tcp 192.168.1.10 8080 '' && fail race
exit 0
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.match(log, /-q delete jp_ipoe.created/);
  assert.equal((log.match(/snat/g) || []).length, 2);
  assert(log.indexOf('withdraw:created') < log.indexOf('-q delete jp_ipoe.created'));
  assert(log.indexOf('-q delete jp_ipoe.created') < log.lastIndexOf('snat'));
  assert.doesNotMatch(log, /delete jp_ipoe.saved|dont_snat_to=/);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('add: pending changes, last SNAT port, invalid destination rejected before mutation', `
jp_forward_add icmp 192.168.1.10 80 '' && fail proto
jp_forward_add tcp 192.168.2.10 80 '' && fail address
ip() { echo '192.168.1.10 via 192.168.1.2 dev br-lan'; }
jp_forward_add tcp 192.168.1.10 80 '' && fail indirect-route
ip() { printf '%s dev br-lan\\n' "$4"; }
jp_forward_add tcp 192.168.1.10 80 '1000;id' && fail injection
jp_forward_runtime() { JP_PUBLIC=203.0.113.1; JP_RANGES='1000-1002'; }
jp_forward_add tcp 192.168.1.10 80 1002 && fail last-port
uci() { [ "$1" != changes ] || echo pending; }
jp_forward_add tcp 192.168.1.10 80 '' && fail pending
exit 0
`, cliMocks);
  assert.doesNotMatch(fs.readFileSync(tmp + '/uci-log', 'utf8'), /^add /m);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('remove: refuses unsafe IDs; failed withdrawal keeps rule and reservation', `
jp_forward_remove config && fail config
jp_forward_remove 'saved;id' && fail injection
jp_forward_publish() { return 1; }
jp_forward_remove saved && fail publish
exit 0
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.doesNotMatch(log, /delete jp_ipoe.saved|snat/);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('remove: unknown interface state fails closed and retains saved rule', `
ubus() { return 1; }
jp_forward_remove saved && fail ubus-error
ubus() { echo 'bad json'; }
jp_forward_remove saved && fail malformed-json
MOCK_JSON_FAIL=1
ubus() { echo '{"up":true}'; }
jp_forward_remove saved && fail jsonfilter-error
MOCK_JSON_FAIL=''
exit 0
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.doesNotMatch(log, /delete jp_ipoe.saved|snat/);

  run('remove: stale UCI cannot bypass runtime evidence or hide cleanup failures', `
jp_forward_clean_config() { :; }
uci() { [ "$1" = -q ] && return 1; fail mutation-without-runtime; }
ubus() { return 1; }
jp_forward_remove saved && fail absent-config-bypass
uci() { [ "$1" = -q ] && { echo static; return 0; }; fail mutation-without-runtime; }
jp_forward_remove saved && fail changed-config-bypass
ubus() { echo '{"up":false,"data":{"firewall":[]}}'; }
jp_forward_active() { JP_ACTIVE=''; }
for failed in delete commit; do
 uci() { [ "$1" != "$failed" ]; }
 jp_forward_remove saved && fail "hidden $failed failure"
done
exit 0
`, command);

  run('remove: absent netifd object allows cleanup only when netifd is alive and confirms NOT_FOUND', `
jp_forward_clean_config() { :; }
# netifd itself down: both network.interface and the target return 4 -> fail closed.
ubus() { return 4; }
uci() { [ "$1" = -q ] && return 1; fail mutation-when-netifd-down; }
jp_forward_remove saved && fail netifd-down-bypass
# Live netifd confirming NOT_FOUND for the MAP object -> delete and commit.
ubus() {
 case "$*" in
  '-S list network.interface') return 0 ;;
  'call network.interface.wan6mape status'|'-S list network.interface.wan6mape') return 4 ;;
  *) fail "unexpected ubus $*" ;;
 esac
}
STEPS=''
uci() { STEPS="$STEPS $1:$2"; return 0; }
jp_forward_remove saved || fail not-found-remove
[ "$STEPS" = ' delete:jp_ipoe.saved commit:jp_ipoe' ] || fail "unexpected uci $STEPS"
for failed in delete commit; do
 uci() { [ "$1" != "$failed" ]; }
 jp_forward_remove saved && fail "hidden $failed failure on not-found"
done
# Wrong argument counts emit ERROR: lines.
jp_forward_add tcp 192.168.1.10 2> "$TEST_TMP/arg-err" && fail short-add
grep -q '^ERROR:' "$TEST_TMP/arg-err" || fail missing-add-error
jp_forward_add tcp 192.168.1.10 80 1000 extra 2> "$TEST_TMP/arg-err" && fail long-add
grep -q '^ERROR:' "$TEST_TMP/arg-err" || fail missing-long-add-error
jp_forward6_add tcp 2001:db8::10 2> "$TEST_TMP/arg-err" && fail short-add6
grep -q '^ERROR:' "$TEST_TMP/arg-err" || fail missing-add6-error
exit 0
`, command);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('remove: genuine down interface confirms absence before deleting saved rule', `
ubus() { echo '{"up":false,"data":{"firewall":[{"name":"jp_ipoe_saved"}]}}'; }
jp_forward_active() { JP_ACTIVE="jp_ipoe_saved"; }
jp_forward_remove saved && fail unconfirmed-down
ubus() { echo '{"up":false,"data":{"firewall":[]}}'; }
jp_forward_active() { JP_ACTIVE=""; }
jp_forward_remove saved || fail genuine-down-remove
exit 0
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.match(log, /delete jp_ipoe.saved/);
  assert.match(log, /commit jp_ipoe/);
  assert.doesNotMatch(log, /snat|withdraw:/);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('remove: withdraw before deleting config and releasing reservation', `
jp_forward_remove saved || fail remove
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert(log.indexOf('withdraw:saved') < log.indexOf('delete jp_ipoe.saved'));
  assert(log.indexOf('commit jp_ipoe') < log.indexOf('snat'));

  run('active forwards: fail closed on ubus error and malformed JSON, extract active rules', `
MAPE_IFACE=wan6mape
ubus() { return 1; }
jp_forward_active && fail ubus-fail
ubus() { echo 'bad json'; }
jp_forward_active && fail malformed-json
ubus() { echo '{}'; }
jp_forward_active && fail incomplete-status
for STATUS_JSON in '{"up":true}' '{"up":true,"data":null}'; do
 ubus() { printf '%s' "$STATUS_JSON"; }
 jp_forward_active && fail malformed-runtime-data
done
MOCK_JSON_FAIL=1
ubus() { echo '{"up":true}'; }
jp_forward_active && fail jsonfilter-fail
MOCK_JSON_FAIL=''
ubus() { echo '{"up":false,"data":{"firewall":[]}}'; }
jp_forward_active || fail genuine-down
[ "$JP_ACTIVE" = "" ] || fail "expected empty active, got $JP_ACTIVE"
ubus() { echo '{"up":false,"data":{}}'; }
jp_forward_active || fail absent-firewall-key
[ "$JP_ACTIVE" = "" ] || fail missing-key-not-empty
ubus() { echo '{"up":true,"data":{"firewall":[{"name":"jp_ipoe_saved"},{"name":"jp_ipoe_other"}]}}'; }
jp_forward_active || fail active-rules
list_contains JP_ACTIVE "jp_ipoe_saved" || fail missing-saved
list_contains JP_ACTIVE "jp_ipoe_other" || fail missing-other
list_contains JP_ACTIVE "jp_ipoe_missing" && fail unexpected-missing
exit 0
`, command);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('add: unconfirmed rollback keeps saved rule without reconnecting', `
jp_forward_publish() { return 1; }
jp_forward_add tcp 192.168.1.10 8080 '' && fail publish
exit 0
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.doesNotMatch(log, /delete jp_ipoe.created/);
  assert.equal((log.match(/snat/g) || []).length, 1);
  assert.doesNotMatch(command, /\b(?:ifdown|ifup)\b|conntrack\s+-(?:D|F)\b/);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('add: failed active inspection during rollback retains saved rule and reservation', `
jp_forward_publish() {
 case "$2" in
  '{"firewall":[]}') echo "withdraw:$1" >> "$TEST_TMP/uci-log";;
  *) echo "publish:$1" >> "$TEST_TMP/uci-log";;
 esac
}
jp_forward_active() { return 1; }
jp_forward_add tcp 192.168.1.10 8080 '' && fail unconfirmed-rollback
exit 0
`, cliMocks);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.doesNotMatch(log, /delete jp_ipoe.created/);
  assert.equal((log.match(/snat/g) || []).length, 1);

  run('release: cleanup failure stops later steps and propagates SNAT failure', `
for failed in delete commit snat; do
 steps=''
 uci() { [ "$1" != -q ] || shift; steps="$steps $1"; [ "$1" != "$failed" ]; }
 jp_forward_refresh_snat() { steps="$steps snat"; [ "$failed" != snat ]; }
 jp_forward_release saved && fail unexpected-success
 case "$failed:$steps" in
  'delete: delete'|'commit: delete commit'|'snat: delete commit snat') ;;
  *) fail "unexpected cleanup order $failed:$steps" ;;
 esac
done
`, command);

  const setup = stripSources(read('root/usr/sbin/jp-ipoe-setup')).split('# Entry point')[0]
    .replaceAll('/var/run/jp-ipoe-netifd', tmp + '/jp-ipoe-netifd');
  run('event wakeups recheck WAN6, MAP errors and DAD; polling uses only the remaining budget', `
sleep() { SLEPT=$((SLEPT + $1)); }
jp_ipoe_wait_event() {
 [ "$1 $2 $3" = "$EXPECT" ] || fail "wrong wait: $*"
 CALLS=$((CALLS + 1)); JP_IPOE_WAITED="$USED"
}
network_get_subnet6() { [ "$CALLS" = 1 ] || return 1; export "$1=2001:db8::1/64"; }
SLEPT=0; CALLS=0; USED=1; EXPECT='wan6 access6 10'
wait_for_ipv6 access6 10 >/dev/null || fail wan6-not-ready
[ "$CALLS/$SLEPT" = 1/0 ] || fail wan6-extra-poll
network_is_up() { [ "$SLEPT" -ge 1 ]; }
ubus() { echo '{}'; }
CALLS=0; USED=2; MAPE_UP_WAIT_TIMEOUT=3; EXPECT='map ip4map 3'
wait_for_mape_up ip4map || fail map-not-rechecked
[ "$CALLS/$SLEPT" = 1/1 ] || fail map-budget
network_is_up() { return 1; }
ubus() { if [ "$CALLS" = 1 ]; then echo '{"errors":[{"code":"CE_DAD_FAILED"}]}'; else echo '{}'; fi; }
SLEPT=0; CALLS=0; USED=3
wait_for_mape_up ip4map 2>"$TEST_TMP/wake-err" && fail map-error-ignored
grep -q 'CE_DAD_FAILED' "$TEST_TMP/wake-err" || fail lost-map-error
[ "$CALLS/$SLEPT" = 1/0 ] || fail doubled-timeout
jp_ipoe_ce_address_state() { if [ "$CALLS" = 1 ]; then echo "$AFTER"; else echo tentative; fi; }
JP_IPOE_CE_DAD_WAIT=5; EXPECT='dad 2001:db8::1 5'
CALLS=0; USED=2; AFTER=dadfailed
jp_ipoe_wait_ce_address 2001:db8::1 >/dev/null
[ "$?" = 2 ] && [ "$CALLS/$SLEPT" = 1/0 ] || fail lost-dad-failure
CALLS=0; AFTER=tentative
jp_ipoe_wait_ce_address 2001:db8::1 >/dev/null && fail spurious-wake
[ "$CALLS/$SLEPT" = 1/3 ] || fail "DAD budget $CALLS/$SLEPT"
exit 0
`, setup + '\nINCLUDE_ONLY=1\n' + protocol);

  const deps = read('Makefile').match(/^LUCI_DEPENDS:=(.*)$/m)[1].trim().split(/\s+/);
  for (const dep of ['ucode', 'ucode-mod-uloop', 'ucode-mod-ubus', 'ucode-mod-rtnl'])
    assert(deps.includes('+' + dep), 'missing required event dependency: ' + dep);
  run('event helper errors are not converted to timeouts or silent polling', `
ucode() { return 1; }
sleep() { fail unexpected-poll; }
network_get_subnet6() { return 1; }
network_is_up() { return 1; }
ubus() { echo '{}'; }
wait_for_ipv6 access6 5 2>"$TEST_TMP/listener-err" && fail accepted-wan6
grep -q 'WAN6 event listener failed' "$TEST_TMP/listener-err" || fail missing-wan6-error
wait_for_mape_up map6 2>"$TEST_TMP/listener-err" && fail accepted-map
grep -q 'MAP-E event listener failed' "$TEST_TMP/listener-err" || fail missing-map-error
ucode() { echo invalid; }
jp_ipoe_wait_event dad ::1 5 && fail invalid-response
exit 0
`, setup);

  const hotplug = read('root/etc/hotplug.d/iface/95-jp-ipoe')
    .replaceAll('/var/run/jp-ipoe-netifd', tmp + '/jp-ipoe-netifd')
    .replace('/usr/sbin/jp-ipoe-setup', 'setup_mock');
  run('WAN6 hotplug: cold boot, unrelated interfaces and non-address updates stay idle', `
setup_mock() { echo "$*" >> "$TEST_TMP/hotplug-log"; }
event() {
 ACTION="$1"; INTERFACE="$2"; IFUPDATE_ADDRESSES="$3"; IFUPDATE_PREFIXES="$4"
 ${hotplug}
}
: > "$TEST_TMP/hotplug-log"
rm -f "$NETIFD_STATE"
event ifup access6
echo 'access6 ip4map 123:34' > "$NETIFD_STATE"
event ifup lan
event ifdown access6
event ifupdate access6 0
wait
[ ! -s "$TEST_TMP/hotplug-log" ] || fail unexpected-event
event ifup access6; wait
event ifupdate access6 1; wait
event ifupdate access6 0 1; wait
[ "$(grep -cx 'resume_mape access6' "$TEST_TMP/hotplug-log")" = 3 ] || fail missing-event
rm -f "$NETIFD_STATE"
`, setup);

  run('network restart: restore only a verified, idle MAP on a new netifd instance, once', `
INSTANCE=123:34; UP=0; WAIT=0; ENABLED=1; PROFILE=1; OWNED=1; AUTO_START=0; AUTO=0
IDLE="$(printf 'jpipoe\\nfalse\\nfalse\\nfalse')"; STATE="$IDLE"
netifd_instance() { echo "$INSTANCE"; }
jp_ipoe_config_load() { JP_IPOE_ENABLED="$ENABLED"; WAN6_IFACE=access6; MAPE_IFACE=ip4map; }
validate_config() { [ "$OWNED" = 1 ]; }
wan6_profile_matches() { [ "$PROFILE" = 1 ]; }
uci() {
 case "$*" in
  'changes '*) echo "$CHANGES";;
  '-q get network.ip4map.auto') echo "$AUTO_START";;
  *) fail "unexpected UCI: $*";;
 esac
}
ubus() {
 case "$*" in
  'call network.interface.ip4map status') echo status;;
  'call network.interface.ip4map up') UP=$((UP + 1)); [ "$REFUSE" != 1 ];;
  *) fail "unexpected ubus: $*";;
 esac
}
jsonfilter() {
 read -r data; [ "$data" = status ] || return 1
 case "$2" in
  '@.proto') echo "$STATE";;
  '@.errors[0]') echo "$ERROR";;
  *) fail unexpected-jsonfilter;;
 esac
}
boot_address_prefix() { echo 2001:db8:1:0::/64; }
boot_prefix_matches() { [ "$1" = 2001:db8:1:0::/64 ] && [ "$STALE" != 1 ]; }
wait_for_mape_up() { WAIT=$((WAIT + 1)); [ "$1" = ip4map ] && [ "$DAD_FAILED" != 1 ]; }
ifup() { fail must-not-cycle-interfaces; }
ifdown() { fail must-not-cycle-interfaces; }
jp_ipoe_config_load
cmd_resume_mape access6 || fail cold-boot
record_netifd || fail record
cmd_resume_mape access6 || fail same-instance
INSTANCE=123:56
cmd_resume_mape lan
ENABLED=0; cmd_resume_mape access6; ENABLED=1
PROFILE=0; cmd_resume_mape access6; PROFILE=1
OWNED=0; cmd_resume_mape access6; OWNED=1
AUTO_START=1; cmd_resume_mape access6; AUTO_START=0
CHANGES=pending; cmd_resume_mape access6; CHANGES=
ERROR=CE_DAD_FAILED; cmd_resume_mape access6; ERROR=
for STATE in '' "$(printf 'jpipoe\\ntrue\\nfalse\\nfalse')" "$(printf 'jpipoe\\nfalse\\ntrue\\nfalse')" "$(printf 'jpipoe\\nfalse\\nfalse\\ntrue')"; do cmd_resume_mape access6; done
STATE="$IDLE"
STALE=1; cmd_resume_mape access6 && fail stale-prefix; STALE=0
[ "$UP/$WAIT" = 0/0 ] || fail early-recovery
cmd_resume_mape access6 || fail recovery
cmd_resume_mape access6 || fail duplicate
[ "$UP/$WAIT" = 1/1 ] || fail duplicate-or-missing
INSTANCE=124:89; DAD_FAILED=1
cmd_resume_mape access6 && fail ignored-dad
cmd_resume_mape access6 || fail retry
[ "$UP/$WAIT" = 2/2 ] || fail retry-loop
INSTANCE=125:96; REFUSE=1
cmd_resume_mape access6 && fail ignored-ubus
[ "$UP/$WAIT" = 3/2 ] || fail waited-after-refusal
stop_managed_interfaces() { [ ! -f "$NETIFD_STATE" ] || fail armed-on-stop; }
remove_managed_config() { :; }; remove_udp_split() { :; }; remove_managed_includes() { :; }
remove_tcp_liberal() { :; }; remove_managed_wan6_state() { :; }
teardown_managed_ipoe || fail stop
INSTANCE=126:99; cmd_resume_mape access6
[ "$UP" = 3 ] || fail resurrected-after-stop
exit 0
`, setup);

  run('resume_mape_needed: skips global lock on routine renewals and active setup', `
NETIFD_STATE="$TEST_TMP/resume-precheck"
INSTANCE=123:34; ENABLED=1; AUTO=0; LIVE=2001:db8:1:0::/64; SAVED=2001:db8:1::/64; MATCH=1
netifd_instance() { echo "$INSTANCE"; }
jp_ipoe_config_load() { JP_IPOE_ENABLED="$ENABLED"; WAN6_IFACE=access6; MAPE_IFACE=ip4map; }
boot_address_prefix() { [ -n "$LIVE" ] && echo "$LIVE"; }
boot_prefix_matches() { [ "$MATCH" = 1 ]; }
uci() { [ "$*" = '-q get network.access6.ip6prefix' ] && [ -n "$SAVED" ] && echo "$SAVED"; }
rm -f "$NETIFD_STATE"
resume_mape_needed access6 && fail missing-state
echo 'access6 ip4map 123:34' > "$NETIFD_STATE"
resume_mape_needed lan && fail wrong-iface
resume_mape_needed access6 && fail same-instance-manual
AUTO=1
resume_mape_needed access6 && fail same-instance-matching-prefix
MATCH=0
resume_mape_needed access6 && fail same-instance-same-saved-prefix
SAVED=''
resume_mape_needed access6 && fail missing-saved-prefix-during-setup
SAVED=2001:db8:2::/64
resume_mape_needed access6 || fail auto-prefix-changed
SAVED=2001:db8:1::/64; MATCH=1; AUTO=0; INSTANCE=123:99
resume_mape_needed access6 || fail new-netifd-instance
ENABLED=0
resume_mape_needed access6 && fail disabled-boot
rm -f "$NETIFD_STATE"
exit 0
`, setup);


  fs.writeFileSync(tmp + '/auto-info', stripSources(read('root/usr/libexec/jp-ipoe-info')));
  run('Auto renumber: resolve live /64, commit WAN6 + MAP once and verify before up', `
JP_IPOE_INFO_HELPER="$TEST_TMP/auto-info"
export JP_IPOE_RULES=root/usr/share/jp-ipoe/mape-rules
NETIFD_STATE="$TEST_TMP/renumber"
WAN6_RECOVERY_WAIT_TIMEOUT=2
INSTANCE=123:12
LIVE=240b:10:30:0::/64; SAVED=240b:10:20:0::/64
UP_STATE="$(printf 'jpipoe\\ntrue\\nfalse\\ntrue')"
IDLE="$(printf 'jpipoe\\nfalse\\nfalse\\nfalse')"
STATE="$UP_STATE"; MODE=1; ORDER=''
netifd_instance() { echo "$INSTANCE"; }
jp_ipoe_config_load() { JP_IPOE_ENABLED=1; WAN6_IFACE=access6; MAPE_IFACE=ip4map; AUTO="$MODE"; }
validate_config() { :; }; wan6_profile_matches() { :; }
uci() {
 case "$*" in
  'changes '*) echo "$PENDING";;
  '-q get network.ip4map.auto') echo 0;;
  '-q get network.access6.ip6prefix') echo "$SAVED";;
  *) fail "unscoped change: $*";;
 esac
}
stage_uci() {
 local stage_dir="$1"; shift
 [ -d "$stage_dir" ] || fail missing-stage
 case "$*" in
  '-q get network.ip4map') echo interface;;
  '-q get '*) return 1;;
  'set network.ip4map.mtu='*) [ "$BREAK_WRITE" != 1 ] || return 1; echo "$*" >> "$stage_dir/changes";;
  'set network.ip4map.'*|'set network.access6.ip6prefix='*) echo "$*" >> "$stage_dir/changes";;
  'commit network') cp "$stage_dir/changes" "$TEST_TMP/committed"; echo commit >> "$TEST_TMP/commits";;
  *) fail "foreign write: $*";;
 esac
}
boot_address_prefix() { echo "$LIVE"; }
boot_prefix_matches() { [ "$1" = "$SAVED" ] && [ "$NOT_READY" != 1 ]; }
ubus() {
 case "$*" in
  'call network.interface.ip4map status') echo status;;
  'call network.interface.ip4map down') ORDER="$ORDER down";;
  'call network reload') ORDER="$ORDER reload"; SAVED="$LIVE";;
  'call network.interface.ip4map up') ORDER="$ORDER up"; STATE="$UP_STATE";;
  *) fail "unexpected ubus: $*";;
 esac
}
jsonfilter() { read -r data; [ "$2" = '@.proto' ] && echo "$STATE"; }
wait_for_interface_down() { [ "$1" = ip4map ] || fail wrong-interface; ORDER="$ORDER wait-down"; }
wait_for_mape_up() { [ "$1" = ip4map ] || fail wrong-interface; ORDER="$ORDER wait-up"; }
ifup() { fail no-ifup; }; ifdown() { fail no-ifdown; }; sleep() { :; }
jp_ipoe_config_load; record_netifd || fail record
# Ordinary updates, pending edits and intentional down must not mutate network.
MODE=0; cmd_resume_mape access6; MODE=1
PENDING=dirty; cmd_resume_mape access6; PENDING=''
STATE="$IDLE"; cmd_resume_mape access6; STATE="$UP_STATE"
LIVE=2001:db8:10:0::/64
cmd_resume_mape access6 && fail unsupported-prefix
LIVE=240b:10:30:0::/64
BREAK_WRITE=1; cmd_resume_mape access6 && fail ignored-stage-failure
BREAK_WRITE=0
[ -z "$ORDER" ] && [ ! -e "$TEST_TMP/commits" ] || fail changed-before-validation
cmd_resume_mape access6 || fail live-change
[ "$ORDER" = ' down wait-down reload up wait-up' ] || fail "wrong order: $ORDER"
for kv in access6.ip6prefix="$LIVE" ip4map.ipaddr=106.72.0.0 ip4map.ip6prefix=240b:10:: ip4map.peeraddr=2404:9200:225:100::64 ip4map.psidlen=8 ip4map.auto=0; do
 grep -Fxq "set network.$kv" "$TEST_TMP/committed" || fail "missing $kv"
done
ORDER=''
cmd_resume_mape access6 || fail duplicate
[ -z "$ORDER" ] && [ "$(grep -c commit "$TEST_TMP/commits")" = 1 ] || fail repeated-commit
# A network restart with a new OCN prefix must also recover without Apply.
INSTANCE=124:13; STATE="$IDLE"; LIVE=2400:4050:0:1::/64
cmd_resume_mape access6 || fail restarted-change
[ "$ORDER" = ' reload up wait-up' ] || fail "restart: $ORDER"
grep -Fxq 'set network.ip4map.ipaddr=153.240.0.0' "$TEST_TMP/committed" || fail old-ipv4
grep -Fxq 'set network.ip4map.peeraddr=2001:380:a120::9' "$TEST_TMP/committed" || fail old-br
LIVE=2400:4050:0:2::/64; ORDER=''; NOT_READY=1
cmd_resume_mape access6 && fail unverified-prefix
[ "$ORDER" = ' down wait-down reload' ] || fail unverified-up
exit 0
`, setup.replace('command uci -t "$stage"', 'stage_uci "$stage"'));

  const uciFaults = `
uci() {
 if [ "$1 $2" = '-q get' ]; then printf '%s\\n' present; return 0; fi
 WRITES=$((WRITES + 1))
 [ "$WRITES" != "$FAIL_AT" ]
}
check_writes() {
 FAIL_AT=0; WRITES=0
 "$@" || fail "baseline $*"
 total=$WRITES
 [ "$total" -gt 0 ] || fail no-writes
 for FAIL_AT in $(seq 1 "$total"); do
  WRITES=0
  "$@" && fail "ignored write $FAIL_AT in $*"
  [ "$WRITES" = "$FAIL_AT" ] || fail "continued writes after $FAIL_AT in $*"
 done
}
`;
  run('procd-run logs reach syslog once; other runs keep the stderr copy', `
logger() { echo "SYSLOG $*"; }
both() { log hello; log_err broken; }
JP_IPOE_SYSLOG_ONLY=1
[ -z "$(both 2>&1 >/dev/null)" ] || fail procd-stderr-duplicate
[ "$(both 2>/dev/null)" = "$(printf 'SYSLOG -t jp-ipoe hello\\nSYSLOG -t jp-ipoe -p daemon.err broken')" ] || fail procd-syslog-lost
JP_IPOE_SYSLOG_ONLY=
[ "$(both 2>&1 >/dev/null)" = "$(printf 'hello\\nERROR: broken')" ] || fail interactive-stderr-lost
exit 0
`, setup);
  run('forward helper errors are not echoed twice under procd', `
logger() { :; }
JP_IPOE_SYSLOG_ONLY=1
[ -z "$(jp_forward_error boom 2>&1)" ] || fail procd-stderr-duplicate
JP_IPOE_SYSLOG_ONLY=
[ "$(jp_forward_error boom 2>&1)" = 'ERROR: boom' ] || fail interactive-stderr-lost
exit 0
`, command);

  run('WAN6 UCI failures stop writes and report failure', `
DB_network_access6_TYPE=interface; DB_network_access6_proto=dhcpv6
ensure_wan6_duid_ll() { uci set network.access6.clientid=test; }
check_writes setup_wan6 eth0 access6
find_network_device_section() { echo wan_dev; }
check_writes ensure_wan_device_ipv6 eth0
get_ipv6_prefix() { echo 2001:db8::/64; }
ifup() { :; }
wait_for_ipv6() { :; }
AUTO=1
check_writes ensure_wan6_ip6prefix access6 eth0
`, setup + uciFaults);

  run('WAN6 prefix: auto/manual and relay/server modes derive current prefix, unchanged skips writes', `
WAN_DEVICE=eth0
validate_interface_roles() { :; }; resolve_ipoe_firewall_zone() { echo wan; }
get_ipv6_prefix() { [ "$PREFIX_FAIL" != 1 ] || return 1; echo 2001:db8:1::/64; }
uci() {
 case "$*" in
  '-q get network.access6.ip6prefix') printf '%s' "$CURRENT_PREFIX";;
  'set network.access6.ip6prefix=2001:db8:1::/64') ORDER="$ORDER"'set ';;
  'commit network') ORDER="$ORDER"'commit ';;
  *) fail "unexpected UCI $*";;
 esac
}
ifup() { [ "$1" = access6 ] || fail wrong-interface; ORDER="$ORDER"'ifup '; }
wait_for_ipv6() { ORDER="$ORDER"'wait'; }
for AUTO in 0 1; do
 for DHCPV6_RELAY in 0 1; do
  BR_ADDR=''; IPADDR=''; IP6PREFIX=''
  if [ "$AUTO" = 0 ]; then BR_ADDR=2001:db8::1; IPADDR=203.0.113.0; IP6PREFIX=2001:db8::; fi
  validate_config || fail invalid-fixture
  CURRENT_PREFIX=2001:db8::/64; ORDER=''
  ensure_wan6_ip6prefix access6 eth0 || fail derive
  [ "$ORDER" = 'set commit ifup wait' ] || fail "derive order $ORDER"
  CURRENT_PREFIX=2001:db8:1::/64; ORDER=''
  ensure_wan6_ip6prefix access6 eth0 || fail unchanged
  [ -z "$ORDER" ] || fail unnecessary-mutation
  CURRENT_PREFIX=2001:db8:1:0::/64; ORDER=''
  ensure_wan6_ip6prefix access6 eth0 || fail unchanged-expanded
  [ -z "$ORDER" ] || fail unnecessary-mutation-expanded
  PREFIX_FAIL=1
  ensure_wan6_ip6prefix access6 eth0 && fail ignored-prefix-error
  [ -z "$ORDER" ] || fail mutation-after-prefix-error
  PREFIX_FAIL=0
 done
done
`, setup);

  run('IPv6 /64 comparison and fallback address filter handle ::1 and compressed spellings', `
prefix64_matches 2001:db8:1:0::/64 2001:db8:1::/64 || fail expanded-vs-compressed
prefix64_matches 2001:DB8:0001:0000::/64 2001:db8:1::/64 || fail uppercase-and-zeros
prefix64_matches 2001:db8:1:0::/56 2001:db8:1::/64 && fail wrong-mask
prefix64_matches '2001:db8:1::/64 2001:db8:2::/64' 2001:db8:1::/64 && fail multi-prefix
prefix64_matches '' 2001:db8:1::/64 && fail empty-prefix
network_get_subnet6() { return 1; }
ip() {
 if [ "$2" = route ]; then return 0; fi
 printf '    inet6 ::1/128 scope global\\n    inet6 %s scope global dynamic\\n' "$ADDR"
}
ADDR=2400:4050:1234:5678::1/64
[ "$(get_ipv6_prefix wan6 eth0)" = 2400:4050:1234:5678::/64 ] || fail rejected-double-colon-1
ADDR=2400:4050:1234:5678::1a2b/64
[ "$(get_ipv6_prefix wan6 eth0)" = 2400:4050:1234:5678::/64 ] || fail rejected-double-colon-1a2b
ADDR=::1/128
get_ipv6_prefix wan6 eth0 2>/dev/null && fail accepted-loopback
exit 0
`, setup);

  run('MAP-E requires a BR before writes, without incomplete mapcalc fallback', `
uci() { fail unexpected-write; }
mapcalc() { fail incomplete-rule-fallback; }
setup_mape ip4map access6 '' 1 2> "$TEST_TMP/br-error" && fail missing-br-accepted
grep -q '^ERROR: BR address is empty' "$TEST_TMP/br-error" || fail missing-diagnostic
`, setup);

  run('MAP-E UCI failures stop writes for set and clear paths', `
for bounds in set clear; do
 if [ "$bounds" = set ]; then IPADDR=203.0.113.1; IP4PREFIXLEN=32; else IPADDR=''; IP4PREFIXLEN=''; fi
 for legacy in 0 1; do check_writes setup_mape ip4map access6 2001:db8::1 "$legacy"; done
done
`, setup + uciFaults);

  run('firewall UCI failures stop membership and fallback metric writes', `
resolve_ipoe_firewall_zone() { echo wan; }
check_writes setup_firewall access6 ip4map
find_wan_pppoe_sections() { echo 'wan backup'; }
check_writes setup_pppoe_fallback_metrics
`, setup + uciFaults);

  run('DHCP UCI failures stop writes in relay and server modes', `
odhcpd_mock() { :; }
check_writes configure_dhcpv6_relay access6 1
check_writes configure_dhcpv6_relay access6 0
`, setup.replaceAll('/etc/init.d/odhcpd', 'odhcpd_mock') + uciFaults);

  run('required services fail closed and tunnel bringup failures invoke rollback', `
ifup() { return 1; }
fw4() { fail reload-after-ifup-failure; }
bringup_mape && fail ignored-ifup
ifup() { :; }
fw4() { return 1; }
bringup_mape && fail ignored-fw4
# ifup is asynchronous: a netifd handler error or a silent non-up interface
# must fail the start instead of being reported as success.
MAPE_UP_WAIT_TIMEOUT=2; sleep() { :; }
network_is_up() { return 1; }
ubus() { echo '{"up":false,"errors":[{"subsystem":"map","code":"INVALID_MAP_RULE"}]}'; }
fw4() { fail reload-after-handler-error; }
bringup_mape 2> "$TEST_TMP/bringup-err" && fail ignored-handler-error
grep -q '^ERROR: MAP-E interface .* failed: INVALID_MAP_RULE$' "$TEST_TMP/bringup-err" || fail missing-handler-code
ubus() { echo '{"up":false,"pending":true}'; }
bringup_mape 2> "$TEST_TMP/bringup-err" && fail ignored-timeout
grep -q '^ERROR: MAP-E interface .* did not come up' "$TEST_TMP/bringup-err" || fail missing-timeout-error
network_is_up() { UP_CHECKS=$((UP_CHECKS + 1)); [ "$UP_CHECKS" -ge 2 ]; }
UP_CHECKS=0; fw4() { :; }
bringup_mape || fail late-up-rejected
fw4() { return 1; }
uci() { return 0; }
odhcpd_mock() { return 1; }
configure_dhcpv6_relay access6 1 && fail ignored-odhcpd
validate_config() { :; }; ensure_jpipoe_protocol() { :; }
apply_network_config() { :; }; apply_firewall_config() { :; }; apply_dhcp_config() { :; }
rollback_failed_start() { ROLLED_BACK=1; }
run_start_pipeline && fail ignored-bringup
[ "$ROLLED_BACK" = 1 ] || fail missing-rollback
ROLLED_BACK=; network_is_up() { return 1; }
ubus() { echo '{"up":false,"errors":[{"subsystem":"map","code":"CE_DAD_FAILED"}]}'; }
fw4() { fail reload-after-dad-failure; }
run_start_pipeline 2> "$TEST_TMP/bringup-err" && fail ignored-dad-failure
[ "$ROLLED_BACK" = 1 ] || fail missing-dad-rollback
grep -q 'failed: CE_DAD_FAILED' "$TEST_TMP/bringup-err" || fail missing-dad-code
`, setup.replaceAll('/etc/init.d/odhcpd', 'odhcpd_mock'));

  run('failed partial MAP creation is removed, and next start succeeds without foreign writes', `
WAN6_IFACE=access6; MAPE_IFACE=ip4map
DB_network_access6_TYPE=interface; DB_network_access6_proto=dhcpv6
uci() {
 [ "$1" != -q ] || shift
 local op="$1" key="$2" value name
 case "$op" in
  commit) [ "$key" = network ] || fail foreign-commit; return 0;;
  get) name="DB_$(printf '%s' "$key" | tr . _)"; [ "$key" != network.ip4map ] || name=DB_network_ip4map_TYPE
   eval "value=\\\"\\\${$name-}\\\""; [ -n "$value" ] || return 1; printf '%s' "$value"; return 0;;
  set) value="\${key#*=}"; key="\${key%%=*}";;
  delete) value='';;
  *) fail unexpected-uci;;
 esac
 case "$key" in network.ip4map|network.ip4map.*) ;; *) fail "foreign write $key";; esac
 if [ "$FAIL_KEY" = "$key" ]; then FAIL_KEY=''; return 1; fi
 name="DB_$(printf '%s' "$key" | tr . _)"
 [ "$key" != network.ip4map ] || name=DB_network_ip4map_TYPE
 export "$name=$value"
}
validate_config() { validate_interface_roles; }
ensure_jpipoe_protocol() { :; }
apply_network_config() { setup_mape ip4map access6 2001:db8::1 1; }
apply_firewall_config() { :; }; apply_dhcp_config() { :; }; bringup_mape() { :; }
stop_managed_interfaces() { :; }; remove_firewall_network() { :; }; remove_managed_wan6_state() { :; }
for FAIL_KEY in network.ip4map.proto network.ip4map.peeraddr network.ip4map.tunlink; do
 DB_network_ip4map_TYPE=''; DB_network_ip4map_proto=''; DB_network_ip4map_tunlink=''
 JP_IPOE_CREATED_MAPE=''
 run_start_pipeline && fail ignored-write
 [ -z "$DB_network_ip4map_TYPE" ] || fail leftover-partial-section
 run_start_pipeline || fail retry
 [ "$DB_network_ip4map_proto/$DB_network_ip4map_tunlink" = jpipoe/access6 ] || fail incomplete-retry
done
JP_IPOE_ENABLED=1
setup_mape ip4map access6 2001:db8::1 1 || fail boot-enabled
[ "$DB_network_ip4map_auto" = 0 ] || fail autostart-race
JP_IPOE_ENABLED=0
setup_mape ip4map access6 2001:db8::1 1 || fail boot-disabled
[ -z "$DB_network_ip4map_auto" ] || fail autostart-not-restored
`, setup);

  run('cleanup failures are reported and do not continue deleting managed state', `
find_firewall_zone() { echo wan; }
fw4() { :; }
check_writes remove_firewall_network ip4map
WAN6_IFACE=access6
remove_mape_with_owner() { JP_IPOE_CREATED_MAPE=ip4map; remove_mape_config ip4map; }
check_writes remove_mape_with_owner
check_writes remove_managed_wan6_state
stop_managed_interfaces() { :; }
remove_firewall_network() { return 1; }
remove_mape_config() { fail continued-delete; }
remove_managed_wan6_state() { fail continued-prefix-delete; }
rollback_failed_start && fail ignored-cleanup-failure
exit 0
`, setup + uciFaults);

  run('DHCP modes: relay and PD server mode both reach tunnel bringup without rollback', `
uci() { printf '%s\\n' "$*" >> "$TEST_TMP/dhcp-log"; }
odhcpd_mock() { [ "$1" = restart ] || fail service-action; }
validate_config() { :; }
ensure_jpipoe_protocol() { :; }
apply_network_config() { :; }
apply_firewall_config() { :; }
bringup_mape() { BROUGHT_UP=1; }
rollback_failed_start() { fail unexpected-rollback; }
WAN6_IFACE=access6
for DHCPV6_RELAY in 1 0; do
 : > "$TEST_TMP/dhcp-log"
 BROUGHT_UP=0
 run_start_pipeline || fail "DHCP mode $DHCPV6_RELAY"
 [ "$BROUGHT_UP" = 1 ] || fail missing-bringup
 if [ "$DHCPV6_RELAY" = 1 ]; then lan_mode=relay; wan_mode=relay; else lan_mode=server; wan_mode=disabled; fi
 for option in ra dhcpv6; do
  grep -Fxq "set dhcp.lan.$option=$lan_mode" "$TEST_TMP/dhcp-log" || fail lan-mode
  grep -Fxq "set dhcp.access6.$option=$wan_mode" "$TEST_TMP/dhcp-log" || fail wan-mode
 done
 grep -Fxq 'commit dhcp' "$TEST_TMP/dhcp-log" || fail missing-commit
done
`, setup.replaceAll('/etc/init.d/odhcpd', 'odhcpd_mock'));

  const customZones = `
DB_firewall_sections='wan lan uplink'
DB_firewall_wan_network=wan
DB_firewall_uplink_TYPE=zone
DB_firewall_uplink_name=uplink
DB_firewall_uplink_network=access6
DB_jp_ipoe_config_wan6_iface=access6
DB_jp_ipoe_config_mape_iface=ip4map
DB_network_sections='access6'
DB_network_access6_TYPE=interface
DB_network_access6_proto=dhcpv6
WAN_DEVICE=eth0
WAN6_IFACE=access6
MAPE_IFACE=ip4map
DB_jp_ipoe_config_br_addr=2001:db8::1
DB_jp_ipoe_config_ipaddr=203.0.113.0
DB_jp_ipoe_config_ip6prefix=2001:db8::
BR_ADDR=2001:db8::1
IPADDR=203.0.113.0
IP6PREFIX=2001:db8::
`;
  // Small UCI stub scoped to the selected WAN6; no DHCP/firewall rollback model.
  const wan6Uci = `
get_device_mac() { echo 001122334455; }
uci() {
 [ "$1" != -q ] || shift
 local op="$1" key="$2" value name kind
 if [ "$FAIL_UCI" = "$op $key" ]; then FAIL_UCI=''; return 1; fi
 [ "$op" != commit ] || { [ "$key" = network ]; return; }
 value="\${key#*=}"; key="\${key%%=*}"
 case "$key" in network."$WAN6_IFACE"|network."$WAN6_IFACE".*) ;;
  dhcp.lan.ra|dhcp.lan.dhcpv6) [ "$op" = get ] || fail unexpected-dhcp-write; echo relay; return 0;;
  *) [ "$op" = get ] && return 1; fail "foreign write $op $key";; esac
 name="DB_$(printf '%s' "$key" | tr . _)"
 [ "$key" != "network.$WAN6_IFACE" ] || name="\${name}_TYPE"
 case "$op" in
  get) eval "kind=\\\"\\\${DB_network_\${WAN6_IFACE}_TYPE-}\\\""; [ -n "$kind" ] || return 1
   eval "value=\\\"\\\${$name-}\\\""; [ -n "$value" ] || return 1; printf '%s' "$value";;
  set) export "$name=$value";;
  delete) export "$name=";;
  *) fail "unexpected UCI $op";;
 esac
}
`;
  run('boot: unconfirmed WAN6 shutdown disables prefix reuse, but still restarts', `
WAN6_IFACE=access6; JP_IPOE_BOOT_WAN6=access6
DB_network_access6_ip6prefix=2001:db8:10::/64
ifdown() { :; }
wait_for_interface_down() { return 1; }
ifup() { UP="$1"; }
restart_wan6_interface access6 || fail restart
[ "$UP" = access6 ] && [ -z "$JP_IPOE_BOOT_WAN6$DB_network_access6_ip6prefix" ] || fail unconfirmed-reuse
`, setup + customZones + wan6Uci);

  run('boot: reuse only the restarted relay uplink with a verified live /64', `
DB_jp_ipoe_config_enabled=1
DB_jp_ipoe_config_dhcpv6_relay=1
DB_network_access6_device=eth0
DB_network_access6_reqaddress=try
DB_network_access6_reqprefix=auto
DB_network_access6_clientid=00030001001122334455
DB_network_access6_ip6prefix=2001:db8:10:0::/64
LIVE=2001:db8:10::42
INSTALLED=2001:db8:10::/64
find_network_device_section() { return 1; }
find_wan_pppoe_sections() { echo wan; }
stop_pppoe_fallback_interfaces() { ORDER="$ORDER pppoe"; }
restart_wan6_interface() { ORDER="$ORDER restart"; [ "$FAIL_RESTART" != 1 ]; }
stop_managed_interfaces() { ORDER="$ORDER stop"; }
remove_managed_config() { :; }
remove_udp_split() { :; }
remove_managed_includes() { :; }
remove_tcp_liberal() { :; }
network_get_device() { export "$1=eth0"; }
network_get_prefix6() { export "$1=$INSTALLED"; }
ubus() { [ "$*" = "call network.interface.access6 status" ] || fail wrong-interface; echo status; }
jsonfilter() { read -r data; [ "$data" = status ] && [ "$2" = '@["ipv6-address"][*].address' ] || return 1; printf '%s\\n' "$LIVE"; }
wait_for_ipv6() { ORDER="$ORDER wait"; [ "$TIMEOUT" != 1 ]; }
recover_wan6_after_pppoe_conflict() { ORDER="$ORDER recovery"; return 1; }
ifup() { ORDER="$ORDER ifup"; [ "$STALE" = 1 ] || INSTALLED="$DB_network_access6_ip6prefix"; }
get_ipv6_prefix() { echo 2001:db8:20:0::/64; }
cmd_start() { [ "$1" = force ] || fail not-forced; prepare_wan6; }
ensure_jpipoe_protocol() { :; }
ORDER=''
cmd_boot || fail same-prefix
[ "$ORDER" = ' stop pppoe restart wait' ] || fail "extra restart:$ORDER"
[ -z "$DB_network_access6_ip6assign$JP_IPOE_BOOT_WAN6" ] || fail leaked-boot-state
[ "$DB_network_access6_ip6prefix" = 2001:db8:10:0::/64 ] || fail lost-prefix
DB_network_access6_ip6prefix='2001:db8:10::/64 2001:db8:11::/64'
boot_prefix_matches 2001:db8:10:0::/64 && fail multiple-saved-prefixes
DB_network_access6_ip6prefix=2001:db8:10::/64
boot_prefix_matches 2001:db8:10:0::/64 || fail compressed-prefix

# A stale prefix assignment alone must never satisfy the direct-address check.
for bad in '' fe80::1 fd00::1 "$(printf '2001:db8:10::1\\n2001:db8:20::1')"; do
 LIVE="$bad"; boot_address_prefix && fail unsafe-address
done
LIVE=2001:db8:10::42; INSTALLED=2001:db8:10::/56
boot_prefix_matches 2001:db8:10:0::/64 && fail wrong-mask
INSTALLED=2001:db8:10::/64; LIVE=2001:db8:20::1
ORDER=''
cmd_boot || fail changed-prefix
[ "$DB_network_access6_ip6prefix" = 2001:db8:20:0::/64 ] || fail stale-prefix
[ "$ORDER" = ' stop pppoe restart wait ifup wait' ] || fail "missing rebuild:$ORDER"
STALE=1; LIVE=2001:db8:30::1
cmd_boot && fail unverified-changed-prefix
[ -z "$DB_network_access6_ip6prefix" ] || fail stale-after-reload
STALE=0

DB_network_access6_ip6assign=64; ORDER=''
cmd_boot || fail stale-relay-ip6assign
[ -z "$DB_network_access6_ip6assign" ] || fail kept-stale-ip6assign
[ "$ORDER" = ' stop pppoe restart ifup wait ifup wait' ] || fail "wrong-ip6assign-rebuild:$ORDER"
DB_network_access6_clientid=wrong; ORDER=''
cmd_boot || fail changed-duid
[ "$DB_network_access6_clientid" = 00030001001122334455 ] || fail stale-duid
[ "$ORDER" = ' stop pppoe restart ifup wait ifup wait' ] || fail "wrong recovery:$ORDER"
FAIL_RESTART=1
cmd_boot && fail ignored-restart-failure
[ -z "$DB_network_access6_ip6prefix" ] || fail retained-prefix-on-failure
FAIL_RESTART=0; TIMEOUT=1; ORDER=''
cmd_boot && fail ignored-timeout
case "$ORDER" in *' recovery') ;; *) fail "lost recovery:$ORDER";; esac
TIMEOUT=0
DB_jp_ipoe_config_dhcpv6_relay=0; ORDER=''
cmd_boot || fail pd-boot
[ "$DB_network_access6_ip6assign" = 64 ] || fail pd-assignment
[ "$ORDER" = ' stop pppoe restart ifup wait ifup wait' ] || fail "pd-shortcut:$ORDER"
cmd_stop || fail regular-stop
[ -z "$DB_network_access6_ip6prefix" ] || fail retained-prefix-on-stop
exit 0
`, setup + customZones + wan6Uci);

  run('WAN6 creation: default/custom names, selected device, DUID and existing interface reuse', `
for WAN6_IFACE in wan6 access6; do
 export "DB_network_\${WAN6_IFACE}_TYPE="
 validate_interface_roles || fail missing-wan6-rejected
 setup_wan6 eth0 "$WAN6_IFACE" || fail create
 [ "$(uci get network."$WAN6_IFACE")" = interface ] || fail section
 [ "$(uci get network."$WAN6_IFACE".proto)" = dhcpv6 ] || fail protocol
 [ "$(uci get network."$WAN6_IFACE".device)" = eth0 ] || fail device
 [ "$(uci get network."$WAN6_IFACE".clientid)" = 00030001001122334455 ] || fail duid
 FAIL_UCI="set network.$WAN6_IFACE=interface"
 setup_wan6 eth1 "$WAN6_IFACE" || fail reuse
 [ "$FAIL_UCI" = "set network.$WAN6_IFACE=interface" ] || fail recreated-existing
 [ "$(uci get network."$WAN6_IFACE".device)" = eth1 ] || fail selected-device
 uci set network."$WAN6_IFACE".proto=pppoe
 setup_wan6 eth0 "$WAN6_IFACE" && fail converted-pppoe
 [ "$(uci get network."$WAN6_IFACE".proto)" = pppoe ] || fail overwritten-protocol
 FAIL_UCI=''
done
`, setup + customZones + wan6Uci);

  run('WAN6 creation errors remove only a new incomplete interface and permit retry', `
for failed in 'set network.access6=interface' 'set network.access6.proto=dhcpv6' 'commit network'; do
 DB_network_access6_TYPE=''; FAIL_UCI="$failed"
 setup_wan6 eth0 access6 && fail ignored-error
 uci get network.access6 && fail partial-interface-left
 setup_wan6 eth0 access6 || fail retry
 [ "$(uci get network.access6.proto)" = dhcpv6 ] || fail incomplete-retry
done
FAIL_UCI='set network.access6.proto=dhcpv6'
setup_wan6 eth0 access6 && fail ignored-existing-error
[ "$(uci get network.access6)" = interface ] || fail removed-existing
DB_network_access6_TYPE=''
config_load() { return 1; }
uci() { fail write-after-unreadable-config; }
setup_wan6 eth0 access6 && fail unreadable-config
exit 0
`, setup + customZones + wan6Uci);

  run('configured WAN6 survives later startup failure and stop; boot creates a missing WAN6', `
ensure_jpipoe_protocol() { :; }
apply_network_config() { setup_wan6 "$WAN_DEVICE" "$WAN6_IFACE"; }
apply_firewall_config() { return 1; }
ifdown() { [ "$1" = ip4map ] || fail stopped-wan6; }
for initial in '' interface; do
 DB_network_access6_TYPE="$initial"
 cmd_start force && fail ignored-later-failure
 [ "$(uci get network.access6)" = interface ] || fail removed-configured-wan6
 cmd_stop || fail stop
 [ "$(uci get network.access6)" = interface ] || fail stop-removed-wan6
done
find_wan_pppoe_sections() { echo wan; }
stop_pppoe_fallback_interfaces() { ORDER="\${ORDER}pppoe "; }
restart_wan6_interface() { ORDER="\${ORDER}restart "; }
cmd_start() { [ "$1" = force ] || fail non-forced-boot; ORDER="\${ORDER}start"; setup_wan6 "$WAN_DEVICE" "$WAN6_IFACE"; }
# A network restart for the protocol handler must not revive stopped PPPoE.
ensure_jpipoe_protocol() { ORDER="\${ORDER}proto "; [ "$PROTO_FAIL" != 1 ]; }
DB_network_access6_TYPE=''; ORDER=''
cmd_boot || fail boot-missing
[ "$ORDER" = 'proto pppoe start' ] || fail "missing boot order $ORDER"
[ "$(uci get network.access6.proto)" = dhcpv6 ] || fail boot-did-not-create
ORDER=''
cmd_boot || fail boot-existing
[ "$ORDER" = 'proto pppoe restart start' ] || fail "existing boot order $ORDER"
ORDER=''; PROTO_FAIL=1
cmd_boot && fail ignored-protocol-failure
[ "$ORDER" = 'proto ' ] || fail "boot continued without protocol: $ORDER"
`, setup + customZones + wan6Uci);

  run('zone lookup: membership before names, explicit fallback, no guessing on ambiguity', `
uci() { fail unexpected-mutation; }
[ "$(find_firewall_zone wan access6 wan)" = uplink ] || fail custom-zone
[ "$(find_firewall_zone wan absent wan)" = wan ] || fail network-fallback
[ "$(find_firewall_zone wan absent '')" = wan ] || fail name-fallback
result="$(find_firewall_zone '' absent '')"; rc=$?
[ "$rc" = 1 ] && [ -z "$result" ] || fail missing-not-ambiguous
DB_firewall_wan_network='wan access6'
result="$(find_firewall_zone wan access6 wan)"; rc=$?
[ "$rc" = 2 ] && [ -z "$result" ] || fail ambiguous-primary
DB_firewall_wan_network=wan
DB_firewall_uplink_network='access6 wan'
result="$(find_firewall_zone wan absent wan)"; rc=$?
[ "$rc" = 2 ] && [ -z "$result" ] || fail ambiguous-fallback
DB_firewall_uplink_name=wan
result="$(find_firewall_zone wan absent '')"; rc=$?
[ "$rc" = 2 ] && [ -z "$result" ] || fail duplicate-name
`, setup + customZones);

  const zoneWrites = run('firewall setup: add MAP only to the existing WAN6 zone', `
uci() { printf 'WRITE %s\\n' "$*"; }
setup_firewall access6 ip4map || fail setup
`, setup + customZones);
  assert.match(zoneWrites, /^WRITE add_list firewall.uplink.network=ip4map$/m);
  assert.doesNotMatch(zoneWrites, /firewall\.wan\.|network=access6/);

  run('ownership preflight: ambiguous WAN/MAP or foreign MAP zone rejects setup before writes', `
uci() { [ "$*" = '-q get network.access6' ] || fail "unexpected UCI $*"; echo interface; }
ensure_jpipoe_protocol() { fail protocol-restart-before-validation; }
for scenario in wan_ambiguous map_ambiguous map_foreign; do
 DB_firewall_wan_network=wan
 DB_firewall_uplink_network=access6
 case "$scenario" in
  wan_ambiguous) DB_firewall_wan_network='wan access6';;
  map_ambiguous) DB_firewall_wan_network='wan ip4map'; DB_firewall_uplink_network='access6 ip4map';;
  map_foreign) DB_firewall_wan_network='wan ip4map';;
 esac
 setup_firewall access6 ip4map && fail "unsafe firewall setup $scenario"
 run_start_pipeline && fail "unsafe startup $scenario"
done
exit 0
`, setup + customZones);

  run('stop, repair and boot: ambiguous ownership aborts before teardown or restart', `
uci() { fail unexpected-mutation; }
ifdown() { fail unexpected-ifdown; }
cmd_start() { fail start-after-refused-stop; }
restart_wan6_interface() { fail restart-after-refused-stop; }
for iface in access6 ip4map; do
 DB_firewall_wan_network="wan $iface"
 DB_firewall_uplink_network="access6 $iface"
 cmd_stop && fail ambiguous-stop
 cmd_uninstall && fail ambiguous-uninstall
 cmd_repair && fail ambiguous-repair
 cmd_boot && fail ambiguous-boot
done
exit 0
`, setup + customZones);

  const cleanupWrites = run('firewall cleanup: use actual MAP zone; missing is safe, ambiguous is refused', `
DB_firewall_wan_network='wan access6'
DB_firewall_uplink_network=ip4map
uci() { printf 'WRITE %s\\n' "$*"; }
fw4() { :; }
remove_firewall_network ip4map || fail cleanup
uci() { fail unexpected-mutation; }
DB_firewall_uplink_network=''
remove_firewall_network ip4map || fail already-removed
DB_firewall_uplink_network=ip4map
DB_firewall_wan_network='wan access6 ip4map'
remove_mape_config() { fail delete-after-refused-withdrawal; }
remove_managed_config && fail ambiguous-cleanup
exit 0
`, setup + customZones);
  assert.match(cleanupWrites, /^WRITE del_list firewall.uplink.network=ip4map$/m);
  assert.doesNotMatch(cleanupWrites, /firewall\.wan\./);

  const metricWrites = run('PPPoE fallback: scope by selected WAN zone, not a conventional interface name', `
DB_network_sections='wan backup access6'
DB_network_wan_TYPE=interface
DB_network_wan_proto=pppoe
DB_network_backup_TYPE=interface
DB_network_backup_proto=pppoe
DB_network_access6_TYPE=interface
DB_network_access6_proto=dhcpv6
DB_firewall_uplink_network='access6 backup'
[ "$(find_wan_pppoe_sections)" = backup ] || fail unrelated-pppoe
uci() { printf 'WRITE %s\\n' "$*"; }
setup_pppoe_fallback_metrics || fail metrics
uci() { fail mutation-after-ambiguous-zone; }
DB_firewall_wan_network='wan access6'
setup_pppoe_fallback_metrics && fail ignored-ambiguity
exit 0
`, setup + customZones);
  assert.match(metricWrites, /^WRITE set network.backup.metric=200$/m);
  assert.doesNotMatch(metricWrites, /network\.wan\.metric/);

  run('interface roles: refuse unrelated WAN6/MAP targets before any lifecycle mutation', `
uci() { [ "$1 $2" = '-q get' ] || fail "unexpected write $*"; echo interface; }
ifdown() { fail unexpected-ifdown; }
ifup() { fail unexpected-ifup; }
ensure_jpipoe_protocol() { fail protocol-restart-before-validation; }
for scenario in lan_wan6 pppoe_wan6 map_wan map_lan stock_map foreign_jpipoe wrong_type same bad_name; do
 DB_jp_ipoe_config_wan6_iface=access6; DB_jp_ipoe_config_mape_iface=ip4map
 DB_network_access6_proto=dhcpv6; DB_network_ip4map_TYPE=''
 case "$scenario" in
  lan_wan6) DB_jp_ipoe_config_wan6_iface=lan;;
  pppoe_wan6) DB_network_access6_proto=pppoe;;
  map_wan) DB_jp_ipoe_config_mape_iface=wan;;
  map_lan) DB_jp_ipoe_config_mape_iface=lan;;
  stock_map) DB_network_ip4map_TYPE=interface; DB_network_ip4map_proto=map; DB_network_ip4map_tunlink=access6;;
  foreign_jpipoe) DB_network_ip4map_TYPE=interface; DB_network_ip4map_proto=jpipoe; DB_network_ip4map_tunlink=other6;;
  wrong_type) DB_network_ip4map_TYPE=device;;
  same) DB_jp_ipoe_config_mape_iface=access6;;
  bad_name) DB_jp_ipoe_config_mape_iface='@interface[0]';;
 esac
 for cmd in cmd_start cmd_stop cmd_repair cmd_boot; do
  "$cmd" force && fail "accepted $scenario via $cmd"
 done
done
exit 0
`, setup + customZones + `
DB_network_wan_TYPE=interface
DB_network_wan_proto=pppoe
DB_network_lan_TYPE=interface
DB_network_lan_proto=static
`);

  run('interface roles: reuse only matching MAP-E; absent WAN6 can be created or stopped', `
DB_network_ip4map_TYPE=interface
DB_network_ip4map_proto=jpipoe
DB_network_ip4map_tunlink=access6
validate_interface_roles || fail matching-jpipoe
for field in proto tunlink; do
 eval "saved=\\\"\\\${DB_network_ip4map_$field}\\\""
 eval "DB_network_ip4map_$field=''"
 validate_interface_roles && fail "accepted empty $field"
 eval "DB_network_ip4map_$field=\\\"$saved\\\""
done
# Never take over a section on the stock map protocol.
DB_network_ip4map_proto=map
validate_interface_roles && fail took-over-stock-map
DB_network_ip4map_proto=jpipoe
DB_network_ip4map_TYPE=''
validate_interface_roles || fail new-map
DB_network_access6_TYPE=''
validate_interface_roles || fail missing-wan6-rejected
validate_interface_roles stop || fail already-stopped
config_load() { return 1; }
validate_interface_roles stop && fail unreadable-config
exit 0
`, setup + customZones);

  run('Apply comparisons: changed/absent options are not confused with a saved fingerprint', `
uci() { [ "$1 $2" = '-q get' ] || fail mutation; case "$3" in
 network.test.mtu) echo 1460;; network.test.proto) echo jpipoe;; *) return 1;; esac; }
option_matches network.test.mtu 1460 || fail matching
option_matches network.test.mtu 1500 && fail changed
option_matches network.test.proto dhcpv6 && fail wrong-protocol
option_matches network.test.missing '' || fail optional
option_matches network.test.missing required && fail missing
exit 0
`, setup);

  fs.writeFileSync(tmp + '/uci-log', '');
  run('Apply dispatch: unchanged skips pipeline; drift repairs; explicit repair bypasses shortcut', `
uci() {
 case "$*" in
  '-q get network.'*.auto) return 1 ;;
  'commit jp_ipoe') echo COMMIT >> "$TEST_TMP/uci-log" ;;
  *) fail "unexpected mutation $*" ;;
 esac
}
configuration_is_current() { echo CHECK >> "$TEST_TMP/uci-log"; return 0; }
run_start_pipeline() { echo PIPELINE >> "$TEST_TMP/uci-log"; }
# dont_snat_to only exists at runtime: the unchanged path must rebuild the
# live SNAT table (after the commit it reads from) instead of skipping it.
refresh_snat_reservations() { grep -q COMMIT "$TEST_TMP/uci-log" || fail refresh-before-commit; echo SNAT >> "$TEST_TMP/uci-log"; }
refresh_eif_rules() { grep -q SNAT "$TEST_TMP/uci-log" || fail eif-rules-before-policy; echo EIF >> "$TEST_TMP/uci-log"; }
[ "$(cmd_start)" = 'JP_IPOE_UNCHANGED=1' ] || fail unchanged-marker
grep -q EIF "$TEST_TMP/uci-log" || fail eif-rules-skipped
[ "$(grep -c PIPELINE "$TEST_TMP/uci-log")" = 0 ] || fail redundant-apply
refresh_eif_rules() { return 1; }
cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-eif-failure
grep -q '^ERROR: Settings are saved, but the firewall could not load the change to the UDP Full Cone rules' "$TEST_TMP/refresh-err" || fail missing-eif-error
refresh_eif_rules() { :; }
refresh_snat_reservations() { echo 'ERROR: helper detail' >&2; return 1; }
# A failed refresh can leave the previous backend running: name the one the
# helper reports instead of guessing a cause.
sh() {
  [ "$1 $2" = '/usr/libexec/jp-ipoe-map-nft active' ] && [ -n "$3" ] && [ "$4" = "map-$3" ] || return 99
  [ "\${ACTIVE_SNAT_FAIL:-0}" = 0 ] || return 1
  echo "\${ACTIVE_SNAT:-nft}"
}
cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure
grep -Fxq 'ERROR: helper detail' "$TEST_TMP/refresh-err" || fail swallowed-refresh-cause
grep -Fxq 'ERROR: Settings are saved but not applied to the running SNAT; new outbound connections use nftables SNAT. Fix the error above and apply again, or use Force Reconnect / Repair.' "$TEST_TMP/refresh-err" || fail missing-refresh-error
grep -q 'Reserved IPv4 Ports cover every' "$TEST_TMP/refresh-err" && fail misleading-reservation-hint
ACTIVE_SNAT=kmod-eim cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-kmod
grep -q 'new outbound connections use kernel module SNAT with UDP EIM on\\.' "$TEST_TMP/refresh-err" || fail refresh-kmod-eim-state
ACTIVE_SNAT=kmod-ecmp cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-kmod-ecmp
grep -q 'new outbound connections use kernel module SNAT with ECMP on\\.' "$TEST_TMP/refresh-err" || fail refresh-kmod-ecmp-state
ACTIVE_SNAT=kmod-eim-ecmp cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-kmod-both
grep -q 'new outbound connections use kernel module SNAT with UDP EIM on and ECMP on\\.' "$TEST_TMP/refresh-err" || fail refresh-kmod-both-state
ACTIVE_SNAT=kmod-eif-ecmp cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-kmod-eif
grep -q 'new outbound connections use kernel module SNAT with UDP Full Cone on and ECMP on\\.' "$TEST_TMP/refresh-err" || fail refresh-kmod-eif-state
ACTIVE_SNAT=kmod cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-kmod-off
grep -q 'new outbound connections use kernel module SNAT with UDP EIM off and ECMP off\\.' "$TEST_TMP/refresh-err" || fail refresh-kmod-state
ACTIVE_SNAT=none cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-none
grep -q 'new outbound connections use no SNAT\\.' "$TEST_TMP/refresh-err" || fail refresh-none-state
ACTIVE_SNAT_FAIL=1 cmd_start 2> "$TEST_TMP/refresh-err" && fail hidden-refresh-failure-unknown
grep -q 'could not be determined (see the Status tab)' "$TEST_TMP/refresh-err" || fail refresh-unknown-state
unset -f sh
refresh_snat_reservations() { fail refresh-outside-shortcut; }
cmd_stop() { echo STOP >> "$TEST_TMP/uci-log"; }
cmd_repair || fail repair
configuration_is_current() { echo CHECK >> "$TEST_TMP/uci-log"; return 1; }
cmd_start || fail drift
run_start_pipeline() { return 1; }
cmd_start && fail hidden-error
exit 0
`, setup);
  log = fs.readFileSync(tmp + '/uci-log', 'utf8');
  assert.equal((log.match(/CHECK/g) || []).length, 12);
  assert.equal((log.match(/PIPELINE/g) || []).length, 2);
  assert.equal((log.match(/COMMIT/g) || []).length, 12);
  assert.equal((log.match(/SNAT/g) || []).length, 2);
  assert.equal((log.match(/STOP/g) || []).length, 1);

  run('Enable at Boot: hot-syncs network.<map>.auto on unchanged path without restarting WAN6/MAP-E', `
NETIFD_STATE="$TEST_TMP/autostart-netifd"
AUTO_FILE="$TEST_TMP/autostart-val"; LOG_FILE="$TEST_TMP/autostart-log"
rm -f "$AUTO_FILE" "$LOG_FILE"
jp_ipoe_config_load() { WAN6_IFACE=wan6; MAPE_IFACE=wan6mape; JP_IPOE_ENABLED="$ENABLED"; }
configuration_is_current() { return 0; }
refresh_snat_reservations() { :; }
apply_tcp_liberal() { :; }
netifd_instance() { echo 123:45; }
run_start_pipeline() { fail must-not-restart; }
uci() {
 case "$*" in
  '-q get network.wan6mape.auto') [ -s "$AUTO_FILE" ] && cat "$AUTO_FILE" ;;
  'set network.wan6mape.auto='*) [ "$FAIL_AUTO" != 1 ] || return 1; printf '%s' "\${2#*=}" > "$AUTO_FILE"; printf ' set:%s' "\${2#*=}" >> "$LOG_FILE" ;;
  'delete network.wan6mape.auto') [ "$FAIL_AUTO" != 1 ] || return 1; rm -f "$AUTO_FILE"; printf ' del' >> "$LOG_FILE" ;;
  'commit network') [ "$FAIL_COMMIT" != 1 ] || return 1; printf ' commit-net' >> "$LOG_FILE" ;;
  'commit jp_ipoe') printf ' commit-jp' >> "$LOG_FILE" ;;
  *) fail "unexpected uci $*" ;;
 esac
}
ENABLED=1
[ "$(cmd_start)" = 'JP_IPOE_UNCHANGED=1' ] || fail enable-unchanged
[ "$(cat "$AUTO_FILE")" = 0 ] && [ "$(cat "$LOG_FILE")" = ' commit-jp set:0 commit-net' ] || fail "enable-sync:$(cat "$LOG_FILE")"
[ -f "$NETIFD_STATE" ] || fail missing-netifd-state
: > "$LOG_FILE"
[ "$(cmd_start)" = 'JP_IPOE_UNCHANGED=1' ] || fail already-enabled
[ "$(cat "$LOG_FILE")" = ' commit-jp' ] || fail "redundant-net-write:$(cat "$LOG_FILE")"
ENABLED=0; : > "$LOG_FILE"
[ "$(cmd_start)" = 'JP_IPOE_UNCHANGED=1' ] || fail disable-unchanged
[ ! -e "$AUTO_FILE" ] && [ "$(cat "$LOG_FILE")" = ' commit-jp del commit-net' ] || fail "disable-sync:$(cat "$LOG_FILE")"
[ ! -e "$NETIFD_STATE" ] || fail stale-netifd-state
ENABLED=1; FAIL_COMMIT=1
cmd_start 2> "$TEST_TMP/auto-err" && fail ignored-auto-commit-error
grep -q '^ERROR: Failed to update MAP-E boot autostart setting.' "$TEST_TMP/auto-err" || fail missing-auto-error
exit 0
`, setup);

  run('manual parameters and reserved IPv4 ports: validated before setup; refresh needs a live tunnel', `
validate_interface_roles() { :; }; resolve_ipoe_firewall_zone() { echo wan; }
WAN_DEVICE=eth0; AUTO=0; BR_ADDR=2001:db8::1; IPADDR=203.0.113.0; IP6PREFIX=2001:db8::
# mapcalc skips a rule without ipv6prefix/ipv4prefix; the numeric defaults
# alone must not reach netifd as an INVALID_MAP_RULE.
for missing in BR_ADDR IPADDR IP6PREFIX; do
 eval "saved=\\"\\$$missing\\""; eval "$missing=''"
 validate_config 2> "$TEST_TMP/manual-err" && fail "accepted manual mode without $missing"
 grep -q '^ERROR: Manual mode needs' "$TEST_TMP/manual-err" || fail "missing manual error for $missing"
 AUTO=1; validate_config || fail "auto mode rejected without $missing"; AUTO=0
 eval "$missing=\\"$saved\\""
done
validate_config || fail complete-manual
for DONT_SNAT_TO in '' 2938 '2938 7088 10233' 65535 '  2938  '; do
 validate_config || fail "rejected '$DONT_SNAT_TO'"
done
for DONT_SNAT_TO in 0 65536 2938-3000 abc 080 '2938,7088' 2938.5; do
 validate_config 2> "$TEST_TMP/reserved-err" && fail "accepted '$DONT_SNAT_TO'"
 grep -q "^ERROR: Invalid reserved IPv4 port" "$TEST_TMP/reserved-err" || fail "missing error for '$DONT_SNAT_TO'"
done
jp_forward_runtime() { return 1; }
jp_forward_refresh_snat() { fail refresh-without-runtime; }
jp_forward_refresh 2> "$TEST_TMP/refresh-err" && fail refreshed-down-tunnel
grep -q '^ERROR: MAP-E must be up' "$TEST_TMP/refresh-err" || fail missing-runtime-error
jp_forward_runtime() { JP_PUBLIC=203.0.113.1; JP_RANGES='1000-1005'; JP_LINK=map-wan6mape; }
jp_forward_refresh_snat() { echo REFRESH; }
[ "$(jp_forward_refresh)" = REFRESH ] || fail missing-refresh
`, setup + command);

  // Owned files go to the temp dir; UCI is a file-per-option store that only
  // allows the three owned network sections to be written.
  const tuningSetup = setup
    .replaceAll('/etc/nftables.d/', tmp + '/nftables.d/')
    .replaceAll('/etc/sysctl.d/', tmp + '/sysctl.d/')
    .replaceAll('/proc/sys/net/netfilter/nf_conntrack_tcp_be_liberal', tmp + '/be_liberal');
  run('PPPoE split routing: validation, all three selectors, shared state, change detection and removal', String.raw`
U="$TEST_TMP/uci"; mkdir -p "$U"
uci() {
 [ "$1" != -q ] || shift
 case "$1" in
  commit) echo "commit $2" >> "$U.log";;
  get) [ -f "$U/$2" ] && cat "$U/$2";;
  set) k="$(printf '%s' "$2" | cut -d= -f1)"; v="$(printf '%s' "$2" | cut -d= -f2-)"
   case "$k" in network.jp_ipoe_udp_*) ;; *) fail "foreign write $k";; esac
   printf '%s' "$v" > "$U/$k";;
  delete) case "$2" in network.jp_ipoe_udp_local_rule|network.jp_ipoe_udp_rule|network.jp_ipoe_udp_route) ;; *) fail "foreign delete $2";; esac
   rm -f "$U/$2" "$U/$2".*;;
  *) fail "unexpected uci $*";;
 esac
}
fw4() { echo "fw4 $*" >> "$U.log"; }
ubus() { echo "ubus $*" >> "$U.log"; }
validate_interface_roles() { :; }; resolve_ipoe_firewall_zone() { echo wan; }
DB_jp_ipoe_config_auto=1
jp_ipoe_config_load
[ "$REPLY_VIA_PPPOE" = 0 ] && [ "$OTHER_VIA_PPPOE" = 0 ] && [ "$UDP_VIA_PPPOE" = 0 ] || fail split-defaults
DB_network_sections='wan wan6'
DB_network_wan_TYPE=interface; DB_network_wan_proto=pppoe
DB_network_wan6_TYPE=interface; DB_network_wan6_proto=dhcpv6
UDP_VIA_PPPOE=1; UDP_PPPOE_EXCLUDE_PORTS='53 123 443'
validate_config || fail valid
for UDP_PPPOE_EXCLUDE_PORTS in 0 65536 1-2 abc 080; do
 validate_config 2> "$U.err" && fail "accepted '$UDP_PPPOE_EXCLUDE_PORTS'"
 grep -q '^ERROR: Invalid UDP via PPPoE excluded port' "$U.err" || fail missing-port-error
done
UDP_PPPOE_EXCLUDE_PORTS='53 123 443'
DB_network_wan_proto=dhcp
validate_config 2> "$U.err" && fail accepted-without-pppoe
grep -q '^ERROR: Split routing needs a PPPoE' "$U.err" || fail missing-pppoe-error
UDP_VIA_PPPOE=0; validate_config || fail disabled-needs-pppoe
DB_jp_ipoe_config_other_via_pppoe=1
jp_ipoe_config_load
[ "$OTHER_VIA_PPPOE" = 1 ] || fail other-not-loaded
validate_config 2> "$U.err" && fail other-accepted-without-pppoe
grep -q '^ERROR: Split routing needs a PPPoE' "$U.err" || fail other-missing-pppoe-error
DB_network_wan_proto=pppoe
DB_network_sections='wan wan6 backup'; DB_network_backup_TYPE=interface; DB_network_backup_proto=pppoe
DB_firewall_wan_network='wan wan6 wan6mape backup'
validate_config 2> "$U.err" && fail accepted-ambiguous
grep -q 'several WAN PPPoE' "$U.err" || fail missing-ambiguous-error
apply_udp_split 2>/dev/null && fail applied-ambiguous
[ ! -e "$UDP_SPLIT_NFT" ] && [ -z "$(ls "$U")" ] || fail wrote-before-refusal
DB_firewall_wan_network='wan wan6 wan6mape'
UDP_PPPOE_EXCLUDE_PORTS=invalid
validate_config || fail other-validates-disabled-udp-ports
udp_split_is_current && fail current-before-other
apply_udp_split || fail apply-other
udp_split_is_current || fail other-not-current
[ "$(cat "$U/network.jp_ipoe_udp_route.interface")" = wan ] || fail other-route
[ "$(cat "$U/network.jp_ipoe_udp_rule.mark")" = 0x10000000/0x10000000 ] || fail other-mark
check_other_rules() {
 for match in 'meta l4proto != { tcp, udp, icmp }' 'tcp dport 1723' 'udp dport { 500, 4500 }'; do
  grep -Fq "iifname \"br-lan\" meta nfproto ipv4 ct state new ct status & confirmed == 0 $match ip daddr != { 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } ct mark set ct mark | 0x10000000" "$UDP_SPLIT_NFT" || fail "missing guarded $match"
 done
 grep -Fxq 'chain jp_ipoe_udp_pppoe_post {' "$UDP_SPLIT_NFT" || fail missing-post-chain
 grep -Fq 'oifname "map-wan6mape" meta nfproto ipv4 ct status & confirmed == 0 ct mark & 0x10000000 == 0x10000000 ct mark set ct mark ^ 0x10000000' "$UDP_SPLIT_NFT" || fail missing-post-clear
 [ "$(grep -c 'meta mark set' "$UDP_SPLIT_NFT")" = 1 ] || fail shared-mark
 [ ! -e "$U/network.jp_ipoe_udp_local_rule" ] || fail unexpected-local-rule
 [ "$(ls "$U" | wc -l)" -eq 8 ] || fail unexpected-uci
}
check_other_rules
[ "$(grep -c 'ct mark set' "$UDP_SPLIT_NFT")" = 4 ] || fail other-marked-ordinary-udp
UDP_PPPOE_EXCLUDE_PORTS='53 500 4500'
udp_split_is_current || fail inactive-exclusions-changed-state
UDP_VIA_PPPOE=1
udp_split_is_current && fail enable-udp-unseen
validate_config && apply_udp_split || fail apply-both
check_other_rules
grep -Fq 'udp dport != { 53, 500, 4500 }' "$UDP_SPLIT_NFT" || fail missing-udp-exclusions
udp_split_is_current || fail both-not-current
OTHER_VIA_PPPOE=0
udp_split_is_current && fail disable-other-unseen
UDP_PPPOE_EXCLUDE_PORTS='53 123 443'
apply_udp_split || fail apply
[ "$(grep -c 'ct mark set' "$UDP_SPLIT_NFT")" = 2 ] || fail stale-other-rules
grep -Fq 'iifname "br-lan" meta nfproto ipv4 ct state new ct status & confirmed == 0 meta l4proto udp udp dport != { 53, 123, 443 } ip daddr != {' "$UDP_SPLIT_NFT" || fail rule
grep -Fq 'ct mark & 0x10000000 == 0x10000000 meta mark set meta mark | 0x10000000' "$UDP_SPLIT_NFT" || fail mark-rule
grep -Fq 'oifname "map-wan6mape" meta nfproto ipv4 ct status & confirmed == 0 ct mark & 0x10000000 == 0x10000000 ct mark set ct mark ^ 0x10000000' "$UDP_SPLIT_NFT" || fail udp-post-clear
MAPE_IFACE=ip4map
udp_split_is_current && fail udp-mape-rename-unseen
MAPE_IFACE=wan6mape
[ "$(cat "$U/network.jp_ipoe_udp_route.interface")" = wan ] || fail route-iface
[ "$(cat "$U/network.jp_ipoe_udp_rule.mark")" = 0x10000000/0x10000000 ] || fail rule-mark
[ "$(cat "$U/network.jp_ipoe_udp_rule.lookup")" = "$(cat "$U/network.jp_ipoe_udp_route.table")" ] || fail table-mismatch
grep -Fxq 'commit network' "$U.log" || fail missing-commit
udp_split_is_current || fail not-current-after-apply
UDP_PPPOE_EXCLUDE_PORTS='53 443'
udp_split_is_current && fail ports-change-unseen
UDP_PPPOE_EXCLUDE_PORTS=''
apply_udp_split || fail apply-no-ports
grep -q dport "$UDP_SPLIT_NFT" && fail empty-exclusion-rendered
grep -Fq 'meta l4proto udp ip daddr' "$UDP_SPLIT_NFT" || fail no-port-rule
printf x > "$U/network.jp_ipoe_udp_route.interface"
udp_split_is_current && fail uci-drift-unseen
apply_udp_split || fail reapply
OTHER_VIA_PPPOE=1
udp_split_is_current && fail enable-other-unseen
apply_udp_split || fail enable-other
UDP_VIA_PPPOE=0
udp_split_is_current && fail disable-udp-unseen
apply_udp_split || fail disable-udp
check_other_rules
OTHER_VIA_PPPOE=0
udp_split_is_current && fail disable-unseen
: > "$U.log"
apply_udp_split || fail disable
[ ! -e "$UDP_SPLIT_NFT" ] && [ -z "$(ls "$U")" ] || fail state-left
grep -Fxq 'fw4 reload' "$U.log" && grep -Fxq 'ubus call network reload' "$U.log" || fail missing-reloads
udp_split_is_current || fail disabled-not-current
: > "$U.log"
remove_udp_split || fail idempotent
[ ! -s "$U.log" ] || fail needless-reload
# Reply-only mode: loads from UCI, validates the PPPoE device, works without
# a LAN device, renders ingress/output/local rules, and cleans up completely.
DB_jp_ipoe_config_other_via_pppoe=0
DB_jp_ipoe_config_reply_via_pppoe=1
jp_ipoe_config_load
[ "$REPLY_VIA_PPPOE" = 1 ] && [ "$OTHER_VIA_PPPOE" = 0 ] || fail reply-not-loaded
DB_network_wan_proto=dhcp
validate_config 2> "$U.err" && fail reply-accepted-without-pppoe
grep -q '^ERROR: Split routing needs a PPPoE' "$U.err" || fail reply-missing-pppoe-error
DB_network_wan_proto=pppoe
DB_network_sections='wan_pppoe1 wan6'
DB_network_wan_pppoe1_TYPE=interface; DB_network_wan_pppoe1_proto=pppoe
DB_firewall_wan_network='wan_pppoe1 wan6 wan6mape'
validate_config 2> "$U.err" && fail reply-accepted-long-pppoe
grep -q '^ERROR: .*15 characters' "$U.err" || fail reply-long-pppoe-error
printf 'ppp0' > "$U/network.wan_pppoe1.pppname"
validate_config || fail reply-rejected-short-override
[ "$(find_pppoe_device wan_pppoe1)" = ppp0 ] || fail reply-override
for bad in 'ppp*' 'ppp"0' 'ppp 0' lo map-wan6mape 1234567890123456; do
 printf '%s' "$bad" > "$U/network.wan_pppoe1.pppname"
 validate_config 2> "$U.err" && fail "reply accepted pppname $bad"
done
rm "$U/network.wan_pppoe1.pppname"
DB_network_sections='wan_pppoe wan6'
DB_network_wan_pppoe_TYPE=interface; DB_network_wan_pppoe_proto=pppoe
DB_firewall_wan_network='wan_pppoe wan6 wan6mape'
validate_config || fail reply-rejected-9char-pppoe
DB_network_sections='wan wan6'
DB_firewall_wan_network='wan wan6 wan6mape'
saved_ngd="$(command -v network_get_device || true)"
network_get_device() { return 1; }
udp_split_is_current && fail reply-current-before-apply
apply_udp_split || fail apply-reply-only
udp_split_is_current || fail reply-not-current
grep -Fq 'iifname "pppoe-wan" meta nfproto ipv4 ct state new ct mark set ct mark | 0x10000000' "$UDP_SPLIT_NFT" || fail reply-ingress-mark
grep -Fq 'iifname != "lo" iifname != "map-wan6mape" meta nfproto ipv4 ct mark & 0x10000000 == 0x10000000 meta mark set meta mark | 0x10000000' "$UDP_SPLIT_NFT" || fail reply-restore-rule
grep -Fxq 'chain jp_ipoe_udp_pppoe_out {' "$UDP_SPLIT_NFT" || fail reply-output-chain
grep -q 'jp_ipoe_udp_pppoe_post' "$UDP_SPLIT_NFT" && fail reply-only-post-chain
grep -Fxq '	type route hook output priority mangle; policy accept;' "$UDP_SPLIT_NFT" || fail reply-output-hook
grep -Fq 'meta nfproto ipv4 ct mark & 0x10000000 == 0x10000000 meta mark set meta mark | 0x10000000' "$UDP_SPLIT_NFT" || fail reply-output-rule
[ "$(cat "$U/network.jp_ipoe_udp_local_rule.lookup")" = main ] || fail local-rule-lookup
[ "$(cat "$U/network.jp_ipoe_udp_local_rule.suppress_prefixlength")" = 0 ] || fail local-rule-suppress
[ "$(cat "$U/network.jp_ipoe_udp_local_rule.priority")" = 4599 ] || fail local-rule-priority
[ "$(cat "$U/network.jp_ipoe_udp_local_rule.mark")" = 0x10000000/0x10000000 ] || fail local-rule-mark
printf 'ppp-wan.1' > "$U/network.wan.pppname"
udp_split_is_current && fail reply-pppname-change-unseen
apply_udp_split && udp_split_is_current || fail reply-pppname-apply
grep -Fq 'iifname "ppp-wan.1" meta nfproto ipv4 ct state new' "$UDP_SPLIT_NFT" || fail reply-custom-device
[ "$(cat "$U/network.jp_ipoe_udp_route.interface")" = wan ] || fail reply-custom-route
rm "$U/network.wan.pppname"
apply_udp_split || fail restore-default-device
MAPE_IFACE=ip4map
udp_split_is_current && fail reply-mape-rename-unseen
MAPE_IFACE=wan6mape
printf 4601 > "$U/network.jp_ipoe_udp_local_rule.priority"
udp_split_is_current && fail local-rule-drift-unseen
apply_udp_split || fail reapply-reply-only
network_get_device() { [ "$2" = lan ] || return 1; export "$1=br-lan"; }
UDP_VIA_PPPOE=1; OTHER_VIA_PPPOE=1; UDP_PPPOE_EXCLUDE_PORTS='53 123 443'
apply_udp_split || fail apply-all-three
grep -Fq 'iifname "pppoe-wan" meta nfproto ipv4 ct state new ct mark set ct mark | 0x10000000' "$UDP_SPLIT_NFT" || fail all-three-reply
grep -Fq 'iifname "br-lan" meta nfproto ipv4 ct state new ct status & confirmed == 0 meta l4proto udp udp dport != { 53, 123, 443 }' "$UDP_SPLIT_NFT" || fail all-three-udp
grep -Fq 'tcp dport 1723' "$UDP_SPLIT_NFT" || fail all-three-other
grep -Fxq 'chain jp_ipoe_udp_pppoe_post {' "$UDP_SPLIT_NFT" || fail all-three-post-chain
[ "$(grep -c 'meta mark set' "$UDP_SPLIT_NFT")" = 2 ] || fail all-three-restore-count
udp_split_is_current || fail all-three-not-current
REPLY_VIA_PPPOE=0
udp_split_is_current && fail disable-reply-unseen
apply_udp_split || fail disable-reply
grep -q 'jp_ipoe_udp_pppoe_out' "$UDP_SPLIT_NFT" && fail stale-output-chain
grep -q 'pppoe-wan' "$UDP_SPLIT_NFT" && fail stale-pppoe-ingress
[ ! -e "$U/network.jp_ipoe_udp_local_rule" ] || fail stale-local-rule
[ "$(ls "$U" | wc -l)" -eq 8 ] || fail unexpected-uci-after-reply-disable
udp_split_is_current || fail not-current-after-reply-disable
printf rule > "$U/network.jp_ipoe_udp_local_rule"
printf 4599 > "$U/network.jp_ipoe_udp_local_rule.priority"
udp_split_is_current && fail stale-local-rule-drift-unseen
apply_udp_split || fail cleanup-stale-local-rule
[ ! -e "$U/network.jp_ipoe_udp_local_rule" ] || fail stale-local-rule-remained
UDP_VIA_PPPOE=0; OTHER_VIA_PPPOE=0
: > "$U.log"
apply_udp_split || fail disable-after-all-three
[ ! -e "$UDP_SPLIT_NFT" ] && [ -z "$(ls "$U")" ] || fail reply-state-left
grep -Fxq 'fw4 reload' "$U.log" && grep -Fxq 'ubus call network reload' "$U.log" || fail reply-missing-reloads
udp_split_is_current || fail reply-disabled-not-current
`, tuningSetup);

  run('liberal TCP conntrack: persisted and live, restored only when owned, applied on unchanged Apply', String.raw`
P="$TEST_TMP/be_liberal"; echo 0 > "$P"
TCP_BE_LIBERAL=1
apply_tcp_liberal || fail enable
[ "$(cat "$P")" = 1 ] || fail live
grep -Fxq 'net.netfilter.nf_conntrack_tcp_be_liberal=1' "$TCP_LIBERAL_SYSCTL" || fail persisted
TCP_BE_LIBERAL=0
apply_tcp_liberal || fail disable
[ "$(cat "$P")" = 0 ] && [ ! -e "$TCP_LIBERAL_SYSCTL" ] || fail not-restored
echo 1 > "$P"
apply_tcp_liberal || fail foreign
[ "$(cat "$P")" = 1 ] || fail touched-foreign-setting
TCP_LIBERAL_PROC="$TEST_TMP/missing/proc"; TCP_BE_LIBERAL=1
apply_tcp_liberal 2> "$TEST_TMP/liberal-err" && fail ignored-proc-failure
grep -q '^ERROR: Cannot enable nf_conntrack_tcp_be_liberal' "$TEST_TMP/liberal-err" || fail missing-error
TCP_LIBERAL_PROC="$P"
uci() {
 case "$*" in
  '-q get network.'*.auto) return 1 ;;
  'commit jp_ipoe') ;;
  *) fail "unexpected mutation $*" ;;
 esac
}
configuration_is_current() { :; }; refresh_snat_reservations() { :; }
jp_ipoe_config_load() { TCP_BE_LIBERAL=1; }
echo 0 > "$P"
[ "$(cmd_start)" = 'JP_IPOE_UNCHANGED=1' ] || fail unchanged-marker
[ "$(cat "$P")" = 1 ] || fail unchanged-path-skipped
apply_tcp_liberal() { return 1; }
cmd_start 2>/dev/null && fail unchanged-hid-failure
exit 0
`, tuningSetup);

  run('MAP device name: reserve four bytes for map-', `
WAN_DEVICE=eth0; AUTO=1; WAN6_IFACE=wan6
resolve_ipoe_firewall_zone() { echo wan; }
MAPE_IFACE=abcdefghijk
validate_config || fail rejected-15-byte-name
for MAPE_IFACE in abcdefghijkl abcdefghijklm; do
 validate_interface_roles 2>"$TEST_TMP/name-err" && fail accepted-long-name
 grep -q '^ERROR: .*11 characters' "$TEST_TMP/name-err" || fail missing-diagnostic
 validate_config 2>/dev/null && fail config-accepted-long-name
done
exit 0
`, setup);

  assert.match(read('root/usr/sbin/jp-ipoe-setup'), /\tudp_split_is_current \|\| return 1\n\tmss_clamp_is_current \|\| return 1\n/,
    'configuration_is_current must compare the MSS clamp include');
  run('MAP-E MSS clamp: owned include for the MAP device, change detection, pipeline and teardown', String.raw`
L="$TEST_TMP/mss.log"; : > "$L"
nft() { [ "$*" = "list chain inet fw4 $LIVE_CHAIN" ]; }
fw4() {
 [ ! -e "$UDP_SPLIT_NFT" ] && [ ! -e "$MSS_CLAMP_NFT" ] || fail reload-before-unlink
 echo "fw4 $*" >> "$L"
 [ "$BROKEN" != 1 ] || return 1
 LIVE_CHAIN=
}
MAPE_IFACE=wan6mape
mss_clamp_is_current && fail current-before-apply
apply_mss_clamp 2>/dev/null || fail apply
grep -Fxq '	type filter hook forward priority mangle; policy accept;' "$MSS_CLAMP_NFT" || fail hook
grep -Fxq '	type filter hook postrouting priority mangle; policy accept;' "$MSS_CLAMP_NFT" || fail postrouting
grep -Fxq '	oifname "map-wan6mape" tcp flags syn / fin,syn,rst tcp option maxseg size set rt mtu' "$MSS_CLAMP_NFT" || fail egress
grep -Fxq '	iifname "map-wan6mape" tcp flags syn / fin,syn,rst tcp option maxseg size set rt mtu' "$MSS_CLAMP_NFT" || fail ingress
mss_clamp_is_current || fail not-current
[ ! -s "$L" ] || fail reload-before-bringup
MAPE_IFACE=ip4map
mss_clamp_is_current && fail rename-unseen
apply_mss_clamp 2>/dev/null || fail reapply
grep -q 'map-wan6mape' "$MSS_CLAMP_NFT" && fail stale-device
mss_clamp_is_current || fail renamed-not-current
BROKEN=1; LIVE_CHAIN=jp_ipoe_mss_clamp_out
remove_managed_includes 2>/dev/null && fail ignored-reload-failure
[ ! -e "$MSS_CLAMP_NFT" ] || fail file-not-removed
: > "$L"; BROKEN=0
remove_managed_includes 2>/dev/null || fail retry
[ ! -e "$MSS_CLAMP_NFT" ] && grep -Fxq 'fw4 reload' "$L" || fail not-removed
: > "$L"
remove_managed_includes || fail idempotent
[ ! -s "$L" ] || fail needless-reload
: > "$L"; LIVE_CHAIN=jp_ipoe_udp_pppoe_out
remove_managed_includes 2>/dev/null || fail live-output-chain-removal
grep -Fxq 'fw4 reload' "$L" || fail missing-output-chain-reload
: > "$L"; LIVE_CHAIN=jp_ipoe_udp_pppoe_post
remove_managed_includes 2>/dev/null || fail live-post-chain-removal
grep -Fxq 'fw4 reload' "$L" || fail missing-post-chain-reload
setup_firewall() { :; }; setup_pppoe_fallback_metrics() { :; }; apply_udp_split() { :; }
apply_firewall_config 2>/dev/null || fail pipeline
mss_clamp_is_current || fail pipeline-skipped-clamp
echo broken > "$MSS_CLAMP_NFT"; echo broken > "$UDP_SPLIT_NFT"
stop_managed_interfaces() { :; }; remove_managed_config() { fw4 reload; }; remove_udp_split() { :; }
remove_tcp_liberal() { :; }; remove_managed_wan6_state() { :; }
teardown_managed_ipoe 2>/dev/null || fail teardown
[ ! -e "$MSS_CLAMP_NFT" ] || fail teardown-left-clamp
: > "$TEST_TMP/not-a-dir"; MSS_CLAMP_NFT="$TEST_TMP/not-a-dir/clamp.nft"
apply_firewall_config 2> "$TEST_TMP/mss-err" && fail ignored-write-failure
grep -q '^ERROR: Cannot write' "$TEST_TMP/mss-err" || fail missing-error
exit 0
`, tuningSetup);

  // LuCI reaches the script through rpcd file.exec (SIGKILL at its exec
  // timeout, 20s XHR timeout) and a full setup waits minutes for WAN6, so
  // start/repair must run detached with the result readable afterwards.
  run('detached apply: background result marker, live-lock refusal and read-only status', `
APPLY_LOG="$TEST_TMP/apply.log"; LOCK_DIR="$TEST_TMP/apply-lock"
run_detached sh -c 'echo ERROR: worker failed >&2; exit 3'
wait
grep -Fxq 'ERROR: worker failed' "$APPLY_LOG" || fail missing-worker-output
grep -Fxq 'JP_IPOE_APPLY_RC=3' "$APPLY_LOG" || fail missing-exit-code
# rpcd replies only at stdout/stderr EOF: the worker must not hold them.
: > "$APPLY_LOG"; started=$(date +%s)
held="$(run_detached sh -c 'sleep 3; exit 4' 2>&1)"
[ $(( $(date +%s) - started )) -lt 2 ] || fail worker-holds-caller-pipes
[ -z "$held" ] || fail worker-wrote-to-caller
for i in 1 2 3 4 5 6 7 8 9 10; do grep -Fxq 'JP_IPOE_APPLY_RC=4' "$APPLY_LOG" && break; sleep 1; done
grep -Fxq 'JP_IPOE_APPLY_RC=4' "$APPLY_LOG" || fail missing-detached-exit-code
run_detached() { printf 'DETACHED %s\\n' "$*" >> "$TEST_TMP/detach-log"; }
[ "$(cmd_apply start)" = 'JP_IPOE_APPLY=start' ] || fail apply-marker
[ -z "$(cat "$APPLY_LOG")" ] || fail stale-log-not-cleared
grep -Fxq 'DETACHED /usr/sbin/jp-ipoe-setup start' "$TEST_TMP/detach-log" || fail wrong-detached-command
cmd_apply repair >/dev/null || fail apply-repair
grep -Fxq 'DETACHED /usr/sbin/jp-ipoe-setup repair' "$TEST_TMP/detach-log" || fail wrong-repair-command
mkdir -p "$LOCK_DIR"; echo $$ > "$LOCK_DIR/pid"
cmd_apply start 2> "$TEST_TMP/apply-err" && fail ignored-live-lock
grep -q '^ERROR: Another jp-ipoe operation' "$TEST_TMP/apply-err" || fail missing-lock-error
[ "$(grep -c DETACHED "$TEST_TMP/detach-log")" = 2 ] || fail detached-despite-lock
echo 999999 > "$LOCK_DIR/pid"
cmd_apply start >/dev/null || fail stale-lock-blocks-apply
printf 'line\\nJP_IPOE_APPLY_RC=0\\n' > "$APPLY_LOG"
[ "$(cmd_apply_status)" = "$(printf 'line\\nJP_IPOE_APPLY_RC=0')" ] || fail status-output
rm -f "$APPLY_LOG"
[ -z "$(cmd_apply_status)" ] || fail status-without-log
`, setup);

  const locked = run('locked operations attempt PPPoE restoration after both success and failure', `
LOCK_DIR="$TEST_TMP/setup-lock"
restore_stopped_pppoe_fallback() { echo RESTORE; }
operation() { return "$1"; }
for expected in 0 1; do
 run_locked operation "$expected"; actual=$?
 [ "$actual" = "$expected" ] || fail changed-result
 rm -rf "$LOCK_DIR"
done
`, setup);
  assert.equal((locked.match(/RESTORE/g) || []).length, 2);

  run('run_locked: stale lock reclaim verifies PID inside reclaim guard and never removes a new live lock', `
LOCK_DIR="$TEST_TMP/stale-race-lock"
LOCK_WAIT_TIMEOUT=1
restore_stopped_pppoe_fallback() { :; }
# Normal stale lock from dead PID is broken cleanly and leaves no reclaim dir.
mkdir -p "$LOCK_DIR"; echo 999999 > "$LOCK_DIR/pid"
RAN=0; op() { RAN=1; }
run_locked op || fail stale-reclaim
[ "$RAN" = 1 ] && [ ! -e "$LOCK_DIR" ] && [ ! -e "$LOCK_DIR.reclaim" ] || fail stale-leftover
# Simulated race: holder changes to live PID between first check and reclaim check.
mkdir -p "$LOCK_DIR"; echo 999999 > "$LOCK_DIR/pid"
: > "$TEST_TMP/first-read"
cat() {
 if [ "$1" = "$LOCK_DIR/pid" ] && [ -f "$TEST_TMP/first-read" ]; then
  rm -f "$TEST_TMP/first-read"; echo 999999; echo "$$" > "$LOCK_DIR/pid"; return 0
 fi
 command cat "$@"
}
sleep() { :; }
run_locked op 2>/dev/null && fail broke-new-live-lock
[ "$(command cat "$LOCK_DIR/pid")" = "$$" ] || fail overwrote-live-lock
[ ! -e "$LOCK_DIR.reclaim" ] || fail reclaim-leftover
rm -rf "$LOCK_DIR"
exit 0
`, setup);

  for (const [signal, code] of [['HUP', 129], ['INT', 130], ['TERM', 143]]) {
    const lock = tmp + '/signal-lock-' + signal;
    const result = cp.spawnSync('sh', ['-s'], {
      cwd: root, encoding: 'utf8', input: mocks + '\n' + library + '\n' + setup + `
LOCK_DIR='${lock}'
restore_stopped_pppoe_fallback() {
 [ -d "$LOCK_DIR" ] || fail unlocked-before-restore
 echo RESTORE
 kill -${signal} $$
 echo RESTORED
}
operation() { kill -${signal} $$; echo UNSAFE_CONTINUE; }
run_locked operation
echo UNSAFE_RETURN
`
    });
    assert.equal(result.status, code, result.stdout + result.stderr);
    assert.match(result.stdout, /RESTORE\nRESTORED/);
    assert.doesNotMatch(result.stdout, /UNSAFE/);
    assert(!fs.existsSync(lock), 'lock removed only after signal cleanup');
  }
  const foregroundSignal = cp.spawnSync('sh', ['-s'], {
    cwd: root, encoding: 'utf8', input: mocks + '\n' + library + '\n' + setup + `
LOCK_DIR='${tmp}/foreground-signal-lock'
restore_stopped_pppoe_fallback() { echo RESTORE; }
operation() {
 sh -c 'kill -TERM "$1"; sleep 1; [ -d "$2" ] || exit 1; echo CHILD_DONE' sh "$$" "$LOCK_DIR"
 echo UNSAFE_CONTINUE
}
run_locked operation
`
  });
  assert.equal(foregroundSignal.status, 143, foregroundSignal.stdout + foregroundSignal.stderr);
  assert.match(foregroundSignal.stdout, /^CHILD_DONE\nRESTORE\n$/);
  assert(!fs.existsSync(tmp + '/foreground-signal-lock'));
  console.log('PASS HUP/INT/TERM terminate mutation, wait for foreground child, and hold lock through restoration');

  run('locked restoration failure is reported and cleanup releases the lock', `
LOCK_DIR="$TEST_TMP/restore-failure-lock"
operation() { :; }
JP_IPOE_STOPPED_PPPOE=wan
ifup() { return 1; }
run_locked operation && fail hidden-restore-failure
[ ! -d "$LOCK_DIR" ] || fail leftover-lock
`, setup);

  run('IPv6 destinations: canonical LAN GUA only; reject local, WAN, via and invalid input', `
network_get_device() { export "$1=br-lan"; }
ip() { printf '%s\\n' "$ROUTE"; }
ROUTE='2001:db8::10 from :: dev br-lan src 2001:db8::1'
jp_forward6_lan_valid 2001:0db8:0:0:0:0:0:10 || fail global
[ "$JP6_ADDRESS" = 2001:db8::10 ] || fail canonical
for address in fe80::10 fd00::10 ::1 2::10 '2001:db8::10/64' '2001:db8::10;reboot'; do
 if jp_forward6_lan_valid "$address"; then fail unsafe-address; fi
done
for ROUTE in 'local 2001:db8::1 dev lo' '2001:db8::10 dev eth0' '2001:db8::10 via fe80::1 dev br-lan'; do
 if jp_forward6_lan_valid 2001:db8::10; then fail unsafe-route; fi
done
ip() { return 1; }
if jp_forward6_lan_valid 2001:::10; then fail malformed; fi
`, command);

  const v6fixture = `
WAN6_IFACE=wan6
DB_firewall_sections="$DB_firewall_sections jp_ipoe6_saved"
DB_firewall_jp_ipoe6_saved_TYPE=rule
DB_firewall_jp_ipoe6_saved_name=jp_ipoe6_saved
DB_firewall_jp_ipoe6_saved_family=ipv6
DB_firewall_jp_ipoe6_saved_target=ACCEPT
DB_firewall_jp_ipoe6_saved_dest_ip=2001:db8::10
DB_firewall_jp_ipoe6_saved_dest_port=22
DB_firewall_jp_ipoe6_saved_proto=tcp
jp_forward_clean_config() { return 0; }
uci() { echo "$*" >> "$TEST_TMP/v6-log"; }
fw4() { echo "RELOAD $*" >> "$TEST_TMP/v6-log"; }
`;
  run('IPv6 ownership and duplicate protocol checks', `
${v6fixture}
config_load firewall
jp_forward6_owned jp_ipoe6_saved || fail owned
if jp_forward6_owned wan; then fail foreign; fi
JP6_ADDRESS=2001:db8::10; JP6_PORT=22; JP6_PROTO=tcpudp; JP6_DUPLICATE=0
config_foreach jp_forward6_duplicate_cb rule
[ "$JP6_DUPLICATE" = 1 ] || fail duplicate
JP6_PROTO=udp; JP6_DUPLICATE=0
config_foreach jp_forward6_duplicate_cb rule
[ "$JP6_DUPLICATE" = 0 ] || fail protocol
DB_firewall_jp_ipoe6_saved_target=DROP
if jp_forward6_owned jp_ipoe6_saved; then fail foreign-target; fi
`, command);

  fs.writeFileSync(tmp + '/v6-log', '');
  run('IPv6 add uses native firewall only and does not require MAP-E', `
${v6fixture}
DB_firewall_sections='wan lan'
network_is_up() { [ "$1" = wan6 ]; }
network_get_device() { export "$1=br-lan"; }
ip() { echo '2001:db8::10 dev br-lan'; }
uci() { case "$*" in '-q get '*) return 1;; esac; echo "$*" >> "$TEST_TMP/v6-log"; }
nft() { echo 'comment "!fw4: jp_ipoe6_00000000000000000000000000000001"'; }
jp_forward_refresh_snat() { fail snat; }
jp_forward_runtime() { fail mape; }
jp_forward6_add tcpudp 2001:db8::10 22 || fail add
`, command);
  let v6log = fs.readFileSync(tmp + '/v6-log', 'utf8');
  assert.match(v6log, /\.family=ipv6/);
  assert.match(v6log, /\.target=ACCEPT/);
  assert.match(v6log, /\.proto=tcp udp/);
  assert.doesNotMatch(v6log, /DNAT|SNAT|set network\.|set jp_ipoe\./);
  assert(v6log.indexOf('commit firewall') < v6log.indexOf('RELOAD reload'));

  for (const [name, fw4rc, nftrc] of [['withdrawn', 0, 1], ['reload failure', 1, 1], ['still installed', 0, 0], ['nft unavailable', 0, 2]]) {
    fs.writeFileSync(tmp + '/v6-log', '');
    run('IPv6 removal: ' + name, `
${v6fixture}
fw4() { echo RELOAD >> "$TEST_TMP/v6-log"; return ${fw4rc}; }
jp_forward6_installed() { echo INSPECT >> "$TEST_TMP/v6-log"; return ${nftrc}; }
jp_forward6_remove jp_ipoe6_saved
rc=$?
[ "$rc" ${name === 'withdrawn' ? '=' : '!='} 0 ] || fail result
`, command);
    v6log = fs.readFileSync(tmp + '/v6-log', 'utf8');
    assert(v6log.indexOf('.enabled=0') < v6log.indexOf('RELOAD'));
    if (name === 'withdrawn') assert(v6log.indexOf('INSPECT') < v6log.indexOf('delete firewall.jp_ipoe6_saved'));
    else assert.doesNotMatch(v6log, /delete firewall\./);
  }

  run('IPv6 installed check distinguishes missing rule from unreadable nft state', `
nft() { echo 'comment "!fw4: jp_ipoe6_saved"'; }
jp_forward6_installed jp_ipoe6_saved || fail present
jp_forward6_installed jp_ipoe6_other; [ "$?" = 1 ] || fail absent
nft() { return 1; }
jp_forward6_installed jp_ipoe6_saved; [ "$?" = 2 ] || fail unknown
`, command);

  for (const p of ['root/usr/share/jp-ipoe/forward.sh', 'root/usr/share/jp-ipoe/config.sh',
    'root/usr/libexec/jp-ipoe-forward', 'root/usr/libexec/jp-ipoe-map-nft', 'root/usr/libexec/jp-ipoe-info',
    'root/lib/netifd/proto/jpipoe.sh', 'root/usr/sbin/jp-ipoe-setup', 'root/etc/init.d/jp_ipoe',
    'root/etc/hotplug.d/iface/95-jp-ipoe']) {
    const r = cp.spawnSync('sh', ['-n', p], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, p + '\n' + r.stderr);
  }
  run('init lifecycle: start, stop and boot pass expected procd flags', `
for DB_jp_ipoe_config_enabled in 0 1; do
 CALLS=''
 shutdown || fail shutdown
 [ -z "$CALLS" ] || fail shutdown-called-stop
 CALLS=''
 stop_service || fail ordinary-stop
 [ "$CALLS" = stop ] || fail ordinary-stop-skipped
 CALLS=''
 start_service || fail ordinary-start
 if [ "$DB_jp_ipoe_config_enabled" = 1 ]; then
  [ "$CALLS" = 'start' ] || fail enabled-start-did-not-start
 else
  [ -z "$CALLS" ] || fail disabled-start-started
 fi
 CALLS=''
 boot || fail boot
 if [ "$DB_jp_ipoe_config_enabled" = 1 ]; then
  [ "$CALLS" = boot ] || fail boot-action-changed
  [ "$ENV" = JP_IPOE_SYSLOG_ONLY=1 ] || fail procd-logs-twice
 else
  [ -z "$CALLS" ] || fail disabled-boot-started
 fi
done
`, read('root/etc/init.d/jp_ipoe').replaceAll('/usr/sbin/jp-ipoe-setup', 'setup_mock') + `
setup_mock() { CALLS="$*"; }
procd_open_instance() { :; }; procd_close_instance() { :; }
procd_set_param() { [ "$1" != command ] || CALLS="$3"; [ "$1" != env ] || ENV="$2"; return 0; }
start() { start_service "$@"; }
`);

  const makefile = read('Makefile');
  assert.equal((makefile.match(/^include .*\/luci\.mk$/gm) || []).length, 1);
  assert.doesNotMatch(makefile, /\$\(\s*call\s+BuildPackage[, ]/);
  assert.match(makefile, /call (Build\/DefaultTargets|BuildPackage|KernelPackage)/,
    'include/scan.mk must discover the package before make expands luci.mk');
  assert.match(makefile, /^LUCI_DESCRIPTION:=\S.+$/m);
  assert(makefile.indexOf('include $(TOPDIR)/feeds/luci/luci.mk') > makefile.lastIndexOf('\nendef'),
    'define custom package hooks before luci.mk registers the package');
  const postinst = makefile.match(/define Package\/.*\/postinst\n([\s\S]*?)\nendef/)[1].replaceAll('$$', '$');
  const postinstCheck = cp.spawnSync('sh', ['-n'], { input: postinst, encoding: 'utf8' });
  assert.equal(postinstCheck.status, 0, postinstCheck.stderr);
  const prerm = makefile.match(/define Package\/.*\/prerm\n([\s\S]*?)\nendef/)[1].replaceAll('$$', '$');
  const prermCheck = cp.spawnSync('sh', ['-n'], { input: prerm, encoding: 'utf8' });
  assert.equal(prermCheck.status, 0, prermCheck.stderr);
  console.log('PASS LuCI scan signature, single registration, description, hook ordering and package hook syntax');

  fs.writeFileSync(path.join(tmp, 'postinst.sh'), postinst, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'prerm.sh'), prerm, { mode: 0o755 });
  // Real uninstall action and hook, redirecting only device paths. The dump
  // remains up=false while teardown is delayed, as netifd's IFS_TEARDOWN does.
  const livePrerm = prerm.replace('/usr/sbin/jp-ipoe-setup', 'setup_hook');
  const uninstallSetup = setup.replace('sh /usr/libexec/jp-ipoe-map-nft teardown', 'snat_cleanup_mock teardown');
  const initForUninstall = read('root/etc/init.d/jp_ipoe').replaceAll('/usr/sbin/jp-ipoe-setup', 'setup_hook');
  run('live prerm: async teardown barrier, masked init errors, SNAT proof and image-root isolation', `
LOCK_DIR="$TEST_TMP/uninstall-lock"; LOCK_WAIT_TIMEOUT=0; UNINSTALL_WAIT_TIMEOUT=2
cmd_stop() { echo stop >> "$TEST_TMP/remove-order"; MAPE_IFACE=ip4map; return "$STOP_RC"; }
setup_hook() { case "$1" in stop) cmd_stop;; uninstall) run_locked cmd_uninstall;; *) fail wrong-action;; esac; }
# OpenWrt 25.12/SNAPSHOT rc.common procd stop semantics: later commands mask the
# stop_service exit. Keep the real init stop_service above, not a return-code proxy.
procd_lock() { :; }; procd_kill() { :; }
rc_common_stop() {
 procd_lock
 stop_service "$@"
 procd_kill "$(basename \${basescript:-$initscript})" "$1"
 if eval "type service_stopped" 2>/dev/null >/dev/null; then
  service_stopped
 fi
}
ubus() {
 case "$*" in
  'call network.interface dump') [ "$DUMP_FAIL" = 0 ] || return 1; command cat "$TEST_TMP/remove-dump";;
  'call network.interface.ip4map remove') echo remove >> "$TEST_TMP/remove-order"; [ "$REMOVE_FAIL" = 0 ];;
  *) fail "unexpected ubus $*";;
 esac
}
sleep() {
 TICKS=$((TICKS + 1)); echo tick >> "$TEST_TMP/remove-order"
 if [ "$STUCK" = 0 ] && [ "$TICKS" = 2 ]; then
  echo teardown >> "$TEST_TMP/remove-order"
  echo '{"interface":[]}' > "$TEST_TMP/remove-dump"
 fi
}
snat_cleanup_mock() {
 [ "$*" = 'teardown ip4map' ] || fail wrong-table
 echo cleanup >> "$TEST_TMP/remove-order"
 [ "$CLEAN_FAIL" = 0 ] || return 1
 echo 'table inet jpipoe_foreign' > "$TEST_TMP/remove-tables"
}
nft() {
 [ "$*" = 'list tables' ] || fail unexpected-nft
 [ "$NFT_FAIL" = 0 ] || return 1
 command cat "$TEST_TMP/remove-tables"
}
for scenario in delayed absent stop_fail timeout bad_dump dump_fail parser_fail remove_fail cleanup_fail nft_fail lock_fail; do
 STOP_RC=0; STUCK=0; DUMP_FAIL=0; REMOVE_FAIL=0; CLEAN_FAIL=0; NFT_FAIL=0; TICKS=0; MOCK_JSON_FAIL=''
 initscript=/etc/init.d/jp_ipoe
 : > "$TEST_TMP/remove-order"
 echo '{"interface":[{"interface":"ip4map","up":false}]}' > "$TEST_TMP/remove-dump"
 printf '%s\\n' 'table inet jpipoe_ip4map' 'table inet jpipoe_foreign' > "$TEST_TMP/remove-tables"
 case "$scenario" in
  absent) echo '{"interface":[]}' > "$TEST_TMP/remove-dump";;
  stop_fail) STOP_RC=42
   rc_common_stop; [ "$?" = 0 ] || fail expected-rc-common-masking
   : > "$TEST_TMP/remove-order";;
  timeout) STUCK=1;;
  bad_dump) echo '{}' > "$TEST_TMP/remove-dump";;
  dump_fail) DUMP_FAIL=1;;
  parser_fail) MOCK_JSON_FAIL=1;;
  remove_fail) REMOVE_FAIL=1;;
  cleanup_fail) CLEAN_FAIL=1;;
  nft_fail) NFT_FAIL=1;;
  lock_fail) mkdir "$LOCK_DIR"; echo $$ > "$LOCK_DIR/pid";;
 esac
 ( ${livePrerm} ) 2> "$TEST_TMP/remove-error"; rc=$?
 order="$(tr '\\n' ' ' < "$TEST_TMP/remove-order")"
 case "$scenario" in
  delayed) [ "$rc" = 0 ] && [ "$order" = 'stop remove tick tick teardown cleanup ' ] || fail "async rc=$rc order=$order: $(command cat "$TEST_TMP/remove-error")";;
  absent) [ "$rc" = 0 ] && [ "$order" = 'stop cleanup ' ] || fail "absent order $order";;
  *) [ "$rc" != 0 ] || fail "ignored $scenario"
   grep -q '^ERROR: JP IPoE uninstall cleanup failed; partial' "$TEST_TMP/remove-error" || fail missing-partial-error;;
 esac
 case "$scenario" in
  stop_fail|lock_fail) grep -Eq '^(remove|cleanup)$' "$TEST_TMP/remove-order" && fail cleanup-without-guarded-stop;;
  *) grep -q '^cleanup$' "$TEST_TMP/remove-order" || fail missing-best-effort-cleanup;;
 esac
 if [ "$scenario" = timeout ]; then
  [ "$order" = 'stop remove tick tick cleanup ' ] || fail timeout-order
  grep -q '^ERROR: MAP-E teardown did not finish' "$TEST_TMP/remove-error" || fail timeout-not-reported
 fi
 if [ "$scenario" != cleanup_fail ] && [ "$scenario" != stop_fail ] && [ "$scenario" != lock_fail ]; then
  grep -q '^table inet jpipoe_ip4map$' "$TEST_TMP/remove-tables" && fail stale-owned-table
 fi
 grep -q '^table inet jpipoe_foreign$' "$TEST_TMP/remove-tables" || fail foreign-table-changed
 if [ "$scenario" = lock_fail ]; then rm -rf "$LOCK_DIR"; else [ ! -d "$LOCK_DIR" ] || fail leaked-lock; fi
done
: > "$TEST_TMP/remove-order"
(
 IPKG_INSTROOT=/image-root
 ${livePrerm}
) || fail image
[ ! -s "$TEST_TMP/remove-order" ] || fail image-stopped-host
`, uninstallSetup + '\n' + initForUninstall);

  assert.doesNotMatch(postinst + prerm, /map\.sh/, 'package hooks never touch the stock map.sh');
  assert.doesNotMatch(postinst, /jp-ipoe-setup/, 'postinst leaves MAP-E to the service start');
  const livePostinst = postinst
    .replaceAll('/tmp/luci-', tmp + '/luci-')
    .replace('/etc/init.d/rpcd reload', 'echo rpcd >> "$TEST_TMP/postinst-log"');
  run('package hooks: live postinst refreshes LuCI only; an image root leaves the host alone', `
: > "$TEST_TMP/postinst-log"
( ${livePostinst} ) || fail live-postinst
[ "$(tr '\\n' ' ' < "$TEST_TMP/postinst-log")" = 'rpcd ' ] || fail "live postinst log"
: > "$TEST_TMP/postinst-log"
IPKG_INSTROOT=/image-root sh "$TEST_TMP/postinst.sh" || fail image-postinst
[ ! -s "$TEST_TMP/postinst-log" ] || fail image-postinst-touched-host
`);

  run('protocol handler: restart the network service only when netifd has not loaded jpipoe', `
NETIFD_STATE="$TEST_TMP/proto-netifd"; PROTO_LOAD_TIMEOUT=3
JP_IPOE_PROTO_HANDLER="$TEST_TMP/jpipoe.sh"
HANDLERS="$TEST_TMP/proto-handlers"; LOG="$TEST_TMP/proto-log"
ubus() {
 [ "$*" = 'call network get_proto_handlers' ] || fail "unexpected ubus $*"
 [ -f "$HANDLERS" ] || return 4
 command cat "$HANDLERS"
}
jsonfilter() { [ "$*" = '-e @.jpipoe' ] || fail "unexpected jsonfilter $*"; grep -q '"jpipoe"' && echo '{ }'; }
network_restart_mock() { echo restart >> "$LOG"; [ "$RESTART_RC" = 0 ] || return 1; echo "$AFTER_RESTART" > "$HANDLERS"; }
sleep() { echo tick >> "$LOG"; [ -z "$AFTER_TICK" ] || echo "$AFTER_TICK" > "$HANDLERS"; }
for scenario in loaded restart late never down missing restart_fail; do
 RESTART_RC=0; AFTER_RESTART='{"map":{},"jpipoe":{}}'; AFTER_TICK=''
 echo '{"map":{}}' > "$HANDLERS"; : > "$LOG"; : > "$JP_IPOE_PROTO_HANDLER"
 echo 'access6 ip4map 1:2' > "$NETIFD_STATE"
 case "$scenario" in
  loaded) echo '{"map":{},"jpipoe":{}}' > "$HANDLERS";;
  late) AFTER_RESTART='{"map":{}}'; AFTER_TICK='{"jpipoe":{}}';;
  never) AFTER_RESTART='{"map":{}}';;
  down) rm -f "$HANDLERS";;
  missing) rm -f "$JP_IPOE_PROTO_HANDLER";;
  restart_fail) RESTART_RC=1;;
 esac
 ensure_jpipoe_protocol 2> "$TEST_TMP/proto-err"; rc=$?
 log="$(tr '\\n' ' ' < "$LOG")"
 case "$scenario" in
  loaded) [ "$rc/$log" = '0/' ] && [ -f "$NETIFD_STATE" ] || fail "loaded $rc/$log";;
  restart) [ "$rc/$log" = '0/restart ' ] && [ ! -e "$NETIFD_STATE" ] || fail "restart $rc/$log";;
  late) [ "$rc/$log" = '0/restart tick ' ] || fail "late $rc/$log";;
  never) [ "$rc/$log" = '1/restart tick tick tick ' ] &&
   grep -q '^ERROR: netifd did not load the jpipoe' "$TEST_TMP/proto-err" || fail "never $rc/$log";;
  down) [ "$rc/$log" = '1/' ] && [ -f "$NETIFD_STATE" ] &&
   grep -q '^ERROR: netifd is not responding' "$TEST_TMP/proto-err" || fail "down $rc/$log";;
  missing) [ "$rc/$log" = '1/' ] && grep -q 'reinstall luci-app-jp-ipoe' "$TEST_TMP/proto-err" || fail "missing $rc/$log";;
  restart_fail) [ "$rc/$log" = '1/restart ' ] &&
   grep -q '^ERROR: Failed to restart the network service' "$TEST_TMP/proto-err" || fail "restart_fail $rc/$log";;
 esac
done
exit 0
`, setup.replace('/etc/init.d/network restart', 'network_restart_mock'));

  run('forward runtime: only a jpipoe section counts as running', `
MAPE_IFACE=ip4map
uci() { [ "$*" = '-q get network.ip4map.proto' ] || fail "unexpected uci $*"; echo "$PROTO"; }
network_flush_cache() { :; }
network_is_up() { echo checked >> "$TEST_TMP/runtime-log"; return 1; }
for PROTO in jpipoe map dhcpv6 ''; do
 : > "$TEST_TMP/runtime-log"
 jp_forward_runtime && fail "down MAP-E counted as running for $PROTO"
 if [ "$PROTO" = jpipoe ]; then
  [ -s "$TEST_TMP/runtime-log" ] || fail rejected-jpipoe
 else
  [ ! -s "$TEST_TMP/runtime-log" ] || fail "accepted $PROTO"
 fi
done
exit 0
`, command);

  const protoJs = read('htdocs/luci-static/resources/protocol/jpipoe.js');
  const protocols = {}, virtualPatterns = [], errorCodes = {};
  new Function('network', 'form', 'L', '_', protoJs)({
    registerPatternVirtual: re => virtualPatterns.push(re),
    registerErrorCode: (code, message) => { errorCodes[code] = message; },
    registerProtocol: (name, proto) => (protocols[name] = proto),
    getIfnameOf: ifname => ifname
  }, { DummyValue: 'DummyValue' }, { url: p => '/cgi-bin/luci/' + p }, text => text);
  const jpProto = protocols.jpipoe;
  assert(jpProto, 'LuCI registers the jpipoe protocol');
  assert(virtualPatterns.some(re => re.test('map-ip4map')), 'map-<section> is a virtual tunnel device');
  const handlerText = read('root/lib/netifd/proto/jpipoe.sh');
  const handlerCodes = [...handlerText.matchAll(/proto_notify_error "\$cfg" "([A-Z_]+)"/g)].map(m => m[1]);
  assert(handlerCodes.length >= 5, 'handler error codes found');
  for (const code of handlerCodes) assert(errorCodes[code], `LuCI explains handler error ${code}`);
  assert.equal(jpProto.getIfname.call({ _ubus: () => null, sid: 'ip4map' }), 'map-ip4map');
  assert.equal(jpProto.getIfname.call({ _ubus: () => 'map-live', sid: 'ip4map' }), 'map-live');
  assert(jpProto.isVirtual() && jpProto.isFloating() && jpProto.getDevices() === null);
  assert(jpProto.containsDevice.call({ getIfname: () => 'map-ip4map' }, 'map-ip4map'));
  const protoOptions = [];
  jpProto.renderFormOptions({ taboption: (tab, type, name, title) => {
    const o = { tab, type, name, title };
    protoOptions.push(o);
    return o;
  } });
  assert.equal(protoOptions.length, 1);
  assert.equal(protoOptions[0].type, 'DummyValue', 'Network > Interfaces offers no editable MAP-E options');
  assert.equal(protoOptions[0].href, '/cgi-bin/luci/admin/network/jp_ipoe');
  assert.match(handlerText, /^\tadd_protocol jpipoe$/m);
  assert.match(handlerText, /^proto_jpipoe_setup\(\) \{$/m);
  assert.match(read('root/usr/sbin/jp-ipoe-setup'), /^JP_IPOE_PROTO="jpipoe"$/m);
  console.log('PASS LuCI jpipoe protocol view, error codes and protocol name');

  const js = read('htdocs/luci-static/resources/view/jp_ipoe/config.js');
  const wan6Field = js.match(/o = s\.option\(widgets.NetworkSelect, 'wan6_iface',[\s\S]*?(?=\n\n)/);
  assert(wan6Field, 'WAN6 keeps the stock network selector');
  assert.match(wan6Field[0], /o\.default = 'wan6';/);
  assert.match(wan6Field[0], /o\.nocreate = false;/, 'WAN6 must allow a not-yet-created interface name');
  console.log('PASS WAN6 selector structure: existing interfaces, custom names and wan6 default');
  assert.match(js, /s\.option\(form\.Flag, 'other_via_pppoe',[^\n]*\n\s*o\.default = o\.disabled;\n\s*o\.rmempty = false;/);
  assert.match(js, /s\.option\(form\.Flag, 'reply_via_pppoe',[^\n]*\n\s*o\.default = o\.disabled;\n\s*o\.rmempty = false;/);
  // The form must refuse what validate_config refuses (LuCI port() takes 0, 080).
  const portListValidator = js.match(/\nfunction validatePortList\([\s\S]*?\n\}/);
  assert(portListValidator, 'port list fields share a backend-matching validator');
  for (const option of ['dont_snat_to', 'udp_pppoe_exclude_ports'])
    assert.match(js, new RegExp(`'${option}'[^\\n]*\\n(?:\\t\\to\\.[^\\n]*\\n)*?\\t\\to\\.validate = validatePortList;`),
      `${option} uses the backend-matching validator`);
  const checkReserved = new Function('_', portListValidator[0] + '\nreturn validatePortList;')(text => text);
  for (const value of ['', undefined, '2938', '2938 7088 10233', '65535', '  2938  '])
    assert.equal(checkReserved('cfg', value), true, `rejected ${value}`);
  for (const value of ['0', '65536', '2938-3000', 'abc', '080', '2938,7088', '2938.5', '100000'])
    assert.notEqual(checkReserved('cfg', value), true, `accepted ${value}`);
  console.log('PASS reserved IPv4 ports form validation matches the backend');
  let modal, notifications = 0, executions = 0;
  const messages = [], elements = {};
  let executeCommand = () => { executions++; throw new Error('Unexpected duplicate submission'); };
  let hostHintsReply = {};
  const hostHintCalls = [];
  const rpcMock = {
    declare: (spec) => (...args) => {
      if (spec.object === 'luci-rpc' && spec.method === 'getHostHints') {
        assert.deepEqual(spec.expect, { '': {} });
        assert.equal(spec.reject, true, 'RPC failures must reach manual-entry warning');
        assert.deepEqual(args, []);
        hostHintCalls.push(spec.method);
        return hostHintsReply instanceof Error ? Promise.reject(hostHintsReply) : Promise.resolve(hostHintsReply);
      }
      if (spec.object === 'session' && spec.method === 'access')
        return Promise.resolve(view.canWrite !== false);
      if (spec.object === 'uci' && spec.method === 'commit') {
        return Promise.resolve(0);
      }
      return Promise.reject(new Error('unexpected rpc ' + spec.object + '.' + spec.method));
    }
  };
  const uciMock = { set: () => {}, save: () => Promise.resolve(), load: () => Promise.resolve(),
    apply: () => { throw new Error('must not apply unrelated UCI packages'); } };
  const view = new Function('view', 'ui', 'E', '_', 'fs', 'document', 'rpc', 'uci', 'window', js)(
    { extend: value => value },
    { showModal: (title, nodes) => { modal = nodes; }, hideModal: () => {},
      addNotification: (title, node, style) => {
        assert(['warning', 'error'].includes(style), 'only warnings/errors stay until dismissed');
        notifications++; messages.push(node.children ?? node.attrs);
      },
      addTimeLimitedNotification: (title, node, timeout, style) => {
        assert([5000, 10000].includes(timeout), 'transient notices use the known durations');
        assert.equal(style, 'info');
        notifications++; messages.push(node.children ?? node.attrs);
      },
      createHandlerFn: (owner, fn) => (typeof fn === 'string' ? owner[fn] : fn).bind(owner) },
    (tag, attrs, children) => ({ tag, attrs, children }), text => text,
    { exec: (...args) => executeCommand(...args) },
    { getElementById: id => elements[id] },
    rpcMock, uciMock, { confirm: () => true, setTimeout: (fn) => fn() }
  );
  // The mock rejects service.list, as rpcd does without write access.
  await view.load();
  assert.deepEqual(view.services, {}, 'the form loads without the service list');
  view.forwardBusy = true;
  view.confirmForward([]);
  assert.equal(notifications, 1);
  assert.equal(modal, undefined);
  view.forwardBusy = false;
  view.confirmForward(['forward_remove', 'saved'], { proto: 'tcpudp', public_ip: '203.0.113.1',
    external_port: '1001', internal_ip: '192.168.1.10', internal_port: '8080' });
  assert.match(modal[0].children, /TCP \+ UDP: 203\.0\.113\.1:1001 → 192\.168\.1\.10:8080/);
  const modalText = () => modal.filter(node => node.tag === 'p').map(node => node.children).join('\n');
  assert.match(modalText(), /Existing sessions or other firewall rules may still allow access/);
  view.forwardBusy = true;
  modal[modal.length - 1].children[2].attrs.click();
  assert.equal(executions, 0);
  console.log('PASS forwarding UI target confirmation and duplicate-submit guard');
  const nodes = [];
  function collect(node) {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!node || typeof node !== 'object') return;
    nodes.push(node);
    collect(node.children);
  }
  collect(view.renderForwardPanel());
  const details = nodes.filter(node => node.tag === 'details');
  assert.equal(details.length, 2);
  assert(details.every(node => !Object.hasOwn(node.attrs, 'open')), 'technical details start collapsed');
  assert.equal(nodes.find(node => node.attrs.id === 'jp-forward-portsets').tag, 'ul');
  assert.equal(nodes.filter(node => node.attrs.class === 'jp-forward-field').length, 7);
  console.log('PASS forwarding UI collapsed details, range list and compact fields');
  for (const id of ['device', 'family', 'ip', 'port', 'ip6', 'ip6-options', 'ip-field', 'port-field', 'ip6-field'])
    elements['jp-forward-' + id] = { value: '', disabled: false, style: {}, appendChild: () => {} };
  hostHintsReply = { 'aa:bb:cc:dd:ee:ff': { name: 'desktop', ipaddrs: ['192.168.1.10'], ip6addrs: ['fe80::10', 'fd00::10', '2001:db8::10'] } };
  const deviceOptions = [];
  const deviceSelect = elements['jp-forward-device'];
  deviceSelect.appendChild = node => deviceOptions.push(node);
  Object.defineProperty(deviceSelect, 'textContent', { set() { deviceOptions.length = 0; } });
  deviceSelect.value = 'aa:bb:cc:dd:ee:ff';
  view.canWrite = false;
  await view.loadForwardDevices();
  assert.deepEqual(hostHintCalls, ['getHostHints']);
  assert.equal(executions, 0, 'host hints must not use fs.exec');
  assert.deepEqual(view.forwardDevices, hostHintsReply);
  assert.deepEqual(deviceOptions.map(n => n.attrs.value), ['', 'aa:bb:cc:dd:ee:ff']);
  assert.match(deviceOptions[1].children, /desktop.*aa:bb:cc:dd:ee:ff.*192\.168\.1\.10/);
  assert.equal(deviceSelect.value, 'aa:bb:cc:dd:ee:ff', 'refresh preserves selected device');
  view.selectForwardDevice();
  assert.equal(elements['jp-forward-ip'].value, '192.168.1.10');
  assert.equal(elements['jp-forward-ip6'].value, '2001:db8::10');
  hostHintsReply = {};
  await view.loadForwardDevices();
  assert.deepEqual(deviceOptions.map(n => n.attrs.value), [''], 'empty hints retain manual input');
  hostHintsReply = new Error('permission denied');
  await view.loadForwardDevices();
  assert(messages.some(m => /Unable to load devices. Enter addresses manually/.test(m)));
  assert.equal(elements['jp-forward-ip'].value, '192.168.1.10', 'RPC failure must not erase address input');
  view.canWrite = true;
  console.log('PASS direct host-hints RPC: read-only access, options, selection, empty result and manual-entry fallback');
  for (const family of ['ipv4', 'ipv6', 'dual']) {
    elements['jp-forward-family'].value = family;
    view.updateForwardFamily();
    assert.equal(elements['jp-forward-ip'].disabled, family === 'ipv6');
    assert.equal(elements['jp-forward-port'].disabled, family === 'ipv6');
    assert.equal(elements['jp-forward-ip6'].disabled, family === 'ipv4');
  }
  assert.equal(view.forwardEndpoint('2001:db8::10', '22'), '[2001:db8::10]:22');
  const dual = [['forward_add', 'tcp', '192.168.1.10', '22', '1001'], ['forward_add6', 'tcp', '2001:db8::10', '22']];
  view.loadForwards = () => Promise.resolve();
  for (const failAt of [null, 'forward_add', 'forward_add6']) {
    const calls = [];
    executeCommand = (file, args) => {
      calls.push(args[0]);
      return Promise.resolve({ code: args[0] === failAt ? 1 : 0, stderr: 'ERROR: test failure',
        stdout: JSON.stringify({ public_ip: args[2], external_port: args[4] || args[3] }) });
    };
    view.forwardBusy = false;
    view.confirmForward(dual);
    for (const warning of [
      /MAP-E is not restarted and existing connections are kept/,
      /exposes the LAN service to the Internet.*Secure the service first/,
      /local checks cannot guarantee that it stays reachable/,
      /IPv6 rules stay after MAP-E is stopped and after this package is uninstalled/,
      /Delete them here or under Firewall traffic rules, and recreate them if the device IPv6 address changes/,
      /two separate rules, IPv4 first\. If IPv4 fails, IPv6 is not added; a rule that was already saved is kept\. Check the list before retrying/
    ]) assert.match(modalText(), warning, 'concise copy must retain the safety warning');
    await modal[modal.length - 1].children[2].attrs.click();
    assert.deepEqual(calls, failAt === 'forward_add' ? ['forward_add'] : ['forward_add', 'forward_add6']);
    assert.equal(view.forwardBusy, false);
    if (failAt) assert(messages.some(message => /Some changes may have been saved/.test(message)));
  }
  console.log('PASS device selection, IPv6 address filtering, family controls and dual-stack partial failures');

  nodes.length = 0;
  collect(view.renderStatusPanel());
  const statusNote = nodes.filter(node => node.tag === 'p').map(node => node.children).join('\n');
  assert.match(statusNote, /counters cover the whole router and are cumulative/);
  assert.match(statusNote, /do not measure MAP-E port usage or Internet packet loss.*Unavailable means the value could not be read, not zero/);
  assert.match(nodes.find(node => node.tag === 'table').attrs.style, /table-layout:fixed.*overflow-wrap:anywhere/,
    'expanded ranges must not squeeze labels or overflow narrow screens');
  const rangeDetails = nodes.filter(node => node.tag === 'details');
  assert.equal(rangeDetails.length, 1, 'status port ranges use a native disclosure');
  const rangeDetail = rangeDetails[0];
  assert(!Object.hasOwn(rangeDetail.attrs, 'open'), 'status ranges start collapsed');
  const rangeSummary = rangeDetail.children[0];
  assert.equal(rangeSummary.tag, 'summary');
  assert.equal(rangeSummary.attrs.id, 's-port-info-summary');
  assert.equal(rangeSummary.children, 'Unavailable');
  const rangeValue = nodes.find(node => node.attrs.id === 's-port-info');
  assert.equal(rangeDetail.children[1], rangeValue, 'refresh only updates the disclosure content');
  assert.equal(rangeValue.attrs.tabindex, '0', 'scrollable ranges are keyboard accessible');
  assert.equal(rangeValue.attrs['aria-label'], 'Assigned Port Ranges');
  assert.match(rangeValue.attrs.style, /max-height:12rem/);
  assert.match(rangeValue.attrs.style, /overflow:auto/);
  assert.match(rangeValue.attrs.style, /overflow-wrap:anywhere/);
  const longRanges = Array.from({ length: 63 }, (_, i) => `${(i + 1) * 1024 + 224}-${(i + 1) * 1024 + 239}`).join(' ');
  const fields = view.statusFields();
  for (const field of fields) elements[field.id] = { textContent: '', style: {} };
  for (const node of [rangeValue, rangeSummary]) {
    node.style = {};
    Object.defineProperty(node, 'textContent', {
      get() { return this.children; }, set(value) { this.children = value; }
    });
    elements[node.attrs.id] = node;
  }
  for (const [input, expected] of [
    ['1248-1263 2272-2287', 'Ranges: 2 · Assigned ports: 32'],
    ['2272-2287\t1248-1263\n', 'Ranges: 2 · Assigned ports: 32'],
    ['1-65535', 'Ranges: 1 · Assigned ports: 65535'],
    ['65535', 'Ranges: 1 · Assigned ports: 1'],
    ['', 'Unavailable'], ['  ', 'Unavailable'],
    [undefined, 'Unavailable'], [null, 'Unavailable'], ['-', 'Unavailable'],
    ['Unavailable', 'Unavailable'],
    ['0', 'Unknown'],
    ['65536', 'Unknown'], ['9-2', 'Unknown'], ['bad', 'Unknown'],
    ['<img src=x onerror=alert(1)>', 'Unknown'], ['"80', 'Unknown'],
    [true, 'Unknown']
  ]) assert.equal(view.portRangeSummary(input), expected, 'range summary for '+JSON.stringify(input));
  let statusCalls = 0;
  let statusReply = { code: 0, stdout: JSON.stringify({ mape_state: 'up', port_info: longRanges, conntrack: {
    count: '0', max: '30720', insert_failed: '7000000000', drop: '0', early_drop: '0'
  } }) };
  executeCommand = (file, args) => {
    assert.equal(file, '/usr/libexec/jp-ipoe-readonly');
    assert.deepEqual(args, ['status']);
    statusCalls++;
    return statusReply instanceof Error ? Promise.reject(statusReply) : Promise.resolve(statusReply);
  };
  view.activeTab = 'config';
  await view.updateStatus();
  assert.equal(statusCalls, 0, 'hidden Status tab must not inspect kernel state');
  view.activeTab = 'status';
  await view.updateStatus();
  assert.equal(elements['s-ct-count'].textContent, '0 / 30720');
  assert.equal(elements['s-ct-insert-failed'].textContent, '7000000000');
  assert.equal(elements['s-ct-insert-failed'].style.color, '', 'historical global errors are not a red MAP-E fault');
  assert.equal(elements['s-ct-drop'].textContent, '0');
  assert.equal(rangeValue.textContent, longRanges, 'all port ranges remain available, not truncated');
  assert.equal(rangeSummary.textContent, 'Ranges: 63 · Assigned ports: 1008', 'count assigned ports, not free or unreserved capacity');
  rangeDetail.open = true;
  statusReply = { code: 0, stdout: JSON.stringify({ mape_state: 'up', port_info: '80 443 5000-5002' }) };
  await view.updateStatus();
  assert.equal(rangeDetail.open, true, 'polling must not reset the expanded state');
  assert.equal(rangeDetail.children[1], rangeValue, 'polling must not replace the disclosure');
  assert.equal(rangeSummary.textContent, 'Ranges: 3 · Assigned ports: 5');
  assert.equal(rangeValue.textContent, '80 443 5000-5002');
  statusReply = { code: 0, stdout: '{"mape_state":"up","port_info":"malformed range"}' };
  await view.updateStatus();
  assert.equal(rangeSummary.textContent, 'Unknown', 'invalid data must not retain old counts');
  assert.equal(rangeValue.textContent, 'malformed range', 'keep raw details as text');
  const dropField = fields.find(field => field.id === 's-ct-drop');
  for (const drop of [undefined, null, '', 'bad', -1, [0], {}])
    assert.equal(dropField.get({ conntrack: { drop } }).text, 'Unavailable');
  assert.equal(dropField.get({ conntrack: { drop: 0 } }).text, '0');
  statusReply = { code: 0, stdout: '{"mape_state":"up"}' };
  await view.updateStatus();
  assert.equal(elements['s-mape-state'].textContent, 'Connected', 'missing conntrack still shows interface status');
  assert.equal(elements['s-ct-drop'].textContent, 'Unavailable');
  assert.equal(rangeValue.textContent, '-', 'missing ranges must clear the previous allocation');
  assert.equal(rangeSummary.textContent, 'Unavailable');
  for (statusReply of [{ code: 1, stdout: '{}' }, { code: 0, stdout: '' },
    { code: 0, stdout: 'not json' }, { code: 0, stdout: 'null' },
    { code: 0, stdout: '[]' }, { code: 0, stdout: '{}' },
    { code: 0, stdout: '{"mape_state":true}' }, new Error('RPC unavailable')]) {
    await view.updateStatus();
    for (const field of fields) assert.equal(elements[field.id].textContent, 'Unavailable', 'do not retain stale successful status');
    assert.equal(rangeSummary.textContent, 'Unavailable', 'failed refresh must also clear old range counts');
  }
  assert.equal(rangeDetail.open, true, 'failed refresh preserves the disclosure state while clearing its value');
  console.log('PASS status ranges: assigned counts, invalid/absent data, collapsed bounded details and stable refreshes');
  console.log('PASS kernel diagnostic UI: zero/unavailable/large counters, old backend, failed refresh and inactive-tab guard');

  // Read-only wrapper: rpcd file ACLs are path-level, so the read grant
  // must not reach any mutating subcommand. Old behavior: read grant on
  // jp-ipoe-setup allowed stop/repair/forward writes. New: wrapper execs
  // only the inspection set with no extra arguments.
  const readonlyPath = 'root/usr/libexec/jp-ipoe-readonly';
  if (process.platform === 'win32') {
    const mode = cp.spawnSync('git', ['ls-files', '--stage', '--', readonlyPath], { cwd: root, encoding: 'utf8' });
    assert.equal(mode.status, 0, mode.stderr);
    assert.match(mode.stdout, /^100755 /, 'packaged read-only wrapper must be executable (Git mode)');
  } else {
    assert(fs.statSync(path.join(root, readonlyPath)).mode & 0o111, 'packaged wrapper must be executable');
  }
  const fakeSetup = tmp + '/fake-setup';
  fs.writeFileSync(fakeSetup, '#!/bin/sh\necho "RAN: $*"\n');
  fs.chmodSync(fakeSetup, 0o755);
  const wrappedScript = read('root/usr/libexec/jp-ipoe-readonly').replaceAll('/usr/sbin/jp-ipoe-setup', fakeSetup);
  const runWrapper = (args) => cp.spawnSync('sh', ['-c', wrappedScript, 'jp-ipoe-readonly'].concat(args),
    { cwd: root, encoding: 'utf8' });
  for (const args of [['status'], ['resolve'], ['apply_status'], ['forward_list']]) {
    const r = runWrapper(args);
    assert.equal(r.status, 0, 'wrapper must allow ' + args.join(' ') + '\n' + r.stderr);
    assert.equal(r.stdout.trim(), 'RAN: ' + args[0]);
  }
  for (const args of [['detect_br'], ['forward_devices'], ['start'], ['stop'], ['uninstall'], ['repair'], ['boot'], ['apply'], ['apply_repair'],
    ['forward_add', 'tcp', '192.168.1.10', '80', ''],
    ['forward_add6', 'tcp', '2001:db8::10', '22'],
    ['forward_remove', 'saved'], ['status', 'extra'], [], ['status;reboot']]) {
    const r = runWrapper(args);
    assert.notEqual(r.status, 0, 'wrapper must refuse ' + JSON.stringify(args));
    assert.match(r.stderr, /^ERROR: command not permitted$/m, 'refusal must be a user-visible ERROR: line');
    assert.equal(r.stdout.trim(), '', 'refused commands must not execute anything');
  }
  assert.doesNotMatch(wrappedScript, new RegExp('\\bexec\\s+/usr/sbin/jp-ipoe-setup\\s+\\$@'),
    'wrapper must not pass through arbitrary arguments');
  const acl = JSON.parse(read('root/usr/share/rpcd/acl.d/luci-app-jp-ipoe.json'))['luci-app-jp-ipoe'];
  assert.deepEqual(acl.read.file, { '/usr/libexec/jp-ipoe-readonly': ['exec'] }, 'read ACL must only exec the wrapper');
  assert(!('/usr/sbin/jp-ipoe-setup' in (acl.read.file || {})), 'read ACL must not reach the writable path');
  assert.deepEqual(acl.write.file, { '/usr/sbin/jp-ipoe-setup': ['exec'] });
  assert.deepEqual(acl.write.ubus, { uci: ['commit'], service: ['list'] },
    'targeted commit and service suggestions need explicit ubus grants');
  assert.deepEqual(acl.read.ubus, { 'luci-rpc': ['getHostHints'] }, 'only host-hints RPC added to read grant');
  console.log('PASS read-only wrapper whitelist and ACL split (mutations refused, inspection allowed)');

  // UI permission gating: read-only users keep inspection through the
  // wrapper, while every mutating control refuses before any fs.exec. Old
  // behavior: all controls called jp-ipoe-setup directly with only the
  // path-level read grant, so read-only users could stop/repair/write
  // forwards.
  const gateCalls = [];
  executeCommand = (file, args) => {
    gateCalls.push([file, args[0]]);
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  view.canWrite = true;
  await view.execSetup(['status']);
  assert.deepEqual(gateCalls.pop(), ['/usr/libexec/jp-ipoe-readonly', 'status']);
  await view.execSetup(['start']);
  assert.deepEqual(gateCalls.pop(), ['/usr/sbin/jp-ipoe-setup', 'start']);
  await view.execSetup(['forward_add', 'tcp', '192.168.1.10', '80', '']);
  assert.deepEqual(gateCalls.pop(), ['/usr/sbin/jp-ipoe-setup', 'forward_add']);

  view.canWrite = false;
  const blockedBefore = gateCalls.length;
  view.confirmForward([['forward_add', 'tcp', '192.168.1.10', '22', '1001']]);
  assert.equal(gateCalls.length, blockedBefore, 'read-only confirmForward must not exec anything');
  assert(messages.some(m => /do not have permission to change IPoE settings/.test(m)),
    'read-only mutation attempt must surface a permission error');
  messages.length = 0;
  view.requireWrite();
  assert(messages.some(m => /do not have permission/.test(m)), 'requireWrite must notify');
  messages.length = 0;

  // Drive the actual production Apply/Repair methods, not a reconstructed chain.
  // Old behavior: start/repair ran in the foreground of one fs.exec and were
  // SIGKILLed by rpcd after its exec timeout. New: the writable path only
  // detaches; the result comes from polling apply_status through the wrapper.
  view.canWrite = true;
  const orderedOps = [];
  let failedStep = '';
  let applyLog = 'log line\nJP_IPOE_APPLY_RC=0\n';
  const formMap = { save: (callback, silent) => {
    assert.equal(callback, null); assert.equal(silent, true);
    orderedOps.push('save');
    return failedStep === 'save' ? Promise.reject(new Error('save failure')) : Promise.resolve();
  } };
  executeCommand = (file, args) => {
    if (args[0] === 'apply_status') {
      assert.equal(file, '/usr/libexec/jp-ipoe-readonly');
      orderedOps.push('poll');
      return Promise.resolve({ code: 0, stdout: applyLog, stderr: '' });
    }
    assert.equal(file, '/usr/sbin/jp-ipoe-setup');
    assert.equal(args.length, 1, 'detached apply takes no arguments');
    orderedOps.push('exec:' + args[0]);
    return Promise.resolve({ code: 0, stdout: 'JP_IPOE_APPLY=' + args[0], stderr: '' });
  };
  rpcMock.declare = (spec) => (...args) => {
    assert.equal(spec.object, 'uci'); assert.equal(spec.method, 'commit');
    assert.deepEqual(spec.params, ['config']); assert.equal(spec.reject, true);
    assert.deepEqual(args, ['jp_ipoe']);
    orderedOps.push('commit:jp_ipoe');
    return failedStep === 'commit' ? Promise.reject(new Error('commit failure')) : Promise.resolve(0);
  };
  for (const force of [false, true]) {
    for (failedStep of ['', 'save', 'commit']) {
      orderedOps.length = 0;
      await view.applyIPoE(formMap, force);
      const expected = ['save'];
      if (failedStep !== 'save') expected.push('commit:jp_ipoe');
      if (!failedStep) expected.push('exec:' + (force ? 'apply_repair' : 'apply'), 'poll');
      assert.deepEqual(orderedOps, expected, 'failed save/commit must stop the actual apply chain');
    }
  }
  // Polling continues until the detached run reports an exit code; failures
  // surface the backend ERROR: lines, unchanged runs say so, and a missing
  // result after the deadline is a warning rather than a claimed success.
  failedStep = '';
  const applyLogs = ['starting\n', 'starting\nwaiting\n', 'starting\nERROR: WAN6 has no IPv6\nJP_IPOE_APPLY_RC=1\n'];
  executeCommand = (file, args) => {
    if (args[0] === 'apply_status') {
      orderedOps.push('poll');
      return Promise.resolve({ code: 0, stdout: applyLogs.shift(), stderr: '' });
    }
    orderedOps.push('exec:' + args[0]);
    return Promise.resolve({ code: 0, stdout: 'JP_IPOE_APPLY=start', stderr: '' });
  };
  orderedOps.length = 0; messages.length = 0;
  await view.applyIPoE(formMap, false);
  assert.deepEqual(orderedOps, ['save', 'commit:jp_ipoe', 'exec:apply', 'poll', 'poll', 'poll']);
  assert(messages.some(m => /^Setup failed \(exit code 1\)\nERROR: WAN6 has no IPv6\n\nThe settings are saved but not fully in effect\. The Status tab shows what is running now\.$/.test(m)),
    'detached failure must surface only the ERROR: lines under a result header, then say the settings are saved but not in effect');
  assert(!messages.some(m => /Setup finished and MAP-E is up/.test(m)), 'a failed detached run is not a success');
  applyLogs.push('JP_IPOE_UNCHANGED=1\nJP_IPOE_APPLY_RC=0\n');
  messages.length = 0;
  await view.applyIPoE(formMap, false);
  assert(messages.some(m => /Nothing changed and MAP-E is up/.test(m)));
  const realNow = Date.now;
  Date.now = () => Infinity;
  applyLogs.push('starting\n');
  messages.length = 0;
  await view.applyIPoE(formMap, false);
  Date.now = realNow;
  assert(messages.some(m => /may still be running or was interrupted/.test(m)), 'no result by the deadline must not claim success');
  assert(!messages.some(m => /Setup finished and MAP-E is up/.test(m)));
  messages.length = 0;
  executeCommand = (file, args) => {
    orderedOps.push(args[0] === 'apply_status' ? 'poll' : 'exec:' + args[0]);
    return args[0] === 'apply_status'
      ? Promise.resolve({ code: 0, stdout: applyLogs.shift(), stderr: '' })
      : Promise.resolve({ code: 1, stdout: '', stderr: 'ERROR: Another jp-ipoe operation is already in progress' });
  };
  orderedOps.length = 0;
  await view.applyIPoE(formMap, false);
  assert.deepEqual(orderedOps, ['save', 'commit:jp_ipoe', 'exec:apply'], 'a refused detach must not poll');
  assert(messages.some(m => /Another jp-ipoe operation is already in progress/.test(m)));
  executeCommand = (file, args) => {
    if (args[0] === 'apply_status') { orderedOps.push('poll'); return Promise.resolve({ code: 0, stdout: applyLog, stderr: '' }); }
    orderedOps.push('exec:' + args[0]);
    return Promise.resolve({ code: 0, stdout: 'JP_IPOE_APPLY=' + args[0], stderr: '' });
  };
  view.canWrite = false;
  orderedOps.length = 0;
  await view.applyIPoE(formMap, false);
  await view.applyIPoE(formMap, true);
  assert.deepEqual(orderedOps, [], 'read-only actions must not save, commit or execute');
  console.log('PASS real Apply/Repair save ordering, targeted commit, failure stops and read-only gates');

  // Force Reconnect and Stop interrupt traffic: they confirm in a LuCI dialog
  // and run only from its confirm button; the progress dialog shows the
  // latest log line of the detached run.
  view.canWrite = true;
  orderedOps.length = 0;
  view.confirmReconnect(formMap);
  assert.deepEqual(orderedOps, [], 'Force Reconnect must wait for confirmation');
  assert.match(modalText(), /reruns the full setup, even if nothing changed/);
  assert.match(modalText(), /interrupted until the setup finishes/);
  await modal[modal.length - 1].children[2].attrs.click();
  assert.deepEqual(orderedOps, ['save', 'commit:jp_ipoe', 'exec:apply_repair', 'poll']);
  assert.equal(modal[2].children[2].textContent, 'log line', 'progress shows the latest log line, not the RC marker');
  orderedOps.length = 0;
  view.confirmStop();
  assert.deepEqual(orderedOps, [], 'Stop must wait for confirmation');
  assert.match(modalText(), /WAN6 and IPv6 port forwarding rules are kept/);
  await modal[modal.length - 1].children[2].attrs.click();
  assert.deepEqual(orderedOps, ['exec:stop']);
  view.canWrite = false;
  modal = undefined;
  view.confirmReconnect(formMap);
  view.confirmStop();
  assert.equal(modal, undefined, 'read-only users get no destructive dialog');
  view.canWrite = true;
  // While Apply is still saving, no other action may open a dialog over it
  // or start a second run.
  let releaseSave;
  const slowMap = { save: () => { orderedOps.push('save'); return new Promise(resolve => { releaseSave = resolve; }); } };
  orderedOps.length = 0;
  messages.length = 0;
  const pendingApply = view.applyIPoE(slowMap, false);
  view.confirmStop();
  view.confirmReconnect(formMap);
  await view.applyIPoE(formMap, false);
  assert.equal(modal, undefined, 'no dialog may replace a pending Apply');
  assert.deepEqual(orderedOps, ['save'], 'a second action must not start while one is pending');
  assert(messages.some(m => /Another IPoE action is still running/.test(m)));
  releaseSave();
  await pendingApply;
  assert.deepEqual(orderedOps, ['save', 'commit:jp_ipoe', 'exec:apply', 'poll']);
  assert.equal(view.actionBusy, false, 'the guard is released after the run');
  console.log('PASS Force Reconnect/Stop confirmation, apply progress line, read-only dialogs and one action at a time');

  // The MAP-E name check mirrors validate_interface_roles/validate_config.
  const mapeValidate = js.match(/'mape_iface'[\s\S]*?o\.validate = (function[\s\S]*?\n\t\t\};)/);
  assert(mapeValidate, 'MAP-E interface field has a backend-matching validator');
  const checkMape = new Function('_', 'return ' + mapeValidate[1].slice(0, -1))(text => text);
  const mapeSection = { section: { formvalue: () => 'wan6' } };
  for (const value of ['', 'wan6mape', 'map_e1', 'abcdefghijk'])
    assert.equal(checkMape.call(mapeSection, 'config', value), true, `rejected ${value}`);
  for (const value of ['abcdefghijkl', 'wan6-mape', 'wan 6', 'lan', 'wan6'])
    assert.notEqual(checkMape.call(mapeSection, 'config', value), true, `accepted ${value}`);
  assert.equal(view.forwardState({ inspection_failed: true, active: true }), 'Firewall state unavailable');
  assert.equal(view.forwardState({ pending_remove: true }), 'Removal pending; delete again');
  assert.equal(view.forwardState({ active: true }), 'Active');
  assert.match(view.forwardState({ active: false }), /^Inactive/);
  console.log('PASS MAP-E interface name validation and forward state labels');

  assert.equal(view.detectBR, undefined, 'BR detection without MAP prefixes cannot work');
  assert.equal(view.saveAndApplyBR, undefined);
  // rpcd's uci commit emits config.change; a reload trigger would restart
  // (stop + start) behind every LuCI Apply.
  assert.doesNotMatch(read('root/etc/init.d/jp_ipoe'), /procd_add_reload_trigger|reload_service/);
  console.log('PASS no dead BR action and no config reload trigger');

  run('UDP Full Cone firewall rules: chains, hot refresh, failed reload, renamed zone and teardown', String.raw`
L="$TEST_TMP/eif.log"; EIF_RULE_DIR="$TEST_TMP/chain-post"; ZONE=uplink
MSS_CLAMP_NFT="$TEST_TMP/no-mss"; UDP_SPLIT_NFT="$TEST_TMP/no-split"
FORWARD="$EIF_RULE_DIR/forward/$EIF_RULE_NAME"; INPUT="$EIF_RULE_DIR/input_uplink/$EIF_RULE_NAME"
resolve_ipoe_firewall_zone() { echo zone1; }
uci() { [ "$*" = '-q get firewall.zone1.name' ] || fail "unexpected uci $*"; echo "$ZONE"; }
fw4() { echo "fw4 $*" >> "$L"; [ "$*" != "$BROKEN" ]; }
LIVE=''
nft() { [ "$*" = 'list table inet fw4' ] && [ "$LIVE" != stopped ] && echo "$LIVE"; }
refresh() { : > "$L"; refresh_eif_rules; }
MAPE_IFACE=wan6mape; WAN6_IFACE=wan6
SNAT_BACKEND=nft; SNAT_EIM=1; SNAT_EIF=1; SNAT_EIF_SERVICES=''
refresh && [ ! -s "$L" ] && [ ! -e "$EIF_RULE_DIR" ] || fail nft-backend-touched-fw4
SNAT_BACKEND=kmod; SNAT_EIM=0
refresh && [ ! -s "$L" ] || fail eif-without-eim
SNAT_EIM=1
refresh || fail enable
[ "$(cat "$L")" = "$(printf 'fw4 -q check
fw4 -q reload')" ] || fail reload-once
grep -Fxq 'iifname "map-wan6mape" ip protocol udp ct direction original ct state new ct status dnat ct label 127 counter accept comment "jp-ipoe UDP Full Cone"' "$FORWARD" || fail forward-rule
[ ! -e "$INPUT" ] || fail input-open-without-services
refresh && [ ! -s "$L" ] || fail needless-reload
# Router services: also the input chain of the zone, without requiring DNAT.
SNAT_EIF_SERVICES=my-proxy
refresh && [ -s "$L" ] || fail services
grep -Fxq 'iifname "map-wan6mape" ip protocol udp ct direction original ct state new ct label 127 counter accept comment "jp-ipoe UDP Full Cone"' "$INPUT" || fail input-rule
# The KVM test sees only the SNAT helper, so it carries a copy of both rules.
for chain in forward input_wan; do
 grep -Fq "$(MAPE_IFACE=test; render_eif_rule $chain | tail -n 1)" "$TEST_REPO/tests/snat-backend-switch.py" || fail "stale $chain rule in snat-backend-switch.py"
done
ZONE=wan2
refresh && [ ! -e "$INPUT" ] && [ -e "$EIF_RULE_DIR/input_wan2/$EIF_RULE_NAME" ] || fail renamed-zone
ZONE='x/../y'
refresh 2>/dev/null && fail unsafe-zone
ZONE=uplink; SNAT_EIF_SERVICES=''
refresh && [ -e "$FORWARD" ] && [ ! -e "$EIF_RULE_DIR/input_wan2/$EIF_RULE_NAME" ] || fail services-off
# Rules that did not load are withdrawn, so that the next Apply tries again.
for BROKEN in '-q check' '-q reload'; do
 MAPE_IFACE=ip4map
 refresh && fail "hidden failure of fw4 $BROKEN"
 [ ! -e "$FORWARD" ] || fail "kept rule after failed fw4 $BROKEN"
done
BROKEN=''
refresh && grep -q 'map-ip4map' "$FORWARD" || fail retry
# A rule that a failed Apply left loaded goes away with the next one.
SNAT_EIF=0; LIVE='comment "jp-ipoe UDP Full Cone"'; BROKEN='-q check'
refresh && fail "hidden failure when disabling"
[ ! -e "$FORWARD" ] || fail disable-kept-file
BROKEN=''
refresh && grep -Fxq 'fw4 -q reload' "$L" || fail disable-retry
LIVE=''
refresh && [ ! -s "$L" ] || fail disabled-needless-reload
# A stopped firewall is not started, and is no error.
SNAT_EIF=1; LIVE=stopped
refresh && [ ! -s "$L" ] && [ -e "$FORWARD" ] || fail stopped-firewall
LIVE=''; SNAT_EIF=0
refresh && [ -s "$L" ] && [ ! -e "$FORWARD" ] || fail disable
# The pipeline only writes the rules: bringup reloads fw4 once for everything.
SNAT_EIF=1; SNAT_EIF_SERVICES=my-proxy; : > "$L"
setup_firewall() { :; }; setup_pppoe_fallback_metrics() { :; }; apply_mss_clamp() { :; }; apply_udp_split() { :; }
apply_firewall_config || fail pipeline
[ -e "$FORWARD" ] && [ -e "$INPUT" ] && [ ! -s "$L" ] || fail pipeline-rules
# Teardown removes them whatever the current settings say.
SNAT_BACKEND=nft
remove_managed_includes 2>/dev/null || fail teardown
[ ! -e "$FORWARD" ] && [ ! -e "$INPUT" ] && [ "$(cat "$L")" = 'fw4 reload' ] || fail teardown-rules
: > "$L"; remove_managed_includes 2>/dev/null && [ ! -s "$L" ] || fail teardown-idempotent
exit 0
`, setup);

  run('SNAT kmod backend: installs ifname policy before nft delete, switches back gap-free, reports failed cleanup and fails closed', `
mkdir -p "$TEST_TMP/ctl-bin"
CTL_DIR="$(cd "$TEST_TMP/ctl-bin" && pwd)"
# Stateful mocks: delete really removes the object, so a failed delete can
# be told apart from an absent one. *_RACE deletes but still reports failure.
cat > "$TEST_TMP/ctl-bin/psnat-ctl" <<'CTL'
#!/bin/sh
echo "CTL $*" >> "$TEST_TMP/backend-order"
json=0
[ "$1" = --json ] && { json=1; shift; }
case "$1" in
  stats)
    [ "\${CTL_STATS_FAIL:-0}" = 0 ] || exit 1 ;;
  set) [ "\${CTL_SET_FAIL:-0}" = 0 ] && : > "$TEST_TMP/ctl-policy" ;;
  get)
    [ "\${CTL_UNLOADED:-0}" = 0 ] || exit 2
    [ "\${CTL_GET_FAIL:-0}" = 0 ] || exit 1
    if [ "$json" = 0 ] && [ "$2" = --ifname ]; then
      [ -f "$TEST_TMP/ctl-policy" ] || exit 1
      eim_s="off"; [ "\${CTL_EIM_OK:-0}" = 1 ] && [ "\${CTL_EIM_GET_OFF:-0}" = 0 ] && eim_s="udp"
      ecmp_s="off"; [ "\${CTL_ECMP_OK:-0}" = 1 ] && [ "\${CTL_ECMP_GET_OFF:-0}" = 0 ] && ecmp_s="on"
      echo "map-wan6mape (ifname): ip=203.0.113.1 ports=4 budget=4 stride=1 eim=$eim_s ecmp=$ecmp_s\${CTL_EIF_TEXT:-}"
    elif [ ! -f "$TEST_TMP/ctl-policy" ]; then echo '[]'
    else echo '[{"ifname":"map-wan6mape","port_count":4}]'; fi ;;
  del)
    [ -f "$TEST_TMP/ctl-policy" ] || exit 1
    [ "\${CTL_DEL_FAIL:-0}" = 0 ] || exit 1
    rm -f "$TEST_TMP/ctl-policy"
    [ "\${CTL_DEL_RACE:-0}" = 0 ] ;;
  *) exit 1 ;;
esac
CTL
chmod +x "$TEST_TMP/ctl-bin/psnat-ctl"
nft() {
  echo "NFT $*" >> "$TEST_TMP/backend-order"
  case "$1" in
    -f) cat >/dev/null; [ "\${NFT_FAIL:-0}" = 0 ] || return 1; : > "$TEST_TMP/nft-table" ;;
    list)
      [ "\${NFT_LIST_FAIL:-0}" = 0 ] || return 1
      [ -f "$TEST_TMP/nft-table" ] && echo 'table inet jpipoe_wan6mape'
      return 0 ;;
    delete)
      [ -f "$TEST_TMP/nft-table" ] || return 1
      [ "\${NFT_DEL_FAIL:-0}" = 0 ] || return 1
      rm -f "$TEST_TMP/nft-table"
      [ "\${NFT_DEL_RACE:-0}" = 0 ] ;;
    *) return 1 ;;
  esac
}
state() { : > "$TEST_TMP/backend-order"; rm -f "$TEST_TMP/nft-table" "$TEST_TMP/ctl-policy"; for o in "$@"; do : > "$TEST_TMP/$o"; done; }
DB_jp_ipoe_config_snat_backend=kmod
state nft-table
PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' || fail kmod-apply
[ "$(sed -n '1p' "$TEST_TMP/backend-order")" = "CTL stats" ] || fail stats-preflight
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 2000-2001 --reserve 1000 1001' "$TEST_TMP/backend-order" || fail kmod-set-args
[ "$(grep -n 'CTL set ' "$TEST_TMP/backend-order" | cut -d: -f1)" -lt "$(grep -n 'NFT delete table inet jpipoe_wan6mape' "$TEST_TMP/backend-order" | cut -d: -f1)" ] || fail kmod-switch-order
[ ! -f "$TEST_TMP/nft-table" ] && [ -f "$TEST_TMP/ctl-policy" ] || fail kmod-final-state

# nft -> kmod: the priority-0 table keeps taking new connections while it
# exists, so a failed or unverifiable removal must fail the Apply.
state nft-table
NFT_DEL_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-nft-delete-fail
grep -q '^ERROR: Kernel SNAT policy is installed, but nft table jpipoe_wan6mape could not be removed' "$TEST_TMP/kmod-err" || fail kmod-nft-delete-fail-err
# The surviving nft table still maps every new connection, so the new policy
# is withdrawn without a gap: the live state is the previous nft-only one.
[ -f "$TEST_TMP/nft-table" ] && [ ! -f "$TEST_TMP/ctl-policy" ] || fail kmod-nft-delete-fail-left-both
[ "$(PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = nft ] || fail kmod-nft-delete-fail-active
state nft-table
NFT_DEL_FAIL=1 CTL_DEL_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-withdraw-fail
grep -q '^ERROR: Kernel SNAT policy for map-wan6mape could not be withdrawn' "$TEST_TMP/kmod-err" || fail kmod-withdraw-fail-err
state nft-table
NFT_LIST_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>/dev/null && fail kmod-nft-state-unknown
grep -q '^NFT delete' "$TEST_TMP/backend-order" && fail kmod-deleted-unverified-table
# Unknown nft state: the policy may be the only SNAT, so it is kept.
[ -f "$TEST_TMP/ctl-policy" ] || fail kmod-withdrew-without-proven-nft
state nft-table
NFT_DEL_RACE=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail kmod-nft-already-gone
state
PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail kmod-no-table
grep -q '^NFT delete' "$TEST_TMP/backend-order" && fail kmod-spurious-nft-delete

# Missing/unloaded module must fail before touching nft.
state nft-table
CTL_STATS_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-unloaded
grep -q '^ERROR: Kernel SNAT backend' "$TEST_TMP/kmod-err" || fail kmod-unloaded-err
grep -q '^NFT ' "$TEST_TMP/backend-order" && fail touched-nft-on-unloaded
state nft-table
CTL_SET_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-set-fail
grep -q '^NFT ' "$TEST_TMP/backend-order" && fail touched-nft-on-set-fail
grep -q '^ERROR: psnat-ctl could not set the kernel SNAT policy for map-wan6mape' "$TEST_TMP/kmod-err" || fail kmod-set-fail-err

# active_backend: nft wins while its table exists; otherwise the kmod policy.
state nft-table ctl-policy
[ "$(PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = nft ] || fail active-both
state ctl-policy
[ "$(CTL_EIM_OK=1 PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod-eim ] || fail active-kmod-eim
[ "$(CTL_ECMP_OK=1 PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod-ecmp ] || fail active-kmod-ecmp
[ "$(CTL_EIM_OK=1 CTL_ECMP_OK=1 PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod-eim-ecmp ] || fail active-kmod-eim-ecmp
[ "$(PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod ] || fail active-kmod
state
[ "$(PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = none ] || fail active-none
[ "$(NFT_LIST_FAIL=1 PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = unknown ] || fail active-nft-unknown
[ "$(CTL_GET_FAIL=1 PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = unknown ] || fail active-kmod-unknown

# snat_eim=1 passes --eim and reads eim=udp back before removing the nft table.
DB_jp_ipoe_config_snat_eim=1
state nft-table
CTL_EIM_OK=1 CTL_EIM_GET_OFF=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-eim-readback-off
grep -q '^ERROR: Kernel SNAT policy for map-wan6mape did not enable UDP Endpoint-Independent Mapping' "$TEST_TMP/kmod-err" || fail kmod-eim-readback-msg
grep -q '^NFT delete' "$TEST_TMP/backend-order" && fail kmod-eim-readback-touched-nft
[ -f "$TEST_TMP/nft-table" ] && [ ! -f "$TEST_TMP/ctl-policy" ] || fail kmod-eim-readback-left-both
# Already on kmod (no nft table): the replaced policy is the only SNAT and stays.
state ctl-policy
CTL_EIM_OK=1 CTL_EIM_GET_OFF=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>/dev/null && fail kmod-eim-readback-off-kmod
grep -q '^CTL del' "$TEST_TMP/backend-order" && fail kmod-eim-readback-withdrew-only-snat
[ "$(PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod ] || fail kmod-eim-readback-active
state nft-table
CTL_EIM_OK=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' || fail kmod-eim-apply
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 2000-2001 --reserve 1000 1001 --eim' "$TEST_TMP/backend-order" || fail kmod-eim-set-args
[ ! -f "$TEST_TMP/nft-table" ] && [ -f "$TEST_TMP/ctl-policy" ] || fail kmod-eim-final-state
state nft-table
saved_dont="$DB_jp_ipoe_config_dont_snat_to"
saved_iface="$DB_jp_ipoe_saved_iface"
DB_jp_ipoe_config_dont_snat_to=''
DB_jp_ipoe_saved_iface=''
CTL_EIM_OK=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail kmod-eim-no-reserve
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 --eim' "$TEST_TMP/backend-order" || fail kmod-eim-no-reserve-args
DB_jp_ipoe_config_dont_snat_to="$saved_dont"
DB_jp_ipoe_saved_iface="$saved_iface"
DB_jp_ipoe_config_snat_eim=0

# snat_ecmp=1 passes --ecmp and reads ecmp=on back before removing the nft table.
DB_jp_ipoe_config_snat_ecmp=1
state nft-table
CTL_ECMP_OK=1 CTL_ECMP_GET_OFF=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-ecmp-readback-off
grep -q '^ERROR: Kernel SNAT policy for map-wan6mape did not enable ECMP optimization' "$TEST_TMP/kmod-err" || fail kmod-ecmp-readback-msg
grep -q '^NFT delete' "$TEST_TMP/backend-order" && fail kmod-ecmp-readback-touched-nft
[ -f "$TEST_TMP/nft-table" ] && [ ! -f "$TEST_TMP/ctl-policy" ] || fail kmod-ecmp-readback-left-both
state nft-table
CTL_ECMP_OK=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' || fail kmod-ecmp-apply
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 2000-2001 --reserve 1000 1001 --ecmp' "$TEST_TMP/backend-order" || fail kmod-ecmp-set-args
[ ! -f "$TEST_TMP/nft-table" ] && [ -f "$TEST_TMP/ctl-policy" ] || fail kmod-ecmp-final-state
DB_jp_ipoe_config_snat_eim=1
state nft-table
CTL_EIM_OK=1 CTL_ECMP_OK=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003 2000-2001' || fail kmod-eim-ecmp-apply
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 2000-2001 --reserve 1000 1001 --eim --ecmp' "$TEST_TMP/backend-order" || fail kmod-eim-ecmp-set-args
DB_jp_ipoe_config_snat_eim=0
DB_jp_ipoe_config_snat_ecmp=0

# snat_eif=1 adds --eif, and the listed services become cgroup paths. Each part
# is read back before the nft table is removed. psnat refuses EIF without EIM.
DB_jp_ipoe_config_snat_eif=1
state nft-table
PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail kmod-eif-without-eim
grep -q -- '--eif' "$TEST_TMP/backend-order" && fail kmod-eif-without-eim-args
DB_jp_ipoe_config_snat_eim=1
DB_jp_ipoe_config_snat_ecmp=1
state nft-table
CTL_EIM_OK=1 CTL_ECMP_OK=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-eif-readback-off
grep -Fxq 'ERROR: Kernel SNAT policy for map-wan6mape did not enable UDP Full Cone.' "$TEST_TMP/kmod-err" || fail kmod-eif-readback-msg
[ -f "$TEST_TMP/nft-table" ] && [ ! -f "$TEST_TMP/ctl-policy" ] || fail kmod-eif-readback-left-both
state nft-table
CTL_EIM_OK=1 CTL_ECMP_OK=1 CTL_EIF_TEXT=' eif=udp' PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail kmod-eif-apply
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 --reserve 1000 1001 --eim --eif --ecmp' "$TEST_TMP/backend-order" || fail kmod-eif-set-args
[ ! -f "$TEST_TMP/nft-table" ] && [ -f "$TEST_TMP/ctl-policy" ] || fail kmod-eif-final-state
[ "$(CTL_EIM_OK=1 CTL_EIF_TEXT=' eif=udp' PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod-eif ] || fail active-kmod-eif
[ "$(CTL_EIM_OK=1 CTL_ECMP_OK=1 CTL_EIF_TEXT=' eif=udp' PATH="$CTL_DIR:$PATH" active_backend wan6mape map-wan6mape)" = kmod-eif-ecmp ] || fail active-kmod-eif-ecmp
DB_jp_ipoe_config_snat_ecmp=0
DB_jp_ipoe_config_snat_eif_service='my-proxy sing-box'
state nft-table
CTL_EIM_OK=1 CTL_EIF_TEXT=' eif=udp eif_cgroups=services/my-proxy' PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-eif-service-readback
grep -Fxq 'ERROR: Kernel SNAT policy for map-wan6mape did not enable UDP Full Cone for the listed services.' "$TEST_TMP/kmod-err" || fail kmod-eif-service-readback-msg
state nft-table
CTL_EIM_OK=1 CTL_EIF_TEXT=' eif=udp eif_cgroups=services/my-proxy,services/sing-box' PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail kmod-eif-service-apply
grep -Fxq 'CTL set --ifname map-wan6mape --ip 203.0.113.1 --ports 1000-1003 --reserve 1000 1001 --eim --eif --eif-cgroups services/my-proxy,services/sing-box' "$TEST_TMP/backend-order" || fail kmod-eif-service-args
state nft-table
DB_jp_ipoe_config_snat_eif_service='../x'
CTL_EIM_OK=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/kmod-err" && fail kmod-eif-bad-service
grep -q '^CTL set' "$TEST_TMP/backend-order" && fail kmod-eif-bad-service-reached-kernel
DB_jp_ipoe_config_snat_eif_service=''
DB_jp_ipoe_config_snat_eif=0
DB_jp_ipoe_config_snat_eim=0

# Switching kmod -> nft applies nft -f BEFORE deleting the kmod policy.
DB_jp_ipoe_config_snat_backend=nft
DB_jp_ipoe_config_snat_eim=1
state
PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail nft-ignores-snat-eim
grep -Eq '^CTL (set|del)' "$TEST_TMP/backend-order" && fail nft-eim-called-ctl
DB_jp_ipoe_config_snat_eim=0
state ctl-policy
PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail switchback-nft
[ "$(grep -n 'NFT -f -' "$TEST_TMP/backend-order" | cut -d: -f1)" -lt "$(grep -n 'CTL del --ifname map-wan6mape' "$TEST_TMP/backend-order" | cut -d: -f1)" ] || fail switchback-order
[ -f "$TEST_TMP/nft-table" ] && [ ! -f "$TEST_TMP/ctl-policy" ] || fail switchback-final-state
state ctl-policy
NFT_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/nft-err" && fail switchback-nft-load-fail
grep -q '^ERROR: nft could not load SNAT table jpipoe_wan6mape; the previous SNAT rules stay in effect' "$TEST_TMP/nft-err" || fail switchback-nft-load-fail-err
grep -q '^CTL del' "$TEST_TMP/backend-order" && fail switchback-nft-load-fail-del
[ -f "$TEST_TMP/ctl-policy" ] && [ ! -f "$TEST_TMP/nft-table" ] || fail switchback-nft-load-fail-state
state ctl-policy
CTL_DEL_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>"$TEST_TMP/nft-err" && fail switchback-del-fail
grep -q '^ERROR: nft SNAT is active, but the kernel SNAT policy for map-wan6mape could not be removed' "$TEST_TMP/nft-err" || fail switchback-del-fail-err
state ctl-policy
CTL_GET_FAIL=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' 2>/dev/null && fail switchback-policy-unknown
state ctl-policy
CTL_DEL_RACE=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail switchback-policy-already-gone
state
PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail switchback-no-policy
grep -q '^CTL del' "$TEST_TMP/backend-order" && fail switchback-spurious-del
state
CTL_UNLOADED=1 PATH="$CTL_DIR:$PATH" apply_rules wan6mape map-wan6mape 203.0.113.1 '1000-1003' || fail switchback-module-unloaded
grep -q '^CTL del' "$TEST_TMP/backend-order" && fail switchback-unloaded-del

# Teardown cleans whichever backend(s) are active and succeeds for kmod-only.
state ctl-policy
PATH="$CTL_DIR:$PATH" teardown_rules wan6mape || fail kmod-only-teardown
grep -Fxq 'CTL del --ifname map-wan6mape' "$TEST_TMP/backend-order" || fail kmod-teardown-missing-del
grep -q '^NFT delete' "$TEST_TMP/backend-order" && fail spurious-nft-delete
state ctl-policy nft-table
CTL_DEL_FAIL=1 PATH="$CTL_DIR:$PATH" teardown_rules wan6mape && fail teardown-del-fail
[ ! -f "$TEST_TMP/nft-table" ] || fail teardown-skipped-nft-after-del-fail
exit 0
`, nft);

  run('SNAT kmod backend validation, configuration_is_current, and uninstall check', `
mkdir -p "$TEST_TMP/ctl-bin2"
CTL_DIR2="$(cd "$TEST_TMP/ctl-bin2" && pwd)"
cat > "$TEST_TMP/ctl-bin2/psnat-ctl" <<'CTL'
#!/bin/sh
case "$1" in
  stats)
    [ "\${CTL_OK:-1}" = 1 ] || exit 1 ;;
  get) [ "\${CTL_GET_FAIL:-0}" = 0 ] && { [ "$#" = 1 ] || [ "\${CTL_POL:-1}" = 1 ]; } ;;
  --help) echo "set [--eim \${CTL_USAGE:-}]" ;;
  *) exit 1 ;;
esac
CTL
chmod +x "$TEST_TMP/ctl-bin2/psnat-ctl"
find_firewall_zone() { echo uplink; }
resolve_ipoe_firewall_zone() { echo uplink; }
DB_jp_ipoe_config_wan_device=eth0
DB_jp_ipoe_config_wan6_iface=wan6
DB_jp_ipoe_config_mape_iface=wan6mape
DB_jp_ipoe_config_auto=1
DB_jp_ipoe_config_snat_backend=bogus
jp_ipoe_config_load
validate_config 2>"$TEST_TMP/val-err" && fail invalid-backend
grep -q '^ERROR: Invalid SNAT backend' "$TEST_TMP/val-err" || fail invalid-backend-msg
DB_jp_ipoe_config_snat_backend=kmod
jp_ipoe_config_load
PATH="/usr/bin:/bin" validate_config 2>"$TEST_TMP/val-err" && fail missing-ctl
grep -q '^ERROR: SNAT backend .kmod. requires' "$TEST_TMP/val-err" || fail missing-ctl-msg
CTL_OK=0 PATH="$CTL_DIR2:$PATH" validate_config && fail unloaded-kmod
CTL_OK=1 PATH="$CTL_DIR2:$PATH" validate_config || fail loaded-kmod
DB_jp_ipoe_config_snat_eim=1
jp_ipoe_config_load
CTL_OK=1 PATH="$CTL_DIR2:$PATH" validate_config || fail kmod-eim
DB_jp_ipoe_config_snat_backend=nft
jp_ipoe_config_load
PATH="/usr/bin:/bin" validate_config || fail nft-ignores-snat-eim

# UDP Full Cone: every requirement is checked before any write, and only when
# the option takes effect.
CGROUP_CONTROLLERS="$TEST_TMP/cgroup.controllers"; rm -f "$CGROUP_CONTROLLERS"
nft() { [ "$*" = '-c -f -' ] || fail "unexpected nft $*"; grep -q 'ct label 127' && [ "\${NFT_LABELS:-1}" = 1 ]; }
uci() {
 case "$*" in
  '-q get firewall.uplink.name') echo "$ZONE" ;;
  '-q get firewall.@defaults[0].auto_includes') echo "$AUTO_INCLUDES" ;;
  *) fail "unexpected uci $*" ;;
 esac
}
eif_check() { # <expected error, or empty> : validate with the current DB
 jp_ipoe_config_load
 if PATH="$CTL_DIR2:$PATH" validate_config 2>"$TEST_TMP/val-err"; then [ -z "$1" ] || fail "accepted: $1"
 else [ -n "$1" ] && grep -q "^ERROR: .*$1" "$TEST_TMP/val-err" || fail "wrong error, expected '$1': $(cat "$TEST_TMP/val-err")"; fi
}
ZONE=uplink; export CTL_USAGE=''
DB_jp_ipoe_config_snat_eif=1
eif_check ''
DB_jp_ipoe_config_snat_backend=kmod
DB_jp_ipoe_config_snat_eim=0
eif_check ''
DB_jp_ipoe_config_snat_eim=1
eif_check '0.7.0 or later'
CTL_USAGE='--eif'
NFT_LABELS=0; eif_check CONFIG_NF_CONNTRACK_LABELS
NFT_LABELS=1; eif_check ''
AUTO_INCLUDES=0; eif_check auto_includes
AUTO_INCLUDES=1; eif_check ''
# A name that cannot be a device is not blamed on the kernel.
old_iface="$DB_jp_ipoe_config_mape_iface"; DB_jp_ipoe_config_mape_iface='bad"name'; NFT_LABELS=0
eif_check 'interface'
grep -q CONFIG_NF "$TEST_TMP/val-err" && fail misleading-label-error
DB_jp_ipoe_config_mape_iface="$old_iface"; NFT_LABELS=1
DB_jp_ipoe_config_snat_eif_service=my-proxy
eif_check '0.8.0 or later'
CTL_USAGE='--eif --eif-cgroups'
eif_check 'cgroup v2'
: > "$CGROUP_CONTROLLERS"
eif_check ''
for bad in '../x' 'a/b' 'a,b' '*' 'a;b' 'a\\b' "$(printf 'a%0250d' 0)"; do
 DB_jp_ipoe_config_snat_eif_service="ok $bad"
 eif_check 'Invalid Full Cone service list'
done
DB_jp_ipoe_config_snat_eif_service='my-proxy sing-box'
ZONE='a/b'; eif_check 'firewall zone'
ZONE=uplink; eif_check ''
[ "$(jp_ipoe_eif_cgroups 'my-proxy sing-box')" = 'services/my-proxy,services/sing-box' ] || fail cgroup-paths
[ "$(jp_ipoe_eif_cgroups '')" = '' ] || fail empty-cgroup-paths
DB_jp_ipoe_config_snat_eif_service=''; DB_jp_ipoe_config_snat_eif=0; DB_jp_ipoe_config_snat_eim=0
DB_jp_ipoe_config_snat_backend=nft
unset -f uci
jp_ipoe_config_load

# configuration_is_current recognizes live kmod policy when nft table is absent.
check_snat_present() {
  nft list table inet "jpipoe_$MAPE_IFACE" >/dev/null 2>&1 ||
    { command -v psnat-ctl >/dev/null 2>&1 &&
      psnat-ctl get --ifname "map-$MAPE_IFACE" >/dev/null 2>&1; }
}
grep -Fq 'psnat-ctl get --ifname "map-$MAPE_IFACE"' root/usr/sbin/jp-ipoe-setup || fail setup-missing-kmod-current-check
MAPE_IFACE=wan6mape
nft() { [ "$1" = 'list' ] && [ "$2" = 'tables' ] && echo 'table inet fw4' || return 1; }
PATH="$CTL_DIR2:$PATH" CTL_POL=1 check_snat_present || fail kmod-current-check

# cmd_uninstall fails if a kernel SNAT policy remains after teardown.
cmd_stop() { return 0; }
wait_for_mape_removal() { return 0; }
PATH="$CTL_DIR2:$PATH" CTL_OK=1 CTL_POL=1 cmd_uninstall 2>"$TEST_TMP/uninst-err" && fail lingering-kmod-policy
grep -q '^ERROR: Kernel SNAT policy for map-wan6mape remains' "$TEST_TMP/uninst-err" || fail lingering-kmod-msg
CTL_POL=0 PATH="$CTL_DIR2:$PATH" cmd_uninstall || fail clean-kmod-uninstall
exit 0
`, setup
  .replace('sh /usr/libexec/jp-ipoe-map-nft teardown', 'true') + `
DB_network_wan6_TYPE=interface; DB_network_wan6_proto=dhcpv6
`);

  const kmodStatusOut = run('status reports kmod SNAT backend and counters when active', `
mkdir -p "$TEST_TMP/ctl-bin3"
CTL_DIR3="$(cd "$TEST_TMP/ctl-bin3" && pwd)"
cat > "$TEST_TMP/ctl-bin3/psnat-ctl" <<'CTL'
#!/bin/sh
case "$1" in
  get) [ "$2 $3" = '--ifname map-wan6mape' ] &&
    echo "map-wan6mape (ifname): ip=192.0.2.1 ports=1004 budget=1004 stride=619 eim=\${CTL_EIM} ecmp=\${CTL_ECMP:-off}\${CTL_EIF}" ;;
  stats)
    printf 'selected=42\nexhausted=1\nbudget_miss=2\nactive_claims=0\nextended=5\nnat_fail=0\nhook_registered=1\n'
    printf 'eim_hits=12\neim_misses=3\neim_conflicts=1\neim_active=2\neim_evictions=0\n'
    printf 'ecmp_hits=20\necmp_explores=5\necmp_fallbacks=1\necmp_samples=30\necmp_timeouts=2\necmp_dsts_active=3\n' ;;
  *) exit 1 ;;
esac
CTL
chmod +x "$TEST_TMP/ctl-bin3/psnat-ctl"
uci() { return 1; }
conntrack() { return 1; }
nft() { [ "$*" = "list table inet jpipoe_wan6mape" ] && [ "$NFT_ACTIVE" = 1 ]; }
export CTL_EIF=' eif=udp eif_cgroups=services/my-proxy,services/sing-box'
CTL_EIM=udp CTL_ECMP=on PATH="$CTL_DIR3:$PATH" jp_ipoe_info_status wan6 wan6mape 2001:db8::1
CTL_EIF=''
echo "---EIM_OFF---"
CTL_EIM=off CTL_ECMP=off PATH="$CTL_DIR3:$PATH" jp_ipoe_info_status wan6 wan6mape 2001:db8::1
echo "---EIM_BOTH---"
NFT_ACTIVE=1 CTL_EIM=udp PATH="$CTL_DIR3:$PATH" jp_ipoe_info_status wan6 wan6mape 2001:db8::1
`, info);
  const [kmodEimUdpStatus, kmodEimOffStatus, bothStatus] = kmodStatusOut.split(/^---EIM_(?:OFF|BOTH)---$/m);
  assert.match(bothStatus, /^snat_backend=nft$/m);
  for (const k of ['ports', 'selected', 'eim_udp', 'eim_hits', 'eim_active'])
    assert.match(bothStatus, new RegExp(`^${k}=$`, 'm'));
  assert.match(kmodEimOffStatus, /^snat_backend=kmod$/m);
  assert.match(kmodEimOffStatus, /^selected=42$/m);
  assert.match(kmodEimOffStatus, /^exhausted=1$/m);
  assert.match(kmodEimOffStatus, /^ports=1004$/m);
  assert.match(kmodEimOffStatus, /^extended=5$/m);
  assert.match(kmodEimOffStatus, /^nat_fail=0$/m);
  assert.match(kmodEimUdpStatus, /^eim_udp=1$/m);
  assert.match(kmodEimUdpStatus, /^eim_hits=12$/m);
  assert.match(kmodEimUdpStatus, /^eim_misses=3$/m);
  assert.match(kmodEimUdpStatus, /^eim_conflicts=1$/m);
  assert.match(kmodEimUdpStatus, /^eim_active=2$/m);
  assert.match(kmodEimUdpStatus, /^eim_evictions=0$/m);
  assert.match(kmodEimOffStatus, /^eim_udp=0$/m);
  assert.match(kmodEimUdpStatus, /^eif_udp=1$/m);
  assert.match(kmodEimUdpStatus, /^eif_services=my-proxy sing-box$/m);
  assert.match(kmodEimOffStatus, /^eif_udp=0$/m);
  assert.match(kmodEimOffStatus, /^eif_services=$/m);
  assert.match(bothStatus, /^eif_udp=$/m);
  assert.match(kmodEimOffStatus, /^eim_hits=12$/m);
  assert.match(kmodEimUdpStatus, /^ecmp=1$/m);
  assert.match(kmodEimUdpStatus, /^ecmp_hits=20$/m);
  assert.match(kmodEimUdpStatus, /^ecmp_explores=5$/m);
  assert.match(kmodEimUdpStatus, /^ecmp_samples=30$/m);
  assert.match(kmodEimUdpStatus, /^ecmp_dsts_active=3$/m);
  assert.match(kmodEimOffStatus, /^ecmp=0$/m);

  // LuCI UI + i18n + Makefile checks for snat_backend, UDP NAT type and snat_ecmp
  assert.match(js, /form\.ListValue,\s*'snat_backend'/);
  assert.match(js, /o\.value\('nft'/);
  assert.match(js, /o\.value\('kmod'/);
  // One list for snat_eim and snat_eif: load, write and hide both together.
  const natForm = js.match(/\t\to = s\.option\(form\.ListValue, '_udp_nat'[\s\S]*?(?=\t\to = s\.option\(form\.Flag, 'snat_ecmp')/);
  assert(natForm, 'UDP NAT type fields found');
  const natConfig = {}, natOptions = {};
  new Function('s', 'form', 'uci', 'self', '_', 'var o;\n' + natForm[0])({
    option: (type, name) => (natOptions[name] = { name, values: [], deps: [],
      value(v) { this.values.push(v); }, depends(...a) { this.deps.push(a); } })
  }, {}, { get: (c, s, o) => natConfig[o], set: (c, s, o, v) => { natConfig[o] = v; }, unset: (c, s, o) => { delete natConfig[o]; } },
  { services: { 'sing-box': { instances: { a: {} } }, idle: {}, dnsmasq: { instances: { cfg: {} } } } }, text => text);
  const natType = natOptions._udp_nat, natServices = natOptions.snat_eif_service;
  assert.deepEqual(natType.values, ['off', 'eim', 'eif']);
  assert.deepEqual(natType.deps, [['snat_backend', 'kmod']]);
  for (const [value, eim, eif] of [['off', '0', '0'], ['eim', '1', '0'], ['eif', '1', '1']]) {
    natType.write('config', value);
    assert.deepEqual(natConfig, { snat_eim: eim, snat_eif: eif });
    assert.equal(natType.load('config'), value);
  }
  natConfig.snat_eim = '0';
  assert.equal(natType.load('config'), 'off', 'EIF without EIM has no effect');
  natType.remove('config');
  assert.deepEqual(natConfig, {});
  assert.equal(natType.load('config'), 'off');
  assert.deepEqual(natServices.values, ['dnsmasq', 'sing-box'], 'suggests running services');
  assert.deepEqual(natServices.deps, [['_udp_nat', 'eif']]);
  assert.equal(natServices.retain, true, 'changing the NAT type keeps the list');
  for (const value of ['', 'my-proxy', 'sing_box.1']) assert.equal(natServices.validate('config', value), true);
  for (const value of ['a/b', 'a b', 'a,b', '*']) assert.notEqual(natServices.validate('config', value), true);
  assert.match(js, /form\.Flag,\s*'snat_ecmp'[\s\S]*?o\.depends\('snat_backend',\s*'kmod'\)/);
  const backendField = view.statusFields().find(f => f.id === 's-snat-backend');
  assert(backendField, 'statusFields includes s-snat-backend');
  assert.equal(backendField.get({ snat_backend: 'kmod', psnat: { selected: '42', exhausted: '1' } }).text,
    'Kernel module');
  assert.equal(backendField.get({ snat_backend: 'nft' }).text, 'nftables');
  // Kernel module counters: own section, failures summed and itemised.
  const snatField = id => view.statusFields().find(f => f.id === id);
  const kmodData = { snat_backend: 'kmod', port_info: '1000-1015 2000-2015',
    psnat: { ports: '30', selected: '42', extended: '5', exhausted: '1', budget_miss: '2', nat_fail: '0',
      eim_udp: '1', eim_active: '2', eim_hits: '12', eim_misses: '3', eim_conflicts: '1', eim_evictions: '0',
      ecmp: '1', ecmp_dsts_active: '3', ecmp_hits: '20', ecmp_explores: '5', ecmp_samples: '30' } };
  assert.equal(snatField('s-snat-ports').get(kmodData).text, '30 (2 reserved for port forwarding)');
  assert.equal(snatField('s-snat-ports').get({ ...kmodData, port_info: '1000-1029' }).text, '30');
  assert.equal(snatField('s-snat-ports').get({ psnat: {} }).text, 'Unavailable');
  const natText = psnat => snatField('s-snat-udp-nat').get({ snat_backend: 'kmod', psnat });
  assert.deepEqual(natText(kmodData.psnat), { text: 'EIM (active: 2, hits: 12, misses: 3, conflicts: 1)', ok: true });
  assert.deepEqual(natText({ ...kmodData.psnat, eif_udp: '1' }),
    { text: 'Full Cone (EIM + EIF) (active: 2, hits: 12, misses: 3, conflicts: 1)', ok: true });
  assert.deepEqual(natText({ eim_udp: '1' }), { text: 'EIM', ok: true });
  assert.equal(natText({ eim_udp: '0', eim_hits: '0' }).text, 'Off');
  assert.equal(natText({ eim_udp: '0', eim_hits: '' }).text, 'Off');
  assert.equal(natText({ eim_udp: '' }).text, 'Unavailable');
  const natServiceText = psnat => snatField('s-snat-eif-services').get({ psnat }).text;
  assert.equal(natServiceText({ eif_services: 'my-proxy sing-box' }), 'my-proxy, sing-box');
  assert.equal(natServiceText({}), '-');
  const ecmpEnabled = snatField('s-snat-ecmp').get(kmodData);
  assert.equal(ecmpEnabled.text, 'Enabled (targets: 3, hits: 20, explores: 5, samples: 30)');
  assert.equal(ecmpEnabled.ok, true);
  assert.equal(snatField('s-snat-ecmp').get({ snat_backend: 'kmod', psnat: { ecmp: '1' } }).text, 'Enabled');
  assert.equal(snatField('s-snat-ecmp').get({ snat_backend: 'kmod', psnat: { ecmp: '0' } }).text, 'Disabled');
  assert.equal(snatField('s-snat-ecmp').get({ snat_backend: 'kmod', psnat: { ecmp: '' } }).text, 'Unavailable');
  assert.equal(snatField('s-snat-selected').get(kmodData).text, '42');
  assert.equal(snatField('s-snat-extended').get(kmodData).text, '5');
  const failed = snatField('s-snat-failed').get(kmodData);
  assert.equal(failed.text, '3 (no free port: 1, search limit: 2, NAT error: 0)');
  assert.equal(failed.ok, false);
  assert.equal(snatField('s-snat-failed').get({ psnat: { exhausted: '0', budget_miss: '0', nat_fail: '0' } }).text, '0');
  assert.equal(snatField('s-snat-failed').get({ psnat: { exhausted: '' } }).text, 'Unavailable');
  assert.match(js, /'jp-snat-section'[\s\S]*display:none/);
  assert.match(js, /snatSection\.style\.display = data\.snat_backend === 'kmod'/);
  // Option labels stay short; the trade-off lives in the description.
  assert.match(js, /o\.value\('nft', 'nftables'\);/);
  assert.match(js, /o\.value\('kmod', _\('Kernel module'\)\);/);
  assert.equal(backendField.get({ snat_backend: '' }).text, '-');
  const potText = read('po/templates/jp_ipoe.pot');
  const zhPoText = read('po/zh_Hans/jp_ipoe.po');
  for (const msgid of [
    'SNAT Backend',
    'UDP NAT Type',
    'Full Cone for Proxy Services',
    'ECMP Optimization',
    'Kernel module',
    'Kernel Module SNAT',
    'Usable Ports',
    'Mapped Connections',
    'Extended Searches',
    'Failed Allocations'
  ]) {
    assert(potText.includes(`msgid "${msgid}"`), `pot missing ${msgid}`);
    assert(zhPoText.includes(`msgid "${msgid}"`), `zh_Hans po missing ${msgid}`);
  }
  // Every UI string is in the template and translated in each language, with
  // its %s/%d placeholders and markup intact (fmt() substitutes in order).
  const poEntries = text => new Map([...text.matchAll(/^msgid (".*")\nmsgstr (".*")$/gm)]
    .map(m => [JSON.parse(m[1]), JSON.parse(m[2])]));
  // The extractor below only sees single-quoted literals and one-line entries,
  // so refuse every other form instead of silently skipping it.
  const uiJs = js + '\n' + protoJs;
  assert.equal((uiJs.match(/\b_\(/g) || []).length, (uiJs.match(/\b_\(\s*'(?:[^'\\]|\\.)*'\s*\)/g) || []).length,
    'every _() call takes one single-quoted literal');
  const poEntriesChecked = (text, file) => {
    const entries = poEntries(text);
    assert.equal(entries.size, (text.match(/^msgid /gm) || []).length, `${file} has only one-line, unique entries`);
    return entries;
  };
  const potEntries = poEntriesChecked(potText, 'pot');
  const uiMsgids = [...new Set([...uiJs.matchAll(/\b_\(\s*'((?:[^'\\]|\\.)*)'\s*\)/g)].map(m => m[1].replace(/\\(.)/g, '$1')))];
  const markup = text => (text.match(/%[sd]|<[^>]+>/g) || []).join(' ');
  for (const lang of ['zh_Hans', 'ja']) {
    const po = poEntriesChecked(read(`po/${lang}/jp_ipoe.po`), lang);
    for (const id of uiMsgids) {
      assert(potEntries.has(id), `pot missing ${id}`);
      assert(po.get(id), `${lang} po missing or empty ${id}`);
      assert.equal(markup(po.get(id)), markup(id), `${lang} keeps placeholders and markup of ${id}`);
    }
    assert.deepEqual([...po.keys()].sort(), [...potEntries.keys()].sort(), `${lang} po matches the template`);
  }
  const pkgMakefile = read('Makefile');
  assert.doesNotMatch(pkgMakefile, /kmod-psnat|psnat-ctl/,
    'luci-app-jp-ipoe must keep kmod-psnat optional so standalone builds succeed');
  console.log('PASS kmod SNAT backend integration, validation, teardown/uninstall, UI and i18n');

  console.log(`PASS ${count} backend checks + package/UI structure and shell/JS syntax. Real browser/OpenWrt kernel not exercised.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
