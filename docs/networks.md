# Networks

This page is for anyone whose computers don't find each other. After reading it, you can connect a machine to your pool
from another network, over a VPN, or from inside WSL or a container.

On an ordinary home or office network you need none of this. The machine that runs the pool announces itself, and the
others find it.

## See what a machine finds

Run this on the machine that can't find the pool:

```console
$ maison discover --times 5
found https://192.168.1.10:7878 in 540 ms
...
5 of 5 found a coordinator; this machine's LAN: wlan0 192.168.1.23/24
```

The coordinator is the machine that runs the pool. If the command finds it, the network is fine. If it finds nothing,
the announcement doesn't reach this machine. These are the usual reasons:

- The two machines are on different networks: behind another router, on a guest network, or in another VLAN.
- They are connected by a VPN. Most VPNs, Tailscale included, don't carry the announcement.
- The network blocks it, as many offices, hotels and cloud providers do. A firewall on either machine can too.
- This is WSL or a container, which has a network of its own.

In each case, [give the address yourself](#give-the-address-yourself).

## Give the address yourself

First give the machine that runs the pool an address that stays the same. On most routers you can reserve one for it,
under a name such as "DHCP reservation". A name that your network knows works too.

Then use that address on the other machine:

1. Open Maison there, or run `maison setup`.
2. Choose "Join an existing pool" and type the address, such as `192.168.1.10`. Then choose "Connect".
3. Go on as usual: [compare the codes](how-to/add-a-computer.md#on-the-first-computer) and approve the machine.

From a script, use a join code from the dashboard's Access page:

```bash
maison setup join --url http://192.168.1.10:7878 --code CODE   # a machine that runs jobs
maison config --url https://192.168.1.10:7878                  # a computer that only sends them
```

A join may start with `http://`, even when the pool uses HTTPS. Maison fetches the pool's certificate, changes to
`https://` and remembers the certificate from then on.

A machine that is in the pool already keeps its address in `<data>/config/worker.json`, as `coordinatorUrl`. If the pool
moves, change it there and restart Maison on that machine.

## Use a name from your own DNS

If your network has a DNS server of its own, an Active Directory domain or WINS, the short name of the machine works as
it is. Type `build-box`, and Maison asks for `build-box.local` first, then asks the system for `build-box`.

A full name, such as `build-box.corp.example.com`, needs one change first. A pool refuses names it doesn't know, because
a web page could use one to reach it. Setup says so when that happens. To add the name:

1. Open the dashboard under a name that works, or by the machine's IP address.
2. Under Settings, Advanced, set Address to `https://build-box.corp.example.com:7878`.
3. Restart Maison on the machine that runs the pool.

The `.local` name and the IP address go on working. A browser may ask you to trust the pool again, because its
certificate now has the new name. For a second name, add it to `allowedHosts` in `coordinator.json`.

Company networks often block the announcement that lets machines find the pool. Type the name there, as above.

## Connect over Tailscale or another VPN

Tailscale gives each machine a name that works from anywhere, `<machine>.<tailnet>.ts.net`. To use it for your pool:

1. Install Tailscale on the machine that runs the pool and on the others, signed in to the same tailnet.
2. On the machine that runs the pool, open `coordinator.json`. Set `publicUrl` to
   `https://<machine>.<tailnet>.ts.net:7878` and restart Maison. Its certificate then has that name too.
3. On each other machine, join with `--url http://<machine>.<tailnet>.ts.net:7878`.

To use the `100.x` address instead of the name, add it to `allowedHosts` in `coordinator.json` first, and restart.

A VPN can let more machines reach your pool than your own network does. Keep `requireAuth` on, as it is in every new
pool. Tailscale's access rules can also limit who reaches port 7878.

Don't open the port to the internet. Maison is made for a private network, and [Security](../SECURITY.md) says why.

## Connect from WSL or a container

WSL has its own network by default. It can reach your other machines but doesn't hear their announcements. Either give
the address, or let WSL share the network of Windows. For that, put these lines in `%UserProfile%\.wslconfig` and run
`wsl --shutdown`:

```ini
[wsl2]
networkingMode=mirrored
```

A container reaches the machine it runs on as `host.containers.internal`. [Containers](containers.md) has the steps.

## Change the port or open the firewall

Maison uses TCP port 7878. The machines also find each other on UDP port 5353. A firewall on the machine that runs the
pool has to let both in.

To use another port, install the pool with `--port 8080`. In a pool you have already, change `port` in
`coordinator.json`, restart Maison and give the other machines the new address. Linux and macOS let only an
administrator use a port below 1024, so take a higher one.

If something else uses the port, Maison doesn't start, and its log says so in one sentence.

## Check that it works

On the machine you connected, run `maison worker list`. It shows the machines of your pool. `maison doctor` checks the
connection, the certificate and the key, and says what to do when one is wrong.

## How machines find the pool

This section is for anyone who has to find out why a network doesn't work.

The coordinator announces `_maison._tcp` with mDNS on each network it is on, over IPv4 and IPv6. On macOS the system's
own service does this. Networks of containers, virtual machines and VPNs are left out, such as `docker0`, `br-*`,
`veth*`, `virbr*`, `vEthernet (WSL)`, `tailscale0`, `utun*` and `wg*`. So are IPv6 link-local addresses.

A machine that looks for the pool asks in three ways at once, for up to 5 seconds:

- It asks for a direct answer, at 0, 1, 2 and 4 seconds. That also works on Wi-Fi that drops multicast, and beside
  another program that holds the mDNS port.
- It listens for the usual announcement on the mDNS port.
- On Linux it also asks avahi, when that is installed.

It tries the addresses it gets in this order: those on a network it shares, other IPv4 addresses, then IPv6 addresses.
It uses the first one whose `/healthz` answers. When that answer says that the pool accepts only HTTPS, it uses the
`https://` address.

Finding an address isn't the same as trusting it. A machine that has joined remembers the pool's certificate, so a
stranger who answers later can't take its place. Until then, a pool found on the network gets no key and no join code.
[Keys, sign-in and HTTPS](access.md#https-and-key-pinning) explains the rest.
