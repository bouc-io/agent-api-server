import { describe, it, expect, vi } from "vitest";
import type { LLMClient, LLMResponse, LLMToolDefinition } from "../types/llm";
import type { MemorySearchResult } from "./memory/memoryClient";
import {
  buildPlannerPrompt,
  executePlanner,
  executeReplanner,
} from "./planner";

/**
 * The planner turns an LLM reply into a Plan. Small models reply with fenced JSON,
 * prose around the JSON, nothing at all, or over-decomposed plans; each of those has
 * a recovery path here, and the executor depends on always getting a usable plan back.
 */

const reply = (content: string | undefined): LLMResponse => ({
  content,
  finish_reason: "stop",
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

function client(...contents: Array<string | undefined | Error>) {
  const chat = vi.fn();
  for (const c of contents) {
    if (c instanceof Error) chat.mockRejectedValueOnce(c);
    else chat.mockResolvedValueOnce(reply(c));
  }
  return { chat } as unknown as LLMClient & { chat: typeof chat };
}

const TOOLS: LLMToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "calculator",
      description: "Evaluate maths",
      parameters: { type: "object", properties: {} },
    },
  },
];

const USER = [{ role: "user" as const, content: "what is 2+2?" }];

const memory = (
  content: string,
  category: string,
  memory_type?: string,
): MemorySearchResult =>
  ({ id: content, content, category, memory_type }) as MemorySearchResult;

describe("buildPlannerPrompt", () => {
  it("returns the base prompt alone with no tools and no memory", () => {
    const base = buildPlannerPrompt();
    expect(base.length).toBeGreaterThan(0);
    expect(buildPlannerPrompt([])).toBe(base);
  });

  it("appends the memory-context block when memory is present", () => {
    expect(buildPlannerPrompt(undefined, true).length).toBeGreaterThan(
      buildPlannerPrompt().length,
    );
  });

  it("lists the available tools by name", () => {
    expect(buildPlannerPrompt(TOOLS)).toContain("calculator");
  });
});

describe("executePlanner", () => {
  it("parses a plan from a fenced json block", async () => {
    const llm = client(
      '```json\n{"goal":"add","steps":[{"id":1,"description":"add 2+2","tool_intent":"calculator"}]}\n```',
    );
    const { plan, rawResponse, tokenUsage } = await executePlanner(
      USER,
      [],
      TOOLS,
      "run-1",
      [],
      llm,
    );

    expect(plan.goal).toBe("add");
    expect(plan.steps).toHaveLength(1);
    expect(rawResponse).toContain("```json");
    expect(tokenUsage).toMatchObject({ llm_calls: 1, total_tokens: 15 });
    expect(llm.chat).toHaveBeenCalledWith(expect.any(Array), {
      temperature: 0.3,
      max_tokens: 1024,
      think: false,
    });
  });

  it("finds the first balanced object inside prose", async () => {
    const llm = client(
      'Sure! {"goal":"greet","steps":[]} and then {"other":1} trailing text',
    );
    const { plan } = await executePlanner(USER, [], [], undefined, [], llm);
    expect(plan).toEqual({ goal: "greet", steps: [] });
  });

  it("falls back to brace scanning when the fenced block is not JSON", async () => {
    const llm = client('```\nnot json\n```\n{"goal":"g","steps":[]}');
    const { plan } = await executePlanner(USER, [], [], undefined, [], llm);
    expect(plan.goal).toBe("g");
  });

  it("retries with the simplified prompt when the reply is empty", async () => {
    const llm = client(undefined, '{"goal":"retry ok","steps":[]}');
    const { plan, tokenUsage } = await executePlanner(
      USER,
      [],
      [],
      undefined,
      [],
      llm,
    );

    expect(plan.goal).toBe("retry ok");
    expect(llm.chat).toHaveBeenCalledTimes(2);
    expect(llm.chat.mock.calls[1][1]).toEqual({
      temperature: 0.2,
      max_tokens: 512,
      think: false,
    });
    expect(tokenUsage.llm_calls).toBe(2);
  });

  it("keeps the default single-step plan when the retry also fails", async () => {
    const llm = client("no json here", "still {not json");
    const { plan } = await executePlanner(USER, [], [], undefined, [], llm);

    expect(plan.goal).toBe("Unable to parse plan from response");
    expect(plan.steps).toEqual([
      { id: 1, description: "Generate response", tool_intent: null },
    ]);
  });

  it("fills in a goal and steps when the plan is structurally incomplete", async () => {
    const llm = client('{"goal":"only a goal"}');
    const { plan } = await executePlanner(USER, [], [], undefined, [], llm);
    expect(plan).toEqual({
      goal: "only a goal",
      steps: [{ id: 1, description: "Generate response", tool_intent: null }],
    });
  });

  it("collapses an over-decomposed same-tool plan into one step", async () => {
    const llm = client(
      JSON.stringify({
        goal: "compute (2+3)*4",
        steps: [
          { id: 1, description: "add 2 and 3", tool_intent: "calculator" },
          {
            id: 2,
            description: "multiply the result of step 1 by 4",
            tool_intent: "calculator",
          },
        ],
      }),
    );
    const { plan } = await executePlanner(USER, [], TOOLS, undefined, [], llm);
    expect(plan.steps).toEqual([
      { id: 1, description: "compute (2+3)*4", tool_intent: "calculator" },
    ]);
  });

  it("keeps a same-tool plan whose steps are independent", async () => {
    const steps = [
      { id: 1, description: "search for cats", tool_intent: "web_search" },
      { id: 2, description: "search for dogs", tool_intent: "web_search" },
    ];
    const llm = client(JSON.stringify({ goal: "compare pets", steps }));
    const { plan } = await executePlanner(USER, [], [], undefined, [], llm);
    expect(plan.steps).toEqual(steps);
  });

  it("collapses a multi-step plan whose goal builds on a previous result", async () => {
    const llm = client(
      JSON.stringify({
        goal: "Add 5 to the previous answer",
        steps: [
          { id: 1, description: "recall", tool_intent: null },
          { id: 2, description: "add five", tool_intent: "calculator" },
        ],
      }),
    );
    const { plan } = await executePlanner(USER, [], [], undefined, [], llm);
    expect(plan.steps).toEqual([
      {
        id: 1,
        description: "Add 5 to the previous answer",
        tool_intent: "calculator",
      },
    ]);
  });

  it("puts instructions first and memory knowledge last in the system prompt", async () => {
    const llm = client('{"goal":"g","steps":[]}');
    await executePlanner(
      USER,
      [
        memory("always answer in French", "instruction"),
        memory("lives in Montreal", "fact"),
        memory("likes tea", "preference"),
      ],
      [],
      "run-1",
      [{ content: "be concise" } as never],
      llm,
    );

    const [messages] = llm.chat.mock.calls[0];
    const system = messages[0].content as string;
    expect(messages[0].role).toBe("system");
    expect(system.startsWith("STRICT RULES")).toBe(true);
    expect(system).toContain("- be concise");
    expect(system).toContain("- always answer in French");
    expect(system).toContain("KNOWN FACTS:\n- lives in Montreal");
    expect(system).toContain("USER PROFILE:\n- likes tea");
    expect(messages[1]).toEqual(USER[0]);
    expect(messages.at(-1).role).toBe("user");
  });
});

