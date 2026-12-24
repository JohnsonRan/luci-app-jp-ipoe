# Development guide

For installation and LuCI usage, start with the [user guide](../README.md).
This document covers implementation, maintenance commands and validation.
[CLAUDE.md](../CLAUDE.md) records the invariants coding agents must preserve.

## Build packages

This is an OpenWrt LuCI package, not a standalone binary. `root/` supplies
router filesystem files; `htdocs/` supplies LuCI JavaScript. Runtime package
dependencies are `map`, `kmod-nft-nat`, `conntrack`, `ucode`,
`ucode-mod-uloop`, `ucode-mod-ubus` and `ucode-mod-rtnl`. Select the app built-in (`y`) for
firmware images; the SDK instructions below are for build checks.

The [CI workflow](../.github/workflows/ci.yml) runs mock regressions and syntax
checks, executes `tests/snat-collision.py`, `tests/mss-clamp.sh` and
`tests/pppoe-return.sh` in isolated Linux network namespaces, and calls
`openwrt-psnat`'s KVM VM workflow to test `tests/snat-backend-switch.py`. That
workflow downloads a prebuilt VM kernel. While `openwrt-psnat` is still building a
new one on `main`, the CI waits up to 30 minutes for it, instead of building the
same kernel again.
For manual package builds, use an SDK matching the target
firmware and configured package feeds. The supported runtime baseline is OpenWrt
25.12+ / SNAPSHOT with **Linux 6.12 or newer**. Kernel versions alone do not establish
that optional modules or userspace tools are present.

Copy this repository into `package/luci-app-jp-ipoe` in that SDK, then run
these commands from the SDK root:

```sh
./scripts/feeds update luci packages
./scripts/feeds install -p luci luci-base
./scripts/feeds install -p packages map
echo "CONFIG_PACKAGE_luci-app-jp-ipoe=m" >> .config
make defconfig
make package/luci-app-jp-ipoe/compile V=s
```

The [Makefile](../Makefile) uses `luci.mk`. It already invokes `BuildPackage`;
do not add a second invocation or move the include before custom package
hooks. Keep the literal `# call BuildPackage - OpenWrt buildroot signature`
comment so OpenWrt's package scanner discovers the package.

The netifd protocol handler `/lib/netifd/proto/jpipoe.sh` is an ordinary
package file; no hook copies, patches or restores a system file. On a live
install, `post-install` only refreshes LuCI/rpcd state. OpenWrt 25.12 `apk`
separates upgrades into `post-upgrade` (running `default_postinst` with
`PKG_UPGRADE=1` and our `postinst-pkg`) and never invokes `pre-deinstall` or
`stop` during an upgrade. `default_postinst` starts an enabled service, so with
Enable at Boot on an upgrade runs `jp-ipoe-setup start`; with `enabled=0`,
manually applied MAP-E stays up. Ordinary stop and boot behavior are unchanged.

On live uninstall, `pre-deinstall` invokes `jp-ipoe-setup uninstall` directly:
the procd `rc.common` stop wrapper does not propagate `stop_service` failure.
Because `apk` runs `default_prerm` (service stop) first, the package-only action
holds the setup lock, runs guarded stop (and handles already-stopped or absent
interfaces), requests removal of the netifd MAP object, then waits up to 30s for
its absence from a valid interface dump. netifd retains that object until
protocol teardown completes; `up=false` also describes an in-progress teardown
and is not sufficient. After waiting, the action explicitly cleans the owned
SNAT table and verifies its absence with a readable nft dump, while the
`jpipoe` handler is still installed. Ordinary stop and the required boot
sequence are unchanged.

Timeouts/unknown state trigger best-effort SNAT cleanup and a nonzero result with
an `ERROR:` diagnostic, not a success claim; `apk` can still purge the package
files, so such failure requires manual review of partial network/firewall
state. Image-root hooks do nothing. No hook claims to validate live tunnel
behavior.

Bump `PKG_VERSION` / `PKG_RELEASE` when releasing. A successful package build is
not a live-line connectivity test.

## Runtime architecture

| Component | Responsibility |
| --- | --- |
| [`config.js`](../htdocs/luci-static/resources/view/jp_ipoe/config.js) | One LuCI view with Configuration, Status and Port Forwarding tabs. Calls the backend through `fs.exec`. |
| [`jp-ipoe-setup`](../root/usr/sbin/jp-ipoe-setup) | Validation, setup/stop/repair/boot, shared mutation lock and command dispatch. |
| [`jp-ipoe-readonly`](../root/usr/libexec/jp-ipoe-readonly) | Executable, single-argument inspection whitelist for read-only LuCI sessions. |
| [`config.sh`](../root/usr/share/jp-ipoe/config.sh) | Loads plugin settings and saved IPv4 forwarding rules from UCI. |
| [`jp-ipoe-info`](../root/usr/libexec/jp-ipoe-info) | Status and offline MAP-E parameter lookup. |
| [`jpipoe.sh`](../root/lib/netifd/proto/jpipoe.sh) | netifd `jpipoe` protocol (MAP-E only); publishes redirects after SNAT reservation. |
| [`jpipoe.js`](../htdocs/luci-static/resources/protocol/jpipoe.js) | Lets **Network → Interfaces** recognise `jpipoe`, its tunnel and error codes; no editable options. |
| [`jp-ipoe-map-nft`](../root/usr/libexec/jp-ipoe-map-nft) | Manages per-interface SNAT allocation via weighted `nft` (`inet jpipoe_<cfg>`) or optional `psnat-ctl` (`kmod`). |
| [`jp-ipoe-forward`](../root/usr/libexec/jp-ipoe-forward), [`forward.sh`](../root/usr/share/jp-ipoe/forward.sh) | Validates and updates IPv4 forwarding and native IPv6 allowances. |

