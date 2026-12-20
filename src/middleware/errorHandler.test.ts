import { describe, it, expect, vi } from "vitest";
import type { Request, Response } from "express";
import { z } from "zod";
import { errorHandler } from "./errorHandler";

/**
 * The parts of the error envelope this file pins: a response that has already
 * started goes to Express's default handler untouched, and a zod failure is a 400.
 */

const req = { method: "GET", originalUrl: "/v1/x" } as Request;
const fakeRes = (headersSent = false) => {
  const res = { headersSent, status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
};

describe("errorHandler", () => {
  it("hands off to Express's default handler once headers are sent", () => {
    const res = fakeRes(true);
    const next = vi.fn();
    const err = new Error("mid-stream");
    errorHandler(err, req, res as unknown as Response, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it("turns a ZodError into a 400", () => {
    const parsed = z.object({ a: z.string() }).safeParse({ a: 1 });
    const res = fakeRes();
    errorHandler(parsed.error, req, res as unknown as Response, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error.code).toBe("VALIDATION_ERROR");
  });
});
