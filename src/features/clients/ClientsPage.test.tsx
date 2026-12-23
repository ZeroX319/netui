import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { applyReviewed, review } from '../../../test/applyFlow';
import { wireless } from '../../../test/wireless';
import { recorded, seedDevices } from '../../../test/fakeReads/devices';
import { REPEATER, REPEATER_WIFI, TABLET, repeaterOverride } from '../../../test/repeater';
import type { AssocStation } from '../../api/types';
import { UbusError, UbusStatus } from '../../api/ubus';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

const UNNAMED = 'DA:A1:19:00:01:11';

async function openClient(match: string | RegExp) {
  renderApp('#/clients');
  fireEvent.click(await screen.findByText(match));
  return screen.findByRole('complementary');
}

beforeEach(() => {
  resetRouter();
});

describe('Client Devices', () => {
  it('lists leases and LAN host hints, merged by MAC', async () => {
    renderApp('#/clients');
    await screen.findByRole('heading', { name: 'Client Devices' });
    await screen.findByText('laptop');
    // Header, the two leases, and the dev host's bridge seen only in host hints.
    // The router's own MACs and the WAN-side host are left out.
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(4);
    expect(rows.some((r) => r.textContent!.includes('10.231.1.2'))).toBe(false);
    expect(rows.some((r) => r.textContent!.includes('10.231.0.1'))).toBe(false);
  });

  it('re-enables the existing netui rule instead of adding a second one', async () => {
    const drawer = await openClient(UNNAMED.toLowerCase());
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('button', { name: /Block/ }));

    expect((await review()).textContent).toMatch(/firewall/i);
    await applyReviewed();

    // The recording holds a disabled "netui: block phone" rule for this MAC.
    const rules = Object.values(router.configs.firewall!).filter((s) => s['.type'] === 'rule' && s.src_mac);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ '.name': 'cfg0f92bd', src_mac: [UNNAMED], target: 'REJECT' });
    expect(rules[0]!.enabled).toBeUndefined();
    expect(router.writes()).toEqual([
      { object: 'uci', method: 'delete', args: { config: 'firewall', section: 'cfg0f92bd', options: ['enabled'] } },
    ]);
  });

  it('blocks a device with a new firewall rule', async () => {
    const drawer = await openClient('laptop');
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('button', { name: /Block/ }));
    await applyReviewed();

    const rule = Object.values(router.configs.firewall!).find(
      (s) => s['.type'] === 'rule' && String(s.src_mac).toUpperCase() === '02:4E:55:00:01:10',
    );
    expect(rule).toMatchObject({ src: '*', dest: '*', target: 'REJECT' });
    expect(rule!.enabled).toBeUndefined();
  });

  it('gives a device a fixed IP', async () => {
    const drawer = await openClient(UNNAMED.toLowerCase());
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('switch', { name: 'Fixed IP address' }));
    const ip = within(drawer).getByLabelText('IP address') as HTMLInputElement;
    fireEvent.input(ip, { target: { value: '10.231.1.60' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Apply Changes' }));

    await applyReviewed();

    const hosts = Object.values(router.configs.dhcp!).filter((s) => s['.type'] === 'host');
    expect(hosts).toContainEqual(expect.objectContaining({ mac: [UNNAMED], ip: '10.231.1.60' }));
  });

  it('rejects an address already reserved for another device', async () => {
    const drawer = await openClient(UNNAMED.toLowerCase());
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('switch', { name: 'Fixed IP address' }));
    fireEvent.input(within(drawer).getByLabelText('IP address'), { target: { value: '10.231.1.50' } });

    expect((await within(drawer).findByRole('alert')).textContent).toMatch(/reserved/i);
    expect((within(drawer).getByRole('button', { name: 'Apply Changes' }) as HTMLButtonElement).disabled).toBe(true);
    expect(router.writes()).toHaveLength(0);
  });

  it('discarding the review reverts the staged changes', async () => {
    const drawer = await openClient(UNNAMED.toLowerCase());
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('button', { name: /Block/ }));
    fireEvent.click(within(await review()).getByRole('button', { name: 'Discard' }));

    await vi.waitFor(() => expect(router.calls.some((c) => c.method === 'revert')).toBe(true));
    expect(router.calls.some((c) => c.method === 'apply')).toBe(false);
    expect(router.current('firewall')).toEqual(router.configs.firewall);
  });
});

