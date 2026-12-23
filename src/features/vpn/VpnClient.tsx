import { useMemo, useRef, useState } from 'preact/hooks';
import type { InterfaceDump, UciConfig, WgInstances } from '../../api/types';
import { useUci } from '../../api/queries';
import { usePackages } from '../../api/packages';
import { useApply } from '../../api/useApply';
import { displayName, frameMac } from '../../model/clients';
import { useClients } from '../../model/hooks';
import {
  clientDraft,
  createClientOps,
  deleteClientOps,
  editClientOps,
  killSwitchText,
  normalizeVpnClient,
  onLan,
  parseWgConf,
  reachedFromOutside,
  skipError,
  skipsSites,
  usesVpnDns,
  validateClient,
  whenDown,
  type ClientDraft,
  type ClientMode,
  type VpnClient,
  type WgConf,
} from '../../model/vpnClient';
import { formatBytes, formatDuration } from '../../lib/format';
import { Drawer } from '../../components/overlay';
import { IconGlobe, IconTrash } from '../../components/icons';
import { Banner, Button, Card, Detail, Dot, Pill, Segmented, Stat, Toggle, ToggleRow } from '../../components/ui';
import { ConfirmModal, PLAN } from './ServerForms';
import { InstallAddon, NotInstalled, TitleWithPill } from '../../components/InstallAddon';

interface Props {
  network: UciConfig;
  firewall: UciConfig;
  dump?: InterfaceDump;
  wg?: WgInstances;
  /** Whether each protocol's live state was read: an unread one is unknown, not down. */
  wgRead: boolean;
  awgRead: boolean;
  /** Neither WireGuard nor AmneziaWG is installed: no protocol for the tunnel. */
  noWireguard: boolean;
  nowS: number;
}

