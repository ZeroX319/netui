// The gateway's relay to an access point (test/plugins/run.sh, with a second
// container as the access point: test/plugins/ap.sh): over HTTPS checked
// against the certificate the access point made, on whatever TLS library and
// certificate tool the release under test has. The certificate must name the
// address in a form the gateway's library takes for the URL it connects to;
// which forms those are changed between OpenWrt point releases. Exit status 1
// if any check fails.

'use strict';

import { connect } from 'ubus';
import { readfile, writefile, popen, unlink, mkdir } from 'fs';

let failed = 0;
function check(ok, name, detail) {
	printf('%s  %s%s\n', ok ? 'ok  ' : 'FAIL', name, detail != null ? ` (${detail})` : '');
	if (!ok)
		failed++;
}

function sh(cmd) {
	const p = popen(cmd);
	const out = p.read('all');
	p.close();
	return trim(out ?? '');
}

// Wait for the access point's container to do `what` (see ap.sh).
function ap(what) {
	unlink('/shared/done');
	writefile('/shared/todo', what);
	for (let i = 0; i < 30 && trim(readfile('/shared/done') ?? '') != what; i++)
		sh('sleep 1');
	return trim(readfile('/shared/done') ?? '') == what;
}

const conn = connect(null, 60);
const MAC = '02:4e:55:00:00:03';
const PIN = '/etc/netui/certs/024e55000003.der';
const HOSTKEY = '/etc/netui/hostkeys/024e55000003';
const JOB = '/var/run/netui/update/024e55000003/job.json';

let ip;
for (let i = 0; i < 30 && !ip; i++) {
	ip = trim(readfile('/shared/ip') ?? '') || null;
	if (!ip)
		sh('sleep 1');
}
check(ip != null, 'the access point is up', ip);
const hex = join('', map(split(ip ?? '0.0.0.0', '.'), (n) => sprintf('%02x', +n)));

mkdir('/etc/netui', 0700);
mkdir('/var/run/netui', 0700);
sh('rm -rf /etc/netui/certs /var/run/netui/sessions.json /var/run/netui/found.json');
sh('rm -rf /etc/netui/hostkeys /var/run/netui/update /etc/netui/ssh');
// The access point as the registry has it; `more` changes that.
function registry(more) {
	writefile('/etc/netui/devices.json', sprintf('%J', { devices: { [MAC]: {
		mac: MAC, name: 'Test AP', ip, password: 'a-long-enough-password', key: 'k1234567890abcdefghijklmnopqrstuv', model: 'Example AP',
		root_password: 'ap-root-password', ...(more ?? {}),
	} } }));
}
registry();
const version = (agent) => writefile('/var/run/netui/live.json', sprintf('%J', { [ip]: { mac: MAC, agent } }));
version('0.0.0-test');

// A read relayed to the access point: its data, or the gateway's error.
function relayed() {
	const r = conn.call('netui.devices', 'call', { mac: MAC, object: 'netui.agent', method: 'info', args: {} });
	if (r?.error)
		return { error: r.error };
	return r?.data?.adopted === true && r?.data?.agent == '0.0.0-test' ? { ok: true } : { error: sprintf('%J', r) };
}
// How the pinned certificate names the address.
function names() {
	const der = hexenc(readfile(PIN) ?? '');
	return {
		ip: index(der, '8704' + hex) >= 0,
		name: index(der, '820a' + hexenc('0x' + hex)) >= 0,
		text: index(der, hexenc(ip)) >= 0,
		pinned: sh(`sha256sum < ${PIN}`),
	};
}
const channel = () => json(readfile('/var/run/netui/sessions.json') ?? '{}')?.[MAC];

// --- First contact -----------------------------------------------------------

let r = relayed();
check(r.ok, 'a read is relayed to the access point', r.error);
check(channel()?.tls == PIN, 'over HTTPS, checked against its pinned certificate', sprintf('%J', channel()?.tls));
let n = names();
check(n.ip != n.name && n.text, 'the certificate names the address in a form this release takes',
	n.ip ? 'as an IP entry' : n.name ? 'as a name in hex: this px5g writes no usable IP entry' : 'neither');
check(relayed().ok, 'and again over the same channel');

// --- The gateway's SSH key ---------------------------------------------------
// The gateway signs in to an access point over SSH to update netui-agent
// (below). It has a key of its own for that, which the access point takes
// over the relay into root's authorized keys, so the update also works where
// signing in with a password is off; and the access point names its SSH host
// keys, so the gateway signs in to nothing else.

const USERKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHNvbWVvbmVzLW93bi1rZXktb24tdGhlLWFwLTAwMDAw someone@laptop';
// Root's authorized keys on the access point, and its SSH host keys.
const ap_keys = () => ap('keys') ? (readfile('/shared/keys') ?? '') : null;
const ap_hostkeys = () => ap('keys') ? (readfile('/shared/hostkeys') ?? 'none') : 'none';
const SSH_ID = '/etc/netui/ssh/024e55000003';
const own_key = () => trim(readfile(`${SSH_ID}.pub`) ?? 'none');
const listed = () => conn.call('netui.devices', 'list')?.devices?.[0];
// The next relay logs in again.
const new_login = () => unlink('/var/run/netui/sessions.json');

check(ap_keys() == '' && listed()?.ssh_key === false && !readfile(HOSTKEY), 'an older netui-agent is not asked to take an SSH key', ap_keys());
check(ap('userkey'), '(someone has a key of their own on the access point)');
// Its netui-agent is updated: the gateway learns the new version when it next
// looks, and gives it the key over the session it has (no new login).
version('0.7.3');
r = relayed();
let has = ap_keys();
check(r.ok && has == `${USERKEY}\n${own_key()} netui-gateway\n`, "once its netui-agent is current it takes the gateway's SSH key, after the keys it has", r.error ?? has);
check(listed()?.ssh_key === true, 'list says it has the key');
check(length(readfile(HOSTKEY) ?? '') && readfile(HOSTKEY) == ap_hostkeys(), 'and the gateway keeps the SSH host keys the access point named', readfile(HOSTKEY));
check(substr(sh(`ls -l ${HOSTKEY}`), 0, 10) == '-rw-------' && substr(sh(`ls -l ${SSH_ID}`), 0, 10) == '-rw-------', 'both for root only');
check(ap('nokey') && ap_keys() == `${USERKEY}\n`, '(the key is removed on the access point)');
// (Not just because it was asked a moment ago.)
sh('rm -f /var/run/netui/ssh-asked.*');
check(relayed().ok && ap_keys() == `${USERKEY}\n` && !length(sh('ls /var/run/netui/ssh-asked.* 2>/dev/null')),
	'an access point known to have the key is not asked again over an open session');
new_login();
check(relayed().ok && ap_keys() == `${USERKEY}\n${own_key()} netui-gateway\n`, 'the next login puts a key that went missing back');
version('0.0.0-test');

// --- A certificate an older netui-agent made ---------------------------------
// Left on the access point when its netui-agent is updated: made again, in the
// new form, the next time the gateway opens a channel.

check(ap('legacy'), '(the access point has the certificate netui-agent 0.6.1 made)');
let before = n.pinned;
r = relayed();
n = names();
check(r.ok && n.pinned != before && n.ip != n.name, 'a certificate from an older netui-agent is replaced and pinned again', r.error);

// --- A certificate changed on the access point ------------------------------

check(ap('replaced'), '(the access point has another certificate)');
before = n.pinned;
r = relayed();
n = names();
check(r.ok && n.pinned != before, 'the gateway asks for it and pins it, proven with the shared key', r.error);
check(!n.ip && n.name, 'and reaches the access point by the name it carries');

// --- An access point whose netui-agent is not updated ------------------------
// Its certificate names the address as text only. A TLS library that takes
// that still connects; one that does not has no way in until netui-agent is
// updated there, and the gateway says so.

check(ap('stuck'), '(the access point has the old certificate and keeps it)');
version('0.6.1-r1');
r = relayed();
check(r.ok || match(r.error, /update netui-agent on it to [0-9.]+ or later/),
	'an access point left with the old certificate still answers, or the gateway says what to update',
	r.ok ? 'answers: this TLS library takes an address written as a name' : r.error);

// --- Updating netui-agent on the access point --------------------------------
// The gateway signs in to it over SSH as root and installs the package from
// the download site (here the access point's own web server; its package
// manager is a stand-in that notes the file it was given). It does not use
// the relay, so it also reaches an access point left as above.

writefile('/etc/netui/downloads', `http://${ip}/dl`);
const given = () => trim(readfile('/shared/installed') ?? '');
const job = () => json(readfile(JOB) ?? '{}');
// Start the update and wait for its end: the job as list reports it.
function update() {
	unlink('/shared/installed');
	const start = conn.call('netui.devices', 'update', { mac: MAC });
	if (start?.error)
		return { state: 'refused', error: start.error };
	let job;
	for (let i = 0; i < 60; i++) {
		sh('sleep 1');
		job = conn.call('netui.devices', 'list')?.devices?.[0]?.update;
		if (job && job.state != 'running')
			break;
	}
	return job ?? { state: 'none' };
}

