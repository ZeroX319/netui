import { useEffect, useState } from 'preact/hooks';
import { useQueryClient } from '@tanstack/react-query';
import { updateAgent } from '../../api/devices';
import { deviceKeys } from '../../api/queries';
import type { ManagedDevice } from '../../api/types';
import { getSession } from '../../api/ubus';
import { NETUI_VERSION } from '../../api/update';
import { andList } from '../../lib/format';
import { AGENT_NAMES, olderAgents } from '../../model/devices';
import { Modal } from '../../components/overlay';
import { Banner, Button, Spinner } from '../../components/ui';

/**
 * Access points whose netui-agent is older than this router's netui, and the
 * update: the gateway signs in to each over SSH and installs the newest one
 * (netui.devices update), a job the device list reports. Renders nothing when
 * all are current. Loaded on demand (few sessions need it).
 */
export function AgentUpdates({ devices }: { devices: ManagedDevice[] }) {
  const qc = useQueryClient();
  const readOnly = !!getSession()?.readOnly;
  const [confirm, setConfirm] = useState(false);
  const [starting, setStarting] = useState(false);
  /** Why the gateway would not start an update, by MAC. */
  const [refused, setRefused] = useState<Record<string, string>>({});

  const old = olderAgents(devices, NETUI_VERSION);
  // A monitored one has no root password here: its owner updates it.
  const mine = old.filter((d) => !d.monitor);
  const watched = old.filter((d) => d.monitor);
  const running = mine.filter((d) => d.update?.state === 'running');
  const busy = starting || running.length > 0;

  // The list is read every 10 s otherwise; a job takes about a minute.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void qc.invalidateQueries({ queryKey: deviceKeys.list }), 3000);
    return () => clearInterval(t);
  }, [busy, qc]);

  if (!old.length) return null;

  const start = async () => {
    setConfirm(false);
    setStarting(true);
    const no: Record<string, string> = {};
    for (const d of mine) {
      if (d.update?.state === 'running') continue;
      try {
        await updateAgent(d.mac);
      } catch (e) {
        no[d.mac] = e instanceof Error ? e.message : String(e);
      }
    }
    setRefused(no);
    await qc.invalidateQueries({ queryKey: deviceKeys.list });
    setStarting(false);
  };

  const problems = mine.flatMap((d) => {
    const why =
      refused[d.mac] ??
      (d.update?.state === 'failed'
        ? d.update.error
        : d.update?.state === 'done'
          ? `netui-agent ${d.update.version} is the newest on the download site`
          : undefined);
    return why ? [{ mac: d.mac, text: `${d.name}: ${why}.` }] : [];
  });
  const urgent = old.some((d) => olderAgents([d], AGENT_NAMES).length > 0);
  const names = (list: ManagedDevice[]) => andList(list.map((d) => d.name));
  const one = mine.length === 1;

  return (
    <>
      <Banner
        tone={urgent ? 'warn' : 'accent'}
        role="status"
        actions={
          !readOnly &&
          !busy &&
          mine.length > 0 && (
            <Button variant="primary" onClick={() => setConfirm(true)}>
              {problems.length ? 'Try Again' : 'Update netui-agent'}
            </Button>
          )
        }
      >
        {busy ? (
          <span class="inline-flex items-center gap-2">
            <Spinner /> Updating netui-agent on {names(running.length ? running : mine)}…
          </span>
        ) : (
          <div class="space-y-1">
            <p>
              {names(old)} {old.length === 1 ? 'runs' : 'run'} an older netui-agent than this router's netui ({NETUI_VERSION}).
              {urgent &&
                ' Newer OpenWrt releases on this router refuse the certificate it makes: update it before this router’s firmware.'}
            </p>
            {problems.map((p) => (
              <p key={p.mac}>{p.text}</p>
            ))}
            {watched.length > 0 && (
              <p>
                {names(watched)} {watched.length === 1 ? 'is' : 'are'} monitored only: update netui-agent on{' '}
                {watched.length === 1 ? 'it' : 'them'} yourself.
              </p>
            )}
          </div>
        )}
      </Banner>
      {confirm && (
        <Modal
          title={`Update netui-agent on ${names(mine)}?`}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button variant="primary" onClick={() => void start()}>
                Update
              </Button>
            </>
          }
        >
          <p class="py-2 text-muted">
            This router signs in to {one ? 'it' : 'each'} over SSH with its own SSH key (or, where {one ? 'it does' : 'they do'}{' '}
            not have that yet, the root password netui set there), and installs the newest netui-agent from netui's download
            site. {one ? 'Its' : 'Their'} WiFi stays on; it takes about a minute.
          </p>
        </Modal>
      )}
    </>
  );
}