/** The router as a client of a VPN service: status, switch, and the set-up drawer. */
export function VpnClientSection({ network, firewall, dump, wg, wgRead, awgRead, noWireguard, nowS }: Props) {
  const apply = useApply();
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const dhcpQuery = useUci('dhcp');
  const dhcp = dhcpQuery.data;
  const client = useMemo(
    () => normalizeVpnClient(network, firewall, dump, wg, nowS, dhcp),
    [network, firewall, dump, wg, nowS, dhcp],
  );
  // Sites listed but the full DNS package gone (removed by hand, or a firmware
  // image flashed by hand brought back the stock dnsmasq, which ignores them).
  const packages = usePackages();
  const sitesIgnored = !!client && skipsSites(client) && packages.data?.addons.dnsfull?.installed === false;
  // A tunnel whose package is gone: netifd has no handler for it any more.
  const awgGone = !!client?.amnezia && packages.data?.addons.amneziawg?.installed === false;
  const wgGone = !!client && !client.amnezia && packages.data?.addons.wireguard?.installed === false;
  const { clients } = useClients();
  const macOf = (ip: string) => clients.find((c) => c.ip === ip)?.mac;
  const label = (ip: string) => {
    const c = clients.find((x) => x.ip === ip);
    return c ? displayName(c) : ip;
  };

  // Only the protocol the tunnel speaks counts as read: without its answer
  // the state is unknown, and "Connecting" would be a guess.
  const liveRead = client?.amnezia ? awgRead : wgRead;
  const tone = !client?.enabled ? 'neutral' : client.live?.connected ? 'ok' : liveRead ? 'warn' : 'neutral';
  const status = !client?.enabled ? 'Off' : client.live?.connected ? 'Connected' : liveRead ? 'Connecting' : 'No status';

  return (
    <>
      {dhcpQuery.error && (
        <Banner tone="bad" role="alert">
          The DHCP settings could not be read ({dhcpQuery.error.message}), so the VPN service cannot be set up or changed
          here.
        </Banner>
      )}
      {!client ? (
        <Card title={noWireguard ? <TitleWithPill title="VPN Service" pill={<NotInstalled />} /> : 'VPN Service'}>
          <div class="flex flex-wrap items-center gap-4">
            <p class="min-w-0 flex-1 text-muted">
              Send your network’s internet traffic through a VPN provider, for privacy or to appear in another country.
              Choose all devices or just some, block their internet if the VPN goes down, and let chosen sites and
              addresses skip the VPN. Your provider gives you a WireGuard (or AmneziaWG) configuration file.
              {noWireguard && ' WireGuard is not installed yet: install it, then restart the router.'}
            </p>
            {/* Until WireGuard is there, installing it is the only thing to do. */}
            {noWireguard ? (
              <InstallAddon addon="wireguard" />
            ) : (
              <Button variant="primary" onClick={() => setOpen(true)} disabled={apply.busy || !dhcp}>
                Set Up
              </Button>
            )}
          </div>
        </Card>
      ) : (
        <Card
          title={
            <span class="inline-flex items-center gap-2">
              VPN Service{' '}
              <Pill tone={tone}>
                <Dot tone={tone} /> {status}
              </Pill>
            </span>
          }
          actions={
            <>
              <Toggle
                label="VPN service on"
                checked={client.enabled}
                disabled={apply.busy || !dhcp}
                onChange={(enabled) =>
                  dhcp &&
                  void apply.start(
                    editClientOps(client, { ...clientDraft(client, macOf), enabled }, { network, firewall, dhcp }),
                    PLAN,
                  )
                }
              />
              <Button onClick={() => setOpen(true)} disabled={apply.busy || !dhcp}>
                Edit
              </Button>
            </>
          }
        >
          <div class="grid grid-cols-2 gap-4 pb-4 sm:grid-cols-4">
            <Stat label="Server" value={<span class="font-mono text-xs">{client.endpoint}</span>} />
            <Stat
              label="Last handshake"
              value={client.live?.handshake ? `${formatDuration(Math.max(0, nowS - client.live.handshake))} ago` : '—'}
            />
            <Stat label="Received" value={client.live ? formatBytes(client.live.rx) : '—'} />
            <Stat label="Sent" value={client.live ? formatBytes(client.live.tx) : '—'} />
          </div>
          <Detail
            rows={[
              [
                'Devices',
                client.mode === 'all'
                  ? 'All devices'
                  : client.mode === 'sites'
                    ? 'All devices, for the chosen sites'
                    : client.devices.map(label).join(', '),
              ],
              ['If the VPN is down', whenDown(client)],
              client.mode === 'sites'
                ? ['Through the VPN', skipSummary(client.sites)]
                : ['Skip the VPN', client.skip.length ? skipSummary(client.skip) : 'Nothing'],
              ['IPv6', ipv6Summary(client)],
              ['Address in the VPN', client.address && <span class="font-mono text-xs">{client.address}</span>],
            ]}
          />
          {client.enabled && client.mode === 'all' && (
            <div class="pt-4 empty:hidden">
              <OutsideWarning network={network} firewall={firewall} />
            </div>
          )}
          {sitesIgnored && (
            <div class="pt-4">
              <Banner tone="warn" role="status" actions={<InstallAddon addon="dnsfull" />}>
                {client.mode === 'sites'
                  ? 'The sites in the list go out directly: the full DNS package is no longer installed. Addresses and networks still use the VPN.'
                  : 'The sites in the list go through the VPN: the full DNS package is no longer installed. Addresses and networks are still skipped.'}
              </Banner>
            </div>
          )}
          {awgGone && (
            <div class="pt-4">
              <Banner tone="warn" role="status" actions={<InstallAddon addon="amneziawg" />}>
                This tunnel uses AmneziaWG, but its package is no longer installed: it cannot come up until it is back.
              </Banner>
            </div>
          )}
          {wgGone && (
            <div class="pt-4">
              <Banner tone="warn" role="status" actions={<InstallAddon addon="wireguard" />}>
                This tunnel uses WireGuard, but its package is no longer installed: it cannot come up until it is back.
              </Banner>
            </div>
          )}
          {client.amnezia && !awgGone && !awgRead && (
            <div class="pt-4">
              <Banner tone="warn" role="status">
                The router is not answering AmneziaWG status queries, so the tunnel’s state is unknown. If AmneziaWG was
                installed recently, restart the router so it answers.
              </Banner>
            </div>
          )}
        </Card>
      )}
      {open && dhcp && (
        <ClientDrawer
          client={client}
          network={network}
          firewall={firewall}
          dhcp={dhcp}
          // Only the LAN forwards to the VPN: a guest or IoT device chosen for it would lose its internet.
          clients={clients
            .filter((c) => c.ip && onLan(network, c.ip))
            // Behind a repeater the router never hears its MAC: rules go by address.
            .map((c) => ({ ip: c.ip!, mac: c.via ? '' : frameMac(c), name: displayName(c), fixed: !!c.reservation?.ip }))}
          onRemove={() => {
            setOpen(false);
            setRemoving(true);
          }}
          onClose={() => setOpen(false)}
        />
      )}
      {removing && (
        <ConfirmModal
          title="Remove the VPN service?"
          action="Remove"
          onClose={() => setRemoving(false)}
          onConfirm={() => {
            setRemoving(false);
            if (dhcp) void apply.start(deleteClientOps({ network, firewall, dhcp }), PLAN);
          }}
        >
          <p class="text-muted">
            Devices go out to the internet directly again. The provider’s keys are deleted from the router.
          </p>
        </ConfirmModal>
      )}
    </>
  );
}

