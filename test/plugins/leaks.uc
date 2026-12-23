// Nothing a plugin opens outlives its call (test/plugins/run.sh, last, after
// check.uc and relay.uc). rpcd runs for days and keeps every plugin loaded:
// a descriptor, connection or child process left behind once per call adds
// up until something runs out (issue #24: newer ucode frees a ubus connection
// only on disconnect(), so each poll of netui.agent info kept a socket until
// ubusd hit its limit, and logread and LuCI stopped working).
//
// Every method of every netui object is called in rounds, on its paths that
// can run here (refusals included). After each method rpcd must hold no more
// descriptors or child processes than before; across whole passes its memory
// must stop growing; and at the end, rpcd on both sides must hold what it held
// before any test ran (run.sh and ap.sh note that), which covers the one-off
// paths check.uc and relay.uc take (adoption, certificates, agent updates).
// A method nobody listed here fails the test, so a new one gets added.
// Exit status 1 if any check fails.

'use strict';

import { connect } from 'ubus';
import { readfile, writefile, popen, lsdir, unlink, mkdir, access, rename, readlink } from 'fs';

const SRC = ARGV[0] ?? '/src';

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

// --- In the source: no ubus connection left to the collector -----------------
// The cheap check, before anything runs: every connect() is closed with
// disconnect() in the same file, and none is used as a throwaway
// (`connect()?.call(...)`), which has no way to be closed.

