import type { ComponentChildren } from 'preact';
import { Link } from 'wouter-preact';
import { useThroughput } from '../api/queries';
import { compactRate } from '../lib/format';
import { cx } from './ui';

/** The front panel the port sockets sit in; follows the theme. */
export function PortPanel({ children }: { children: ComponentChildren }) {
  return (
    <div class="inline-flex flex-wrap gap-1 rounded-md bg-port-panel p-2 ring-1 ring-line" aria-label="Ports">
      {children}
    </div>
  );
}

export interface TilePort {
  name: string;
  role: string;
  carrier: boolean;
  speed?: number;
  duplex?: string;
  wanLabel?: string;
  /** Network device whose counters are this port's traffic (see SwitchPort.counters). */
  counters?: string;
}

/** Bytes per second, as the device behind the port sees it (on WAN: the internet). */
export interface PortRate {
  down: number | null;
  up: number | null;
}

// Under this (bytes/s, = 1 Kbps) a direction counts as idle: no light, no flow.
const IDLE = 125;

const PINS = [0, 1, 2, 3, 4, 5, 6, 7];

export function speedText(mbps: number | undefined): string {
  if (!mbps) return 'Up';
  return mbps >= 1000 ? `${mbps / 1000} Gbps` : `${mbps} Mbps`;
}

/**
 * An RJ45 socket seen from the front: bezel with link and activity lights, the
 * keyed opening with its contacts. The link light is on with a link, the
 * activity light blinks while traffic flows.
 */
export function PortSocket({ p, rate, width = 50 }: { p: TilePort; rate?: PortRate | null; width?: number }) {
  const linked = p.carrier;
  const active = linked && ((rate?.down ?? 0) >= IDLE || (rate?.up ?? 0) >= IDLE);
  const wan = p.role === 'wan';
  return (
    <svg
      viewBox="0 0 44 34"
      width={width}
      height={(width * 34) / 44}
      aria-hidden="true"
      class={cx('overflow-visible', wan ? 'text-accent' : 'text-ok')}
    >
      <rect
        x=".75"
        y=".75"
        width="42.5"
        height="32.5"
        rx="6"
        stroke-width="1.5"
        class={cx('fill-port-socket', linked ? 'stroke-current' : 'stroke-line-strong')}
      />
      {/* Link light (as on the Ports page: a 100M link is what many devices can do, not a fault) and activity light. */}
      <rect
        x="5"
        y="4"
        width="7"
        height="3.5"
        rx="1"
        class={linked ? 'fill-current drop-shadow-[0_0_3px_currentColor]' : 'fill-line-strong'}
      />
      <rect
        x="32"
        y="4"
        width="7"
        height="3.5"
        rx="1"
        class={active ? 'port-blink fill-live drop-shadow-[0_0_3px_var(--live)]' : 'fill-line-strong'}
      />
      <path d="M7 14h6.5v-3.5h17V14H37v16H7z" class="fill-port-hole" />
      {PINS.map((i) => (
        <rect key={i} x={15.7 + i * 1.6} y="10.5" width=".9" height="4.5" fill={linked ? '#d9a93a' : '#7d8590'} />
      ))}
    </svg>
  );
}

/** A front-panel port socket; links to port settings. */
export function PortTile({
  p,
  rate,
  title,
}: {
  p: TilePort;
  /** Live rate; leave out where the page has none. */
  rate?: PortRate | null;
  title?: string;
}) {
  const label = p.role === 'wan' ? (p.wanLabel ?? 'WAN') : p.name;
  const link = p.carrier ? `${speedText(p.speed)}${p.duplex === 'half' ? ' half' : ''}` : 'no link';
  return (
    <Link
      href="/settings/ports"
      aria-label={`Port ${label}: ${p.carrier ? 'link up' : 'no link'}`}
      title={
        title ??
        `${p.name}: ${link}${rate && p.carrier ? ` · down ${compactRate(rate.down)}bps, up ${compactRate(rate.up)}bps` : ''}`
      }
      class="flex w-[60px] flex-col items-center rounded-lg pt-1.5 pb-1 text-[10px] leading-tight text-muted tabular-nums hover:bg-fg/5"
    >
      <PortSocket p={p} rate={rate} />
      <span class={cx('mt-1 font-semibold', p.carrier ? 'text-fg' : 'text-muted')}>{label}</span>
      <span class={p.carrier ? (p.role === 'wan' ? 'text-accent' : 'text-ok') : 'text-faint'}>{link}</span>
      {rate && p.carrier && (
        <>
          <span class="text-accent">↓ {compactRate(rate.down)}</span>
          <span class="text-live">↑ {compactRate(rate.up)}</span>
        </>
      )}
    </Link>
  );
}

/** A port's live rate from the 3 s device counters, or null until two readings exist. */
export function usePortRate(p: { name: string; role: string; counters?: string }): PortRate | null {
  const r = useThroughput(p.counters ?? p.name).latest;
  if (!r) return null;
  // rx on a port is what the device behind it sends; on the WAN, what the internet sends.
  return p.role === 'wan' ? { down: r.rx, up: r.tx } : { down: r.tx, up: r.rx };
}

/** "↓ 9.4M ↑ 245K" in the throughput chart's colors. */
export function RateText({ rate, class: className }: { rate: PortRate; class?: string }) {
  return (
    <span class={cx('whitespace-nowrap tabular-nums', className)}>
      <span class="text-accent">↓</span> {compactRate(rate.down)} <span class="text-live">↑</span> {compactRate(rate.up)}
    </span>
  );
}

/** A port tile with its live rate. */
export function LivePortTile({ p }: { p: TilePort }) {
  return <PortTile p={p} rate={usePortRate(p)} />;
}
