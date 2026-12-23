#!/bin/sh
# netui-agent on an access point, updated from this router (netui.devices
# update starts it detached: rpcd waits for nothing here).
#
#   update-agent.sh <job dir> <address> <download site> <host key file>
#                   [<SSH key file> <its public key>]
#
# Signs in to the access point over SSH as root and installs the netui-agent
# package downloaded here and checked against the site's SHA256SUMS. It works
# with any netui-agent, also one this router can no longer talk to.
#
# It signs in with this router's own SSH key (<SSH key file>), which a managed
# access point has among root's authorized keys. Where that key is refused it
# uses the root password netui set at adoption, if the plugin gave it
# (<job dir>/pw, removed at once; see netui.devices update for when it does).
# Once in, it has the access point keep the key (gateway-key set, in
# netui-agent since 0.7.3), so the next update needs no password.
#
# The access point's SSH host keys are in <host key file> (named by the access
# point over the relay, else kept from the first sign-in with the password
# here): it signs in only to a device that has one of them. Signing in with
# the SSH key alone keeps no host key: any server can accept a key. The plugin
# checks first that the device at the address holds the access point's key.
#
# Result in the job dir: exit (0 = it runs the newest now), error (why not: a
# word the plugin turns into a sentence), from / version (netui-agent before
# and after; the same when the site had nothing newer).

dir=$1 ip=$2 site=$3 keyfile=$4 id=$5 pub=$6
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

# Only dropbear's client takes a password without a terminal (and its key
# file is in dropbear's format).
command -v dbclient >/dev/null || finish 1 client

pw=
[ -f pw ] && pw=$(cat pw)
rm -f pw
# Nothing of the caller's: no other password, key agent or prompt program.
unset DROPBEAR_PASSWORD SSH_ASKPASS SSH_AUTH_SOCK
export HOME="$dir/home"
mkdir -p "$HOME/.ssh"
[ -n "$id" ] && [ -s "$id" ] || id=
echo "$pub" | grep -q -x -E 'ssh-ed25519 [A-Za-z0-9+/]{68}' || pub=
# Host keys from before: nothing else is accepted (dbclient refuses another
# key with or without -y). None yet: the one it shows is kept.
accept=-y
if [ -s "$keyfile" ]; then
	sed "s/^/$ip /" "$keyfile" >"$HOME/.ssh/known_hosts"
	accept=
fi

# ssh_ap <seconds> <stdin file> <command>: its output in ./out and ./err.
# $how: "key" (the SSH key and nothing else: never a prompt, never the
# password) or "pw". Neither takes a server that lets anyone in for one that
# checked.
ssh_ap() {
	if [ "$how" = key ]; then
		bounded "$1" "$2" dbclient $accept -o BatchMode=yes -o PasswordAuthentication=no -o DisableTrivialAuth=yes -i "$id" "root@$ip" "$3" >out 2>err
		return
	fi
	export DROPBEAR_PASSWORD="$pw"
	bounded "$1" "$2" dbclient $accept -o DisableTrivialAuth=yes "root@$ip" "$3" >out 2>err
	r=$?
	unset DROPBEAR_PASSWORD
	return $r
}

installed="{ apk list -I netui-agent 2>/dev/null | sed -n 's/^netui-agent-\\([0-9][^ ]*\\) .*/\\1/p'; opkg list-installed netui-agent 2>/dev/null | sed -n 's/^netui-agent - //p'; } | head -1"
# Has the access point keep this router's SSH key, where its netui-agent can.
keep=
[ -n "$pub" ] && keep="[ -x /usr/libexec/netui-agent/gateway-key ] && /usr/libexec/netui-agent/gateway-key set '$pub' >/dev/null 2>&1;"

# Sign in and ask what it runs. why: "" (in), hostkey, auth or connect.
probe() {
	why=
	if ssh_ap 20 /dev/null "command -v apk >/dev/null && echo apk || echo ipk; $installed; $keep true"; then
		case "$(sed -n 1p out)" in
			apk | ipk) return 0 ;;
		esac
		why=connect
		return 1
	fi
	cat err >>log
	why=connect
	grep -qi 'auth\|password\|remote closed' err && why=auth
	grep -qi 'host key\|known_hosts\|(y/n)' err && why=hostkey
	return 1
}

# The SSH key first. The password only where the key was refused: not to a
# device with another host key, and not when nothing answered.
how=key why=auth
[ -n "$id" ] && probe
if [ "$why" = auth ] && [ -n "$pw" ]; then
	how=pw
	probe
fi
[ -z "$why" ] || finish 1 "$why"
kind=$(sed -n 1p out)
from=$(sed -n 2p out)
# The host key it showed is kept from a sign-in with the password (as before
# there were SSH keys), never from one with the SSH key.
if [ -n "$accept" ] && [ "$how" = pw ]; then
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
ssh_ap 300 pkg "f=/tmp/netui-agent.$kind; cat >\$f || exit 9; { $install; } 2>&1; rc=\$?; rm -f \$f; $keep echo netui-agent-is \$($installed); exit \$rc"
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
