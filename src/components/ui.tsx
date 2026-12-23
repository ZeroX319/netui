import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useId } from 'preact/hooks';

// Shared presentational primitives: flat cards with 1px borders, dense 13px
// type, one brand blue for actions. Color carries meaning (status, live data),
// never decoration: card icons stay neutral.

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Layout

export function Page({
  title,
  actions,
  children,
  subtitle,
}: {
  title: string;
  subtitle?: ComponentChildren;
  actions?: ComponentChildren;
  children: ComponentChildren;
}) {
  // The browser tab names the page; leaving it (sign-out) puts back the plain name.
  useEffect(() => {
    document.title = `${title} · netui`;
    return () => {
      document.title = 'netui';
    };
  }, [title]);
  return (
    <div class="flex min-h-full flex-col">
      <header class="flex min-h-14 flex-wrap items-center gap-3 px-4 pt-6 pb-4 md:px-8">
        <div class="min-w-0 flex-1">
          <h1 class="text-2xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p class="mt-0.5 text-[13px] text-muted">{subtitle}</p>}
        </div>
        {actions && <div class="flex items-center gap-2">{actions}</div>}
      </header>
      <div class="flex-1 px-4 pb-8 md:px-8">{children}</div>
    </div>
  );
}

export function Card({
  title,
  actions,
  children,
  class: cls,
  flush,
  icon,
}: {
  title?: ComponentChildren;
  actions?: ComponentChildren;
  children: ComponentChildren;
  class?: string;
  /** No body padding, for tables. */
  flush?: boolean;
  /** Small neutral icon before the title. */
  icon?: ComponentChildren;
}) {
  return (
    <section class={cx('rounded-lg border border-line bg-surface shadow-card', flush && 'overflow-hidden', cls)}>
      {(title || actions) && (
        // The heading sits on its own band, ruled off from the content, with the
        // icon in a small neutral tile.
        <header class="flex min-h-14 items-center justify-between gap-2 border-b border-line px-5 py-2.5">
          <h2 class="flex items-center gap-2.5 text-[15px] font-semibold tracking-[-0.01em] text-fg">
            {icon && (
              <span class="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-subtle text-fg/80">{icon}</span>
            )}
            {title}
          </h2>
          {actions && <div class="flex items-center gap-2 text-xs">{actions}</div>}
        </header>
      )}
      <div class={flush ? '' : 'p-5'}>{children}</div>
    </section>
  );
}

