import { Link } from 'wouter-preact';
import { useManagedDevices } from '../../api/queries';
import { andList } from '../../lib/format';
import { AGENT_NAMES, olderAgents } from '../../model/devices';
import { Banner } from '../../components/ui';

/**
 * Before this router's firmware changes: the access points a newer OpenWrt
 * here could no longer reach, because their netui-agent names their address
 * in its certificate in a form newer releases refuse.
 */
export function AgentsFirst() {
  const old = olderAgents(useManagedDevices().data ?? [], AGENT_NAMES);
  if (!old.length) return null;
  const one = old.length === 1;
  return (
    <Banner tone="warn" role="status">
      {andList(old.map((d) => d.name))} {one ? 'runs' : 'run'} a netui-agent older than {AGENT_NAMES}. Newer OpenWrt releases
      on this router refuse the certificate it makes, and this router then cannot reach {one ? 'it' : 'them'}. Update
      netui-agent there first, on the{' '}
      <Link href="/devices" class="text-accent hover:underline">
        Devices
      </Link>{' '}
      page.
    </Banner>
  );
}
