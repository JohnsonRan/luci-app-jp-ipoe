#!/bin/sh
# map.sh - IPv4-in-IPv6 tunnel backend
#
# Author: Steven Barth <cyrus@openwrt.org>
# Copyright (c) 2014 cisco Systems, Inc.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License version 2
# as published by the Free Software Foundation
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.

#------------------------------------
#     Modifications by 'cmspam'
#------------------------------------
# These modifications are made to ensure that the multiple port ranges
# used with Japan's MAP-E implementation are actually SNAT-ed to correctly.

#------------------------------------
#     Setting to not SNAT to certain ports
#------------------------------------
# This is a space-delimited list of ports to not SNAT to.
# If, for example, you use some ports for servers, it's best to
# include them here, so that they are not used with SNAT.
# Port ranges are not supported, so please list each port individually
# separated with a space.
# 
# Example, if you want to not SNAT to 2938, 7088, and 10233
#
#DONT_SNAT_TO="2938 7088 10233"

JP_IPOE_PATCH_VERSION="2026.12.16.1"
JP_IPOE_MAP_HELPER="/usr/libexec/jp-ipoe-map-nft"
# Upper bound in seconds for the CE address DAD wait. DAD lasts dad_transmits x
# RetransTimer; NTT NGN advertises a 10s RetransTimer, so about 10-11s there.
JP_IPOE_CE_DAD_WAIT="15"
# Per-map SNAT files that fw4 includes for the stock handler of map-8 and later.
JP_IPOE_STOCK_PORTSETS="/var/run/map-portsets"
# Vendor MediaTek HNAT (mtkhnat) offload mode switch; mainline mtk_ppe has none.
JP_IPOE_HNAT_MAPE="/sys/kernel/debug/hnat/mape_toggle"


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

# The stock handler can leave SNAT rules for this map in fw4 include files
# (until reboot, if it ran before this handler was installed). The next fw4
# reload would add them next to the jpipoe table, ignoring reservations.
jp_ipoe_drop_stock_portsets() {
	local f
	for f in "$JP_IPOE_STOCK_PORTSETS/map-$1.nft" "$JP_IPOE_STOCK_PORTSETS/chains/map-$1.nft"; do
		rm -f "$f" "$f.tmp"
	done
}

