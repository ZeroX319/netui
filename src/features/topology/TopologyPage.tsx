import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Link } from 'wouter-preact';
import {
  firstError,
  useBridgeHosts,
  useDeviceLinks,
  useUci,
  useDeviceRadios,
  useInterfaces,
  useManagedDevices,
  useSystemBoard,
  useSystemInfo,
  useAwgInstances,
  useWgInstances,
} from '../../api/queries';
import { uplinkLabel, uplinkOf } from '../../model/mesh';
import type { ManagedDevice } from '../../api/types';
import { clientRate, useClientDetails, useSwitch, type ClientRate } from '../../model/hooks';
import { BRIDGE_FRESH_S, displayName } from '../../model/clients';
import { readMultiWan, WAN2_STATE } from '../../model/multiwan';
import { findUplink, lanUplink, networkLabel, normalizeSystem, wanNetworks } from '../../model/network';
import { onSwitchPorts } from '../../model/switchChip';
import { buildTopology, clientsOfAp, deviceCount, type TopoClient, type TopoPort, type TopoRadio } from '../../model/topology';
import { interfaceUplink, topoVpn, topoWan2 } from '../../model/topologyUplinks';
import { assignedDevices } from '../../model/wanRules';
import { normalizeMac } from '../../lib/mac';
import { compactRate, formatDuration } from '../../lib/format';
import { IconAccessPoint, IconClients, IconEthernet, IconGlobe, IconRouter, IconVpn, IconWifi, SignalBars } from '../../components/icons';
import { PortSocket, RateText, speedText, usePortRate } from '../../components/PortTile';
import { Dot, LoadError, Page, Pill, Spinner, cx } from '../../components/ui';

// Topology, drawn like the dashboard's connection card: round nodes with a
// status dot, curved links between them, and dashes running along a link
// while it carries devices. Top down: the internet (with a second internet
// line or a VPN service, one column per way out, each saying what it carries),
// the gateway, then a column
// per branch (the wired ports, each radio, each access point) with its devices
// listed under it. A radio with nothing on it is no branch: the gateway names
// it in one line. On a phone the same tree runs down the left edge. The links
// are measured from the laid-out nodes (data-node), so the layout stays plain
// HTML.

type Tone = 'up' | 'down' | 'off';

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * A round node; `node` names it for the links. `live` (up and carrying
 * devices) fills it with the brand's soft blue, so the busy parts stand out.
 */
function Bead({
  node,
  icon,
  tone,
  main,
  live,
  size = 'md',
}: {
  node: string;
  icon: ComponentChildren;
  tone: Tone;
  main?: boolean;
  live?: boolean;
  size?: 'md' | 'lg';
}) {
  return (
    <span
      data-node={node}
      class={cx(
        'relative grid shrink-0 place-items-center rounded-full border transition-colors',
        size === 'lg' ? 'size-14' : 'size-11',
        main
          ? 'border-accent bg-accent-soft text-accent'
          : tone === 'up' && live
            ? 'border-accent/40 bg-accent-soft text-accent'
            : tone === 'off'
              ? 'border-line bg-surface text-faint'
              : 'border-line-strong bg-surface text-fg',
      )}
    >
      {icon}
      <span
        class={cx(
          'absolute -top-0.5 -right-0.5 size-3 rounded-full ring-2 ring-surface',
          tone === 'up' ? 'bg-ok' : tone === 'down' ? 'bg-bad' : 'bg-faint',
        )}
      />
    </span>
  );
}

/** Each device's current rate by MAC, the same figure as on Client Devices. */
const Rates = createContext<(mac: string) => ClientRate | undefined>(() => undefined);

/** Download and upload apart where known, else both together. */
function ChipRate({ r }: { r: ClientRate | undefined }) {
  if (r && (r.down != null || r.up != null)) return <RateText rate={{ down: r.down ?? null, up: r.up ?? null }} />;
  if (r?.both == null) return null;
  return (
    <span class="whitespace-nowrap tabular-nums" title="Download and upload combined">
      <span class="text-accent">⇅</span> {compactRate(r.both)}
    </span>
  );
}