/** What happens to IPv6 now, from the rules on the router. */
function ipv6Summary(c: VpnClient): string {
  if (!c.enabled) return 'Works as usual while the VPN is off';
  if (c.mode === 'sites')
    return c.ipv6 ? 'Through the VPN for the chosen sites' : 'Blocked for the chosen sites: they use IPv4 and the VPN';
  if (c.ipv6Route === 'tunnel') return 'Through the VPN';
  if (c.ipv6Route === 'blocked')
    return c.mode === 'all'
      ? 'Blocked: the VPN carries IPv4 only, so devices use IPv4'
      : 'Blocked for these devices: only their IPv4 goes through the VPN';
  if (c.ipv6Route === 'partly') return 'Only the router’s own IPv6 goes through: open Edit and apply the changes for devices';
  return 'Goes around the VPN: open Edit and apply the changes to block it';
}

/** Port forwards and VPN servers stop answering from the internet while all devices use the VPN. */
function OutsideWarning({ network, firewall }: { network: UciConfig; firewall: UciConfig }) {
  const { forwards, servers } = reachedFromOutside(network, firewall);
  if (!forwards && !servers.length) return null;
  const what = [
    forwards ? `${forwards === 1 ? 'the port forward' : `${forwards} port forwards`}` : '',
    servers.length ? `this router’s VPN server${servers.length > 1 ? 's' : ''}` : '',
  ]
    .filter(Boolean)
    .join(' and ');
  return (
    <Banner tone="warn" role="status">
      While all devices use the VPN, {what} cannot be reached from the internet: their answers leave through the VPN,
      which drops them. Choose devices instead to keep {forwards + servers.length > 1 ? 'them' : 'it'} working.
    </Banner>
  );
}

/** The first few entries, and how many more. */
function skipSummary(skip: string[]): string {
  const shown = skip.slice(0, 3).join(', ');
  return skip.length > 3 ? `${shown} and ${skip.length - 3} more` : shown;
}

/** One entry per line (commas and spaces work too). */
const splitSkip = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

interface Choice {
  ip: string;
  mac: string;
  name: string;
  fixed: boolean;
}

