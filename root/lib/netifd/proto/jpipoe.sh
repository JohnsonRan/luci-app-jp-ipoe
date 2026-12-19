#!/bin/sh
# jpipoe.sh - JP IPoE MAP-E protocol handler for netifd
#
# Derived from OpenWrt's map.sh (IPv4-in-IPv6 tunnel backend):
# Author: Steven Barth <cyrus@openwrt.org>
# Copyright (c) 2014 cisco Systems, Inc.
# Multi-range SNAT for Japan's MAP-E builds on modifications by 'cmspam'.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License version 2
# as published by the Free Software Foundation
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.

# A protocol of its own, so the stock map.sh stays untouched. MAP-E only; the
# tunnel device (map-<cfg>) and rule file (/tmp/map-<cfg>.rules) keep the
# stock names that status, forwarding and offload tooling rely on.

JP_IPOE_MAP_HELPER="/usr/libexec/jp-ipoe-map-nft"
# Upper bound in seconds for the CE address DAD wait. DAD lasts dad_transmits x
# RetransTimer; NTT NGN advertises a 10s RetransTimer, so about 10-11s there.
JP_IPOE_CE_DAD_WAIT="15"

[ -n "$INCLUDE_ONLY" ] || {
	. /lib/functions.sh
	. /lib/functions/network.sh
	. ../netifd-proto.sh
	init_proto "$@"
}

. /usr/share/jp-ipoe/forward.sh

jp_ipoe_run_helper() {
	[ -f "$JP_IPOE_MAP_HELPER" ] || return 1
	sh "$JP_IPOE_MAP_HELPER" "$@"
}

# Value of the mapcalc variable RULE_<index>_<name>.
jp_ipoe_rule() {
	eval "printf '%s' \"\$RULE_$1_$2\""
}

# netifd puts the CE address on the PD interface through the "<cfg>_" alias.
# The subshell keeps json_init from wiping the pending proto update message.
jp_ipoe_add_ce_alias() {
	ubus call network add_dynamic "$(
		json_init
		json_add_string name "$1_"
		json_add_string ifname "@$2"
		json_add_string proto "static"
		json_add_array ip6addr
		json_add_string "" "$3"
		json_close_array
		json_close_object
		json_dump
	)"
}

# Prints ready, tentative (DAD running), dadfailed or missing.
jp_ipoe_ce_address_state() {
	local out
	out="$(ip -6 addr show to "$1/128" 2>/dev/null)"
	case "$out" in
		*dadfailed*) echo dadfailed ;;
		*tentative*) echo tentative ;;
		*inet6*) echo ready ;;
		*) echo missing ;;
	esac
}

# While the local address is tentative, the kernel drops every tunnel packet
# and logs "map-<cfg> xmit: Local address not yet configured!". Publishing
# the tunnel and its IPv4 default route after DAD leaves LAN traffic on the
# other routes meanwhile. A timeout (1) is inconclusive; a confirmed
# duplicate (2) must not install a default route through an unusable CE.
jp_ipoe_wait_ce_address() {
	local addr="$1" waited=0 state listened=0
	while :; do
		state="$(jp_ipoe_ce_address_state "$addr")"
		case "$state" in
			ready) return 0 ;;
			dadfailed)
				echo "CE address $addr failed DAD; refusing to publish the tunnel"
				return 2
				;;
		esac
		[ "$waited" -lt "$JP_IPOE_CE_DAD_WAIT" ] || break
		if [ "$listened" = 0 ]; then
			listened=1
			jp_ipoe_wait_event dad "$addr" "$JP_IPOE_CE_DAD_WAIT" || return 3
			waited="$JP_IPOE_WAITED"
			continue
		fi
		sleep 1
		waited=$((waited + 1))
	done
	echo "CE address $addr is $state after ${waited}s; publishing MAP-E anyway"
	return 1
}

