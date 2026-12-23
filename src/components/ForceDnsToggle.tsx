import { ToggleRow } from './ui';

/**
 * The force DNS of ad blocking and DNS over HTTPS (each package's own
 * force_dns): in the firewall zones the package lists, plain DNS to other
 * servers is answered by the router, and DNS over TLS (port 853) is refused,
 * which is what a phone's private DNS uses. While a network has content
 * filtering it stays off; the switch then keeps the choice for later.
 */
export function ForceDnsToggle({
  checked,
  filtered,
  zones,
  onChange,
}: {
  checked: boolean;
  filtered: boolean;
  /** The firewall zones it covers. */
  zones: string[];
  onChange: (v: boolean) => void;
}) {
  const where = `${zones.length > 1 ? 'zones' : 'zone'} ${zones.join(', ')}`;
  return (
    <ToggleRow
      label="Send devices' DNS to the router"
      hint={
        filtered
          ? 'Off while a network has content filtering: sending its devices to the router would bypass the filter. This choice applies again once no network is filtered.'
          : checked
            ? `In the firewall ${where}: devices set to another DNS server get the router’s answers, and DNS over TLS is blocked, so a phone’s private DNS set to a server name stops working. Turn this off to leave such devices alone.`
            : `Devices set to their own DNS server, or a phone’s private DNS, keep using it. All others use the router. (When on, it covers the firewall ${where}.)`
      }
      checked={checked}
      onChange={onChange}
    />
  );
}
