// dns-packet ships no types; Maison uses encode/decode only (discovery.ts, the coordinator's unicast answers).
declare module "dns-packet" {
  const dnsPacket: { encode(packet: any): Buffer; decode(buf: Buffer): any };
  export default dnsPacket;
}
