#!/bin/sh
# netui-agent on an access point, updated from this router (netui.devices
# update starts it detached: rpcd waits for nothing here).
#
#   update-agent.sh <job dir> <address> <download site> <host key file>
#
# Signs in to the access point over SSH as root, with the password netui set
# at adoption (<job dir>/pw, removed at once), and installs the netui-agent
# package downloaded here and checked against the site's SHA256SUMS. It works
# with any netui-agent, also one this router can no longer talk to.
#
# The access point's SSH host key is kept from the first sign-in (<host key
# file>): later ones go only to a device that has it. The plugin checks first
# that the device at the address holds the access point's key.
#
# Result in the job dir: exit (0 = it runs the newest now), error (why not: a
# word the plugin turns into a sentence), from / version (netui-agent before
# and after; the same when the site had nothing newer).

dir=$1 ip=$2 site=$3 keyfile=$4
cd "$dir" || exit 1
echo $$ >pid

finish() {
	[ -n "$2" ] && echo "$2" >error
	rm -rf pw home pkg sums
	echo "$1" >exit
	exit "$1"
}

# bounded <seconds> <stdin file> <command...>: BusyBox has no timeout, and an
# SSH client that waits for an answer nobody gives waits forever. (A command
# in the background reads /dev/null unless told otherwise.)
bounded() {
	s=$1 in=$2
	shift 2
	"$@" <"$in" &
	p=$!
	(sleep "$s"; kill $p) >/dev/null 2>&1 &
	w=$!
	wait $p
	r=$?
	kill $w 2>/dev/null
	return $r
}

# Only dropbear's client takes the password without a terminal.
command -v dbclient >/dev/null || finish 1 client

DROPBEAR_PASSWORD=$(cat pw)
rm -f pw
export DROPBEAR_PASSWORD
export HOME="$dir/home"
mkdir -p "$HOME/.ssh"
# A host key from before: nothing else is accepted (dbclient refuses another
# key with or without -y). None yet: this one is kept.
accept=-y
if [ -s "$keyfile" ]; then
	sed "s/^/$ip /" "$keyfile" >"$HOME/.ssh/known_hosts"
	accept=
fi

# ssh_ap <seconds> <stdin file> <command>: its output in ./out and ./err.
ssh_ap() {
	bounded "$1" "$2" dbclient $accept "root@$ip" "$3" >out 2>err
}

installed="{ apk list -I netui-agent 2>/dev/null | sed -n 's/^netui-agent-\\([0-9][^ ]*\\) .*/\\1/p'; opkg list-installed netui-agent 2>/dev/null | sed -n 's/^netui-agent - //p'; } | head -1"

if ! ssh_ap 20 /dev/null "command -v apk >/dev/null && echo apk || echo ipk; $installed"; then
	cat err >>log
	grep -qi 'host key\|known_hosts\|(y/n)' err && finish 1 hostkey
	grep -qi 'auth\|password\|remote closed' err && finish 1 auth
	finish 1 connect
fi
kind=$(sed -n 1p out)
from=$(sed -n 2p out)
case "$kind" in
	apk | ipk) ;;
	*) finish 1 connect ;;
esac
if [ -n "$accept" ]; then
	mkdir -p "$(dirname "$keyfile")"
	cut -d' ' -f2,3 "$HOME/.ssh/known_hosts" >"$keyfile.new" && [ -s "$keyfile.new" ] && mv "$keyfile.new" "$keyfile"
	sed "s/^/$ip /" "$keyfile" >"$HOME/.ssh/known_hosts"
	accept=
fi

# Nothing newer on the site than it runs (the site says which version it
# has): done, with nothing installed. An explicit package file would
# otherwise also install an older version over a newer one.
# newer <a> <b>: a ("0.7.0-r1") is a later version than b.
newer() {
	awk -v a="$1" -v b="$2" 'BEGIN {
		n = split(a, x, /[.-]r?/); m = split(b, y, /[.-]r?/)
		for (i = 1; i <= (n > m ? n : m); i++) {
			if (x[i] + 0 > y[i] + 0) exit 0
			if (x[i] + 0 < y[i] + 0) exit 1
		}
		exit 1
	}'
}
has=$(bounded 30 /dev/null uclient-fetch -q -T 10 -O - "$site/VERSION" 2>/dev/null | head -1 | tr -cd '0-9A-Za-z.-')
if [ -n "$has" ] && [ -n "$from" ] && ! newer "$has" "$from"; then
	echo "$from" >from
	echo "$from" >version
	finish 0
fi

bounded 90 /dev/null uclient-fetch -q -T 30 -O pkg "$site/netui-agent.$kind" 2>>log || finish 1 download
bounded 90 /dev/null uclient-fetch -q -T 30 -O sums "$site/SHA256SUMS" 2>>log || finish 1 download
want=$(awk -v f="netui-agent.$kind" '$2 == f { print $1 }' sums)
have=$(sha256sum pkg | cut -d' ' -f1)
[ -n "$want" ] && [ "$want" = "$have" ] || finish 1 checksum

# opkg installs from its package lists what the package needs; they are gone
# after a restart, so a second try fetches them.
if [ "$kind" = apk ]; then
	install='apk add --allow-untrusted $f'
else
	install='opkg install $f || { opkg update && opkg install $f; }'
fi
ssh_ap 300 pkg "f=/tmp/netui-agent.$kind; cat >\$f || exit 9; { $install; } 2>&1; rc=\$?; rm -f \$f; echo netui-agent-is \$($installed); exit \$rc"
rc=$?
cat out err >>log
to=$(sed -n 's/^netui-agent-is //p' out | tail -1)
# opkg can fail and still exit 0.
if [ $rc != 0 ] || [ -z "$to" ] || grep -qi 'collected errors' out; then
	finish 1 install
fi
echo "$from" >from
echo "$to" >version
finish 0