/** Label/value rows, as in the device and client panels. */
export function Detail({ rows }: { rows: [ComponentChildren, ComponentChildren][] }) {
  return (
    <dl class="divide-y divide-line">
      {rows.map(([k, v], i) => (
        <div key={i} class="flex min-h-9 items-center justify-between gap-4 py-1.5">
          <dt class="shrink-0 text-muted">{k}</dt>
          <dd class="min-w-0 truncate text-right">{v ?? <span class="text-faint">—</span>}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ComponentChildren; hint?: ComponentChildren }) {
  return (
    <div class="min-w-0">
      <div class="text-xs font-medium text-muted">{label}</div>
      <div class="mt-0.5 truncate text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      {hint && <div class="truncate text-xs text-muted">{hint}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Controls

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const BUTTON: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-white hover:bg-accent-hover border-transparent shadow-sm shadow-accent/30',
  secondary: 'bg-surface text-fg border-line hover:border-line-strong hover:bg-hover',
  ghost: 'bg-transparent text-accent border-transparent hover:bg-accent-soft',
  danger: 'bg-surface text-bad border-line hover:border-bad hover:bg-bad-soft',
};

export function Button({
  variant = 'secondary',
  class: cls,
  children,
  ...rest
}: JSX.HTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  type?: 'button' | 'submit';
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      {...rest}
      class={cx(
        'inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        BUTTON[variant],
        cls as string,
      )}
    >
      {children}
    </button>
  );
}

type SwitchProps = { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean };

function Switch({ checked, onChange, label, disabled }: SwitchProps) {
  return (
    <span class="relative inline-flex shrink-0 items-center">
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        class="peer sr-only"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
      <span class="h-5 w-9 rounded-full bg-line-strong transition-colors peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-accent" />
      <span class="absolute left-0.5 size-4 rounded-full bg-white shadow transition-transform peer-checked:translate-x-4" />
    </span>
  );
}

/** Blue switch. Renders a real checkbox with role="switch" for a11y and tests. */
export function Toggle(props: SwitchProps) {
  return (
    <label class={cx('inline-flex', props.disabled ? 'opacity-50' : 'cursor-pointer')}>
      <Switch {...props} />
    </label>
  );
}

/** A labelled form row: label left, control right. */
export function Field({
  label,
  hint,
  error,
  children,
  stacked,
}: {
  label: ComponentChildren;
  hint?: ComponentChildren;
  error?: string | null;
  children: (id: string) => ComponentChildren;
  stacked?: boolean;
}) {
  const id = useId();
  return (
    <div class={cx('py-2.5', stacked ? 'space-y-1.5' : 'grid grid-cols-1 gap-1.5 sm:grid-cols-[200px_1fr] sm:items-start sm:gap-4')}>
      <label for={id} class="pt-1.5 text-muted">
        {label}
      </label>
      <div class="min-w-0 space-y-1">
        {children(id)}
        {error ? (
          <p class="text-xs text-bad" role="alert">
            {error}
          </p>
        ) : (
          hint && <p class="text-xs text-muted">{hint}</p>
        )}
      </div>
    </div>
  );
}

/**
 * A button beside stacked Fields in a row (`flex items-start`): same padding
 * and an invisible label line, so it lines up with the inputs, not with the
 * bottom of a hint or error under them.
 */
export function FieldAction({ children }: { children: ComponentChildren }) {
  return (
    <div class="space-y-1.5 py-2.5">
      <span aria-hidden="true" class="invisible pt-1.5 text-muted">
        &nbsp;
      </span>
      <div>{children}</div>
    </div>
  );
}

/** A label + switch row. */
export function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
  badge,
}: {
  label: string;
  hint?: ComponentChildren;
  /** Shown right after the label, e.g. a warning icon. */
  badge?: ComponentChildren;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  // The whole row is the label, so clicking the text flips the switch too.
  return (
    <label class={cx('flex items-start justify-between gap-4 py-2.5', disabled ? 'opacity-50' : 'cursor-pointer')}>
      <div>
        <div class="flex items-center gap-1.5">
          {label}
          {/* Inside the label, a click on the badge would flip the switch. */}
          {badge && <span class="inline-flex" onClick={(e) => e.preventDefault()}>{badge}</span>}
        </div>
        {hint && <div class="text-xs text-muted">{hint}</div>}
      </div>
      <Switch label={label} checked={checked} onChange={onChange} disabled={disabled} />
    </label>
  );
}

export function FormSection({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class="border-b border-line pb-3 last:border-0">
      <h3 class="pt-4 pb-1 text-[13px] font-semibold text-fg">{title}</h3>
      {children}
    </section>
  );
}

/** Segmented control used for table filters (All / Wired / Wireless ...). */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ComponentChildren }[];
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} class="inline-flex rounded-lg border border-line bg-subtle p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={o.value === value}
          onClick={() => onChange(o.value)}
          class={cx(
            'h-8 rounded-md px-3 text-[13px] whitespace-nowrap transition-colors',
            o.value === value ? 'bg-surface font-medium text-fg shadow-sm' : 'text-muted hover:text-fg',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  onChange,
  tabs,
  flush,
}: {
  value: T;
  onChange: (v: T) => void;
  tabs: { value: T; label: string }[];
  /** On a page: no inset, so the rule spans the content's width (inside a panel it is inset like the panel's text). */
  flush?: boolean;
}) {
  return (
    // The rule is an inset shadow, under the tabs: a tab reaching below the bar
    // (to cover a border) made the scroll box scroll up and down too.
    <div
      role="tablist"
      class={cx('flex gap-5 overflow-x-auto overflow-y-hidden shadow-[inset_0_-1px_0_var(--line)]', !flush && 'px-5')}
    >
      {tabs.map((t) => (
        <button
          key={t.value}
          type="button"
          role="tab"
          aria-selected={t.value === value}
          onClick={() => onChange(t.value)}
          class={cx(
            'h-10 shrink-0 border-b-2 text-[13px] whitespace-nowrap transition-colors',
            t.value === value ? 'border-accent font-medium text-fg' : 'border-transparent text-muted hover:text-fg',
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status

type Tone = 'ok' | 'warn' | 'bad' | 'neutral' | 'accent';

const PILL: Record<Tone, string> = {
  ok: 'bg-ok-soft text-ok',
  warn: 'bg-warn-soft text-warn',
  bad: 'bg-bad-soft text-bad',
  neutral: 'bg-subtle text-muted border border-line',
  accent: 'bg-accent-soft text-accent',
};

export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ComponentChildren }) {
  return (
    <span class={cx('inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium whitespace-nowrap', PILL[tone])}>
      {children}
    </span>
  );
}

const DOT: Record<Tone, string> = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  bad: 'bg-bad',
  neutral: 'bg-faint',
  accent: 'bg-accent',
};

/** A status dot; `pulse` makes it breathe, for things that are live right now. */
export function Dot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  return <span class={cx('relative inline-block size-2 shrink-0 rounded-full', DOT[tone], pulse && 'pulse')} aria-hidden="true" />;
}

export function Banner({
  tone = 'accent',
  children,
  actions,
  role,
}: {
  tone?: Exclude<Tone, 'neutral'>;
  children: ComponentChildren;
  actions?: ComponentChildren;
  role?: 'alert' | 'status';
}) {
  const border = { ok: 'border-ok', warn: 'border-warn', bad: 'border-bad', accent: 'border-accent' }[tone];
  return (
    <div role={role} class={cx('flex items-center gap-3 rounded-md border-l-4 bg-surface px-4 py-2.5 shadow-sm', border)}>
      <div class="min-w-0 flex-1">{children}</div>
      {actions && <div class="flex shrink-0 gap-2">{actions}</div>}
    </div>
  );
}

export function Spinner({ class: cls }: { class?: string }) {
  return (
    <span
      class={cx('inline-block size-4 animate-spin rounded-full border-2 border-line border-t-accent', cls)}
      role="progressbar"
      aria-label="Loading"
    />
  );
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <div class="px-4 py-10 text-center text-muted">{children}</div>;
}

/** Thin horizontal usage bar. */
/** `both`: download and upload together, in the brand's blue-to-cyan (as the dashboard's top clients). */
export function Meter({ value, tone = 'accent' }: { value: number; tone?: Tone | 'both' }) {
  return (
    <div class="h-1.5 w-full overflow-hidden rounded-full bg-subtle" role="meter" aria-valuenow={Math.round(value * 100)}>
      <div
        class={cx(
          'h-full rounded-full transition-[width] duration-700',
          tone === 'both' ? 'bg-linear-to-r from-accent to-live' : tone === 'neutral' ? 'bg-muted' : DOT[tone],
        )}
        style={{ width: `${Math.min(100, Math.max(0, value * 100))}%` }}
      />
    </div>
  );
}

/** Shows a page-level load error with the original message. */
export function LoadError({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <div class="mb-4">
      <Banner tone="bad" role="alert">
        Could not read from the router: {error.message}
      </Banner>
    </div>
  );
}

/** A tiny trend line in the current text color; nothing until there are two points. */
export function Sparkline({ values, class: cls }: { values: number[]; class?: string }) {
  if (values.length < 2) return null;
  const W = 96;
  const H = 28;
  let min = Math.min(...values);
  let max = Math.max(...values);
  // A flat line sits in the middle, not along the bottom.
  if (max - min < 1e-9) [min, max] = [min - 1, max + 1];
  const pts = values.map((v, i) => [2 + (i / (values.length - 1)) * (W - 6), H - 3 - ((v - min) / (max - min)) * (H - 8)] as const);
  const line = 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L');
  const [lx, ly] = pts[pts.length - 1]!;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} class={cx('h-7 w-24 shrink-0', cls)} aria-hidden="true">
      <path d={`${line}L${lx},${H}L2,${H}Z`} fill="currentColor" opacity="0.08" />
      <path d={line} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
      <circle cx={lx} cy={ly} r="2.2" fill="currentColor" />
    </svg>
  );
}
