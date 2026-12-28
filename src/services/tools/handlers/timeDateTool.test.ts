import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { timeDateTool } from "./timeDateTool";
import type { ToolContext } from "../../../types/tool";

/**
 * time_date is pure (dayjs, no network). The clock is frozen at a Sunday noon UTC
 * so "now"-relative operations are deterministic.
 */

const NOW = "2026-03-15T12:00:00.000Z"; // a Sunday

const run = (args: Record<string, unknown>) =>
  timeDateTool.execute(args, {} as ToolContext);

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterAll(() => {
  vi.useRealTimers();
});

describe("time_date: operation validation", () => {
  it("requires an operation", async () => {
    const r = await run({});
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Missing required parameter: operation/);
  });

  it("rejects an unknown operation", async () => {
    const r = await run({ operation: "teleport" });
    expect(r.error).toMatch(/Unknown operation "teleport"/);
  });

  it("is trusted output", () => {
    expect(timeDateTool.trust).toBe("trusted");
    expect(timeDateTool.name).toBe("time_date");
  });
});

describe("time_date: current_time", () => {
  it("defaults to UTC", async () => {
    const r = await run({ operation: "current_time" });
    expect(r.output).toMatchObject({
      iso: NOW,
      timezone: "UTC",
      day_of_week: "Sunday",
    });
  });

  it("applies a timezone and a format", async () => {
    const r = await run({
      operation: "current_time",
      timezone: "Asia/Tokyo",
      format: "YYYY-MM-DD HH:mm",
    });
    expect(r.output).toMatchObject({ formatted: "2026-03-15 21:00" });
  });

  it("rejects an invalid IANA zone instead of silently using local time", async () => {
    const r = await run({
      operation: "current_time",
      timezone: "Mars/Olympus",
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Invalid IANA timezone/);
  });
});

describe("time_date: convert_timezone", () => {
  it("converts a given date", async () => {
    const r = await run({
      operation: "convert_timezone",
      date: "2026-03-15 09:00",
      timezone: "America/New_York",
      target_timezone: "Europe/London",
    });
    expect(r.success).toBe(true);
    expect(r.output).toMatchObject({
      source: { timezone: "America/New_York" },
      target: { timezone: "Europe/London", iso: "2026-03-15T13:00:00.000Z" },
    });
  });

  it("defaults to now when no date is given", async () => {
    const r = await run({
      operation: "convert_timezone",
      target_timezone: "UTC",
    });
    expect(r.output).toMatchObject({ target: { iso: NOW } });
  });

  it("requires a target zone", async () => {
    const r = await run({ operation: "convert_timezone" });
    expect(r.error).toBe("Missing required parameter: target_timezone");
  });

  it.each([
    [{ timezone: "Bad/Zone", target_timezone: "UTC" }, "timezone"],
    [{ timezone: "UTC", target_timezone: "Bad/Zone" }, "target_timezone"],
  ])("names the invalid zone (%j)", async (zones, label) => {
    const r = await run({ operation: "convert_timezone", ...zones });
    expect(r.error).toBe(`Invalid IANA timezone for "${label}": "Bad/Zone"`);
  });

  it("reports an unparseable date", async () => {
    const r = await run({
      operation: "convert_timezone",
      date: "not a date",
      target_timezone: "UTC",
    });
    expect(r.error).toMatch(/Timezone conversion error/);
  });
});

describe("time_date: add_duration and subtract_duration", () => {
  it.each([
    ["add_duration", "2 hours", "2026-03-15T14:00:00.000Z"],
    ["add_duration", "1 week", "2026-03-22T12:00:00.000Z"],
    ["add_duration", "1 year", "2027-03-15T12:00:00.000Z"],
    ["subtract_duration", "3 days", "2026-03-12T12:00:00.000Z"],
    ["subtract_duration", "30 Minutes", "2026-03-15T11:30:00.000Z"],
    ["subtract_duration", "1 month", "2026-02-15T12:00:00.000Z"],
    ["add_duration", "45 seconds", "2026-03-15T12:00:45.000Z"],
  ])("%s %s from now", async (operation, duration, result) => {
    const r = await run({ operation, duration });
    expect(r.output).toMatchObject({ result, original: NOW, timezone: "UTC" });
  });

  it.each(["add_duration", "subtract_duration"])(
    "%s requires a duration",
    async (operation) => {
      const r = await run({ operation });
      expect(r.error).toBe("Missing required parameter: duration");
    },
  );

  it.each([
    ["5", /Invalid duration format/],
    ["many days", /Invalid duration value/],
    ["3 fortnights", /Invalid duration unit: fortnights/],
  ])("rejects the duration %s", async (duration, message) => {
    const add = await run({ operation: "add_duration", duration });
    const sub = await run({ operation: "subtract_duration", duration });
    expect(add.error).toMatch(message);
    expect(sub.error).toMatch(message);
  });
});

describe("time_date: format_date and parse_date", () => {
  it("formats a date", async () => {
    const r = await run({
      operation: "format_date",
      date: "2026-01-02T03:04:05Z",
      format: "DD/MM/YYYY",
    });
    expect(r.output).toMatchObject({ formatted: "02/01/2026" });
  });

  it("formats now when no date is given", async () => {
    const r = await run({ operation: "format_date", format: "YYYY" });
    expect(r.output).toMatchObject({ formatted: "2026" });
  });

  it("requires a format", async () => {
    const r = await run({ operation: "format_date" });
    expect(r.error).toBe("Missing required parameter: format");
  });

  it("reports an unformattable date", async () => {
    const r = await run({
      operation: "format_date",
      date: "garbage",
      format: "YYYY",
    });
    expect(r.error).toMatch(/Date formatting error/);
  });

  it("parses a date in a zone", async () => {
    const r = await run({
      operation: "parse_date",
      date: "2026-07-04 10:00",
      timezone: "America/Toronto",
    });
    expect(r.output).toMatchObject({
      iso: "2026-07-04T14:00:00.000Z",
      day_of_week: "Saturday",
    });
  });

  it("requires a date to parse", async () => {
    const r = await run({ operation: "parse_date" });
    expect(r.error).toBe("Missing required parameter: date");
  });

  it("reports a date it cannot parse", async () => {
    const r = await run({
      operation: "parse_date",
      date: "the day after never",
    });
    expect(r.success).toBe(false);
  });
});

describe("time_date: difference", () => {
  it("measures a future gap against now", async () => {
    const r = await run({
      operation: "difference",
      date: "2026-03-22T12:00:00Z",
    });
    expect(r.output).toMatchObject({
      direction: "future",
      days: 7,
      weeks: 1,
      hours: 168,
    });
  });

  it("measures a past gap against a reference date", async () => {
    const r = await run({
      operation: "difference",
      date: "2024-03-15T12:00:00Z",
      reference_date: "2026-03-15T12:00:00Z",
    });
    expect(r.output).toMatchObject({
      direction: "past",
      years: 2,
      months: 24,
      human_readable: "2 years ago",
    });
  });

  it("reports identical dates as the same", async () => {
    const r = await run({ operation: "difference", date: NOW });
    expect(r.output).toMatchObject({ direction: "same", milliseconds: 0 });
  });

  it("requires a date", async () => {
    const r = await run({ operation: "difference" });
    expect(r.error).toBe("Missing required parameter: date");
  });

  it("redirects a model that passed a duration to subtract_duration", async () => {
    const r = await run({
      operation: "difference",
      date: NOW,
      duration: "2 days",
    });
    expect(r.error).toMatch(/use operation "subtract_duration"/);
  });
});

describe("time_date: is_past, is_future, day_of_week", () => {
  it.each([
    ["is_past", "2020-01-01", { is_past: true }],
    ["is_past", "2030-01-01", { is_past: false }],
    ["is_future", "2030-01-01", { is_future: true }],
    ["is_future", "2020-01-01", { is_future: false }],
    ["day_of_week", "2026-12-25", { day_of_week: "Friday", day_number: 5 }],
  ])("%s %s", async (operation, date, expected) => {
    const r = await run({ operation, date });
    expect(r.output).toMatchObject(expected);
  });

  it.each(["is_past", "is_future", "day_of_week"])(
    "%s requires a date",
    async (operation) => {
      const r = await run({ operation });
      expect(r.error).toBe("Missing required parameter: date");
    },
  );

  it.each([
    ["is_past", /Date comparison error/],
    ["is_future", /Date comparison error/],
    ["day_of_week", /Date parsing error/],
  ])("%s reports an invalid date", async (operation, message) => {
    const r = await run({ operation, date: "not-a-date" });
    expect(r.error).toMatch(message);
  });
});