proto_jpipoe_setup() {
	local cfg="$1"
	local link="map-$cfg"
	local mtu ttl tunlink zone encaplimit legacymap
	local ipaddr ip4prefixlen ip6prefix ip6prefixlen peeraddr ealen psidlen offset
	local rule k i portsets snat_ip ce_addr pd6iface alias_added=0 dad_rc=0
	json_get_vars mtu ttl tunlink zone encaplimit legacymap
	json_get_vars ipaddr ip4prefixlen ip6prefix ip6prefixlen peeraddr ealen psidlen offset

	[ "$zone" = "-" ] && zone=""
	[ -z "$ip4prefixlen" ] && ip4prefixlen=32

	( proto_add_host_dependency "$cfg" "::" "$tunlink" )

	# jp-ipoe-setup builds the same line and compares it.
	rule="type=map-e,ipv6prefix=$ip6prefix,prefix6len=$ip6prefixlen,ipv4prefix=$ipaddr,prefix4len=$ip4prefixlen"
	[ -n "$psidlen" ] && rule="$rule,psidlen=$psidlen"
	[ -n "$offset" ] && rule="$rule,offset=$offset"
	[ -n "$ealen" ] && rule="$rule,ealen=$ealen"
	rule="$rule,br=$peeraddr"

	echo "rule=$rule" > /tmp/map-$cfg.rules
	RULE_DATA=$(LEGACY="$legacymap" mapcalc ${tunlink:-\*} $rule)
	if [ "$?" != 0 ]; then
		proto_notify_error "$cfg" "INVALID_MAP_RULE"
		proto_block_restart "$cfg"
		return
	fi

	echo "$RULE_DATA" >> /tmp/map-$cfg.rules
	eval $RULE_DATA

	if [ -z "$RULE_BMR" ]; then
		proto_notify_error "$cfg" "NO_MATCHING_PD"
		proto_block_restart "$cfg"
		return
	fi

	k=$RULE_BMR
	snat_ip="$(jp_ipoe_rule "$k" IPV4ADDR)"
	ce_addr="$(jp_ipoe_rule "$k" IPV6ADDR)"
	pd6iface="$(jp_ipoe_rule "$k" PD6IFACE)"
	portsets="$(jp_ipoe_rule "$k" PORTSETS)"

	proto_init_update "$link" 1
	proto_add_ipv4_address "$snat_ip" "" "" ""

	proto_add_tunnel
	json_add_string mode ipip6
	json_add_int mtu "${mtu:-1280}"
	json_add_int ttl "${ttl:-64}"
	json_add_string local "$ce_addr"
	json_add_string remote "$(jp_ipoe_rule "$k" BR)"
	json_add_string link "$pd6iface"
	json_add_object "data"
		[ -n "$encaplimit" ] && json_add_string encaplimit "$encaplimit"
		json_add_array "fmrs"
		for i in $(seq $RULE_COUNT); do
			[ "$(jp_ipoe_rule "$i" FMR)" = 1 ] || continue
			json_add_object ""
			json_add_string prefix6 "$(jp_ipoe_rule "$i" IPV6PREFIX)/$(jp_ipoe_rule "$i" PREFIX6LEN)"
			json_add_string prefix4 "$(jp_ipoe_rule "$i" IPV4PREFIX)/$(jp_ipoe_rule "$i" PREFIX4LEN)"
			json_add_int ealen "$(jp_ipoe_rule "$i" EALEN)"
			json_add_int offset "$(jp_ipoe_rule "$i" OFFSET)"
			json_close_object
		done
		json_close_array
	json_close_object
	proto_close_tunnel

	proto_add_ipv4_route "0.0.0.0" 0
	proto_add_data
	[ -n "$zone" ] && json_add_string zone "$zone"

	json_add_array firewall
	if [ -z "$portsets" ]; then
		# A full IPv4 address has no port set to share: plain SNAT, no forwards.
		json_add_object ""
		json_add_string type nat
		json_add_string target SNAT
		json_add_string family inet
		json_add_string snat_ip "$snat_ip"
		json_close_object
	else
		jp_ipoe_run_helper setup "$cfg" "$link" "$snat_ip" "$portsets" || {
			proto_notify_error "$cfg" "INVALID_PORTSETS"
			proto_block_restart "$cfg"
			return
		}
		# Reservations are installed before checking existing NAT bindings and
		# publishing inbound redirects.
		jp_forward_emit "$cfg" "$snat_ip" "$portsets"
	fi
	json_close_array
	proto_close_data

	# Stock adds the CE alias after proto_send_update, so the default route
	# points into a tunnel whose local address is still in DAD.
	jp_ipoe_add_ce_alias "$cfg" "$pd6iface" "$ce_addr" && alias_added=1
	jp_ipoe_wait_ce_address "$ce_addr" || dad_rc=$?
	if [ "$dad_rc" -ge 2 ]; then
		# No update has been sent: undo only the side effects of this setup.
		if [ "$alias_added" = 1 ]; then
			ifdown "${cfg}_" || echo "Failed to remove CE alias ${cfg}_" >&2
		fi
		if [ -n "$portsets" ]; then
			jp_ipoe_run_helper teardown "$cfg" || echo "Failed to remove SNAT for $cfg" >&2
		fi
		rm -f "/tmp/map-$cfg.rules"
		if [ "$dad_rc" = 2 ]; then
			proto_notify_error "$cfg" "CE_DAD_FAILED"
		else
			proto_notify_error "$cfg" "CE_DAD_LISTENER_FAILED"
		fi
		proto_block_restart "$cfg"
		return 1
	fi

	jp_ipoe_hnat_enable "$cfg" "$tunlink"
	proto_send_update "$cfg"
}

proto_jpipoe_teardown() {
	local cfg="$1"
	local rc=0

	# An aborted setup may never have created an alias. Only skip ifdown on
	# UBUS_STATUS_NOT_FOUND, not on a transport error.
	ubus -S list "network.interface.${cfg}_" >/dev/null 2>&1 || rc=$?
	[ "$rc" = 4 ] || ifdown "${cfg}_"

	jp_ipoe_run_helper teardown "$cfg" >/dev/null 2>&1
	rm -f /tmp/map-$cfg.rules || return 1
	jp_ipoe_hnat_release "$cfg"
}

proto_jpipoe_init_config() {
	no_device=1
	available=1

	proto_config_add_string "ipaddr"
	proto_config_add_int "ip4prefixlen"
	proto_config_add_string "ip6prefix"
	proto_config_add_int "ip6prefixlen"
	proto_config_add_string "peeraddr"
	proto_config_add_int "ealen"
	proto_config_add_int "psidlen"
	proto_config_add_int "offset"
	proto_config_add_boolean "legacymap"

	proto_config_add_string "tunlink"
	proto_config_add_int "mtu"
	proto_config_add_int "ttl"
	proto_config_add_string "zone"
	proto_config_add_string "encaplimit"
}

[ -n "$INCLUDE_ONLY" ] || {
	add_protocol jpipoe
}
