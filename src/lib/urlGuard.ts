import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AxiosRequestConfig } from "axios";

/**
 * Outbound URL guard for the tools that fetch a URL a user or a model chose
 * (http_request, fetch_page, web_search's top-result preview).
 *
 * Why it exists (Phase 11): a request from these tools leaves with agent-api's
 * mesh identity, and that identity is trusted by other services inside the
 * cluster (admin-api's internal config routes, for one). The old guard only
 * compared the URL text against a few names and literal private ranges, so a
 * short in-cluster name (`admin-api-chart.default`) or a public name resolving
 * to a private address went straight through, and redirects were never checked.
 *
 * Three layers:
 * 1. `checkUrl`: the scheme, obvious names, and literal IPs (WHATWG URL parsing
 *    already turns `http://2130706433/` or `0x7f.1` into `127.0.0.1`).
 * 2. `guardedLookup`: the DNS lookup hook of the HTTP agents. Every address a
 *    name resolves to is checked, and the socket connects to the address that
 *    was checked, so there is no window for DNS rebinding.
 * 3. `beforeRedirect`: every redirect target goes through `checkUrl` too.
 *    A redirect to a literal IP never reaches the lookup hook, which is why
 *    this layer is needed in addition to the second one.
 */

export const BLOCKED_ADDRESS_CODE = "EBLOCKEDADDRESS";

const BLOCKED_NAMES = new Set(["localhost", "localhost.localdomain"]);

// Ranges a tool must never reach: private, loopback, link-local, shared
// address space (carrier NAT), benchmark, multicast, reserved and unspecified.
// The pod CIDR (10.244.0.0/16) and the service CIDR (10.96.0.0/12) fall in 10/8.
const blockList = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockList.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const) {
  blockList.addSubnet(network, prefix, "ipv6");
}

/** IPv4 address embedded in an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`). */
function mappedIPv4(address: string): string | null {
  const lower = address.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const tail = lower.slice("::ffff:".length);
  if (net.isIPv4(tail)) return tail;
  // Hex form, as the URL parser writes it: ::ffff:7f00:1
  const parts = tail.split(":");
  if (parts.length !== 2) return null;
  const hi = parseInt(parts[0], 16);
  const lo = parseInt(parts[1], 16);
  if (Number.isNaN(hi) || Number.isNaN(lo)) return null;
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
}

/** True when the address is private, loopback, link-local or otherwise reserved. */
export function isBlockedAddress(address: string): boolean {
  const unbracketed = address.replace(/^\[|\]$/g, "");
  const family = net.isIP(unbracketed);
  if (family === 4) return blockList.check(unbracketed, "ipv4");
  if (family === 6) {
    const v4 = mappedIPv4(unbracketed);
    if (v4) return blockList.check(v4, "ipv4");
    return blockList.check(unbracketed, "ipv6");
  }
  // Not an IP at all: refuse rather than guess.
  return true;
}

export type UrlCheck = { valid: true } | { valid: false; error: string };

/**
 * Fast first pass on the URL text: scheme, obvious local names, literal IPs.
 * Names are checked again, for real, at connect time by `guardedLookup`.
 */
export function checkUrl(urlString: string): UrlCheck {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { valid: false, error: `Invalid URL: ${urlString}` };
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    return {
      valid: false,
      error: `Invalid protocol: ${parsed.protocol}. Only http and https are allowed.`,
    };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();

  if (BLOCKED_NAMES.has(host) || host.endsWith(".localhost")) {
    return { valid: false, error: "Requests to localhost are not allowed." };
  }

  if (host.endsWith(".local")) {
    return {
      valid: false,
      error: "Requests to .local domains are not allowed.",
    };
  }

  if (net.isIP(host) && isBlockedAddress(host)) {
    return {
      valid: false,
      error: "Requests to private or reserved addresses are not allowed.",
    };
  }

  return { valid: true };
}

