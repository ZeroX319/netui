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
sh('rm -rf /etc/netui/hostkeys /var/run/netui/update');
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
const HOSTKEY = '/etc/netui/hostkeys/024e55000003';
const given = () => trim(readfile('/shared/installed') ?? '');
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

r = update();
check(r.state == 'done' && r.from == '0.0.1-r1' && r.version == '9.9.9-r1', 'the gateway updates netui-agent on the access point', r.error ?? r.state);
check(length(given()) == 64 && given() == trim(readfile('/shared/package') ?? ''), 'with the package from the download site, as it is there');
check(match(readfile(HOSTKEY) ?? '', /^ssh-[a-z0-9-]+ AAAA/), 'and keeps the SSH host key it met');
r = update();
check(r.state == 'done' && r.from == '9.9.9-r1' && r.version == '9.9.9-r1' && !length(given()),
	'the next update signs in to the same host key, and installs nothing: the site has nothing newer', r.error ?? r.state);
check(ap('older'), '(the access point runs an older netui-agent again)');

check(ap('badsum'), '(the download site has another package than its checksums name)');
r = update();
check(r.state == 'failed' && match(r.error, /checksum/) && !length(given()), 'a package that does not match its checksum is not installed', r.error ?? r.state);
check(ap('goodsum'), '(the download site is right again)');

registry({ root_password: 'not-its-password' });
r = update();
check(r.state == 'failed' && match(r.error, /refused the root password/) && !length(given()), 'a password the access point refuses is said so', r.error ?? r.state);
registry({ monitor: true });
r = update();
check(r.state == 'refused' && match(r.error, /monitored only/), 'a monitored access point is not updated', r.error ?? r.state);
registry({ key: 'another-key-1234567890abcdefghijk' });
r = update();
check(r.state == 'refused' && match(r.error, /did not answer as itself/), 'nor a device that does not prove it is the access point', r.error ?? r.state);
registry();

check(ap('rekey'), '(the access point has another SSH host key)');
r = update();
check(r.state == 'failed' && match(r.error, /SSH host key/) && !length(given()), 'a device with another SSH host key does not get the password', r.error ?? r.state);
unlink(HOSTKEY);
r = update();
check(r.state == 'done' && length(given()) == 64, 'until the old key is forgotten (forget and adopt again)', r.error ?? r.state);
check(ap('older'), '(the access point runs an older netui-agent again)');
sh(`rm /shared/installed; true`);
writefile('/etc/netui/downloads', `http://${ip}/none`);
r = update();
check(r.state == 'failed' && match(r.error, /could not download netui-agent from http/), 'a download site that does not answer is named', r.error ?? r.state);

printf('\n%s\n', failed ? `${failed} failed` : 'all passed');
exit(failed ? 1 : 0);
