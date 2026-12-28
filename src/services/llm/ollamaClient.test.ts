import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * OllamaClient: the native /api/chat request shape, the response mapping (tool
 * calls, think-tag stripping, usage) and the retry policy (network and 5xx only,
 * three attempts with exponential backoff).
 */

const http = vi.hoisted(() => ({
  post: vi.fn(),
  createConfig: undefined as unknown,
}));
const clusterTokenFor = vi.hoisted(() => vi.fn());

vi.mock("axios", () => {
  const isAxiosError = (e: unknown) =>
    !!e && typeof e === "object" && "isAxiosError" in e;
  return {
    default: {
      create: (config: unknown) => {
        http.createConfig = config;
        return { post: http.post };
      },
      isAxiosError,
    },
  };
});
vi.mock("../../lib/inClusterAuth", () => ({ clusterTokenFor }));

const { OllamaClient, OLLAMA_MODEL, llmClient } =
  await import("./ollamaClient");

const axiosError = (status?: number) =>
  Object.assign(new Error(status ? `HTTP ${status}` : "ECONNREFUSED"), {
    isAxiosError: true,
    response: status ? { status } : undefined,
  });

const reply = (message: Record<string, unknown>, extra = {}) => ({
  data: { message, prompt_eval_count: 12, eval_count: 7, ...extra },
});

beforeEach(() => {
  vi.clearAllMocks();
  clusterTokenFor.mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

describe("OllamaClient: request", () => {
  it("defaults to the env model and the local endpoint", () => {
    expect(OLLAMA_MODEL).toBe(process.env.OLLAMA_MODEL || "ministral-3:3b");
    expect(llmClient).toBeInstanceOf(OllamaClient);
    expect(http.createConfig).toMatchObject({ httpsAgent: expect.anything() });
  });

  it("posts a non-streaming chat with sampling options and tool calls mapped", async () => {
    http.post.mockResolvedValue(reply({ content: "hi" }));
    const client = new OllamaClient("http://ollama:11434", "m1");
    const tools = [
      {
        type: "function" as const,
        function: { name: "echo", description: "", parameters: {} },
      },
    ];

    await client.chat(
      [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "c1", name: "echo", arguments: { a: 1 } }],
        },
        { role: "tool", content: "r", tool_call_id: "c1" },
      ],
      { tools, temperature: 0.1, max_tokens: 64, think: false },
    );

    const [url, body, config] = http.post.mock.calls[0];
    expect(url).toBe("http://ollama:11434/api/chat");
    expect(body).toMatchObject({
      model: "m1",
      stream: false,
      think: false,
      tools,
      options: { temperature: 0.1, num_predict: 64 },
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          tool_calls: [
            { id: "c1", function: { name: "echo", arguments: { a: 1 } } },
          ],
        },
        { role: "tool", content: "r", tool_call_id: "c1" },
      ],
    });
    expect(body.messages[0]).not.toHaveProperty("tool_calls");
    expect(config).toEqual({ headers: {} });
  });

  it("applies default temperature and token budget", async () => {
    http.post.mockResolvedValue(reply({ content: "x" }));
    await new OllamaClient("http://o", "m").chat([
      { role: "user", content: "q" },
    ]);
    expect(http.post.mock.calls[0][1].options).toMatchObject({
      temperature: 0.7,
      num_predict: 2048,
    });
  });

  it("sends the cluster token when the endpoint is in-cluster", async () => {
    clusterTokenFor.mockResolvedValue("cluster-tok");
    http.post.mockResolvedValue(reply({ content: "x" }));
    await new OllamaClient("https://ollama.svc", "m").chat([
      { role: "user", content: "q" },
    ]);
    expect(clusterTokenFor).toHaveBeenCalledWith("https://ollama.svc");
    expect(http.post.mock.calls[0][2]).toEqual({
      headers: { Authorization: "Bearer cluster-tok" },
    });
  });
});

