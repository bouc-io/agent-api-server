import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The Docker sandbox runner, with child_process.spawn replaced by a fake child. The
 * hardening flags are the security contract of code_execute, so the argv is
 * asserted flag by flag; no container is ever started.
 */

const proc = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  class FakeChild extends EventEmitter {
    stdout = new EventEmitter();
    stderr = new EventEmitter();
    stdin = { write: vi.fn(), end: vi.fn() };
    kill = vi.fn();
  }
  const proc = {
    FakeChild,
    child: null as InstanceType<typeof FakeChild> | null,
    spawn: vi.fn(() => {
      proc.child = new FakeChild();
      return proc.child;
    }),
  };
  return proc;
});

vi.mock("child_process", () => ({ spawn: proc.spawn }));

const { getSandboxRunner } = await import("./dockerSandboxRunner");

const argsOf = () => proc.spawn.mock.calls[0] as unknown as [string, string[]];
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

beforeEach(() => {
  vi.clearAllMocks();
  proc.child = null;
});
afterEach(() => vi.useRealTimers());

describe("getSandboxRunner", () => {
  it("returns one shared runner", () => {
    expect(getSandboxRunner()).toBe(getSandboxRunner());
  });
});

describe("DockerSandboxRunner.run", () => {
  it("runs python in a locked-down, throwaway container", async () => {
    const p = getSandboxRunner().run({
      language: "python",
      code: "print('it''s')\n",
    });
    proc.child?.emit("close", 0);
    await p;

    const [bin, args] = argsOf();
    expect(bin).toBe("docker");
    expect(args.slice(0, 3)).toEqual(["run", "--rm", "-i"]);
    expect(flag(args, "--network")).toBe("none");
    expect(flag(args, "--memory")).toBe("256m");
    expect(flag(args, "--cpus")).toBe("1");
    expect(flag(args, "--pids-limit")).toBe("128");
    expect(args).toContain("--read-only");
    expect(flag(args, "--tmpfs")).toBe("/tmp:exec,size=64m");
    expect(flag(args, "--user")).toBe("65534:65534");
    expect(args.at(-4)).toBe("python:3.11-slim");
    expect(args.at(-1)).toMatch(/exec python3 \/tmp\/prog\.py$/);

    // The source travels base64-encoded, so quotes and newlines need no escaping.
    const env = flag(args, "--env");
    expect(env.startsWith("CODE_B64=")).toBe(true);
    expect(Buffer.from(env.slice(9), "base64").toString("utf8")).toBe(
      "print('it''s')\n",
    );
  });

  it("uses node for javascript and pipes stdin through", async () => {
    const p = getSandboxRunner().run({
      language: "node",
      code: "1",
      stdin: "input",
    });
    proc.child?.emit("close", 0);
    await p;
    expect(argsOf()[1].at(-1)).toMatch(/exec node \/tmp\/prog\.js$/);
    expect(proc.child?.stdin.write).toHaveBeenCalledWith("input");
    expect(proc.child?.stdin.end).toHaveBeenCalled();
  });

  it("collects stdout and stderr and reports the exit code", async () => {
    const p = getSandboxRunner().run({ language: "python", code: "x" });
    proc.child?.stdout.emit("data", Buffer.from("out1 "));
    proc.child?.stdout.emit("data", Buffer.from("out2"));
    proc.child?.stderr.emit("data", Buffer.from("warn"));
    proc.child?.emit("close", 3);
    // A late event after settling is ignored.
    proc.child?.emit("error", new Error("late"));

    expect(await p).toEqual({
      stdout: "out1 out2",
      stderr: "warn",
      exitCode: 3,
      timedOut: false,
    });
    expect(proc.child?.stdin.write).not.toHaveBeenCalled();
  });

  it("reports -1 when the process closes without a code", async () => {
    const p = getSandboxRunner().run({ language: "python", code: "x" });
    proc.child?.emit("close", null);
    expect((await p).exitCode).toBe(-1);
  });

  it("degrades to exit 127 when the runtime cannot be spawned", async () => {
    const p = getSandboxRunner().run({ language: "python", code: "x" });
    proc.child?.stderr.emit("data", Buffer.from("partial"));
    proc.child?.emit("error", new Error("spawn docker ENOENT"));
    proc.child?.emit("close", 1);
    expect(await p).toEqual({
      stdout: "",
      stderr: "partial\n[sandbox error: spawn docker ENOENT]",
      exitCode: 127,
      timedOut: false,
    });
  });

  it("kills the container at the timeout and says so", async () => {
    vi.useFakeTimers();
    const p = getSandboxRunner().run({
      language: "python",
      code: "while True: pass",
      timeoutMs: 500,
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(proc.child?.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.child?.kill).toHaveBeenCalledWith("SIGKILL");
    proc.child?.emit("close", 137);
    expect(await p).toMatchObject({ exitCode: 137, timedOut: true });
  });

  it("stops capturing output past the cap", async () => {
    const p = getSandboxRunner().run({ language: "python", code: "x" });
    const big = Buffer.from("a".repeat(600_000));
    proc.child?.stdout.emit("data", big);
    proc.child?.stdout.emit("data", big);
    proc.child?.stdout.emit("data", big);
    proc.child?.emit("close", 0);
    expect((await p).stdout.length).toBe(1_000_000);
  });
});
