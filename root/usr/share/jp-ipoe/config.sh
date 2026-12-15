#!/bin/sh

. /lib/functions.sh

# Optional event wakeup for the initial wait only. Keep the caller's deadline
# across late/unsupported listeners; never count time spent in a helper twice.
JP_IPOE_WAIT_HELPER="/usr/libexec/jp-ipoe-wait.uc"
jp_ipoe_wait_event() {
	local start end _ result
	JP_IPOE_WAITED=0
	[ -r "$JP_IPOE_WAIT_HELPER" ] && command -v ucode >/dev/null 2>&1 || return 1
	read -r start _ < /proc/uptime || return 1
	result="$(ucode "$JP_IPOE_WAIT_HELPER" "$1" "$2" "$3" 2>/dev/null)" || result=fallback
	if [ "$result" = timeout ]; then
		JP_IPOE_WAITED="$3"
	else
		read -r end _ < /proc/uptime || return 1
		JP_IPOE_WAITED=$((${end%%.*} - ${start%%.*}))
	fi
	# Always recheck after a real wait, even if the listener disconnected.
	[ "$result" = wake ] || [ "$JP_IPOE_WAITED" -gt 0 ]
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
	config_get_bool AUTO        config auto        "0"
	config_get_bool LEGACYMAP config legacymap "1"
	config_get_bool DHCPV6_RELAY config dhcpv6_relay "1"
	config_get_bool TCP_BE_LIBERAL config tcp_be_liberal "0"
	config_get_bool UDP_VIA_PPPOE config udp_via_pppoe "0"
	config_get UDP_PPPOE_EXCLUDE_PORTS config udp_pppoe_exclude_ports "53 123 443"
}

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
