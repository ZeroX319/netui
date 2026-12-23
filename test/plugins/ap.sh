#!/bin/sh
# Runs inside a second OpenWrt rootfs container (scripts/test-plugins.sh): an
# access point for the gateway's relay to reach (test/plugins/relay.uc). A
# real ubusd, rpcd with netui-agent, uhttpd and an SSH server, set up as
# adoption leaves them. The gateway's container asks for changes on this side by name through
# /shared/todo.
set -e
SRC=${1:-/src}
KEY=k1234567890abcdefghijklmnopqrstuv
PW=a-long-enough-password

mkdir -p /var/run/ubus /var/lock /usr/share/ucode/netui /usr/libexec/netui-agent /etc/netui-agent /usr/share/rpcd/ucode
sed -e 's/@VERSION@/0.0.0-test/' "$SRC"/openwrt/agent/files/usr/share/rpcd/ucode/netui-agent >/usr/share/rpcd/ucode/netui-agent
cp "$SRC"/openwrt/agent/files/usr/share/rpcd/acl.d/netui-agent.json /usr/share/rpcd/acl.d/
cp "$SRC"/openwrt/agent/files/usr/libexec/netui-agent/* /usr/libexec/netui-agent/
cp "$SRC"/openwrt/files/usr/share/ucode/netui/* /usr/share/ucode/netui/

# No procd here: a stand-in for uhttpd's init script, which netui-agent calls
# after making a certificate. HTTPS once there is one, as on a router.
cat >/etc/init.d/uhttpd <<'INIT'
#!/bin/sh
old=$(cat /var/run/uhttpd.pid 2>/dev/null)
[ -n "$old" ] && kill "$old" 2>/dev/null
while [ -n "$old" ] && kill -0 "$old" 2>/dev/null; do :; done
tls=
[ -s /etc/uhttpd.crt ] && [ -s /etc/uhttpd.key ] && tls='-s 0.0.0.0:443 -C /etc/uhttpd.crt -K /etc/uhttpd.key'
uhttpd -f -h /www -u /ubus -p 0.0.0.0:80 $tls >/dev/null 2>&1 &
echo $! >/var/run/uhttpd.pid
INIT
chmod +x /etc/init.d/uhttpd

# What adopting it leaves: the gateway's login and the shared key.
adopted() {
	uci -q delete rpcd.netui_gw || true
	uci -q batch <<UCI
set rpcd.netui_gw=login
set rpcd.netui_gw.username=netui_gw
set rpcd.netui_gw.password='$(uhttpd -m "$PW")'
add_list rpcd.netui_gw.read=netui-agent
add_list rpcd.netui_gw.write=netui-agent
commit rpcd
UCI
	printf '{"gateway":"02:4e:55:00:00:fe","username":"netui_gw","key":"%s"}\n' "$KEY" >/etc/netui-agent/adopted.json
}
adopted
rm -f /etc/uhttpd.crt /etc/uhttpd.key

# For the gateway's update of netui-agent (it signs in over SSH as root): an
# SSH server, a root password, a download site with a package to install (the
# web server's /dl), and a stand-in for the package manager that notes what it
# was given instead of installing it.
mkdir -p /etc/dropbear /www/dl
printf 'ap-root-password\nap-root-password\n' | passwd root >/dev/null 2>&1
# sshd [options]: the SSH server, started again with the host key it has.
sshd() {
	[ -f /var/run/dropbear.pid ] && kill "$(cat /var/run/dropbear.pid)" 2>/dev/null
	sleep 1
	dropbear -p 22 "$@" -r /etc/dropbear/dropbear_ed25519_host_key -P /var/run/dropbear.pid
}
rekey() {
	rm -f /etc/dropbear/dropbear_ed25519_host_key
	dropbearkey -t ed25519 -f /etc/dropbear/dropbear_ed25519_host_key >/dev/null 2>&1
}
rekey
sshd
site() {
	echo "netui-agent, as far as this test goes: $1" >/www/dl/netui-agent.apk
	cp /www/dl/netui-agent.apk /www/dl/netui-agent.ipk
	(cd /www/dl && sha256sum netui-agent.apk netui-agent.ipk >SHA256SUMS)
	echo 9.9.9-r1 >/www/dl/VERSION
	sha256sum /www/dl/netui-agent.apk | cut -d' ' -f1 >/shared/package
}
site one
echo 0.0.1-r1 >/etc/netui-agent/version
cat >"$(command -v apk || command -v opkg)" <<'PM'
#!/bin/sh
case "$1 $2" in
	'list -I') echo "netui-agent-$(cat /etc/netui-agent/version) noarch {/src/openwrt} (MIT) [installed]" ;;
	'list-installed netui-agent') echo "netui-agent - $(cat /etc/netui-agent/version)" ;;
	'add --allow-untrusted') f=$3 ;;
	install\ *) f=$2 ;;
	*) exit 1 ;;
esac
if [ -n "$f" ]; then
	sha256sum "$f" | cut -d' ' -f1 >/shared/installed
	echo 9.9.9-r1 >/etc/netui-agent/version
fi
PM

ubusd &
sleep 1
rpcd &
sleep 2
/etc/init.d/uhttpd restart

# rpcd's descriptors, child processes and memory (KiB), for test/plugins/leaks.uc;
# noted once before any test, after the call that opens what stays.
held() {
	p=$(pidof rpcd)
	echo "$(ls /proc/$p/fd | wc -l) $(grep -lE "^[0-9]+ \(.*\) . $p " /proc/[0-9]*/stat 2>/dev/null | wc -l)" \
		"$(awk '/VmRSS/ { print $2 }' /proc/$p/status) $(ls -l /proc/$p/fd | grep -- '->' | grep -cvE '\.uc$|/usr/share/rpcd/ucode/')"
}
ubus call netui.agent bridge >/dev/null 2>&1
held | awk '{ printf "{\"fds\":%d,\"children\":%d,\"others\":%d}\n", $1, $2, $4 }' >/shared/held.start