const SOURCES = [
	...map(lsdir(`${SRC}/openwrt/files/usr/share/rpcd/ucode`) ?? [], (f) => `${SRC}/openwrt/files/usr/share/rpcd/ucode/${f}`),
	...map(lsdir(`${SRC}/openwrt/files/usr/share/ucode/netui`) ?? [], (f) => `${SRC}/openwrt/files/usr/share/ucode/netui/${f}`),
	...map(lsdir(`${SRC}/openwrt/agent/files/usr/share/rpcd/ucode`) ?? [], (f) => `${SRC}/openwrt/agent/files/usr/share/rpcd/ucode/${f}`),
];
check(length(SOURCES) >= 12, 'the plugin sources are there', length(SOURCES));
for (let path in SOURCES) {
	const code = join('\n', filter(split(readfile(path) ?? '', '\n'), (l) => !match(l, /^\s*\/\//)));
	const name = replace(path, /.*\//, '');
	const opens = length(match(code, /[^a-z_.]connect\(/g) ?? []);
	const closes = length(match(code, /\.disconnect\(\)/g) ?? []);
	check(!match(code, /connect\([^)]*\)\??\./), `${name}: no ubus connection used without a name to close it by`);
	check(closes >= opens, `${name}: every ubus connect() has a disconnect()`, `${opens} connect, ${closes} disconnect`);
}

// --- What rpcd holds ------------------------------------------------------------

const conn = connect(null, 60);

function rpcd_pid() {
	for (let d in lsdir('/proc'))
		if (match(d, /^[0-9]+$/) && match(readfile(`/proc/${d}/status`) ?? '', /^Name:\s+rpcd\n/))
			return +d;
	return null;
}
const pid = rpcd_pid();
check(pid != null, 'rpcd is running');

// ucode keeps each source file it loaded open: a plugin, and a module the
// first time one is require()d (cached after that). One per module, once.
const SOURCE = /\.uc$|^\/usr\/share\/rpcd\/ucode\//;
// rpcd's descriptors other than ucode sources.
function others() {
	return filter(map(lsdir(`/proc/${pid}/fd`) ?? [], (fd) => readlink(`/proc/${pid}/fd/${fd}`) ?? '?'), (t) => !match(t, SOURCE));
}

// Descriptors, child processes (an unreaped one is a zombie) and resident memory in KiB.
function held() {
	let children = 0;
	for (let d in lsdir('/proc'))
		if (match(d, /^[0-9]+$/) && match(readfile(`/proc/${d}/stat`) ?? '', /^[0-9]+ \(.*\) \S+ ([0-9]+) /)?.[1] == `${pid}`)
			children++;
	return {
		fds: length(lsdir(`/proc/${pid}/fd`) ?? []),
		children,
		rss: +(match(readfile(`/proc/${pid}/status`) ?? '', /VmRSS:\s+([0-9]+)/)?.[1] ?? 0),
	};
}

// The access point's side (ap.sh answers through /shared).
const AP_IP = trim(readfile('/shared/ip') ?? '') || null;
function ap(what) {
	unlink('/shared/done');
	writefile('/shared/todo', what);
	for (let i = 0; i < 30 && trim(readfile('/shared/done') ?? '') != what; i++)
		sh('sleep 1');
	return trim(readfile('/shared/done') ?? '') == what;
}
function ap_held() {
	if (!ap('held'))
		return null;
	const f = split(trim(readfile('/shared/held') ?? ''), ' ');
	return { fds: +f[0], children: +f[1], rss: +f[2], others: +f[3] };
}

// --- Every method ------------------------------------------------------------------

const called = {};
function call(object, method, args) {
	called[`${object} ${method}`] = true;
	return conn.call(object, method, args ?? {});
}

const AP = '02:4e:55:00:00:03';
const NOBODY = '02:4e:55:00:00:99';
const KEY = 'k1234567890abcdefghijklmnopqrstuv';
// (Letters and digits only: what netui-agent takes for a nonce.)
const NONCE = 'n0nceForTheLeakTest0123456789';
const AK = '/etc/dropbear/authorized_keys';
const K1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx0Zm9vYmFyYmF6cXV4 leak@test';
const USER = 'netui_leak';
const AGENT_STATE = '/etc/netui-agent/adopted.json';

// This side's netui-agent, as an adopted access point has it (check.uc left it unadopted).
function adopted(more) {
	mkdir('/etc/netui-agent', 0o700);
	writefile(AGENT_STATE, sprintf('%J', { gateway: '02:4e:55:00:00:fe', username: 'netui_leak_gw', ...(more ?? { key: KEY }) }));
}
// The access point as the gateway's registry has it (as relay.uc left it).
function registry() {
	mkdir('/etc/netui', 0o700);
	writefile('/etc/netui/devices.json', sprintf('%J', { devices: { [AP]: {
		mac: AP, name: 'Test AP', ip: AP_IP, password: 'a-long-enough-password', key: KEY, model: 'Example AP',
		root_password: 'ap-root-password',
	} } }));
}
// A background job (firmware, agent update) to end before the next call.
function settle(fn) {
	for (let i = 0; i < 30 && fn(); i++)
		sh('sleep 1');
}
const target = AP_IP ? AP : NOBODY;

// { name, rounds, run }: run() makes the calls of one round.
const PLAN = [];
function plan(name, rounds, run) {
	push(PLAN, { name, rounds, run });
}
// One plan per method without arguments. A function of its own: closures made
// in a loop share its variable (each would call the last method).
function plain(object, method) {
	plan(`${object} ${method}`, 10, () => call(object, method));
}

// netui-agent (both packages put it on a router; here the gateway's container has it too).
plan('netui.agent info', 10, () => call('netui.agent', 'info'));
plan('netui.agent ports', 10, () => { adopted(); call('netui.agent', 'ports'); });
plan('netui.agent bridge', 10, () => call('netui.agent', 'bridge'));
plan('netui.agent backup', 10, () => call('netui.agent', 'backup'));
plan('netui.agent prove', 10, () => { adopted(); call('netui.agent', 'prove', { nonce: NONCE }); });
plan('netui.agent cert', 10, () => { adopted(); call('netui.agent', 'cert', { nonce: NONCE }); });
plan('netui.agent set_key', 10, () => {
	adopted({});
	call('netui.agent', 'set_key', { key: KEY });
	call('netui.agent', 'set_key', { key: KEY });
});
// One the access point's key seals, and one it does not.
const G1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGdhdGV3YXkta2V5LW9uZS1mb3ItdGhlLWNoZWNrcy0x';
const sha = (text) => {
	writefile('/tmp/netui-leaks.hash', text);
	const out = substr(sh('sha256sum </tmp/netui-leaks.hash'), 0, 64);
	unlink('/tmp/netui-leaks.hash');
	return out;
};
const SEALED = sha(`netui-ssh:${KEY}:${sha(`netui-ssh:${KEY}:${NONCE}:${G1}`)}`);
plan('netui.agent ssh_key', 10, () => {
	adopted();
	mkdir('/etc/dropbear', 0o700);
	call('netui.agent', 'ssh_key', { key: G1, nonce: NONCE, tag: SEALED });
	call('netui.agent', 'ssh_key', { key: G1, nonce: NONCE, tag: 'not it' });
});
plan('netui.agent release', 10, () => { adopted(); call('netui.agent', 'release'); });
plan('netui.agent adopt (refused)', 10, () => call('netui.agent', 'adopt', { gateway: 'gw', username: 'BAD NAME', password: 'short' }));
plan('netui.agent adopt_monitor (refused)', 10, () => call('netui.agent', 'adopt_monitor', { gateway: 'gw', username: 'BAD NAME', password: 'short' }));
// Only the refusal: with saved settings it restores them and restarts the router.
plan('netui.agent restore (nothing saved)', 10, () => {
	const moved = access('/etc/netui-agent/before') && rename('/etc/netui-agent/before', '/etc/netui-agent/before.leaks');
	call('netui.agent', 'restore');
	if (moved)
		rename('/etc/netui-agent/before.leaks', '/etc/netui-agent/before');
});

plan('netui.config get', 10, () => {
	for (let c in ['network', 'wireless', 'dhcp', 'firewall', 'system', 'none'])
		call('netui.config', 'get', { config: c });
});

plan('netui.devices list', 10, () => call('netui.devices', 'list'));
plan('netui.devices discover', 5, () => { call('netui.devices', 'discover'); call('netui.devices', 'discover', { rescan: true }); });
plan('netui.devices adopt (refused)', 10, () => call('netui.devices', 'adopt', { ip: 'not an address', password: 'x' }));
if (AP_IP)
	// Over HTTPS to a real rpcd that turns the root password down.
	plan('netui.devices adopt (wrong root password)', 3, () => call('netui.devices', 'adopt', { ip: AP_IP, password: 'not-the-root-password' }));
plan('netui.devices call', AP_IP ? 5 : 10, () => {
	registry();
	for (let m in ['info', 'ports', 'bridge', 'backup'])
		call('netui.devices', 'call', { mac: target, object: 'netui.agent', method: m, args: {} });
	call('netui.devices', 'call', { mac: target, object: 'system', method: 'board', args: {} });
	call('netui.devices', 'call', { mac: target, object: 'file', method: 'exec', args: { command: '/bin/sh' } });
});
plan('netui.devices batch', AP_IP ? 5 : 10, () => {
	registry();
	call('netui.devices', 'batch', { mac: target, calls: [
		{ object: 'netui.agent', method: 'info', args: {} },
		{ object: 'system', method: 'board', args: {} },
		{ object: 'netui.firmware', method: 'status', args: {} },
		{ object: 'netui.packages', method: 'status', args: {} },
	] });
});
plan('netui.devices sync', 3, () => { registry(); call('netui.devices', 'sync', { mac: target }); });
plan('netui.devices rename', 10, () => { registry(); call('netui.devices', 'rename', { mac: target, name: 'Test AP' }); });
plan('netui.devices ssh_key', 10, () => { registry(); call('netui.devices', 'ssh_key', { mac: target }); call('netui.devices', 'ssh_key', { mac: NOBODY }); });
plan('netui.devices credentials', 10, () => { registry(); call('netui.devices', 'credentials', { mac: target }); });
plan('netui.devices update', 3, () => {
	registry();
	call('netui.devices', 'update', { mac: target });
	settle(() => call('netui.devices', 'list')?.devices?.[0]?.update?.state == 'running');
});
// Last of the relays: on the access point it releases the gateway's login, so it is adopted again first.
plan('netui.devices forget', 3, () => {
	registry();
	if (AP_IP)
		ap('adopted');
	call('netui.devices', 'forget', { mac: target });
	call('netui.devices', 'forget', { mac: NOBODY });
});

plan('netui.firmware status', 10, () => call('netui.firmware', 'status'));
// No owut here: the job starts and fails at once.
plan('netui.firmware check', 3, () => {
	call('netui.firmware', 'check');
	settle(() => call('netui.firmware', 'status')?.job?.running);
});
plan('netui.firmware upgrade', 3, () => {
	call('netui.firmware', 'upgrade', { version: 'not a version!' });
	call('netui.firmware', 'upgrade', { version: '99.0.0' });
	settle(() => call('netui.firmware', 'status')?.job?.running);
});

plan('netui.history', 10, () => {
	call('netui.history', 'begin', { packages: ['network', 'firewall'] });
	call('netui.history', 'record', { user: 'leak', page: 'test' });
	const id = call('netui.history', 'list')?.entries?.[0]?.id;
	call('netui.history', 'get', { id: id ?? 1 });
});

plan('netui.packages status', 10, () => call('netui.packages', 'status'));
plan('netui.packages install/remove (refused)', 10, () => {
	call('netui.packages', 'install', { addon: 'netui-leak-none' });
	call('netui.packages', 'remove', { addon: 'netui-leak-none' });
});

for (let m in ['adblock', 'adblock_apply', 'portal', 'portal_apply', 'wan2', 'tunnel', 'clock', 'firewall'])
	plain('netui.services', m);
plan('netui.services portal_auth/deauth', 10, () => {
	call('netui.services', 'portal_auth', { mac: '02:00:00:00:00:01' });
	call('netui.services', 'portal_deauth', { mac: '02:00:00:00:00:01' });
});

plan('netui.speedtest', 10, () => { call('netui.speedtest', 'status'); call('netui.speedtest', 'start'); });

const ak_before = readfile(AK);
plan('netui.ssh', 10, () => {
	mkdir('/etc/dropbear', 0o700);
	call('netui.ssh', 'keys');
	call('netui.ssh', 'set_keys', { keys: [K1] });
	call('netui.ssh', 'set_keys', { keys: ['# not a key'] });
});

for (let m in ['status', 'login', 'up', 'down', 'logout'])
	plain('netui.tailscale', m);
plan('netui.tailscale set', 10, () => call('netui.tailscale', 'set', { routes: ['192.0.2.0/24'], exit_node: false }));

plan('netui.traffic connections', 10, () => call('netui.traffic', 'connections'));
plan('netui.traffic bridge', 10, () => call('netui.traffic', 'bridge'));
plan('netui.traffic switch', 10, () => call('netui.traffic', 'switch'));

plan('netui.users', 5, () => {
	call('netui.users', 'list');
	call('netui.users', 'root');
	call('netui.users', 'add', { username: USER, password: 'leak-test-password-1', role: 'viewer' });
	call('netui.users', 'password', { username: USER, password: 'leak-test-password-2' });
	call('netui.users', 'role', { username: USER, role: 'admin' });
	call('netui.users', 'remove', { username: USER });
	call('netui.users', 'root_password', { password: 'x' });
});
// The real change, once a round: this container's root password (nothing after this signs in as root).
plan('netui.users root_password', 3, () => call('netui.users', 'root_password', { password: 'leak-test-root-password' }));

// Each method alone: a first call may set up what stays (a module, the
// netlink socket); after that, its rounds leave nothing.
function pass(report) {
	for (let p in PLAN) {
		p.run();
		const before = held();
		for (let i = 0; i < p.rounds; i++)
			p.run();
		const after = held();
		if (report) {
			check(after.fds <= before.fds, `${p.name} leaves no descriptor open`, `${before.fds} -> ${after.fds} after ${p.rounds} rounds`);
			check(after.children <= before.children, `${p.name} leaves no child process`, `${before.children} -> ${after.children}`);
		}
	}
	return held();
}

const ap_start = AP_IP ? ap_held() : null;
pass(true);

// --- Every registered method was called -------------------------------------

let seen_objects = 0;
for (let o in conn.list()) {
	if (!match(o, /^netui\./))
		continue;
	const sig = conn.list(o);
	// An array of one signature object, or the signatures by object name.
	const s = type(sig) == 'array' ? sig[0] : (sig?.[o] ?? sig);
	const methods = keys(s ?? {}) ?? [];
	check(length(methods) > 0, `${o} lists its methods`, sprintf('%J', sig));
	for (let m in methods)
		check(called[`${o} ${m}`], `${o} ${m} is in this test`);
	seen_objects++;
}
check(seen_objects == 12, 'every netui object was looked at', seen_objects);

// --- Memory stops growing -------------------------------------------------------
// The first pass allocates what rpcd keeps (plugin state, the allocator's own
// pools); passes after it may not keep adding. A leaked ubus connection per
// call kept rpcd growing by ~1 KiB a call (~900 calls a pass here).

const m1 = pass(false);
const m2 = pass(false);
const m3 = pass(false);
check(m3.rss - m2.rss <= 64, 'rpcd memory stops growing', `${m1.rss} -> ${m2.rss} -> ${m3.rss} KiB after each pass`);

if (ak_before == null) unlink(AK); else writefile(AK, ak_before);

// --- And holds what it held before any test ran -----------------------------------
// run.sh and ap.sh note rpcd's descriptors other than ucode sources once it
// answers (after the calls that open what stays, the netlink socket);
// check.uc and relay.uc ran the one-off paths since.

const start = json(readfile('/var/run/netui-leaks.start') ?? 'null');
const end = others();
check(start != null && length(end) <= start.fds, 'rpcd holds no more descriptors than before every test',
	`${start?.fds} -> ${length(end)}: ${join(', ', sort(end))}`);
check(rpcd_pid() == pid, 'rpcd never restarted');
if (AP_IP) {
	const ap_end = ap_held();
	const ap_first = json(readfile('/shared/held.start') ?? 'null');
	check(ap_first != null && ap_end != null && ap_end.others <= ap_first.others,
		"the access point's rpcd holds no more descriptors than before every test", `${ap_first?.others} -> ${ap_start?.others} -> ${ap_end?.others}; all: ${ap_end?.fds}`);
	check(ap_end != null && ap_end.children <= ap_first?.children, "and no child process", `${ap_first?.children} -> ${ap_end?.children}`);
}

printf('\n%s\n', failed ? `${failed} failed` : 'all passed');
exit(failed ? 1 : 0);
