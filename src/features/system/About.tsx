import { useState } from 'preact/hooks';
import { Link as PageLink } from 'wouter-preact';
import { useManagedDevices, useSystemBoard } from '../../api/queries';
import { NETUI_VERSION, RELEASES_PAGE, useNetuiUpdate } from '../../api/update';
import { formatDuration } from '../../lib/format';
import { Banner, Button, Card, Detail, Pill, ToggleRow } from '../../components/ui';

const REPO = 'https://github.com/msjonker/netui';
const DOWNLOAD = 'https://msjonker.github.io/netui/download';

function Link({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" class="text-accent hover:underline">
      {children}
    </a>
  );
}

/** 24.10 and older install .ipk with opkg, 25.x and snapshots .apk with apk. */
const usesOpkg = (openwrtVersion: string | undefined) => !!openwrtVersion && /^(2[0-4]|1\d)\./.test(openwrtVersion);

/** What to run on the router. */
export function updateCommands(openwrtVersion: string | undefined): string {
  if (usesOpkg(openwrtVersion))
    return `cd /tmp\nwget -O netui.ipk ${DOWNLOAD}/netui.ipk\nopkg install netui.ipk`;
  return `cd /tmp\nwget -O netui.apk ${DOWNLOAD}/netui.apk\napk add --allow-untrusted netui.apk`;
}

function UpdateStatus() {
  const board = useSystemBoard();
  const { check, available, checkNow, setAuto } = useNetuiUpdate();
  const [busy, setBusy] = useState(false);
  // Their netui-agent is updated from the Devices page, once this router runs the new netui.
  const accessPoints = (useManagedDevices(false).data?.length ?? 0) > 0;
  const ago = check?.checked ? Math.max(0, Math.round((Date.now() - check.checked) / 1000)) : undefined;

  return (
    <>
      {available && (
        <div class="mb-3">
          <Banner role="status">
            <p class="font-medium">netui {available.version} is available</p>
            <p class="mt-1 text-xs text-muted">
              <Link href={available.url}>What’s new</Link>. To update, run this on the router over ssh (as root). Settings
              are kept; open pages reload into the new version.
            </p>
            <pre class="mt-2 overflow-x-auto rounded-md bg-subtle px-3 py-2 font-mono text-xs whitespace-pre select-all">
              {updateCommands(board.data?.release.version)}
            </pre>
            {usesOpkg(board.data?.release.version) && (
              // Measured on an 8 MB router: opkg wants 1010 KB free, the install took 165 KB.
              <p class="mt-2 text-xs text-muted">
                If opkg answers “Only have … kb available”: it counts netui unpacked (about 1 MB), but the router
                stores it compressed, in about 200 KB. With at least 300 KB free (<code>df /overlay</code>), run{' '}
                <code>opkg install --force-space netui.ipk</code>.
              </p>
            )}
            {accessPoints && (
              <p class="mt-2 text-xs text-muted">
                Then open{' '}
                <PageLink href="/devices" class="text-accent hover:underline">
                  Devices
                </PageLink>
                : it offers to update netui-agent on your access points.
              </p>
            )}
          </Banner>
        </div>
      )}
      <Detail
        rows={[
          [
            'Version',
            <span class="inline-flex items-center gap-2">
              <span class="font-medium">{NETUI_VERSION}</span>
              {available ? (
                <Pill tone="accent">{available.version} available</Pill>
              ) : (
                check?.latest && !check.error && <Pill tone="ok">Up to date</Pill>
              )}
            </span>,
          ],
          [
            'Last check',
            <span class="inline-flex items-center gap-3">
              <span class={check?.error ? 'text-bad' : 'text-muted'}>
                {check?.error ?? (ago === undefined ? 'Never' : ago < 60 ? 'Just now' : `${formatDuration(ago)} ago`)}
              </span>
              <Button
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  await checkNow().finally(() => setBusy(false));
                }}
              >
                {busy ? 'Checking…' : 'Check Now'}
              </Button>
            </span>,
          ],
        ]}
      />
      <ToggleRow
        label="Check for updates automatically"
        hint="Once a day, this browser asks GitHub for the latest netui release. The router is not involved."
        checked={check?.auto ?? true}
        onChange={(on) => void setAuto(on)}
      />
    </>
  );
}

/** Version and updates, author, license and where to report problems. */
export function AboutCard() {
  return (
    <Card title="About netui">
      <UpdateStatus />
      <Detail
        rows={[
          ['Made by', 'Matt Jonker'],
          ['License', <Link href={`${REPO}/blob/main/LICENSE`}>MIT License</Link>],
          ['Source code', <Link href={REPO}>github.com/msjonker/netui</Link>],
        ]}
      />
      <p class="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-3 text-xs">
        <Link href={RELEASES_PAGE}>All Releases</Link>
        <Link href={`${REPO}/issues`}>Report a Problem</Link>
        {/* Written next to index.html by the build (vite.config.ts). */}
        <Link href="licenses.txt">Third-Party Licenses</Link>
      </p>
    </Card>
  );
}
