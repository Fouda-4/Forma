import { describe, expect, it } from "vitest";
import { createSubmitKey, idempotencyConfig, isNoAnswerError, newIdempotencyKey } from "./idempotencyKey";

const timeout = Object.assign(new Error("timeout of 15000ms exceeded"), { code: "ECONNABORTED" });
const answered = Object.assign(new Error("Request failed"), { response: { status: 400 } });

describe("dashboard idempotency key", () => {
  it("makes server-valid keys", () => {
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{8,80}$/);
    expect(newIdempotencyKey()).not.toBe(key);
  });

  it("keeps the key after a try with no answer and drops it after any answer", () => {
    const submit = createSubmitKey();
    const first = submit.key();
    submit.settle(timeout);
    expect(submit.key()).toBe(first);
    submit.settle(answered);
    const second = submit.key();
    expect(second).not.toBe(first);
    submit.settle();
    expect(submit.key()).not.toBe(second);
  });

  it("starts a new key for another target", () => {
    const submit = createSubmitKey();
    const a = submit.key("member:1");
    submit.settle(timeout);
    expect(submit.key("member:1")).toBe(a);
    expect(submit.key("member:2")).not.toBe(a);
  });

  it("treats a cancelled request as answered", () => {
    expect(isNoAnswerError(timeout)).toBe(true);
    expect(isNoAnswerError(answered)).toBe(false);
    expect(isNoAnswerError({ name: "CanceledError" })).toBe(false);
  });

  it("puts the key in the request headers", () => {
    expect(idempotencyConfig(null)).toBeUndefined();
    expect(idempotencyConfig("k-123456789")).toEqual({ headers: { "Idempotency-Key": "k-123456789" } });
  });
});