describe('Client Devices: deep links and WiFi actions', () => {
  // Shape as in iwinfo assoclist; see src/model/clients.test.ts.
  const phone: AssocStation = {
    mac: UNNAMED,
    signal: -58,
    noise: -105,
    inactive: 300,
    connected_time: 1800,
    rx: { rate: 433300, packets: 900, bytes: 120_000 },
    tx: { rate: 866700, packets: 1200, bytes: 4_500_000 },
  };

  function withStation() {
    resetRouter({ wireless: wireless() });
    router.overrides.push((c) => {
      if (c.object === 'iwinfo' && c.method === 'devices') return { devices: ['phy0-ap0'] };
      if (c.object === 'iwinfo' && c.method === 'assoclist') return { results: [phone] };
      if (c.object === 'hostapd.phy0-ap0' && c.method === 'del_client') return {};
      return undefined;
    });
  }

  it('opens the drawer for #/clients/<mac>', async () => {
    renderApp(`#/clients/${UNNAMED.toLowerCase()}`);
    const drawer = await screen.findByRole('complementary');
    expect(within(drawer).getByRole('heading', { name: 'netui-client-phone' })).toBeTruthy();
    expect(drawer.textContent).toMatch(/Private address/);
  });

  it('accepts other MAC notations in the link and says when a MAC is unknown', async () => {
    renderApp('#/clients/02-4E-55-00-01-10');
    expect(within(await screen.findByRole('complementary')).getByRole('heading', { name: 'laptop' })).toBeTruthy();
    location.hash = '#/clients/00:11:22:33:44:55';
    expect((await screen.findByRole('status')).textContent).toMatch(/No known client has the MAC address 00:11:22:33:44:55/);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('closing the drawer goes back to the list', async () => {
    renderApp(`#/clients/${UNNAMED.toLowerCase()}`);
    const drawer = await screen.findByRole('complementary');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(location.hash).toBe('#/clients'));
  });

  it('shows WiFi experience and reconnects a station after confirmation', async () => {
    withStation();
    renderApp(`#/clients/${UNNAMED.toLowerCase()}`);
    const drawer = await screen.findByRole('complementary');
    await vi.waitFor(() => expect(drawer.textContent).toMatch(/WiFi experience/));
    expect(drawer.textContent).toMatch(/-58 dBm/);

    fireEvent.click(within(drawer).getByRole('button', { name: 'Reconnect' }));
    const dialog = await screen.findByRole('dialog', { name: /Reconnect netui-client-phone/ });
    expect(router.calls.some((c) => c.method === 'del_client')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reconnect' }));

    await vi.waitFor(() =>
      expect(router.calls.filter((c) => c.method === 'del_client')).toEqual([
        {
          object: 'hostapd.phy0-ap0',
          method: 'del_client',
          args: { addr: UNNAMED.toLowerCase(), reason: 5, deauth: true, ban_time: 0 },
        },
      ]),
    );
    expect(await within(drawer).findByText(/should rejoin/)).toBeTruthy();
    expect(router.writes()).toHaveLength(0);
  });

  it('wakes a wired device on its network bridge, and offers etherwake when it is missing', async () => {
    const drawer = await openClient('laptop');
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Wake' }));
    await within(drawer).findByText(/Wake-up sent/);
    expect(router.calls.filter((c) => c.object === 'file')).toEqual([
      { object: 'file', method: 'exec', args: { command: '/usr/bin/etherwake', params: ['-i', 'br-lan', '02:4e:55:00:01:10'] } },
    ]);

    // Without the package rpcd answers NOT_FOUND (recorded on the DL-WRX36).
    router.overrides.push((c) => (c.object === 'file' ? new UbusError(UbusStatus.NOT_FOUND, 'file', 'exec') : undefined));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Wake' }));
    expect(await within(drawer).findByText(/Wake-on-LAN needs a small add-on/)).toBeTruthy();
    expect(router.writes()).toHaveLength(0);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Install' }));
    expect(await screen.findByRole('dialog', { name: 'Install Wake-on-LAN?' })).toBeTruthy();
  });

  it('filters offline clients', async () => {
    renderApp('#/clients');
    await screen.findByText('laptop');
    fireEvent.click(screen.getByRole('tab', { name: /Offline/ }));
    // The LAN host known from host hints alone, and the leased host the
    // router no longer hears from (a lease outlives a visit by hours).
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/da:a1:19:00:01:11.*\d+h \d+m left/),
      expect.stringMatching(/9a:3d:59:1b:de:92/),
    ]);
    expect(rows.every((r) => /Offline/.test(r.textContent!))).toBe(true);
  });

  it('shows the port a wired client was heard on, and lists the away devices last', async () => {
    renderApp('#/clients');
    const laptop = (await screen.findByText('laptop')).closest('tr')!;
    expect(within(laptop).getByText('Wired · lan1')).toBeTruthy();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toBe(laptop);
    expect(screen.getByText(/1 online · 3 known/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Wired/ }));
    expect(screen.getAllByRole('row').slice(1)).toEqual([laptop]);
  });
});