function blockedError(
  hostname: string,
  address?: string,
): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    address
      ? `Requests to private or reserved addresses are not allowed (${hostname} resolves to one).`
      : `Requests to private or reserved addresses are not allowed (${hostname}).`,
  );
  err.code = BLOCKED_ADDRESS_CODE;
  return err;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * DNS lookup hook for the HTTP agents. Resolves every address, refuses the
 * connection if ANY of them is blocked, and hands the checked addresses back
 * to the socket. Handles both shapes Node asks for (`all: true` with
 * autoSelectFamily, a single address otherwise).
 */
export function guardedLookup(
  hostname: string,
  options: dns.LookupOptions | number | LookupCallback,
  callback?: LookupCallback,
): void {
  const cb = (
    typeof options === "function" ? options : callback
  ) as LookupCallback;
  const opts: dns.LookupOptions =
    typeof options === "object" && options !== null
      ? options
      : typeof options === "number"
        ? { family: options }
        : {};

  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) {
      cb(err, opts.all ? [] : "");
      return;
    }
    const list = addresses as dns.LookupAddress[];
    if (list.length === 0) {
      const notFound: NodeJS.ErrnoException = new Error(
        `getaddrinfo ENOTFOUND ${hostname}`,
      );
      notFound.code = "ENOTFOUND";
      cb(notFound, opts.all ? [] : "");
      return;
    }
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad) {
      cb(blockedError(hostname, bad.address), opts.all ? [] : "");
      return;
    }
    if (opts.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  });
}

const guardedHttpAgent = new http.Agent({
  keepAlive: true,
  lookup: guardedLookup as unknown as http.AgentOptions["lookup"],
});
const guardedHttpsAgent = new https.Agent({
  keepAlive: true,
  lookup: guardedLookup as unknown as https.AgentOptions["lookup"],
});

/** Redirect hook: every hop goes through the same URL check. */
export function guardRedirect(options: Record<string, unknown>): void {
  const href =
    typeof options.href === "string"
      ? options.href
      : `${String(options.protocol)}//${String(options.hostname)}${options.port ? `:${String(options.port)}` : ""}${String(options.path ?? "/")}`;
  const check = checkUrl(href);
  if (!check.valid) {
    const err = blockedError(String(options.hostname ?? href));
    err.message = `Redirect refused: ${check.error}`;
    throw err;
  }
}

/**
 * Axios options every guarded request must carry. `proxy: false` because a
 * proxy would make the lookup hook resolve the proxy's name, not the target's.
 */
export function guardedAxiosConfig(): Pick<
  AxiosRequestConfig,
  "httpAgent" | "httpsAgent" | "beforeRedirect" | "maxRedirects" | "proxy"
> {
  return {
    httpAgent: guardedHttpAgent,
    httpsAgent: guardedHttpsAgent,
    beforeRedirect: guardRedirect,
    maxRedirects: 5,
    proxy: false,
  };
}

/** True when an error (or anything in its `cause` chain) came from this guard. */
export function isBlockedAddressError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current && depth < 5; depth++) {
    const e = current as { code?: unknown; cause?: unknown; message?: unknown };
    if (e.code === BLOCKED_ADDRESS_CODE) return true;
    if (
      typeof e.message === "string" &&
      e.message.includes("private or reserved addresses are not allowed")
    ) {
      return true;
    }
    current = e.cause;
  }
  return false;
}

/** The guard's own message, found anywhere in the `cause` chain. */
export function blockedAddressMessage(err: unknown): string {
  let current: unknown = err;
  for (let depth = 0; current && depth < 5; depth++) {
    const e = current as { code?: unknown; cause?: unknown; message?: unknown };
    if (e.code === BLOCKED_ADDRESS_CODE && typeof e.message === "string") {
      return e.message;
    }
    current = e.cause;
  }
  return "Requests to private or reserved addresses are not allowed.";
}
