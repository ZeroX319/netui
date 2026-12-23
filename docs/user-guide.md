# netui user guide

This guide walks you through setting up your network with netui, step by
step. You do not need to be a networking expert: each section says what a
setting is for before it says where to click. Technical words are explained in
the [glossary](#glossary) at the end.

netui runs on your router, a box running OpenWrt. It does not replace
OpenWrt's own settings pages (called **LuCI**); those stay available for
anything netui does not cover.

**Contents**

1. [Before you start](#1-before-you-start)
2. [Install netui](#2-install-netui)
3. [Sign in and find your way around](#3-sign-in-and-find-your-way-around)
4. [How changes work (and why you cannot lock yourself out)](#4-how-changes-work)
5. [Your internet connection](#5-your-internet-connection)
6. [WiFi](#6-wifi)
7. [A guest network](#7-a-guest-network)
8. [Your devices](#8-your-devices)
9. [Safety: ad blocking, filtering and the firewall](#9-safety-ad-blocking-filtering-and-the-firewall)
10. [More WiFi coverage: access points and mesh](#10-more-wifi-coverage-access-points-and-mesh)
11. [Reaching home from away (VPN)](#11-reaching-home-from-away-vpn)
12. [Keeping an eye on things](#12-keeping-an-eye-on-things)
13. [Updates and backups](#13-updates-and-backups)
14. [Other people who manage the network](#14-other-people-who-manage-the-network)
15. [On your phone](#15-on-your-phone)
16. [When something goes wrong](#16-when-something-goes-wrong)
17. [Glossary](#glossary)

---

## 1. Before you start

You need:

- **A router running OpenWrt 25.12 or 24.10.** If yours is new from the
  shop it probably runs the maker's own software; installing OpenWrt on it is
  a separate job (see [openwrt.org](https://openwrt.org/toh/start) for your
  model).
- **A computer** connected to the router, by cable or WiFi.
- **About 15 minutes** for the installation.

The router's address in this guide is `192.168.1.1`, OpenWrt's default. If
yours is different, use your own wherever you see it.

> **Tip.** Connect your computer with a network cable for the installation.
> Some settings briefly restart the WiFi, and a cable keeps you connected.

## 2. Install netui

Installing means signing in to the router and typing a few commands there.
You type them in a **terminal**:

- **Windows:** open *PowerShell* (search for it in the Start menu).
- **macOS:** open *Terminal* (in Applications → Utilities).
- **Linux:** open your terminal app.

The commands below use `ssh`, which signs you in to the router. It comes with
Windows 10 and later, macOS and Linux. The router needs internet access for
the installation: if it has none yet, connect its internet port to your modem
first.

1. **Find out which file you need.** In the terminal, type:

   ```sh
   ssh root@192.168.1.1 cat /etc/openwrt_release
   ```

   The first time, it asks whether you trust the router: type `yes`. Then it
   asks for the router's root password (the one you set when installing
   OpenWrt; if you never set one, it just lets you in). Look at the line that
   starts with `DISTRIB_RELEASE`:

   | It says | You need |
   |---|---|
   | `25.12…` or `SNAPSHOT` | `netui.apk` |
   | `24.10…` | `netui.ipk` |

2. **Download it to the router.** Sign in to the router, then type the
   `wget` line for your file:

   ```sh
   ssh root@192.168.1.1
   cd /tmp
   wget https://msjonker.github.io/netui/download/netui.apk    # 25.12 or SNAPSHOT
   wget https://msjonker.github.io/netui/download/netui.ipk    # 24.10
   ```

   This is always the latest version of netui.

3. **Install it.** Still signed in to the router, type the line for your file:

   ```sh
   apk update && apk add --allow-untrusted netui.apk    # 25.12 or SNAPSHOT
   opkg update && opkg install netui.ipk                # 24.10
   ```

4. **Choose a password for netui.** Still signed in to the router, type:

   ```sh
   netui-passwd
   ```

   Type a password (at least 8 characters) twice. Nothing appears on the
   screen while you type; that is normal. This creates the user **netui**.
   It is separate from the router's root password on purpose: netui can only
   do what netui needs.

5. Type `exit` to leave the router.

## 3. Sign in and find your way around

Open a browser and go to **https://192.168.1.1/netui/**. The first time, the
browser warns about the router's certificate: the router made it itself, which
is normal for a home router, so accept it. (If that address does not answer,
your router has no HTTPS yet: use **http://192.168.1.1/netui/** and add it
under **Settings → System → Secure Access**.) Sign in as `netui` with the
password you just chose.

While a netui page is open you stay signed in. Once nothing is using it (a
tab in the background, a computer asleep), netui signs you out after 5
minutes. On your own computer, tick **Keep me signed in** when you sign in to
make that up to a day; the browser remembers the tick.

![The dashboard](screenshots/dashboard.png)

The bar on the left (along the bottom on a phone) has the main sections:

| Section | What it shows |
|---|---|
| **Dashboard** | Is the internet up, how busy is the connection, how is the router doing, what happened recently. |
| **Topology** | A map: internet, router, access points, and which device is connected where. |
| **Devices** | Your router and any extra access points. |
| **Client Devices** | Every phone, laptop, TV and gadget on your network. |
| **Insights** | WiFi channels and neighboring networks, traffic, and usage history. |
| **System Log** | What happened on the router, in plain events. |
| **Settings** | Everything you can change, in tabs: WiFi, Networks, Ports, Internet, Firewall & Security, VPN, Routing & DNS, System, Diagnostics. |

The Dashboard's internet graph shows the last 10 minutes. netui only asks the
router for new figures while its page is open and in front, so it does not
keep a forgotten tab busy. The router keeps counting meanwhile, so for the
time the page was in the background the graph draws the exact average over
that time, as a flat stretch, and carries on from there.

**A brand-new router?** The Dashboard then says *Your router is not set up
yet* and offers **Set Up**: a few short steps to turn the WiFi on with a name
and password, check the internet connection, pick your time zone, and give
the router itself a password (for `ssh` and LuCI; netui keeps its own
sign-in). You see every change before it is made, and the last step shows a
QR code that phones can scan to join the new WiFi.

<img src="screenshots/setup.png" alt="Setting up a new router: the WiFi step, and the QR code at the end" width="520">

The first step is the WiFi name and password; the last shows the QR code.

Your initial in the top right corner opens a small menu: who you are signed in
as, the **theme** (*System* follows your computer's light or dark setting, or
pick *Light* or *Dark*; the choice is remembered in this browser), a link to
LuCI, and **Sign out**. The magnifying glass searches devices,
networks and settings (or press `Ctrl K`).

## 4. How changes work

Every setting that changes how your network works goes through the same
three steps, so a mistake can never cut you off for good:

1. You change something and click **Apply Changes**.
2. netui shows **Review Changes**: exactly what will change. Check it and
   click **Apply Changes** again (or **Discard**).
3. The router makes the change with a **30-second safety timer**. netui then
   checks that it can still reach the router and confirms. If it cannot (say
   the change cut your computer off), nothing is confirmed and the router
   puts everything back the way it was after 30 seconds.

![Reviewing a change before it is applied](screenshots/apply-review.png)

Some changes disconnect your computer or phone in a way it does not recover
from by itself: a new WiFi name or password, moving a network to other
addresses (say from 192.168.1.x to 10.0.0.x), moving the port your cable is
in to another network, or a 5 GHz channel that needs a radar check (marked
**DFS**; the WiFi on it pauses for about a minute). For those, the review
says what to do (join the renamed WiFi, unplug and replug your cable, or
turn WiFi off and on) and the safety timer is longer: 90 seconds, or 2
minutes for a radar check. Do it while netui waits; as soon as it reaches
the router again it confirms the change, and follows the router to its new
address if it moved. If you do nothing, the router puts everything back; if
you had already reconnected, reconnect once more.

If the router undid a change, netui tells you. Look at what you changed, and
try again more carefully, or ask for help.

**Settings → Change History** lists every change applied from netui: when,
by whom, from which page, and exactly what changed. **Undo This Change** puts
those settings back the way they were before it (through the same review and
safety timer). Changes made some other way (in LuCI, over ssh, or by a
service) are marked **Changed outside netui**: you can see what changed and
put it back as netui left it. The router keeps about the last 100 changes.

## 5. Your internet connection

**Settings → Internet** shows your connection to the internet (the **WAN**).

![The Internet page, warning that the provider shares its address](screenshots/internet.png)

- **Most connections need no setup.** If your router is plugged into a modem
  or into your internet provider's box, the connection type is usually
  *DHCP* and it just works.
- **Fibre or DSL with a username and password** (often called *PPPoE*):
  click **Edit** on **Primary (WAN1)**, choose PPPoE and enter the username
  and password your provider gave you.
- **"Behind carrier-grade NAT" or "behind another router".** netui warns
  you when your router has no address of its own on the internet: your
  provider shares one between several customers, or there is another router
  in front of yours. Your internet works, but nothing at home can be reached
  from outside: port forwards and the VPN server will not work. Ask your
  provider for a public IPv4 address, put the other router in bridge mode, or
  use Tailscale or Cloudflare Tunnel ([section 11](#11-reaching-home-from-away-vpn)),
  which work without one.
- **Speed Test.** Click **Run Speed Test** to measure your internet speed from
  the router itself, without WiFi getting in the way. It takes about 40
  seconds. It also grades **bufferbloat** (A+ to F): how much ping rises
  while the line is busy (F if ping goes unanswered). A C or worse means
  Smart Queues will help; if Smart Queues is already on, lower its limits a
  little and test again. (An add-on.)
- **Smart Queues** keep video calls and games smooth while someone downloads
  something big. Enter your connection's real speeds (run a speed test first)
  and turn it on. (An add-on.)
- **Acceleration** lets the router move established connections faster and
  with less work. **Software** suits most routers, and Smart Queues and
  speed limits keep working. **Hardware** is fastest, but only on routers
  whose network chip supports it (others use software instead), and traffic
  the chip moves skips Smart Queues and speed limits. With either, pausing a
  person blocks new connections, but ones already open last until they
  close. Not shown on an access point.
- **A second internet connection (Multi-WAN).** Click **Add WAN2** under
  **Multi-WAN** and choose where it comes from:
  - **Ethernet port**: a second modem or a 4G/5G router plugged into a free
    port.
  - **WiFi (repeater)**: the router joins another WiFi network, like a phone
    hotspot or a café's WiFi. Pick it from the list of nearby networks. The
    radio it uses moves its own WiFi to that network's channel; netui warns
    you if that radio also carries the mesh to your access points.
  - **USB tethering**: a phone or mobile hotspot plugged into the router's
    USB port, with USB tethering turned on. It connects by itself whenever
    it is plugged in. The drivers are an add-on (about 0.2 MB); phones that
    ask you to trust the router need the pairing add-on too (about 7.5 MB).

  Then choose:
  - **Failover**: everything uses your main connection; the second takes
    over only when the main one stops working, and hands back when it
    recovers. A WiFi repeater can **Stay idle while WAN1 works**: it
    connects only while WAN1 is down, so a phone hotspot is not used until
    it is needed. Switching takes about a minute, and the WiFi on that radio
    restarts briefly each time.
  - **Load balance**: both connections are used at once.

  A WAN2 card then shows its state, address and speed, and Smart Queues
  gets separate limits for WAN2. To send one device out a particular
  connection, open it under **Client Devices** and choose its **Internet
  connection** (see [Your devices](#8-your-devices)). With Tailscale
  installed, multi-WAN cannot switch connections while Tailscale uses its
  standard firewall mode; the Multi-WAN card says how to change it over
  ssh. (An add-on.)

**Add-ons.** Some features need an extra piece of software on the router.
Where one is missing, its card says what the feature does and shows an
**Install** button: click it, check the size, and click **Install** again.
The router downloads it (it needs to be online) and the feature appears when
it is done, usually within a minute. **Settings → System → Add-ons** lists
every add-on, installed or not, and can remove one again; its settings stay
on the router. Nothing switches on by itself just because it was installed.

![Installing an add-on: netui shows its size and the free space first](screenshots/addons.png)

## 6. WiFi

**Settings → WiFi** lists your WiFi networks and the radios that send them.

![WiFi settings](screenshots/wifi.png)

**Change the WiFi name or password:** click the WiFi network, change
**Name (SSID)** or **Password**, and apply. Devices that were connected have
to join again with the new password.

**Create a WiFi network:** click **Add WiFi Network**, give it a name and a
password, and choose which network its devices join (normally *LAN*).

**Good choices for most homes:**

- **Security:** WPA2/WPA3, so both old and new devices can connect.
- **One name for both bands.** Use the same name and password on 2.4 GHz and
  5 GHz; devices pick the better one by themselves.
- **Share WiFi:** the share button next to a network shows a QR code. Point
  a phone's camera at it to join without typing the password.

**Radios** (further down) set the channel and power of each radio. *Auto*
works well; if your WiFi is slow, **Insights → WiFi Environment** suggests a
less crowded channel.

**WiFi schedule** turns WiFi off at night, for example. (An
add-on.)

**Client Steering** (needs `usteer`) moves devices to the best band and the
nearest access point.

## 7. A guest network

Visitors should be able to use your internet without seeing your computers,
printers and cameras. That takes two steps, and an optional third.

1. **Create the network.** **Settings → Networks → Add Network.** Name
   it `guest` and set **Access** to **Isolated**: devices on it can reach the
   internet, but not your own network or each other. Apply.
2. **Give it WiFi.** **Settings → WiFi → Add WiFi Network.** Name it, for example,
   "Smith Guests", give it a password, turn on **Guest network** and choose the
   `guest` network. Apply.
3. **Optional: a sign-in page.** Like hotel WiFi, guests then see a page
   before they get internet. **Settings → Networks → Guest Portal:** turn on
   **Show guests a sign-in page**, choose the `guest` network, give the page a
   name, and choose how long a sign-in lasts and how fast each guest may go.
   The **Guests** list shows who is signed in; you can let someone in or sign
   them out. (An add-on.)

> **Do not put a sign-in page on your main (LAN) network.** Everyone,
> including you, would have to sign in.

## 8. Your devices

**Client Devices** lists everything that is or was connected. Devices
connected now come first: on WiFi, with the network name and band, or
**Wired** with the port the router heard them on (a device behind another
switch or access point shows that port). A device the router has not heard
from in the last five minutes is **Offline**, even while it still holds its
address for a few hours.

A WiFi range extender in repeater mode usually passes on every device behind
it under its own WiFi address. netui recognizes that: the extender is marked
**Repeater**, and the devices behind it show **Through** and the extender's
name, connected while their address answered there in the last five minutes.
The router cannot tell those devices apart by their hardware address, so
blocking, speed limits and pausing cannot single one of them out; doing it to
the extender affects every device behind it. A device behind it that sends
nothing at all for five minutes shows as Offline.

![A device's details](screenshots/client-connections.png)

Click a device to:

- **Give it a name** (*Alias*), so "android-5f2c…" becomes "Emma's phone".
- **Give it a fixed address** (*Fixed IP address*), which a printer, a game
  console or anything you forward ports to needs.
- **See what it is doing:** current speed, data used this session (and this
  month, with usage history turned on), and its open connections.
- **Reconnect** it (WiFi devices), which helps when it is stuck.
- **Wake** it: switch on a sleeping or powered-off computer that supports
  *Wake-on-LAN*, usually over a cable. (An add-on.)
- **Limit its speed** (*Speed limit*, under **Settings**): a download and an
  upload speed in Mbit/s, for example 10 down and 2 up for a games console
  that should not slow down everyone else. Leave one empty for no limit that
  way. The limit covers the internet and your other networks, not traffic to
  devices on the same network. Limited devices are marked **Limited** in the
  list.
- **Block** it: it can no longer reach the internet or your network until you
  unblock it (under **Firewall & Security → Blocked Devices**).
- **Choose its internet connection** (with a second connection set up, see
  [Your internet connection](#5-your-internet-connection)): **Automatic**
  follows the multi-WAN mode; **WAN1** or **WAN2** prefers that connection
  and moves to the other while it is down; **WAN1 only** or **WAN2 only**
  never moves. A device sent to WAN2 first gets no IPv6 to the internet,
  since IPv6 runs over WAN1 only.

### People

**People** groups devices by who uses them, so you can act on all of them at
once. **Add Person**, give them a name and tick their devices (a device
belongs to one person).

- **Pause Internet** turns the internet off for all of their devices right
  away, including anything already streaming: for 30 minutes, an hour, two
  hours, until the morning, or until you press **Resume Internet**. A pause
  with an end time ends on its own, even if nobody opens netui.
- **Bedtime** turns it off every chosen night, for example school nights from
  21:00 to 07:00. "Sun" is the night from Sunday into Monday. Times are the
  router's (set its time zone under **Settings → System**).

Paused devices stay on the WiFi and can still reach other devices on the same
network; they just cannot reach the internet or your other networks. Devices
are recognized by their MAC address: a phone that uses a private address for
your WiFi keeps it as long as it does not forget the network.

## 9. Safety: ad blocking, filtering and the firewall

**Settings → Firewall & Security.**

**Access Map** (the last tab) shows who can reach what. Pick a network or a
device: what can reach it is on the left, what it can reach is on the right.

![The Access Map for a home server: open to the internet on one port, closed to the other networks](screenshots/access-map.png)

Arrows point the way a connection starts; replies always come back. A thick
line means everything, a thin one some services (named, like *DNS, DHCP* or
*Port 22*), orange means open to the internet, and grey dashes mean blocked.
Click an arrow for the rules behind it, with a button to the tab where each
one is changed. Devices on the same network reach each other directly, past
the firewall: the map shows them as *Other … devices*, *Not filtered*. With
WiFi client isolation on, devices on the same WiFi band of one router are kept
apart (wired devices, the other band and other access points still get
through), and the map counts how many can still reach the device.

For a network, **Checks** compares the firewall with what the network is for:
*Trusted*, *Isolated servers* (a "DMZ": your other networks can manage the
servers, the internet reaches only the ports you forwarded, and the servers
cannot reach back), *Guests* (internet only), *Work* (internet only, and
closed both ways: nothing at home reaches it either), *Kids* (the family
content filter on, with plain DNS to other servers blocked), *Smart home*
(trusted networks control the devices; they cannot reach back), *No internet*
(cameras and anything that should work inside the house only) and, for a VPN
server's network, *Remote access* (what someone on the VPN gets). Nothing
is checked until you choose, and nothing is assumed from a network's name.
The same goes for which of your other networks count as trusted: only the
ones you marked. A gap, such as a server
network that can open the router's settings page, comes with a button that
closes it, through the usual review. Ports open to anyone that attackers try
first (remote desktop, file sharing, databases) are pointed out, and so are
port forwards that never apply because an earlier one takes the port.

Below the map, **Who Can Start Connections** lists every network against
every other. With many networks, ones that behave exactly alike fold into one
row (*Lab ×3*); click it to unfold. Where something depends on what netui
cannot read (an address list filled while the router runs, a hand-written
firewall file), the map says **Can't tell** rather than guessing "blocked".
A device's panel under **Client Devices** has the same view on its
**Access** tab.

The map is read from the firewall's configuration, the way the firewall
itself evaluates it; it does not watch traffic. It also counts what netui
knows from elsewhere: ports a device opened for itself (UPnP), a pause or
bedtime under People, WiFi isolation, a sign-in portal. A rule that opens
something from the internet without a port forward (OpenWrt ships one for VPN
passthrough) is shown as open over IPv6 only. Rules other programs hand the
firewall (an ad blocker that sends all DNS to the router and blocks encrypted
DNS, for example) are counted too, marked as added by that program. What it
cannot see is listed at the bottom of the tab under **What This Map Does Not
See**: hand-written firewall files, a tunnel service publishing devices from
its own account, and the like. With such rules loaded, no check is marked as
passed.

**Ad Blocking** (tab *Ad Blocking & Filtering*) blocks ads, trackers and
known bad sites for every device in the house, including smart TVs and
phones, without installing anything on them. Turn on **Block ads and
trackers**, keep the suggested list, and apply; the lists download in about a
minute. If a website stops working, put its name under **Never block**.
(An add-on.)

**Send devices' DNS to the router** (on the Ad Blocking card, and on the
DNS over HTTPS card) is on by default: devices set to their own DNS server
get the router's answers, so ads stay blocked on them too, and encrypted DNS
over TLS is blocked. A phone's **Private DNS** set to a server name then
stops working. Turn the switch off to leave such devices alone; every other
device still uses the router. It covers the firewall zone the card names
(`lan` unless you changed it), not guest or other networks; **Force all
devices to use the router's DNS** below covers every network, without
blocking encrypted DNS.

![Ad blocking](screenshots/ad-blocking.png)

**Content filtering** (same tab) is for families: per network, choose
**Malware blocking**, or **Family** to also block adult sites. It uses
Cloudflare's free filtering service. Devices on that network are given the
filtering DNS servers, and DNS to any other server is refused on every way
out to the internet (the VPN service's too). While a network is filtered, ad
blocking and DNS over HTTPS stop sending its DNS to the router, which would
answer without the filter; they do again once no network is filtered.
**Partly applied** with a **Repair** button means something changed since
(a second way out, or one of those turned back on): Repair puts it right.
Through a VPN service, some providers answer every DNS lookup themselves, so
the filter may not apply there. netui says so on the network's row; adding
the two filtering servers it names to the VPN's **Skip the VPN** list sends
those lookups around the tunnel.

**Port Forwarding** lets something on the internet reach a device at home,
for example a game console or a home server. Only add what a device's manual
asks for, and give that device a fixed address first (see
[Your devices](#8-your-devices)).

**DMZ** (on the same tab) sends everything that comes in from the internet,
and that no port forward or router service already uses, to one device. Some
game consoles want this. That device is then fully exposed to the internet:
use it only for something that needs it, and give it a fixed address first.

**Local DNS records** (**Settings → Routing & DNS → DNS**) give a device a
name every device on your networks can use, like `nas.lan`. A host name like
`*.home.lan` covers `home.lan` and every name under it, which helps when one
device serves several sites.

**Force all devices to use the router's DNS** (same tab, under DNS settings)
answers DNS that devices send to any other server from the router, so local
names, ad blocking and the VPN service's chosen sites hold for devices that
were set to their own DNS server too. Encrypted DNS (DoT, DoH) and VPNs on
the device are not caught, and networks with Content Filtering keep their
filtering servers. Ad blocking and DNS over HTTPS each have a switch of their
own that does this and also blocks DNS over TLS (see above); netui says so
here while one of them is on.

**DNS over HTTPS** (**Settings → Routing & DNS → DNS**) encrypts the router's
name lookups ("where is example.com?"), so your internet provider can no
longer see or change them. Turn on **Encrypt DNS** and pick a provider; some
also block malware or adult sites. Its **Send devices' DNS to the router**
switch works as on the Ad Blocking card. (An add-on.)

**Policies** and **Traffic Rules** decide which networks may talk to which.
The defaults are safe: leave them unless you know why you want a change.

**Health Check** (**Settings → Health Check**) looks over all of this for you:
anything open to the internet, WiFi without a password or with an old or
easily guessed one, WPS, a guest network that can reach your other devices,
automatic port forwarding (UPnP) without secure mode, a DMZ, Smart Queues or
speed limits that hardware offloading skips, and a clock that is never set.
It also looks for a router service (sign-in pages, ssh, DNS) opened to the
internet by a rule meant for every network, or by a port forward that ends on
the router itself. Each finding says why it matters; most have a button that
fixes it (through the usual review, see [How changes work](#4-how-changes-work)).
On an access point, a guest network that goes out through your LAN cannot be
blocked from it without losing the internet: Health Check says so and points
to a traffic rule instead. **Ignore**
hides a finding in this browser. The dashboard shows a line when something
needs a look.

## 10. More WiFi coverage: access points and mesh

If WiFi does not reach every room, add another OpenWrt router as an **access
point** (an extra WiFi transmitter for the same network). netui manages it
from your main router, so you set everything up in one place.

1. **Prepare the second router.** Install `netui-agent` on it the same way
   you installed netui ([step 2](#2-install-netui)), with `netui-agent.apk` or
   `netui-agent.ipk` in place of `netui.apk` or `netui.ipk`. Then, still
   signed in to it, run `netui-agent prepare`. It saves the router's current
   settings (so you can go back later) and makes it a plain access point that
   takes its address from your main router. A router that already works as an
   access point with a fixed address keeps that address.
2. **Plug it in.** Connect any of its ports to a LAN port of your main router
   with a cable.
3. **Adopt it.** Open **Devices** in netui. After a few seconds it appears
   under **Ready to Adopt**. Click **Adopt**, give it a name ("Upstairs"), and
   enter its current root password. It restarts its network and then
   broadcasts your WiFi networks. Not there after a minute? Click **Scan
   again**: a device that did not answer the first time is otherwise checked
   again only every 10 minutes.

![Devices](screenshots/devices.png)

From then on, every WiFi change you make on the main router is copied to the
access point. Click it in **Devices** to open its panel: how it is connected,
the devices on its WiFi, its radios, firmware updates and add-ons. Under
**Radios**, **Edit** sets the channel, width and power for that access point
alone, so two access points near each other do not have to share a channel.

The main router talks to an access point over an encrypted connection that
only that access point can answer, set up with a secret the two share since
adoption. Another device on your network cannot pose as it or read what passes
between them. An access point without HTTPS says so in its panel (install
**Secure Access (HTTPS)** among its add-ons), and one with an older
`netui-agent` asks for the current one.

![An access point's panel](screenshots/access-point.png)

**Your other networks on access points.** Networks you create under
**Settings → Networks** (an IoT network, a guest network) reach every access
point too, over its cable or the mesh. Their WiFi is copied like the main
WiFi, so a smart plug can join the IoT WiFi upstairs. **Settings → Ports**
has a row of devices: pick the access point to see its ports, and click a
port to put it on another network. For example, plug a camera into an access
point's port and put that port on the IoT network. The port that leads to the
main router is marked **To this router** and always carries every network.
Changes are reviewed and applied like any other: if one cuts the access point
off, it undoes the change by itself after 30 seconds.

![An access point's ports](screenshots/ports.png)

The first time netui carries these networks to an access point, the access
point restarts its network for a few seconds and may get a new address from
the main router.

**Finding an access point again.** On its panel, **Keep This Address** makes
the main router always give it the same address (a reservation, like the one
for any device under **Client Devices**). Its name works too: an access point
named "Upstairs" answers at `Upstairs.lan`, so `ssh root@Upstairs.lan` reaches
it from a computer on your network.

**WiFi only on the access points.** When you create or edit a WiFi network,
**Broadcast from** chooses between this router and its access points, or the
access points only (for example when the main router sits in a cupboard). A
main router without WiFi of its own offers only the access points. The WiFi
page shows which access points broadcast each network.

**Removing an access point.** **Forget** on its panel stops managing it. You
choose: it stays an access point with the WiFi it has, or it puts back the
settings it had before you adopted it (network, WiFi, firewall and its old root
password) and restarts. If it was a router before, it hands out addresses
again, so plug your main router into its internet port, or unplug it, first.
Removing `netui-agent` from it later does not change its settings; signed in to
it, `sh /etc/netui-agent/before/restore.sh` still puts back the old ones.

**Watching an access point without changing it.** If you already have
access points set up the way you like, you can add them to netui just to see
them: their clients, radios, uptime and memory on the dashboard, the Devices
page and in Topology. Install `netui-agent` on it (0.4.10 or later; skip
`netui-agent prepare`), then click **Adopt** and choose **Monitor only**. Its network,
WiFi, firewall and root password stay exactly as they are. It gets one thing:
a login for the main router that can read but not change anything.

**Secure connection** (on by default) encrypts what the main router reads
from it. To do that it replaces the access point's self-signed web
certificate with one for its addresses, so your browser asks once more before
opening the access point's own web interface. Turn it off to keep the
certificate; the main router then reads over plain HTTP, after the access
point proves who it is.

A monitored access point shows **Monitored** in Devices, and its panel shows
everything with no buttons that change it: no WiFi copying, radio edits,
restarts, firmware or add-ons. Its ports are shown read-only. Your WiFi
changes on the main router are not copied to it, and it does not join the
mesh. **Forget** removes the login again and puts its old certificate back.
To manage it fully later, Forget it and adopt it again with **Manage it**.
Removing `netui-agent` from a monitored access point leaves the login;
`sh /etc/netui-agent/monitor/undo.sh` removes it.

**Wireless Mesh.** Once adopted with a cable, an access point can also
connect to the main router over WiFi. Turn on **Settings → WiFi → Wireless
mesh**. Then you can move the access point somewhere without a cable: it
finds the main router through the air. With the cable plugged in it uses the
cable, and falls back to the mesh if the cable is pulled. Mesh needs the full
version of the WiFi software on every router: the mesh card offers to install
it on the main router, and each access point's panel in **Devices** has it
under **Add-ons**. WiFi restarts once while it installs.

**Where to place it:** halfway between the main router and the area with poor
WiFi, not in the dead zone itself. In **Devices**, the access point's signal
to the main router should be better than about −70 dBm.

## 11. Reaching home from away (VPN)

A **VPN** lets your phone or laptop use your home network from anywhere: to
reach a home server, or to browse safely on hotel WiFi.

1. **Settings → VPN → Create VPN Server.** The defaults are fine. If your
   internet provider changes your address now and then, set up **Dynamic DNS**
   first (**Settings → Internet**) and use that name as the **Endpoint**.
2. Add a client for each phone or laptop. netui shows a QR code: scan it in
   the **WireGuard** app on the phone. For a laptop, download the
   configuration file and import it in the WireGuard app.

(An add-on: **WireGuard VPN**. Restart the router once after installing it.)

![The VPN page: the server and its clients, Tailscale, and a VPN service](screenshots/vpn.png)

**Tailscale** is the easier way in when the VPN server cannot work: if your
provider uses carrier-grade NAT (netui warns you), or you cannot or do not
want to open a port. Install the Tailscale add-on on its card (about 26 MB), then
**Settings → VPN → Tailscale → Connect** and sign in with a Tailscale
account (free for personal use). Install the Tailscale app on your phone and
laptop with the same account. With **Share my home network** on, they reach
every device at home, not just the router; with **Use this router as an exit
node** on, they can send all their internet traffic through home, say on
public WiFi. Approve both for this router in the Tailscale admin console.

**Cloudflare Tunnel** publishes a website or app at home (a home server, a
camera's page, a photo library) under your own domain, without a public
address or an open port. You need a Cloudflare account with your domain on it.
Install the Cloudflare Tunnel add-on on its card (about 25 MB). In the
Cloudflare dashboard, open **Networks → Tunnels**, create a tunnel, choose its
connector, and copy the install command it shows. Paste it into the card on
**Settings → VPN** and click **Connect**: netui keeps only the token, and the
card turns *Connected* within a few seconds. Then, on the tunnel's page in the
dashboard, add a public hostname for each website or app with the device's
address at home, for example `http://192.168.1.20:8080`. Anyone on the
internet can open a published hostname, so protect anything private (this
router's pages included) with an Access policy there. **Turn Off** stops the
tunnel and keeps the token; **Remove** forgets it (the tunnel itself stays in
your account).

**Using a VPN service** (the other way round): **Settings → VPN → VPN Service
→ Set Up** sends your home's internet traffic through a VPN provider, for
privacy or to appear in another country. Download a **WireGuard**
configuration file from your provider (choose a server location there) and
load it. Choose **All devices** (everything on the LAN, and the router
itself; other networks such as a guest network go out directly), only
**Chosen devices** (give them fixed addresses first), or **Chosen sites**
(see below), and turn on **Block the internet if the VPN is down** if
nothing should ever go out without it. After
installing WireGuard for the first time, restart the router once. Some
providers' files leave the private key for you to fill in (a placeholder such
as `<insert your private key here>`): create a key pair on the provider's
website, which shows the private key once, and paste it into the
`PrivateKey` line.

IPv6 never goes around the VPN. If your provider's file carries IPv6, IPv6
goes through the VPN like everything else (for all devices). If it carries
only IPv4, IPv6 is blocked while the VPN is on and devices use IPv4 instead;
chosen devices' IPv6 is always blocked while it is on, since only their IPv4
goes through it. The VPN service card says which applies. A VPN service set
up with netui 0.4 or earlier still lets IPv6 go around it until you open it
with **Edit** and apply the changes once; the card says so until then.

**Skip the VPN for** lists sites and addresses that go out directly, for
example a bank or a streaming service that blocks VPNs, or a work network:
one per line, a site like `example.com` (its subdomains too), an address, or
a network like `203.0.113.0/24`. They still work while the VPN is down, even
with the block on. Sites need the **Full DNS package** add-on (about 1.5 MB;
DNS and DHCP restart once while it installs), and work for devices that ask
the router for DNS, which most do. A device that looked a site up before
uses the VPN for it until it looks it up again, usually within minutes.

**Chosen sites** turns this around: only the sites, addresses and networks
you list go through the VPN, for every device on the LAN, and everything
else goes out directly. Sites need the Full DNS package, like skipped ones,
and are looked up through the VPN provider's DNS. With **Block the chosen
sites if the VPN is down** on, only those are blocked while the VPN is down;
without it, listed addresses go out directly, but the chosen sites may not
load until the VPN is back, since they are looked up through it.

netui never removes the Full DNS package: without it the router has no DHCP
or DNS. If it is removed by hand, or a firmware image flashed by hand leaves
it out, netui says so on the VPN service card (sites then go through the VPN;
addresses and networks still skip it) and offers to install it again. To go
back to the standard version yourself over ssh, replace it in one step; the
router looks names up through it, so it cannot download anything once it is
gone:

- OpenWrt 25.12: `apk add dnsmasq '!dnsmasq-full'`
- OpenWrt 24.10: `cd /tmp && opkg update && opkg download dnsmasq && opkg remove dnsmasq-full && opkg install /tmp/dnsmasq_*.ipk`

## 12. Keeping an eye on things

- **Dashboard:** whether the internet is up, in a sentence, with the live
  speed and the path from the internet to your WiFi, wired devices and access
  points; the router's health, the last speed test, recent activity and the
  busiest devices.
- **Topology:** who is connected where, at a glance.
- **Insights → WiFi Environment:** how busy each WiFi channel is and which
  neighboring networks use it. Use **Scan** and follow the suggestion if
  your channel is crowded.
- **Insights → Traffic:** what is using your connection right now.
- **Insights → Usage History:** how much each device and each application
  used this month and in earlier months. Turn on **Keep history across
  restarts** so a restart does not erase it. (An add-on.)

![Usage history](screenshots/usage.png)

- **System Log:** a readable list of events (devices joining, the internet
  going down and up, changes made).

## 13. Updates and backups

**Firmware updates.** **Settings → System → Firmware → Check for Updates.**
If there is one, click **Update**: the router has an image built with your
add-ons, installs it and restarts. Allow about five minutes; your settings and
netui are kept. *A new build of OpenWrt 25.12.6* means the same release with
newer versions of some packages: it is installed as a whole new image too,
never by upgrading packages one by one on the router. Access points update the same way from their panel in
**Devices**. (Standard OpenWrt 25.12 includes this; otherwise it is an add-on.)

**Installing a firmware file yourself.** If the router has no internet, or
you need a particular version, download the *sysupgrade* file for your model
from [firmware-selector.openwrt.org](https://firmware-selector.openwrt.org/)
and use **Settings → System → Firmware → Install It by Hand**. netui checks
that the file is made for your router and shows its checksum (compare it with
the one on the download page) before anything is installed. Settings are
kept.

**Router Password.** **Settings → System → Router Password** sets the
password for `ssh` and LuCI. A new router has none, so anyone on your network
could sign in to it: set one.

**SSH.** **Settings → System → SSH** turns command-line access (`ssh`) on or
off, limits it to your local network, sets its port, and turns **Password
sign-in** off once you have added a key. **Add SSH key** takes the contents
of a `.pub` file. netui will not let you remove the last key while password
sign-in is off. Key changes take effect at once: they do not go through the
review and are not in Change History. Other lines in the keys file (comments,
keys with options) are kept as they are.

**Updating netui itself.** The header shows **netui 0.x.y available** when a
newer version is out (**Settings → System → About netui** shows the version
you have). The card links to what's new and gives the three commands to run on
the router over ssh; it is the same download and install as in
[step 2](#2-install-netui). Your settings stay. On a router with 8 MB of storage, opkg
can say "Only have … kb available" although netui fits: it counts netui
unpacked (about 1 MB), but the router stores it compressed, in about 200 KB.
If `df /overlay` shows at least 300 KB free, type
`opkg install --force-space netui.ipk` instead. To look for a new version, your
browser (not the router) asks GitHub once a day; switch that off under **Check
for updates automatically**, and use **Check Now** instead.

**Updating your access points.** Each access point runs a small helper,
netui-agent, that should be as new as netui on the main router. After you
update netui, the **Devices** page tells you which access points run an older
one. Click **Update netui-agent**: the main router signs in to each of them
and installs the newest one, in about a minute, and their WiFi stays on. An
access point you only monitor is not yours to change from here: update
netui-agent on it the way you installed it.

Do this before you update the main router's firmware. Newer OpenWrt releases
no longer accept the certificate an older netui-agent (before 0.7.0) makes,
and the main router then loses its connection to that access point; the
firmware update reminds you. If it happened anyway, **Update netui-agent**
still works: it does not need that connection.

The main router signs in to an access point with an SSH key of its own, which
the access point keeps among the keys allowed to sign in as root (one line,
marked `netui-gateway`). So updating also works if you turned off signing in
with a password on the access point. An access point's page says whether it
has the key, under **Settings**. One with a current netui-agent gets it by
itself; an older one gets it the first time you update it. Only if you turned
password sign-in off on an access point that still runs an older netui-agent
(before 0.7.3) do you have to help once: **Show Key** on its page gives you
the line to add there (in LuCI under **System → Administration → SSH-Keys**).
Forgetting an access point takes the key out again.

**Backups.** **Settings → System → Backup → Download** saves every setting in
one file. Do this before big changes, and keep the file somewhere safe: it
contains your WiFi passwords. **Restore…** puts a backup back; the router
restarts with those settings.

![System settings, with a firmware update being built](screenshots/system.png)

## 14. Other people who manage the network

**Settings → System → Users → Add User.**

- **Admin** can change everything.
- **Read only** can look at everything (devices, usage, settings) but change
  nothing, cannot download backups, and never sees passwords or keys (WiFi,
  VPN, the internet login). Good for a family member who wants to see what is
  going on, or for helping someone remotely without risk. (So a read-only
  user cannot share the WiFi with a QR code either.)

Each person signs in with their own name and password. You cannot remove
yourself, and there is always at least one admin. **Sign out** (under your name,
top right) ends the session on the router too. Giving someone a new password
signs them out everywhere they were signed in.

**Use the secure address.** Open netui as **https://** (for example
https://192.168.1.1/netui/). The first time, the browser warns about the
router's certificate: the router made it itself, which is normal at home.
netui shows a reminder while you use plain http://. **Settings → System →
Secure access → Always use HTTPS** then sends every plain visit to the secure
address (it can only be switched on from the secure address, so it cannot
lock you out). A router without HTTPS offers it there as an add-on.

## 15. On your phone

netui works in a phone's browser: open the same address while connected to
your WiFi. The sections move to a bar along the bottom.

<img src="screenshots/mobile.png" alt="netui on a phone" width="300">

## 16. When something goes wrong

**I cannot open netui.**
- Make sure your computer is connected to the router (WiFi or cable) and try
  **https://192.168.1.1/netui/** (or **http://192.168.1.1/netui/**) again.
- If you changed the router's address under **Networks**, use the new one.

**netui says the router undid my change.** That is the safety timer at work
(see [How changes work](#4-how-changes-work)): the change cut off netui's
connection to the router. Your network is as it was before. If the review
asked you to reconnect (a new WiFi name or password, new addresses), try
again and reconnect while netui waits.

**I forgot the netui password.** Sign in to the router with `ssh
root@192.168.1.1` and run `netui-passwd` again to set a new one.

**The internet is down.** The **Dashboard** says whether the router itself
is online. If it is not, open **Settings → Diagnostics → Run Check**: it
tests the cable, the address from your provider, the internet and name
lookup in turn, and says what to do about the first one that fails. Restart
your modem, check the cable between modem and router, then look at
**Settings → Internet**. On a router used as an access point (its internet
comes through the LAN from your main router), the check tests the link to the
main router and the address it gave instead. **Diagnostics** can also *ping*, *trace the route
to* or *look up* any name or address from the router. If the router is online
but one device is not, open that device in **Client Devices** and check it is
not blocked.

![The connection check and a traceroute](screenshots/diagnostics.png)

**A website does not work since I turned on ad blocking.** Add the site's
name under **Never block** (Firewall & Security → Ad Blocking & Filtering).

**Something netui does not cover.** Open LuCI from the menu under your
initial (top right), or from **Settings → Advanced (LuCI)**.

**Everything is broken.** Restore your last backup (Settings → System →
Backup). If you cannot reach the router at all, OpenWrt's failsafe mode and
reset are described at
[openwrt.org/docs/guide-user/troubleshooting/failsafe_and_factory_reset](https://openwrt.org/docs/guide-user/troubleshooting/failsafe_and_factory_reset).

---

## Glossary

**Access point.** A device that sends out WiFi for your network. Your router
is one; you can add more for better coverage.

**Band (2.4 GHz / 5 GHz).** WiFi radio frequencies. 2.4 GHz reaches further
through walls; 5 GHz is faster at shorter range.

**Channel.** A slice of a band. Neighboring WiFi on the same channel slows
yours down.

**DHCP.** How devices get an address automatically when they join the
network.

**DNS.** The internet's phone book: it turns names like example.com into
addresses. Ad blocking and content filtering work through DNS.

**Firewall.** Rules that decide what may reach what: for example, the
internet may not reach your devices unless you forward a port.

**IP address.** A device's address on a network, like `192.168.1.23`.

**LAN.** Your own (local) network at home.

**LuCI.** OpenWrt's built-in settings pages, for everything netui does not
show.

**Mesh.** Access points connecting to each other over WiFi instead of a
cable.

**OpenWrt.** The free router software netui runs on.

**Port forwarding.** Letting a specific kind of traffic from the internet
through to one device at home.

**SSID.** The name of a WiFi network.

**VPN.** A secure tunnel from a device far away into your home network.

**WAN.** Your router's connection to the internet.
