import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { seedFreeSpace } from '../../../test/fakeReads/packages';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { applyReviewed } from '../../../test/applyFlow';
import { pick, type } from '../../../test/dom';
import type { UciGet } from '../../api/types';
import recorded from '../../../test/fixtures/ubus/bench-v2/gateway.uci.get.adblock-fast.json';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

const adblock = () => structuredClone((recorded as UciGet).values);

async function card(session?: { readOnly: boolean }) {
  renderApp('#/settings/security', undefined, session);
  fireEvent.click(await screen.findByRole('tab', { name: 'Ad Blocking & Filtering' }));
  return (await screen.findByRole('heading', { name: /^Ad Blocking/ })).closest('section') as HTMLElement;
}

describe('ad blocking', () => {
  beforeEach(() => {
    resetRouter({ 'adblock-fast': adblock() });
  });

  it('turns blocking on with the suggested list, then downloads it after the apply', async () => {
    const c = await card();
    expect(await within(c).findByText('Off')).toBeTruthy();
    fireEvent.click(within(c).getByRole('switch', { name: 'Block ads and trackers' }));
    const lists = within(c).getByRole('group', { name: 'Block lists' });
    expect((within(lists).getByRole('checkbox', { name: /Hagezi - Pro/ }) as HTMLInputElement).checked).toBe(true);
    type(c, 'Never block', 'shop.example.com');
    fireEvent.click(within(c).getByRole('button', { name: 'Apply Changes' }));
    await applyReviewed();
    const cfg = router.configs['adblock-fast']!;
    expect(cfg.config).toMatchObject({ enabled: '1', allowed_domain: ['cdn.jsdelivr.net', 'shop.example.com'] });
    expect(Object.values(cfg).find((s) => s.name === 'Hagezi - Pro')!.enabled).toBe('1');
    expect(router.calls.some((x) => x.object === 'netui.services' && x.method === 'adblock_apply')).toBe(true);
    expect(await screen.findByText(/Blocking 227,848 domains/, {}, { timeout: 8000 })).toBeTruthy();
  }, 12_000);

  it('a filter turned on turns its force DNS off, without downloading the lists again', async () => {
    router.configs['adblock-fast']!.config!.enabled = '1';
    await card();
    await screen.findByRole('combobox', { name: 'Content filter for LAN' });
    pick(document.body, 'Content filter for LAN', 'family');
    await applyReviewed();
    expect(router.configs['adblock-fast']!.config).toMatchObject({ force_dns: '0', netui_force_dns: '1' });
    expect(router.calls.some((x) => x.object === 'netui.services' && x.method === 'adblock_apply')).toBe(false);
  }, 12_000);

  it('leaves devices their own DNS when asked to, without downloading the lists again (issue #25)', async () => {
    const cfg = router.configs['adblock-fast']!;
    cfg.config!.enabled = '1';
    // Running as set up: a list is on, so the switch is the only change.
    Object.values(cfg).find((x) => x.name === 'Hagezi - Pro')!.enabled = '1';
    const c = await card();
    const sw = (await within(c).findByRole('switch', { name: "Send devices' DNS to the router" })) as HTMLInputElement;
    expect(sw.checked).toBe(true);
    expect(c.textContent).toMatch(/In the firewall zone lan: .*DNS over TLS is blocked/);
    fireEvent.click(sw);
    expect(c.textContent).toMatch(/keep using it/);
    fireEvent.click(within(c).getByRole('button', { name: 'Apply Changes' }));
    await applyReviewed();
    const after = router.configs['adblock-fast']!.config!;
    expect(after).toMatchObject({ enabled: '1', force_dns: '0' });
    expect(after.netui_force_dns).toBeUndefined();
    expect(router.writes().filter((w) => w.args.config === 'adblock-fast')).toHaveLength(1);
    expect(router.calls.some((x) => x.object === 'netui.services' && x.method === 'adblock_apply')).toBe(false);
  }, 12_000);

  it('does not accept a bad domain', async () => {
    const c = await card();
    fireEvent.click(await within(c).findByRole('switch', { name: 'Block ads and trackers' }));
    type(c, 'Also block', 'not a domain!');
    expect(within(c).getByText(/is not a domain name/)).toBeTruthy();
    expect((within(c).getByRole('button', { name: 'Apply Changes' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('without adblock-fast', () => {
  it('installs it from the card, then shows the settings', async () => {
    resetRouter();
    const c = await card();
    expect(c.textContent).toMatch(/Block ads and trackers for every device/);
    fireEvent.click(within(c).getByRole('button', { name: 'Install' }));
    const dialog = await screen.findByRole('dialog', { name: 'Install Ad Blocking?' });
    await waitFor(() => expect(dialog.textContent).toMatch(/Needs about 1 MB of storage; 51 MB free/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    expect(await within(dialog).findByText('Ad Blocking is installed.', {}, { timeout: 8000 })).toBeTruthy();
    expect(router.calls).toContainEqual(expect.objectContaining({ object: 'netui.packages', method: 'install', args: { addon: 'adblock' } }));
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)!);
    // The install card gives way to the settings once the package is there.
    expect(await screen.findByRole('switch', { name: 'Block ads and trackers' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /^Ad Blocking/ }).textContent).not.toMatch(/Not installed/);
  }, 12_000);

  it('says up front when the router has no room for it', async () => {
    resetRouter();
    seedFreeSpace(router, '', 1200);
    const c = await card();
    fireEvent.click(within(c).getByRole('button', { name: 'Install' }));
    const dialog = await screen.findByRole('dialog', { name: 'Install Ad Blocking?' });
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Not enough storage: Ad Blocking needs about 1 MB and a little room to spare, and this router has 1.2 MB free/);
    expect((within(dialog).getByRole('button', { name: 'Install' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers no install to a read-only user', async () => {
    resetRouter();
    const c = await card({ readOnly: true });
    expect(c.textContent).toMatch(/Block ads and trackers for every device/);
    expect(within(c).queryByRole('button', { name: 'Install' })).toBeNull();
  });
});
