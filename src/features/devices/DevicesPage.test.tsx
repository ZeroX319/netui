import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { resetRouter, router } from '../../../test/fakeRouter';
import { recorded, seedDevices } from '../../../test/fakeReads/devices';
import { seedPackages } from '../../../test/fakeReads/packages';
import { renderApp } from '../../../test/renderApp';
import { applyReviewed } from '../../../test/applyFlow';
import { asAccessPoint } from '../../../test/accessPoint';
import { pick } from '../../../test/dom';
import { wrxFixtures } from '../../../test/fixtures';
import usteerJson from '../../../test/fixtures/ubus/bench-v2/gateway.uci.get.usteer.json';
import type { UciGet } from '../../api/types';
const usteerFixture: UciGet = usteerJson;
import { runServiceHooks } from '../../api/services';
import type { AssocStation } from '../../api/types';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

const calls = (method: string) =>
  router.calls.filter((c) => c.object === 'netui.devices' && c.method === method).map((c) => c.args);

beforeEach(() => {
  resetRouter();
});

describe('Devices', () => {
  it('lists the gateway and an adopted access point with its radios', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp('#/devices');
    const table = await screen.findByRole('table', { name: 'Devices' });
    expect(within(table).getAllByRole('row')[1]!.textContent).toContain('Gateway');
    const row = (await within(table).findByText('Office AP')).closest('tr')!;
    expect(row.textContent).toContain('Xiaomi AX3600');
    expect(row.textContent).toContain('192.168.1.166');
    expect(row.textContent).toContain('25.12.6');
    await waitFor(() => expect(row.textContent).toMatch(/\d+m \d+s|\d+h \d+m/));

    fireEvent.click(row);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    const radios = await within(drawer).findByRole('table', { name: 'Radios' });
    const rows = within(radios).getAllByRole('row').map((r) => r.textContent);
    // As recorded: client WiFi and the mesh share the WiFi 6 radio, the spare radio is off.
    expect(rows).toContainEqual(expect.stringMatching(/^5 GHzWiFi \+ mesh3680 MHz/));
    expect(rows).toContainEqual(expect.stringMatching(/^2\.4 GHzWiFi120 MHz/));
    expect(rows).toContainEqual(expect.stringMatching(/^5 GHzOff/));
  });

  it('names the WAN as this router\'s uplink on a gateway', async () => {
    renderApp('#/devices');
    const table = await screen.findByRole('table', { name: 'Devices' });
    await waitFor(() => expect(within(table).getAllByRole('row')[1]!.textContent).toContain('Internet (WAN)'));
  });

  it('says the internet comes through the LAN on a router used as an access point', async () => {
    asAccessPoint(router);
    renderApp('#/devices');
    const table = await screen.findByRole('table', { name: 'Devices' });
    await waitFor(() => expect(within(table).getAllByRole('row')[1]!.textContent).toContain('Through the LAN'));
    expect(within(table).getAllByRole('row')[1]!.textContent).not.toContain('WAN');
  });

  it('adopts a pending access point and copies the WiFi once it is back online', async () => {
    seedDevices(router, { pending: [recorded.pending] });
    renderApp('#/devices');
    const pending = await screen.findByRole('table', { name: 'Ready to adopt' });
    fireEvent.click(within(pending).getByRole('button', { name: 'Adopt' }));

    const dialog = await screen.findByRole('dialog', { name: 'Adopt Xiaomi AX3600' });
    const name = within(dialog).getByLabelText('Name') as HTMLInputElement;
    expect(name.value).toBe('Xiaomi AX3600 AP');
    fireEvent.input(name, { target: { value: 'Office AP' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Adopt' }));

    await waitFor(() => expect(calls('adopt')).toEqual([{ ip: '192.168.1.2', password: '', name: 'Office AP' }]));
    await waitFor(() => expect(calls('sync')).toEqual([{ mac: recorded.pending.mac }]));
    expect(await screen.findByText(/Office AP is online and broadcasting/)).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Ready to adopt' })).toBeNull();
  });

  it('says how much of a large LAN is still to be checked', async () => {
    router.overrides.push((c) => (c.object === 'netui.devices' && c.method === 'discover' ? { devices: [], unchecked: 182, scanning: true } : undefined));
    renderApp('#/devices');
    expect(await screen.findByText('Checking the LAN: 182 devices to go')).toBeTruthy();
  });

  it('says so when the root password is wrong', async () => {
    seedDevices(router, { pending: [recorded.pending] });
    renderApp('#/devices');
    fireEvent.click(within(await screen.findByRole('table', { name: 'Ready to adopt' })).getByRole('button', { name: 'Adopt' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.input(within(dialog).getByLabelText('Current root password'), { target: { value: 'wrong' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Adopt' }));
    expect(await within(dialog).findByText('Wrong root password for that device.')).toBeTruthy();
  });

  it('copies WiFi, shows the SSH password and forgets a device from its drawer', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });

    fireEvent.click(within(drawer).getByRole('button', { name: /Copy WiFi/ }));
    expect(await within(drawer).findByText(/Copied 2 WiFi networks/)).toBeTruthy();

    fireEvent.click(within(drawer).getByRole('button', { name: 'Show SSH Password' }));
    expect(await within(drawer).findByText('root / ap-root-secret')).toBeTruthy();

    fireEvent.click(within(drawer).getByRole('button', { name: /Forget/ }));
    const forget = await screen.findByRole('dialog', { name: 'Forget Office AP?' });
    expect(await within(forget).findByText('ap-root-secret')).toBeTruthy();
    fireEvent.click(within(forget).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    expect(calls('forget')).toEqual([{ mac: recorded.device.mac }]);
    expect(screen.queryByText('Office AP')).toBeNull();
  });

  it('puts back the settings an access point had before adoption when asked', async () => {
    seedDevices(router, { managed: [recorded.device], backup: true });
    renderApp(`#/devices/${recorded.device.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    fireEvent.click(within(drawer).getByRole('button', { name: /Forget/ }));
    const forget = await screen.findByRole('dialog', { name: 'Forget Office AP?' });
    // Keeping it an access point is the default, with its netui root password shown.
    const keep = await within(forget).findByRole('radio', { name: /Keep it as an access point/ });
    expect((keep as HTMLInputElement).checked).toBe(true);
    expect(within(forget).getByText('ap-root-secret')).toBeTruthy();

    fireEvent.click(within(forget).getByRole('radio', { name: /Put back its settings/ }));
    // As recorded: it took its address from DHCP then, and was no router.
    expect(forget.textContent).toContain('It takes an address from your network again.');
    expect(within(forget).queryByText('ap-root-secret')).toBeNull();
    fireEvent.click(within(forget).getByRole('button', { name: 'Restore and Forget' }));
    await waitFor(() => expect(calls('forget')).toEqual([{ mac: recorded.device.mac, restore: true }]));
  });

  it('only forgets an access point whose older agent kept nothing', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    fireEvent.click(within(await screen.findByRole('complementary', { name: 'Office AP' })).getByRole('button', { name: /Forget/ }));
    const forget = await screen.findByRole('dialog', { name: 'Forget Office AP?' });
    expect(await within(forget).findByText(/It stays an access point/)).toBeTruthy();
    expect(within(forget).queryByRole('radio')).toBeNull();
  });

  it('warns that a router restored with its DHCP server on hands out addresses again', async () => {
    seedDevices(router, { managed: [recorded.device], backup: { saved_at: 1796410595, proto: 'static', address: '192.168.1.1', router: true } });
    renderApp(`#/devices/${recorded.device.mac}`);
    fireEvent.click(within(await screen.findByRole('complementary', { name: 'Office AP' })).getByRole('button', { name: /Forget/ }));
    const forget = await screen.findByRole('dialog', { name: 'Forget Office AP?' });
    fireEvent.click(await within(forget).findByRole('radio', { name: /Put back its settings/ }));
    expect(forget.textContent).toContain('It was a router at 192.168.1.1 and hands out addresses again');
  });

  it('says so when the access point cannot be asked about its saved settings, and asks again', async () => {
    seedDevices(router, { managed: [recorded.device], backup: true });
    const down = (c: { object: string; method: string }) =>
      c.object === 'netui.devices' && (c.method === 'batch' || c.method === 'call') ? { error: 'unreachable' } : undefined;
    renderApp(`#/devices/${recorded.device.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    router.overrides.push(down);
    fireEvent.click(within(drawer).getByRole('button', { name: /Forget/ }));
    const forget = await screen.findByRole('dialog', { name: 'Forget Office AP?' });
    expect(await within(forget).findByText(/Could not ask it whether it kept its settings/)).toBeTruthy();
    expect(within(forget).queryByRole('radio')).toBeNull();
    router.overrides.splice(router.overrides.indexOf(down), 1);
    fireEvent.click(within(forget).getByRole('button', { name: 'Try Again' }));
    expect(await within(forget).findByRole('radio', { name: /Put back its settings/ })).toBeTruthy();
    expect(within(forget).queryByText(/Could not ask/)).toBeNull();
  });

  it('says so when scanning again fails', async () => {
    renderApp('#/devices');
    const button = await screen.findByRole('button', { name: 'Scan Again' });
    router.overrides.push((c) => (c.object === 'netui.devices' && c.method === 'discover' && c.args.rescan ? { error: 'busy' } : undefined));
    fireEvent.click(button);
    expect(await screen.findByText('Could not scan again: busy')).toBeTruthy();
  });

  it('keeps an access point at its address with a reservation', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Keep This Address' }));
    await applyReviewed();
    const added = router.calls.find((c) => c.object === 'uci' && c.method === 'add' && (c.args as { config?: string }).config === 'dhcp');
    expect(added?.args).toMatchObject({ type: 'host', values: { mac: ['8C:DE:F9:B6:F3:24'], name: 'Office-AP', ip: '192.168.1.166' } });
  });

  it('lets a read-only login look at an access point, not act on it', async () => {
    seedDevices(router, { managed: [recorded.device], backup: true });
    renderApp(`#/devices/${recorded.device.mac}`, undefined, { readOnly: true });
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    for (const name of [/Forget/, /Restart/, /Copy WiFi/, 'Show SSH Password'])
      expect((within(drawer).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('checks the LAN again on request', async () => {
    renderApp('#/devices');
    fireEvent.click(await screen.findByRole('button', { name: 'Scan Again' }));
    await waitFor(() => expect(calls('discover')).toContainEqual({ rescan: true }));
  });

  it('can take over an access point another gateway manages', async () => {
    seedDevices(router, { pending: [{ ...recorded.pending, adopted: true }] });
    renderApp('#/devices');
    const pending = await screen.findByRole('table', { name: 'Ready to adopt' });
    expect(within(pending).getByText('Managed by another gateway')).toBeTruthy();
    fireEvent.click(within(pending).getByRole('button', { name: 'Adopt' }));
    const dialog = await screen.findByRole('dialog', { name: 'Adopt Xiaomi AX3600' });
    expect(within(dialog).getByText(/Another gateway manages it/)).toBeTruthy();
  });

  it('copies every WiFi change to the access points after an apply', async () => {
    seedDevices(router, { managed: [recorded.device] });
    expect(await runServiceHooks(['wireless'])).toEqual([]);
    expect(calls('sync')).toEqual([{}]);
    // Other packages leave the access points alone.
    await runServiceHooks(['firewall']);
    expect(calls('sync')).toHaveLength(1);
  });
});

describe('monitored access points', () => {
  const watched = { ...recorded.device, monitor: true, secure: true };

  it('adopts one to monitor only, without a secure connection when asked, and copies nothing to it', async () => {
    seedDevices(router, { pending: [recorded.pending] });
    renderApp('#/devices');
    const pending = await screen.findByRole('table', { name: 'Ready to adopt' });
    fireEvent.click(within(pending).getByRole('button', { name: 'Adopt' }));
    const dialog = await screen.findByRole('dialog', { name: 'Adopt Xiaomi AX3600' });
    expect(within(dialog).queryByLabelText(/Secure connection/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('radio', { name: /Monitor only/ }));
    expect(dialog.textContent).toContain('Its network, WiFi, firewall and root password stay as they are.');
    const secure = within(dialog).getByRole('checkbox', { name: /Secure connection/ }) as HTMLInputElement;
    expect(secure.checked).toBe(true);
    fireEvent.click(secure);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Monitor' }));

    await waitFor(() =>
      expect(calls('adopt')).toEqual([{ ip: '192.168.1.2', password: '', name: 'Xiaomi AX3600 AP', monitor: true, https: false }]),
    );
    expect(await screen.findByText('Xiaomi AX3600 AP is monitored now. Its settings are unchanged.')).toBeTruthy();
    const row = (await screen.findByText('Xiaomi AX3600 AP')).closest('tr')!;
    expect(row.textContent).toContain('Monitored');
    expect(calls('sync')).toEqual([]);
  });

  it('does not monitor an access point another gateway manages', async () => {
    seedDevices(router, { pending: [{ ...recorded.pending, adopted: true }] });
    renderApp('#/devices');
    fireEvent.click(within(await screen.findByRole('table', { name: 'Ready to adopt' })).getByRole('button', { name: 'Adopt' }));
    const dialog = await screen.findByRole('dialog', { name: 'Adopt Xiaomi AX3600' });
    fireEvent.click(within(dialog).getByRole('radio', { name: /Monitor only/ }));
    expect(within(dialog).getByText(/cannot be monitored from here/)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Monitor' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends a secure connection by default', async () => {
    seedDevices(router, { pending: [recorded.pending] });
    renderApp('#/devices');
    fireEvent.click(within(await screen.findByRole('table', { name: 'Ready to adopt' })).getByRole('button', { name: 'Adopt' }));
    const dialog = await screen.findByRole('dialog', { name: 'Adopt Xiaomi AX3600' });
    fireEvent.click(within(dialog).getByRole('radio', { name: /Monitor only/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Monitor' }));
    await waitFor(() => expect(calls('adopt')).toEqual([expect.objectContaining({ monitor: true, https: true })]));
  });

  it('shows its state in the drawer and offers nothing that changes it', async () => {
    seedDevices(router, { managed: [watched] });
    renderApp(`#/devices/${watched.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    expect(within(drawer).getByText(/Monitored only: this router shows its state and changes nothing on it/)).toBeTruthy();
    await waitFor(() => expect(drawer.textContent).toMatch(/Uptime\d+m \d+s|Uptime\d+h \d+m/));
    const radios = await within(drawer).findByRole('table', { name: 'Radios' });
    expect(within(radios).getAllByRole('row').length).toBeGreaterThan(1);
    expect(within(radios).queryByRole('button', { name: /Edit/ })).toBeNull();
    for (const name of [/Restart/, /Copy WiFi/, 'Show SSH Password']) expect(within(drawer).queryByRole('button', { name })).toBeNull();
    expect(within(drawer).queryByText('Firmware', { selector: 'h2,h3' })).toBeNull();
    expect(within(drawer).getByRole('link', { name: 'View Ports' })).toBeTruthy();
    // Nothing that writes was relayed to it.
    expect(router.calls.filter((c) => c.object === 'netui.devices' && c.method === 'call' && !/^(system|iwinfo|network|uci|hostapd|netui\.agent)$/.test(String(c.args.object)))).toEqual([]);
    expect(router.calls.some((c) => c.method === 'call' && c.args.object === 'netui.firmware')).toBe(false);

    fireEvent.click(within(drawer).getByRole('button', { name: /Forget/ }));
    const forget = await screen.findByRole('dialog', { name: 'Forget Office AP?' });
    expect(forget.textContent).toContain('removes its login there, and its own web certificate comes back');
    expect(within(forget).queryByRole('radio')).toBeNull();
    fireEvent.click(within(forget).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(calls('forget')).toEqual([{ mac: watched.mac }]));
    expect(calls('credentials')).toEqual([]);
    expect(calls('call').some((a) => a.object === 'netui.agent' && a.method === 'backup')).toBe(false);
  });

  it('renames it in netui only', async () => {
    seedDevices(router, { managed: [watched] });
    renderApp(`#/devices/${watched.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    expect(within(drawer).getByText("Shown in netui only; its hostname stays.")).toBeTruthy();
  });

  it('is left alone when WiFi changes are copied to access points', async () => {
    seedDevices(router, { managed: [watched] });
    expect(await runServiceHooks(['wireless', 'network'])).toEqual([]);
    expect(calls('sync')).toEqual([{}]);
    // Its networks were not read for a VLAN sync, let alone changed.
    expect(calls('call')).toEqual([]);
  });

  it('shows its ports read-only on the Ports page', async () => {
    seedDevices(router, { managed: [watched] });
    renderApp(`#/settings/ports/${watched.mac}`);
    expect(await screen.findByText(/Office AP is monitored only: its ports are shown as they are/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Carry Them Now/ })).toBeNull();
  });
});

describe('how the gateway reaches an access point', () => {
  const open = async () => {
    renderApp('#/devices');
    const table = await screen.findByRole('table', { name: 'Devices' });
    fireEvent.click((await within(table).findByText('Office AP')).closest('tr')!);
    return screen.findByRole('complementary', { name: 'Office AP' });
  };

  it('says nothing over pinned HTTPS', async () => {
    seedDevices(router, { managed: [{ ...recorded.device, verified: true, secure: true }] });
    const drawer = await open();
    await within(drawer).findByRole('table', { name: 'Radios' });
    expect(within(drawer).queryByText(/not encrypted|cannot prove/)).toBeNull();
  });

  it('points to HTTPS where the access point has none', async () => {
    seedDevices(router, { managed: [{ ...recorded.device, verified: true, secure: false }] });
    expect(await within(await open()).findByText(/The connection to this access point is not encrypted/)).toBeTruthy();
  });

  it('asks for a newer agent where it cannot prove itself', async () => {
    seedDevices(router, { managed: [{ ...recorded.device, verified: false, secure: false }] });
    const drawer = await open();
    expect(await within(drawer).findByText(/older netui-agent, which cannot prove its identity/)).toBeTruthy();
    expect(within(drawer).queryByText(/not encrypted: it has no HTTPS/)).toBeNull();
  });
});

describe('adopted access points elsewhere', () => {
  it('shows them in Topology and keeps them out of the client list', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp('#/topology');
    const node = await screen.findByRole('link', { name: 'Office AP details' });
    expect(node.getAttribute('href')).toContain(`/devices/${recorded.device.mac}`);
    // Its WiFi shows in its lane, next to the link.
    expect(await within(node.closest('section')!).findByText('netui-test')).toBeTruthy();
  });
});

describe('an adopted access point is infrastructure, not a client', () => {
  it('drops its DHCP lease from Client Devices', async () => {
    renderApp('#/clients');
    expect(await screen.findByText('laptop')).toBeTruthy();
  });

  it('once adopted', async () => {
    // Pretend the dev container's "laptop" lease belongs to an adopted AP.
    seedDevices(router, { managed: [{ ...recorded.device, mac: '02:4e:55:00:01:10', name: 'Hall AP' }] });
    renderApp('#/clients');
    await screen.findByRole('table');
    await waitFor(() => expect(screen.queryByText('laptop')).toBeNull());
  });
});

describe('wireless mesh', () => {
  it('shows the uplink and the backhaul radio of a meshed access point', async () => {
    seedDevices(router, { managed: [recorded.device], mesh: true });
    renderApp('#/devices');
    const row = (await within(await screen.findByRole('table', { name: 'Devices' })).findByText('Office AP')).closest('tr')!;
    await waitFor(() => expect(row.textContent).toContain('Wired (lan1), mesh on standby'));
    fireEvent.click(row);
    const radios = await within(await screen.findByRole('complementary', { name: 'Office AP' })).findByRole('table', { name: 'Radios' });
    await waitFor(() => expect(radios.textContent).toContain('WiFi + mesh'));
  });

  it('turns meshing on from the WiFi page: 802.11s on 5 GHz and spanning tree, in one review', async () => {
    resetRouter({ wireless: wrxFixtures('plain').uci.wireless() });
    renderApp('#/settings/wifi');
    const card = (await screen.findByText('Wireless Mesh')).closest('section, div.rounded-lg') as HTMLElement;
    fireEvent.click(within(card).getByRole('switch', { name: 'Enabled' }));
    await applyReviewed();
    expect(router.configs.wireless!.netui_mesh).toMatchObject({ mode: 'mesh', device: 'radio0', encryption: 'sae', network: 'lan' });
    const bridge = Object.values(router.configs.network!).find((x) => x.name === 'br-lan');
    expect(bridge).toMatchObject({ stp: '1', forward_delay: '4' });
  });

  it('offers the full WiFi package when the router has the basic one', async () => {
    resetRouter({ wireless: wrxFixtures('plain').uci.wireless() });
    seedPackages(router, '', { mesh: false });
    renderApp('#/settings/wifi');
    const card = (await screen.findByText('Wireless Mesh')).closest('section, div.rounded-lg') as HTMLElement;
    expect((await within(card).findByText(/Mesh needs the full WiFi package/)).textContent).toMatch(/basic one/);
    fireEvent.click(within(card).getByRole('button', { name: 'Install' }));
    const dialog = await screen.findByRole('dialog', { name: 'Install Full WiFi Package (Mesh)?' });
    expect(dialog.textContent).toMatch(/WiFi restarts once/);
  });
});

describe('copying WiFi after a bridge change', () => {
  it('retries while spanning tree settles, then succeeds', async () => {
    vi.useFakeTimers();
    try {
      seedDevices(router, { managed: [recorded.device] });
      let tries = 0;
      router.overrides.push((c) =>
        c.object === 'netui.devices' && c.method === 'sync' && ++tries === 1
          ? { devices: { [recorded.device.mac]: { error: 'unreachable' } } }
          : undefined,
      );
      const done = runServiceHooks(['wireless', 'network']);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await done).toEqual([]);
      expect(tries).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after half a minute and reports the access points', async () => {
    vi.useFakeTimers();
    try {
      seedDevices(router, { managed: [recorded.device] });
      router.overrides.push((c) =>
        c.object === 'netui.devices' && c.method === 'sync' ? { devices: { [recorded.device.mac]: { error: 'unreachable' } } } : undefined,
      );
      const done = runServiceHooks(['wireless', 'network']);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await done).toEqual(['access points']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('clients on access points', () => {
  // The dev container's "laptop" lease, associated to the AP's 5 GHz WiFi.
  // Station shape as in iwinfo assoclist (see src/model/clients.test.ts).
  const laptop: AssocStation = {
    mac: '02:4E:55:00:01:10',
    signal: -61,
    noise: -105,
    inactive: 200,
    connected_time: 900,
    rx: { rate: 288200, packets: 900, bytes: 120_000 },
    tx: { rate: 576500, packets: 1200, bytes: 4_500_000 },
  };

  it('names the access point a client is on and reconnects it through that device', async () => {
    seedDevices(router, { managed: [recorded.device], stations: [laptop] });
    renderApp('#/clients');
    const row = (await screen.findByText('laptop')).closest('tr')!;
    await waitFor(() => expect(row.textContent).toContain('netui-test · 5 GHz · Ch 36 · Office AP'));

    renderApp('#/clients/02:4e:55:00:01:10');
    const drawer = await screen.findAllByRole('complementary').then((d) => d.at(-1)!);
    const link = await within(drawer).findByRole('link', { name: 'Office AP' });
    expect(link.getAttribute('href')).toBe(`#/devices/${recorded.device.mac}`);
    fireEvent.click(within(drawer).getByRole('button', { name: /Reconnect/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Reconnect/ }));
    await waitFor(() =>
      expect(calls('call')).toContainEqual({
        mac: recorded.device.mac,
        object: 'hostapd.phy1-ap0',
        method: 'del_client',
        args: { addr: '02:4e:55:00:01:10', reason: 5, deauth: true, ban_time: 0 },
      }),
    );
  });

  it('does not offer to reconnect a client on an access point it only monitors', async () => {
    seedDevices(router, { managed: [{ ...recorded.device, monitor: true }], stations: [laptop] });
    renderApp('#/clients/02:4e:55:00:01:10');
    const drawer = await screen.findByRole('complementary');
    expect(await within(drawer).findByText('It is on Office AP, which this router only monitors: reconnect it there.')).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: /Reconnect/ })).toBeNull();
  });

  it('lists the client under its access point in Topology and in the device drawer', async () => {
    seedDevices(router, { managed: [recorded.device], stations: [laptop] });
    renderApp(`#/devices/${recorded.device.mac}`);
    const list = await screen.findByRole('list', { name: 'Clients on this access point' });
    expect(within(list).getByText('laptop')).toBeTruthy();

    renderApp('#/topology');
    const ap = (await screen.findByRole('link', { name: 'Office AP details' })).closest('div.flex-col') as HTMLElement;
    expect(await within(ap).findByRole('link', { name: /laptop/ })).toBeTruthy();
  });
});

describe('per-access-point radio settings', () => {
  it('moves the 2.4 GHz radio to channel 6 on the access point, with rollback and confirm', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit 2.4 GHz radio' }));
    const dialog = await screen.findByRole('dialog', { name: '2.4 GHz radio' });
    await within(dialog).findByLabelText('Channel');
    pick(dialog, 'Channel', '6');
    fireEvent.click(within(dialog).getByRole('button', { name: /Apply/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '2.4 GHz radio' })).toBeNull(), { timeout: 5000 });
    const relayed = calls('call').filter((c) => c.object === 'uci' && c.method !== 'get').map((c) => [c.method, c.args]);
    expect(relayed).toEqual([
      ['set', { config: 'wireless', section: 'radio2', values: { channel: '6' } }],
      ['apply', { rollback: true, timeout: 30 }],
      ['confirm', {}],
    ]);
  });

  it('locks channel and width on the radio that carries the mesh', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit 5 GHz radio' }));
    const dialog = await screen.findByRole('dialog', { name: '5 GHz radio' });
    expect(await within(dialog).findByText(/follow the gateway/)).toBeTruthy();
    expect(((await within(dialog).findByLabelText('Channel')) as HTMLSelectElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText('Transmit power') as HTMLSelectElement).disabled).toBe(false);
  });
});

describe('client steering', () => {
  it('turns on the roaming assistant: usteer thresholds plus BSS transition and 802.11k, then copies it to the APs', async () => {
    resetRouter({ wireless: wrxFixtures('plain').uci.wireless(), usteer: structuredClone(usteerFixture.values) });
    seedDevices(router, { managed: [recorded.device] });
    seedPackages(router, '', { mesh: true });
    renderApp('#/settings/wifi');
    const card = (await screen.findByText('Client Steering')).closest('section, div.rounded-lg') as HTMLElement;
    fireEvent.click(within(card).getByRole('switch', { name: 'Roaming assistant' }));
    pick(card, 'Minimum signal', '-75');
    fireEvent.click(within(card).getByRole('button', { name: 'Apply Changes' }));
    await applyReviewed();
    expect(router.configs.usteer!.cfg01ef5d).toMatchObject({ roam_scan_snr: '-70', roam_trigger_snr: '-75', min_snr: '-75', band_steering_threshold: '5' });
    expect(router.configs.wireless!.default_radio0).toMatchObject({ bss_transition: '1', ieee80211k: '1' });
    await waitFor(() => expect(calls('sync')).toHaveLength(1));
  });

  it('leaves BSS transition off with the basic WiFi package, which cannot start a WiFi with it', async () => {
    resetRouter({ wireless: wrxFixtures('plain').uci.wireless(), usteer: structuredClone(usteerFixture.values) });
    seedPackages(router, '', { mesh: false });
    renderApp('#/settings/wifi');
    const card = (await screen.findByText('Client Steering')).closest('section, div.rounded-lg') as HTMLElement;
    await within(card).findByText(/needs the full WiFi package/);
    fireEvent.click(within(card).getByRole('switch', { name: 'Roaming assistant' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Apply Changes' }));
    await applyReviewed();
    expect(router.configs.usteer!.cfg01ef5d).toMatchObject({ roam_trigger_snr: '-75' });
    expect(router.configs.wireless!.default_radio0!.bss_transition).toBeUndefined();
  });

  it('is hidden when usteer is not installed', async () => {
    resetRouter({ wireless: wrxFixtures('plain').uci.wireless() });
    renderApp('#/settings/wifi');
    await screen.findByText('Radios');
    expect(screen.queryByText('Client Steering')).toBeNull();
  });
});

describe('access point ports in the drawer', () => {
  it('sums up the ports and links to the Ports page', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    expect(await within(drawer).findByText('4 ports · all on LAN')).toBeTruthy();
    expect(within(drawer).getByRole('link', { name: 'Manage Ports' }).getAttribute('href')).toContain(`/settings/ports/${recorded.device.mac}`);
  });
});

describe("the gateway's SSH key on an access point", () => {
  // Its part of the panel loads on demand: here it is there at once, so "says
  // nothing" below is not just "has not loaded yet".
  beforeAll(async () => {
    await import('./SshKey');
  });

  const open = async (device: typeof recorded.device) => {
    seedDevices(router, { managed: [device] });
    renderApp(`#/devices/${device.mac}`);
    return screen.findByRole('complementary', { name: 'Office AP' });
  };

  it('says so when the access point has it', async () => {
    const drawer = await open({ ...recorded.device, ssh_key: true });
    expect(await within(drawer).findByText(/updates netui-agent on it with its own SSH key, also when signing in with a password is off/)).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: 'Show Key' })).toBeNull();
    expect(calls('ssh_key')).toEqual([]);
  });

  it('shows the key to add by hand to one whose older netui-agent cannot take it', async () => {
    // As recorded the access point runs 0.2.0-dev.
    const drawer = await open({ ...recorded.device, ssh_key: false });
    expect(await within(drawer).findByText(/If signing in with a password is off there, add the key by hand/)).toBeTruthy();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Show Key' }));
    const key = (await within(drawer).findByRole('textbox', { name: "This router's SSH key" })) as HTMLTextAreaElement;
    expect(key.value).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} netui-gateway$/);
    expect(key.readOnly).toBe(true);
    expect(drawer.textContent).toContain('/etc/dropbear/authorized_keys on Office AP');
    expect(calls('ssh_key')).toEqual([{ mac: recorded.device.mac }]);
  });

  it('says a current netui-agent gets it by itself', async () => {
    const drawer = await open({ ...recorded.device, agent: '99.0.0-r1', ssh_key: false });
    expect(await within(drawer).findByText(/netui adds it the next time it connects to it/)).toBeTruthy();
  });

  it('says why for one that cannot take it at all, and offers nothing that would not help', async () => {
    const drawer = await open({ ...recorded.device, agent: '99.0.0-r1', ssh_key: false, ssh_no: 'no ssh' });
    expect(await within(drawer).findByText(/It cannot take this router's SSH key: dropbear is not its SSH server/)).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: 'Show Key' })).toBeNull();
  });

  it('sends one adopted by an older netui to adopt again, and still shows the key', async () => {
    const drawer = await open({ ...recorded.device, agent: '99.0.0-r1', ssh_key: false, ssh_no: 'no key' });
    expect(await within(drawer).findByText(/cannot take it over the network: it was adopted by an older netui/)).toBeTruthy();
    expect(drawer.textContent).not.toContain('netui adds it the next time');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Show Key' }));
    const key = (await within(drawer).findByRole('textbox', { name: "This router's SSH key" })) as HTMLTextAreaElement;
    // jsdom has no clipboard, like a page open over plain HTTP: the key is there to select.
    expect(within(drawer).queryByRole('button', { name: /Copy$/ })).toBeNull();
    expect(drawer.textContent).toContain('Click the key to select all of it');
    key.focus();
    expect(key.selectionEnd).toBe(key.value.length);
  });

  it('copies the key where the page may', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      const drawer = await open({ ...recorded.device, ssh_key: false });
      fireEvent.click(await within(drawer).findByRole('button', { name: 'Show Key' }));
      fireEvent.click(await within(drawer).findByRole('button', { name: 'Copy' }));
      await within(drawer).findByRole('button', { name: 'Copied' });
      expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^ssh-ed25519 \S+ netui-gateway$/));
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('says nothing on a gateway without one', async () => {
    const drawer = await open(recorded.device);
    await within(drawer).findByRole('button', { name: 'Show SSH Password' });
    await new Promise((r) => setTimeout(r, 50));
    expect(drawer.textContent).not.toMatch(/SSH key/);
    expect(within(drawer).queryByRole('button', { name: 'Show Key' })).toBeNull();
  });

  it('is not offered to a monitored access point', async () => {
    const drawer = await open({ ...recorded.device, monitor: true, ssh_key: false });
    await within(drawer).findByText(/Monitored only/);
    await new Promise((r) => setTimeout(r, 50));
    expect(within(drawer).queryByRole('button', { name: 'Show Key' })).toBeNull();
  });

  it('is not handed to a read-only login', async () => {
    seedDevices(router, { managed: [{ ...recorded.device, ssh_key: false }] });
    renderApp(`#/devices/${recorded.device.mac}`, undefined, { readOnly: true });
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    expect(((await within(drawer).findByRole('button', { name: 'Show Key' })) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('an older netui-agent', () => {
  // As recorded the access point runs 0.2.0-dev, older than any netui since.
  const banner = () => screen.findByText(/runs an older netui-agent than this router's netui/);

  it('is updated from the Devices page: the gateway installs the newest one', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp('#/devices');
    const note = (await banner()).closest('[role="status"]') as HTMLElement;
    expect(note.textContent).toContain('Office AP runs an older netui-agent');
    // Older than the first one whose certificate newer OpenWrt releases accept.
    expect(note.textContent).toContain('update it before this router’s firmware');
    fireEvent.click(within(note).getByRole('button', { name: 'Update netui-agent' }));
    const dialog = await screen.findByRole('dialog', { name: 'Update netui-agent on Office AP?' });
    expect(dialog.textContent).toContain('over SSH with its own SSH key (or, where it does not have that yet, the root password netui set there)');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(calls('update')).toEqual([{ mac: recorded.device.mac }]));
    expect(await screen.findByText(/Updating netui-agent on Office AP/)).toBeTruthy();
    // Done by the next list: nothing left to say.
    await waitFor(() => expect(screen.queryByText(/older netui-agent|Updating netui-agent/)).toBeNull(), { timeout: 8000 });
  });

  it('says why an update failed and offers it again', async () => {
    seedDevices(router, { managed: [recorded.device], agentUpdate: { error: 'could not reach Office AP over SSH at 192.168.1.166' } });
    renderApp('#/devices');
    const note = (await banner()).closest('[role="status"]') as HTMLElement;
    fireEvent.click(within(note).getByRole('button', { name: 'Update netui-agent' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Update' }));
    expect(await screen.findByText('Office AP: could not reach Office AP over SSH at 192.168.1.166.', undefined, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeTruthy();
  });

  it('leaves a monitored access point to its owner', async () => {
    seedDevices(router, { managed: [{ ...recorded.device, monitor: true }] });
    renderApp('#/devices');
    const note = (await banner()).closest('[role="status"]') as HTMLElement;
    expect(note.textContent).toContain('Office AP is monitored only: update netui-agent on it yourself.');
    expect(within(note).queryByRole('button')).toBeNull();
  });

  it('says nothing when the agents are current, offline, or just updated', async () => {
    seedDevices(router, {
      managed: [
        { ...recorded.device, agent: '99.0.0-r1' },
        { ...recorded.device, mac: '02:00:00:00:00:02', name: 'Hall AP', online: false, agent: undefined },
        { ...recorded.device, mac: '02:00:00:00:00:03', name: 'Attic AP', update: { state: 'done', started: 1, from: '0.2.0', version: '99.0.0-r1' } },
      ],
    });
    renderApp('#/devices');
    await screen.findByText('Attic AP');
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/older netui-agent/)).toBeNull();
  });

  it('is offered in the access point\'s own panel too', async () => {
    seedDevices(router, { managed: [recorded.device] });
    renderApp(`#/devices/${recorded.device.mac}`);
    const drawer = await screen.findByRole('complementary', { name: 'Office AP' });
    expect(await within(drawer).findByRole('button', { name: 'Update netui-agent' })).toBeTruthy();
  });
});
