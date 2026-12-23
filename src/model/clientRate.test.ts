import { describe, expect, it, vi } from 'vitest';
import type { Client } from './clients';

// lan2's counters: 100 B/s in from the device, 5000 B/s out to it.
vi.mock('../api/queries', async (orig) => ({
  ...(await orig<typeof import('../api/queries')>()),
  portRate: (d: string) => (d === 'lan2' ? { rx: 100, tx: 5000 } : undefined),
}));

const { clientRate } = await import('./hooks');

const wired = (over: Partial<NonNullable<Client['wired']>>): Client => ({
  mac: '02:00:00:00:00:01',
  ip: '10.231.1.60',
  randomMac: false,
  wired: { port: 'lan2', mesh: false, age: 1, ...over },
});

describe('clientRate', () => {
  it("gives a device alone on one of this router's ports that port's counters, seen from the device", () => {
    expect(clientRate(wired({ alone: true }))).toEqual({ down: 5000, up: 100, both: 5100 });
  });

  it('does not use a shared port, or a port of an access point', () => {
    expect(clientRate(wired({}))?.down).toBeUndefined();
    expect(clientRate(wired({ alone: true, ap: { mac: '02:00:00:00:00:aa', name: 'Office AP' } }))?.down).toBeUndefined();
  });
});
