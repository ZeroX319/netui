import type { Client } from '../../model/clients';

/**
 * On a repeater that puts the devices behind it under its own MAC, and on
 * those devices (issue #29): firewall rules match the MAC the router hears,
 * so they hit the repeater and everything behind it. Lazy: only these rows
 * need it.
 */
export function RepeaterNote({ c }: { c: Client }) {
  if (c.repeater)
    return (
      <p class="mt-3 text-xs text-muted">
        A repeater: the devices behind it reach the router under {c.linkMac ? <>its WiFi address {c.linkMac}</> : 'its address'}, so
        blocking, limiting or pausing it applies to all of them.
      </p>
    );
  if (!c.via) return null;
  return (
    <p class="mt-3 text-xs text-muted">
      The router hears this device only through {c.via.name}, which uses its own address for every device behind it, so blocking,
      speed limits and pauses cannot single it out. It counts as connected while its address answered there in the last 5 minutes.
    </p>
  );
}