// With the SSH key (the access point has it from above), where signing in
// with a password is off.
check(ap('nopw'), '(signing in with a password is off on the access point)');
r = update();
check(r.state == 'done' && r.from == '0.0.1-r1' && r.version == '9.9.9-r1', 'the gateway updates netui-agent on an access point that takes no password, with its SSH key', r.error ?? r.state);
check(length(given()) == 64 && given() == trim(readfile('/shared/package') ?? ''), 'with the package from the download site, as it is there');
check(readfile(HOSTKEY) == ap_hostkeys(), 'signing in to the host keys the access point named');
r = update();
check(r.state == 'done' && r.from == '9.9.9-r1' && r.version == '9.9.9-r1' && !length(given()),
	'the next update installs nothing: the site has nothing newer', r.error ?? r.state);
check(ap('older') && ap('pw'), '(the access point runs an older netui-agent again, and takes passwords again)');
registry({ root_password: 'not-its-password', ssh_key: own_key() });
r = update();
check(r.state == 'done' && length(given()) == 64, 'the root password netui has does not matter then', r.error ?? r.state);
// While the gateway has a session on the access point, an update first asks
// it to take the key (again) over the relay.
check(ap('older') && ap('nokey') && ap_keys() == `${USERKEY}\n`, '(the key is removed on the access point)');
// (A TLS library that refuses the old certificate the access point was left
// with above has no relay to it: then the key stays missing.)
const reach = relayed().ok;
r = update();
if (reach)
	check(r.state == 'done' && length(given()) == 64 && ap_keys() == `${USERKEY}\n${own_key()} netui-gateway\n`,
		'an update puts a missing key back first, over a session the gateway has', r.error ?? r.state);
else
	check(r.state == 'failed' && match(r.error, /neither with netui's SSH key|refused netui's SSH key/) && ap_keys() == `${USERKEY}\n`,
		'without a relay to the access point a missing key stays missing, and the update says so', r.error ?? r.state);
// From here on the gateway has no session there (as with a relay that is
// broken, or a netui-agent too old to take the key): only SSH is left.
new_login();

// Without the key on the access point (adopted before the gateway had one,
// by an older netui-agent): the root password, and the key from then on.
check(ap('older') && ap('nokey') && ap_keys() == `${USERKEY}\n`, '(the access point does not have the key, as before netui had one)');
unlink(HOSTKEY);
registry();
r = update();
check(r.state == 'done' && length(given()) == 64 && job().key === true && job().pw === true,
	'an access point without the key is updated with the root password netui set', r.error ?? r.state);
check(ap_keys() == `${USERKEY}\n${own_key()} netui-gateway\n`, 'and has the key from then on', ap_keys());
check(match(readfile(HOSTKEY) ?? '', /^ssh-[a-z0-9-]+ AAAA/) && readfile(HOSTKEY) == ap_hostkeys(), 'the gateway keeps the SSH host key it met');
check(ap('older') && ap('nopw'), '(older again, and no passwords)');
r = update();
check(r.state == 'done' && length(given()) == 64, 'so the next update needs no password', r.error ?? r.state);
check(ap('older') && ap('pw'), '(older again, passwords on)');
// Any server can accept a key: one that did is not this access point for that.
unlink(HOSTKEY);
registry({ ssh_key: own_key() });
r = update();
check(r.state == 'done' && length(given()) == 64 && job().pw === false && !readfile(HOSTKEY),
	'signing in with the SSH key alone keeps no host key, and offers no password', r.error ?? r.state);
check(ap('older'), '(older again)');

check(ap('badsum'), '(the download site has another package than its checksums name)');
r = update();
check(r.state == 'failed' && match(r.error, /checksum/) && !length(given()), 'a package that does not match its checksum is not installed', r.error ?? r.state);
check(ap('goodsum'), '(the download site is right again)');

// Neither works: said so, with the way out.
check(ap('nokey'), '(the key is removed on the access point)');
registry({ root_password: 'not-its-password' });
r = update();
check(r.state == 'failed' && match(r.error, /neither with netui's SSH key .* nor with the root password/) && match(r.error, /Add netui's SSH key/) && !length(given()),
	'an access point that takes neither the key nor the password is said so', r.error ?? r.state);
