// A WiFi repeater that puts the devices behind it under its own MAC (issue
// #29), for the dev-container router: it leases under its own MAC (R) and is
// heard only under its WiFi MAC (M) on phy0-ap0, as is the tablet behind it.
// Documentation MACs. Push `repeaterOverride` onto router.overrides after a
// resetRouter() with a wireless config.

import type { FakeRouter } from './fakeRouter';
import type { AssocStation } from '../src/api/types';
import { fixtures } from './fixtures';

export const REPEATER = '00:00:5e:00:53:62';
export const REPEATER_WIFI = '06:00:5e:00:53:62';
export const TABLET = '00:00:5e:00:53:50';

// Shape as in iwinfo assoclist; see src/model/clients.test.ts.
const station: AssocStation = {
  mac: REPEATER_WIFI,
  signal: -61,
  noise: -95,
  inactive: 20,
  connected_time: 3600,
  rx: { rate: 433300, packets: 900, bytes: 120_000 },
  tx: { rate: 866700, packets: 1200, bytes: 4_500_000 },
};

export const repeaterOverride: FakeRouter['overrides'][number] = (c) => {
  if (c.object === 'iwinfo' && c.method === 'devices') return { devices: ['phy0-ap0'] };
  if (c.object === 'iwinfo' && c.method === 'assoclist') return { results: [station] };
  if (c.object === 'hostapd.phy0-ap0' && c.method === 'del_client') return {};
  if (c.object === 'luci-rpc' && c.method === 'getDHCPLeases') {
    const base = fixtures.leases();
    return {
      ...base,
      dhcp_leases: [
        ...base.dhcp_leases,
        { macaddr: REPEATER.toUpperCase(), ipaddr: '10.231.1.162', hostname: 'extender', expires: 40000 },
        { macaddr: TABLET.toUpperCase(), ipaddr: '10.231.1.50', hostname: 'tablet', expires: 40000 },
      ],
    };
  }
  // luci-rpc lists every address the neighbor table holds for the WiFi MAC and
  // names it after one of them.
  if (c.object === 'luci-rpc' && c.method === 'getHostHints')
    return { ...fixtures.hints(), [REPEATER_WIFI.toUpperCase()]: { ipaddrs: ['10.231.1.50', '10.231.1.162'], ip6addrs: [], name: 'tablet.lan' } };
  if (c.object === 'netui.traffic' && c.method === 'bridge')
    return {
      hosts: [{ mac: '02:4e:55:00:01:10', port: 'lan1', bridge: 'br-lan', age: 2 }],
      neigh: [
        { ip: '10.231.1.162', mac: REPEATER_WIFI, age: 2 },
        { ip: '10.231.1.50', mac: REPEATER_WIFI, age: 4 },
      ],
    };
  return undefined;
};