describe("executeReplanner", () => {
  const PLAN = {
    goal: "find the weather",
    steps: [
      { id: 1, description: "search", tool_intent: "web_search" },
      { id: 2, description: "summarise", tool_intent: null },
    ],
  };

  it("returns a revised plan when the LLM revises it", async () => {
    const llm = client(
      JSON.stringify({
        revised: true,
        reason: "search failed",
        goal: "use the api",
        steps: [
          { id: 1, description: "call api", tool_intent: "http_request" },
        ],
      }),
    );
    const result = await executeReplanner(
      PLAN,
      ["searched"],
      "x".repeat(1000),
      "weather?",
      "run-1",
      llm,
    );

    expect(result).toMatchObject({
      revised: true,
      reason: "search failed",
      plan: { goal: "use the api" },
    });
    const userContent = llm.chat.mock.calls[0][0][1].content as string;
    expect(userContent).toContain("1. searched");
    expect(userContent).not.toContain("x".repeat(401));
  });

  it("defaults the reason when a revision omits it", async () => {
    const llm = client(
      '{"revised":true,"goal":"g","steps":[{"id":1,"description":"d","tool_intent":null}]}',
    );
    const result = await executeReplanner(
      PLAN,
      [],
      "obs",
      undefined,
      undefined,
      llm,
    );
    expect(result.reason).toBe("Plan updated");
  });

  it("keeps the plan when the LLM says it is still valid", async () => {
    const llm = client('{"revised":false,"reason":"on track"}');
    const result = await executeReplanner(
      PLAN,
      [],
      "obs",
      undefined,
      undefined,
      llm,
    );
    expect(result).toMatchObject({ revised: false, reason: "on track" });
    expect(llm.chat.mock.calls[0][0][1].content).toContain("(none yet)");
  });

  it("ignores a revision with no steps", async () => {
    const llm = client('{"revised":true,"goal":"g","steps":[]}');
    const result = await executeReplanner(
      PLAN,
      [],
      "obs",
      undefined,
      undefined,
      llm,
    );
    expect(result).toMatchObject({ revised: false, reason: "Plan is valid" });
  });

  it("treats an LLM failure as no revision", async () => {
    const llm = client(new Error("ollama down"));
    const result = await executeReplanner(
      PLAN,
      [],
      "obs",
      undefined,
      "run-1",
      llm,
    );
    expect(result).toMatchObject({
      revised: false,
      reason: "Re-planner error",
    });
    expect(result.tokenUsage.llm_calls).toBe(0);
  });
});