function ClientChip({ c, hidePort, hideRate, behind }: { c: TopoClient; hidePort?: boolean; hideRate?: boolean; behind?: string }) {
  const r = useContext(Rates)(c.mac);
  return (
    <Link
      href={`/clients/${c.mac}`}
      title={[c.name, c.ip, c.port && (c.port === 'mesh' ? 'through the mesh' : `port ${c.port}`), c.ssid, behind && `through ${behind}`]
        .filter(Boolean)
        .join(' · ')}
      class="flex w-60 max-w-full flex-col gap-0.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 shadow-card transition-colors hover:border-accent hover:text-accent md:w-full"
    >
      <span class="flex items-center gap-1.5">
        {c.signal != null ? (
          <SignalBars dbm={c.signal} />
        ) : behind ? (
          // Its WiFi or a cable on the repeater: the router cannot tell.
          <IconClients size={13} class="shrink-0 text-muted" />
        ) : (
          <IconEthernet size={13} class="shrink-0 text-muted" />
        )}
        <span class="min-w-0 flex-1 truncate">{c.name}</span>
        {c.port && !hidePort && <span class="shrink-0 font-mono text-[11px] text-muted">{c.port}</span>}
      </span>
      <span class="flex items-center gap-2 text-[11px] text-muted">
        <span class="min-w-0 flex-1 truncate font-mono">{c.ip ?? 'No IPv4 address'}</span>
        {!hideRate && <ChipRate r={r} />}
      </span>
    </Link>
  );
}

/** An access point plugged into a port: it has its own column further on. */
function ApChip({ d }: { d: ManagedDevice }) {
  return (
    <Link
      href={`/devices/${d.mac}`}
      class="flex w-60 max-w-full flex-col gap-0.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 shadow-card transition-colors hover:border-accent hover:text-accent md:w-full"
    >
      <span class="flex items-center gap-1.5">
        <IconAccessPoint size={13} class="shrink-0 text-muted" />
        <span class="min-w-0 flex-1 truncate">{d.name}</span>
      </span>
      <span class="flex items-center gap-2 text-[11px] text-muted">
        <span class="min-w-0 flex-1 truncate font-mono">{d.ip ?? 'No IPv4 address'}</span>
        <span>Access point</span>
      </span>
    </Link>
  );
}

/** One of the gateway's ports with what is plugged into it, hanging below it. */
function PortRow({ p, clients, aps }: { p: TopoPort; clients: TopoClient[]; aps: ManagedDevice[] }) {
  const rate = usePortRate(p);
  const tone = p.role === 'wan' ? 'text-accent' : 'text-ok';
  const any = clients.length > 0 || aps.length > 0;
  return (
    <section aria-label={`Port ${p.label}`}>
      <Link href="/settings/ports" aria-label={`Port ${p.label} settings`} class="flex items-center gap-2.5 rounded-lg p-1 hover:bg-fg/5">
        <PortSocket p={p} rate={rate} width={36} />
        <span class="min-w-0 flex-1 leading-tight">
          <span class="block font-semibold">{p.label}</span>
          <span class={cx('block text-xs', tone)}>{speedText(p.speed)}</span>
        </span>
        {rate && <RateText rate={rate} class="text-xs" />}
      </Link>
      {any && (
        <div class="mt-1 ml-[22px] space-y-1.5 border-l border-line-strong pl-3">
          {aps.map((d) => (
            <ApChip key={d.mac} d={d} />
          ))}
          {clients.length > 0 && <Chips clients={clients} hidePort hideRate={!!rate && clients.length === 1 && aps.length === 0} />}
        </div>
      )}
    </section>
  );
}

/**
 * The gateway's ports, each with the devices heard on it right below; ports
 * without a link on one line; wired devices on no linked port of the list
 * (behind the mesh, a swconfig VLAN device, no bridge table, a cable just
 * pulled) after them.
 */