Plugin configuration and IPv4 `forward` sections live in `/etc/config/jp_ipoe`.
Native IPv6 allowances are persistent `rule` sections in `/etc/config/firewall`.
New plugin options must stay synchronized across the default UCI file,
`config.sh` and the LuCI form.

Status polling runs every ten seconds only while the Status tab is visible;
entering that tab also refreshes immediately. There is one menu node, not
separate configuration/status pages.

### netifd protocol

The managed MAP-E section uses `proto 'jpipoe'`, a MAP-E-only handler derived
from the stock `map.sh`. It keeps the stock tunnel name `map-<cfg>`, rule file
`/tmp/map-<cfg>.rules` and `ipip6` tunnel, so status, forwarding, MSS clamping,
flow offloading and vendor HNAT see the same device. It reads only the
options setup writes; `maptype`, `rule` and `psid` do not apply. The stock
`map.sh` stays untouched for any other MAP interface.

netifd reads protocol handlers only when it starts; `ubus call network reload`
does not rescan them. Right after a package install without a reboot,
`ubus call network get_proto_handlers` lacks `jpipoe`.
A full setup then restarts the network service once, after validation and
before any managed state is written. `boot` checks after its stop (which only
checks roles) and before stopping PPPoE, which a restart would bring back up;
netifd normally has the handler by then. The restart briefly interrupts LAN,
Wi-Fi and PPPoE too; the LuCI Apply poll retries through it. A failed
restart, or a handler still missing after 30s, fails the setup with `ERROR:`.

There is no migration from versions before `jpipoe`: ownership checks refuse
their `proto 'map'` section.

### Kernel diagnostics

`jp-ipoe-info status` includes a `conntrack` object with `count`, `max`,
`insert_failed`, `drop` and `early_drop`. Values are decimal strings (including
`"0"`), avoiding 32-bit JSON truncation; `""` means unavailable. Counts/limits
come from `/proc/sys/net/netfilter/`; failure/eviction counters sum complete
per-CPU `conntrack -S` records. Command failure, an empty dump, missing fields,
malformed numbers or duplicate CPU records must not silently produce zeros.
Failure of this inspection does not fail the rest of interface status.

These are cumulative **system-wide** conntrack counters, not MAP-E port
occupancy, per-interface drops, or end-to-end packet loss. The UI labels this
scope and clears stale fields (displaying missing or malformed conntrack
counters as Unavailable) if a refresh fails. There is no background collector or
additional package dependency; polling remains confined to the visible Status tab.

### Apply, repair and boot

LuCI saves form changes to its rpcd session delta, explicitly commits only
`jp_ipoe`, then invokes setup. Save/commit failure blocks execution.

Setup is not run in the foreground of the LuCI request. `fs.exec` goes through
rpcd `file.exec`, which SIGKILLs the command at its exec timeout (`option
timeout 30` in the stock `/etc/config/rpcd`), and LuCI's XHR gives up after
20s, while a full setup legitimately waits minutes for WAN6 (initial wait plus
PPPoE-conflict recovery rounds). SIGKILL bypasses every trap, so a foreground
run would leave a stopped PPPoE fallback down and partial configuration behind.
LuCI therefore calls `apply` (start) or `apply_repair`, which refuse while a
live lock holder exists, truncate `/tmp/jp-ipoe-apply.log`, detach the real
command with its output appended to that log, and return immediately. The
read-only `apply_status` prints the log; the run ends with a
`JP_IPOE_APPLY_RC=<code>` line. The UI polls every 2s up to 5 minutes, then
reports the `ERROR:` lines, the unchanged marker, success, or (no marker) a
warning that no result was reported. `start`, `repair`, `stop` and `boot`
remain synchronous for SSH and the init script. Do not use global `uci.apply()`
to apply unrelated pending packages. Read ACL permits only the strict `jp-ipoe-readonly` wrapper;
write ACL permits the setup path and targeted UCI commit. Mutation handlers also
check session permissions. The wrapper must retain executable Git mode because
`fs.exec` invokes it directly. Validate both ACL enforcement and session handoff
on the target firmware; mocked JS and ACL shape checks do not prove either.

Normal `start` first calls the read-only `configuration_is_current` check. It
compares the settings setup owns: WAN6 device/DUID/prefix, MAP options, firewall
membership, PPPoE metrics and DHCP relay mode, plus that both interfaces and
odhcpd are up, the running MAP rule matches a fresh `mapcalc` for the current
prefix, and the `jpipoe_<iface>` SNAT table exists. It does not rely on a saved
success fingerprint, and it does not audit runtime details (SNAT rule contents,
routes, forwarding redirects): that drift is what Repair is for.

If all checks match, only plugin settings are committed, the live SNAT table is
rebuilt from the current reservations (`jp-ipoe-forward refresh_snat`: runtime
recheck, then one atomic nft transaction; existing conntrack bindings survive)
and stdout is `JP_IPOE_UNCHANGED=1`. Network/firewall/DHCP configuration is not
rewritten and those services are not reloaded. The refresh exists because
`dont_snat_to` is consumed by the SNAT helper at bringup and never written to
UCI, so the comparison cannot see a changed reservation; a refresh failure (tunnel
changed underneath, no port left for outbound NAT, or a backend switch that could
not complete) fails the Apply. The helper's own `ERROR:` line names the cause; the
setup then adds one that says the settings are saved but not applied and names the
backend that maps new connections now (`jp-ipoe-map-nft active`, same precedence
as the Status tab), instead of guessing a cause. Every failed Apply in LuCI also
says the settings are saved but not fully in effect, because `jp_ipoe` is
committed before the run. `validate_config` rejects malformed reservation entries before any
write, since the only runtime symptom would be `INVALID_PORTSETS`. Anything
unknown takes the full setup path. Keep the checker in sync with options the
setup helpers write.

