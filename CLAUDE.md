# CLAUDE.md

Engineering constraints for coding agents. User-facing docs live in [README.md](README.md); implementation details, build recipe and tests in [docs/development.md](docs/development.md). Keep this file to rules that are easy to break, not a session log.

## What this is

OpenWrt LuCI package for Japan NTT IPoE **MAP-E** (OCN Virtual Connect, JPNE v6plus). No binary: shell scripts, its own netifd protocol `jpipoe`, a LuCI view and UCI config. `root/` is copied verbatim to the device; `htdocs/` is LuCI JS. Runtime baseline: OpenWrt 25.12+ / SNAPSHOT (`apk`, Linux 6.12+, fw4/nftables, BusyBox ash). Firmware builds must include ucode and its uloop, ubus and rtnl modules; event waits do not support missing dependencies.

- Tests: `node tests/port-forwarding.cjs` (mocked OpenWrt, needs POSIX sh/awk). Real correctness still needs an OpenWrt device on a live NTT line.
- Build only inside the OpenWrt SDK (`luci.mk`). Keep the `luci.mk` include after the custom postinst/prerm hooks, do not call `BuildPackage` again, and keep the literal `# call BuildPackage - OpenWrt buildroot signature` comment (scan.mk needs it). CI: `.github/workflows/ci.yml` (regressions, Linux netns SNAT, KVM kmod backend switch via `openwrt-psnat`). Bump `PKG_VERSION`/`PKG_RELEASE` for releases.

## Layout

| Path | Role |
|---|---|
| `root/usr/sbin/jp-ipoe-setup` | Entry point: `start`, `repair`, `apply`/`apply_repair`/`apply_status`, `stop`, `boot`, `status`, `resolve`, `forward_*`, `uninstall` (package prerm only). Mutations run under `run_locked`. |
| `root/usr/share/jp-ipoe/config.sh` | `jp_ipoe_config_load` defaults, shared helpers (`jp_ipoe_mapcalc_lookup`, `find_pppoe_sections`, `jp_ipoe_proto_peers`). |
| `root/lib/netifd/proto/jpipoe.sh` | netifd `jpipoe` protocol, MAP-E only, derived from stock `map.sh`. Package-owned; never copied over a system file. |
| `root/usr/libexec/jp-ipoe-map-nft` | Multi-range SNAT backend selector: weighted `nft` (`inet jpipoe_<cfg>`) default or optional `psnat-ctl` (`kmod`). |
| `root/usr/libexec/jp-ipoe-info` | Status JSON, offline rule lookup (`resolve`, `resolve_addr`) from `mape-rules`. |
| `root/usr/libexec/jp-ipoe-forward` + `share/jp-ipoe/forward.sh` | IPv4 DNAT forwards (netifd data) and native IPv6 fw4 rules. |
| `root/usr/libexec/jp-ipoe-readonly` | Only exec path for the read ACL. |
| `htdocs/.../view/jp_ipoe/config.js` | Single view, three client-side tabs (Configuration / Status / Port Forwarding). |
| `htdocs/.../protocol/jpipoe.js` | Registers `jpipoe` for Network → Interfaces: tunnel device, error codes, no editable options. |

## Invariants

**Config**
- Manual mode (`auto=0`) requires `br_addr`, `ipaddr` and `ip6prefix`: mapcalc skips a rule without prefixes, so `validate_config` and the form (`rmempty=false`) both refuse before any write.
- A new option goes in `root/etc/config/jp_ipoe`, `config.sh` and `config.js`. If setup writes something from it, also compare it in `configuration_is_current`. If it is only consumed at runtime (like `dont_snat_to` by the SNAT helper), validate it in `validate_config` and make sure the unchanged path re-applies it (`refresh_snat_reservations`), or Apply silently does nothing.

**MAP rule data**
- `mape-rules` is one aligned BMR per line (`<v6>/<len> <v4>/<len> <ea> <psid> <offset> <br>`); the longest prefix wins and no rule may contain another (the regression test enforces both). Callers eval `resolve` output, so keep the per-field validation in its awk.

