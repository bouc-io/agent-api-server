import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ToolContext } from "../../../types/tool";

/**
 * web_search, http_request and fetch_page: every outbound call goes through a mocked
 * axios (and duck-duck-scrape), so these cover parsing, fallbacks, security refusals
 * and error mapping without touching the network. urlGuard runs for real, so a
 * private address is refused by the same code production uses.
 */

const axiosMock = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    get: vi.fn(),
    post: vi.fn(),
    isAxiosError: (e: unknown) =>
      Boolean((e as { isAxiosError?: boolean } | null)?.isAxiosError),
  }),
);
const ddgSearch = vi.hoisted(() => vi.fn());

vi.mock("axios", () => ({ default: axiosMock }));
vi.mock("duck-duck-scrape", () => ({
  search: ddgSearch,
  SafeSearchType: { MODERATE: 0 },
}));

const { webSearchTool } = await import("./webSearchTool");
const { httpRequestTool } = await import("./httpRequestTool");
const { fetchPageTool } = await import("./fetchPageTool");
const { BLOCKED_ADDRESS_CODE } = await import("../../../lib/urlGuard");

const CTX = {} as ToolContext;

const axiosError = (code: string, message = code) =>
  Object.assign(new Error(message), { isAxiosError: true, code });
const blocked = () =>
  Object.assign(new Error("wrapped"), {
    cause: Object.assign(new Error("10.0.0.1 is a private address"), {
      code: BLOCKED_ADDRESS_CODE,
    }),
  });

const html = (body: string, status = 200) => ({
  status,
  statusText: status === 200 ? "OK" : "Not Found",
  headers: { "content-type": "text/html; charset=utf-8" },
  data: `<html><head><title>Page</title></head><body>${body}</body></html>`,
});