# mtkhnat offloads ipip6 tunnels as DS-Lite by default. Once it binds a LAN
# IPv4 flow, the download stalls after tens of KB. Writing 1 selects MAP-E
# mode and is idempotent. A failed switch is reported, not fatal: the stock
# handler never switches either.
jp_ipoe_hnat_mape() {
	[ -e "$JP_IPOE_HNAT_MAPE" ] || return 0
	echo 1 > "$JP_IPOE_HNAT_MAPE" 2>/dev/null ||
		echo "Cannot switch MediaTek HNAT to MAP-E mode; offloaded LAN IPv4 flows may stall" >&2
	return 0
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

proto_map_setup() {
	local cfg="$1"
	local iface="$2"
	local link="map-$cfg"
	local portsets snat_ip ce_addr alias_added=0 dad_rc=0

	local maptype legacymap mtu ttl tunlink zone encaplimit
	local rule ipaddr ip4prefixlen ip6prefix ip6prefixlen peeraddr ealen psidlen psid offset
	json_get_vars maptype legacymap mtu ttl tunlink zone encaplimit
	json_get_vars rule ipaddr ip4prefixlen ip6prefix ip6prefixlen peeraddr ealen psidlen psid offset

	[ "$zone" = "-" ] && zone=""

	jp_ipoe_drop_stock_portsets "$cfg"

	[ -z "$maptype" ] && maptype="map-e"
	[ -z "$ip4prefixlen" ] && ip4prefixlen=32

	( proto_add_host_dependency "$cfg" "::" "$tunlink" )

	# fixme: handle RA/DHCPv6 address race for LW
	[ "$maptype" = lw4o6 ] && sleep 5

	if [ -z "$rule" ]; then
		rule="type=$maptype,ipv6prefix=$ip6prefix,prefix6len=$ip6prefixlen,ipv4prefix=$ipaddr,prefix4len=$ip4prefixlen"
		[ -n "$psid" ] && rule="$rule,psid=$psid"
		[ -n "$psidlen" ] && rule="$rule,psidlen=$psidlen"
		[ -n "$offset" ] && rule="$rule,offset=$offset"
		[ -n "$ealen" ] && rule="$rule,ealen=$ealen"
		if [ "$maptype" = "map-t" ]; then
			rule="$rule,dmr=$peeraddr"
		else
			rule="$rule,br=$peeraddr"
		fi
	fi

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
	if [ "$maptype" = "lw4o6" -o "$maptype" = "map-e" ]; then
		proto_init_update "$link" 1
		proto_add_ipv4_address $(eval "echo \$RULE_${k}_IPV4ADDR") "" "" ""

		proto_add_tunnel
		json_add_string mode ipip6
		json_add_int mtu "${mtu:-1280}"
		json_add_int ttl "${ttl:-64}"
		json_add_string local $(eval "echo \$RULE_${k}_IPV6ADDR")
		json_add_string remote $(eval "echo \$RULE_${k}_BR")
		json_add_string link $(eval "echo \$RULE_${k}_PD6IFACE")
		json_add_object "data"
			[ -n "$encaplimit" ] && json_add_string encaplimit "$encaplimit"
			if [ "$maptype" = "map-e" ]; then
				json_add_array "fmrs"
				for i in $(seq $RULE_COUNT); do
					[ "$(eval "echo \$RULE_${i}_FMR")" != 1 ] && continue
					json_add_object ""
					json_add_string prefix6 "$(eval "echo \$RULE_${i}_IPV6PREFIX")/$(eval "echo \$RULE_${i}_PREFIX6LEN")"
					json_add_string prefix4 "$(eval "echo \$RULE_${i}_IPV4PREFIX")/$(eval "echo \$RULE_${i}_PREFIX4LEN")"
					json_add_int ealen $(eval "echo \$RULE_${i}_EALEN")
					json_add_int offset $(eval "echo \$RULE_${i}_OFFSET")
					json_close_object
				done
				json_close_array
			fi
		json_close_object


		proto_close_tunnel
	elif [ "$maptype" = "map-t" -a -f "/proc/net/nat46/control" ]; then
		proto_init_update "$link" 1
		local style="MAP"
		[ "$legacymap" = 1 ] && style="MAP0"

		echo add $link > /proc/net/nat46/control
		local cfgstr="local.style $style local.v4 $(eval "echo \$RULE_${k}_IPV4PREFIX")/$(eval "echo \$RULE_${k}_PREFIX4LEN")"
		cfgstr="$cfgstr local.v6 $(eval "echo \$RULE_${k}_IPV6PREFIX")/$(eval "echo \$RULE_${k}_PREFIX6LEN")"
		cfgstr="$cfgstr local.ea-len $(eval "echo \$RULE_${k}_EALEN") local.psid-offset $(eval "echo \$RULE_${k}_OFFSET")"
		cfgstr="$cfgstr remote.v4 0.0.0.0/0 remote.v6 $(eval "echo \$RULE_${k}_DMR") remote.style RFC6052 remote.ea-len 0 remote.psid-offset 0"
		echo config $link $cfgstr > /proc/net/nat46/control

		for i in $(seq $RULE_COUNT); do
			[ "$(eval "echo \$RULE_${i}_FMR")" != 1 ] && continue
			local cfgstr="remote.style $style remote.v4 $(eval "echo \$RULE_${i}_IPV4PREFIX")/$(eval "echo \$RULE_${i}_PREFIX4LEN")"
			cfgstr="$cfgstr remote.v6 $(eval "echo \$RULE_${i}_IPV6PREFIX")/$(eval "echo \$RULE_${i}_PREFIX6LEN")"
			cfgstr="$cfgstr remote.ea-len $(eval "echo \$RULE_${i}_EALEN") remote.psid-offset $(eval "echo \$RULE_${i}_OFFSET")"
			echo insert $link $cfgstr > /proc/net/nat46/control
		done
	else
		proto_notify_error "$cfg" "UNSUPPORTED_TYPE"
		proto_block_restart "$cfg"
	fi

	proto_add_ipv4_route "0.0.0.0" 0
	proto_add_data
	[ -n "$zone" ] && json_add_string zone "$zone"

	json_add_array firewall
	  portsets="$(eval "echo \$RULE_${k}_PORTSETS")"
	  snat_ip="$(eval "echo \$RULE_${k}_IPV4ADDR")"
	  if [ -z "$portsets" ]; then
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
	    # publishing inbound redirects. Unsupported/full-IPv4 maps emit none.
	    [ "$maptype" = "map-e" ] && jp_forward_emit "$cfg" "$snat_ip" "$portsets"
	  fi
	  if [ "$maptype" = "map-t" ]; then
		[ -z "$zone" ] && zone=$(fw4 -q network "$iface" 2>/dev/null)

		[ -n "$zone" ] && {
			json_add_object ""
				json_add_string type rule
				json_add_string family inet6
				json_add_string proto all
				json_add_string direction in
				json_add_string dest "$zone"
				json_add_string src "$zone"
				json_add_string src_ip $(eval "echo \$RULE_${k}_IPV6ADDR")
				json_add_string target ACCEPT
			json_close_object
			json_add_object ""
				json_add_string type rule
				json_add_string family inet6
				json_add_string proto all
				json_add_string direction out
				json_add_string dest "$zone"
				json_add_string src "$zone"
				json_add_string dest_ip $(eval "echo \$RULE_${k}_IPV6ADDR")
				json_add_string target ACCEPT
			json_close_object
		}
		proto_add_ipv6_route $(eval "echo \$RULE_${k}_IPV6ADDR") 128
	  fi
	json_close_array
	proto_close_data

	# Stock adds the CE alias after proto_send_update, so the default route
	# points into a tunnel whose local address is still in DAD.
	if [ "$maptype" = "lw4o6" -o "$maptype" = "map-e" ]; then
		ce_addr="$(eval "echo \$RULE_${k}_IPV6ADDR")"
		jp_ipoe_add_ce_alias "$cfg" "$(eval "echo \$RULE_${k}_PD6IFACE")" "$ce_addr" && alias_added=1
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
	fi

	[ "$maptype" = "map-e" ] && jp_ipoe_hnat_mape
	proto_send_update "$cfg"
}

proto_map_teardown() {
	local cfg="$1"
	local link="map-$cfg"

	json_get_vars maptype

	[ -z "$maptype" ] && maptype="map-e"

	case "$maptype" in
		"map-e"|"lw4o6")
			# An aborted setup may never have created an alias. Only skip
			# ifdown on UBUS_STATUS_NOT_FOUND, not on a transport error.
			local rc=0
			ubus -S list "network.interface.${cfg}_" >/dev/null 2>&1 || rc=$?
			[ "$rc" = 4 ] || ifdown "${cfg}_"
			;;
		"map-t") [ -f "/proc/net/nat46/control" ] && echo del $link > /proc/net/nat46/control ;;
	esac

	jp_ipoe_run_helper teardown "$cfg" >/dev/null 2>&1
	jp_ipoe_drop_stock_portsets "$cfg"
	rm -f /tmp/map-$cfg.rules
}

proto_map_init_config() {
	no_device=1
	available=1

	proto_config_add_string "maptype"
	proto_config_add_string "rule"
	proto_config_add_string "ipaddr"
	proto_config_add_int "ip4prefixlen"
	proto_config_add_string "ip6prefix"
	proto_config_add_int "ip6prefixlen"
	proto_config_add_string "peeraddr"
	proto_config_add_int "ealen"
	proto_config_add_int "psidlen"
	proto_config_add_int "psid"
	proto_config_add_int "offset"
	proto_config_add_boolean "legacymap"

	proto_config_add_string "tunlink"
	proto_config_add_int "mtu"
	proto_config_add_int "ttl"
	proto_config_add_string "zone"
	proto_config_add_string "encaplimit"
}

[ -n "$INCLUDE_ONLY" ] || {
        add_protocol map
}
