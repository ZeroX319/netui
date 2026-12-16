#!/bin/sh
# Runs inside an OpenWrt rootfs container (scripts/test-plugins.sh): a real
# ubusd and rpcd with this checkout's plugins, then test/plugins/check.uc.
set -e
SRC=${1:-/src}

mkdir -p /var/run/ubus /var/lock /usr/share/ucode/netui /etc/netui
cp "$SRC"/openwrt/files/usr/share/rpcd/ucode/* /usr/share/rpcd/ucode/
cp "$SRC"/openwrt/files/usr/share/ucode/netui/* /usr/share/ucode/netui/
mkdir -p /usr/share/netui
cp "$SRC"/openwrt/files/usr/share/netui/* /usr/share/netui/
cp "$SRC"/openwrt/files/usr/share/rpcd/acl.d/netui.json /usr/share/rpcd/acl.d/
# The access point's agent too (its monitor-only adoption is checked here).
sed -e 's/@VERSION@/0.0.0-test/' "$SRC"/openwrt/agent/files/usr/share/rpcd/ucode/netui-agent >/usr/share/rpcd/ucode/netui-agent
cp "$SRC"/openwrt/agent/files/usr/share/rpcd/acl.d/netui-agent.json /usr/share/rpcd/acl.d/
mkdir -p /usr/libexec/netui-agent
cp "$SRC"/openwrt/agent/files/usr/libexec/netui-agent/* /usr/libexec/netui-agent/

ubusd &
sleep 1
rpcd &
sleep 2

status=0
ucode "$SRC/test/plugins/check.uc" || status=1
# With an access point to relay to (scripts/test-plugins.sh starts one in a
# second container, test/plugins/ap.sh).
if [ -d /shared ]; then
	echo
	ucode "$SRC/test/plugins/relay.uc" || status=1
fi
exit $status
