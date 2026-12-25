// The coordinator makes its certificates in-process (no openssl program on a clean machine). Checked with
// Node's own X.509 and TLS (OpenSSL inside Node): signatures, names, and the CA's name constraints enforced in a
// real handshake.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import tls from "node:tls";
import { makeCa, makeServerCert, ipBytes } from "../../packages/coordinator/dist/x509.js";

const key = () => crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });

test("x509: IP addresses as bytes", () => {
  assert.deepEqual([...ipBytes("10.0.0.1")], [10, 0, 0, 1]);
  assert.equal(ipBytes("fd00::1").toString("hex"), "fd000000000000000000000000000001");
  assert.equal(ipBytes("::ffff:192.168.1.2").toString("hex"), "00000000000000000000ffffc0a80102");
  assert.equal(ipBytes("2001:db8:1:2:3:4:5:6").toString("hex"), "20010db8000100020003000400050006");
});

test("x509: a CA and a server certificate it signs", () => {
  const caKey = key();
  const sKey = key();
  const caPem = makeCa({ key: caKey, commonName: "Maison coordinator CA (pc-1)", days: 3650, dns: ["pc-1", "pc-1.local"], ips: ["10.0.0.5"] });
  const ca = new crypto.X509Certificate(caPem);
  assert.equal(ca.ca, true);
  assert.ok(ca.verify(ca.publicKey), "self-signed");
  assert.match(ca.subject, /CN=Maison coordinator CA \(pc-1\)/);
  assert.ok(new Date(ca.validTo).getTime() - Date.now() > 3600 * 86400_000);
  const srv = new crypto.X509Certificate(makeServerCert({ key: sKey, caKey, caCert: caPem, commonName: "pc-1", days: 90, dns: ["pc-1", "pc-1.local"], ips: ["10.0.0.5"] }));
  assert.equal(srv.ca, false);
  assert.ok(srv.checkIssued(ca), "issued by the CA (issuer = CA subject)");
  assert.ok(srv.verify(ca.publicKey), "signed by the CA's key");
  assert.equal(srv.checkHost("pc-1.local"), "pc-1.local");
  assert.equal(srv.checkIP("10.0.0.5"), "10.0.0.5");
  assert.equal(srv.checkHost("other.example"), undefined);
  assert.match(srv.keyUsage?.join(",") ?? "", /1\.3\.6\.1\.5\.5\.7\.3\.1/, "serverAuth");
  // The server key is the one certified.
  assert.ok(srv.checkPrivateKey(crypto.createPrivateKey(sKey)));
});

async function handshake(caPem, certPem, keyPem, servername) {
  const server = tls.createServer({ key: keyPem, cert: certPem + caPem }, (s) => s.end("ok"));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await new Promise((resolve) => {
      const c = tls.connect({ host: "127.0.0.1", port: server.address().port, ca: caPem, servername }, () => {
        c.end();
        resolve("ok");
      });
      c.on("error", (e) => resolve(e.code ?? e.message));
    });
  } finally {
    server.close();
  }
}

test("x509: the CA's name constraints hold in a real TLS handshake", async () => {
  const caKey = key();
  const sKey = key();
  const caPem = makeCa({ key: caKey, commonName: "CA", days: 3650, dns: ["pc-1.local"], ips: ["10.0.0.5"] });
  const good = makeServerCert({ key: sKey, caKey, caCert: caPem, commonName: "pc-1", days: 90, dns: ["pc-1.local"], ips: [] });
  assert.equal(await handshake(caPem, good, sKey, "pc-1.local"), "ok");
  // A certificate the CA key signs for a name outside its constraints is refused by the client.
  const bad = makeServerCert({ key: sKey, caKey, caCert: caPem, commonName: "x", days: 90, dns: ["bank.example"], ips: [] });
  assert.notEqual(await handshake(caPem, bad, sKey, "bank.example"), "ok");
});