The init script deliberately has no config reload trigger: rpcd's `uci commit`
(used by LuCI Apply) emits `config.change`, and a trigger-driven restart would
tear MAP-E down behind the explicit Apply run.

The full pipeline validates configuration and the installed MAP handler,
configures WAN6 and its DUID, waits for IPv6, resolves automatic parameters if
enabled, creates MAP-E, updates the WAN zone and LAN IPv6 mode, then brings up
the tunnel. `ifup` only queues the bringup, so `bringup_mape` waits up to
`MAPE_UP_WAIT_TIMEOUT` (30s) for the interface to report up; a netifd handler
error (`errors[0].code`, such as `INVALID_MAP_RULE`, `NO_MATCHING_PD` or
`INVALID_PORTSETS`) or the timeout fails the start with an `ERROR:` line and
takes the same managed rollback as any other bringup failure. MAP-E MTU is
`1460`; PPPoE fallback metric is `200`. A failed apply
after network changes attempts to tear down managed MAP-E state; it is not a full
restore of the user's previous configuration. Required UCI writes, commits,
ifup, odhcpd restart and fw4 reload failures must not be hidden by later logs.
A MAP section newly created by this invocation can be removed even if its initial
options were only partly written. If cleanup itself fails, report partial state;
never claim the router was restored.

`setup_wan6()` creates a missing named WAN6 on the selected device. If its
configuration writes or commit fail, it attempts to delete only the interface
created by that call. Once WAN6 configuration commits successfully, later startup
failures and Stop keep the interface (the managed `ip6prefix` can still be cleared).
There is no cross-package rollback or persistent WAN6 ownership marker; inspection
commands do not create interfaces.

`validate_interface_roles()` rejects unsafe/equal names, LAN, an existing WAN6
that is not a DHCPv6 interface, and a MAP name already used by an unrelated
section/protocol/tunnel, or longer than 11 characters (the `map-` device name
must fit IFNAMSIZ). An existing MAP section must use `jpipoe` and link to the
selected WAN6. Start and Stop both permit a missing WAN6. These checks
intentionally refuse ambiguous partial state rather than guessing ownership.

Firewall selection is read-only until ownership is validated. Prefer WAN6's
existing unique zone, then the `wan` network's zone, then a uniquely named
`wan` zone. `resolve_ipoe_firewall_zone()` rejects ambiguous membership or an
existing MAP interface in another zone; normal startup checks this before
installing the handler or writing network configuration, and firewall setup
rechecks before adding membership. Stop checks for ambiguous WAN6/MAP membership
before teardown; repair and boot abort if stop is refused. Cleanup removes MAP
membership only from its actual zone. PPPoE fallback selection is confined to
the selected WAN zone, not interfaces merely named `wan` or `pppoe-wan`.
These guards preserve configuration boundaries; they do not add multi-WAN or
multi-LAN support, or serialize external UCI edits.

`repair` deliberately uses managed stop/start and bypasses the shortcut.
When boot startup is enabled, `boot` first stops managed IPoE and WAN PPPoE
interfaces, restarts WAN6 if it exists, then forces the full pipeline (which
creates WAN6 if missing). The boot service sets the managed MAP interface's
`auto=0` when Enable at Boot is on: netifd may reload the saved definition
before the service starts or during setup, but only explicit `ifup` should
start the tunnel. With the option off, setup restores the default autostart.

After successful setup, `/var/run/jp-ipoe-netifd` holds only the interface
names and netifd PID/start ticks for this boot. This event guard is not a
configuration cache. Stop and rollback disarm it before interface teardown.
The `95-jp-ipoe` iface hotplug hook dispatches a detached `resume_mape` on
WAN6 ifup/address/prefix updates. Under the normal mutation lock, check
ownership, pending UCI edits, MAP status and the direct WAN6 address. For an
unchanged /64 only a replacement netifd may receive a targeted MAP `up`.
An ordinary renewal must not override a manual stop or retry failed DAD.

When Auto Parameters is also on, a different direct /64 can trigger recovery
both after a network restart and for an active or dependency-suspended MAP.
Resolve that exact /64 via `resolve_addr` before disrupting the old tunnel.
Stage the WAN6 prefix and MAP settings together in a private UCI save directory,
commit network once, stop only an active managed MAP, and reload netifd.
Verify the new address and installed /64 before requesting MAP `up`. Neither
the boot pipeline nor an explicit WAN6 `ifup` is used. fw4 handles MAP ifup.
Unsupported, ambiguous or manual prefixes are not rewritten. A reload failure
after commit leaves the new settings on disk; check the log and use Repair
if required.

Only on boot, with matching DHCPv6 device, request options, DUID and LAN relay
configuration, the stop phase may retain a candidate WAN6 prefix. It still
removes MAP and restarts WAN6. An unconfirmed shutdown disables reuse. After
restart, compare the single global address in netifd's `ipv6-address` (not
an assignment or kernel route) with both the installed and configured /64.
A match skips another `ifup`; a change needs one prefix update and restart,
then verification before MAP setup. Ambiguous or missing addresses take the
normal clean setup path. Stop, Repair and server mode do not retain a prefix.
In relay mode retire the old WAN6 `ip6assign=64` so the uplink does not compete
with LAN for a single /64. Leave other custom lengths alone. Server mode keeps
its previous assignment policy.

Ordinary full setup can also stop PPPoE and retry WAN6 if initial IPv6
acquisition fails. After a
locked operation returns, `run_locked()` attempts to restore its stopped PPPoE
interfaces while still holding the lock, on both success and failure. INT, TERM
and HUP terminate the operation and use the same cleanup path; repeated signals
during restoration are ignored. A restoration failure changes an otherwise
successful result to failure. SIGKILL, power loss and a failed restoration are
not covered by a recovery guarantee. Do not make ordinary Apply perform the unconditional boot recovery
sequence.

