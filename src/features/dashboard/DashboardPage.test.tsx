import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { wireless } from '../../../test/wireless';
import { recorded, seedDevices } from '../../../test/fakeReads/devices';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

beforeEach(() => {
  localStorage.clear();
  resetRouter({ wireless: wireless() });
});

describe('Dashboard', () => {
  it('lists access points, managed or monitored, with their WiFi clients', async () => {
    seedDevices(router, {
      managed: [
        { ...recorded.device, monitor: true },
        { ...recorded.device, mac: '02:4e:55:00:00:77', name: 'Attic AP', online: false },
      ],
      stations: [
        { mac: '02:4E:55:00:01:10', signal: -61, noise: -105, inactive: 200, connected_time: 900, rx: { rate: 288200, packets: 900, bytes: 120_000 }, tx: { rate: 576500, packets: 1200, bytes: 4_500_000 } },
      ],
    });
    renderApp('#/');
    const aps = await screen.findByRole('list', { name: 'Access Points' });
    const rows = within(aps).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringMatching(/^Office APMonitored\d+$/), 'Attic AP—']);
    await waitFor(() => expect(rows[0]!.textContent).toBe('Office APMonitored1'));
  });

  it('has no access point card without access points', async () => {
    renderApp('#/');
    await screen.findByRole('list', { name: 'Radios' });
    expect(screen.queryByRole('list', { name: 'Access Points' })).toBeNull();
  });

  it('shows gateway health, ports, radios and recent events', async () => {
    renderApp('#/');
    const health = await screen.findByLabelText('Gateway health');
    expect(within(health).getByText('CPU load')).toBeTruthy();
    expect(within(health).getByText(/^OpenWrt /)).toBeTruthy();

    const radios = await screen.findByRole('list', { name: 'Radios' });
    expect(within(radios).getByText('2.4 GHz')).toBeTruthy();
    expect(within(radios).getByText(/Ch 6 · 20 MHz/)).toBeTruthy();

    const recent = await screen.findByRole('list', { name: 'Recent events' });
    // Newest first: the synthetic log ends with ssh logins and the WAN dropping.
    expect(within(recent).getAllByRole('listitem').length).toBeLessThanOrEqual(6);
    expect(within(recent).getByText('Internet connection lost')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'System Log' })).toHaveLength(2);
  });

  it('says how the internet is doing in a sentence, with the same device count as the health strip', async () => {
    renderApp('#/');
    const hero = await screen.findByRole('region', { name: 'Internet connection' });
    await waitFor(() => expect(within(hero).getByRole('heading').textContent).toMatch(/^Your internet is up, \d+ devices? connected$/));
    const said = Number(/(\d+) device/.exec(within(hero).getByRole('heading').textContent!)![1]);
    expect(Number(screen.getByText('Devices online').nextElementSibling!.textContent)).toBe(said);
    expect(within(hero).getByText(/^Online for /)).toBeTruthy();
  });

  it('opens Client Devices on the filter of the branch clicked in the path', async () => {
    renderApp('#/');
    const hero = await screen.findByRole('region', { name: 'Internet connection' });
    fireEvent.click(await within(hero).findByText('Wired'));
    await waitFor(() => expect(location.hash).toBe('#/clients'));
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Wired/ }).getAttribute('aria-selected')).toBe('true'));
    // Opened from the menu (no state), the page shows everything again.
    history.pushState(null, '', '#/');
    dispatchEvent(new HashChangeEvent('hashchange'));
    fireEvent.click(await screen.findByRole('link', { name: 'Client Devices' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: /^All/ }).getAttribute('aria-selected')).toBe('true'));
  });

  it('counts the clients connected now, as the Clients page does, not a known device that is away', async () => {
    // A named host with no lease and no association: known, but not here.
    router.configs.dhcp!.away = { '.anonymous': false, '.index': 99, '.name': 'away', '.type': 'host', name: 'tablet', mac: ['02:00:00:00:00:99'] };
    renderApp('#/');
    const total = () => Number(screen.getByText('Devices online').nextElementSibling!.textContent!.replace(/\D/g, ''));
    await waitFor(() => expect(total()).toBeGreaterThan(0));
    const dashboard = total();
    location.hash = '#/clients';
    const subtitle = await screen.findByText(/online · \d+ known/);
    const [, online, known] = /(\d+) online · (\d+) known/.exec(subtitle.textContent!)!;
    expect(Number(known)).toBeGreaterThan(Number(online));
    expect(dashboard).toBe(Number(online));
  });
});