check(ap('nopw'), '(no passwords)');
registry();
r = update();
check(r.state == 'failed' && match(r.error, /neither with netui's SSH key/) && !length(given()), 'also where signing in with a password is off', r.error ?? r.state);
check(ap('pw'), '(passwords on)');

// The access point should have the key, and the gateway does not know its
// SSH host key: whatever refuses the key there is not offered the password.
unlink(HOSTKEY);
registry({ ssh_key: own_key() });
r = update();
check(r.state == 'failed' && job().pw === false && match(r.error, /refused netui's SSH key/) && !length(given()),
	'the root password is not offered to an unknown host that refuses a key the access point has', r.error ?? r.state);
check(!readfile(HOSTKEY), 'and its host key is not kept');

registry({ monitor: true });
r = update();
check(r.state == 'refused' && match(r.error, /monitored only/), 'a monitored access point is not updated', r.error ?? r.state);
registry({ key: 'another-key-1234567890abcdefghijk' });
r = update();
check(r.state == 'refused' && match(r.error, /did not answer as itself/), 'nor a device that does not prove it is the access point', r.error ?? r.state);
registry();

// Another SSH host key than the gateway kept.
r = update();
check(r.state == 'done' && length(given()) == 64 && length(readfile(HOSTKEY) ?? ''), '(updated with the password once more: the gateway knows its host key again)', r.error ?? r.state);
check(ap('older') && ap('rekey'), '(the access point has another SSH host key)');
r = update();
check(r.state == 'failed' && match(r.error, /SSH host key/) && !length(given()), 'a device with another SSH host key gets neither the key nor the password', r.error ?? r.state);
// A gateway that cannot make an SSH key (no dropbearkey) signs in with the
// password as it did before there were keys, and not to another host key.
check(ap('nokey'), '(and without the key there)');
const dropbearkey = sh('command -v dropbearkey');
sh(`mv ${dropbearkey} /tmp/dropbearkey.away; rm -f ${SSH_ID} ${SSH_ID}.pub`);
r = update();
check(r.state == 'failed' && job().key === false && job().pw === true && match(r.error, /SSH host key/) && !length(given()),
	'nor does a gateway without a key send the password to it', r.error ?? r.state);
unlink(HOSTKEY);
r = update();
check(r.state == 'done' && job().key === false && length(given()) == 64 && match(readfile(HOSTKEY) ?? '', /^ssh-[a-z0-9-]+ AAAA/),
	'until the old key is forgotten (forget and adopt again): then with the password, as before there were keys', r.error ?? r.state);
check(ap('keys') && !match(readfile('/shared/keys') ?? '', /netui-gateway/), 'and gives the access point no key');
sh(`mv /tmp/dropbearkey.away ${dropbearkey}`);

// Or the access point names its new host keys itself, over the relay (the
// relay works again once the access point makes a certificate of today's).
check(ap('older') && ap('legacy') && ap('rekey'), '(another SSH host key again, on an access point the relay reaches)');
version('0.7.3');
new_login();
r = relayed();
check(r.ok && readfile(HOSTKEY) == ap_hostkeys(), 'host keys the access point names over the relay replace the ones kept', r.error ?? readfile(HOSTKEY));
r = update();
check(r.state == 'done' && length(given()) == 64, 'and the update signs in to them', r.error ?? r.state);

// An answer that is not sealed with the access point's key is nobody's word
// for its host keys, or for having the key.
check(ap('badseal'), "(the access point's answer is sealed with something else than its key)");
unlink(HOSTKEY);
registry();
new_login();
r = relayed();
check(r.ok && !readfile(HOSTKEY) && listed()?.ssh_key === false, 'SSH host keys in an answer without its seal are not kept, nor is it taken to have the key', r.error ?? readfile(HOSTKEY));
check(ap('goodseal'), '(and sealed with its key again)');
new_login();
r = relayed();
check(r.ok && readfile(HOSTKEY) == ap_hostkeys() && listed()?.ssh_key === true, 'with its seal they are', r.error ?? readfile(HOSTKEY));

// An access point that cannot take the key (dropbear is not its SSH server)
// says so: the panel passes it on, and it is asked again at a login only.
check(ap('nosshd'), '(no SSH server runs on the access point)');
new_login();
r = relayed();
check(r.ok && listed()?.ssh_no == 'no ssh' && listed()?.ssh_key === false, 'an access point that cannot take the key says so, and list passes that on',
	r.error ?? sprintf('%J', listed()));
sh('rm -f /var/run/netui/ssh-asked.*');
version('0.7.3');
check(relayed().ok && !length(sh('ls /var/run/netui/ssh-asked.* 2>/dev/null')), 'and it is not asked again over the open session');
check(ap('pw'), '(the SSH server runs again)');
new_login();
r = relayed();
check(r.ok && listed()?.ssh_key === true && listed()?.ssh_no == null, 'at the next login it takes the key', r.error ?? sprintf('%J', listed()));

check(ap('older'), '(the access point runs an older netui-agent again)');
sh(`rm /shared/installed; true`);
writefile('/etc/netui/downloads', `http://${ip}/none`);
r = update();
check(r.state == 'failed' && match(r.error, /could not download netui-agent from http/), 'a download site that does not answer is named', r.error ?? r.state);

printf('\n%s\n', failed ? `${failed} failed` : 'all passed');
exit(failed ? 1 : 0);
