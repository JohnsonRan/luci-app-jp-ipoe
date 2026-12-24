#!/bin/sh

. /lib/functions.sh

# A valid wake can race a state change. Charge the elapsed time before
# rechecking in the caller. A broken listener is not a completed DAD wait.
jp_ipoe_wait_event() {
	JP_IPOE_WAITED="$(ucode /usr/libexec/jp-ipoe-wait.uc "$@")" || return 1
	case "$JP_IPOE_WAITED" in ''|*[!0-9]*) return 1 ;; esac
}

jp_ipoe_config_load() {
	config_load jp_ipoe
	config_get_bool JP_IPOE_ENABLED config enabled "0"
	config_get WAN_DEVICE  config wan_device  "eth0"
	config_get WAN6_IFACE  config wan6_iface  "wan6"
	config_get MAPE_IFACE  config mape_iface  "wan6mape"
	config_get BR_ADDR     config br_addr     ""
	config_get IPADDR      config ipaddr      ""
	config_get IP4PREFIXLEN config ip4prefixlen "20"
	config_get IP6PREFIX   config ip6prefix   ""
	config_get IP6PREFIXLEN config ip6prefixlen "38"
	config_get EALEN       config ealen       "18"
	config_get PSIDLEN     config psidlen     "6"
	config_get OFFSET      config offset      "6"
	config_get DONT_SNAT_TO config dont_snat_to ""
	config_get SNAT_BACKEND config snat_backend "nft"
	config_get_bool SNAT_EIM config snat_eim "0"
	config_get_bool SNAT_EIF config snat_eif "0"
	config_get SNAT_EIF_SERVICES config snat_eif_service ""
	config_get_bool SNAT_ECMP config snat_ecmp "0"
	config_get_bool AUTO        config auto        "0"
	config_get_bool LEGACYMAP config legacymap "1"
	config_get_bool DHCPV6_RELAY config dhcpv6_relay "1"
	config_get_bool TCP_BE_LIBERAL config tcp_be_liberal "0"
	config_get_bool UDP_VIA_PPPOE config udp_via_pppoe "0"
	config_get UDP_PPPOE_EXCLUDE_PORTS config udp_pppoe_exclude_ports "53 123 443"
	config_get_bool OTHER_VIA_PPPOE config other_via_pppoe "0"
	config_get_bool REPLY_VIA_PPPOE config reply_via_pppoe "0"
}

# UDP Full Cone (EIF) extends EIM and exists only in the kernel backend.
jp_ipoe_eif_enabled() {
	[ "$SNAT_BACKEND" = kmod ] && [ "$SNAT_EIM" = 1 ] && [ "$SNAT_EIF" = 1 ]
}

# The procd services in $1 as cgroup v2 paths for psnat-ctl --eif-cgroups. Check
# the whole list before splitting it, so that no wildcard is ever expanded.
jp_ipoe_eif_cgroups() {
	local service list=""
	case "$1" in *[!A-Za-z0-9_.\ -]*) return 1 ;; esac
	for service in $1; do
		list="$list${list:+,}services/$service"
	done
	# The kernel's limit is 256 bytes with the terminator.
	[ "${#list}" -le 255 ] || return 1
	printf '%s' "$list"
}

# Vendor mtkhnat has one mode for all PPEs. Mainline mtk_ppe has no switch.
JP_IPOE_HNAT_MAPE="/sys/kernel/debug/hnat/mape_toggle"
JP_IPOE_HNAT_OWNED="/var/run/jp-ipoe-hnat-mape"

# Up or pending interfaces of protocol $1, except $2. Never switch modes on a
# failed or incomplete inspection.
jp_ipoe_hnat_peers() {
	local data
	data="$(ubus call network.interface dump 2>/dev/null)" || return 1
	ucode -e '
		let d = json(ARGV[0]);
		if (type(d) != "object" || type(d.interface) != "array" ||
		    length(filter(d.interface, i => type(i) != "object" ||
		        type(i.interface) != "string" || type(i.up) != "bool" ||
		        type(i.pending) != "bool" || ((i.up || i.pending) &&
		        (type(i.proto) != "string" || !length(i.interface)))))) exit(1);
		let peers = filter(d.interface, i => i.proto == ARGV[1] &&
		    i.interface != ARGV[2] && (i.up || i.pending));
		print(join(" ", map(peers, i => i.interface)));
	' "$data" "$1" "$2" 2>/dev/null
}

