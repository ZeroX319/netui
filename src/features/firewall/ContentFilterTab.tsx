import { useMemo } from 'preact/hooks';
import type { UciConfig } from '../../api/types';
import { useUci } from '../../api/queries';
import { useApply } from '../../api/useApply';
import { filterOps, forceDnsOnly, normalizeFilters, RESOLVERS, type FilterLevel, type NetworkFilter } from '../../model/contentFilter';
import { networkLabel, type Subnet } from '../../model/network';
import { Button, Card, Dot, Empty } from '../../components/ui';
import { PLAN } from './shared';
import { AdBlockingCard } from './AdBlocking';

const LEVELS: { value: FilterLevel; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'malware', label: 'Malware blocking' },
  { value: 'family', label: 'Family (adult + malware)' },
];

export function ContentFilterTab({
  networks,
  dhcp,
  fw,
  subnets,
  network,
}: {
  networks: string[];
  dhcp: UciConfig;
  fw: UciConfig;
  subnets: Subnet[];
  /** The network config: which zones are ways out to the internet. */
  network?: UciConfig;
}) {
  const apply = useApply();
  // Ad blocking and DNS over HTTPS can send a network's DNS to the router, past the filter.
  const adblock = useUci('adblock-fast').data;
  const doh = useUci('https-dns-proxy').data;
  const forcers = useMemo(() => ({ adblock, doh }), [adblock, doh]);
  const filters = useMemo(() => normalizeFilters(networks, dhcp, fw, network, forcers), [networks, dhcp, fw, network, forcers]);
  // With "force all devices to use the router's DNS" on (Routing & DNS), the
  // zone's redirects are switched with the filter; that model loads with the page.
  const change = async (f: NetworkFilter, level: FilterLevel) => {
    const { filterForceDnsOps } = await import('../../model/forceDns');
    const ops = [...filterOps(f, level, { dhcp, fw, subnets, network, forcers }), ...filterForceDnsOps(fw, f.network, level !== 'none')];
    void apply.start(ops, { ...PLAN, quiet: forceDnsOnly(ops) });
  };

  return (
    <div class="space-y-4">
      <AdBlockingCard filtered={filters.some((f) => f.level !== 'none')} />
      <Card title="Content Filtering" flush>
        <div class="space-y-2 px-4 pt-3 pb-1 text-xs text-muted">
          <p>
            A filter gives the network’s devices Cloudflare’s filtering DNS servers (replacing any custom DNS set under
            Networks) and blocks other DNS servers on the internet (ports 53 and 853), so devices cannot simply switch.
            Devices pick it up when they renew their address.
          </p>
          <p>
            Not covered: DNS over HTTPS in browsers and apps, VPNs, and devices set by hand to use the router for DNS.
            Local names like <span class="font-mono">nas.lan</span> stop resolving on a filtered network.
          </p>
        </div>
        {filters.length === 0 ? (
          <Empty>No local networks.</Empty>
        ) : (
          <div class="overflow-x-auto">
            <table class="table">
              <thead>
                <tr>
                  <th>Network</th>
                  <th>Filter</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filters.map((f) => {
                  const label = networkLabel(f.network);
                  return (
                    <tr key={f.network}>
                      <td class="font-medium">{label}</td>
                      <td>
                        <select
                          class="input max-w-64"
                          aria-label={`Content filter for ${label}`}
                          value={f.level}
                          disabled={apply.busy}
                          onChange={(e) => {
                            const level = e.currentTarget.value as FilterLevel;
                            void change(f, level);
                          }}
                        >
                          {LEVELS.map((l) => (
                            <option key={l.value} value={l.value} disabled={l.value !== 'none' && !!f.blocker && l.value !== f.level}>
                              {l.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td class="whitespace-normal">
                        {f.blocker && f.level === 'none' ? (
                          <span class="text-xs text-muted">{f.blocker}</span>
                        ) : f.incomplete ? (
                          <span class="inline-flex flex-wrap items-center gap-2 text-warn">
                            <Dot tone="warn" /> Partly applied
                            {f.bypass.length > 0 && (
                              <span class="text-xs text-muted">
                                {f.bypass.join(' and ').replace(/^./, (c) => c.toUpperCase())} {f.bypass.length > 1 ? 'send' : 'sends'} its DNS to the router, which answers without the filter.
                              </span>
                            )}
                            <Button disabled={apply.busy} onClick={() => void change(f, f.level)}>
                              Repair
                            </Button>
                          </span>
                        ) : f.level === 'none' ? (
                          <span class="inline-flex items-center gap-1.5 text-muted">
                            <Dot tone="neutral" /> Off{f.foreignDns.length > 0 && ` · custom DNS ${f.foreignDns.join(', ')}`}
                          </span>
                        ) : (
                          <span class="inline-flex items-center gap-1.5">
                            <Dot tone="ok" /> Cloudflare {RESOLVERS[f.level].v4.join(' / ')}
                            {f.tunnels.length > 0 && (
                              <span class="block text-xs text-muted">
                                Through {f.tunnels.join(' and ')}, the provider may answer DNS itself, without the filter. To keep it there, add{' '}
                                {RESOLVERS[f.level].v4.join(' and ')} to the VPN’s Skip the VPN list.
                              </span>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
