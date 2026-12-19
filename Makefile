include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-jp-ipoe
PKG_VERSION:=1.11.1
PKG_RELEASE:=1

LUCI_TITLE:=LuCI support for JP IPoE MAP-E (OCN Virtual Connect / v6plus)
LUCI_DESCRIPTION:=Configure Japan NTT MAP-E connections for OCN Virtual Connect and v6plus, with automatic parameter detection, status monitoring, and locally checked port forwarding.
LUCI_DEPENDS:=+map +kmod-nft-nat +conntrack +ucode +ucode-mod-uloop +ucode-mod-ubus +ucode-mod-rtnl
LUCI_PKGARCH:=all

define Package/$(PKG_NAME)/postinst
#!/bin/sh
if [ -z "$$IPKG_INSTROOT" ]; then
	# Preserve the standard LuCI post-install cache refresh.
	rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	/etc/init.d/rpcd reload 2>/dev/null || true
fi
exit 0
endef

define Package/$(PKG_NAME)/prerm
#!/bin/sh
# An image root has no running MAP-E to tear down.
[ -z "$$IPKG_INSTROOT" ] || exit 0
# Call setup directly: rc.common can mask stop_service failures. The locked
# uninstall action waits for netifd removal and checks SNAT cleanup while the
# jpipoe handler still exists. apk may already have called service stop.
/usr/sbin/jp-ipoe-setup uninstall && exit 0
echo "ERROR: JP IPoE uninstall cleanup failed; partial network/firewall state may remain." >&2
exit 1
endef

# luci.mk registers the application and translations once, after our hooks.
include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
