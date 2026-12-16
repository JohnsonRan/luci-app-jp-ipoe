# luci-app-jp-ipoe

Configure Japan NTT IPoE **MAP-E** connections from OpenWrt's LuCI interface.
Use IPv4 over IPv6, check connection status, and set up inbound IPv4 or IPv6
access to devices on your LAN.

- [Requirements](#requirements)
- [Install](#install)
- [First setup](#first-setup)
- [Everyday use](#everyday-use)
- [Port forwarding](#port-forwarding)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)

## Requirements

- OpenWrt 25.12+ or SNAPSHOT (`apk`, **Linux 6.12 or newer**, fw4/nftables, ucode and LuCI).
- A compatible shared-IPv4 MAP-E service. Automatic parameter lookup includes
  **OCN Virtual Connect** (every published rule, including the newer `/39`
  and `/40` blocks) and **v6プラス (JPNE)** rule data. The bundled table also
  carries **IPv6オプション (BIGLOBE)** rules, which have not been tested on a
  live line.

Check the IPv4-over-IPv6 service used by your ISP, not just its retail brand.
Other MAP-E services require matching manual parameters and are not covered by
this automatic lookup. **DS-Lite and provider-specific static IPv4 IPoE
connections are not supported.**

## Install

Build this app into the firmware image. Copy the repository into
`package/luci-app-jp-ipoe` in the OpenWrt source tree and select
`CONFIG_PACKAGE_luci-app-jp-ipoe=y`. Run `make defconfig` before building.
The package selects `map`, `kmod-nft-nat`, `conntrack`, `ucode` and the
`uloop`, `ubus` and `rtnl` ucode modules. They are required, not optional
runtime extras. For a Japanese or Simplified Chinese interface, also select
`luci-i18n-jp-ipoe-ja` or `luci-i18n-jp-ipoe-zh-cn`.

The image includes the patched `/lib/netifd/proto/map.sh`. Keep a local
backup and LAN access when changing firmware. After boot, open **Network →
JP IPoE**. See [development notes](docs/development.md#build-packages)
for SDK builds.

## First setup

**Back up your configuration and keep local LAN access to the router.** Apply
changes WAN6, LAN IPv6 settings, firewall membership and PPPoE route priority,
and adds a TCP MSS clamp for the tunnel; it can interrupt IPv4 and IPv6
connectivity.

1. Open **Network → JP IPoE → Configuration**. Under **Basic Settings**, select
   the correct **WAN Device** and **WAN6 Interface**. Choose an existing DHCPv6
   interface or enter a new name (default: `wan6`). A missing interface is
   created on Apply; an existing interface using another protocol will not be
   overwritten.
2. Under **MAP-E Parameters**, enable **Auto Parameters** for OCN Virtual
   Connect or v6plus. It is off by default. Keep **Use Legacy MAP** enabled.
3. Set **LAN IPv6 Relay** to match your line:
   - **Enabled** for a `/64` without prefix delegation (PD).
   - **Disabled** when your ISP delegates a prefix and you want normal LAN IPv6
     server mode. A delegated `/56` or `/60` can be normal.
4. Enable **Enable at Boot** if you want setup to run during router startup.
   It is off by default.
5. If WAN6 already has a global IPv6 address, **Preview Parameters** lets you
   check the detected values without applying network changes.
6. Click **Save & Apply**. A progress dialog shows the elapsed time and the
   current setup step until the result is known.

A successfully configured WAN6 interface is kept after a later MAP-E failure
or Stop, so it can be reused on the next Apply.

On the **Status** tab, check that WAN6 has global IPv6, **MAP-E Tunnel** shows
**Connected**, and a public IPv4 address and assigned port ranges are shown.
Then test Internet access from a LAN device. A connected interface alone does
not prove connectivity.

### Manual settings

If automatic lookup does not cover your line, disable **Auto Parameters** and
enter the BR address and complete MAP-E parameters supplied by your provider,
ISP router, or the [MAP-E calculator](http://ipv4.web.fc2.com/map-e.html).
That calculator reports some newer OCN prefixes as unsupported
(`未対応のプレフィックス`); **Auto Parameters** covers them.
The preset numeric values are OCN-oriented, not universal defaults.

In manual mode the **BR Address**, **IPv4 Prefix** and **IPv6 Prefix**
are required; the form and Apply refuse to run without them, because the
numeric defaults alone produce a rule that only fails inside netifd.

Leave **MAP-E Interface** as `wan6mape` unless you need another name (at most
11 letters, digits or underscores, because the kernel device is `map-<name>`).
The settings below are under **Advanced Settings**.
**Reserved IPv4 Ports** excludes space-separated ports from outbound NAT; it
does not open them for inbound access. Port Forwarding manages its own
reservations, so you do not need to copy its ports into this field.

**SNAT Backend** defaults to `nft` (weighted nftables rotation across `pool_*`
chains). When the optional companion packages `kmod-mape-snat` and
`mape-snat-ctl` ([openwrt-mape-snat](https://github.com/JohnsonRan/openwrt-mape-snat))
are installed and loaded, you can switch to `kmod` (`mape_snat`) for cross-block
kernel port search; switching takes effect on Apply without restarting MAP-E,
and `nft` remains the safe default if the module is unavailable.

### Optional tuning

**Route UDP via PPPoE** (off by default) sends new LAN IPv4 UDP flows, such as
games and voice, through your PPPoE interface while TCP stays on MAP-E. It
helps when MAP-E is congested (often in the evening) and PPPoE is not. UDP also
gets a whole public IPv4 address, so its source port is usually kept instead of
rotating through the shared MAP-E ranges. **UDP Ports Kept on MAP-E** (default `53 123 443`) keeps DNS,
NTP and QUIC on MAP-E so web and video downloads keep IPoE bandwidth. It needs
exactly one PPPoE interface in the WAN firewall zone. If PPPoE is down, the
flows fall back to MAP-E. Changing either option restarts MAP-E on Apply;
already open UDP flows keep their path until they expire. Peer-to-peer apps
that use UDP (BitTorrent uTP) also move to PPPoE.

**Liberal TCP Conntrack** (off by default) sets
`net.netfilter.nf_conntrack_tcp_be_liberal=1`. With flow offloading, conntrack
can mark valid out-of-window TCP packets invalid, and fw4 then drops them,
which shows up as stalled connections. It is a router-wide setting, applied
without restarting MAP-E. Stop, or turning it off, restores the kernel default.

## Everyday use

| Control | When to use it |
| --- | --- |
| **Save & Apply** | Save and apply settings. If settings and the locally checked running state already match, no restart is needed. Otherwise, setup runs again in the background (it can take a few minutes while waiting for WAN6); a progress dialog shows the current step, then the result, including why the MAP-E interface failed to come up. Leaving the page does not stop the setup. |
| **Force Reconnect** | Save the settings and rebuild a connection that appears configured but does not work. Asks for confirmation. **This interrupts traffic.** Runs in the background like Apply. |
| **Stop IPoE** | Stop the managed IPoE setup after confirmation. WAN6 and IPv6 forwarding rules are kept. This is not a restoration of your previous network configuration. |
| **Status** | Inspect the tunnel state, public IPv4 address, assigned ports, WAN6 address, SNAT backend and PPPoE fallback priority. |

With **Enable at Boot** on, the plugin starts MAP-E explicitly after WAN6
is ready and restores it after a separate network service restart. With
**Auto Parameters** also on, a supported change of the WAN6 /64 triggers
automatic MAP-E recalculation and verification without another Apply, even
during normal operation. The tunnel may briefly reconnect and the public
IPv4 address and assigned ports can change. Manual parameters are never
rewritten by this recovery. If the new prefix is unsupported or cannot be
verified, check the system log. A renewal does not restart a manually
stopped tunnel.

To prevent boot-time setup, disable **Enable at Boot**, apply that setting,
then stop IPoE. Stopping or uninstalling does not restore all previous settings;
keep your configuration backup.

PPPoE is given a lower route priority when present. During boot, or when WAN6
needs recovery, PPPoE may be stopped and WAN6 restarted. Stopped PPPoE interfaces
are restored on a best-effort basis after the operation returns, whether setup
succeeds or fails. After an interrupted operation or a failed restoration,
check whether your PPPoE backup needs starting in **Network → Interfaces**.

The **Status** tab also shows system conntrack usage and cumulative failure/
eviction counters. These cover the whole router, not just MAP-E, and do not
measure your assigned port usage or Internet packet loss. Compare successive
readings when troubleshooting; **Unavailable** means inspection failed, not zero.

## Port forwarding

Open **Port Forwarding**, choose **IPv4**, **IPv6**, or **IPv4 + IPv6**, then
select a device or enter its address manually. Targets must be directly on the
main `lan` network. IPv4 checks both subnet membership and the current route;
a destination routed through another gateway or interface is rejected.

The device picker fills current addresses; **it does not bind a rule to a MAC
address or follow address changes**. Prefer stable addresses, such as a DHCP
reservation for IPv4, and verify the destination before adding a rule.

**Secure the service before exposing it to the Internet.** Test from outside
your LAN. Local checks and an **Active** status do not prove that the
service is reachable or audit every custom firewall rule.

### IPv4

1. Ensure MAP-E is up.
2. Enter the LAN device's service port and choose TCP, UDP, or both.
3. Leave the external port empty to select an assigned MAP-E port automatically,
   or enter one from your assigned ranges.
4. Connect using the MAP-E **public IPv4 address and external port**. The
   device's internal service port does not need to be in the assigned ranges.

- Stop and disable UPnP (`miniupnpd`) before creating or activating IPv4 rules.
- Adding or deleting rules does not restart MAP-E or clear existing connections.
- Saved rules survive restarts. Stopping MAP-E withdraws active IPv4 forwarding,
  but keeps saved rules. If the public IPv4 address, port allocation or LAN
  changes, incompatible rules stay inactive; delete and recreate them.
- NAT loopback/reflection is not provided. A test from inside your LAN may fail
  even when outside access works.

### IPv6

IPv6 adds a firewall allowance, not NAT or port translation. Connect directly
to the **device's global IPv6 address and service port**, for example
`[2001:db8::10]:8080` (replace this documentation address with the real address).
WAN6 must be up, but MAP-E need not be. The destination must be directly
reachable through `lan`, not a router address, link-local/ULA address, or a
host behind another gateway.

**IPv6 rules survive MAP-E stop, reboot and plugin uninstall.** Delete them
explicitly in this tab or **Network → Firewall → Traffic Rules**; their names
start with `jp_ipoe6_`. Recreate a rule if the device's IPv6 address changes.

### Failed or partial updates

**IPv4 + IPv6 creates two independent rules.** If only one succeeds, keep it
and add only the missing family rather than blindly retrying both.

If an add/delete operation fails, forwarding may remain active. Review the
list and retry removal; an error or **state unavailable** is not proof that
access is closed. Deleting a rule does not necessarily end existing connections,
and other firewall rules may still allow access.

## Troubleshooting

Over SSH, start with these read-only checks:

```sh
jp-ipoe-setup status
logread -e jp-ipoe
```

| Symptom | What to check |
| --- | --- |
| JP IPoE menu is missing | Refresh LuCI or log out and back in after installation. |
| WAN6 has no global IPv6 | Check the WAN device, DHCPv6 interface and logs. Setup handles the NTT DUID-LL client ID automatically. If PPPoE recovery failed, check its interface state too. |
| Preview cannot resolve parameters | WAN6 must already have global IPv6. If it does, your prefix may be outside the bundled lookup; obtain matching manual parameters. |
| MAP-E is up but IPv4 fails, or RX stays zero | Check Legacy MAP, BR address, assigned ports and WAN firewall membership. Incorrect or incomplete MAP-E parameters are common causes. |
| On MediaTek vendor firmware, LAN IPv4 downloads stall after a few dozen KB | Check `logread` for `MediaTek HNAT`. The global switch cannot offload MAP-E and DS-Lite together. Setup skips it if DS-Lite is active; the last MAP-E teardown resets a package-managed switch to DS-Lite mode. |
| LAN IPv6 does not work | Check whether your line has PD and whether relay/server mode matches it. Test IPv6 separately from IPv4. |
| Some HTTPS sites hang after connecting over MAP-E, while others work | Setup clamps TCP MSS on the tunnel. Check `nft list table inet fw4` for both `jp_ipoe_mss_clamp` and `jp_ipoe_mss_clamp_out`; if not, use **Force Reconnect**. |
| Games lag or lose packets in the evening while daytime is fine | Compare `ping -I pppoe-wan 8.8.8.8` with `ping 8.8.8.8` (MAP-E). If only MAP-E jitters, enable **Route UDP via PPPoE**. |
| Inbound service is unreachable | Check the target address, listening service and host firewall. For IPv4, use an assigned external port; for IPv6, use the device's current global address. Test from outside the LAN. |

Use **Force Reconnect** if the settings are correct but the connection
is stuck. It interrupts traffic; it is not an Internet connectivity test.

## Known limitations

- MAP-E shares an IPv4 address: you can use only your assigned external ports,
  not arbitrary ports such as 80 or 443.
- Outbound allocation uses all assigned port ranges, excluding reservations.
  A selected range can still fill while another has free ports, so this is not
  a guarantee against packet loss under load.
- Connections from the same local source port to different destinations may
  receive different external ports; endpoint-independent NAT is not guaranteed.
- Local checks do not certify end-to-end service availability. Test your own
  line and exposed services; see [validation scope](docs/development.md#validation-scope)
  for what automated tests cover.

## Development and credits

For architecture, command reference, SDK builds and tests, see the
[development guide](docs/development.md). Coding-agent constraints live in
[CLAUDE.md](CLAUDE.md).

Thanks to [fakemanhk/openwrt-jp-ipoe](https://github.com/fakemanhk/openwrt-jp-ipoe)
for the original setup tutorial. v6plus and IPv6 Option lookup data follows the
[MAP-E calculator](http://ipv4.web.fc2.com/map-e.html); OCN Virtual Connect
rules come from the list published in
[imototakashi/ocnvc-calculation](https://github.com/imototakashi/ocnvc-calculation).
