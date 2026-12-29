import { lookup } from "node:dns/promises";
import net from "node:net";

function isDisallowedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some(Number.isNaN)) {
    return true;
  }

  const [a, b, c] = parts as [number, number, number, number];

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    // 100.64.0.0/10, RFC 6598. Several hosted Kubernetes offerings put pod
    // and service networks in here, where it reaches the same neighbours
    // 10/8 does on a plain VPC.
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // IANA special-purpose ranges: protocol assignments and documentation.
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    // Multicast, reserved and limited broadcast.
    a >= 224
  );
}

function ipv4FromBytes(bytes: number[]): string {
  return bytes.join(".");
}

// Expands an IPv6 literal (with optional `::` and dotted IPv4 tail) to its 16
// bytes. Every spelling a URL parser can emit goes through here, so all the
// embedded IPv4 forms below compare the same way.
function ipv6Bytes(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null;
  let input = ip.toLowerCase();
  const dotted = input.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted?.[1]) {
    const octets = dotted[1].split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((part) => part > 255)) return null;
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    input = `${input.slice(0, -dotted[1].length)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = input.split(":");
  }
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const group of groups) {
    const value = Number.parseInt(group, 16);
    if (Number.isNaN(value) || value < 0 || value > 0xffff) return null;
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

function isDisallowedIpv6(ip: string): boolean {
  const bytes = ipv6Bytes(ip);
  if (!bytes) return true;

  const zeros = (start: number, end: number) =>
    bytes.slice(start, end).every((byte) => byte === 0);

  // :: and ::1
  if (zeros(0, 15) && (bytes[15] === 0 || bytes[15] === 1)) return true;

  // IPv4-mapped ::ffff:0:0/96.
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isDisallowedIpv4(ipv4FromBytes(bytes.slice(12)));
  }

  // IPv4-compatible ::/96. URL parsers rewrite ::127.0.0.1 to ::7f00:1.
  if (zeros(0, 12)) {
    return isDisallowedIpv4(ipv4FromBytes(bytes.slice(12)));
  }

  // IPv4-translated ::ffff:0:0/96.
  if (
    zeros(0, 8) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    return isDisallowedIpv4(ipv4FromBytes(bytes.slice(12)));
  }

  // NAT64 well-known prefix 64:ff9b::/96.
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    zeros(4, 12)
  ) {
    return isDisallowedIpv4(ipv4FromBytes(bytes.slice(12)));
  }

  // 6to4 2002::/16 carries the IPv4 address in its next four bytes.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isDisallowedIpv4(ipv4FromBytes(bytes.slice(2, 6)));
  }

  // Unique local fc00::/7, link-local fe80::/10, site-local fec0::/10,
  // multicast ff00::/8.
  if ((bytes[0] ?? 0) === 0xff) return true;
  if (((bytes[0] ?? 0) & 0xfe) === 0xfc) return true;
  if (
    bytes[0] === 0xfe &&
    (((bytes[1] ?? 0) & 0xc0) === 0x80 || ((bytes[1] ?? 0) & 0xc0) === 0xc0)
  ) {
    return true;
  }

  return false;
}

export function isDisallowedAddress(address: string): boolean {
  // URL.hostname keeps the brackets on IPv6 literals, and net.isIP rejects
  // those, which would let http://[::1] slip past the checks below.
  const bare = address.replace(/^\[|\]$/g, "");

  if (bare === "localhost") {
    return true;
  }

  const version = net.isIP(bare);
  if (version === 4) {
    return isDisallowedIpv4(bare);
  }

  if (version === 6) {
    return isDisallowedIpv6(bare);
  }

  return false;
}

export function privateDestinationsAllowed(): boolean {
  return (
    process.env.KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS === "true" ||
    process.env.KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS === "1"
  );
}

export function nonRoutableDestinationMessage(label: string): string {
  return `${label} destination resolves to a non-routable address`;
}

export type DestinationPolicy = {
  // Ignore KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS and always require a
  // public address.
  alwaysPublic?: boolean;
};

export async function assertPublicDestination(
  destinationUrl: string,
  label: string,
  { alwaysPublic = false }: DestinationPolicy = {},
): Promise<void> {
  const url = new URL(destinationUrl);

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${label} URL must use http or https`);
  }

  if (!alwaysPublic && privateDestinationsAllowed()) {
    return;
  }

  if (isDisallowedAddress(url.hostname)) {
    throw new Error(nonRoutableDestinationMessage(label));
  }

  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new Error(`${label} destination could not be resolved`);
  }

  if (addresses.some((entry) => isDisallowedAddress(entry.address))) {
    throw new Error(nonRoutableDestinationMessage(label));
  }
}
