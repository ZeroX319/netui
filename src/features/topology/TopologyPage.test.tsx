import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { wireless } from '../../../test/wireless';
import { asAccessPoint } from '../../../test/accessPoint';
import { wrxFixtures } from '../../../test/fixtures';
import { repeaterOverride } from '../../../test/repeater';
import { wirePath } from './TopologyPage';
import type { UciConfig, UciGet } from '../../api/types';
import mwan3Recorded from '../../../test/fixtures/ubus/bench-v2/gateway.uci.get.mwan3.json';
import wdrBoard from '../../../test/fixtures/ubus/ap/tl-wdr4300/board.json';
import wdrNetwork from '../../../test/fixtures/ubus/ap/tl-wdr4300/uci.get.network.json';
import wdrDevices from '../../../test/fixtures/ubus/ap/tl-wdr4300/network.device.status.json';
import wdrSwitch from '../../../test/fixtures/ubus/ap/tl-wdr4300/netui.traffic.switch.json';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

beforeEach(() => {
  localStorage.clear();
  // Dev container plus the synthetic two-radio wireless config.
  resetRouter({ wireless: wireless() });
});

async function openTopology() {
  renderApp('#/topology');
  await screen.findByRole('heading', { name: 'Topology' });
  return screen.getByRole('main');
}

describe('Topology', () => {
  it('draws internet, gateway, ports and both radios', async () => {
    const main = await openTopology();
    await within(main).findByText('Online');
    const ports = await within(main).findByLabelText('Ports');
    expect(within(ports).getAllByRole('link').length).toBeGreaterThan(0);
    await within(main).findByRole('link', { name: '2.4 GHz radio settings' });
    expect(within(main).getByRole('link', { name: '5 GHz radio settings' })).toBeTruthy();
    expect(within(main).getAllByText('Home').length).toBe(2);
    // This router has no port named like the one the laptop was heard on:
    // listed after the ports, naming that port, with its address.
    const other = await within(main).findByRole('region', { name: /wired devices$/i });
    const laptop = within(other).getByRole('link', { name: /laptop/ });
    expect(laptop.textContent).toMatch(/lan1/);
    expect(laptop.textContent).toMatch(/\d+\.\d+\.\d+\.\d+/);
  });

  it('hangs a wired device under the port it is plugged into, and lists ports without a link on one line', async () => {
    const wrx = wrxFixtures('plain');
    resetRouter({ wireless: wireless(), network: wrx.uci.network() });
    router.live.deviceStatus = wrx.deviceStatus;
    router.live.board = wrx.board;
    const main = await openTopology();
    // Recorded on the DL-WRX36: only lan1 has a link; the laptop was heard there.
    const lan1 = await within(main).findByRole('region', { name: 'Port lan1' });
    const laptop = await within(lan1).findByRole('link', { name: /laptop/ });
    expect(laptop.textContent).not.toMatch(/lan1/);
    expect(within(main).getByText('Not plugged in: WAN, lan2, lan3, lan4')).toBeTruthy();
    expect(within(main).queryByRole('region', { name: /wired devices$/i })).toBeNull();
  });

  it('links wired clients to their client page', async () => {
    const main = await openTopology();
    fireEvent.click(await within(main).findByRole('link', { name: /laptop/ }));
    await waitFor(() => expect(location.hash).toBe('#/clients/02:4e:55:00:01:10'));
  });

  it('links ports to port settings and radios to WiFi settings', async () => {
    const main = await openTopology();
    const ports = await within(main).findByLabelText('Ports');
    fireEvent.click(within(ports).getAllByRole('link')[0]!);
    await waitFor(() => expect(location.hash).toBe('#/settings/ports'));

    location.hash = '#/topology';
    fireEvent.click(await screen.findByRole('link', { name: '5 GHz radio settings' }));
    await waitFor(() => expect(location.hash).toBe('#/settings/wifi'));
  });

  it('gives a radio with nothing on it no column, only a line on the gateway', async () => {
    const off = wireless();
    off.radio0!.disabled = '1';
    resetRouter({ wireless: off });
    const main = await openTopology();
    const gateway = await within(main).findByRole('link', { name: 'Gateway dashboard' });
    await within(gateway).findByText('Radio not in use: 2.4 GHz');
    expect(within(main).getByRole('link', { name: '5 GHz radio settings' })).toBeTruthy();
    expect(within(main).queryByRole('link', { name: '2.4 GHz radio settings' })).toBeNull();
    expect(main.querySelector('[data-node="radio:radio0"]')).toBeNull();
  });

  it('names every radio on the gateway when none is in use', async () => {
    const off = wireless();
    off.radio0!.disabled = '1';
    off.radio1!.disabled = '1';
    resetRouter({ wireless: off });
    const main = await openTopology();
    await within(main).findByText('Radios not in use: 2.4 GHz, 5 GHz');
    expect(within(main).queryByRole('link', { name: /radio settings$/ })).toBeNull();
    // The other branches are still there.
    expect(main.querySelector('[data-node="wired"]')).toBeTruthy();
  });

  it('shows an access point online through the LAN although its WAN port has no cable', async () => {
    asAccessPoint(router);
    const main = await openTopology();
    const internet = await within(main).findByRole('link', { name: 'Internet settings' });
    await within(internet).findByText('Through the LAN · 192.168.1.174 via 192.168.1.1');
    expect(within(internet).getByText('Online')).toBeTruthy();
  });

  it('draws links top down on a wide screen, and as elbows down the left edge on a phone', () => {
    // Top down: a short drop, then an S from the gateway into a branch.
    expect(wirePath({ x: 500, y: 100 }, { x: 200, y: 200 }, true)).toBe('M500,100V112C500,156 200,156 200,200');
    // On a phone: straight down, a rounded corner, then across into the node.
    expect(wirePath({ x: 28, y: 100 }, { x: 70, y: 300 }, false)).toBe('M28,100V286Q28,300 42,300H70');
    // One right above the other: straight.
    expect(wirePath({ x: 28, y: 40 }, { x: 28, y: 120 }, true)).toBe('M28,40V120');
  });

  it('draws each way out to the internet, WAN1 and WAN2, joining into the gateway', async () => {
    const mwan3 = structuredClone((mwan3Recorded as UciGet).values) as UciConfig;
    mwan3.wanb!.enabled = '1';
    router.configs.mwan3 = mwan3;
    router.configs.network!.wanb = { '.name': 'wanb', '.type': 'interface', '.anonymous': false, '.index': 99, proto: 'dhcp', device: 'lan4' } as never;
    const main = await openTopology();
    const wan1 = await within(main).findByRole('link', { name: 'Internet settings' });
    expect(within(wan1).getByText('WAN1')).toBeTruthy();
    const wan2 = await within(main).findByRole('link', { name: 'Multi-WAN settings' });
    expect(within(wan2).getByText('WAN2')).toBeTruthy();
    // Both have a node the links are drawn from.
    expect(main.querySelector('[data-node="internet"]')).toBeTruthy();
    expect(main.querySelector('[data-node="wan2"]')).toBeTruthy();
  });
});

