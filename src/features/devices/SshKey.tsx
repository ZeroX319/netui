import { useState } from 'preact/hooks';
import { gatewaySshKey } from '../../api/devices';
import type { ManagedDevice } from '../../api/types';
import { getSession } from '../../api/ubus';
import { AGENT_SSH, olderAgents } from '../../model/devices';
import { Banner, Button } from '../../components/ui';
import { IconCopy } from '../../components/icons';

/**
 * This router's SSH key for a managed access point (one for each): it signs
 * in with it to update netui-agent, so that works where signing in with a
 * password is off. A current netui-agent takes the key from the gateway by
 * itself; for one that cannot (older, and passwords off), the line to add by
 * hand. Loaded on demand. Renders nothing for a gateway that has no such key
 * (before 0.7.3).
 */
export function SshKey({ device }: { device: ManagedDevice }) {
  const readOnly = !!getSession()?.readOnly;
  const [line, setLine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (device.ssh_key === undefined) return null;
  if (device.ssh_key)
    return (
      <p class="py-2.5 text-muted">
        This router updates netui-agent on it with its own SSH key, also when signing in with a password is off there.
      </p>
    );
  // Its SSH server is not one the key works with: adding it by hand would not help either.
  if (device.ssh_no === 'no ssh')
    return (
      <p class="py-2.5 text-muted">
        It cannot take this router's SSH key: dropbear is not its SSH server, or cannot use this kind of key. Updating
        netui-agent signs in with the root password netui set.
      </p>
    );

  // Adopted before access points got a key at adoption: nothing to check the gateway's request with.
  const legacy = device.ssh_no === 'no key' || device.verified === false;
  // A current agent gets the key the next time the gateway talks to it.
  const soon = !legacy && device.online && olderAgents([device], AGENT_SSH).length === 0;
  const show = async () => {
    setError(null);
    try {
      setLine(await gatewaySshKey(device.mac));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  // Only a page open over HTTPS may write to the clipboard.
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;

  return (
    <div class="py-2.5">
      <div class="flex items-center justify-between gap-4">
        <p class="text-muted">
          {legacy
            ? "It does not have this router's SSH key, and cannot take it over the network: it was adopted by an older netui. Forget it and adopt it again for that. Until then updating netui-agent signs in with the root password netui set; if signing in with a password is off there, add the key by hand."
            : soon
              ? "It does not have this router's SSH key yet. netui adds it the next time it connects to it."
              : "It does not have this router's SSH key yet: updating netui-agent signs in with the root password netui set, and adds the key. If signing in with a password is off there, add the key by hand."}
        </p>
        {!line && (
          <Button disabled={readOnly} onClick={() => void show()}>
            Show Key
          </Button>
        )}
      </div>
      {error && (
        <div class="mt-2">
          <Banner tone="bad" role="alert">
            {error}
          </Banner>
        </div>
      )}
      {line && (
        <div class="mt-2 space-y-2">
          <p class="text-muted">
            Add this line to <span class="font-mono text-xs">/etc/dropbear/authorized_keys</span> on {device.name} (in LuCI:
            System › Administration › SSH-Keys). It lets this router sign in there as root to update netui-agent. Once its
            netui-agent is current, forgetting the access point takes it out again.
          </p>
          <textarea
            class="input h-auto w-full font-mono text-xs"
            rows={3}
            readOnly
            aria-label="This router's SSH key"
            value={line}
            onFocus={(e) => e.currentTarget.select()}
          />
          {clipboard ? (
            <Button onClick={() => void clipboard.writeText(line).then(() => setCopied(true))}>
              <IconCopy size={14} /> {copied ? 'Copied' : 'Copy'}
            </Button>
          ) : (
            <p class="text-xs text-muted">Click the key to select all of it, then copy it.</p>
          )}
        </div>
      )}
    </div>
  );
}