beforeEach(() => {
  vi.clearAllMocks();
  axiosMock.mockReset();
  axiosMock.get.mockReset();
  axiosMock.post.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---- web_search -----------------------------------------------------------

const DDG_HTML = `
  <h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2Fone&rut=x">First <b>hit</b></a></h2>
  <a class="result__snippet" href="#">Snippet <b>one</b></a>
  <h2 class="result__title"><a href="https://b.example/two">Second</a></h2>
`;
const DDG_HTML_OLD = `<a rel="nofollow" class="result__a" href="https://c.example/">Old style</a>`;
const DDG_LITE = `
  <table><tr><td class="result-link"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example%2F">Lite <b>hit</b></a></td></tr>
  <tr><td class="result-snippet">Lite snippet</td></tr>
  <tr><td class="result-link-td"><a href="/relative">skip me</a></td></tr></table>`;

describe("web_search", () => {
  const search = (args: Record<string, unknown>) =>
    webSearchTool.execute(args, CTX);

  it("requires a query", async () => {
    const r = await search({});
    expect(r).toMatchObject({
      success: false,
      error: expect.stringMatching(/query/),
    });
  });

  it("returns duck-duck-scrape results, capped at max_results", async () => {
    ddgSearch.mockResolvedValue({
      results: [
        { title: "A", url: "https://a", description: "a" },
        { title: "B", url: "https://b", description: "b" },
      ],
    });
    const r = await search({ query: "cats", max_results: 1 });
    expect(r.output).toEqual({
      query: "cats",
      results: [{ title: "A", url: "https://a", snippet: "a" }],
      result_count: 1,
    });
    expect(webSearchTool.trust).toBe("untrusted");
  });

  it("unwraps args a model nested under an 'object' key", async () => {
    ddgSearch.mockResolvedValue({
      results: [{ title: "A", url: "https://a", description: "a" }],
    });
    const fromString = await search({ object: '{"query":"nested"}' });
    const fromObject = await search({ object: { query: "nested2" } });
    const broken = await search({ object: "{not json" });
    expect(fromString.output).toMatchObject({ query: "nested" });
    expect(fromObject.output).toMatchObject({ query: "nested2" });
    expect(broken.success).toBe(false);
  });

  it("falls back to the DDG HTML endpoint and parses both link styles", async () => {
    ddgSearch.mockResolvedValue({ results: [] });
    axiosMock.get.mockResolvedValueOnce({ data: DDG_HTML });
    const r = await search({ query: "x" });
    expect(r.output).toMatchObject({
      results: [
        {
          title: "First hit",
          url: "https://a.example/one",
          snippet: "Snippet one",
        },
        { title: "Second", url: "https://b.example/two", snippet: "" },
      ],
    });

    ddgSearch.mockRejectedValue(new Error("blocked"));
    axiosMock.get.mockResolvedValueOnce({ data: DDG_HTML_OLD });
    const old = await search({ query: "y" });
    expect(old.output).toMatchObject({
      results: [{ title: "Old style", url: "https://c.example/" }],
    });
  });

  it("retries the HTML endpoint, then uses DDG Lite", async () => {
    vi.useFakeTimers();
    ddgSearch.mockRejectedValue(new Error("down"));
    axiosMock.get
      .mockResolvedValueOnce({ data: "DuckDuckGo bot protection" })
      .mockResolvedValueOnce({ data: "<html>nothing here</html>" })
      .mockRejectedValueOnce(new Error("socket"));
    axiosMock.post.mockResolvedValue({ data: DDG_LITE });

    const pending = search({ query: "z" });
    await vi.advanceTimersByTimeAsync(2000 + 4000);
    const r = await pending;

    expect(axiosMock.get).toHaveBeenCalledTimes(3);
    expect(r.output).toMatchObject({
      results: [
        {
          title: "Lite hit",
          url: "https://lite.example/",
          snippet: "Lite snippet",
        },
      ],
    });
  });

  it("fails cleanly when every strategy fails", async () => {
    vi.useFakeTimers();
    ddgSearch.mockRejectedValue(new Error("down"));
    axiosMock.get.mockRejectedValue("not an Error");
    axiosMock.post
      .mockResolvedValueOnce({ data: "select all squares" })
      .mockResolvedValueOnce({ data: "<table></table>" });

    const first = search({ query: "z" });
    await vi.advanceTimersByTimeAsync(6000);
    expect((await first).error).toBe(
      "Web search failed: DDG Lite returned CAPTCHA challenge",
    );

    const second = search({ query: "z" });
    await vi.advanceTimersByTimeAsync(6000);
    expect((await second).error).toBe(
      "Web search failed: DDG Lite returned no parseable results",
    );
  });

  it("adds the top result's text when asked", async () => {
    ddgSearch.mockResolvedValue({
      results: [{ title: "A", url: "https://a.example/", description: "a" }],
    });
    axiosMock.get.mockResolvedValue(html("<p>Hello world</p>"));
    const r = await search({ query: "x", fetch_top_result: true });
    expect(r.output).toMatchObject({
      top_result_content: {
        url: "https://a.example/",
        title: "Page",
        excerpt: "Hello world",
      },
    });
  });

  it("skips a top result it should not or cannot read", async () => {
    const results = (url: string) => ({
      results: [{ title: "A", url, description: "a" }],
    });
    ddgSearch.mockResolvedValueOnce(results("http://127.0.0.1/admin"));
    const privateUrl = await search({ query: "x", fetch_top_result: true });

    ddgSearch.mockResolvedValueOnce(results("https://a.example/data.json"));
    axiosMock.get.mockResolvedValueOnce({
      headers: { "content-type": "application/json" },
      data: "{}",
    });
    const notHtml = await search({ query: "x", fetch_top_result: true });

    ddgSearch.mockResolvedValueOnce(results("https://a.example/"));
    axiosMock.get.mockRejectedValueOnce(new Error("timeout"));
    const failed = await search({ query: "x", fetch_top_result: true });

    for (const r of [privateUrl, notHtml, failed]) {
      expect(r.success).toBe(true);
      expect(r.output).not.toHaveProperty("top_result_content");
    }
  });
});

// ---- http_request ---------------------------------------------------------

describe("http_request", () => {
  const request = (args: Record<string, unknown>) =>
    httpRequestTool.execute(args, CTX);
  const ok = (data: unknown, status = 200) => ({
    status,
    statusText: status < 400 ? "OK" : "Server Error",
    data,
  });

  it.each([
    [{}, /Must provide either api_id/],
    [{ api_id: "open_meteo_weather", url: "https://x" }, /Cannot provide both/],
    [{ url: "https://x", method: "TRACE" }, /Invalid HTTP method: TRACE/],
    [{ api_id: "nope" }, /Unknown API ID: nope/],
    [
      { api_id: "open_meteo_weather", method: "post" },
      /Method POST not allowed/,
    ],
    [
      { api_id: "open_meteo_weather" },
      /endpoint is required.*"\/forecast" \(required params: latitude/,
    ],
    [{ url: "http://169.254.169.254/latest" }, /./],
    [
      { url: "https://x.example", body: { blob: "x".repeat(1024 * 1024) } },
      /Request body too large/,
    ],
  ])("refuses %j before any request", async (args, message) => {
    const r = await request(args);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(message);
    expect(axiosMock).not.toHaveBeenCalled();
  });

  it("calls a pre-configured API with its default method and parsed params", async () => {
    axiosMock.mockResolvedValue(ok({ current_weather: { temperature: 3 } }));
    const r = await request({
      api_id: "open_meteo_weather",
      endpoint: "forecast",
      params: '{"latitude":"45.5","longitude":"-73.5"}',
    });

    const config = axiosMock.mock.calls[0][0];
    expect(config).toMatchObject({
      method: "GET",
      url: "https://api.open-meteo.com/v1/forecast",
      params: { latitude: "45.5", longitude: "-73.5" },
    });
    expect(config).toMatchObject({ proxy: false, maxRedirects: 5 });
    expect(typeof config.beforeRedirect).toBe("function");
    expect(r.output).toMatchObject({
      status: 200,
      api_used: "open_meteo_weather",
      truncated: false,
    });
  });

  it("calls a custom URL and caps the timeout", async () => {
    axiosMock.mockResolvedValue(ok("pong"));
    await request({
      url: "https://api.example.com/ping",
      method: "post",
      headers: { "X-Test": "1" },
      body: { a: 1 },
      params: "not json",
      timeout: 999_999,
    });
    expect(axiosMock.mock.calls[0][0]).toMatchObject({
      method: "POST",
      timeout: 30000,
      data: { a: 1 },
      params: "not json",
      headers: { "X-Test": "1", "User-Agent": expect.any(String) },
    });
  });

  it("reports a 4xx/5xx as a failure with a body excerpt", async () => {
    axiosMock.mockResolvedValueOnce(ok({ message: "boom" }, 500));
    axiosMock.mockResolvedValueOnce(ok("x".repeat(500), 404));
    const json = await request({ url: "https://x.example" });
    const text = await request({ url: "https://x.example" });
    expect(json.error).toBe('HTTP 500 Server Error: {"message":"boom"}');
    expect(text.error).toHaveLength("HTTP 404 Server Error: ".length + 300);
  });

  it("extracts a json_path from an object or a JSON string", async () => {
    axiosMock.mockResolvedValueOnce(ok({ a: { b: [1, 2] } }));
    axiosMock.mockResolvedValueOnce(ok('{"a":{"b":"x"}}'));
    const fromObject = await request({
      url: "https://x.example",
      json_path: "a.b[1]",
    });
    const fromString = await request({
      url: "https://x.example",
      json_path: "a.b",
    });
    expect(fromObject.output).toMatchObject({ data: 2, json_path: "a.b[1]" });
    expect(fromString.output).toMatchObject({ data: "x" });
  });

  it("rejects a json_path on a non-JSON body or a missing path", async () => {
    axiosMock.mockResolvedValueOnce(ok("<html>"));
    axiosMock.mockResolvedValueOnce(ok({ a: 1 }));
    expect(
      (await request({ url: "https://x.example", json_path: "a" })).error,
    ).toMatch(/requires a JSON response body/);
    expect(
      (await request({ url: "https://x.example", json_path: "z" })).error,
    ).toBe('json_path "z" not found in response');
  });

  it("truncates a response larger than max_response_chars", async () => {
    axiosMock.mockResolvedValue(ok({ text: "y".repeat(100) }));
    const r = await request({
      url: "https://x.example",
      max_response_chars: 10,
    });
    expect(r.output).toMatchObject({
      truncated: true,
      original_size_chars: 111,
      data: '{"text":"y... [truncated]',
    });
  });

  it.each([
    ["open_meteo_weather", "/forecast", /latitude, longitude/],
    ["open_meteo_geocoding", "/search", /name \(city name\)/],
  ])("explains an empty %s body", async (api_id, endpoint, hint) => {
    axiosMock.mockResolvedValue(ok(""));
    const r = await request({ api_id, endpoint });
    expect((r.output as { warning: string }).warning).toMatch(hint);
  });

  it("explains an empty body from a custom URL", async () => {
    axiosMock.mockResolvedValue(ok(null));
    const r = await request({ url: "https://x.example" });
    expect((r.output as { warning: string }).warning).toMatch(
      /Check the params/,
    );
  });

  it.each([
    [blocked(), "10.0.0.1 is a private address"],
    [axiosError("ECONNABORTED"), "Request timeout after 10000ms"],
    [axiosError("ETIMEDOUT"), "Request timeout after 10000ms"],
    [
      axiosError("ENOTFOUND"),
      "Network error: Unable to reach https://x.example",
    ],
    [
      axiosError("ECONNREFUSED"),
      "Network error: Unable to reach https://x.example",
    ],
    [axiosError("EPROTO", "bad tls"), "HTTP request failed: bad tls"],
    [axiosError("EPROTO", ""), "HTTP request failed: Unknown HTTP error"],
    [new Error("weird"), "Unexpected error: weird"],
    ["thrown string", "Unexpected error: Unknown error"],
  ])("maps a failure to a readable error (%#)", async (err, message) => {
    axiosMock.mockRejectedValue(err);
    const r = await request({ url: "https://x.example" });
    expect(r).toEqual({ success: false, output: null, error: message });
  });
});

// ---- fetch_page -----------------------------------------------------------

describe("fetch_page", () => {
  const fetchPage = (args: Record<string, unknown>) =>
    fetchPageTool.execute(args, CTX);

  it("requires a url and refuses a private one", async () => {
    expect((await fetchPage({})).error).toBe("Missing required parameter: url");
    expect((await fetchPage({ url: "http://localhost:8080" })).success).toBe(
      false,
    );
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it("extracts readable text from HTML, honouring the selector", async () => {
    axiosMock.get.mockResolvedValue(
      html("<nav>menu</nav><main><p>Main text</p></main><footer>f</footer>"),
    );
    const r = await fetchPage({ url: "https://a.example", selector: "main" });
    expect(r.output).toEqual({
      url: "https://a.example",
      title: "Page",
      content: "Main text",
      word_count: 2,
      truncated: false,
    });
  });

  it("returns a non-HTML body raw, capped at max_length", async () => {
    axiosMock.get.mockResolvedValue({
      status: 200,
      headers: { "content-type": "text/plain" },
      data: "one two three four",
    });
    const r = await fetchPage({
      url: "https://a.example/t.txt",
      max_length: 7,
    });
    expect(r.output).toMatchObject({
      content: "one two",
      word_count: 2,
      truncated: true,
      content_type: "text/plain",
    });
  });

  it("reports a non-2xx status", async () => {
    axiosMock.get.mockResolvedValue(html("", 404));
    const r = await fetchPage({ url: "https://a.example/missing" });
    expect(r.error).toBe(
      "HTTP 404 Not Found for URL: https://a.example/missing",
    );
  });

  it.each([
    [blocked(), "10.0.0.1 is a private address"],
    [axiosError("ECONNABORTED"), "Request timed out after 15000ms"],
    [axiosError("ENOTFOUND", "getaddrinfo ENOTFOUND"), "getaddrinfo ENOTFOUND"],
    [new Error("other"), "other"],
  ])("maps a failure to a readable error (%#)", async (err, message) => {
    axiosMock.get.mockRejectedValue(err);
    const r = await fetchPage({ url: "https://a.example" });
    expect(r.error).toBe(message);
  });
});
