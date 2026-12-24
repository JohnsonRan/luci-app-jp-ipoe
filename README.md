# luci-app-jp-ipoe

Use IPv4 over NTT IPoE (MAP-E) on OpenWrt, set up from LuCI. Choose your WAN
port, click **Save & Apply**, and the app configures WAN6, the MAP-E tunnel,
LAN IPv6 and the firewall for you.

- Finds the MAP-E parameters for OCN Virtual Connect and v6プラス automatically.
- Shows the tunnel state, your public IPv4 address and your assigned ports.
- Forwards IPv4 ports from your assigned range, and opens IPv6 ports, to LAN
  devices.
- Available in English, Japanese and Simplified Chinese.

**Contents:** [Before you start](#before-you-start) ·
[Install](#install) · [Quick start](#quick-start) · [Settings](#settings) ·
[Buttons](#buttons) · [How it behaves](#how-it-behaves) ·
[Port forwarding](#port-forwarding) · [Troubleshooting](#troubleshooting) ·
[Limitations](#limitations)

## Before you start

| Service | Automatic setup |
| --- | --- |
| OCN Virtual Connect | Yes, for every published rule, including the newer `/39` and `/40` blocks |
| v6プラス (JPNE) | Yes |
| IPv6オプション (BIGLOBE) | Rules included, but not yet tested on a live line |
| Other MAP-E services | Enter the parameters manually |
| DS-Lite, static IPv4 over IPoE | Not supported |

Check which IPv4-over-IPv6 service your ISP actually uses, not just its brand
name.

You need OpenWrt 25.12 or newer (or SNAPSHOT) with Linux 6.12 or newer.

## Install

Build the app into your firmware image:

1. Copy this repository to `package/luci-app-jp-ipoe` in the OpenWrt source
   tree.
2. Select `luci-app-jp-ipoe`. For a translated interface, also select
   `luci-i18n-jp-ipoe-ja` or `luci-i18n-jp-ipoe-zh-cn`. The packages it needs
   are selected automatically.
3. Run `make defconfig`, build and flash the image, then open
   **Network → JP IPoE**.

Optional: to use the **Kernel module** SNAT backend, also build `kmod-psnat`
and `psnat-ctl` from
[openwrt-psnat](https://github.com/JohnsonRan/openwrt-psnat) into the
same image. It is newer and less field-tested than the default nftables backend;
its README lists what has been tested.

The app brings its own netifd protocol, `jpipoe`, and leaves OpenWrt's MAP
protocol handler untouched. To build with the SDK
instead, see the [development guide](docs/development.md#build-packages).

## Quick start

> **Back up your configuration and keep a LAN connection to the router.**
> Applying changes the WAN6, LAN IPv6, firewall and PPPoE settings and can
> interrupt IPv4 and IPv6 for a few minutes. After the package is installed on
> a running router, the first setup also restarts the network service so that
> netifd loads the `jpipoe` protocol; LAN, Wi-Fi and PPPoE drop for a moment.

1. Under **Basic Settings**, choose the **WAN Device** that is connected to your
   ONU or home gateway, and the **WAN6 Interface**: an existing DHCPv6
   interface, or a new name such as `wan6`.
2. Set **LAN IPv6 Relay**. Turn it on if your line provides only a `/64`
   (no prefix delegation). Turn it off if a prefix such as a `/56` or `/60` is
   delegated.
3. Under **MAP-E Parameters**, turn on **Auto Parameters** and leave
   **Use Legacy MAP** on.
4. Optionally, turn on **Enable at Boot** to connect after every reboot.
5. Click **Save & Apply**. Setup can take a few minutes while WAN6 gets an IPv6
   address. A dialog shows the progress.

Then open the **Status** tab. **MAP-E Tunnel** should show **Connected**, with a
public IPv4 address and assigned port ranges. Finally, open a website from a
LAN device: a connected tunnel alone does not prove that traffic flows.

Once WAN6 has an IPv6 address, **Preview Parameters** shows the values that Auto
Parameters will use, without changing anything.

## Settings

### Basic Settings

| Setting | What it does |
| --- | --- |
| **Enable at Boot** | Connects automatically when the router starts. Off by default. |
| **WAN Device** | The port connected to the ONU or home gateway. |
| **WAN6 Interface** | The DHCPv6 interface for the line. A missing interface is created on Apply. An interface that uses another protocol is never converted. |
| **MAP-E Interface** | The tunnel interface name. Keep `wan6mape` unless that name is taken (up to 11 letters, digits or underscores). |
| **LAN IPv6 Relay** | Relays IPv6 to the LAN for a `/64`-only line. Turn it off to use normal server mode when a prefix is delegated. |

### MAP-E Parameters

| Setting | What it does |
| --- | --- |
| **Use Legacy MAP** | Required for OCN Virtual Connect and v6プラス. |
| **Auto Parameters** | Looks up the parameters for your WAN6 prefix. Off by default. |
| Manual fields | Shown when Auto Parameters is off. **BR Address**, **IPv4 Prefix** and **IPv6 Prefix** are required. The other fields are preset to OCN's values. |

Get manual parameters from your provider, your ISP's router or the
[MAP-E calculator](http://ipv4.web.fc2.com/map-e.html). The calculator marks
some newer OCN prefixes as unsupported (`未対応のプレフィックス`); Auto
Parameters covers them.

### Advanced Settings

| Setting | What it does |
| --- | --- |
| **SNAT Backend** | How outgoing IPv4 connections share your assigned ports. **nftables** (default) needs nothing extra, but rotates through your port ranges, so a new connection can fail when its range is full even though another range has free ports. **Kernel module** searches across all your ranges for a free port instead. It needs `kmod-psnat` and `psnat-ctl` (see [Install](#install)); if the module is not loaded, Apply stops without changing anything. Switching does not restart MAP-E. |
| **UDP NAT Type** | Shown when **SNAT Backend** is **Kernel module**. **Off** is the default. **EIM** reuses the same public port when a LAN device sends UDP from one local port to multiple destinations (Port-Restricted Cone NAT), and still shares ports if the pool fills. **Full Cone (EIM + EIF)** also lets any remote host reach that LAN port while the mapping is active, which can help P2P games and voice chat. It needs `kmod-psnat` and `psnat-ctl` 0.7.0+ and a kernel with `CONFIG_NF_CONNTRACK_LABELS`, which `kmod-psnat` selects when it is built with the firmware. UDP that leaves through PPPoE is not covered. Takes effect on Apply without restarting MAP-E. After a change here or to a port forward, open sockets may stay closed to new remote hosts until they contact a new destination. |
| **Full Cone for Proxy Services** | Shown when **UDP NAT Type** is **Full Cone**. Services on the router that send UDP for LAN devices, such as a transparent proxy, by the name of their script in `/etc/init.d`. Full Cone then also covers the UDP they send directly; behind a proxy node, that node decides the NAT type. **Any remote host can reach the UDP ports these services have open on MAP-E**, except connected sockets and plain DNS queries. Needs `kmod-psnat` and `psnat-ctl` 0.8.0+ and cgroup v2, which OpenWrt enables by default except on devices with small flash. |
| **ECMP Optimization** | Shown when **SNAT Backend** is **Kernel module**. Passively times TCP handshakes (`SYN` → `SYN-ACK`) and initial UDP replies (such as QUIC/HTTP3 and WireGuard) to high-latency destinations (`>= 50 ms`) and prefers faster MAP-E public ports per protocol using a 30-minute sliding window (`kmod-psnat` 0.6.0+) with adaptive exploit-explore selection (80% exploit when warmed). Adds zero extra probe traffic and works alongside software flow offloading and every UDP NAT type. Takes effect on Apply without restarting MAP-E. |
| **Reserved IPv4 Ports** | Ports that outgoing traffic must not use, for example for an inbound rule you manage yourself. This does not open them. Port Forwarding reserves its own ports. |
| **Route UDP via PPPoE** | Sends new UDP traffic from the LAN, such as games and voice calls, over your PPPoE connection. Helps when MAP-E is congested in the evening, and UDP usually keeps its source port there. Needs exactly one PPPoE interface in the WAN firewall zone. While PPPoE is down, UDP uses MAP-E. |
| **UDP Ports Kept on MAP-E** | UDP ports that stay on MAP-E when the option above is on. The default `53 123 443` keeps DNS, NTP and QUIC on MAP-E, so web and video traffic keeps IPoE bandwidth. |
| **Route Other Protocols via PPPoE** | Routes GRE, ESP and all other IPv4 protocols except TCP, UDP and ICMP over PPPoE for new connections from the LAN. To keep PPTP and IPsec on one public address, TCP 1723 and UDP 500/4500 also use PPPoE regardless of the UDP switch and exclusions. Requires exactly one PPPoE interface in the WAN firewall zone. |
| **Return PPPoE Inbound Replies via PPPoE** | Keeps replies to connections arriving on the WAN PPPoE interface (such as UPnP, PPPoE port forwards, or router-hosted WireGuard) on PPPoE instead of returning via MAP-E. Does not open ports or bypass the firewall. Requires exactly one PPPoE interface in the WAN firewall zone. |
| **Liberal TCP Conntrack** | Stops the firewall from dropping out-of-window TCP packets, which can stall connections when flow offloading is on. Applies to the whole router without restarting MAP-E. Turning it off, or **Stop IPoE**, restores the kernel default. |

All three PPPoE switches are off by default. Changing any switch or the active
UDP exclusions restarts WAN6 and MAP-E on Apply. Reconnect existing sessions to change
paths. **Route UDP via PPPoE** also moves UDP peer-to-peer traffic, such as
BitTorrent. **Route Other Protocols via PPPoE** moves even IPsec sessions that
would work over MAP-E with NAT-T. When using **Return PPPoE Inbound Replies via
PPPoE** with UPnP, set `miniupnpd`'s `external_iface` to your WAN PPPoE
interface. Existing long-lived UDP sessions with frequent keepalives (such as
WireGuard) keep their prior unmarked conntrack entry until cleared
(`conntrack -F`) or restarted. Router-local UDP services only return via PPPoE
when they reply from the PPPoE interface IP (WireGuard does this automatically;
OpenVPN UDP needs `multihome`; wildcard `0.0.0.0` daemons without `IP_PKTINFO`
pick the MAP-E source address); for router-local TCP services, setting
`net.ipv4.tcp_fwmark_accept=1` lets `SYN-ACK` use PPPoE routing and MTU directly
instead of relying on PMTU discovery. Note that priority 4599/4600 rules sit
ahead of Tailscale policy rules (5210–5270), so forwarding PPPoE inbound
connections into a Tailscale subnet is not supported. PPPoE may be congested in
the evening. If PPPoE goes down, routing falls back to MAP-E, where protocols
without ports such as GRE and ESP may not work with a shared IPv4 address.

## Buttons

| Button | Use it to |
| --- | --- |
| **Save & Apply** | Save and apply your settings. If nothing changed and the tunnel is up, nothing restarts. Leaving the page does not stop a setup that is running. |
| **Force Reconnect** | Save your settings and rerun the full setup when the tunnel looks connected but traffic fails. **This interrupts traffic.** |
| **Stop IPoE** | Stop MAP-E. WAN6 and IPv6 forwarding rules are kept. This does not restore the network settings you had before installing the app. |

To stop connecting at boot, turn off **Enable at Boot**, click
**Save & Apply**, then click **Stop IPoE**.

## How it behaves

- **WAN6 prefix changes.** With **Enable at Boot** and **Auto Parameters** on,
  the app follows a new WAN6 `/64` without another Apply. The tunnel briefly
  reconnects, and your public IPv4 address and ports can change. Manual
  parameters are never rewritten. If the new prefix is not supported, the
  system log says so.
- **Network restarts.** With **Enable at Boot** on, the tunnel comes back on its
  own. A tunnel you stopped stays stopped.
- **PPPoE backup.** An existing PPPoE connection stays as a lower-priority
  backup. During boot or WAN6 recovery it may be stopped briefly and then
  started again. If it stays down, start it in **Network → Interfaces**.
- **Large TCP packets.** The app clamps the TCP MSS on the tunnel so that pages
  do not hang on oversized packets.
- **Stop and uninstall** do not undo every change. Keep your configuration
  backup. WAN6 stays configured after Stop or a failed setup, so the next Apply
  can reuse it.
- **Connection Tracking** on the Status tab counts for the whole router and adds
  up over time. Compare readings over time; **Unavailable** means the value
  could not be read, not zero.
- **Kernel Module SNAT** on the Status tab appears only with the Kernel module
  backend. **Usable Ports** excludes ports reserved for port forwarding. The
  counters add up from when the module was loaded: **Mapped Connections** is not
  the number of open connections, and any **Failed Allocations** means a new
  connection got no port.

## Port forwarding

MAP-E shares one public IPv4 address between several customers, so inbound IPv4
works only on the ports assigned to you. The **Port Forwarding** tab lists them.
IPv6 needs no translation: the tab only opens the port in the firewall.

Before you add a rule:

- **Secure the service.** It will be reachable from the Internet.
- Give the device a fixed address, such as a DHCP reservation. Choosing a device
  only fills in its current addresses; the rule does not follow the device.
- Stop and disable UPnP (`miniupnpd`) before you use IPv4 forwarding.

### IPv4

1. Check that the Status tab shows **MAP-E Tunnel: Connected**.
2. Choose **IPv4**, pick the device or type its LAN address, then enter the
   **Service Port** and protocol. The device must be directly on the main LAN
   subnet.
3. Leave **External Port** empty to use a free assigned port, or enter one of
   your assigned ports.
4. From outside, connect to your **public IPv4 address and the external port**.
   The service port on the device does not need to be an assigned port.

Rules survive reboots, and stopping MAP-E pauses them. If your public IPv4
address, port allocation or LAN changes, affected rules become **Inactive**;
delete and recreate them.

### IPv6

1. Choose **IPv6**, then enter the device's global IPv6 address and the service
   port.
2. From outside, connect to that address and port, for example
   `[2001:db8::10]:8080`.

WAN6 must be up; MAP-E does not have to be. The address must belong to a device
on the LAN, not the router, and must not be a link-local or ULA address.

**IPv6 rules stay after Stop, reboots and uninstalling the app.** Delete them in
the tab or under **Network → Firewall → Traffic Rules** (their names start with
`jp_ipoe6_`). Recreate a rule when the device's IPv6 address changes.

### Good to know

- **IPv4 + IPv6** adds two separate rules, IPv4 first. If IPv4 fails, IPv6 is
  not added. Check the list and add only what is missing.
- Adding or deleting rules does not restart MAP-E or drop other connections.
  Deleting a rule does not close connections that are already open, and other
  firewall rules may still allow access.
- After a failed operation, or a rule showing **Firewall state unavailable**,
  the port may still be open. Check the list and delete the rule again.
- An **Active** rule does not prove that the service is reachable. NAT loopback
  is not provided, so test from outside your LAN, for example over mobile data.

## Troubleshooting

Two read-only commands over SSH show most problems:

```sh
jp-ipoe-setup status
logread -e jp-ipoe
```

| Symptom | What to try |
| --- | --- |
| JP IPoE is missing from the menu | Reload LuCI, or log out and in again. |
| WAN6 gets no IPv6 address | Check the **WAN Device** and **WAN6 Interface**, then the system log. If you use a PPPoE backup, check that it is up too. |
| **Preview Parameters** finds nothing | WAN6 needs a global IPv6 address first. If it has one, your prefix is not in the built-in list; enter the parameters manually. |
| The tunnel is connected but IPv4 does not work | Check **Use Legacy MAP**, the BR address, the assigned ports and that the MAP-E interface is in the WAN firewall zone. Wrong or incomplete manual parameters are the usual cause. |
| Some HTTPS sites hang while others load | `nft list table inet fw4` should list `jp_ipoe_mss_clamp` and `jp_ipoe_mss_clamp_out`. If not, use **Force Reconnect**. |
| LAN devices get no IPv6 | Check whether your line delegates a prefix, and set **LAN IPv6 Relay** to match. |
| PPTP or IPsec fails over shared IPv4 | If you have PPPoE, try **Route Other Protocols via PPPoE** and reconnect. Routing alone does not guarantee NAT traversal. PPTP may also need the PPTP helper from `kmod-nf-nathelper-extra` enabled on the LAN. |
| Inbound PPPoE forwards, UPnP or router WireGuard fail while MAP-E is up | Turn on **Return PPPoE Inbound Replies via PPPoE** so replies return over PPPoE rather than MAP-E. For UPnP, also set `miniupnpd`'s `external_iface` to the WAN PPPoE interface and open any router-hosted service ports in the firewall. If you manually enabled strict reverse-path filtering (`rp_filter=1`), also set `src_valid_mark=1`. |
| Games lag in the evening but not during the day | Compare `ping -I pppoe-wan 8.8.8.8` with `ping 8.8.8.8`. If only MAP-E jitters, turn on **Route UDP via PPPoE**. |
| On MediaTek vendor firmware such as GL.iNet, downloads stall after a few dozen KB | Search the log for `MediaTek HNAT`. Its hardware offload handles MAP-E or DS-Lite, not both, and the app leaves it alone while DS-Lite is active. |
| New connections sometimes fail under heavy use, such as many downloads or peer-to-peer traffic | With the default nftables backend, one of your port ranges may be full. Try the **Kernel module** SNAT backend. |
| **UDP NAT Type** is **Full Cone**, but a NAT test reports a restricted NAT | Test with a new UDP socket; open connections keep their mapping. If a transparent proxy on the router handles the traffic, add it to **Full Cone for Proxy Services**. |
| A forwarded service is unreachable | Check the address, that the service is listening and the device's own firewall. Use an assigned external port for IPv4 and the device's current global address for IPv6. Test from outside the LAN. |

If the settings are right but the connection is stuck, use
**Force Reconnect**. It interrupts traffic and is not a connectivity test.

## Limitations

- Inbound IPv4 works only on your assigned ports, not on ports such as 80 or
  443.
- With the default nftables backend, one port range can fill up while another
  still has room, so heavy use can still drop new connections. The
  **Kernel module** backend searches the other ranges, within a search limit.
- Connections from the same local port can leave from different public ports.
  Some games and peer-to-peer apps expect the same port every time. With the
  **Kernel module** SNAT backend, set **UDP NAT Type** to **EIM** or **Full
  Cone** to keep one public UDP port per LAN `ip:port` across destinations. TCP
  and the default nftables backend still do not guarantee endpoint-independent
  mappings.
- The app's checks run on the router and cannot prove that a service is
  reachable from the Internet. See
  [validation scope](docs/development.md#validation-scope) for what the
  automated tests cover.

## Development and credits

The [development guide](docs/development.md) covers the architecture, command
reference, SDK builds and tests. Coding-agent constraints live in
[CLAUDE.md](CLAUDE.md).

Thanks to [fakemanhk/openwrt-jp-ipoe](https://github.com/fakemanhk/openwrt-jp-ipoe)
for the original setup tutorial. v6plus and IPv6 Option lookup data follows the
[MAP-E calculator](http://ipv4.web.fc2.com/map-e.html); OCN Virtual Connect
rules come from the list published in
[imototakashi/ocnvc-calculation](https://github.com/imototakashi/ocnvc-calculation).