describe('speed limits', () => {
  const limits = () => Object.values(router.configs.firewall!).filter((s) => s['.type'] === 'netui_limit');

  it('limits a device, adding the firewall include once, and shows it', async () => {
    const drawer = await openClient('laptop');
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.input(await within(drawer).findByLabelText('Download (Mbit/s)'), { target: { value: '10' } });
    fireEvent.input(within(drawer).getByLabelText('Upload (Mbit/s)'), { target: { value: '2' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Apply Limit' }));
    expect((await review()).textContent).toMatch(/New speed limit/);
    await applyReviewed();
    expect(limits()).toEqual([expect.objectContaining({ mac: '02:4E:55:00:01:10', name: 'laptop', download: '10', upload: '2' })]);
    expect(router.configs.firewall!.netui_limits).toMatchObject({ '.type': 'include', type: 'script', path: '/usr/share/netui/limits.sh' });

    // The list re-reads the firewall config after the apply.
    await waitFor(() => {
      const row = within(screen.getByRole('table')).getByText('laptop').closest('tr')!;
      expect(within(row).getByText('Limited')).toBeTruthy();
    });
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Overview' }));
    expect(await within(drawer).findByText('10 Mbit/s down, 2 Mbit/s up')).toBeTruthy();

    // Removing it deletes the section and keeps the include.
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Remove Limit' }));
    await applyReviewed();
    expect(limits()).toEqual([]);
    expect(router.configs.firewall!.netui_limits).toBeTruthy();
  });

  it('refuses a speed that is not a number', async () => {
    const drawer = await openClient('laptop');
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.input(await within(drawer).findByLabelText('Download (Mbit/s)'), { target: { value: 'fast' } });
    expect(within(drawer).getByRole('alert').textContent).toMatch(/Mbit\/s/);
    expect((within(drawer).getByRole('button', { name: 'Apply Limit' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('devices behind an adopted access point', () => {
  const AP = recorded.device;
  const DEVICE = UNNAMED.toLowerCase();
  // The gateway hears the access point and the device on lan3 only.
  const gatewayHears = () =>
    router.overrides.push((c) =>
      c.object === 'netui.traffic' && c.method === 'bridge'
        ? {
            hosts: [
              { mac: AP.mac, port: 'lan3', bridge: 'br-lan', age: 1, wifi: false },
              { mac: DEVICE, port: 'lan3', bridge: 'br-lan', age: 4, wifi: false },
            ],
          }
        : undefined,
    );
  // The bridge read goes out in the same relayed batch as the radios.
  const bridgeSharesBatch = () =>
    router.calls.some(
      (c) =>
        c.object === 'netui.devices' &&
        c.method === 'batch' &&
        ((c.args.calls ?? []) as { method: string }[]).some((x) => x.method === 'bridge') &&
        ((c.args.calls ?? []) as { method: string }[]).some((x) => x.method === 'devices'),
    );

  it("names the access point and its port, from the access point's own table", async () => {
    seedDevices(router, {
      managed: [{ ...AP, agent: '0.5.1-r1' }],
      apBridge: [{ mac: DEVICE, port: 'lan1', bridge: 'br-lan', age: 4, wifi: false }],
    });
    gatewayHears();
    renderApp('#/clients');
    const row = (await screen.findByText(`Wired · ${AP.name} lan1`)).closest('tr')!;
    expect(row.textContent).toMatch(DEVICE);
  });

  it('sends a WiFi station that left the access point away, though the gateway still hears it', async () => {
    seedDevices(router, {
      managed: [{ ...AP, agent: '0.5.1-r1' }],
      apBridge: [{ mac: DEVICE, port: 'phy1-ap0', bridge: 'br-lan', age: 4, wifi: true }],
    });
    gatewayHears();
    renderApp('#/clients');
    await waitFor(() => expect(bridgeSharesBatch()).toBe(true));
    await waitFor(() => expect(screen.getByText(DEVICE).closest('tr')!.textContent).toMatch(/Offline/));
  });

  it('without the table (an older agent), sends a randomized MAC heard only on the access point\'s port away', async () => {
    seedDevices(router, { managed: [AP] });
    gatewayHears();
    renderApp('#/clients');
    await waitFor(() => expect(screen.getByText(DEVICE).closest('tr')!.textContent).toMatch(/Offline/));
  });
});

describe('a repeater that puts the devices behind it under its own MAC (issue #29)', () => {
  function withRepeater() {
    resetRouter({ wireless: wireless() });
    router.overrides.push(repeaterOverride);
  }

  const rowOf = (text: string) => screen.getAllByRole('row').find((r) => r.textContent!.includes(text))!;

  it('lists the repeater once, under its lease, and the device behind it as connected through it', async () => {
    withRepeater();
    renderApp('#/clients');
    await vi.waitFor(() => expect(rowOf('tablet').textContent).toMatch(/Through extender/));
    const ext = rowOf('extender');
    expect(ext.textContent).toMatch(/Repeater/);
    expect(ext.textContent).toMatch(/10\.231\.1\.162/);
    expect(ext.textContent).toMatch(/phy0-ap0|Ch /);
    // Its WiFi MAC has no row of its own, and nothing else is named after the tablet.
    expect(screen.getAllByRole('row').some((r) => r.textContent!.includes(REPEATER_WIFI))).toBe(false);
    expect(screen.getAllByText('tablet')).toHaveLength(1);
  });

  it('says on the device behind it that rules cannot single it out', async () => {
    withRepeater();
    renderApp(`#/clients/${TABLET}`);
    const drawer = await screen.findByRole('complementary');
    await vi.waitFor(() => expect(drawer.textContent).toMatch(/hears this device only through extender/));
    expect(drawer.textContent).toMatch(/Connected/);
  });

  it('reconnects and blocks the repeater by the MAC it is heard under', async () => {
    withRepeater();
    renderApp(`#/clients/${REPEATER}`);
    const drawer = await screen.findByRole('complementary');
    await vi.waitFor(() => expect(drawer.textContent).toMatch(/under its WiFi address 06:00:5e:00:53:62, so blocking, limiting or pausing it applies to all of them/));

    fireEvent.click(within(drawer).getByRole('button', { name: 'Reconnect' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Reconnect extender/ })).getByRole('button', { name: 'Reconnect' }));
    await vi.waitFor(() => expect(router.calls.find((c) => c.method === 'del_client')?.args).toMatchObject({ addr: REPEATER_WIFI }));

    fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await within(drawer).findByRole('button', { name: /Block/ }));
    await applyReviewed();
    const rule = Object.values(router.configs.firewall!).find(
      (s) => s['.type'] === 'rule' && String(s.src_mac).toLowerCase() === REPEATER_WIFI,
    );
    expect(rule).toMatchObject({ target: 'REJECT' });
  });
});