// Issue #28: a gateway with an older switch chip (an Archer A7 there; the
// TL-WDR4300 recorded here has the same layout, see model/ports.test.ts).
describe('Topology on a router with an older switch chip', () => {
  it('shows the ports on the case, with the device under the port the chip learned it on', async () => {
    const network = structuredClone(wdrNetwork.values) as unknown as UciConfig;
    network.cfg030f15!.ports = ['eth0.1'];
    network.lan!.proto = 'static';
    network.lan!.ipaddr = '192.168.1.1/24';
    network.wan = { '.type': 'interface', '.name': 'wan', '.anonymous': false, '.index': 20, device: 'eth0.2', proto: 'dhcp' };
    resetRouter({ wireless: wireless(), network });
    router.live.board = () => structuredClone(wdrBoard);
    router.live.deviceStatus = () => structuredClone(wdrDevices);
    const laptop = '02:4e:55:00:01:10';
    router.overrides.push((c) => {
      if (c.object !== 'netui.traffic') return undefined;
      if (c.method === 'switch') return { ...structuredClone(wdrSwitch), hosts: [...wdrSwitch.hosts, { mac: laptop, port: 0 }, { mac: laptop, port: 3 }] };
      if (c.method === 'bridge') return { hosts: [{ mac: laptop, port: 'eth0.1', bridge: 'br-lan', age: 2, wifi: false }] };
      return undefined;
    });
    const main = await openTopology();
    // Port 3 of the chip is lan2 on the case; it has no link in the recording
    // but the laptop was learned there (the chip's table outlives the link by
    // up to 300 s; netui trusts the link: on a port without one nothing is).
    const lan1 = await within(main).findByRole('region', { name: 'Port lan1' });
    expect(within(main).queryByRole('region', { name: 'Port eth0' })).toBeNull();
    expect(within(main).queryByRole('region', { name: 'Port eth0.1' })).toBeNull();
    expect(within(main).queryByRole('region', { name: 'Port eth0.2' })).toBeNull();
    expect(within(main).getByRole('region', { name: 'Port WAN' })).toBeTruthy();
    expect(within(lan1).queryByRole('link', { name: /laptop/ })).toBeNull();
    expect(within(main).getByText('Not plugged in: lan2, lan3, lan4')).toBeTruthy();
  });

  it('hangs a device under a linked front port', async () => {
    const network = structuredClone(wdrNetwork.values) as unknown as UciConfig;
    network.cfg030f15!.ports = ['eth0.1'];
    network.wan = { '.type': 'interface', '.name': 'wan', '.anonymous': false, '.index': 20, device: 'eth0.2', proto: 'dhcp' };
    resetRouter({ wireless: wireless(), network });
    router.live.board = () => structuredClone(wdrBoard);
    router.live.deviceStatus = () => structuredClone(wdrDevices);
    const laptop = '02:4e:55:00:01:10';
    router.overrides.push((c) => {
      if (c.object !== 'netui.traffic') return undefined;
      // Chip port 2 is lan1, linked in the recording.
      if (c.method === 'switch') return { ...structuredClone(wdrSwitch), hosts: [{ mac: laptop, port: 2 }] };
      if (c.method === 'bridge') return { hosts: [{ mac: laptop, port: 'eth0.1', bridge: 'br-lan', age: 2, wifi: false }] };
      return undefined;
    });
    const main = await openTopology();
    const lan1 = await within(main).findByRole('region', { name: 'Port lan1' });
    expect(await within(lan1).findByRole('link', { name: /laptop/ })).toBeTruthy();
    expect(within(main).queryByRole('region', { name: /wired devices$/i })).toBeNull();
  });
});

describe('Topology with a repeater (issue #29)', () => {
  it('hangs the devices behind a repeater under it, not on the wired side', async () => {
    router.overrides.push(repeaterOverride);
    const main = await openTopology();
    const behind = await within(main).findByRole('list', { name: 'Behind extender' });
    expect(within(behind).getByText('tablet')).toBeTruthy();
    expect(within(main).getAllByText('tablet')).toHaveLength(1);
  });
});
