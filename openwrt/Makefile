# OpenWrt package for netui. Build with the SDK matching the target release:
# a 25.x SDK produces an .apk, a 24.10 SDK an .ipk, from this same Makefile.
#
#   npm run build                              # on the host: produces dist/
#   ln -s /path/to/netui/openwrt <sdk>/package/netui
#   make -C <sdk> package/netui/compile V=s
#
# Or let scripts/build-package.sh do it in the official SDK container.
#
# Nothing is compiled: the package ships the prebuilt static files from dist/
# and the rpcd ACL. Override NETUI_DIST to package a dist/ from elsewhere.

include $(TOPDIR)/rules.mk

PKG_NAME:=netui
# CI passes the release tag without its "v" (scripts/build-package.sh).
NETUI_VERSION ?= 0.7.4
PKG_VERSION:=$(NETUI_VERSION)
PKG_RELEASE:=1
PKG_LICENSE:=MIT

include $(INCLUDE_DIR)/package.mk

# Resolve the symlink so ../dist means the repo's dist/, not the SDK's.
NETUI_DIST ?= $(abspath $(shell readlink -f $(CURDIR))/../dist)

define Package/netui
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Web management UI for OpenWrt routers and access points
  # luci-base provides the luci-rpc and luci objects (leases, host hints,
  # timezones); LuCI stays installed as the fallback UI anyway.
  # rpcd-mod-file runs the three service scripts the ACL allows.
  # SQM, UPnP, DDNS, WireGuard, wifischedule, etherwake and https-dns-proxy
  # stay optional: netui hides or explains what is not installed.
  # rpcd-mod-ucode and uclient-fetch run netui.devices, which adopts access
  # points and relays calls to them. owut (firmware upgrades) is optional.
  # ucode-mod-rtnl reads the bridge table (netui.traffic bridge: who is
  # connected now); images with WiFi already carry it.
  DEPENDS:=+rpcd +rpcd-mod-iwinfo +rpcd-mod-file +rpcd-mod-ucode +ucode-mod-digest +ucode-mod-rtnl +uclient-fetch +uhttpd +uhttpd-mod-ubus +luci-base
  PKGARCH:=all
endef

define Package/netui/description
  A static single-page UI served by uhttpd under /netui/, talking to rpcd
  over /ubus with its own login and ACL. Run netui-passwd once to create
  the login.
endef

define Build/Prepare
	@if [ ! -f "$(NETUI_DIST)/index.html" ]; then \
		echo "netui: $(NETUI_DIST)/index.html not found. Run 'npm run build' first." >&2; \
		exit 1; \
	fi
	mkdir -p $(PKG_BUILD_DIR)
	rm -rf $(PKG_BUILD_DIR)/dist
	$(CP) $(NETUI_DIST) $(PKG_BUILD_DIR)/dist
endef

define Build/Compile
endef

define Package/netui/install
	$(INSTALL_DIR) $(1)/www/netui
	$(CP) $(PKG_BUILD_DIR)/dist/. $(1)/www/netui/
	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) ./files/usr/share/rpcd/acl.d/netui.json $(1)/usr/share/rpcd/acl.d/
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) ./files/usr/sbin/netui-passwd $(1)/usr/sbin/
	$(INSTALL_DIR) $(1)/usr/share/rpcd/ucode
	$(INSTALL_DATA) ./files/usr/share/rpcd/ucode/netui-devices ./files/usr/share/rpcd/ucode/netui-firmware ./files/usr/share/rpcd/ucode/netui-speedtest ./files/usr/share/rpcd/ucode/netui-ssh ./files/usr/share/rpcd/ucode/netui-services ./files/usr/share/rpcd/ucode/netui-users ./files/usr/share/rpcd/ucode/netui-packages ./files/usr/share/rpcd/ucode/netui-tailscale ./files/usr/share/rpcd/ucode/netui-history ./files/usr/share/rpcd/ucode/netui-config ./files/usr/share/rpcd/ucode/netui-traffic $(1)/usr/share/rpcd/ucode/
	$(INSTALL_DIR) $(1)/usr/share/netui
	$(INSTALL_DATA) ./files/usr/share/netui/limits.sh ./files/usr/share/netui/update-agent.sh $(1)/usr/share/netui/
	$(INSTALL_DIR) $(1)/usr/share/ucode/netui
	$(INSTALL_DATA) ./files/usr/share/ucode/netui/crypt.uc ./files/usr/share/ucode/netui/conntrack.uc ./files/usr/share/ucode/netui/bridge.uc ./files/usr/share/ucode/netui/tailscale.uc $(1)/usr/share/ucode/netui/
	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	$(INSTALL_DATA) ./files/lib/upgrade/keep.d/netui $(1)/lib/upgrade/keep.d/
	$(INSTALL_DATA) ./files/lib/upgrade/netui.sh $(1)/lib/upgrade/
	$(INSTALL_DIR) $(1)/etc/hotplug.d/net
	$(INSTALL_BIN) ./files/etc/hotplug.d/net/30-netui-usbwan $(1)/etc/hotplug.d/net/
	$(INSTALL_DIR) $(1)/etc/hotplug.d/iface
	$(INSTALL_BIN) ./files/etc/hotplug.d/iface/30-netui-standby $(1)/etc/hotplug.d/iface/