describe("OllamaClient: response", () => {
  const chat = () =>
    new OllamaClient("http://o", "m").chat([{ role: "user", content: "q" }]);

  it("maps content and usage", async () => {
    http.post.mockResolvedValue(reply({ content: "answer" }));
    expect(await chat()).toEqual({
      content: "answer",
      tool_calls: undefined,
      finish_reason: "stop",
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    });
  });

  it("strips think blocks, and treats a think-only reply as no content", async () => {
    http.post.mockResolvedValueOnce(
      reply({ content: "<think>hmm</think>\n  final " }),
    );
    expect((await chat()).content).toBe("final");
    http.post.mockResolvedValueOnce(
      reply({ content: "<THINK>only thoughts</THINK>" }),
    );
    expect((await chat()).content).toBeUndefined();
  });

  it("zero-fills missing usage and tolerates a missing message", async () => {
    http.post.mockResolvedValue({ data: {} });
    expect(await chat()).toEqual({
      content: undefined,
      tool_calls: undefined,
      finish_reason: "stop",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    });
  });

  it("maps tool calls, parsing every argument shape", async () => {
    http.post.mockResolvedValue(
      reply({
        content: "",
        tool_calls: [
          { id: "t1", function: { name: "a", arguments: { x: 1 } } },
          { id: "t2", function: { name: "b", arguments: '{"y":2}' } },
          { id: "t3", function: { name: "c", arguments: "{broken" } },
          { id: "t4", function: { name: "d", arguments: 42 } },
          { function: { name: "e" } },
          {},
        ],
      }),
    );
    const r = await chat();
    expect(r.finish_reason).toBe("tool_calls");
    expect(r.tool_calls?.map((t) => [t.name, t.arguments])).toEqual([
      ["a", { x: 1 }],
      ["b", { y: 2 }],
      ["c", {}],
      ["d", {}],
      ["e", {}],
      ["", {}],
    ]);
    expect(r.tool_calls?.[4].id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reports stop when the tool call list is empty", async () => {
    http.post.mockResolvedValue(reply({ content: "x", tool_calls: [] }));
    const r = await chat();
    expect(r.tool_calls).toBeUndefined();
    expect(r.finish_reason).toBe("stop");
  });

  it("truncates a long content preview without changing the content", async () => {
    const long = "z".repeat(600);
    http.post.mockResolvedValue(reply({ content: long }));
    expect((await chat()).content).toBe(long);
  });
});

describe("OllamaClient: retries", () => {
  const chat = () =>
    new OllamaClient("http://o", "m").chat([{ role: "user", content: "q" }]);

  it.each([
    ["a network error", axiosError()],
    ["a 503", axiosError(503)],
  ])("retries %s with backoff, then succeeds", async (_c, err) => {
    vi.useFakeTimers();
    http.post
      .mockRejectedValueOnce(err)
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(reply({ content: "ok" }));
    const p = chat();
    await vi.advanceTimersByTimeAsync(999);
    expect(http.post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.post).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await p).content).toBe("ok");
    expect(http.post).toHaveBeenCalledTimes(3);
  });

  it("gives up after three attempts with an LLMError", async () => {
    vi.useFakeTimers();
    http.post.mockRejectedValue(axiosError(502));
    const p = chat();
    const settled = expect(p).rejects.toMatchObject({
      name: "LLMError",
      message: "HTTP 502",
    });
    await vi.advanceTimersByTimeAsync(3000);
    await settled;
    expect(http.post).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a 4xx", axiosError(400), "HTTP 400"],
    ["a non-axios error", new Error("bad mapping"), "bad mapping"],
    ["a thrown string", "weird", "weird"],
  ])("does not retry %s", async (_c, err, message) => {
    http.post.mockRejectedValue(err);
    await expect(chat()).rejects.toMatchObject({ message });
    expect(http.post).toHaveBeenCalledTimes(1);
  });
});
