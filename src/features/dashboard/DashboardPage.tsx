import { useMemo } from 'preact/hooks';
import { lazy, Suspense } from 'preact/compat';
import { Link } from 'wouter-preact';
import { firstError, useInterfaces, useManagedDevices, useSystemBoard, useSystemInfo, useThroughput } from '../../api/queries';
import { PROTO_LABEL, findUplink, networkLabel, normalizeSystem } from '../../model/network';
import { clientAddresses, displayName, isOffline, type Client, clientsShowing } from '../../model/clients';
import { averageExperience } from '../../model/experience';
import { topClientsByUsage } from '../../model/traffic';
import { collapseRepeats, relativeTime, type NetEvent } from '../../model/events';
import { useSpeedTest } from '../../api/speedtest';
import { useWayOut } from '../../model/wayOut';
import { useClientDetails, useClients, useEvents, useSwitch } from '../../model/hooks';
import { deviceCount, isPresent, radioLanes } from '../../model/topologyRadios';
import { formatBitrate, formatBytes, formatDuration, formatPercent } from '../../lib/format';
import { sample } from '../../lib/trail';
import { THROUGHPUT_SERIES, TimeSeriesChart } from '../../components/TimeSeriesChart';
import { EventRow } from '../../components/EventRow';
import { ClientIcon } from '../../components/ClientIcon';
import {
  IconAccessPoint,
  IconBell,
  IconChip,
  IconClients,
  IconEthernet,
  IconGlobe,
  IconInsights,
  IconNetwork,
  IconPower,
  IconPulse,
  IconRouter,
  IconVpn,
  IconWifi,
} from '../../components/icons';
import { LivePortTile, PortPanel } from '../../components/PortTile';
import { Card, Dot, Empty, LoadError, Meter, Page, Pill, Sparkline, Spinner, cx } from '../../components/ui';
import type { ComponentChildren, JSX } from 'preact';
import { SetupBanner } from './SetupBanner';

// The health check's rules are a lazy chunk; the banner appears once they load.
const HealthBanner = lazy(() => import('./HealthBanner').then((m) => ({ default: m.HealthBanner })));

// Download in the brand blue, upload in its cyan end: the same two everywhere.
const SERIES = THROUGHPUT_SERIES;

function rate(v: number | null | undefined) {
  return v == null ? '—' : formatBitrate(v);
}