# Isolate config_load from netifd's pending protocol update. Only the
# configured MAP-E tunnel may take over the global DS-Lite offload mode.
jp_ipoe_hnat_enable() (
	[ -e "$JP_IPOE_HNAT_MAPE" ] || exit 0
	config_load jp_ipoe || exit 0
	config_get managed config mape_iface wan6mape
	config_get wan6 config wan6_iface wan6
	[ "$1" = "$managed" ] && [ "$2" = "$wan6" ] || exit 0
	peers="$(jp_ipoe_hnat_peers dslite)" && [ -z "$peers" ] || {
		echo "Leaving MediaTek HNAT unchanged: cannot rule out active DS-Lite" >&2
		exit 0
	}
	# Some drivers only log the value on read. Preserve a readable pre-set 1.
	[ "$(cat "$JP_IPOE_HNAT_MAPE" 2>/dev/null)" != 1 ] || exit 0
	# Do not change the hardware if we cannot track it for cleanup.
	new_owner=0
	if [ ! -f "$JP_IPOE_HNAT_OWNED" ]; then
		touch "$JP_IPOE_HNAT_OWNED" || { echo "Cannot record MediaTek HNAT switch" >&2; exit 0; }
		new_owner=1
	fi
	if ! echo 1 > "$JP_IPOE_HNAT_MAPE"; then
		[ "$new_owner" != 1 ] || rm -f "$JP_IPOE_HNAT_OWNED"
		echo "Cannot switch MediaTek HNAT to MAP-E mode; offloaded LAN IPv4 flows may stall" >&2
	fi
	exit 0
)

# Any other jpipoe interface, up or pending, still needs MAP-E mode. Skip the
# interface currently being torn down; Stop also retries without a skip.
jp_ipoe_hnat_release() (
	[ -f "$JP_IPOE_HNAT_OWNED" ] && [ -e "$JP_IPOE_HNAT_MAPE" ] || exit 0
	peers="$(jp_ipoe_hnat_peers jpipoe "$1")" || {
		echo "Cannot verify remaining MAP-E interfaces; leaving MediaTek HNAT unchanged" >&2
		exit 0
	}
	[ -z "$peers" ] || exit 0
	if echo 0 > "$JP_IPOE_HNAT_MAPE"; then
		rm -f "$JP_IPOE_HNAT_OWNED"
	else
		echo "Cannot restore MediaTek HNAT to DS-Lite mode" >&2
	fi
	exit 0
)

# Per-rule defaults; forward sections are created only by explicit user action.
jp_forward_load_rule() {
	config_get JP_F_IFACE "$1" iface ""
	config_get JP_F_PUBLIC "$1" public_ip ""
	config_get JP_F_PORT "$1" external_port ""
	config_get JP_F_IP "$1" internal_ip ""
	config_get JP_F_DEST "$1" internal_port ""
	config_get JP_F_PROTO "$1" proto ""
}

pppoe_section_collect_cb() {
	local proto
	config_get proto "$1" proto ""
	[ "$proto" = "pppoe" ] && append PPPOE_SECTION_MATCHES "$1"
	return 0
}

find_pppoe_sections() {
	PPPOE_SECTION_MATCHES=""
	config_load network
	config_foreach pppoe_section_collect_cb interface
	printf '%s' "$PPPOE_SECTION_MATCHES"
}

# Read a value from `mapcalc` rule output, preferring the matched rule
# (RULE_BMR) and falling back to RULE_1. Shared by jp-ipoe-setup and
# jp-ipoe-info so the lookup logic stays in one place.
jp_ipoe_mapcalc_lookup() {
	local rule_data="$1"
	local suffix="$2"
	local rule_index
	local value

	eval "$rule_data"
	rule_index="${RULE_BMR:-1}"
	eval "value=\${RULE_${rule_index}_${suffix}}"
	if [ -z "$value" ] && [ "$rule_index" != "1" ]; then
		eval "value=\${RULE_1_${suffix}}"
	fi
	printf '%s' "$value"
}
