import type { AddonKey, PackagesJob, UciConfig } from '../api/types';
import type { UciOp } from '../api/uci';
import { removeTailscaleOps } from './tailscale';

// What each add-on is for, in the words the install dialog and the Add-ons
// list use. Sizes are the storage each needs once installed (measured with
// `apk add --simulate` on 25.12), so the dialog can say so before asking the
// router, which checks the real free space itself.

export interface AddonInfo {
  label: string;
  description: string;
  /** Storage needed, MB. */
  mb: number;
  /** Storage needed by the smaller version a router short of space gets instead, MB. */
  minMb?: number;
  /** Something the user should know before installing. */
  note?: string;
}

export const ADDONS: Record<AddonKey, AddonInfo> = {
  adblock: { label: 'Ad Blocking', description: 'Blocks ads and trackers for every device on the network.', mb: 1 },
  portal: { label: 'Guest Portal', description: 'A sign-in page for a guest network. Installed switched off.', mb: 0.6 },
  multiwan: { label: 'Multi-WAN', description: 'A second internet connection for failover or load balancing.', mb: 1.7 },
  usage: { label: 'Usage History', description: 'Monthly usage per device and per application.', mb: 0.1 },
  sqm: { label: 'Smart Queues', description: 'Keeps calls and games smooth while the connection is busy.', mb: 1.3 },
  upnp: { label: 'UPnP', description: 'Lets game consoles and apps open the ports they need.', mb: 0.2 },
  ddns: { label: 'Dynamic DNS', description: 'A name for your home address when your provider changes it.', mb: 0.1 },
  wireguard: {
    label: 'WireGuard VPN',
    description: 'A VPN server to reach home, and the router as a VPN client.',
    mb: 0.5,
    note: 'Restart the router afterwards so it can use the new VPN type.',
  },
  amneziawg: {
    label: 'AmneziaWG VPN',
    description: 'WireGuard with obfuscation, for connections that block plain WireGuard. The router as a VPN client.',
    mb: 0.6,
    note: 'Needs the Amnezia package feed on the router. Restart the router afterwards so it can use the new VPN type.',
  },
  schedule: { label: 'WiFi Schedules', description: 'Turns WiFi off and on at set times.', mb: 0.1 },
  steering: { label: 'Client Steering', description: 'Moves devices to the best band and the nearest access point.', mb: 0.1 },
  speedtest: {
    label: 'Speed Test',
    description: 'Measures the internet speed from the router.',
    mb: 8.1,
    minMb: 2.8,
    note: 'Routers with little storage get a smaller version (2.8 MB).',
  },
  firmware: { label: 'Firmware Updates', description: 'Updates the firmware from netui, keeping settings and add-ons.', mb: 0.2 },
  wol: { label: 'Wake-on-LAN', description: 'Wakes a sleeping computer from its client panel.', mb: 0.1 },
  doh: { label: 'DNS over HTTPS', description: 'Encrypts the router’s DNS lookups. Installed switched off.', mb: 1 },
  tailscale: { label: 'Tailscale', description: 'Remote access that works even behind carrier-grade NAT.', mb: 26, note: 'Needs a Tailscale account.' },
  tunnel: {
    label: 'Cloudflare Tunnel',
    description: 'Publishes a website or app at home under your own domain, with no port to open.',
    mb: 25,
    note: 'Needs a Cloudflare account. Installed switched off.',
  },
  https: {
    label: 'Secure Access (HTTPS)',
    description: 'Lets you open netui and LuCI over an encrypted connection.',
    mb: 0.2,
    note: 'The web server restarts once; reload the page if it stops answering.',
  },
  mesh: {
    label: 'Full WiFi Package (Mesh)',
    description: 'Replaces the basic WiFi software with the full one, which wireless mesh needs.',
    mb: 0.7,
    note: 'WiFi restarts once: devices drop off for about a minute and reconnect.',
  },
  usbtether: {
    label: 'USB tethering',
    description: 'Drivers for a phone or mobile hotspot plugged into the USB port, as a second internet connection.',
    mb: 0.2,
  },
  usbpair: {
    label: 'USB tethering with pairing',
    description: 'For phones that ask you to trust this device before they share their connection over USB.',
    mb: 7.5,
  },
  dnsfull: {
    label: 'Full DNS Package (Sites That Skip the VPN)',
    description: 'Replaces the basic DNS and DHCP software with the full one, which can send chosen sites around the VPN.',
    mb: 1.5,
    note: 'DNS and DHCP restart once: devices may not find sites for a few seconds.',
  },
};

/**
 * Config netui itself added for an add-on's feature (not the package's own
 * settings), deleted through apply/rollback before the gateway removes the
 * add-on. Removing it outside netui leaves it; the feature's card offers it.
 */
const CLEANUP: Partial<Record<AddonKey, (ctx: { network: UciConfig; firewall: UciConfig }) => UciOp[]>> = {
  // An interface and a masquerading zone that accepts input, for a device
  // that no longer exists.
  tailscale: removeTailscaleOps,
};

export const hasCleanup = (addon: AddonKey) => !!CLEANUP[addon];

export function addonCleanupOps(addon: AddonKey, ctx: { network: UciConfig; firewall: UciConfig }): UciOp[] {
  return CLEANUP[addon]?.(ctx) ?? [];
}

/**
 * Room left on top of what an add-on needs, KiB: the router's own check uses
 * the same (netui-packages SPARE_KIB). Flash filesystems keep their reserve out
 * of the free space they report, so this only leaves room for settings; 1 MB
 * refused every add-on on an 8 MB router (about 0.75 MB free with netui).
 */
export const SPARE_KIB = 256;

/**
 * Whether an add-on fits in `freeKib`, by the same rule the router applies
 * before installing. Unknown free space fits: the router still checks.
 */
export function fits(info: AddonInfo, freeKib: number | null | undefined): boolean {
  if (freeKib == null) return true;
  return freeKib >= (info.minMb ?? info.mb) * 1024 + SPARE_KIB;
}

/** The step a job is on: its last log line, without apk's progress noise. */
export function jobStep(job: PackagesJob): string {
  const lines = job.log
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\(\d+\/\d+\)|^Executing|^OK:|^\*/.test(l));
  return lines.at(-1) ?? 'Starting';
}

/** Why a job failed, in a sentence. */
export function jobError(job: PackagesJob): string {
  const space = /Not enough space[^\n]*/.exec(job.log)?.[0];
  if (space) return space;
  // opkg's own refusal, when its per-package check stops an install.
  const opkg = /Only have (\d+)kb available on filesystem \S+, pkg \S+ needs (\d+)/.exec(job.log);
  if (opkg) {
    const mb = (kb: string) => (Number(kb) / 1024).toFixed(1);
    return `Not enough space: needs about ${mb(opkg[2]!)} MB, ${mb(opkg[1]!)} MB free.`;
  }
  const lines = job.log.split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.filter((l) => /^ERROR|error|fail|unable|not found/i.test(l)).at(-1);
  if (/Refreshing the package lists$/.test(lines.at(-1) ?? '') || /fetch|network|resolve|DNS|timed out/i.test(err ?? '')) {
    return 'Could not download the package list. Check that the router is online.';
  }
  return err ?? lines.at(-1) ?? `The package manager stopped with code ${job.exit}.`;
}
