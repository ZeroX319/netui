import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/preact';
import { RPC_OBJECT_NOT_FOUND, RpcError, TransportError, UbusError, UbusStatus } from '../../api/ubus';
import { resetRouter, router, stageOn } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { type } from '../../../test/dom';
import { applyReviewed, review } from '../../../test/applyFlow';
import { fakeKey } from '../../../test/fakeReads/vpn';
import { createServerOps, fwSection } from '../../model/vpn';
import { createClientOps, parseWgConf, type WgConf } from '../../model/vpnClient';
import tsRec from '../../../test/fixtures/ubus/dl-wrx36/plain/tailscale.status.json';
import tunnelRec from '../../../test/fixtures/ubus/dl-wrx36/plain/netui.services.tunnel.json';
import cloudflaredRec from '../../../test/fixtures/ubus/dl-wrx36/plain/uci.get.cloudflared.json';
import type { UciConfig } from '../../api/types';
import { seedPackages } from '../../../test/fakeReads/packages';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

/** A router that already runs wg0 (internet-only access off: full). */
function withServer() {
  const r = resetRouter();
  const ops = createServerOps(
    { name: 'wg0', port: '51820', cidr: '10.6.0.1/24', dns: '', access: 'full', endpoint: 'vpn.example.net' },
    fakeKey('SERVER-PRIVATE'),
    { network: r.configs.network!, firewall: r.configs.firewall! },
  );
  stageOn(r, ops);
  r.handle('uci', 'apply', {});
  r.calls = [];
  return r;
}

const peers = () => Object.values(router.configs.network!).filter((s) => s['.type'] === 'wireguard_wg0');