**Start / stop**
- `start` first runs `configuration_is_current`, which compares owned UCI state (normalizing `wan6.ip6prefix` as `/64`), interface/odhcpd liveness, the running MAP rule against a fresh `mapcalc`, and whether the SNAT table exists. A match commits `jp_ipoe`, rebuilds the live SNAT table from the current reservations (`jp-ipoe-forward refresh_snat`, one nft transaction; failure fails the Apply, reports saved-but-not-applied with the backend `jp-ipoe-map-nft active` sees, and must not guess a cause), syncs `network.<map>.auto` if `enabled` changed, and prints `JP_IPOE_UNCHANGED=1`, with no service reloads or firewall/DHCP writes. Runtime drift is what `repair` (forced stop+start) is for. `boot` also bypasses the shortcut. No persisted success fingerprint.
- LuCI never runs `start`/`repair` in the foreground: rpcd `file.exec` SIGKILLs at its exec timeout (30s stock) and LuCI's XHR gives up at 20s, while a full setup waits minutes for WAN6. LuCI calls `apply`/`apply_repair` (detached, log in `/tmp/jp-ipoe-apply.log`) and polls read-only `apply_status` until a `JP_IPOE_APPLY_RC=<n>` line appears.
- `bringup_mape` waits (bounded) for the MAP interface to be up; a netifd handler error (`errors[0].code`, e.g. `INVALID_MAP_RULE`) or a timeout fails the start with an `ERROR:` line. `ifup` alone is not success.
- `init.d/jp_ipoe` must not have a config reload trigger (rpcd's `uci commit` from LuCI Apply emits `config.change`, and a restart would tear MAP-E down behind the explicit Apply run), and defines an empty `shutdown()` so normal reboots do not run `stop` or wipe `wan6.ip6prefix` (breaking boot prefix reuse and writing flash unnecessarily).
- Failed full setup calls `rollback_failed_start`, which is managed MAP-E teardown and not a transaction. Report cleanup failure as partial state. Once WAN6 is configured, it stays through later failures and through Stop.

**Ownership guards**
- `validate_interface_roles`: WAN6 is missing or DHCPv6; MAP is missing or `jpipoe` with `tunlink`=WAN6; never LAN or equal names.
- `find_firewall_zone` / `resolve_ipoe_firewall_zone`: return 1 when missing, 2 when ambiguous; never move MAP into a second zone. PPPoE selection is scoped to the WAN zone.
- Do not loosen either set of guards.

**DUID and prefix**
- DUID-LL is `00030001`+WAN MAC, written only as the WAN6 `clientid`. Never touch the global DUID.
- Every valid configuration (auto or complete manual MAP/BR parameters) manages `wan6.ip6prefix`, regardless of LAN relay mode. Derive it from current WAN6 state, never a saved prefix.

**PPPoE fallback**
- `boot` stops managed IPoE and WAN PPPoE, restarts WAN6, then forces full setup. This sequence is explicitly required by the user; do not simplify away stop or WAN6 restart. Keep this separate from normal `start`. Only a matching relay boot may reuse its mandatory WAN6 restart; require a fresh direct address and matching live/configured /64. When Enable at Boot is on, the managed MAP has `auto=0` and the service starts it explicitly. Locked WAN6 hotplug recovery may request a targeted MAP up after netifd restart. Only Auto may restage a changed /64 and MAP parameters together, after resolving the direct address. Never run the boot/start pipeline from hotplug.
- `run_locked` restores stopped PPPoE while still holding the lock, on success, failure and INT/TERM/HUP. A failed restore makes the operation fail.

**`jpipoe` protocol**
- Never install anything over `/lib/netifd/proto/map.sh`. Keep the stock names `map-<cfg>` (device) and `/tmp/map-<cfg>.rules` (status, forwarding, HNAT peers, flow offloading). Keep the rule line in stock field order; `configuration_is_current` compares it.
- netifd loads handlers only at start. A full setup runs `ensure_jpipoe_protocol` after validation and before any managed write; `boot` runs it after its stop (role checks only) and before stopping PPPoE, because a restart would bring PPPoE back up behind `run_locked`: if `get_proto_handlers` lacks `jpipoe`, restart the network service once and verify; never restart on a failed lookup.
- No backward compatibility (the only user reflashes): no migration from the `proto map` layout of earlier versions, no legacy acceptance in guards, no restore of the `map.sh` they patched. Do not add any back.
- MAP-E setup adds the `<cfg>_` CE alias and waits (bounded by `JP_IPOE_CE_DAD_WAIT`) for its DAD before `proto_send_update`. Publish on timeout, but on explicit `dadfailed` unwind this setup’s alias, SNAT and rule file and report `CE_DAD_FAILED` without publishing. Listener failure is not timeout: unwind and report `CE_DAD_LISTENER_FAILED`. Building the alias JSON outside a subshell wipes the pending proto update. Keep `MAPE_UP_WAIT_TIMEOUT` above that bound.
- Only the configured MAP-E/WAN6 pair may enable the vendor `mtkhnat` `mape_toggle` before publishing. Skip if DS-Lite is active or pending. Restore only a package-owned switch after the last `jpipoe` teardown; a failed write warns but does not fail setup.
- Live prerm calls locked `uninstall` directly, not init stop (rc.common masks errors). After guarded stop, remove the netifd MAP object and wait for its disappearance from a valid dump; `up=false` alone is not teardown completion. Clean/check the owned SNAT table while the `jpipoe` handler is still installed. Keep this package-only barrier out of normal stop/boot.
- If uninstall cleanup fails, prerm reports partial state and returns failure. Image-root hooks do nothing: they never stop host services, and no package hook writes `map.sh`.

**SNAT**
- Rotate among `pool_*` chains via `numgen inc` + vmap, with range SNAT inside the selected segment. Weight the rotation by port count (`mod RANGETOTAL`, one interleaved slot per port); an even per-pool rotation overloads the one-port fragments that reservations leave behind.
- Do not force single-port preservation.
- Recreate the nft table in one nft transaction.
- Optional `snat_backend='kmod'` (`psnat-ctl` + `kmod-psnat`) installs `--ifname map-<cfg>` policies (priority 90) before removing `jpipoe_<cfg>` (priority 0), and installs `jpipoe_<cfg>` before deleting the `kmod` policy on switchback, so backend switching is gap-free. When a newly set policy cannot be kept (EIM readback or table removal failed), withdraw it only while `jpipoe_<cfg>` is confirmed present; otherwise it may be the only SNAT. Removing the old backend succeeds only when it is confirmed gone (`nft list tables`, a `psnat-ctl --json get` dump, or an unloaded module); a leftover priority-0 table still maps every new connection, so never swallow that failure. Fail closed if `psnat-ctl stats` fails; never make `kmod-psnat` a mandatory `LUCI_DEPENDS`. Optional `snat_eim=1` / `snat_ecmp=1` (hot-applied via `refresh_snat_reservations`, ignored on `nft`) pass `--eim` / `--ecmp` and must read back `psnat-ctl get --ifname` for `eim=udp` / `ecmp=on` before removing `jpipoe_<cfg>`.
- `snat_eif=1` (UDP Full Cone) works only with `kmod` and `snat_eim=1` (`jp_ipoe_eif_enabled`), and `snat_eif_service` becomes `--eif-cgroups services/<name>,...`. Both are hot-applied and must be read back as `eif=udp` / `eif_cgroups=`. `validate_eif` refuses missing psnat, conntrack label or cgroup v2 support before any write; never fall back silently.
- Full Cone needs fw4 accept rules, which `psnat-sync` does not manage for `map-*`. Owned files only: `/usr/share/nftables.d/chain-post/{forward,input_<zone>}/90-jp-ipoe-eif.nft`, matching `iifname map-<cfg>` and conntrack label 127 (reserved for psnat). `forward` also requires `ct status dnat`; `input_<zone>` must not, and exists only with listed services. Write them in the full pipeline, sync them on the unchanged path after the SNAT refresh (reload only on change, `fw4 check` first, withdraw on failure), and remove them in `remove_managed_includes` regardless of the current settings.

**MSS clamping**
- Always-on managed state: `/etc/nftables.d/61-jp-ipoe-mss-clamp.nft` clamps SYN MSS to `rt mtu` on `map-<cfg>` (both directions, as fw4 `mtu_fix`). Written in the full pipeline, compared by `mss_clamp_is_current`, removed by `teardown_managed_ipoe`. Never edit the WAN zone's `mtu_fix`.

**PPPoE split routing / liberal TCP conntrack**
- All are opt-in managed state, removed by `teardown_managed_ipoe`. Owned names only: `/etc/nftables.d/60-jp-ipoe-udp-pppoe.nft`, `network.jp_ipoe_udp_local_rule`/`jp_ipoe_udp_rule`/`jp_ipoe_udp_route`, `/etc/sysctl.d/90-jp-ipoe-tcp-liberal.conf`.
- `udp_via_pppoe`, `other_via_pppoe` and `reply_via_pppoe` share the UDP split network/fw4 state. Keep it while any is on, compare it in `configuration_is_current` (`udp_split_is_current`) and require exactly one WAN-zone PPPoE section (validate `pppname` or default `pppoe-<sec>` when `reply_via_pppoe=1`); never pick one.
- Other protocols exclude TCP/UDP/ICMP except TCP 1723 and UDP 500/4500. Keep these with GRE/ESP regardless of the UDP exclusions.
- Use bit `0x10000000` only; never touch fw4/Tailscale's `0x00ff0000` or MAP-E ingress. Guard LAN split classification with `ct status & confirmed == 0` and clear `0x10000000` in `jp_ipoe_udp_pppoe_post` (`postrouting` `mangle`) when an unconfirmed flow falls back to `map-<cfg>`, so flows already SNATed on MAP-E are not steered onto PPPoE once it recovers. Mark WAN ingress only on the resolved PPPoE device when `reply_via_pppoe=1`, with priority-4599 `lookup main suppress_prefixlength 0` and `jp_ipoe_udp_pppoe_out` (`type route hook output priority mangle`) for local replies; never bypass fw4 filtering.
- `tcp_be_liberal` is runtime-only and is re-applied on the unchanged path. Reset to `0` only when the package's own sysctl file existed.

**IPv4 forwarding**
- Reserve SNAT ports before publishing DNAT.
- Release a reservation only after withdrawal is confirmed.
- Unknown runtime state keeps the saved rule.
- No persistent firewall redirects; no edits to manual `dont_snat_to`.

**IPv6 forwarding**
- Persistent fw4 ACCEPT rules in the `jp_ipoe6_*` namespace that survive stop and uninstall; the UI must say so.

**LuCI and backend output**
- Read ACL execs only `jp-ipoe-readonly` (`status`, `resolve`, `apply_status`, `forward_list`); host hints use direct `luci-rpc.getHostHints` with a read ubus grant. The write ACL execs `jp-ipoe-setup` and grants ubus `service list` for the Full Cone service suggestions; keep it out of the read ACL, and keep the form working without it.
- Apply commits only `jp_ipoe` (never `uci.apply`), and save/commit failure stops the chain.
- Backend lines starting with `ERROR:` are what LuCI shows the user; keep the prefix.
- Status conntrack values: empty means unavailable, never zero.

**Deployment**
- Backend deployment and public-service exposure need separate authorization from frontend-only deployment.
- Check backend compatibility before deploying a newer frontend.

## Conventions

- POSIX `sh` only; use `/lib/functions.sh` `config_*` / `uci`, not hand-rolled parsing.
- Log through `log` / `log_err` (logger + stderr). The procd instance sets `JP_IPOE_SYSLOG_ONLY=1` so the stderr copy is skipped there (procd would log it again as `daemon.err`); keep both the env and the guard, and keep `procd_set_param stderr 1` for stray child output.
- Wrap UI strings in single-quoted `_('...')` and keep `po/templates/jp_ipoe.pot`, `po/zh_Hans/` and `po/ja/` in sync (the regression test checks every msgid, its translations and their `%s`/`%d`/markup). Substitute with the local `fmt()`, which fills placeholders in order, so translations cannot reorder them. Follow the Microsoft zh-CN and ja-JP software style guides.
- Constants: MAP-E MTU 1460 (`MAPE_MTU`), PPPoE fallback metric 200 (`PPPOE_FALLBACK_METRIC`).
