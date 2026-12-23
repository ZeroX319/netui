#!/bin/sh
# Runs inside an OpenWrt rootfs container (scripts/test-plugins.sh): a real
# ubusd and rpcd with this checkout's plugins, then test/plugins/check.uc.
set -e
SRC=${1:-/src}

mkdir -p /var/run/ubus /var/lock /usr/share/ucode/netui /etc/netui /usr/share/rpcd/ucode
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

# An SSH server, as every router has one: netui-agent gives the gateway's SSH
# key only to a router where dropbear is what answers SSH (check.uc).
mkdir -p /etc/dropbear
[ -f /etc/dropbear/dropbear_ed25519_host_key ] || dropbearkey -t ed25519 -f /etc/dropbear/dropbear_ed25519_host_key >/dev/null 2>&1
dropbear -p 127.0.0.1:2299 -r /etc/dropbear/dropbear_ed25519_host_key -P /var/run/netui-test-dropbear.pid

ubusd &
sleep 1
rpcd &
sleep 2
# What rpcd holds before any test, once the calls that open what stays have
# run (the netlink socket): test/plugins/leaks.uc compares at the end.
ubus call netui.traffic bridge >/dev/null 2>&1
ubus call netui.agent bridge >/dev/null 2>&1
p=$(pidof rpcd)
printf '{"fds":%d}\n' "$(ls -l /proc/$p/fd | grep -- '->' | grep -cvE '\.uc$|/usr/share/rpcd/ucode/')" >/var/run/netui-leaks.start

status=0
ucode "$SRC/test/plugins/check.uc" "$SRC" || status=1
# With an access point to relay to (scripts/test-plugins.sh starts one in a
# second container, test/plugins/ap.sh).
if [ -d /shared ]; then
	echo
	ucode "$SRC/test/plugins/relay.uc" || status=1
fi
echo
ucode "$SRC/test/plugins/leaks.uc" "$SRC" || status=1
exit $status