describe('VPN', () => {
  beforeEach(() => {
    resetRouter();
  });

  it('shows the empty state without an error when rpcd returns no data for zero instances', async () => {
    renderApp('#/settings/vpn');
    await screen.findByRole('button', { name: /Create VPN Server/ });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Live status unavailable/)).toBeNull();
  });

  it('creates a server: interface, zone, forwardings and wan rule in one review', async () => {
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: /Create VPN Server/ }));
    const drawer = await screen.findByRole('complementary', { name: 'Create VPN Server' });
    expect((within(drawer).getByLabelText('Name') as HTMLInputElement).value).toBe('wg0');
    type(drawer, 'Endpoint', 'vpn.example.net');
    fireEvent.click(within(drawer).getByLabelText(/Internet only/));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Create' }));

    const dialog = await review();
    expect(dialog.textContent).toMatch(/network/i);
    expect(dialog.textContent).toMatch(/firewall/i);
    expect(dialog.textContent).toContain('wireguard');
    await applyReviewed();

    const wg0 = router.configs.network!.wg0!;
    expect(wg0).toMatchObject({ proto: 'wireguard', listen_port: '51820', netui_endpoint: 'vpn.example.net' });
    // The private key is the one the router generated.
    const gen = router.calls.find((c) => c.object === 'luci.wireguard' && c.method === 'generateKeyPair');
    expect(gen).toBeDefined();
    expect(String(wg0.private_key)).toHaveLength(44);
    const fw = router.configs.firewall!;
    expect(fw[fwSection.zone('wg0')]).toMatchObject({ name: 'vpn', network: ['wg0'], input: 'REJECT' });
    expect(fw[fwSection.wan('wg0')]).toMatchObject({ src: 'vpn', dest: 'wan' });
    expect(fw[fwSection.dns('wg0')]).toMatchObject({ dest_port: '53' });
    expect(fw[fwSection.port('wg0')]).toMatchObject({ src: 'wan', proto: 'udp', dest_port: '51820', target: 'ACCEPT' });

    // The page now shows the running server.
    expect(await screen.findByText(/WireGuard VPN Server/)).toBeDefined();
    expect(await screen.findByText('Internet only')).toBeDefined();
  });

  it('adds a client and shows its configuration once, without sending the private key to the router', async () => {
    withServer();
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: /Add Client/ }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Client' });
    expect((within(drawer).getByLabelText('IP address') as HTMLInputElement).value).toBe('10.6.0.2');
    type(drawer, 'Name', 'Phone');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));
    await applyReviewed();

    const modal = await screen.findByRole('dialog', { name: 'Client configuration: Phone' }, { timeout: 4000 });
    const text = within(modal).getByLabelText('Configuration file').textContent ?? '';
    const priv = /PrivateKey = (\S+)/.exec(text)?.[1];
    expect(priv).toHaveLength(44);
    expect(text).toContain('Address = 10.6.0.2/32');
    expect(text).toContain('DNS = 10.6.0.1');
    expect(text).toContain('AllowedIPs = 0.0.0.0/0, ::/0');
    expect(text).toContain('Endpoint = vpn.example.net:51820');
    expect(within(modal).getByRole('img', { name: /WireGuard QR code for Phone/ })).toBeDefined();
    expect(within(modal).getByRole('button', { name: /Download .conf/ })).toBeDefined();

    // The router has the public half only.
    const [peer] = peers();
    expect(peer).toMatchObject({ description: 'Phone', allowed_ips: ['10.6.0.2/32'], route_allowed_ips: '1' });
    expect(peer!.private_key).toBeUndefined();
    expect(text).toContain(`PresharedKey = ${String(peer!.preshared_key)}`);
    for (const c of router.calls.filter((c) => c.object === 'uci')) {
      expect(JSON.stringify(c.args)).not.toContain(priv!);
    }
    // The interface is nudged so netifd loads the new peer.
    expect(router.configs.network!.wg0!.mtu).toBe('1420');

    // Split tunnel limits AllowedIPs to the VPN and home subnets.
    fireEvent.click(within(modal).getByRole('tab', { name: 'Home networks only' }));
    expect(within(modal).getByLabelText('Configuration file').textContent).toMatch(/AllowedIPs = 10\.6\.0\.0\/24, /);

    fireEvent.click(within(modal).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog', { name: /Client configuration/ })).toBeNull();
    expect(await screen.findByText('Phone')).toBeDefined();
  });

  it('drops the keys when the change is discarded', async () => {
    withServer();
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: /Add Client/ }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Client' });
    type(drawer, 'Name', 'Laptop');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));
    fireEvent.click(within(await review()).getByRole('button', { name: 'Discard' }));

    expect(await screen.findByText(/keys were discarded/)).toBeDefined();
    expect(screen.queryByRole('dialog', { name: /Client configuration/ })).toBeNull();
    expect(peers()).toHaveLength(0);
  });

  it('drops the keys when the router rolls back', async () => {
    withServer();
    router.overrides.push((c) => {
      if (c.object !== 'uci' || c.method !== 'confirm') return undefined;
      router.rollBack();
      return new TransportError('Router unreachable');
    });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: /Add Client/ }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Client' });
    type(drawer, 'Name', 'Laptop');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));
    fireEvent.click(within(await review()).getByRole('button', { name: 'Apply Changes' }));
    const done = await screen.findByRole('dialog', { name: 'Changes Not Applied' });
    fireEvent.click(within(done).getByRole('button', { name: 'OK' }));

    expect(await screen.findByText(/keys were discarded/)).toBeDefined();
    expect(screen.queryByRole('dialog', { name: /Client configuration/ })).toBeNull();
    expect(peers()).toHaveLength(0);
  });

  it('removes a client after confirmation', async () => {
    const r = withServer();
    stageOn(r, [
      {
        op: 'add',
        config: 'network',
        type: 'wireguard_wg0',
        values: { description: 'Tablet', public_key: fakeKey('TABLET'), allowed_ips: ['10.6.0.2/32'] },
      },
    ]);
    r.handle('uci', 'apply', {});
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Tablet' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Remove "Tablet"/ })).getByRole('button', { name: 'Remove' }));
    await applyReviewed();
    expect(peers()).toHaveLength(0);
  });

  it('deletes the server with everything netui created for it', async () => {
    withServer();
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const drawer = await screen.findByRole('complementary', { name: 'WireGuard Server wg0' });
    fireEvent.click(within(drawer).getByRole('button', { name: /Delete/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Delete VPN server/ })).getByRole('button', { name: 'Delete' }));
    await applyReviewed();
    expect(router.configs.network!.wg0).toBeUndefined();
    expect(Object.keys(router.configs.firewall!).filter((k) => k.startsWith('netui_wg0'))).toEqual([]);
    expect(await screen.findByRole('button', { name: /Create VPN Server/ })).toBeDefined();
  });
});