function WiredPorts({ ports, wired, apOnPort }: { ports: TopoPort[]; wired: TopoClient[]; apOnPort: Map<string, ManagedDevice[]> }) {
  const linked = ports.filter((p) => p.carrier);
  const empty = ports.filter((p) => !p.carrier);
  // Also a device still remembered on a port that has just lost its link.
  const names = new Set(linked.map((p) => p.name));
  const elsewhere = wired.filter((c) => !c.port || !names.has(c.port));
  const otherLabel = linked.length ? 'Other wired devices' : 'Wired devices';
  return (
    <div class="space-y-2">
      <div class="space-y-2" aria-label="Ports">
        {linked.map((p) => (
          <PortRow key={p.name} p={p} clients={wired.filter((c) => c.port === p.name)} aps={apOnPort.get(p.name) ?? []} />
        ))}
        {empty.length > 0 && (
          <Link href="/settings/ports" class="flex items-center gap-2.5 rounded-lg p-1 text-xs text-faint hover:bg-fg/5">
            <PortSocket p={empty[0]!} width={36} />
            <span>Not plugged in: {empty.map((p) => p.label).join(', ')}</span>
          </Link>
        )}
      </div>
      {elsewhere.length > 0 && (
        <section aria-label={otherLabel} class="pt-1">
          <h3 class="mb-1.5 text-xs font-semibold text-muted">{otherLabel}</h3>
          <Chips clients={elsewhere} />
        </section>
      )}
    </div>
  );
}

/** What a lane's devices move together, from the ones whose download and upload are known apart. */
function LaneRate({ clients }: { clients: TopoClient[] }) {
  const rateOf = useContext(Rates);
  let down = 0;
  let up = 0;
  let known = false;
  for (const c of clients) {
    const r = rateOf(c.mac);
    if (r?.down == null && r?.up == null) continue;
    known = true;
    down += r.down ?? 0;
    up += r.up ?? 0;
  }
  return known ? <RateText rate={{ down, up }} /> : null;
}