### WAN6 identity and MAP parameters

NTT setup uses DHCPv6 DUID-LL: `00030001` followed by the WAN MAC without
separators, for example `00030001aabbccddeeff`. The effective interface/global
DUID is checked first. If needed, only WAN6's `clientid` is written; the global
default DUID is left untouched.

Every valid configuration uses Auto Parameters or complete manual MAP/BR
parameters, so both modes manage `wan6.ip6prefix` from the current WAN6 prefix,
regardless of LAN relay mode. Manual mode requires `br_addr`, `ipaddr` and
`ip6prefix` before any setup writes; there is no prefixless PD-matching mode.

Automatic lookup uses the bundled [`mape-rules`](../root/usr/share/jp-ipoe/mape-rules)
data, one basic mapping rule per line:
`<ipv6 prefix>/<len> <ipv4 prefix>/<len> <ea-len> <psid-len> <psid-offset> <br>`.
The longest matching IPv6 prefix wins; no rule contains another, and the
regression test checks alignment and PSID length for every line. v6plus and
IPv6 Option rules come from the fc2 calculator tables. OCN Virtual Connect
rules are the list fetched from the OCN rule server (`/33` to `/40`,
including blocks the fc2 calculator reports as unsupported), published as
`ocn-map-rules.txt` in [imototakashi/ocnvc-calculation](https://github.com/imototakashi/ocnvc-calculation).

To refresh OCN data, convert that file's
`<prefix> <len> <ipv4> <len> <psid-len> <ea-len> <br>` columns with offset
`6`. `resolve` supplies the matched rule as `JP_AUTO_*` shell assignments
and validates each field first, because callers eval the output; `mapcalc`
still computes the host IPv4 address, PSID and ports. Unsupported prefixes
fail lookup, rather than silently selecting another provider. Manual-mode numeric defaults
`20/38/18/6/6` are OCN-oriented, not a universal rule.

### Event-assisted waits

For a pending WAN6 address or MAP bringup, `jp-ipoe-wait.uc` listens for
netifd's `network.interface` events via ubus. For CE address DAD it watches
RTNLGRP_IPV6_IFADDR via rtnl. These short-lived ucode helpers subscribe before
reading status, recheck on notifications and use a 3s safety check for missed
events. There is no persistent listener. The shell validates the result again,
including netifd error codes and DAD failure. If a valid wake races a state
change, the shell rechecks for the remaining budget only. A failed helper
does not fall back to polling: WAN6/MAP return an error, and CE setup unwinds
with `CE_DAD_LISTENER_FAILED`. A genuine DAD deadline is distinct from an
observer failure. Neither the NGN retransmit timer nor DAD itself is changed.

### CE address and DAD

The kernel's ip6 tunnel transmits only once its local (CE) address is
configured and past DAD; until then it drops each packet and logs
`map-<cfg> xmit: Local address not yet configured!` (rate-limited). DAD lasts
`dad_transmits` x RetransTimer, and NTT NGN router advertisements carry a 10s
RetransTimer (`/proc/sys/net/ipv6/neigh/<wan>/retrans_time_ms` reads `10000`),
so DAD there takes about 10-11s.

The stock handler publishes the tunnel and its IPv4 default route first and only
then adds the `<cfg>_` alias that carries the CE address, so LAN IPv4 traffic was
blackholed for that whole window. The `jpipoe` handler adds the alias just
before `proto_send_update`, waits via `jp-ipoe-wait.uc` (RTNL `RTM_NEWADDR`/
`RTM_DELADDR` on `RTNLGRP_IPV6_IFADDR`, up to `JP_IPOE_CE_DAD_WAIT`, 15s) and
verifies `ip -6 addr show to <CE>/128`. A missing or tentative address at timeout is
inconclusive, so the handler still publishes for compatibility. A confirmed
`dadfailed` instead aborts MAP-E before publishing any route or redirect.
The handler takes down the alias if its creation succeeded, removes any SNAT
table installed by this setup and the temporary rule file, reports
`CE_DAD_FAILED` and blocks automatic restart. This leaves other routes such as
PPPoE usable; fix the address conflict before retrying. `MAPE_UP_WAIT_TIMEOUT`
leaves room for the wait. The alias JSON is built in a subshell because
`json_init` would otherwise wipe the pending `proto_init_update` message.

### SNAT allocation

The `jpipoe` handler delegates multi-range allocation to `jp-ipoe-map-nft`
instead of the stock handler's SNAT (first range only before `map` 8).

`build_ranges()` normalizes the legal port union and splits it around manual
and managed forwarding reservations. New TCP/UDP mappings and ICMP echo IDs
use native nftables `numgen inc` and a verdict map to rotate among `pool_*`
chains. Native range SNAT can avoid occupied tuples **inside the selected
segment**, unlike the previous forced single-port mapping. A legal source port
must not be forced through unchanged: its translated tuple may already exist.

The rotation is weighted by segment size: `numgen inc mod <total ports>` over a
map with one slot per port. Each pool's slots sit at the evenly spaced positions
`(2k+1)/(2*size)`, sorted. This spreads out each pool's turns but does not
guarantee distinct pools for consecutive flows, including at wraparound.
The generator checks the final slot count before submitting any rules: nft
would otherwise accept a sparse map and leave some flows without SNAT.
An even per-pool rotation (`mod <pool count>`) was wrong once reservations cut
a run into fragments: forwards on 1248/1249/1251/1253 leave one-port pools 1250
and 1252, and each got as many new flows as a 16-port pool. If another flow to the
same destination (e.g. an upstream DNS resolver) selects an occupied singleton,
it can be dropped at conntrack confirm. This can increment both `insert_failed`
and `drop`; matching counters alone do not identify the cause. The map
holds `RANGETOTAL` entries (about 1004 for OCN); building it adds well under
0.1s on a Filogic router.

This is not whole-pool fallback. A full selected segment can still lose packets
while another segment has space. Later allocations rotate segments, but this
does not guarantee immediate recovery, zero packet loss, or endpoint-independent
mappings across separate destinations.

The helper recreates `inet jpipoe_<cfg>` in one nft transaction, preserving
existing conntrack mappings and removing obsolete pool chains. Teardown removes
the per-interface table (and any `psnat-ctl` `--ifname` policy).

When `snat_backend` is set to `'kmod'` and the optional `kmod-psnat` +
`psnat-ctl` packages are installed and loaded, `jp-ipoe-map-nft` installs an
`--ifname map-<cfg>` policy (priority `90`, ahead of `fw4`'s `100` and behind
`jpipoe_<cfg>`'s `0`) via `psnat-ctl set` before removing any existing
`jpipoe_<cfg>` table, and conversely installs `jpipoe_<cfg>` before calling
`psnat-ctl del` when switching back to `nft`, avoiding any un-NATted window.
When `snat_eim`, `snat_eif` or `snat_ecmp` is enabled (`1`) alongside `'kmod'`, `jp-ipoe-map-nft`
passes `--eim` / `--eif` / `--ecmp` to `psnat-ctl set`, then verifies `psnat-ctl get --ifname`
reports `eim=udp` / `eif=udp` / `ecmp=on` before removing any existing `jpipoe_<cfg>` table.
The switch is not a transaction. If the new policy cannot be kept (the feature
readback fails, or the `jpipoe_<cfg>` table cannot be removed) and that table is
confirmed present, the helper withdraws the policy: the table still maps every new
connection first, so this leaves no gap and restores the previous nft-only state.
With no table, or an unreadable nft state, the policy may be the only SNAT and
stays. A failed `nft -f` leaves the previous rules in place.
Changing a `snat_*` option takes effect hot via `refresh_snat_reservations` without
restarting MAP-E. `jp-ipoe-info` parses `eim=udp|off`, `eif=udp`, `eif_cgroups=` and
`ecmp=on|off` from `psnat-ctl get` and `eim_*` / `ecmp_*` counters from
`psnat-ctl stats` for the Status tab. If
`psnat-ctl` is missing or the module is not loaded, `validate_config` and
`apply_rules` abort before changing live state.

### UDP Full Cone

LuCI shows `snat_eim` and `snat_eif` as one **UDP NAT Type**, because psnat
refuses `--eif` (endpoint-independent filtering, 0.7.0+) without `--eim`.
`snat_eif` has no effect without `snat_eim=1` and `snat_backend='kmod'`
(`jp_ipoe_eif_enabled`).

psnat reverses the translation of new inbound UDP flows to an open mapping and
sets conntrack label 127 on them, but fw4 still drops them. `psnat-sync` manages
accept rules for its own policies and refuses `map-*` devices, so
`write_eif_rules` installs them here as
`/usr/share/nftables.d/chain-post/<chain>/90-jp-ipoe-eif.nft`. fw4 appends these
to its own chains, after the user's rules and before the final reject. This
needs its `auto_includes` option, which is on by default. Label 127 is reserved
for psnat: do not set it in other rules.

- `forward`: flows to LAN hosts, which always have `ct status dnat`.
- `input_<zone>`, only with `snat_eif_service`: flows to router services. A
  service that sends from a port of the pool needs no DNAT, so the rule matches
  the label alone. The zone comes from `resolve_ipoe_firewall_zone`.

`snat_eif_service` lists procd services. `jp_ipoe_eif_cgroups` turns them into
`--eif-cgroups services/<name>,...` (0.8.0+, at most 255 bytes). psnat compares
the cgroup of the sending socket, so a service may restart at any time. The
write ACL grants ubus `service list` for the suggestions in LuCI; without it the
name can still be typed.

`validate_eif` refuses missing requirements before any write: `--eif` and
`--eif-cgroups` in the `psnat-ctl` usage text, conntrack label support,
`auto_includes`, a valid list, cgroup v2 and a usable zone name. It does not ask
the loaded module, which can still refuse the policy, for example if an old one
is loaded after an upgrade or the kernel has no socket cgroups. It probes the
label with `nft -c`, because one unsupported statement makes nft reject the whole
fw4 ruleset. The helper then reads back `eif=udp` and `eif_cgroups=` from the
kernel.

The full pipeline writes the rules in `apply_firewall_config` for bringup's `fw4
reload`. The unchanged path calls `refresh_eif_rules` after the SNAT refresh. It
reloads fw4 only if a file changed, and runs `fw4 check` first, because `fw4
reload` hides nft errors. If that fails, it removes the files and fails the
Apply, so that later reloads work. The next Apply tries again, also if Full Cone
is off by then and only the loaded rule is left. A stopped firewall is left alone
and reads the files when it starts. Changing the zone name needs another Apply.
`remove_managed_includes` removes the rules in every chain, whatever the current
settings are.

Changing the UDP NAT type, ECMP, the address or the port set closes all open
mappings to new remote hosts. Adding or removing a port forward changes the port
set, too. A mapping opens again with the first packet of a new conntrack entry,
so a socket that only keeps talking to known hosts stays closed until it contacts
another one or its entry expires. An identical refresh and a changed service list
keep the mappings, except those of removed services.

### MediaTek vendor HNAT

The vendor `mtkhnat` driver (for example GL.iNet firmware) offloads ipip6
tunnels as DS-Lite unless `/sys/kernel/debug/hnat/mape_toggle` is 1. In
DS-Lite mode, IPv4 downloads from LAN clients stall after roughly 50-130 KB
once the hardware binds the flow, while downloads on the router work. MAP-E
setup writes 1 only for the configured interface and WAN6, before publishing.
The switch affects all PPEs and disables DS-Lite offload. Skip it if DS-Lite
is up or pending, or netifd state cannot be verified. Concurrent hardware
offload of both tunnel types is not supported.

The driver may log the old mode to the kernel instead of returning it. Leave
a readable 1 alone; otherwise track our switch in `/var/run/jp-ipoe-hnat-mape`.
The last `jpipoe` teardown restores the driver default (0), not an assumed
readback value. Stop retries cleanup if netifd lost the interface. Keep the
marker on uncertain peer state or failed reset. A failed switch warns but
does not block publication. Mainline `mtk_ppe` has no such switch.

### MSS clamping

The tunnel MTU is 1460 (`MAPE_MTU`) while LAN hosts usually use 1500. Without
MSS clamping, TCP through MAP-E depends on PMTU discovery, and sites whose
path drops the ICMP errors stall after the handshake. A WAN zone's
`mtu_fix` covers MAP-E once the interface joins the zone, but users can turn
it off, and the package does not own that zone option.

Setup therefore always installs its own fw4 include,
`/etc/nftables.d/61-jp-ipoe-mss-clamp.nft` in `inet fw4`. At priority `mangle`,
`jp_ipoe_mss_clamp` checks ingress in forward and `jp_ipoe_mss_clamp_out` checks
egress in postrouting (including rerouted local traffic), as fw4 does for
`mtu_fix` (`tcp flags syn / fin,syn,rst tcp option maxseg size set rt mtu`)
for `oifname` and `iifname` `map-<cfg>`. With `mtu_fix` also on, the second
clamp is a no-op: the kernel only lowers an MSS. The include is written in the
full pipeline (`apply_firewall_config`), compared by `configuration_is_current`
(`mss_clamp_is_current`), loaded by bringup's `fw4 reload` and removed by
`teardown_managed_ipoe`. There is no option to disable it.

### PPPoE split routing and TCP conntrack tuning

All four options are off by default and are managed state: Stop (and therefore
uninstall and a failed start's rollback) removes them.

`udp_via_pppoe`, `other_via_pppoe` and `reply_via_pppoe` use the full pipeline
(`apply_firewall_config`). They share the original UDP split state until
all three are off. `configuration_is_current` compares the rendered include and
network UCI through `udp_split_is_current`, so toggling any switch or
changing active UDP exclusions restarts MAP-E.

- `udp_via_pppoe` selects UDP except for `udp_pppoe_exclude_ports`.
- `other_via_pppoe` selects protocols other than TCP, UDP and ICMP. It also
  selects TCP 1723 and UDP 500/4500 independently of the UDP exclusions to
  keep PPTP and IPsec control and data traffic on the same uplink.
- `reply_via_pppoe` marks new IPv4 flows arriving on the PPPoE device (`pppname`
  or `pppoe-<section>`, validated for safe characters and a 15-byte limit), restores
  the packet mark on non-`lo`/non-`map-<cfg>` ingress (covering multi-LAN/VLAN
  replies and strict `rp_filter=1`) and in `jp_ipoe_udp_pppoe_out` (`output`
  `route` hook) for router-originated replies. It never opens firewall ports.

Owned state:

- `/etc/nftables.d/60-jp-ipoe-udp-pppoe.nft`: chain `jp_ipoe_udp_pppoe` in
  `inet fw4`, prerouting at `mangle - 1` (plus `jp_ipoe_udp_pppoe_out` at `type
  route hook output priority mangle` when `reply_via_pppoe` is enabled, and
  `jp_ipoe_udp_pppoe_post` at `postrouting` `mangle` when `udp_via_pppoe` or
  `other_via_pppoe` is enabled). Selected new, unconfirmed (`ct status &
  confirmed == 0`) IPv4 flows from the `lan` L3 device to non-private unicast
  destinations (and new flows arriving on the PPPoE device under
  `reply_via_pppoe`) get ct mark bit `0x10000000`, copied to the packet mark.
  If PPPoE is down (such as during the boot window before PPPoE fallback is
  restored, or during a PPPoE reconnect) and an unconfirmed marked flow falls
  back to `map-<cfg>`, `jp_ipoe_udp_pppoe_post` clears bit `0x10000000` before
  SNAT and conntrack confirmation; the `confirmed` guard also keeps later
  unreplied packets of that flow from being re-marked once PPPoE recovers, so
  flows already SNATed to the MAP-E address are never steered out `pppoe-wan`.
  The bit is outside fw4/Tailscale's `0x00ff0000`.
- `network.jp_ipoe_udp_local_rule` (`fwmark 0x10000000/0x10000000 lookup main`,
  `suppress_prefixlength 0`, priority 4599, installed only when
  `reply_via_pppoe` is enabled so existing `udp_via_pppoe`/`other_via_pppoe`
  users see no behavior change), `network.jp_ipoe_udp_rule` (`fwmark
  0x10000000/0x10000000 lookup 4600`, priority 4600) and
  `network.jp_ipoe_udp_route` (default route on the PPPoE interface in table
  4600). Priority 4599 keeps specific routes in `main` (LAN/VLAN delivery, NAT
  reflection and router-to-LAN ICMP errors) while suppressing `/0` so external
  replies fall through to table 4600. netifd owns the route, so it follows PPPoE
  reconnects. When PPPoE is down the table is empty and lookup falls through to
  `main` (MAP-E).

The PPPoE interface must be the only PPPoE section in the selected WAN zone
(`find_udp_split_pppoe`); `validate_config` refuses none or several before any
write. Masquerade comes from the WAN zone. Bringup's `ifup` reloads netifd
and its `fw4 reload` loads the include; removal reloads only what changed.
OpenWrt's default `rp_filter=0` works directly; if strict `rp_filter=1` is
enabled on the router, `net.ipv4.conf.all.src_valid_mark=1` (or per-interface
`src_valid_mark=1` on the PPPoE device) is required so Linux
`fib_validate_source` honors mark `0x10000000` (same as WireGuard/mwan3).

`tcp_be_liberal` is runtime-only: `/etc/sysctl.d/90-jp-ipoe-tcp-liberal.conf`
plus a live write to `/proc`. It is applied on both the full and unchanged
Apply paths, with no service reload. Disabling resets the kernel value to `0`
only if the package's sysctl file existed, so a value set elsewhere is left
alone.

### IPv4 forwarding

Creation checks assigned ranges, manual reservations, strict IPv4/subnet
membership and a direct `lan` FIB route, protocol-aware UCI redirects,
router bindings (including IPv6 sockets) and
outbound conntrack mappings. It requires readable socket/conntrack state and
rejects active `miniupnpd`. Custom nft rules, other dynamic mapping services and
external reachability are outside these local checks. `ip -4 route get` rejects
local, indirect and non-LAN destinations even if their addresses fall inside
the LAN subnet. Query failure suspends publication instead of assuming a safe
route. This lookup is a snapshot in its query context, not a proof about future
routes or packets with different policy-routing marks/sources.

The SNAT reservation is the union of manual ports and saved managed ports for
the current public IPv4. A managed reservation excludes both TCP and UDP, even
for a single-protocol forward; at least one port must remain for outbound NAT.
No persistent firewall redirect is created and `dont_snat_to` is not rewritten.

Addition reserves SNAT ports first, rechecks conflicts, then uses netifd
`set_data` and fw4 reload to publish DNAT. The ucode merge changes only the
selected firewall entry, preserving other interface data. `jpipoe.sh` follows
the same reservation-before-publication order when rebuilding an interface.

Deletion withdraws DNAT before releasing the saved reservation. An unconfirmed
rollback retains saved state/reservations and reports possible active access;
a failed SNAT refresh can leave an extra reservation rather than risk a collision.
Even stale UCI allocations require readable netifd state before deleting saved
rules. A failed/unknown interface query retains the saved record; it is not
interpreted as an offline interface. This includes an interface already removed
from netifd: automatic deletion is conservatively refused without runtime proof;
manual saved-state cleanup requires separately checking live firewall state.
Neither path restarts the tunnel nor
flushes conntrack. Existing sessions may
continue after deletion. Rules bind to public IPv4 plus external port;
incompatible allocations or local conflicts suspend them instead of reassigning
them silently. NAT loopback/reflection is not provided.

### Native IPv6, device selection and dual stack

IPv6 uses persistent fw4 ACCEPT rules in the reserved `jp_ipoe6_*` namespace,
not NAT66 or MAP-E reservations. Kernel parsing and a direct `lan` route check
validate the destination. Add/delete reloads fw4 without restarting interfaces
or clearing conntrack. MAP-E need not be up.

Deletion disables and commits the owned rule before reload, confirms withdrawal,
then deletes saved state. Unknown nft state is not confirmed removal: retain
the disabled rule for retry and report inspection failure. Other rules or
existing connections may still allow access. Rules intentionally survive MAP-E
stop, reboot and plugin uninstall; preserve this warning in the UI/user guide.

Device selection calls stock `luci-rpc getHostHints` directly through LuCI RPC,
with an explicit read ACL grant, not a setup shell wrapper.
It fills current addresses and offers global IPv6 candidates, with manual input
as fallback. It is not dynamic MAC binding. Dual-stack creation executes two
independently saved commands sequentially and must report partial success.
Do not deploy a frontend that uses these commands onto an older backend without
checking compatibility.

## Command reference

LuCI inspections use `/usr/libexec/jp-ipoe-readonly`, which delegates to setup;
mutations and these SSH examples use `/usr/sbin/jp-ipoe-setup`. These examples are for
a router with the package installed. `start`, `repair` and `stop` change network
state; `repair` deliberately interrupts traffic.

```sh
jp-ipoe-setup status
jp-ipoe-setup resolve
jp-ipoe-setup start
jp-ipoe-setup repair
jp-ipoe-setup stop
```

Forwarding mutations use the setup lock. Substitute actual LAN addresses,
assigned external ports and IDs from `forward_list`; the examples below are not
usable public service endpoints. `forward_add` / `forward_add6` expose services.

```sh
jp-ipoe-setup forward_list
ubus call luci-rpc getHostHints '{}'
jp-ipoe-setup forward_add tcp 192.168.1.10 8080
jp-ipoe-setup forward_add tcpudp 192.168.1.10 8080 24080
jp-ipoe-setup forward_add6 tcp 2001:db8::10 8080
jp-ipoe-setup forward_remove cfg012345
# For IPv6, use the full jp_ipoe6_* ID from forward_list.
```

`ubus call network get_proto_handlers` lists `jpipoe` once netifd has loaded
the handler. Apply or `jp-ipoe-setup start` restarts the network service once
when it has not.

## Tests

### Mocked regression and syntax checks

From the repository root, with Node.js and POSIX `sh`/`awk` available:

```sh
node tests/port-forwarding.cjs
```

No npm dependencies are required. CI runs this suite first, then runs the Linux
netns kernel checks and calls `openwrt-psnat`'s KVM kmod backend-switch
workflow.
The suite includes relay/server-mode startup, interface-role and firewall
ownership guards, failure propagation, cleanup/retry, signal/lock ordering,
PPPoE scoping and BMR-aware status. WAN6 cases cover default/custom name creation,
DUID/device selection, reuse, creation errors/retry, retention after later failure
or Stop, and boot with/without an existing interface. These tests mock OpenWrt services; they do
not establish live netifd/fw4 or Internet behavior. The runtime firewall inspector
is exercised using JS-compatible ucode builtin substitutes; that is not native
ucode compilation/execution. On Windows, the wrapper's executable Git mode is
checked through Git (the host also needs Git Bash for the shell checks).

### Native event checks

On a Linux test host with ucode (uloop, ubus and rtnl), ubusd, ubus,
iproute2, util-linux and network namespace privileges, run
`sh tests/event-wait.sh`. It uses a private ubus socket and two temporary
network namespaces, exercising timeout, event delivery, already-ready state,
DAD success and address conflict. No router reboot or public traffic is needed.

### Native kernel checks

Use a Linux test host, not the production router. These checks need root,
`ip`, `nft` and Python 3. They create temporary network namespaces, contact no
external hosts, and do not change the host firewall.

Run from the repository root in a root shell with `uv` and system Python 3
available (no additional Python packages are needed):

```sh
uv run --no-project --offline --python /usr/bin/python3 tests/snat-collision.py
uv run --no-project --offline --python /usr/bin/python3 tests/snat-collision.py --scenario time-wait
uv run --no-project --offline --python /usr/bin/python3 tests/snat-collision.py --scenario cross-block
uv run --no-project --offline --python /usr/bin/python3 tests/snat-collision.py --scenario rotation
```

- The default collision fixture covers TCP/UDP/ICMP, reservation hot updates,
  failed transactions and existing-connection preservation.
- `time-wait` confirms a real TCP conntrack TIME_WAIT entry, then sets a fixed
  timeout **only on that isolated entry** to prevent sequence-dependent
  reclamation. It does not fabricate the TCP state.
- `rotation` compares equal per-pool rotation with the generated weighted
  rotation in separate namespaces. It sends 1004 UDP flows to one endpoint
  with four reservations splitting the first of 63 ranges. The control loses
  36 flows; the weighted rotation must use all 1004 legal ports exactly once.
  This is a single-cycle test, not a general guarantee against collisions.
- `cross-block` demonstrates the accepted limitation: the selected segment
  fills while another still has free ports. A successful test exit does not
  establish cross-segment fallback.

The collision fixture accepts `--protocol tcp|udp|icmp|all` and
`--helper /path/to/old/helper`. The old fixed-port helper fails the within-segment
and pinned TIME_WAIT controls.

`sh tests/mss-clamp.sh` (root, `ip`, `nft`, Python 3) renders the MSS clamp
include from `jp-ipoe-setup`, checks that it parses inside `table inet fw4`,
and forwards SYNs in both directions through a router whose `map-wan6mape`
uplink has MTU 1460. Each receiver must see 1460 before the include loads and 1420
after. Pass another `jp-ipoe-setup` path as the first argument to test it.

`sh tests/pppoe-return.sh` (root, `ip`, `nft`, Python 3) renders the PPPoE
return include from `jp-ipoe-setup` inside `table inet fw4`, configures
policy rules at priorities 4599 and 4600 and an `fw4`-style filtering
baseline, and verifies baseline MAP-E leakage under OpenWrt's default
`rp_filter=0` followed by DNAT replies, router-local `OUTPUT` replies,
outbound MAP-E default preservation, priority-4599 LAN delivery, closed-port
firewall enforcement, and strict `rp_filter=1` with `src_valid_mark=1`.

`python3 tests/snat-backend-switch.py --ctl /path/to/psnat-ctl` needs a
kernel with `psnat.ko` loaded (and `CONFIG_NFT_NUMGEN`), so it prints SKIP
on a plain host. It runs the real helper's apply nft → kmod → nft (including the
UDP EIM, Full Cone and ECMP toggles) and teardown in three namespaces. The Full
Cone check sends from a remote port that nobody contacted, through copies of the
fw4 rules above, to a LAN host and to a service in its own cgroup. It needs
psnat 0.8.0+; the mocked suite compares the copies with `render_eif_rule`.
After each switch, a connection opened earlier must keep its mapped port, and
new connections must use the configured backend: psnat's `selected` counter
counts every new flow the module maps and none that nft maps. It also checks
that a kernel policy installed beside the priority-0 `jpipoe_<cfg>` table maps
no new flow, which is why the switch fails unless the table is confirmed gone.
`openwrt-psnat`'s `make vm-test` runs it in a KVM guest when `JP_IPOE_DIR`
points at this checkout, and CI calls `openwrt-psnat`'s `vm-test.yml`
reusable workflow.

## Validation scope

Mock tests cover control flow and generated data. Namespace tests cover native
NAT behavior, not live MAP-E encapsulation or an NTT line. Package builds cover
packaging, not router acceptance. None of these proves zero packet loss or that
a particular Internet connectivity symptom has been fixed.

Live validation must separately cover WAN6/MAP-E startup, reconnects, netifd/fw4
updates and external reachability. Native IPv6 and dual-stack changes also need
real-device checks of address selection, partial failure, external access,
removal and persistence; mocked tests alone do not establish their behavior on
a deployed router.

Agree on scope with the router owner before backend deployment, exposing a
service, or disruptive restart/reboot testing. Frontend-only deployment does
not authorize those actions. Record firmware/kernel versions, tested operations
and remaining gaps in test or release records, rather than treating one
router's deployment history as the product's support contract.

## References

- [RFC 7597: MAP-E](https://datatracker.ietf.org/doc/html/rfc7597)
- [Legacy MAP draft](https://datatracker.ietf.org/doc/html/draft-ietf-softwire-map-03)
- [MAP-E calculator and rule-table source](http://ipv4.web.fc2.com/map-e.html)
- [OCN Virtual Connect rule list](https://github.com/imototakashi/ocnvc-calculation)
- [OCN connectivity test](https://v6test.ocn.ne.jp/)