/** "30.5 Mbps" as a large number with a small unit. */
function BigRate({ v }: { v: number | null | undefined }) {
  const [n, unit] = rate(v).split(' ');
  return (
    <span class="text-3xl font-semibold tracking-tight tabular-nums">
      {n}
      {unit && <span class="ml-1 text-sm font-medium tracking-normal text-muted">{unit}</span>}
    </span>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Connected now, as the Clients page counts them: a known device that is away is not here. */
const presentClients = (clients: Client[]) => clients.filter((c) => !isOffline(c));

// ---------------------------------------------------------------------------
// Hero: the internet connection in a sentence, live rates, and the path from
// the internet to the devices.

function Hero() {
  const ifaces = useInterfaces();
  const board = useSystemBoard();
  // The internet connection, and what changes the answer on top of it: the
  // VPN service, multi-WAN, an access point's LAN uplink (model/wayOut).
  const way = useWayOut();
  const { uplink, viaLan } = way;
  // From the router's view the WAN port receives downloads.
  const tp = useThroughput(uplink?.device);
  const online = way.online;
  const { clients, isPending } = useClients();
  const here = presentClients(clients);
  const aps = useManagedDevices().data ?? [];
  const known = !!ifaces.data;
  const label = uplink ? networkLabel(uplink.name) : 'WAN';
  const tone = !known ? 'ok' : way.tone;

  const say = `${way.say}${known && online && !isPending ? `${way.say.includes(':') ? '. ' : ', '}${plural(here.length, 'device')} connected` : ''}`;

  return (
    <section
      aria-label="Internet connection"
      class={cx(
        'grid items-center gap-6 rounded-lg border border-line px-6 py-5 shadow-card lg:col-span-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]',
        tone === 'bad'
          ? 'bg-[linear-gradient(120deg,var(--bad-soft),var(--surface)_70%)]'
          : tone === 'warn'
            ? 'bg-[linear-gradient(120deg,var(--warn-soft),var(--surface)_70%)]'
            : 'bg-[linear-gradient(120deg,var(--accent-soft),var(--live-soft)_55%,var(--surface))]',
      )}
    >
      <div class="min-w-0">
        {known && (
          <div class={cx('flex items-center gap-2 text-[13px] font-semibold', tone === 'ok' ? 'text-ok' : tone === 'warn' ? 'text-warn' : 'text-bad')}>
            <Dot tone={tone} pulse={online} />
            {online ? (uplink?.uptime != null ? `Online for ${formatDuration(uplink.uptime)}` : 'Online') : 'Offline'}
          </div>
        )}
        <h2 class="mt-1.5 text-xl font-semibold tracking-tight text-balance">{say}</h2>
        {known && !online && !isPending && here.length > 0 && (
          <p class="text-muted">{plural(here.length, 'device is', 'devices are')} still connected to your network.</p>
        )}
        {uplink?.address && (
          <p class="mt-0.5 text-muted">
            {viaLan ? `${label} address` : 'WAN'} <span class="font-mono text-xs">{uplink.address}</span>
            {uplink.gateway && ` · via ${uplink.gateway}`}
            {!viaLan && uplink.proto && ` · ${PROTO_LABEL[uplink.proto] ?? uplink.proto}`}
          </p>
        )}
        {way.notes.map((n) => (
          <p key={n} class="mt-0.5 text-muted">
            {n}
          </p>
        ))}
        <div class="mt-4 flex gap-8">
          {SERIES.map((s, i) => (
            <div key={s.label}>
              <div class="flex items-center gap-1.5 text-xs text-muted">
                <span class="h-[3px] w-2.5 rounded-full" style={{ background: `var(${s.color})` }} />
                {s.label}
              </div>
              <BigRate v={i ? tp.latest?.tx : tp.latest?.rx} />
            </div>
          ))}
        </div>
      </div>
      <NetworkPath online={known && online} wanUp={known && !!uplink?.up && !!uplink.gateway} vpn={way.vpnNode} gateway={board.data?.hostname ?? 'Gateway'} clients={here} aps={aps} />
    </section>
  );
}

type Branch = {
  key: string;
  icon: JSX.Element;
  label: string;
  sub: string;
  href: string;
  /** Navigation state for the link, e.g. which Client Devices filter to open on. */
  state?: object;
  up: boolean;
  busy: boolean;
};

// Diagram coordinates: a 600 x 168 box stretched to the hero's width.
const W = 600;
const H = 168;
const INTERNET_X = 36;
const GATEWAY_X = 220;
/** The VPN service, between the two, when every device goes through it. */
const VPN_X = 128;
const BRANCH_X = 420;
const MID_Y = 70;

/**
 * Internet -> gateway -> where the devices are: the gateway's WiFi, its wired
 * ports and each access point. Dashes run along a link while it carries
 * devices; a dead link is a faint dashed line.
 */
function NetworkPath({
  online,
  wanUp,
  vpn,
  gateway,
  clients,
  aps,
}: {
  online: boolean;
  /** The internet connection itself (with a VPN service in between, it can be up while devices are cut off). */
  wanUp: boolean;
  /** The VPN service, when every device's traffic goes through it: a stop between the internet and the gateway. */
  vpn?: { up: boolean | undefined };
  gateway: string;
  clients: Client[];
  aps: { mac: string; name: string; online: boolean }[];
}) {
  const { wifi, wirelessError } = useClients();
  const onGatewayWifi = clients.filter((c) => c.wireless && !c.wireless.ap).length;
  // Wired devices on an access point's ports count under that access point;
  // devices behind a repeater (on its WiFi or its ports) are not wired here.
  const wired = clients.filter((c) => !c.wireless && !c.wired?.ap && !c.via).length;
  let branches: Branch[] = [
    ...(!wirelessError && (wifi?.wlans.length || onGatewayWifi)
      ? [
          {
            key: 'wifi',
            icon: <IconWifi size={16} />,
            label: 'WiFi',
            sub: plural(onGatewayWifi, 'device'),
            href: '/clients',
            state: clientsShowing('wireless'),
            up: true,
            busy: onGatewayWifi > 0,
          },
        ]
      : []),
    {
      key: 'wired',
      icon: <IconEthernet size={16} />,
      label: 'Wired',
      sub: plural(wired, 'device'),
      href: '/clients',
      state: clientsShowing('wired'),
      up: true,
      busy: wired > 0,
    },
    ...aps.map((d) => {
      const n = clients.filter((c) => c.wireless?.ap?.mac === d.mac || (!c.wireless && c.wired?.ap?.mac === d.mac)).length;
      return {
        key: d.mac,
        icon: <IconAccessPoint size={16} />,
        label: d.name,
        sub: d.online ? plural(n, 'device') : 'Offline',
        href: `/devices/${d.mac}`,
        up: d.online,
        busy: d.online && n > 0,
      };
    }),
  ];
  if (branches.length > 4) {
    const rest = branches.length - 3;
    branches = [
      ...branches.slice(0, 3),
      {
        key: 'more',
        icon: <IconAccessPoint size={16} />,
        label: `${rest} more`,
        sub: 'access points',
        href: '/devices',
        up: true,
        busy: false,
      },
    ];
  }
  const step = branches.length > 1 ? Math.min(56, (H - 44) / (branches.length - 1)) : 0;
  const ys = branches.map((_, i) => MID_Y + (i - (branches.length - 1) / 2) * step);
  const curve = (x1: number, y1: number, x2: number, y2: number) =>
    `M${x1},${y1}C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
  const at = (x: number, y: number) => ({
    left: `${(x / W) * 100}%`,
    top: `${y}px`,
  });

  return (
    <div class="relative hidden h-[168px] sm:block" aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" class="absolute inset-0 size-full" fill="none" stroke-width="2">
        {[
          ...(vpn
            ? [
                { d: curve(INTERNET_X, MID_Y, VPN_X, MID_Y), up: wanUp, busy: wanUp && vpn.up !== false, color: 'var(--accent)' },
                { d: curve(VPN_X, MID_Y, GATEWAY_X, MID_Y), up: vpn.up !== false, busy: online, color: 'var(--accent)' },
              ]
            : [
                {
                  d: curve(INTERNET_X, MID_Y, GATEWAY_X, MID_Y),
                  up: online,
                  busy: online,
                  color: 'var(--accent)',
                },
              ]),
          ...branches.map((b, i) => ({
            d: curve(GATEWAY_X, MID_Y, BRANCH_X, ys[i]!),
            up: b.up,
            busy: b.busy,
            color: 'var(--live)',
          })),
        ].map(({ d, up, busy, color }, i) => (
          <g key={i}>
            <path
              d={d}
              stroke={up ? 'var(--line-strong)' : 'var(--faint)'}
              stroke-dasharray={up ? undefined : '4 5'}
              vector-effect="non-scaling-stroke"
            />
            {busy && <path d={d} stroke={color} class="flow" vector-effect="non-scaling-stroke" />}
          </g>
        ))}
      </svg>
      <PathNode style={at(INTERNET_X, MID_Y)} href="/settings/internet" icon={<IconGlobe size={18} />} label="Internet" up={vpn ? wanUp : online} />
      {vpn && (
        <PathNode
          style={at(VPN_X, MID_Y)}
          href="/settings/vpn"
          icon={<IconVpn size={18} />}
          label="VPN Service"
          sub={vpn.up === undefined ? undefined : vpn.up ? 'Connected' : 'Down'}
          up={vpn.up !== false}
        />
      )}
      <PathNode style={at(GATEWAY_X, MID_Y)} href="/topology" icon={<IconRouter size={18} />} label={gateway} sub="Gateway" up main />
      {branches.map((b, i) => (
        <PathNode key={b.key} style={at(BRANCH_X, ys[i]!)} href={b.href} state={b.state} icon={b.icon} label={b.label} sub={b.sub} up={b.up} side />
      ))}
    </div>
  );
}

function PathNode({
  style,
  href,
  state,
  icon,
  label,
  sub,
  up,
  main,
  side,
}: {
  style: JSX.CSSProperties;
  href: string;
  state?: object;
  icon: ComponentChildren;
  label: string;
  sub?: string;
  up: boolean;
  main?: boolean;
  /** Label to the right of the node instead of under it. */
  side?: boolean;
}) {
  return (
    <Link href={href} state={state} tabIndex={-1} class="group absolute -translate-x-1/2 -translate-y-1/2" style={style}>
      <span
        class={cx(
          'relative grid place-items-center rounded-full border bg-surface transition-colors group-hover:border-accent',
          side ? 'size-9' : 'size-11',
          main ? 'border-accent text-accent' : up ? 'border-line-strong text-fg/75' : 'border-line text-faint',
        )}
      >
        {icon}
        <span class={cx('absolute -top-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-surface', up ? 'bg-ok' : 'bg-bad')} />
      </span>
      <span
        class={cx(
          'absolute text-xs leading-tight whitespace-nowrap',
          side ? 'top-1/2 left-full ml-2.5 -translate-y-1/2' : 'top-full left-1/2 mt-1.5 -translate-x-1/2 text-center',
        )}
      >
        <span class="block max-w-32 truncate font-medium group-hover:text-accent">{label}</span>
        {sub && <span class={cx('block', up ? 'text-muted' : 'text-bad')}>{sub}</span>}
      </span>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Gateway health: one strip, a reading per cell

function Reading({
  icon,
  label,
  value,
  trend,
  hint,
  children,
  class: cls,
}: {
  icon: ComponentChildren;
  label: string;
  value: ComponentChildren;
  trend?: number[];
  hint?: ComponentChildren;
  children?: ComponentChildren;
  class?: string;
}) {
  return (
    <div class={cx('min-w-0 bg-surface px-5 py-4', cls)}>
      <div class="flex items-center gap-1.5 text-xs text-muted">
        <span class="text-faint">{icon}</span>
        {label}
      </div>
      <div class="mt-1 flex items-end justify-between gap-3">
        <div class="truncate text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
        {trend && <Sparkline values={trend} class="hidden text-muted sm:block" />}
      </div>
      {children}
      {hint && <div class="mt-0.5 truncate text-xs text-muted">{hint}</div>}
    </div>
  );
}

function HealthStrip() {
  const board = useSystemBoard();
  const info = useSystemInfo();
  const { clients, isPending } = useClients();
  const aps = useManagedDevices().data ?? [];
  const sys = board.data && info.data ? normalizeSystem(board.data, info.data) : undefined;
  const load = info.data?.load.map((l) => l / 65536);
  const root = info.data?.root;
  const here = presentClients(clients);
  // Behind a repeater (MAC translation is a WiFi client's trick): over WiFi.
  const onWifi = here.filter((c) => c.wireless || c.via).length;
  // One clock for both trends: a sample each time system info arrives (every 10 s).
  const at = info.dataUpdatedAt;
  const cpuTrend = sample('cpu', load?.[0], at);
  const clientTrend = sample('clients', isPending ? undefined : here.length, at);
  const cells = aps.length ? 5 : 4;

  if (!sys)
    return (
      <Card class="lg:col-span-3">
        <Spinner />
      </Card>
    );
  return (
    <div
      aria-label="Gateway health"
      class={cx(
        'grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line shadow-card lg:col-span-3',
        cells === 5 ? 'xl:grid-cols-5' : 'xl:grid-cols-4',
      )}
    >
      <Reading
        icon={<IconClients size={14} />}
        label="Devices online"
        value={isPending ? '—' : here.length}
        trend={clientTrend}
        hint={!isPending && `${onWifi} WiFi · ${here.length - onWifi} wired`}
      />
      <Reading
        icon={<IconPulse size={14} />}
        label="CPU load"
        value={load?.[0]!.toFixed(2)}
        trend={cpuTrend}
        hint={load && `${load[1]!.toFixed(2)} · ${load[2]!.toFixed(2)} over 5 / 15 min`}
      />
      <Reading
        icon={<IconChip size={14} />}
        label="Memory"
        value={formatPercent(sys.memoryUsed)}
        hint={`of ${formatBytes(info.data!.memory.total)}`}
      >
        <div class="mt-1.5 max-w-40">
          <Meter value={sys.memoryUsed} tone={sys.memoryUsed > 0.85 ? 'warn' : 'neutral'} />
        </div>
      </Reading>
      <Reading
        icon={<IconPower size={14} />}
        label="Router up for"
        value={<span class="text-xl">{formatDuration(sys.uptime)}</span>}
        hint={`OpenWrt ${sys.version}${root ? ` · ${formatBytes(root.avail * 1024)} free` : ''}`}
      />
      {aps.length > 0 && (
        <Reading
          icon={<IconAccessPoint size={14} />}
          label="Access points"
          value={
            <>
              {aps.filter((d) => d.online).length}
              <span class="ml-1 text-sm font-medium tracking-normal text-muted">of {aps.length} online</span>
            </>
          }
          hint={plural(here.filter((c) => c.wireless?.ap).length, 'device') + ' on their WiFi'}
          class="col-span-2 xl:col-span-1"
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Internet traffic

function TrafficCard() {
  const ifaces = useInterfaces();
  const uplink = ifaces.data ? findUplink(ifaces.data) : undefined;
  const tp = useThroughput(uplink?.device);
  const speed = useSpeedTest().status.data?.history[0];

  return (
    <Card
      class="lg:col-span-2"
      title="Internet Traffic"
      icon={<IconInsights size={16} />}
      actions={
        <span class="flex items-center gap-3 text-muted">
          {SERIES.map((s) => (
            <span key={s.label} class="flex items-center gap-1.5">
              <span class="h-[3px] w-2.5 rounded-full" style={{ background: `var(${s.color})` }} />
              {s.label}
            </span>
          ))}
          <span class="hidden text-faint sm:inline">Last 10 minutes</span>
        </span>
      }
    >
      <TimeSeriesChart data={tp.data} series={THROUGHPUT_SERIES} height={200} formatValue={(v) => formatBitrate(v, 0)} />
      {tp.data[0].length < 2 && <p class="-mt-28 mb-24 text-center text-xs text-muted">Collecting throughput… (updates every 3 s)</p>}
      {speed && (
        <Link href="/settings/internet" class="mt-2 block text-xs text-muted hover:text-accent">
          Speed test {relativeTime(speed.at * 1000, Date.now())}: {formatBitrate(speed.download / 8, 0)} down,{' '}
          {formatBitrate(speed.upload / 8, 0)} up, {Math.round(speed.ping)} ms
        </Link>
      )}
    </Card>
  );
}

function GatewayCard({ wide }: { wide: boolean }) {
  const { sw } = useSwitch();
  const ports = [...(sw?.ports ?? [])].sort((a, b) => (a.role === 'wan' ? -1 : b.role === 'wan' ? 1 : 0));
  const ifaces = useInterfaces();
  const lan = ifaces.data?.interface.find((i) => i.interface === 'lan')?.['ipv4-address']?.[0];

  return (
    <Card
      class={wide ? 'lg:col-span-2' : undefined}
      title="Ports"
      icon={<IconEthernet size={16} />}
      actions={
        <Link href="/topology" class="text-accent hover:underline">
          Topology
        </Link>
      }
    >
      {!sw ? (
        <Spinner />
      ) : (
        <div class="flex flex-wrap items-center gap-x-6 gap-y-3">
          <PortPanel>
            {ports.map((p) => (
              <LivePortTile key={p.name} p={p} />
            ))}
          </PortPanel>
          <p class="text-xs text-muted">
            {ports.filter((p) => p.carrier).length} of {ports.length} ports linked
            {lan && (
              <>
                {' '}
                · LAN {lan.address}/{lan.mask}
              </>
            )}
            . ↓ download, ↑ upload through each port.
          </p>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// WiFi, networks

function WifiCard() {
  const { clients, wifi, wirelessError } = useClients();
  const exp = useMemo(() => averageExperience(clients), [clients]);
  const radios = useMemo(() => radioLanes(wifi, clients.filter(isPresent)).radios, [wifi, clients]);

  return (
    <Card
      title="WiFi"
      icon={<IconWifi size={16} />}
      actions={
        <Link href="/settings/wifi" class="text-accent hover:underline">
          Manage
        </Link>
      }
    >
      {wirelessError ? (
        <p class="text-muted">No wireless radios on this router.</p>
      ) : !wifi ? (
        <Spinner />
      ) : (
        <div class="space-y-3">
          <ul class="divide-y divide-line" aria-label="Radios">
            {radios.map((r) => (
              <li key={r.section} class="flex h-10 items-center gap-2.5">
                <Dot tone={r.enabled ? 'ok' : 'neutral'} />
                <span class="w-16 font-medium">{r.band}</span>
                <span class="min-w-0 flex-1 truncate text-xs text-muted">
                  {r.enabled ? [r.channel && `Ch ${r.channel}`, r.width].filter(Boolean).join(' · ') : 'Disabled'}
                </span>
                <span class="text-xs text-muted tabular-nums">{plural(deviceCount(r.clients), 'device')}</span>
              </li>
            ))}
          </ul>
          {wifi.wlans.length === 0 ? (
            <p class="text-muted">No WiFi networks configured.</p>
          ) : (
            <div class="flex flex-wrap gap-1.5">
              {wifi.wlans.map((w) => (
                <Pill key={w.id} tone={w.enabled && !w.radioOff ? 'accent' : 'neutral'}>
                  {w.ssid}
                </Pill>
              ))}
            </div>
          )}
          {exp && (
            <div class="flex items-center justify-between border-t border-line pt-3">
              <span class="text-muted">WiFi experience</span>
              <Pill tone={exp.tone}>
                {exp.score} · {exp.label}
              </Pill>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function NetworksCard() {
  const { clients, subnets } = useClients();
  const online = presentClients(clients);
  return (
    <Card
      title="Networks"
      icon={<IconNetwork size={16} />}
      actions={
        <Link href="/settings/networks" class="text-accent hover:underline">
          Manage
        </Link>
      }
    >
      {subnets.length === 0 ? (
        <Spinner />
      ) : (
        <ul class="divide-y divide-line">
          {subnets.map((s) => (
            <li key={s.network} class="flex h-11 items-center gap-2.5">
              <div class="min-w-0 flex-1">
                <div class="truncate font-medium">{networkLabel(s.network)}</div>
                <div class="font-mono text-xs text-muted">
                  {s.address}/{s.prefix}
                </div>
              </div>
              <span class="text-xs text-muted tabular-nums">{plural(online.filter((c) => c.network === s.network).length, 'device')}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Activity

const NOTEWORTHY: NetEvent['kind'][] = ['client-connected', 'client-disconnected', 'wrong-password', 'dhcp-refused'];

/** Recognized events worth a dashboard line: important ones, warnings, client comings and goings. */
export function recentEvents(events: NetEvent[], n = 6) {
  return collapseRepeats(
    events.filter((e) => !e.raw && (e.important || e.severity === 'warning' || e.severity === 'error' || NOTEWORTHY.includes(e.kind))),
  ).slice(0, n);
}

function RecentEvents() {
  const { events, skew, log } = useEvents();
  const rows = useMemo(() => recentEvents(events), [events]);
  const now = Date.now();
  return (
    <Card
      icon={<IconBell size={16} />}
      title="Activity"
      flush
      actions={
        <Link href="/logs" class="text-accent hover:underline">
          System Log
        </Link>
      }
    >
      {log.isPending ? (
        <div class="p-4">
          <Spinner />
        </div>
      ) : log.error ? (
        <Empty>Could not read the router's log.</Empty>
      ) : rows.length === 0 ? (
        <Empty>No notable events in the router's log.</Empty>
      ) : (
        <ul class="divide-y divide-line" aria-label="Recent events">
          {rows.map(({ event, count }) => (
            <EventRow key={event.id} event={event} count={count} skew={skew} now={now} relative />
          ))}
        </ul>
      )}
    </Card>
  );
}

/** The most active clients: usage since netui was opened, from the connection table. */
function TopClients() {
  const { clients, traffic } = useClientDetails({ traffic: true });
  const top = useMemo(
    () => topClientsByUsage(clients, clientAddresses, traffic.hosts, 5),
    // traffic mutates in place; its version marks a new sample.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clients, traffic.version],
  );
  const most = top[0]?.total ?? 1;
  return (
    <Card
      class="lg:col-span-2"
      title="Top Clients"
      icon={<IconClients size={16} />}
      actions={
        <Link href="/clients" class="text-accent hover:underline">
          All Clients
        </Link>
      }
    >
      {top.length === 0 ? (
        <Empty>Collecting usage from the connection table…</Empty>
      ) : (
        <ul class="divide-y divide-line" aria-label="Top clients">
          {top.map(({ client: c, total, rate: r }) => (
            <li key={c.mac}>
              <Link href={`/clients/${c.mac}`} class="group flex h-12 items-center gap-3">
                <span class="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-subtle">
                  <ClientIcon c={c} />
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block truncate font-medium group-hover:text-accent">{displayName(c)}</span>
                  <span class="block truncate text-xs text-muted">
                    {c.wireless ? (c.wireless.ap?.name ?? c.wireless.ssid) : 'Wired'}
                    {c.network && ` · ${networkLabel(c.network)}`}
                    {r > 0 && ` · ${formatBitrate(r, 1)} now`}
                  </span>
                </span>
                <span class="w-28 shrink-0 text-right sm:w-44">
                  <span class="block text-xs font-semibold tabular-nums">{formatBytes(total)}</span>
                  <span class="mt-1 block h-1 overflow-hidden rounded-full bg-subtle">
                    <span
                      class="block h-full rounded-full bg-linear-to-r from-accent to-live transition-[width] duration-700"
                      style={{ width: `${Math.max(4, (total / most) * 100)}%` }}
                    />
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/**
 * Adopted access points, managed or monitored: online and their WiFi clients.
 * The same device list and clients the rest of the page polls; nothing extra is relayed.
 */
function AccessPoints() {
  const aps = useManagedDevices().data ?? [];
  const { clients } = useClients();
  if (!aps.length) return null;
  const sorted = [...aps].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return (
    <Card
      title="Access Points"
      icon={<IconAccessPoint size={16} />}
      actions={
        <Link href="/devices" class="text-accent hover:underline">
          Devices
        </Link>
      }
    >
      <ul class="divide-y divide-line" aria-label="Access Points">
        {sorted.map((d) => (
          <li key={d.mac}>
            <Link href={`/devices/${d.mac}`} class="flex h-10 items-center gap-2.5 hover:text-accent">
              <Dot tone={d.online ? 'ok' : 'bad'} />
              <span class="min-w-0 flex-1 truncate font-medium">{d.name}</span>
              {d.monitor && <span class="text-xs text-muted">Monitored</span>}
              <Pill>{d.online ? clients.filter((c) => c.wireless?.ap?.mac === d.mac && !isOffline(c)).length : '—'}</Pill>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function DashboardPage() {
  const ifaces = useInterfaces();
  const board = useSystemBoard();
  const hasAps = !!useManagedDevices().data?.length;
  return (
    <Page title="Dashboard">
      <LoadError error={firstError(ifaces, board)} />
      <div class="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <SetupBanner />
        <Suspense fallback={null}>
          <HealthBanner />
        </Suspense>
        <Hero />
        <HealthStrip />
        <TrafficCard />
        <RecentEvents />
        <TopClients />
        <WifiCard />
        {/* With access points: ports, access points, networks; without: wide ports, networks. */}
        <GatewayCard wide={!hasAps} />
        <AccessPoints />
        <NetworksCard />
      </div>
    </Page>
  );
}
