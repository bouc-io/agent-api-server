import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression guard for Phase 11. Measured before the fix (B1, 2026-11-21): the
 * old check passed `admin-api-chart.default`, `admin-api-chart.default.svc`, a
 * bare `admin-api-chart` and `127.0.0.2`, and agent-api's pod reached admin-api
 * by that short name (200). The tool request leaves with agent-api's mesh
 * identity, which admin-api trusts on its internal config routes.
 *
 * DNS is mocked: a name is checked by what it RESOLVES to, which is the point.
 */

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  return { ...real, default: { ...real, lookup }, lookup };
});

const {
  checkUrl,
  isBlockedAddress,
  guardedLookup,
  guardRedirect,
  isBlockedAddressError,
  BLOCKED_ADDRESS_CODE,
} = await import("./urlGuard");
const { httpRequestTool } =
  await import("../services/tools/handlers/httpRequestTool");
const { fetchPageTool } =
  await import("../services/tools/handlers/fetchPageTool");

type Resolved = Array<{ address: string; family: number }>;
const resolveTo = (addresses: Resolved) =>
  lookup.mockImplementation(
    (
      _host: string,
      _opts: unknown,
      cb: (err: Error | null, a: Resolved) => void,
    ) => cb(null, addresses),
  );

beforeEach(() => {
  lookup.mockReset();
});

describe("isBlockedAddress", () => {
  it.each([
    "10.96.0.10", // service CIDR
    "10.244.3.7", // pod CIDR
    "127.0.0.1",
    "127.0.0.2",
    "0.0.0.0",
    "169.254.169.254", // cloud metadata
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(["93.184.215.14", "1.1.1.1", "2606:4700:4700::1111"])(
    "allows %s",
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );
});

describe("checkUrl, the first pass on the text", () => {
  it.each([
    "http://localhost/",
    "http://foo.localhost/",
    "http://admin-api-chart.default.svc.cluster.local/health",
    "http://127.0.0.2/",
    "http://2130706433/", // decimal 127.0.0.1
    "http://0x7f.1/", // hex 127.0.0.1
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data/",
    "ftp://example.com/",
    "not a url",
  ])("refuses %s", (url) => {
    expect(checkUrl(url).valid).toBe(false);
  });

  it("lets names through: they are checked at connect time", () => {
    expect(checkUrl("http://admin-api-chart.default/health").valid).toBe(true);
    expect(checkUrl("https://example.com/").valid).toBe(true);
  });
});

describe("guardedLookup, the check at connect time", () => {
  const run = (opts: object) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>(
      (resolve) =>
        guardedLookup("some.host", opts, (err, address) =>
          resolve({ err, address }),
        ),
    );

  it("refuses a name resolving to a private address", async () => {
    resolveTo([{ address: "10.96.12.34", family: 4 }]);
    const { err } = await run({});
    expect(err?.code).toBe(BLOCKED_ADDRESS_CODE);
  });

  it("refuses when ANY resolved address is private", async () => {
    resolveTo([
      { address: "93.184.215.14", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    const { err } = await run({ all: true });
    expect(err?.code).toBe(BLOCKED_ADDRESS_CODE);
  });

  it("returns the checked addresses, in both shapes Node asks for", async () => {
    resolveTo([{ address: "93.184.215.14", family: 4 }]);
    expect(await run({ all: true })).toEqual({
      err: null,
      address: [{ address: "93.184.215.14", family: 4 }],
    });
    expect((await run({})).address).toBe("93.184.215.14");
  });
});

describe("guardRedirect, every hop", () => {
  it("refuses a redirect to a literal private IP (the lookup never sees it)", () => {
    expect(() =>
      guardRedirect({ href: "http://169.254.169.254/latest/meta-data/" }),
    ).toThrow(/Redirect refused/);
    try {
      guardRedirect({ href: "http://10.0.0.1/" });
    } catch (err) {
      expect(isBlockedAddressError(err)).toBe(true);
    }
  });

  it("lets a public redirect through", () => {
    expect(() =>
      guardRedirect({ href: "https://example.org/x" }),
    ).not.toThrow();
  });
});

describe("the tools, end to end with DNS mocked", () => {
  const ctx = { runId: "r1", assignmentId: "a1", timeout: 1000 };

  it("http_request refuses the B1 URL: a short in-cluster name", async () => {
    resolveTo([{ address: "10.96.200.1", family: 4 }]);
    const res = await httpRequestTool.execute(
      { url: "http://admin-api-chart.default/v1/config/internal/mcp-servers" },
      ctx,
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/private or reserved/);
    expect(lookup).toHaveBeenCalled();
  });

  it("http_request refuses a public-looking name that resolves inside", async () => {
    resolveTo([{ address: "127.0.0.1", family: 4 }]);
    const res = await httpRequestTool.execute(
      { url: "http://rebind.example.com/" },
      ctx,
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/private or reserved/);
  });

  it("fetch_page refuses the same way", async () => {
    resolveTo([{ address: "10.244.1.9", family: 4 }]);
    const res = await fetchPageTool.execute(
      { url: "http://memory-api-chart.default/" },
      ctx,
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/private or reserved/);
  });
});