function ClientDrawer({
  client,
  network,
  firewall,
  dhcp,
  clients,
  onRemove,
  onClose,
}: {
  client?: VpnClient;
  network: UciConfig;
  firewall: UciConfig;
  dhcp: UciConfig;
  clients: Choice[];
  onRemove: () => void;
  onClose: () => void;
}) {
  const apply = useApply();
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<ClientDraft>(() =>
    client
      ? clientDraft(client, (ip) => clients.find((c) => c.ip === ip)?.mac)
      : { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: [], sites: [] },
  );
  const [skipText, setSkipText] = useState(() => draft.skip.join('\n'));
  const [sitesText, setSitesText] = useState(() => draft.sites.join('\n'));
  // Unknown (an older router, or still loading): the router decides.
  const packages = usePackages().data;
  const fullDns = packages?.addons.dnsfull?.installed;
  const needsDns = skipsSites(draft) && fullDns === false;
  const parsed = text.trim() ? parseWgConf(text) : undefined;
  const conf = parsed && !('error' in parsed) ? (parsed as WgConf) : undefined;
  const confError = parsed && 'error' in parsed ? parsed.error : undefined;
  // AmneziaWG and WireGuard files need their protocol's handler (its add-on).
  const needsAwg = !!conf?.awg && packages?.addons.amneziawg?.installed === false;
  const needsWg = !!conf && !conf.awg && packages?.addons.wireguard?.installed === false;
  const draftError = validateClient(draft);
  const listError = skipError(draft.skip);
  const sitesError = draft.sites.length ? skipError(draft.sites) : undefined;
  const ctx = { network, firewall, dhcp };
  const ops = conf ? createClientOps(conf, draft, ctx) : client ? editClientOps(client, draft, ctx) : [];
  const ready = !draftError && !confError && !needsDns && !needsAwg && !needsWg && (client ? ops.length > 0 : !!conf);
  // A new file decides; otherwise the one on the router. Unknown (no file yet): say nothing.
  const tunnelHasIPv6 = conf ? conf.ipv6 : client ? client.ipv6 : true;
  // Likewise the provider's DNS, which chosen sites are looked up through (unknown: most files have one).
  const vpnDns = conf ? conf.dns : client?.dns;
  const sitesViaVpnDns = !vpnDns || usesVpnDns(vpnDns);
  const kill = killSwitchText(draft.mode);

  const toggle = (c: Choice, on: boolean) =>
    setDraft((d) => ({
      ...d,
      devices: on ? [...d.devices, { ip: c.ip, mac: c.mac }] : d.devices.filter((x) => x.ip !== c.ip),
    }));
  const load = async (f: File | undefined) => {
    if (f) setText(await f.text());
    if (fileInput.current) fileInput.current.value = '';
  };
  // Chosen devices that are not in the client list any more stay listed.
  const choices: Choice[] = [
    ...clients,
    ...draft.devices
      .filter((d) => !clients.some((c) => c.ip === d.ip))
      .map((d) => ({ ip: d.ip, mac: d.mac ?? '', name: d.ip, fixed: true })),
  ];

  return (
    <Drawer
      title={client ? 'VPN Service' : 'Set Up a VPN Service'}
      subtitle={client ? client.endpoint : 'With your provider’s WireGuard or AmneziaWG configuration file'}
      icon={<IconGlobe size={20} />}
      onClose={onClose}
      footer={
        <>
          {client && (
            <Button variant="danger" class="mr-auto" onClick={onRemove} disabled={apply.busy}>
              <IconTrash size={14} /> Remove
            </Button>
          )}
          <Button onClick={onClose} disabled={apply.busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!ready || apply.busy}
            onClick={() => void apply.start(ops, { ...PLAN, onConfirmed: onClose })}
          >
            {client ? 'Apply Changes' : 'Set Up'}
          </Button>
        </>
      }
    >
      <div class="space-y-4 px-5 py-4">
        <section class="space-y-2">
          <h3 class="font-medium">{client ? 'Replace the configuration file (optional)' : 'Configuration file'}</h3>
          <p class="text-xs text-muted">
            Download it from your VPN provider’s website (choose WireGuard or AmneziaWG, and a server location), then
            load or paste it here. It holds a private key: netui sends it to the router only.
          </p>
          <div class="flex gap-2">
            <Button onClick={() => fileInput.current?.click()}>Load File…</Button>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept=".conf,text/plain"
            class="hidden"
            aria-label="WireGuard configuration file"
            onChange={(e) => void load(e.currentTarget.files?.[0])}
          />
          <textarea
            class="input h-36 font-mono text-xs"
            aria-label="Configuration"
            placeholder={'[Interface]\nPrivateKey = …\nAddress = …\n\n[Peer]\nPublicKey = …\nEndpoint = …'}
            value={text}
            onInput={(e) => setText(e.currentTarget.value)}
          />
          {confError && (
            <p class="text-xs text-bad" role="alert">
              {confError}
            </p>
          )}
          {conf && (
            <Detail
              rows={[
                ['Protocol', conf.awg ? 'AmneziaWG (WireGuard with obfuscation)' : 'WireGuard'],
                ['Server', <span class="font-mono text-xs">{`${conf.endpointHost}:${conf.endpointPort}`}</span>],
                ['Address', <span class="font-mono text-xs">{conf.addresses.join(', ')}</span>],
                ['IPv6 through the VPN', conf.ipv6 ? 'Yes' : 'No'],
              ]}
            />
          )}
          {needsAwg && (
            <Banner tone="warn" role="status" actions={<InstallAddon addon="amneziawg" />}>
              This file uses AmneziaWG: install its package first, then restart the router so it can use the new VPN
              type.
            </Banner>
          )}
          {needsWg && (
            <Banner tone="warn" role="status" actions={<InstallAddon addon="wireguard" />}>
              This file uses WireGuard: install its package first, then restart the router so it can use the new VPN
              type.
            </Banner>
          )}
        </section>
        <section class="space-y-2">
          <h3 class="font-medium">Which devices use it</h3>
          <Segmented<ClientMode>
            label="Which devices use it"
            value={draft.mode}
            onChange={(mode) => setDraft((d) => ({ ...d, mode }))}
            options={[
              { value: 'all', label: 'All devices' },
              { value: 'some', label: 'Chosen devices' },
              { value: 'sites', label: 'Chosen sites' },
            ]}
          />
          {draft.mode === 'sites' ? (
            <>
              <p class="text-xs text-muted">
                Only these go through the VPN, for every device on the LAN; everything else goes out directly. One per
                line: a site like example.com (its subdomains too), an address, or a network like 203.0.113.0/24.
                {sitesViaVpnDns &&
                  ' The sites are looked up through the VPN’s DNS, so they may not load while the VPN is down.'}
                {!tunnelHasIPv6 && ' The VPN carries IPv4 only, so their IPv6 is blocked: devices use IPv4.'}
              </p>
              <textarea
                class="input h-28 font-mono text-xs"
                aria-label="Use the VPN for"
                placeholder={'example.com\n203.0.113.0/24'}
                value={sitesText}
                onInput={(e) => {
                  const text = e.currentTarget.value;
                  setSitesText(text);
                  setDraft((d) => ({ ...d, sites: splitSkip(text) }));
                }}
              />
              {(sitesError || draft.sites.length === 0) && (
                <p class="text-xs text-bad" role="alert">
                  {sitesError ?? draftError}
                </p>
              )}
            </>
          ) : draft.mode === 'all' ? (
            <p class="text-xs text-muted">
              Everything on the LAN goes through the VPN, the router’s own traffic too. Other networks, such as a guest
              network, go out directly.
              {!tunnelHasIPv6 && ' The VPN carries IPv4 only, so IPv6 is blocked while it is on: devices use IPv4.'}
            </p>
          ) : (
            <>
              <p class="text-xs text-muted">
                Only these devices go through the VPN. Give them fixed IP addresses (Client Devices → Settings) so they
                stay on it. Their IPv6 is blocked while it is on, so it never goes around the VPN.
              </p>
              <ul class="max-h-60 divide-y divide-line overflow-auto rounded-md border border-line">
                {choices.map((c) => {
                  const on = draft.devices.some((d) => d.ip === c.ip);
                  return (
                    <li key={c.ip} class="flex h-10 items-center gap-3 px-3">
                      <input
                        type="checkbox"
                        id={`vpn-dev-${c.ip}`}
                        checked={on}
                        onChange={(e) => toggle(c, e.currentTarget.checked)}
                      />
                      <label for={`vpn-dev-${c.ip}`} class="min-w-0 flex-1 truncate">
                        {c.name}
                      </label>
                      {!c.fixed && <Pill tone="warn">No fixed IP</Pill>}
                      <span class="font-mono text-xs text-muted">{c.ip}</span>
                    </li>
                  );
                })}
              </ul>
              {draft.devices.length === 0 && <p class="text-xs text-bad">{draftError}</p>}
            </>
          )}
        </section>
        <section class="space-y-2">
          {draft.mode !== 'sites' && (
            <>
              <h3 class="font-medium">Skip the VPN for</h3>
              <p class="text-xs text-muted">
                Sites and addresses that go out directly, for example a bank or a streaming service that blocks VPNs, or a
                work network. One per line: a site like example.com (its subdomains too), an address, or a network like
                203.0.113.0/24.
              </p>
              <textarea
                class="input h-28 font-mono text-xs"
                aria-label="Skip the VPN for"
                placeholder={'example.com\n203.0.113.0/24'}
                value={skipText}
                onInput={(e) => {
                  const text = e.currentTarget.value;
                  setSkipText(text);
                  setDraft((d) => ({ ...d, skip: splitSkip(text) }));
                }}
              />
              {listError && (
                <p class="text-xs text-bad" role="alert">
                  {listError}
                </p>
              )}
            </>
          )}
          {needsDns ? (
            <Banner tone="warn" role="status" actions={<InstallAddon addon="dnsfull" />}>
              Sites need the full DNS package: install it, or list addresses only.
            </Banner>
          ) : (
            skipsSites(draft) && (
              <p class="text-xs text-muted">
                Sites work for devices that use the router for DNS (most do). A device that looked a site up before
                keeps its old route for it until it looks it up again, usually within minutes.
              </p>
            )
          )}
        </section>
        <ToggleRow
          label={kill.label}
          hint={kill.hint}
          checked={draft.killSwitch}
          onChange={(killSwitch) => setDraft((d) => ({ ...d, killSwitch }))}
        />
        {draft.mode === 'all' && <OutsideWarning network={network} firewall={firewall} />}
        {client && !client.enabled && (
          <Banner tone="warn" role="status">
            The VPN service is switched off.
          </Banner>
        )}
      </div>
    </Drawer>
  );
}
