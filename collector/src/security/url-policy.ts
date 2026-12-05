import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

export interface UrlPolicyOptions {
  allowedProtocols?: readonly string[];
  allowedHosts?: readonly string[];
  maxRedirects?: number;
  /** Explicit test-only escape hatch for a local mock HTTP server. */
  allowLoopbackForTests?: boolean;
  lookupHost?: (hostname: string) => Promise<readonly string[]>;
}

export interface ValidatedUrl {
  url: URL;
  hostname: string;
  connectAddress: string;
  addressFamily: 4 | 6;
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.google',
  'instance-data.ec2.internal',
]);

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 0
    || a === 10
    || a === 100 && b >= 64 && b <= 127
    || a === 127
    || a === 169 && b === 254
    || a === 172 && b >= 16 && b <= 31
    || a === 192 && b === 0
    || a === 192 && b === 168
    || a === 192 && b === 2
    || a === 192 && b === 88
    || a === 198 && (b === 18 || b === 19 || b === 51)
    || a === 203 && b === 0
    || a >= 224;
}

function isPrivateIpv6(host: string): boolean {
  const normalized = host.toLowerCase();
  const dottedMappedIpv4 = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  const hexMappedParts = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  const hexMappedIpv4 = hexMappedParts
    ? `${Number.parseInt(hexMappedParts[1], 16) >> 8}.${Number.parseInt(hexMappedParts[1], 16) & 255}.${Number.parseInt(hexMappedParts[2], 16) >> 8}.${Number.parseInt(hexMappedParts[2], 16) & 255}`
    : undefined;
  const mappedIpv4 = dottedMappedIpv4 ?? hexMappedIpv4;
  return normalized === '::'
    || normalized === '::1'
    || normalized.startsWith('fe80:')
    || normalized.startsWith('fec0:')
    || normalized.startsWith('fc')
    || normalized.startsWith('fd')
    || normalized.startsWith('ff')
    || normalized.startsWith('100:')
    || normalized.startsWith('2001:2:')
    || normalized.startsWith('2001:10:')
    || normalized.startsWith('2001:20:')
    || normalized.startsWith('2001:db8')
    || (mappedIpv4 !== undefined && isPrivateIpv4(mappedIpv4));
}

function isBlockedIp(host: string): boolean {
  const version = isIP(host);
  if (version === 4) {
    return isPrivateIpv4(host);
  }
  if (version === 6) {
    return isPrivateIpv6(host);
  }
  return false;
}

export class UrlPolicy {
  readonly maxRedirects: number;
  private readonly allowedProtocols: Set<string>;
  private readonly allowedHosts: Set<string>;
  private readonly allowLoopbackForTests: boolean;
  private readonly lookupHost: (hostname: string) => Promise<readonly string[]>;

  constructor(options: UrlPolicyOptions = {}) {
    this.allowedProtocols = new Set(options.allowedProtocols ?? ['http:', 'https:']);
    this.allowedHosts = new Set((options.allowedHosts ?? []).map((host) => host.toLowerCase()));
    this.maxRedirects = Math.max(0, Math.min(5, Math.floor(options.maxRedirects ?? 3)));
    this.allowLoopbackForTests = options.allowLoopbackForTests ?? false;
    this.lookupHost = options.lookupHost ?? (async (hostname) => (await lookup(hostname, { all: true })).map((entry) => entry.address));
  }

  async validate(rawUrl: string, baseUrl?: string): Promise<URL> {
    return (await this.validateForRequest(rawUrl, baseUrl)).url;
  }

  async validateForRequest(rawUrl: string, baseUrl?: string): Promise<ValidatedUrl> {
    let url: URL;
    try {
      url = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    } catch {
      throw new UnsafeUrlError(`Invalid URL: ${rawUrl}`);
    }

    if (!this.allowedProtocols.has(url.protocol)) {
      throw new UnsafeUrlError(`Protocol is not allowed: ${url.protocol}`);
    }
    if (url.username || url.password) {
      throw new UnsafeUrlError('URLs with embedded credentials are not allowed');
    }

    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (METADATA_HOSTS.has(hostname) || hostname.endsWith('.internal')) {
      throw new UnsafeUrlError(`Metadata or internal hostname is not allowed: ${hostname}`);
    }
    const explicitlyAllowed = this.allowedHosts.has(hostname);
    const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
    if (loopback && !(this.allowLoopbackForTests && explicitlyAllowed)) {
      throw new UnsafeUrlError(`Loopback address is not allowed: ${hostname}`);
    }

    if (isBlockedIp(hostname) && !(loopback && this.allowLoopbackForTests && explicitlyAllowed)) {
      throw new UnsafeUrlError(`Private, link-local, multicast, or metadata address is not allowed: ${hostname}`);
    }

    let connectAddress = hostname;
    if (!isIP(hostname) && !(explicitlyAllowed && loopback && this.allowLoopbackForTests)) {
      let resolved: readonly string[];
      try {
        resolved = await this.lookupHost(hostname);
      } catch {
        throw new UnsafeUrlError(`Unable to resolve hostname safely: ${hostname}`);
      }
      if (resolved.length === 0 || resolved.some((address) => isBlockedIp(address))) {
        throw new UnsafeUrlError(`Hostname resolves to a private or unsafe address: ${hostname}`);
      }
      connectAddress = resolved[0];
    }

    url.hash = '';
    const addressFamily = isIP(connectAddress);
    if (addressFamily !== 4 && addressFamily !== 6) {
      throw new UnsafeUrlError(`Resolved address is invalid: ${connectAddress}`);
    }
    return { url, hostname, connectAddress, addressFamily };
  }

  async validateRedirect(location: string, previousUrl: string): Promise<URL> {
    return this.validate(location, previousUrl);
  }
}
