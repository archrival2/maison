// mDNS on machines with several interfaces and on IPv6: which of this machine's addresses count as LAN
// (not containers, VM switches or VPN tunnels), the order a coordinator's addresses are tried in (same subnet
// first, routable IPv6 last, link-local and loopback never), and that the first one that answers wins.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { lanAddresses, candidateUrls, firstReachable } from "@maison/shared";

const i4 = (address, cidr, extra = {}) => ({ address, family: "IPv4", internal: false, mac: "aa:bb:cc:dd:ee:ff", cidr, netmask: "", ...extra });
const i6 = (address, extra = {}) => ({ address, family: "IPv6", internal: false, mac: "aa:bb:cc:dd:ee:ff", cidr: `${address}/64`, netmask: "", scopeid: 0, ...extra });

test("mDNS: LAN addresses leave out loopback, containers, VM switches, VPN tunnels and link-local IPv6", () => {
  const got = lanAddresses({
    lo: [i4("127.0.0.1", "127.0.0.1/8", { internal: true }), i6("::1", { internal: true })],
    eth0: [i4("192.168.1.20", "192.168.1.20/24"), i6("fe80::1"), i6("2001:db8::20")],
    wlan0: [i4("10.0.5.7", "10.0.5.7/16")],
    docker0: [i4("172.17.0.1", "172.17.0.1/16")],
    "br-5f2a": [i4("172.18.0.1", "172.18.0.1/16")],
    veth12ab: [i4("169.254.3.3", "169.254.3.3/16")],
    "vEthernet (WSL)": [i4("172.24.96.1", "172.24.96.1/20")],
    tailscale0: [i4("100.64.0.2", "100.64.0.2/32")],
    utun3: [i6("fd00::3")],
  });
  assert.deepEqual(
    got.map((a) => `${a.name} ${a.address}`),
    ["eth0 192.168.1.20", "eth0 2001:db8::20", "wlan0 10.0.5.7"],
  );
});

test("mDNS: a coordinator's addresses are tried same-subnet IPv4 first, then other IPv4, then routable IPv6", () => {
  const mine = [{ name: "eth0", address: "192.168.1.20", family: "IPv4", cidr: "192.168.1.20/24" }];
  const urls = candidateUrls(
    [
      { port: 7878, addresses: ["172.17.0.1", "fe80::5", "2001:db8::9", "192.168.1.5", "127.0.0.1", "169.254.1.1"] },
      { port: 7878, addresses: ["192.168.1.5", "10.8.0.3"] }, // the same coordinator heard on another interface
    ],
    mine,
  );
  assert.deepEqual(urls, ["http://192.168.1.5:7878", "http://172.17.0.1:7878", "http://10.8.0.3:7878", "http://[2001:db8::9]:7878"]);
  // IPv6 only: still found.
  assert.deepEqual(candidateUrls([{ port: 8878, addresses: ["fe80::1", "fd12:3456::7"] }], []), ["http://[fd12:3456::7]:8878"]);
});

test("mDNS: the first address whose /healthz answers wins, an unreachable one is skipped", async (t) => {
  const s = http.createServer((req, res) => res.end(req.url === "/healthz" ? "ok" : "no"));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => s.close());
  const dead = http.createServer();
  await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  const live = `http://127.0.0.1:${s.address().port}`;
  assert.equal(await firstReachable([`http://127.0.0.1:${deadPort}`, live], 2000), live);
  assert.equal(await firstReachable([`http://127.0.0.1:${deadPort}`], 1000), undefined);
  assert.equal(await firstReachable([]), undefined);
});