endef

# rpcd reads ACLs at startup.
define Package/netui/postinst
#!/bin/sh
if [ -z "$${IPKG_INSTROOT}" ]; then
	# A firmware upgrade keeps /www/netui (lib/upgrade/netui.sh) but forgets the package, so
	# reinstalling cannot remove the previous build's assets: drop what is not ours.
	list=/lib/apk/packages/netui.list
	[ -f "$$list" ] || list=/usr/lib/opkg/info/netui.list
	if [ -f "$$list" ]; then
		for f in /www/netui/assets/*; do
			grep -qxF "$$f" "$$list" || rm -f "$$f"
		done
	fi
	# A router without WiFi has no wireless config, and WiFi for its access
	# points (wifi-iface sections on netui_aps_* radios) needs one to go in.
	# Empty: nothing on this router reads it without radios.
	[ -e /etc/config/wireless ] || touch /etc/config/wireless
	# Before 0.5.0 an opkg upgrade ran the old postrm, which deleted the limits'
	# tables; build them again (fw4 would only on its next reload).
	[ "$$(uci -q get firewall.netui_limits)" = include ] && sh /usr/share/netui/limits.sh
	/etc/init.d/rpcd restart
	uci -q get rpcd.netui >/dev/null || echo "netui: run 'netui-passwd' to create the login, then open http://<router>/netui/"
fi
exit 0
endef

define Package/netui/postrm
#!/bin/sh
# opkg runs the old package's postrm when it upgrades ("upgrade <version>"; apk
# does not): the limits stay, and the new postinst restarts rpcd.
[ "$$1" = upgrade ] && exit 0
# opkg leaves the emptied directories behind; apk removes them itself.
rmdir "$${IPKG_INSTROOT}/www/netui/assets" "$${IPKG_INSTROOT}/www/netui" "$${IPKG_INSTROOT}/usr/share/netui" 2>/dev/null
# Speed limits, pauses and bedtimes end with the script that sets them (the
# firewall then skips its include).
[ -n "$${IPKG_INSTROOT}" ] || nft delete table bridge netui 2>/dev/null
[ -n "$${IPKG_INSTROOT}" ] || nft delete table inet netui 2>/dev/null
[ -n "$${IPKG_INSTROOT}" ] || /etc/init.d/rpcd restart
exit 0
endef

# ---------------------------------------------------------------------------
# netui-agent: install on an OpenWrt router to manage it as an access point
# from a netui gateway's Devices page.

define Package/netui-agent
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Access point agent for a netui gateway
  DEPENDS:=+rpcd +rpcd-mod-ucode +ucode-mod-digest +ucode-mod-rtnl +uhttpd +uhttpd-mod-ubus
  PKGARCH:=all
endef

define Package/netui-agent/description
  Lets a netui gateway discover, adopt and manage this router as an access
  point. Run 'netui-agent prepare' once, plug it into the gateway's LAN and
  adopt it from the gateway's Devices page.
endef

define Package/netui-agent/install
	$(INSTALL_DIR) $(1)/usr/share/rpcd/ucode
	sed -e 's/@VERSION@/$(PKG_VERSION)-r$(PKG_RELEASE)/' ./agent/files/usr/share/rpcd/ucode/netui-agent > $(1)/usr/share/rpcd/ucode/netui-agent
	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) ./agent/files/usr/share/rpcd/acl.d/netui-agent.json $(1)/usr/share/rpcd/acl.d/
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/usr/libexec/netui-agent
	$(INSTALL_BIN) ./agent/files/usr/sbin/netui-agent $(1)/usr/sbin/
	$(INSTALL_BIN) ./agent/files/usr/libexec/netui-agent/access-point ./agent/files/usr/libexec/netui-agent/restore ./agent/files/usr/libexec/netui-agent/monitor ./agent/files/usr/libexec/netui-agent/gateway-key $(1)/usr/libexec/netui-agent/
	# Same firmware plugin as the gateway's; the gateway relays to it.
	$(INSTALL_DATA) ./files/usr/share/rpcd/ucode/netui-firmware ./files/usr/share/rpcd/ucode/netui-packages $(1)/usr/share/rpcd/ucode/
	# Password hashes made in ucode and the bridge table (shared with the gateway package).
	$(INSTALL_DIR) $(1)/usr/share/ucode/netui
	$(INSTALL_DATA) ./files/usr/share/ucode/netui/crypt.uc ./files/usr/share/ucode/netui/bridge.uc $(1)/usr/share/ucode/netui/
	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	$(INSTALL_DATA) ./agent/files/lib/upgrade/keep.d/netui-agent $(1)/lib/upgrade/keep.d/
	$(INSTALL_DATA) ./agent/files/lib/upgrade/netui-agent.sh $(1)/lib/upgrade/
endef

define Package/netui-agent/postinst
#!/bin/sh
if [ -z "$${IPKG_INSTROOT}" ]; then
	/etc/init.d/rpcd restart
	# The copy of restore.sh kept with the settings from before adoption: this
	# version's, which also takes the gateway's SSH key out.
	[ -f /etc/netui-agent/before/restore.sh ] && cp /usr/libexec/netui-agent/restore /etc/netui-agent/before/restore.sh
	[ -f /etc/netui-agent/adopted.json ] || echo "netui-agent: run 'netui-agent prepare', then adopt this router from the gateway's Devices page"
fi
exit 0
endef

# The device stays the access point adoption made it (with the root password
# the gateway set), or monitored with the gateway's login: say so, and how to
# go back. /etc/netui-agent is not the package's, so the saved settings and
# their restore and undo scripts stay.
define Package/netui-agent/postrm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
# opkg runs the old package's postrm when it upgrades: nothing is removed.
[ "$$1" = upgrade ] && exit 0
/etc/init.d/rpcd restart
# The gateway's SSH key among root's authorized keys (the gateway signed in
# with it to update this package): it goes with the package.
keys=/etc/dropbear/authorized_keys
mark='^ssh-ed25519 [A-Za-z0-9+/]+=* netui-gateway[[:space:]]*$$'
if [ -f "$$keys" ] && grep -q -E "$$mark" "$$keys"; then
	left=$$(grep -c -v -E "$$mark" "$$keys")
	grep -v -E "$$mark" "$$keys" >"$$keys.netui"
	if [ -z "$$left" ] || [ "$$(wc -l <"$$keys.netui")" != "$$left" ]; then
		# Not read or not written out whole (a full disk): the file stays as it is.
		rm -f "$$keys.netui"
	elif [ -L "$$keys" ]; then
		cat "$$keys.netui" >"$$keys"
		rm -f "$$keys.netui"
	elif [ "$$left" -eq 0 ]; then
		rm -f "$$keys.netui" "$$keys"
	else
		chmod 600 "$$keys.netui" && mv -f "$$keys.netui" "$$keys"
	fi
fi
if [ -f /etc/netui-agent/monitor/undo.sh ]; then
	echo "netui-agent: a netui gateway monitored this router (monitoring changed none of its settings)."
	echo "  To remove the gateway's login (and its web certificate, if it made one):"
	echo "    sh /etc/netui-agent/monitor/undo.sh"
	if [ -f /etc/netui-agent/before/restore.sh ]; then
		echo "  An earlier adoption also saved its settings from before then; to put them back:"
		echo "    sh /etc/netui-agent/before/restore.sh"
	fi
elif [ -f /etc/netui-agent/adopted.json ]; then
	echo "netui-agent: this router stays an access point with the settings netui gave it."
	echo "  Its root password (ssh, LuCI) is the one netui set: the gateway's netui shows it"
	echo "  under Devices until you forget this router there."
	if [ -f /etc/netui-agent/before/restore.sh ]; then
		echo "  To put back the settings it had before adoption (and its old root password):"
		echo "    sh /etc/netui-agent/before/restore.sh"
	fi
fi
exit 0
endef

$(eval $(call BuildPackage,netui))
$(eval $(call BuildPackage,netui-agent))