function Chips({
  clients,
  empty = 'No devices connected.',
  hidePort,
  hideRate,
}: {
  clients: TopoClient[];
  empty?: string;
  /** Drawn under its port already. */
  hidePort?: boolean;
  /** Alone on its port, whose rate is shown already. */
  hideRate?: boolean;
}) {
  if (clients.length === 0) return <p class="text-xs text-faint">{empty}</p>;
  return (
    <ul class="flex flex-wrap gap-1.5 md:flex-col md:flex-nowrap">
      {clients.map((c) => (
        <li key={c.mac}>
          <ClientChip c={c} hidePort={hidePort} hideRate={hideRate} />
          {c.behind && (
            // Behind a repeater: they reach the router through its link.
            <ul aria-label={`Behind ${c.name}`} class="mt-1.5 ml-3 flex flex-col gap-1.5 border-l border-line pl-2">
              {c.behind.map((b) => (
                <li key={b.mac}>
                  <ClientChip c={b} behind={c.name} />
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

/** One branch off the gateway: its node, what it is, and the devices on it (a column on wide screens). */
function Lane({
  node,
  icon,
  tone,
  live,
  title,
  href,
  label,
  meta,
  count,
  extra,
  rate,
  children,
}: {
  node: string;
  icon: ComponentChildren;
  tone: Tone;
  live?: boolean;
  title: ComponentChildren;
  href?: string;
  label?: string;
  meta?: ComponentChildren;
  count?: ComponentChildren;
  extra?: ComponentChildren;
  /** What its devices move now. */
  rate?: ComponentChildren;
  children?: ComponentChildren;
}) {
  return (
    <section class="flex items-start gap-3 md:w-64 md:shrink-0 md:flex-col md:items-center md:gap-2.5">
      <Bead node={node} icon={icon} tone={tone} live={live} />
      <div class="min-w-0 flex-1 md:w-full">
        <header class="md:text-center">
          {href ? (
            <Link href={href} aria-label={label} class="font-semibold hover:text-accent">
              {title}
            </Link>
          ) : (
            <span class="font-semibold">{title}</span>
          )}
          <div class="text-xs text-muted">
            {meta}
            {meta && count != null && ' · '}
            {count}
          </div>
          {rate && <div class="text-xs">{rate}</div>}
        </header>
        {extra && <div class="mt-2 md:flex md:justify-center">{extra}</div>}
        {children && <div class="mt-3">{children}</div>}
      </div>
    </section>
  );
}

function Ssids({ ssids, empty }: { ssids: string[]; empty: string }) {
  if (ssids.length === 0) return <p class="text-xs text-faint">{empty}</p>;
  return (
    <div class="flex flex-wrap gap-1 md:justify-center">
      {ssids.map((s) => (
        <Pill key={s} tone="accent">
          {s}
        </Pill>
      ))}
    </div>
  );
}

function RadioLane({ r }: { r: TopoRadio }) {
  return (
    <Lane
      node={`radio:${r.section}`}
      icon={<IconWifi size={18} />}
      tone={r.enabled ? 'up' : 'off'}
      live={r.clients.length > 0}
      title={`${r.band} Radio`}
      href="/settings/wifi"
      label={`${r.band} radio settings`}
      meta={r.enabled ? [r.channel && `Channel ${r.channel}`, r.width].filter(Boolean).join(' · ') : 'Disabled'}
      count={plural(deviceCount(r.clients), 'device')}
      rate={<LaneRate clients={r.clients} />}
      extra={<Ssids ssids={r.ssids} empty="No WiFi network on this radio." />}
    >
      <Chips clients={r.clients} />
    </Lane>
  );
}

/** An adopted access point: its WiFi, how it is connected, and the devices on it. */
function AccessPointLane({ d, clients }: { d: ManagedDevice; clients: TopoClient[] }) {
  const radios = useDeviceRadios(d.mac, d.online);
  const links = useDeviceLinks(d.mac, d.online);
  const uplink = uplinkOf(links.data, radios.data);
  const ssids = [
    ...new Set(
      (radios.data ?? [])
        .filter((r) => !r.mesh)
        .map((r) => r.info.ssid)
        .filter((s): s is string => !!s),
    ),
  ];
  return (
    <Lane
      node={`ap:${d.mac}`}
      icon={<IconAccessPoint size={18} />}
      tone={d.online ? 'up' : 'down'}
      live={clients.length > 0}
      title={d.name}
      href={`/devices/${d.mac}`}
      label={`${d.name} details`}
      meta={d.online && uplink.kind !== 'unknown' ? uplinkLabel(uplink) : [d.model, d.ip].filter(Boolean).join(' · ')}
      count={d.online ? plural(deviceCount(clients), 'device') : <span class="text-bad">Offline</span>}
      rate={d.online && <LaneRate clients={clients} />}
      extra={d.online ? <Ssids ssids={ssids} empty="No WiFi broadcasting." /> : <p class="text-xs text-faint">Not reachable.</p>}
    >
      {d.online && <Chips clients={clients} />}
    </Lane>
  );
}

type StatusTone = 'ok' | 'warn' | 'bad' | 'neutral';
const STATUS_TEXT: Record<StatusTone, string> = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', neutral: 'text-muted' };

/** One way out to the internet (WAN1, WAN2, the VPN service): a column above the gateway, a row on a phone. */
function UplinkNode({
  node,
  href,
  label,
  icon,
  title,
  status,
  tone,
  line,
  carries,
}: {
  node: string;
  href: string;
  label: string;
  icon: ComponentChildren;
  title: string;
  status: string;
  tone: StatusTone;
  line?: string;
  carries: string[];
}) {
  return (
    <Link href={href} aria-label={label} class="group flex items-start gap-3 md:w-56 md:flex-col md:items-center md:text-center">
      <Bead node={node} icon={icon} tone={tone === 'ok' ? 'up' : tone === 'bad' ? 'down' : 'off'} live={tone === 'ok'} size="lg" />
      <span class="min-w-0">
        <span class="block font-semibold group-hover:text-accent">{title}</span>
        <span class={cx('inline-flex items-center gap-1.5 text-xs font-medium', STATUS_TEXT[tone])}>
          <Dot tone={tone} pulse={tone === 'ok'} />
          <span>{status}</span>
        </span>
        {line && <span class="block text-xs break-words text-muted">{line}</span>}
        {carries.map((t) => (
          <span key={t} class="block text-xs text-muted">
            <span class="text-faint">Carries:</span> {t}
          </span>
        ))}
      </span>
      {/* On wide screens its link leaves from below the text, not through it. */}
      <span data-node-out={node} class="hidden size-px md:mt-1 md:block" aria-hidden="true" />
    </Link>
  );
}

/**
 * A node on the center line (wide screens) with its label beside it. The label
 * is part of the layout, so one that wraps makes room for itself instead of
 * running out of the top of the page; the spacer, as wide as the label, keeps
 * the node centered.
 */
function Trunk({ href, label, bead, children }: { href: string; label: string; bead: ComponentChildren; children: ComponentChildren }) {
  return (
    <div class="flex items-center gap-3 self-start md:self-center">
      <span class="hidden w-64 shrink-0 md:block" aria-hidden="true" />
      <Link href={href} aria-label={label} class="group flex min-w-0 items-center gap-3">
        {bead}
        <span class="min-w-0 md:w-64 md:shrink-0">{children}</span>
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The links, measured from the nodes once they are laid out.

type Wire = { from: string; to: string; up: boolean; busy: boolean; color: string };
type Pt = { x: number; y: number };

/**
 * Top down (`down`): an S from one node down into the next. On a phone: down
 * the spine, then a rounded elbow across into the node.
 */
export function wirePath(s: Pt, t: Pt, down: boolean): string {
  if (Math.abs(t.x - s.x) < 1) return `M${s.x},${s.y}V${t.y}`;
  if (down) {
    // A short drop first, so the fan starts below the node's label.
    const y0 = Math.min(s.y + 12, t.y);
    const my = (y0 + t.y) / 2;
    return `M${s.x},${s.y}V${y0}C${s.x},${my} ${t.x},${my} ${t.x},${t.y}`;
  }
  const r = Math.min(14, Math.abs(t.y - s.y), Math.abs(t.x - s.x));
  const dir = t.x > s.x ? 1 : -1;
  return `M${s.x},${s.y}V${t.y - r}Q${s.x},${t.y} ${s.x + dir * r},${t.y}H${t.x}`;
}

function useWires(box: { current: HTMLDivElement | null }, wires: Wire[]) {
  const [paths, setPaths] = useState<(Wire & { d: string })[]>([]);
  const key = wires.map((w) => `${w.from}>${w.to}:${+w.up}${+w.busy}`).join('|');
  const latest = useRef(wires);
  latest.current = wires;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const draw = () => {
      const base = el.getBoundingClientRect();
      // The columns sit side by side from md (768 px) up, as the classes below say.
      const down = typeof matchMedia === 'function' && matchMedia('(min-width: 768px)').matches;
      const at = (id: string): (Pt & { r: number }) | undefined => {
        // A node whose label sits under it gives its link a start point below the label.
        const out = down ? el.querySelector<HTMLElement>(`[data-node-out="${id}"]`) : null;
        if (out && out.offsetParent) {
          const r = out.getBoundingClientRect();
          return { x: r.left - base.left + r.width / 2, y: r.top - base.top, r: 0 };
        }
        const n = el.querySelector(`[data-node="${CSS.escape(id)}"]`);
        if (!n) return undefined;
        const r = n.getBoundingClientRect();
        return { x: r.left - base.left + r.width / 2, y: r.top - base.top + r.height / 2, r: r.height / 2 };
      };
      setPaths(
        latest.current.flatMap((w) => {
          const s = at(w.from);
          const t = at(w.to);
          if (!s || !t) return [];
          // Top down, a link leaves the bottom of a node and enters the top of the next.
          return [{ ...w, d: down ? wirePath({ x: s.x, y: s.y + s.r }, { x: t.x, y: t.y - t.r }, true) : wirePath(s, t, false) }];
        }),
      );
    };
    draw();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(draw) : undefined;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [key]);
  return paths;
}

// ---------------------------------------------------------------------------

export function TopologyPage() {
  const ifaces = useInterfaces();
  const board = useSystemBoard();
  const info = useSystemInfo();
  const { sw, chip, error: swError } = useSwitch();
  const { clients, wifi } = useClientDetails();
  // Rates move with every reading (station, port and connection counters):
  // looked up fresh on each render, which every one of those polls causes.
  const byMac = useMemo(() => new Map(clients.map((c) => [c.mac, c])), [clients]);
  const rateOf = (mac: string) => {
    const c = byMac.get(mac);
    return c && clientRate(c);
  };
  const aps = useManagedDevices();
  // An access point reaches the internet through a LAN network (another router's).
  const firewall = useUci('firewall');
  // The VPN service, drawn next to the internet connection (no WireGuard: no column).
  const network = useUci('network');
  const dhcp = useUci('dhcp');
  const wg = useWgInstances();
  // Multi-WAN's second connection, drawn next to the first (no mwan3: no column).
  const mwan3 = useUci('mwan3');
  const wireless = useUci('wireless');

  const wan2 = useMemo(() => {
    if (!network.data || !mwan3.data) return undefined;
    const w1 = ifaces.data ? interfaceUplink(ifaces.data, 'wan') : undefined;
    return topoWan2(
      readMultiWan(network.data, mwan3.data, wireless.data),
      ifaces.data ? interfaceUplink(ifaces.data, 'wanb') : undefined,
      assignedDevices(mwan3.data),
      (mac) => {
        const cl = clients.find((x) => x.mac.toLowerCase() === mac);
        return cl ? displayName(cl) : mac;
      },
      !!w1?.up && !!w1.gateway,
    );
  }, [network.data, mwan3.data, wireless.data, ifaces.data, clients]);

  const topo = useMemo(() => {
    const viaLan = ifaces.data ? lanUplink(ifaces.data, wanNetworks(firewall.data)) : undefined;
    // With WAN2 drawn too, the first column is always WAN1, whichever has the route.
    const wan1 = wan2 && ifaces.data ? interfaceUplink(ifaces.data, 'wan') : undefined;
    return buildTopology({
      system: board.data && info.data ? normalizeSystem(board.data, info.data) : undefined,
      uplink: viaLan ?? wan1 ?? (ifaces.data ? findUplink(ifaces.data) : undefined),
      viaLan: !!viaLan,
      sw,
      wifi,
      clients,
    });
  }, [board.data, info.data, ifaces.data, firewall.data, sw, wifi, clients, wan2]);

  // The VPN service's model loads only on a router that has one.
  const [vpnModel, setVpnModel] = useState<typeof import('../../model/vpnClient')>();
  const hasVpnClient = !!network.data?.vpnclient;
  useEffect(() => {
    if (hasVpnClient && !vpnModel) void import('../../model/vpnClient').then(setVpnModel);
  }, [hasVpnClient, vpnModel]);
  // AmneziaWG's live state too, where there is a VPN service (it speaks either protocol).
  const awg = useAwgInstances(10_000, hasVpnClient);
  const live = useMemo(() => ({ ...awg.data, ...wg.data }), [wg.data, awg.data]);
  const vpn = useMemo(() => {
    if (!network.data || !vpnModel) return undefined;
    const c = vpnModel.normalizeVpnClient(network.data, firewall.data, ifaces.data, live, Math.floor(Date.now() / 1000), dhcp.data);
    return topoVpn(
      c,
      (ip) => {
        const cl = clients.find((x) => x.ip === ip);
        return cl ? displayName(cl) : ip;
      },
      // Only the protocol the tunnel speaks counts as read.
      c?.amnezia ? awg.data != null : wg.data != null,
    );
  }, [vpnModel, network.data, firewall.data, ifaces.data, live, awg.data, wg.data, dhcp.data, clients]);

  const apList = useMemo(() => (aps.data ?? []).map((d) => ({ d, clients: clientsOfAp(clients, d.mac) })), [aps.data, clients]);

  const loading = !board.data || !ifaces.data;
  const wiredClients = useMemo(() => topo.wired.flatMap((g) => g.clients), [topo.wired]);
  const wiredCount = wiredClients.length;
  // Which of the gateway's ports each access point was heard on lately.
  const bridge = useBridgeHosts();
  const apOnPort = useMemo(() => {
    const byMac = new Map((aps.data ?? []).map((d) => [normalizeMac(d.mac), d]));
    const out = new Map<string, ManagedDevice[]>();
    // Behind an older switch chip, on the front port the chip learned it on.
    for (const h of onSwitchPorts(bridge.data, sw, chip) ?? []) {
      const d = byMac.get(normalizeMac(h.mac));
      if (d && h.age <= BRIDGE_FRESH_S && !out.get(h.port)?.includes(d)) out.set(h.port, [...(out.get(h.port) ?? []), d]);
    }
    return out;
  }, [aps.data, bridge.data, sw, chip]);
  const { internet, gateway } = topo;
  // A radio with nothing on it gets no column: a line on the gateway names it.
  const radios = topo.radios.filter((r) => !r.idle);
  const idleRadios = topo.radios.filter((r) => r.idle);

  const box = useRef<HTMLDivElement>(null);
  const wires = useWires(
    box,
    loading
      ? []
      : [
          { from: 'internet', to: 'gateway', up: internet.online, busy: internet.online, color: 'var(--accent)' },
          ...(wan2 ? [{ from: 'wan2', to: 'gateway', up: wan2.online, busy: wan2.online, color: 'var(--accent)' }] : []),
          ...(vpn ? [{ from: 'vpn', to: 'gateway', up: !!vpn.connected, busy: !!vpn.connected, color: 'var(--accent)' }] : []),
          { from: 'gateway', to: 'wired', up: true, busy: wiredCount > 0, color: 'var(--live)' },
          ...radios.map((r) => ({
            from: 'gateway',
            to: `radio:${r.section}`,
            up: r.enabled,
            busy: r.enabled && r.clients.length > 0,
            color: 'var(--live)',
          })),
          ...apList.map(({ d, clients: cs }) => ({
            from: 'gateway',
            to: `ap:${d.mac}`,
            up: d.online,
            busy: d.online && cs.length > 0,
            color: 'var(--live)',
          })),
          ...(topo.otherWireless.length ? [{ from: 'gateway', to: 'other', up: true, busy: true, color: 'var(--live)' }] : []),
        ],
  );

  const internetLine = internet.online
    ? `${internet.viaLan && internet.iface ? `Through the ${networkLabel(internet.iface)} · ` : ''}${internet.address ?? ''}${internet.gateway ? ` via ${internet.gateway}` : ''}`
    : internet.iface
      ? `No connection on ${internet.iface.toUpperCase()}`
      : 'No uplink configured';

  return (
    <Rates.Provider value={rateOf}>
      <Page title="Topology" subtitle="How the internet reaches every device: the gateway, its ports and radios, and the access points">
        <LoadError error={firstError(ifaces, board, info) ?? swError} />
        {loading ? (
          <div class="flex justify-center p-10">
            <Spinner />
          </div>
        ) : (
          /* pt-2: room for the top row's status dots, which sit above their
             circles; the scroll box clips at its own edge. */
          <div class="overflow-x-auto pt-2 pb-4">
            <div ref={box} class="relative md:mx-auto md:w-max md:min-w-full">
              <svg class="pointer-events-none absolute inset-0 size-full overflow-visible" fill="none" stroke-width="2" aria-hidden="true">
                {wires.map((w) => (
                  <g key={`${w.from}>${w.to}`}>
                    <path d={w.d} stroke={w.up ? 'var(--line-strong)' : 'var(--faint)'} stroke-dasharray={w.up ? undefined : '4 5'} />
                    {w.busy && <path d={w.d} stroke={w.color} class="flow" />}
                  </g>
                ))}
              </svg>

              <div class="relative flex flex-col gap-6 md:gap-12">
                {/* More than one way out: a column each, joining into the gateway. */}
                {wan2 || vpn ? (
                  <div class="flex flex-col gap-5 md:flex-row md:items-start md:justify-center md:gap-10">
                    <UplinkNode
                      node="internet"
                      href="/settings/internet"
                      label="Internet settings"
                      icon={<IconGlobe size={22} />}
                      title={wan2 ? 'WAN1' : 'Internet'}
                      status={internet.online ? 'Online' : 'Offline'}
                      tone={internet.online ? 'ok' : 'bad'}
                      line={internetLine}
                      carries={wan2 ? wan2.wan1 : vpn ? [vpn.rest] : []}
                    />
                    {wan2 && (
                      <UplinkNode
                        node="wan2"
                        href="/settings/internet"
                        label="Multi-WAN settings"
                        icon={<IconGlobe size={22} />}
                        title="WAN2"
                        status={WAN2_STATE[wan2.state].label}
                        tone={WAN2_STATE[wan2.state].tone as StatusTone}
                        line={wan2.online ? `${wan2.via} · ${wan2.address ?? ''}${wan2.gateway ? ` via ${wan2.gateway}` : ''}` : wan2.via}
                        carries={wan2.wan2}
                      />
                    )}
                    {vpn && (
                      <UplinkNode
                        node="vpn"
                        href="/settings/vpn"
                        label="VPN settings"
                        icon={<IconVpn size={22} />}
                        title="VPN Service"
                        status={vpn.connected === undefined ? 'No status' : vpn.connected ? 'Connected' : 'Connecting'}
                        tone={vpn.connected === undefined ? 'neutral' : vpn.connected ? 'ok' : 'warn'}
                        line={`${vpn.address ? `${vpn.address} via ` : ''}${vpn.endpoint}`}
                        carries={[vpn.carries]}
                      />
                    )}
                  </div>
                ) : (
                  /* On wide screens the nodes stand on the center line, their labels beside them. */
                  <Trunk
                    href="/settings/internet"
                    label="Internet settings"
                    bead={<Bead node="internet" icon={<IconGlobe size={22} />} tone={internet.online ? 'up' : 'down'} live size="lg" />}
                  >
                    <span class="block font-semibold group-hover:text-accent">Internet</span>
                    <span class={cx('inline-flex items-center gap-1.5 text-xs font-medium', internet.online ? 'text-ok' : 'text-bad')}>
                      <Dot tone={internet.online ? 'ok' : 'bad'} pulse={internet.online} />
                      <span>{internet.online ? 'Online' : 'Offline'}</span>
                    </span>
                    <span class="block text-xs break-words text-muted">{internetLine}</span>
                  </Trunk>
                )}

                <Trunk href="/" label="Gateway dashboard" bead={<Bead node="gateway" icon={<IconRouter size={24} />} tone="up" main size="lg" />}>
                  <span class="block font-semibold group-hover:text-accent">{gateway.name ?? 'Gateway'}</span>
                  <span class="block text-xs text-muted">
                    {[gateway.model, gateway.firmware && `OpenWrt ${gateway.firmware}`].filter(Boolean).join(' · ')}
                  </span>
                  {gateway.uptime != null && <span class="block text-xs text-muted">Up {formatDuration(gateway.uptime)}</span>}
                  {idleRadios.length > 0 && (
                    <span class="block text-xs text-faint">
                      {idleRadios.length === 1 ? 'Radio' : 'Radios'} not in use: {idleRadios.map((r) => r.band).join(', ')}
                    </span>
                  )}
                </Trunk>

                <div class="flex flex-col gap-5 pl-6 sm:pl-12 md:flex-row md:items-start md:justify-center md:gap-8 md:pl-0">
                  <Lane
                    node="wired"
                    icon={<IconEthernet size={18} />}
                    tone={topo.ports.some((p) => p.carrier) || wiredCount > 0 ? 'up' : 'off'}
                    live={wiredCount > 0}
                    title="Wired"
                    meta={
                      topo.ports.length ? `${topo.ports.filter((p) => p.carrier).length} of ${topo.ports.length} ports linked` : undefined
                    }
                    count={plural(wiredCount, 'device')}
                  >
                    {topo.ports.length === 0 && wiredClients.length === 0 ? (
                      <Chips clients={[]} empty="No wired devices." />
                    ) : (
                      <WiredPorts ports={topo.ports} wired={wiredClients} apOnPort={apOnPort} />
                    )}
                  </Lane>
                  {radios.map((r) => (
                    <RadioLane key={r.section} r={r} />
                  ))}
                  {apList.map(({ d, clients: cs }) => (
                    <AccessPointLane key={d.mac} d={d} clients={cs} />
                  ))}
                  {topo.otherWireless.length > 0 && (
                    <Lane
                      node="other"
                      icon={<IconWifi size={18} />}
                      tone="up"
                      live
                      title="Other Wireless"
                      count={plural(deviceCount(topo.otherWireless), 'device')}
                    >
                      <Chips clients={topo.otherWireless} />
                    </Lane>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </Page>
    </Rates.Provider>
  );
}