describe('VPN Service (the router as a client)', () => {
  beforeEach(() => {
    resetRouter();
  });

  const CONF = `[Interface]\nPrivateKey = ${fakeKey('CLIENT')}\nAddress = 10.66.0.2/32\nDNS = 10.66.0.1\n\n[Peer]\nPublicKey = ${fakeKey('PROVIDER')}\nAllowedIPs = 0.0.0.0/0\nEndpoint = vpn.example.net:51820\n`;
  // An Amnezia app file: obfuscation options in [Interface].
  const AWG_CONF = CONF.replace(
    'DNS = 10.66.0.1',
    'DNS = 10.66.0.1\nJc = 4\nJmin = 40\nJmax = 70\nS1 = 68\nS2 = 149\nH1 = 100-200\nH2 = 300-400\nH3 = 500-600\nH4 = 700-800',
  );

  it('sets up from a pasted provider file and shows it', async () => {
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: 'nonsense' } });
    expect((await within(drawer).findByRole('alert')).textContent).toMatch(/Not a WireGuard/);
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: CONF } });
    await within(drawer).findByText('vpn.example.net:51820');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Set Up' }));
    await applyReviewed();
    expect(router.configs.network!.vpnclient).toMatchObject({ proto: 'wireguard', addresses: ['10.66.0.2/32'], dns: ['10.66.0.1'] });
    expect(router.configs.firewall!.netui_vpnclient_lan).toMatchObject({ src: 'lan', dest: 'vpnclient' });
    expect(await screen.findByText('All devices')).toBeTruthy();
    // The file has no IPv6: it is refused, never sent around the VPN.
    expect(screen.getByText(/Blocked: the VPN carries IPv4 only/)).toBeTruthy();
    expect(router.configs.network!.netui_vpnclient_all6).toMatchObject({ in: 'lan', action: 'unreachable' });
    // The private key only went to the router: never into the page after setup.
    expect(document.body.textContent).not.toContain(fakeKey('CLIENT'));
  });

  it('sets up an AmneziaWG file as proto amneziawg, keeping its obfuscation options', async () => {
    seedPackages(router, '', { amneziawg: true });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: AWG_CONF } });
    await within(drawer).findByText('AmneziaWG (WireGuard with obfuscation)');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Set Up' }));
    await applyReviewed();
    expect(router.configs.network!.vpnclient).toMatchObject({ proto: 'amneziawg', awg_jc: '4', awg_h1: '100-200', awg_s2: '149' });
    expect(router.configs.network!.netui_vpnclient_peer!['.type']).toBe('amneziawg_vpnclient');
    // The card shows the tunnel as before, now with its AmneziaWG live state.
    expect(await screen.findByText('All devices')).toBeTruthy();
  });

  it('says No status, not Connecting, when the AmneziaWG state cannot be read', async () => {
    const conf = parseWgConf(AWG_CONF) as WgConf;
    const r = router;
    stageOn(r, createClientOps(conf, { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: [], sites: [] }, {
      network: r.configs.network!,
      firewall: r.configs.firewall!,
      dhcp: r.configs.dhcp!,
    }));
    r.handle('uci', 'apply', {});
    // The router does not answer AmneziaWG status (its rpcd object is missing).
    r.overrides.push((c) => (c.object === 'luci.amneziawg' ? new RpcError(RPC_OBJECT_NOT_FOUND, 'Object not found') : undefined));
    renderApp('#/settings/vpn');
    expect(await screen.findByText('No status')).toBeTruthy();
    expect(screen.queryByText('Connecting')).toBeNull();
    expect(await screen.findByText(/not answering AmneziaWG status queries/)).toBeTruthy();
  });

  it('reads the state from community builds whose method is getAwgInstances', async () => {
    const conf = parseWgConf(AWG_CONF) as WgConf;
    const r = router;
    stageOn(r, createClientOps(conf, { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: [], sites: [] }, {
      network: r.configs.network!,
      firewall: r.configs.firewall!,
      dhcp: r.configs.dhcp!,
    }));
    r.handle('uci', 'apply', {});
    // The 2Grey/Asofwar ports: the object is there, the official method is not.
    r.overrides.push((c) =>
      c.object === 'luci.amneziawg' && c.method === 'getWgInstances'
        ? new UbusError(UbusStatus.METHOD_NOT_FOUND, c.object, c.method)
        : undefined,
    );
    renderApp('#/settings/vpn');
    // The fake's peers have never handshaked: read, so Connecting, not No status.
    expect(await screen.findByText('Connecting')).toBeTruthy();
    expect(screen.queryByText('No status')).toBeNull();
  });

  it('asks for the AmneziaWG package before setting up its file', async () => {
    seedPackages(router, '', { amneziawg: false });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: AWG_CONF } });
    expect(await within(drawer).findByText(/This file uses AmneziaWG/)).toBeTruthy();
    expect(within(drawer).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect((within(drawer).getByRole('button', { name: 'Set Up' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('asks for the WireGuard package before setting up a plain file when only AmneziaWG is installed', async () => {
    router.overrides.push((c) => (c.object === 'luci.wireguard' ? new RpcError(RPC_OBJECT_NOT_FOUND, 'Object not found') : undefined));
    seedPackages(router, '', { wireguard: false, amneziawg: true });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: CONF } });
    expect(await within(drawer).findByText(/This file uses WireGuard/)).toBeTruthy();
    expect(within(drawer).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect((within(drawer).getByRole('button', { name: 'Set Up' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('warns when an existing WireGuard tunnel’s package is gone', async () => {
    const r = router;
    stageOn(r, createClientOps(parseWgConf(CONF) as WgConf, { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: [], sites: [] }, {
      network: r.configs.network!,
      firewall: r.configs.firewall!,
      dhcp: r.configs.dhcp!,
    }));
    r.handle('uci', 'apply', {});
    r.overrides.push((c) => (c.object === 'luci.wireguard' ? new RpcError(RPC_OBJECT_NOT_FOUND, 'Object not found') : undefined));
    seedPackages(r, '', { wireguard: false, amneziawg: true });
    renderApp('#/settings/vpn');
    expect(await screen.findByText(/This tunnel uses WireGuard, but its package is no longer installed/)).toBeTruthy();
    expect(await screen.findByText('No status')).toBeTruthy();
  });

  it('says what it can do before it is set up', async () => {
    renderApp('#/settings/vpn');
    await screen.findByRole('button', { name: 'Set Up' });
    expect(document.body.textContent).toMatch(/block their internet if the VPN goes down/);
    expect(document.body.textContent).toMatch(/skip the VPN/);
  });

  it('sends only chosen sites through the VPN', async () => {
    seedPackages(router, '', { dnsfull: true });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: CONF } });
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Chosen sites' }));
    expect(within(drawer).queryByLabelText('Skip the VPN for')).toBeNull();
    expect((within(drawer).getByRole('button', { name: 'Set Up' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.input(within(drawer).getByLabelText('Use the VPN for'), { target: { value: 'video.example.org\n203.0.113.0/24' } });
    expect(within(drawer).getByText(/so they may not load while the VPN is down/)).toBeTruthy();
    // The kill switch covers the chosen sites only, not the devices' internet.
    const kill = within(drawer).getByRole('switch', { name: /Block the chosen sites if the VPN is down/ });
    expect(within(drawer).queryByText(/lose internet access/)).toBeNull();
    fireEvent.click(kill);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Set Up' }));
    await applyReviewed();
    expect(router.configs.network!.netui_vpnclient_site0).toMatchObject({ dest: '203.0.113.0/24', lookup: '1051' });
    expect(router.configs.dhcp!.netui_vpnclient_sites).toMatchObject({ domain: ['video.example.org'] });
    expect(await screen.findByText('All devices, for the chosen sites')).toBeTruthy();
    expect(screen.getByText('203.0.113.0/24, video.example.org')).toBeTruthy();
    expect(screen.getByText('The chosen sites and addresses are blocked; everything else works as usual')).toBeTruthy();
    expect(screen.queryByText('Their internet is blocked')).toBeNull();
  });

  it('lets sites and addresses skip the VPN, asking for the full DNS package for sites', async () => {
    seedPackages(router, '', { dnsfull: false });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: CONF } });
    const list = within(drawer).getByLabelText('Skip the VPN for');
    fireEvent.input(list, { target: { value: 'nope' } });
    expect((await within(drawer).findByRole('alert')).textContent).toMatch(/"nope" is not/);
    expect((within(drawer).getByRole('button', { name: 'Set Up' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.input(list, { target: { value: 'bank.example.com\n203.0.113.0/24' } });
    expect(await within(drawer).findByText(/Sites need the full DNS package/)).toBeTruthy();
    expect(within(drawer).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect((within(drawer).getByRole('button', { name: 'Set Up' }) as HTMLButtonElement).disabled).toBe(true);

    // Addresses alone need nothing more.
    fireEvent.input(list, { target: { value: '203.0.113.0/24' } });
    fireEvent.click(within(drawer).getByRole('switch', { name: /Block the internet/ }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Set Up' }));
    await applyReviewed();
    expect(router.configs.network!.netui_vpnclient_skip0).toMatchObject({ dest: '203.0.113.0/24', lookup: 'main' });
    expect(router.configs.firewall!.netui_vpnclient_pass).toMatchObject({ dest_ip: ['203.0.113.0/24'], target: 'ACCEPT' });
    expect(await screen.findByText('203.0.113.0/24')).toBeTruthy();
    expect(screen.getByText('Their internet is blocked')).toBeTruthy();
  });

  it('warns on the card when listed sites are ignored for want of the full DNS package', async () => {
    const conf = parseWgConf(CONF) as WgConf;
    const r = router;
    stageOn(r, createClientOps(conf, { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: ['bank.example.com', '203.0.113.0/24'], sites: [] }, {
      network: r.configs.network!,
      firewall: r.configs.firewall!,
      dhcp: r.configs.dhcp!,
    }));
    r.handle('uci', 'apply', {});
    seedPackages(r, '', { dnsfull: false });
    const view = renderApp('#/settings/vpn');
    expect((await screen.findByText(/sites in the list go through the VPN/)).closest('[role=status]')).toBeTruthy();
    view.unmount();
    seedPackages(r, '', { dnsfull: true });
    renderApp('#/settings/vpn');
    await screen.findByText(/bank\.example\.com/);
    expect(screen.queryByText(/sites in the list go through the VPN/)).toBeNull();
  });

  it('writes sites for dnsmasq once the full DNS package is there', async () => {
    seedPackages(router, '', { dnsfull: true });
    renderApp('#/settings/vpn');
    fireEvent.click(await screen.findByRole('button', { name: 'Set Up' }));
    const drawer = await screen.findByRole('complementary');
    fireEvent.input(within(drawer).getByLabelText('Configuration'), { target: { value: CONF } });
    fireEvent.input(within(drawer).getByLabelText('Skip the VPN for'), { target: { value: 'https://bank.example.com/login' } });
    expect(within(drawer).queryByText(/full DNS package/)).toBeNull();
    expect(within(drawer).getByText(/use the router for DNS/)).toBeTruthy();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Set Up' }));
    await applyReviewed();
    expect(router.configs.dhcp!.netui_vpnclient_skip).toMatchObject({ domain: ['bank.example.com'] });
    expect(await screen.findByText('bank.example.com')).toBeTruthy();
  });
});

describe('Tailscale', () => {
  beforeEach(() => {
    resetRouter();
  });

  it('connects: sets up the zone through an apply, signs in, then links to the sign-in page', async () => {
    let signingIn = false;
    router.overrides.push((c) => {
      if (c.object !== 'netui.tailscale') return undefined;
      if (c.method === 'login') return (signingIn = true), { result: true };
      return { installed: true, status: signingIn ? tsRec.authUrl : tsRec.needsLogin, prefs: tsRec.prefs, loggingIn: signingIn };
    });
    renderApp('#/settings/vpn');
    const card = (await screen.findByRole('heading', { name: /^Tailscale/ })).closest('section')!;
    fireEvent.click(await within(card).findByRole('button', { name: 'Connect' }));
    await applyReviewed();
    expect(router.configs.network!.tailscale).toMatchObject({ proto: 'none', device: 'tailscale0' });
    expect(router.configs.firewall!.netui_tailscale_zone).toMatchObject({ name: 'tailscale' });
    const link = await within(card).findByRole('link', { name: 'Sign in to Tailscale' }, { timeout: 8000 });
    expect(link.getAttribute('href')).toBe(tsRec.authUrl.AuthURL);
    expect(router.calls.filter((c) => c.object === 'netui.tailscale' && c.method === 'login')).toHaveLength(1);
  });

  it('offers the add-on when it is not installed', async () => {
    router.overrides.push((c) => (c.object === 'netui.tailscale' ? { installed: false } : undefined));
    renderApp('#/settings/vpn');
    const card = (await screen.findByRole('heading', { name: /^Tailscale/ })).closest('section')!;
    expect(await within(card).findByText(/Needs about 26 MB of storage/)).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Connect' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Remove Them' })).toBeNull();
  });

  it('removes the firewall settings an uninstalled Tailscale left behind', async () => {
    const r = resetRouter();
    const sec = (name: string, type: string, v: Record<string, string | string[]>) =>
      ({ '.anonymous': false, '.index': 99, '.name': name, '.type': type, ...v });
    r.configs.network!.tailscale = sec('tailscale', 'interface', { proto: 'none', device: 'tailscale0' });
    r.configs.firewall!.netui_tailscale_zone = sec('netui_tailscale_zone', 'zone', { name: 'tailscale', network: ['tailscale'], input: 'ACCEPT', masq: '1' });
    r.configs.firewall!.netui_tailscale_out = sec('netui_tailscale_out', 'forwarding', { src: 'lan', dest: 'tailscale' });
    r.overrides.push((c) => (c.object === 'netui.tailscale' ? { installed: false } : undefined));
    renderApp('#/settings/vpn');
    const card = (await screen.findByRole('heading', { name: /^Tailscale/ })).closest('section')!;
    fireEvent.click(await within(card).findByRole('button', { name: 'Remove Them' }));
    await applyReviewed();
    expect(r.configs.network!.tailscale).toBeUndefined();
    expect(r.configs.firewall!.netui_tailscale_zone).toBeUndefined();
    expect(r.configs.firewall!.netui_tailscale_out).toBeUndefined();
  });
});

describe('Cloudflare Tunnel', () => {
  const TOKEN = btoa(JSON.stringify({ a: '0123456789abcdef0123456789abcdef', t: tunnelRec.connected.tunnel, s: 'c2VjcmV0LXNlY3JldA==' }));

  /** Live state follows the committed UCI, as the package's reload trigger makes it. */
  function withCloudflared() {
    const r = resetRouter();
    r.configs.cloudflared = structuredClone(cloudflaredRec.values) as unknown as UciConfig;
    r.overrides.push((c) => {
      if (c.object !== 'netui.services' || c.method !== 'tunnel') return undefined;
      const s = r.configs.cloudflared?.config;
      if (!s?.token) return tunnelRec.notSetUp;
      return s.enabled === '1' ? tunnelRec.connected : tunnelRec.off;
    });
    return r;
  }
  const card = async () => (await screen.findByRole('heading', { name: /^Cloudflare Tunnel/ })).closest('section')!;

  it('sets up from a pasted install command, with the token hidden in the review', async () => {
    withCloudflared();
    renderApp('#/settings/vpn');
    const c = await card();
    await within(c).findByLabelText('Tunnel token');
    type(c, 'Tunnel token', `sudo cloudflared service install ${TOKEN}`);
    expect(await within(c).findByText(tunnelRec.connected.tunnel)).toBeTruthy();
    fireEvent.click(within(c).getByRole('button', { name: 'Connect' }));
    const dialog = await review();
    expect(dialog.textContent).not.toContain(TOKEN);
    expect(dialog.textContent).toContain('••••••••');
    await applyReviewed();
    expect(router.configs.cloudflared!.config).toMatchObject({ enabled: '1', token: TOKEN });
    expect(await within(c).findByText('Connected', {}, { timeout: 4000 })).toBeTruthy();
    expect(within(c).getByText('ord02, ord06, ord08, ord11')).toBeTruthy();
  });

  it('does not stage something that is not a token', async () => {
    withCloudflared();
    renderApp('#/settings/vpn');
    const c = await card();
    await within(c).findByLabelText('Tunnel token');
    type(c, 'Tunnel token', 'hello there');
    fireEvent.click(within(c).getByRole('button', { name: 'Connect' }));
    expect(await within(c).findByText(/This is not a tunnel token/)).toBeTruthy();
    expect(router.writes()).toHaveLength(0);
  });

  it('turns off and removes through applies', async () => {
    const r = withCloudflared();
    stageOn(r, [{ op: 'set', config: 'cloudflared', section: 'config', values: { enabled: '1', token: TOKEN } }]);
    r.handle('uci', 'apply', {});
    renderApp('#/settings/vpn');
    const c = await card();
    fireEvent.click(await within(c).findByRole('button', { name: 'Turn Off' }));
    await applyReviewed();
    expect(router.configs.cloudflared!.config!.enabled).toBe('0');
    fireEvent.click(await within(c).findByRole('button', { name: 'Turn On' }));
    await applyReviewed();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    fireEvent.click(await within(c).findByRole('button', { name: 'Remove' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Remove the tunnel/ })).getByRole('button', { name: 'Remove' }));
    await applyReviewed();
    expect(router.configs.cloudflared!.config).toMatchObject({ enabled: '0' });
    expect(router.configs.cloudflared!.config!.token).toBeUndefined();
  });

  it('explains a rejected token', async () => {
    resetRouter();
    router.overrides.push((c) => (c.object === 'netui.services' && c.method === 'tunnel' ? tunnelRec.rejected : undefined));
    renderApp('#/settings/vpn');
    const c = await card();
    expect(await within(c).findByText(/did not accept the token/)).toBeTruthy();
    expect(within(c).getByText('Not working')).toBeTruthy();
  });

  it('shows read-only users the state without actions', async () => {
    resetRouter();
    router.overrides.push((c) => (c.object === 'netui.services' && c.method === 'tunnel' ? tunnelRec.connected : undefined));
    renderApp('#/settings/vpn', undefined, { readOnly: true });
    const c = await card();
    expect(await within(c).findByText('Connected')).toBeTruthy();
    expect(within(c).queryByRole('button')).toBeNull();
  });

  it('offers the add-on when it is not installed', async () => {
    resetRouter();
    router.overrides.push((c) => (c.object === 'netui.services' && c.method === 'tunnel' ? { installed: false } : undefined));
    renderApp('#/settings/vpn');
    const c = await card();
    expect(await within(c).findByText(/Needs about 25 MB of storage/)).toBeTruthy();
    expect(within(c).getByRole('button', { name: 'Install' })).toBeTruthy();
  });
});

describe('without WireGuard', () => {
  it('offers only Install for the VPN server and the VPN service', async () => {
    resetRouter();
    // uhttpd's answer when the luci.wireguard object does not exist.
    router.overrides.push((c) => (c.object === 'luci.wireguard' ? new RpcError(RPC_OBJECT_NOT_FOUND, 'Object not found') : undefined));
    renderApp('#/settings/vpn');
    const server = (await screen.findByRole('heading', { name: /^WireGuard VPN Server\s*Not installed/ })).closest('div') as HTMLElement;
    expect(within(server).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect(within(server).queryByRole('button', { name: /Create VPN Server/ })).toBeNull();

    const service = (await screen.findByRole('heading', { name: /^VPN Service\s*Not installed/ })).closest('section') as HTMLElement;
    expect(within(service).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect(within(service).queryByRole('button', { name: 'Set Up' })).toBeNull();
    // Not installed is no error (a 24.10 router showed "Live status unavailable: JSON-RPC -32000").
    expect(screen.queryByText(/Live status unavailable/)).toBeNull();
  });
});

