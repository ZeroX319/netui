<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
    <img src="docs/logo-light.png" alt="netui" width="360">
  </picture>
</p>

# netui

A friendly web UI for OpenWrt: manage your router, WiFi, extra access points
and mesh from one place.

**[Try the live demo](https://msjonker.github.io/netui/demo/)**: the real UI in
your browser, against a simulated router. Change anything; a reload starts over.

New to this? The **[user guide](docs/user-guide.md)** walks through
installing netui and setting up WiFi, a guest network, ad blocking, extra
access points and more, step by step.

## Quick start

On a router running OpenWrt 25.12 with internet access, over ssh:

```sh
cd /tmp && wget https://msjonker.github.io/netui/download/netui.apk
apk update && apk add --allow-untrusted netui.apk
netui-passwd
```

Then open **https://192.168.1.1/netui/** and sign in as `netui`. LuCI stays
installed and keeps working, and `apk del netui` removes netui again. For
OpenWrt 24.10, a router without internet access or adding access points, see
[Install on a router](#install-on-a-router) and [Tested on](#tested-on).

## What makes netui different

- **You cannot lock yourself out.** Every change is shown for review, then
  applied with a 30-second safety timer: if it cuts netui off from the
  router, the router undoes it by itself. A change that moves the router to
  a new address is followed there.
- **Every change on record, and undoable.** Change History shows what each
  change did, who made it and from where, and undoes any of them through the
  same review and safety timer. Changes made in LuCI or over ssh are noticed
  and shown too, with a way to put the settings back.
- **Access points in one click.** Install a small agent on any other OpenWrt
  router and click **Adopt**: it becomes an access point with your WiFi
  networks, and every later WiFi change is copied to it. Each access point
  has its own panel with its uplink, clients, radios, firmware and add-ons.
  Access points you already set up yourself can be adopted to **monitor
  only**: their clients, radios and uptime show up, and nothing on them
  changes.
- **Wireless mesh with failover.** One switch gives every access point an
  encrypted mesh link to the gateway. With a cable it uses the cable and keeps
  the mesh as a backup; unplug it and it moves to the mesh within about 20
  seconds.
- **Add-ons from the browser.** Optional features (ad blocking, a guest
  sign-in page, VPN, Tailscale, Cloudflare Tunnel, usage history and more) install from their own
  card. netui checks there is room first, and installing never switches
  anything on.
- **A new router set up in one go.** On a fresh OpenWrt, **Set Up** turns the
  WiFi on, checks the internet connection, sets the time zone and a password
  for the router, and ends with a QR code that phones scan to join.
- **Plain answers when something is wrong.** A one-click connection check
  tests the cable, the provider's address, the internet and name lookup in
  turn, and says what to do about the first that fails. netui also warns when
  the provider shares one public address between customers (carrier-grade
  NAT) or another router sits in front, where port forwards and the VPN
  server cannot work.
- **See who can reach what.** The Access Map draws, for any network or
  device, what it can open connections to and what can reach it: other
  networks, the router itself and the internet, with every port forward,
  exception and WiFi isolation on the way. It reads the firewall as the router
  applies it, including rules other packages add, and says what it cannot
  see. Tell it what a network is for (servers, guests, smart home, kids) and
  it checks that the firewall matches, with a fix for what does not.
- **Pause the internet for a person.** Group devices by who uses them, then
  pause all of someone's devices with one button (for an hour, until the
  morning, or until resumed) or give them a bedtime on school nights.
- **A health check of your settings.** netui looks over the router's settings
  for what is risky (services open to the internet, a common WiFi password,
  old WiFi encryption, WPS, a guest network that can reach the LAN) or quietly
  not working (hardware offloading bypassing Smart Queues, a clock that is
  never set), and fixes most of it in one click.
- **VPN both ways.** A WireGuard server with a QR code for each phone; the
  router as the client of a VPN provider, for all devices or chosen ones,
  with a switch that blocks their internet if the tunnel drops; or Tailscale
  for remote access without a public address. Cloudflare Tunnel publishes a
  website or app at home under your own domain, again with no port to open.
- **Firmware updates for the whole network.** The router and every access
  point update from netui, with an image built with the add-ons they have
  installed, keeping their settings.
- **Its own limited login.** netui never signs in as root. Add other admins,
  or read-only users who can see everything and change nothing.
- **Light on the router.** Plain web files: no service running in the
  background, no cloud account, under 190 KB to load. Settings are read fresh
  from the router every time, so changes made in LuCI or over ssh show up, and
  LuCI stays available for everything netui does not cover.

## Screenshots

| | |
|---|---|
| ![Dashboard](docs/screenshots/dashboard.png) **Dashboard**: the internet in a sentence with live rates and the path to every device, router health, the last speed test, recent activity, top clients, WiFi and ports | ![Review changes](docs/screenshots/apply-review.png) **Every change is reviewed** and applied with a safety timer: if it cuts netui off, the router undoes it |
| ![Topology](docs/screenshots/topology.png) **Topology**: internet, gateway, ports, radios, access points and the clients on each | ![Devices](docs/screenshots/devices.png) **Devices**: the gateway and adopted access points with their uplink (cable or mesh), and routers ready to adopt |
| ![Access Map](docs/screenshots/access-map.png) **Access Map**: who can reach a network or device and what it can reach, port forwards and exceptions included, checked against what the network is for | ![Ports](docs/screenshots/ports.png) **Ports**: which network every port carries, on the gateway and each access point |
| ![An access point's panel](docs/screenshots/access-point.png) **An access point's panel**: its firmware, add-ons, radios (channel and power per access point) and WiFi clients | ![WiFi settings](docs/screenshots/wifi.png) **WiFi**: SSIDs, radios with live utilization and noise, wireless mesh, client steering |
| ![Client details](docs/screenshots/client-connections.png) **Client devices**: live activity, usage and open connections per client | ![Insights](docs/screenshots/insights.png) **Insights**: channel utilization, nearby networks per channel and a channel suggestion |
| ![Usage history](docs/screenshots/usage.png) **Usage history**: download and upload per device and per application, by month | ![Internet](docs/screenshots/internet.png) **Internet**: the WAN with a warning when the provider shares its address (carrier-grade NAT), a second connection for failover, speed tests |
| ![VPN](docs/screenshots/vpn.png) **VPN**: a WireGuard server and its clients, Tailscale, and a VPN service with a kill switch and sites that skip it | ![Ad blocking](docs/screenshots/ad-blocking.png) **Ad blocking and content filtering** for every device on the network |
| ![Diagnostics](docs/screenshots/diagnostics.png) **Diagnostics**: a one-click connection check that says what to fix, plus ping, traceroute and DNS lookup from the router | ![System](docs/screenshots/system.png) **System**: firmware updates built with your add-ons, backup and restore |
| ![Add-ons](docs/screenshots/addons.png) **Add-ons**: optional features installed from netui after a check that there is room; admins and read-only users | <img src="docs/screenshots/mobile.png" alt="On a phone" height="300"> <img src="docs/screenshots/setup.png" alt="First-run setup on a phone" height="300"> **On a phone**: the same UI with a bottom tab bar. On a new router, **Set Up** turns the WiFi on and ends with a QR code to join it |

Captured from the [live demo](https://msjonker.github.io/netui/demo/), which
simulates a gateway and an adopted access point running OpenWrt 25.12.

## Install on a router

netui runs on OpenWrt **24.10** and **25.x / snapshots**, on any router hardware
(the package contains no compiled code). LuCI stays installed and keeps working
alongside it. The examples use version `0.7.3` and the router at `192.168.1.1`;
substitute the latest version from [Releases](https://github.com/msjonker/netui/releases)
and your router's address.

### 1. Find out which package you need

Log in to the router over SSH and check the release:

```sh
ssh root@192.168.1.1
grep DISTRIB_RELEASE /etc/openwrt_release
```

| `DISTRIB_RELEASE` | Package manager | Package |
|---|---|---|
| `25.12.x` or `SNAPSHOT` | apk | `netui.apk` |
| `24.10.x` | opkg | `netui.ipk` |

Older releases (23.05 and before) are not supported.

### Tested on

Every release is installed and checked on these routers before it is
published:

| Router | OpenWrt | Role | Notes |
|---|---|---|---|
| Dynalink DL-WRX36 | 25.12 | Gateway | aarch64, DSA ports, full WiFi package |
| Xiaomi AX3600 | 25.12 | Access point over wireless mesh | aarch64, DSA ports |
| TP-Link TL-WDR4300 v1 | 24.10 | Access point over a cable | MIPS, switch chip (swconfig), 8 MB flash, basic WiFi package |
| TP-Link TL-WR1043ND v2 | 24.10 | Gateway | MIPS, switch chip (swconfig), 8 MB flash, 64 MB RAM: the small-router case (add-on room, change history) |

Every release also runs scenario tests on the official OpenWrt 24.10 and 25.12
x86 images in a virtual machine (the VPN service with real traffic through a
WireGuard tunnel, add-ons, the router-side plugins), and port, VLAN and
firewall changes are tested on x86 virtual machines too. netui contains no compiled code, so other routers on 24.10 or 25.x
should work too; please [open an issue](https://github.com/msjonker/netui/issues)
with your router's model and OpenWrt version, whether it works or not.

### 2. Download the package to the router

If the router has internet access, download it on the router itself:

```sh
cd /tmp
wget https://msjonker.github.io/netui/download/netui.apk    # OpenWrt 25.x / snapshots
wget https://msjonker.github.io/netui/download/netui.ipk    # OpenWrt 24.10
```

These links always serve the latest release, with checksums in
[SHA256SUMS](https://msjonker.github.io/netui/download/SHA256SUMS). They are on
the project site because OpenWrt's `wget` hangs on GitHub's own download links.

Otherwise, download the file from the [latest release](https://github.com/msjonker/netui/releases/latest)
on your computer and copy it to the router's `/tmp` under the short name
(on Windows, use PowerShell):

```sh
scp -O netui-0.7.3-r1.apk root@192.168.1.1:/tmp/netui.apk        # OpenWrt 25.x / snapshots
scp -O netui_0.7.3-r1_all.ipk root@192.168.1.1:/tmp/netui.ipk    # OpenWrt 24.10
```

`-O` is needed because OpenWrt's SSH server (dropbear) does not support the newer
SFTP-based copy.

### 3. Install it

On the router, refresh the package lists (so dependencies such as `rpcd-mod-file`
can be installed) and install the file:

```sh
# OpenWrt 25.x / snapshots
apk update
apk add --allow-untrusted /tmp/netui.apk

# OpenWrt 24.10
opkg update
opkg install /tmp/netui.ipk
```

The router needs internet access for this step unless LuCI is already installed
(it then has every dependency). `--allow-untrusted` is required because the
release packages are not signed with an OpenWrt key.

### 4. Create the netui login

netui signs in with its own account, never root. Create it once:

```sh
netui-passwd
```

It asks for a password twice (at least 8 characters) and creates the user
`netui`, limited to what the UI needs. Run it again any time to change the password.

### 5. Open netui

Browse to **https://192.168.1.1/netui/** and sign in as `netui`. The first
time, your browser warns about the certificate: the router made it itself,
which is normal for a home router; accept it. Plain **http://** works too, but
unencrypted, so netui suggests the HTTPS address and can make it the only one
(**Settings → System → Secure access**). Routers without HTTPS get it as an
add-on there.

On a freshly installed OpenWrt the Dashboard offers **Set Up**: WiFi on with a
name and password, the internet connection, time zone, and a password for the
router itself (`ssh`, LuCI), in one reviewed change.

### Adding access points

Any other OpenWrt router (24.10 or 25.x) can become an access point managed
from netui's **Devices** page. On that router:

1. Install `netui-agent` the same way as above, with `netui-agent.apk` or
   `netui-agent.ipk` in place of `netui.apk` or `netui.ipk`.
2. Run `netui-agent prepare` and confirm. It turns the router into a plain
   access point: every port joins one LAN bridge, it gets its address from the
   gateway's DHCP, and its own DHCP server, IPv6 announcements and firewall go off.
   A router that is already an access point (its DHCP server off) with a fixed
   address keeps that address. Its settings from before are saved first.
3. Plug any of its ports into the gateway's LAN.

On the gateway, open **Devices**: the router appears under *Ready to adopt*
(one that did not answer is checked again every 10 minutes, or when its DHCP
lease renews; **Scan Again** checks now). Click **Adopt**, name it, and give
its current root password (empty on a fresh install). netui then gives it a
dedicated login and a new random root password (shown on its details page),
and copies the gateway's WiFi networks to it. With netui-agent 0.7.3 and later
it also adds an SSH key of the gateway's to root's authorized keys there (one
line marked `netui-gateway`, for updating netui-agent). From then on every WiFi change
on the gateway is copied to all access points.

To find an access point at the same address every time, use **Keep this
address** on its details page: a DHCP reservation on the gateway, named like
the access point, so `ssh root@<name>.lan` works too. A DHCP reservation made
elsewhere, or a fixed address on the access point itself, works as well: the
gateway follows it.

WiFi networks can also be broadcast by the access points only: **Broadcast
from → Access points only** on a WiFi network. A gateway without WiFi offers
only that. The WiFi page shows which access points broadcast each network.

To watch an access point without changing it, choose **Monitor only** when
adopting it (netui-agent 0.4.10 and later; skip `netui-agent prepare`). Its settings, WiFi and root password
stay as they are; it only gets a read-only login for the gateway. Its clients,
radios, uptime and ports show up on the dashboard, the Devices page and in
Topology, and nothing is copied to it. **Secure connection** (on by default)
replaces its self-signed web certificate with one for its addresses so the
gateway can read over pinned HTTPS; off, the gateway reads over plain HTTP
after the access point proves its identity. **Forget** removes the login and
puts the old certificate back; after removing `netui-agent`,
`sh /etc/netui-agent/monitor/undo.sh` on the access point does the same.

To stop managing an access point, **Forget** it on its details page. It stays
an access point, or (netui-agent 0.4.9 and later) puts back the settings it had
before adoption, its root password included, and restarts. On the access point
itself, `netui-agent restore` does the same.

Each access point has its own details page under **Devices**: its uplink,
the WiFi clients on it (also shown on **Client Devices** and in **Topology**),
and its radios. Channel, width and transmit power can be set per access point,
so neighboring access points do not have to share a channel; changes apply
with the same 30-second safety net as on the gateway.

#### Client steering

With `usteer` installed on the gateway and the access points, **Settings →
WiFi → Client steering** offers band steering (prefer 5 GHz), a roaming
assistant (devices with a weak signal are asked to move to a closer access
point; this also turns on BSS transition and 802.11k) and a minimum signal.
The gateway copies these settings to every access point.

#### Wireless mesh

Access points can also reach the gateway over WiFi (wireless mesh). Turn on **Settings → WiFi → Wireless mesh**: the gateway's 5 GHz
radio gets an encrypted 802.11s mesh link, and every adopted access point is
given the same one. An access point with a cable uses the cable and keeps the
mesh as a backup; unplug it and it switches to the mesh within about 20
seconds (spanning tree picks the path, so there is never a loop). The
Devices page shows each access point's uplink and mesh signal.

Mesh needs the full `wpad` on the gateway and every access point; the default
`wpad-basic-*` cannot do encrypted mesh. Replace it in one step, for example on
25.x: `apk add wpad-mbedtls '!wpad-basic-mbedtls'`. Adopt access points with a
cable first, then move them where you want them. Turning the mesh on fixes the
5 GHz channel (all mesh nodes must share it); avoid radar (DFS) channels
52-144, where a radar hit drops the mesh for about a minute.

`prepare` is a separate step on purpose: installing the package on your main
router by mistake changes nothing.

### People: pause and bedtime

**People** groups devices by who uses them. **Pause Internet** turns the
internet off for all of a person's devices at once (for a while, or until
resumed), and **Bedtime** does it on chosen nights. Like speed limits these
are firewall config (`netui_person` sections) that the same script include
turns into nftables rules: a forward chain ahead of the firewall's own, so
connections already open stop too, and a pause with an end time ends by
itself with nothing running in between. The router itself (DHCP, DNS) and
devices on the same network stay reachable. With flow offloading on, a
connection already open when bedtime starts can last until it closes. After a
daylight saving change, bedtime is an hour off until the firewall next reloads
(any change, or a restart).

### Speed limits

A device's **Settings** tab sets its download and upload speed in Mbit/s.
Limits are kept in the firewall config, so they are applied and undone like
any other change, and survive a restart. They apply to traffic through the
router (the internet, other networks), work for devices behind access points
too, and work with software flow offloading. Hardware flow offloading skips
them; netui says so when it is on.

### Optional features

These features need an extra OpenWrt package (an add-on). Each one's card has
an **Install** button, and **Settings → System → Add-ons** lists them all with
Install and Remove; an access point's panel in **Devices** has the ones that
matter there (mesh, client steering, firmware updates). The router downloads
the package from its configured OpenWrt feeds, so it needs to be online, and
checks there is room first. `apk add …` or `opkg install …` over ssh works
too.

| Feature | Packages | Where |
|---|---|---|
| Smart Queues | `sqm-scripts` | Settings → Internet |
| UPnP / NAT-PMP | `luci-app-upnp` | Settings → Internet |
| Dynamic DNS | `luci-app-ddns` | Settings → Internet |
| Multi-WAN (failover, load balancing) | `mwan3` | Settings → Internet |
| Speed test | `librespeed-cli` (8 MB) or the much smaller `speedtestcpp` | Settings → Internet, Dashboard |
| WireGuard VPN server, VPN service (the router as a client) | `luci-proto-wireguard` | Settings → VPN |
| Sites that skip the VPN service | `dnsmasq-full` (replaces `dnsmasq`) | Settings → VPN |
| Tailscale (remote access without a public address) | `tailscale` (26 MB) | Settings → VPN |
| Cloudflare Tunnel (publish a website or app without a public address) | `cloudflared` (25 MB) | Settings → VPN |
| DNS over HTTPS | `https-dns-proxy` | Settings → Routing & DNS |
| Wake-on-LAN | `etherwake` | Client Devices → a device |
| WiFi schedules | `wifischedule` | Settings → WiFi |
| Ad blocking | `adblock-fast` | Settings → Firewall & Security |
| Guest portal | `opennds` | Settings → Networks |
| Usage history | `nlbwmon` | Insights → Usage history, client details |
| Firmware updates | `owut` (included in standard 25.x images) | Settings → System, Devices |

A few notes:

- **Multi-WAN** adds a second internet connection (WAN2): a spare LAN
  port, another WiFi network joined as a client (repeater, optionally on
  standby until WAN1 goes down), or a phone tethered over USB (drivers from
  the USB tethering add-on). It uses it for
  failover (WAN2 takes over when WAN1 stops answering) or load balancing, and
  each device can be sent to WAN1 or WAN2 from its client panel; Smart
  Queues gives WAN2 limits of its own. A custom mwan3 setup made in LuCI is
  left alone.
- **Ad blocking** blocks ads and trackers for every device through the
  router's DNS, from block lists you pick. Networks that use Content
  Filtering keep Cloudflare's filter instead. Like DNS over HTTPS, it
  redirects devices' own DNS servers and blocks DNS over TLS unless that
  switch is off.
- **Guest portal** shows devices on one network (a guest network, not the
  LAN) a sign-in page before they get internet, with an optional session
  length and speed limit, and lists who is signed in. openNDS's
  "dnsmasq-full" warning only matters for its walled garden, which netui does
  not use.
- **Installing never switches anything on.** The guest portal and DNS over
  HTTPS are installed switched off (both would otherwise change the network
  at once); turn them on in netui. Mesh replaces the basic WiFi package with
  the full one, which restarts WiFi once, and cannot be removed from netui.
  Removing an add-on keeps its settings.
- **WireGuard**: after installing it for the first time, restart the router
  (or the network) once; until then new WireGuard interfaces stay down.
- **VPN service** sends all devices, or chosen ones, through a VPN provider
  from its WireGuard configuration file, with an optional kill switch that
  blocks their internet while the tunnel is down. Addresses and networks can
  skip the VPN; sites (by name) need `dnsmasq-full`, which the Full DNS
  package add-on swaps in for the stock dnsmasq (DNS and DHCP restart once;
  not removable from netui, since that would leave no DHCP).
- **Tailscale** reaches home even behind carrier-grade NAT, with no port
  open: sign in with a Tailscale account, then optionally share the home
  networks and offer the router as an exit node (approve both in the
  Tailscale admin console).
- **Cloudflare Tunnel** publishes websites and apps at home under your own
  domain, even behind carrier-grade NAT: create a tunnel in the Cloudflare
  dashboard and paste its install command into the card; netui keeps only the
  token, which read-only users cannot see. Which hostname leads to which
  device is set in the dashboard. Only tunnels run with a token are set up
  from netui; one run from `/etc/cloudflared/config.yml` is shown and can be
  switched off and on.
- **DNS over HTTPS**: netui switches https-dns-proxy on and off and picks the provider. LAN devices that use
  their own DNS server are redirected to the router while it is on, and DNS over TLS is blocked, unless
  **Send devices' DNS to the router** is switched off (the package's `force_dns`).
- **Usage history** keeps monthly usage per device and per application. By
  default nlbwmon keeps it in memory; the switch on the Usage history page
  moves it to flash so it survives a restart.

### Backup and restore

**Settings → System → Backup** downloads all settings (and netui's own data:
its access point list and change history, not netui itself) as one file, and restores such a file: netui shows what
it contains before anything is sent, and follows the router if the backup
moves it to another address. A backup holds WiFi passwords and login hashes;
keep it private.

### Users and roles

**Settings → System → Users** adds people who can sign in to netui: an
**Admin** changes settings; **Read only** sees everything netui shows but
changes nothing, cannot download a backup and never sees a password or key
(WiFi, VPN, internet login, Dynamic DNS). Each user is a login on the router,
like the one `netui-passwd` creates.

### Security

- **Logins.** netui signs in with its own rpcd logins, never root. An admin can
  do anything root can (restore a backup, set root's password); a read-only
  user cannot change anything, and reads the configuration through netui's
  `netui.config`, which leaves out every password and key. Signing out ends
  the session on the router. Changing someone's password signs them out
  everywhere else.
- **HTTPS.** The session is a bearer token. Use HTTPS (see above); with
  **Always use HTTPS** on, plain HTTP visits are redirected. netui refuses to
  run inside another site's frame and ships a Content Security Policy that
  allows only its own scripts.
- **After a change that moves the router** to a new address, netui carries
  the session to the new address in the link. The new page takes it only if
  the router confirms it is an admin's session that may confirm the change,
  and never over a session the tab already has.
- **Access points.** The gateway keeps each access point's login in
  `/etc/netui/devices.json` (root only) and gives each access point a secret
  key at adoption. It then talks to the access point only over HTTPS, checked
  against that access point's own certificate, which the gateway pins after
  the access point proves with the key that the certificate is its own. So
  nobody on the network can read or change what passes between them (logins,
  WiFi passwords), even from the middle of the connection, and a device that
  copies an access point's MAC address to get its DHCP lease gets nothing.
  The certificate names the access point's address; when that changes, the
  access point makes a new one and the gateway pins it the same way. (It
  names the address as an IP entry, or where the access point's OpenWrt cannot
  write one, as a name the gateway then connects by; netui-agent before 0.7.0
  wrote a form that OpenWrt's newer TLS library refuses.) An
  access point without HTTPS proves itself before every new connection
  instead, and its panel suggests the HTTPS add-on. Access points with an
  older netui-agent cannot prove themselves; their panel says so.
  To update netui-agent on an access point, the gateway signs in to it over
  SSH, only at an address where the device proved it holds the key. It signs
  in with an SSH key of its own (Ed25519, one for each access point, made on
  the gateway and kept in `/etc/netui/ssh` for root only), so this also works
  where signing in with a password is off on the access point. The access
  point (netui-agent 0.7.3 and later, with dropbear as its SSH server, built
  with Ed25519 as all but the smallest images are) takes the public half over
  the relay, as one line marked `netui-gateway` in
  `/etc/dropbear/authorized_keys`; the request carries a seal made with the
  key the access point got at adoption, so a session of the gateway's login
  alone cannot plant an SSH key there. (An access point adopted before netui
  0.4.1 got its key later, through that login: with netui-agent 0.7.3 such a
  key no longer counts for this, and the access point's page says to adopt it
  again.) In its answer, sealed the same way, the
  access point names its SSH host keys, and the gateway signs in only to a
  device that has one of them. Forgetting the access point, putting back its
  settings or removing netui-agent takes the line out again, and forgetting
  deletes the key on the gateway, so a line left on an access point that was
  out of reach opens nothing; every other line of the file stays as it is.
  Where the access point does not have the key yet (an older netui-agent),
  the gateway uses the root password it set at adoption, and has the access
  point keep the key from then on; the first such sign-in keeps the SSH host
  key it meets and trusts the network once, like adoption does. The password
  is never offered to a device with another host key than the access point's,
  nor, when the access point should have the SSH key, to one whose host key
  the gateway does not know; and a sign-in with the SSH key alone never makes
  a host key known. Where the access point takes neither (an older
  netui-agent, passwords off), its details page shows the key to add by hand.
  The package comes from netui's download site over HTTPS and is checked
  against the site's SHA256SUMS.
  A monitored access point gives the gateway a login that can only read
  (its own ACL group, `netui-agent-monitor`), and the gateway refuses to
  relay anything but reads to it, so neither side can change it.
- **Passwords** for netui's logins are hashed (SHA-256-crypt) inside netui
  itself, so they never appear on a command line.
- **Releases** list a SHA256SUMS file; check a package against it before
  installing.

### Updating

Download the new package and run the same install command as in step 3. Your
settings and the `netui` login are kept.

On a router with little flash (8 MB), opkg can refuse with "Only have … kb
available": it counts netui unpacked (about 1 MB), while the router stores it
compressed, in about 200 KB. If `df /overlay` shows at least 300 KB free, run
`opkg install --force-space /tmp/netui.ipk`.

**Access points.** After updating netui on the main router, the **Devices**
page says which access points run an older netui-agent: **Update
netui-agent** installs the newest one on them from the main router (it signs
in to each over SSH with its own SSH key, or the root password netui set where
the access point does not have the key yet; their WiFi stays on). It works the same when the main
router can no longer talk to an access point's older netui-agent. A monitored
access point is updated on the device itself, like netui above with
`netui-agent.apk` or `netui-agent.ipk`. No internet on the main router? Put
copies of the download site's files (`netui-agent.apk`, `netui-agent.ipk`,
`SHA256SUMS`, `VERSION`) on a web server in your network and write its
address to `/etc/netui/downloads` on the main router.

Update netui-agent to 0.7.0 or later before the main router's OpenWrt. Newer
OpenWrt (the releases after 24.10.8 and 25.12.6, as their development
branches stand) refuses the certificate an older netui-agent makes, and the
main router cannot reach that access point until its netui-agent is updated.
The firmware update asks you to do that first.

netui tells you when there is one: the header shows the new version, and
**Settings → System → About netui** links to its release notes and lists the
commands for your router. To find out, the browser (not the router) asks
GitHub's API for the latest release at most once a day; **Check for updates
automatically** on that card switches it off, per browser.

### Firmware updates

**Settings → System → Firmware** checks for a newer OpenWrt and upgrades the
router with `owut` (attended sysupgrade). The OpenWrt build server makes an
image with the packages you have installed, and the router installs it and
restarts with its settings. Access points upgrade the same way from their
panel on the Devices page. The device needs internet access.

No internet on the router, or a particular version? **Install It by Hand**
under the same card takes a *sysupgrade* file from
[firmware-selector.openwrt.org](https://firmware-selector.openwrt.org/),
checks it is made for this router, shows its SHA-256 and installs it keeping
the settings. Packages installed with `apk`/`opkg` are not in that image and
need installing again afterwards.

netui is not in the OpenWrt package feeds, so the new image is built without
it. Its files are kept across the upgrade like settings are, so netui and the
access point agent keep working. (Backups leave them out: they hold settings
only, and restoring an older one does not put back an older netui.) Afterwards `apk`/`opkg` no longer lists the
package; installing it again (see Updating) puts it back on the list.

### Uninstalling

```sh
apk del netui        # OpenWrt 25.x / snapshots
opkg remove netui    # OpenWrt 24.10
```

This removes the UI and its permissions file but keeps the `netui` login. To
delete that as well: `uci delete rpcd.netui && uci commit rpcd && /etc/init.d/rpcd restart`.

Removing `netui-agent` from an access point leaves it working as an access
point, with the root password netui gave it (shown on its details page in the
gateway's netui until you forget it there); the gateway's SSH key leaves its
authorized keys. To go back to the settings it had
before adoption, Forget it with **Put back its settings** first, or run
`netui-agent restore` on it; after removing the package,
`sh /etc/netui-agent/before/restore.sh` still does it.

### Troubleshooting

- **Cannot sign in right after installing:** restart rpcd so it loads the new
  permissions: `/etc/init.d/rpcd restart`.
- **`UNTRUSTED signature`** from apk: add `--allow-untrusted` (step 3).
- **`unable to select packages` / dependency errors:** run `apk update` or
  `opkg update` first; the router needs internet access to fetch dependencies.
- **404 at `/netui/`:** check the files are there with `ls /www/netui`.

## Release

Push a tag: `git tag v0.7.3 && git push origin v0.7.3`. The Release workflow
tests and builds the UI, packages it with the official OpenWrt SDK images
(`.apk` from 25.12, `.ipk` from 24.10) and publishes both. Locally:
`npm run build && npm run package x86-64-openwrt-25.12 0.7.3` (needs Docker).

## Develop

```sh
npm install
cp .env.example .env.local   # set ROUTER_URL
npm run dev                  # /ubus is proxied to ROUTER_URL
npm test
npm run build                # typecheck + build; check:budget holds the initial load to 190 KB gzipped
```

## Dev router (Docker)

A disposable OpenWrt 25.12 container with the real rpcd, uhttpd, netifd, dnsmasq
and LuCI, plus two DHCP clients on its LAN. It serves `dist/` at `/netui/` and
mounts the ACL from this repo, so you can exercise the real login and ACL.

```sh
npm run router:up              # LuCI at http://10.231.1.2/, netui at http://10.231.1.2/netui/
echo ROUTER_URL=http://10.231.1.2 > .env.local
npm run record-fixtures:dev    # -> test/fixtures/ubus/dev-container/
npm run router:reset           # throw it away and start clean
```

Login `netui` / `netui`. `OPENWRT_TAG=x86-64-24.10.8 npm run router:reset` to try 24.10.

Simulated WiFi: run `sudo modprobe mac80211_hwsim radios=3` on the host, then
`npm run router:wifi`. Two radios go to the router and one to a station client
(`netui-client-tablet`). Only hwsim phys are moved; real WiFi hardware is never
touched. Radios return to the host when the containers stop, so re-run after
`router:up`. Undo with `sudo rmmod mac80211_hwsim`.

The client containers route through Docker's bridge (10.231.1.1), not through
the router, so their traffic does not show on the dashboard chart. Generate WAN
traffic from the router itself (`npm run router:shell`, then `ping 10.231.0.1`).

Limits: without hwsim there are no radios (iwinfo and `wireless` are empty), `system info`
reports the host kernel's memory and uptime, and ujail is shimmed out because
Docker denies its namespaces. It is not the target device and not a substitute
for the x86 VM when testing apply/rollback on network or firewall changes.

## Test VMs (ports, VLANs, firewall input)

Destructive changes (bridge membership, VLANs, the LAN address, firewall input)
are tested on OpenWrt x86 VMs under libvirt, never on a real router. Needs
membership of the `libvirt` group; no sudo.

```sh
dev/vm/vm.sh up          # router 10.232.1.1 (eth0 LAN, eth1 WAN, eth2-eth4 ports) + client VM on eth2
dev/vm/vm.sh deploy      # copy dist/ and the ACL; netui at http://10.232.1.1/netui/ (netui / netui)
dev/vm/vm.sh ssh 'bridge vlan show'
dev/vm/vm.sh client      # shell on the client, cabled to router eth2
dev/vm/vm.sh down
NETUI_VM=vlan scripts/record-fixtures.sh   # -> test/fixtures/ubus/vm/vlan/
```

To check a tagged VLAN end to end from the client:
`ip link add link eth0 name eth0.20 type vlan id 20 && ip link set eth0.20 up && udhcpc -i eth0.20`.

The recorded `vm/plain` and `vm/vlan` scenarios back the switch model tests and
`resetRouter({}, 'plain' | 'vlan')` in component tests.

## Testing

- Unit tests type against recorded fixtures in `test/fixtures/ubus/`. Record new
  ones with `npm run record-fixtures` (or `:dev`) before writing an API wrapper.
- Component tests mock `src/api/ubus.ts` with `test/fakeRouter.ts`, an in-memory
  router that serves the fixtures and stages uci writes with rpcd's recorded
  semantics (`uci changes` format, status 5/6 on confirm/apply, rollback
  restoring the staged changes). Assert on `router.writes()`.
- `test/applyFlow.ts` drives the review dialog (`review()`, `applyReviewed()`).
- `test/dom.ts`: use `type()` for inputs and `pick()` for `<select>`.
  `@testing-library/preact` turns `fireEvent.change` into an `input` event, so a
  select's `onChange` never fires with it; `pick()` dispatches a real `change`.
- Drawers are `<aside>` (role `complementary`); modals are `<dialog>`.
- `src/app/polling.test.tsx` renders every main page against a router that takes
  8 s to answer and checks that no call is sent again before it is answered.
  rpcd runs one call at a time, so a page that piles up requests stalls it.

### Router plugins

`scripts/test-plugins.sh` (needs Docker; CI runs it) starts a real ubusd and
rpcd with netui's plugins in the official OpenWrt 24.10 and 25.12 rootfs images
and runs `test/plugins/check.uc`: every plugin loads, the connection table stays
within its size and time limits, discovery with 120 hosts that do not answer
probes 16 at a time without holding rpcd up, and a device that does not answer
does not slow the device list. A second container then plays an access point
(`test/plugins/ap.sh`, `test/plugins/relay.uc`): the gateway reaches it over
HTTPS checked against its pinned certificate, with the TLS library and
certificate tool of the release under test, gives it its SSH key and updates
its netui-agent over SSH, with the key where signing in with a password is off
there and with the root password where the access point does not have the key
(the package manager there is a stand-in). `NETUI_AP_IMAGE=<image>` gives
the access point another release than the gateway.

### Firewall packet test

`scripts/test-fw.sh` (needs Docker, privileged) checks the Access Map against
the real firewall: each scenario in `test/fw/scenarios.ts` is compiled by fw4
in the official OpenWrt 25.12 rootfs image and loaded into the kernel, with a
network namespace per device, and TCP and UDP probes between them must land
exactly where the map says they do.

### Stress test on a router

`scripts/stress.sh` loads a real router and checks that rpcd stays responsive
and alive: it fills the connection table (UDP from this machine), adds fake DHCP
lease lines, lists adopted devices and, on an access point, hammers the agent's
unauthenticated calls. It reports how long other callers waited behind each call,
rpcd's size and whether it restarted. Only on a bench router: it swaps in this
checkout's plugins until it ends (restarting rpcd, which signs everyone out) and
puts everything back afterwards.

```sh
scripts/stress.sh 192.168.1.1                      # ssh/scp as root
scripts/stress.sh --luci --from 192.168.1.228 192.168.1.1
```

Run it on the slowest router you support before a release: on a 560 MHz MIPS
router the limits are what keeps the connection table read under a second.

### OpenWrt in a virtual machine

`scripts/test-vm.sh [24.10.8|25.12.6]` (needs Docker with `--privileged`, and
`/dev/kvm` for speed) boots the official x86-64 image of each release in QEMU
inside a container, installs this checkout's netui as the package would, and
runs the scenarios in `test/vm` against real netifd, firewall, dnsmasq and
package manager: the VPN service (traffic from a LAN device and from the router
through a WireGuard tunnel, skipped addresses and sites, the kill switch, IPv6
refused around an IPv4-only tunnel and carried through one with IPv6), the Full
DNS package swap with the router's DNS going away mid-swap, add-ons refused on a
nearly full flash, and the router plugin checks. The container stands in for the
internet (a WireGuard server, a web server that answers with the caller's
address, a DNS server) and a network namespace for a LAN device. About seven
minutes per release; `NETUI_VM_ONLY=<test name>` runs some, `NETUI_VM_HOLD=1`
keeps the VM up afterwards for a look (`docker exec netui-vm-<release> ...`).

### Bench check

`scripts/bench-check.sh [--stress]` checks real routers before a release,
listed in a config file (default `~/.cache/netui-bench/bench.conf`; the format
is in the script). Each router is identified first, by its ssh host key and the
network interface the route to it uses, so nothing goes to another device that
took the address. Then: release, package version, free flash and memory; on a
gateway, every netui plugin loaded, the reads the pages make (as a temporary
login with netui's own permissions, removed afterwards), each adopted access
point online, verified and answering through the gateway, and a VPN service's
handshake, IPv6 handling and where a device's traffic leaves; optionally an
add-on that cannot fit, and `stress.sh` on the routers marked for it.

## Install as a package

`openwrt/Makefile` packages the prebuilt `dist/` plus the ACL and a
`netui-passwd` helper. Use the SDK for the target release (25.x builds an
`.apk`, 24.10 an `.ipk`):

```sh
npm run build
ln -s "$PWD/openwrt" <sdk>/package/netui
make -C <sdk> package/netui/compile V=s     # -> <sdk>/bin/packages/*/base/netui-*.apk
```

Or in Docker, without installing an SDK:

```sh
docker run --rm -v "$PWD:/src" openwrt/sdk:x86-64-25.12.5 sh -c \
  'ln -s /src/openwrt package/netui && make defconfig && make package/netui/compile V=s && cp bin/packages/*/base/netui-*.apk /src/'
```

The SDK warns that `rpcd`, `uhttpd` etc. "do not exist" when no feeds are
installed; that is harmless, the dependencies are still recorded in the package.

On the router: `apk add --allow-untrusted netui-*.apk` (or `opkg install` on
24.10), then `netui-passwd` to create the login, and open `/netui/`.

## Manual setup (without the package)


1. Install the ACL and the rpcd plugins: copy `openwrt/files/usr/share/rpcd/`
   (`acl.d/netui.json` and the `ucode/netui-*` plugins) to `/usr/share/rpcd/`
   on the router. The plugins need `rpcd-mod-ucode` and `uclient-fetch`.
2. Create the dedicated rpcd login (never use root):

   ```sh
   uci add rpcd login
   uci set rpcd.@login[-1].username='netui'
   uci set rpcd.@login[-1].password="$(uhttpd -m 'choose-a-password')"
   uci add_list rpcd.@login[-1].read='netui'
   uci add_list rpcd.@login[-1].write='netui'
   uci commit rpcd
   /etc/init.d/rpcd restart
   ```

3. Deploy: `ssh root@$ROUTER_HOST mkdir -p /www/netui && ROUTER_HOST=... npm run deploy`,
   then open `http(s)://<router>/netui/`.

Serve over HTTPS where possible; the session id is a bearer token (see Security).

## License and trademarks

netui is released under the MIT license (see [LICENSE](LICENSE)).

netui is an independent open-source project. It is not affiliated with,
endorsed by or sponsored by [OpenWrt](https://openwrt.org/) or any router or
network equipment maker. *OpenWrt* is a registered trademark owned by
Software Freedom Conservancy (SFC). All other product names are trademarks of
their respective owners and are used only to describe compatibility.