IP=$(ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1)
HEX=$(printf '%02x%02x%02x%02x' $(echo "$IP" | tr . ' '))
cert() {
	px5g selfsigned -der -days 3650 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -keyout /etc/uhttpd.key -out /etc/uhttpd.crt \
		-subj /CN=netui-ap -addext extendedKeyUsage=serverAuth "$@" >/dev/null 2>&1
}
echo "$IP" >/shared/ip

while :; do
	if [ -f /shared/todo ]; then
		todo=$(cat /shared/todo)
		rm /shared/todo
		case "$todo" in
			# The certificate netui-agent up to 0.6.1 made, with its note of it.
			legacy)
				cert -addext "subjectAltName=DNS:$IP"
				printf '{"ips":"%s"}\n' "$IP" >/etc/netui-agent/cert.json
				;;
			# The same, on an access point whose netui-agent leaves it at that.
			stuck)
				cert -addext "subjectAltName=DNS:$IP"
				printf '{"ips":"%s","names":2}\n' "$IP" >/etc/netui-agent/cert.json
				;;
			# Another certificate than the gateway pinned, made behind
			# netui-agent's back, naming the address as a name only.
			replaced)
				cert -addext "subjectAltName=DNS:$IP" -addext "subjectAltName=DNS:0x$HEX"
				;;
			# Another SSH host key than the gateway kept.
			rekey) rekey; sshd ;;
			# Signing in with a password is off (dropbear's PasswordAuth and
			# RootPasswordAuth 'off'), and on again.
			nopw) sshd -s -g ;;
			pw) sshd ;;
			# No SSH server runs (until `pw` starts it again).
			nosshd) kill "$(cat /var/run/dropbear.pid)" 2>/dev/null; rm -f /var/run/dropbear.pid ;;
			# Someone's own key among root's authorized keys.
			userkey) echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHNvbWVvbmVzLW93bi1rZXktb24tdGhlLWFwLTAwMDAw someone@laptop' >>/etc/dropbear/authorized_keys ;;
			# The gateway's key is gone from them (someone removed the line).
			nokey) /usr/libexec/netui-agent/gateway-key remove ;;
			# Its netui-agent seals the SSH host keys it names with something
			# else than its key (as anyone answering in its place would), and
			# is itself again. rpcd loads the plugin again on SIGHUP.
			badseal) sed -i "s/seal('netui-hostkeys'/seal('netui-hostkeyz'/" /usr/share/rpcd/ucode/netui-agent; kill -HUP "$(pidof rpcd)"; sleep 2 ;;
			goodseal) sed -i "s/seal('netui-hostkeyz'/seal('netui-hostkeys'/" /usr/share/rpcd/ucode/netui-agent; kill -HUP "$(pidof rpcd)"; sleep 2 ;;
			# What root's authorized keys and the SSH host keys are now.
			keys)
				cat /etc/dropbear/authorized_keys >/shared/keys 2>/dev/null || : >/shared/keys
				/usr/libexec/netui-agent/gateway-key hostkeys >/shared/hostkeys
				;;
			# A download site whose package is not the one its checksums name.
			badsum) echo more >>/www/dl/netui-agent.apk; echo more >>/www/dl/netui-agent.ipk ;;
			goodsum) site two ;;
			# The access point runs an older netui-agent than the site has, again.
			older) echo 0.0.1-r1 >/etc/netui-agent/version ;;
			# Adopted again (after the gateway forgot it and released its login).
			adopted) adopted ;;
			held) held >/shared/held ;;
		esac
		case "$todo" in legacy | stuck | replaced) /etc/init.d/uhttpd restart ;; esac
		sleep 1
		echo "$todo" >/shared/done
	fi
	sleep 1
done
