/**
 * Idempotency-Key for dashboard saves that record money or sessions.
 *
 * One key per submit of a form. When a try gets no answer at all (timeout,
 * dropped connection) the next click on the same open form sends the same key,
 * so the server returns the first result instead of recording it twice. An
 * answer from the server (success or error) ends the key, so the next submit
 * gets a new one; except answers that do not say whether the save happened.
 */

export const IDEMPOTENCY_HEADER = "Idempotency-Key";

export function newIdempotencyKey() {
  const c = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  // randomUUID needs a secure context (missing on plain-http LAN dev).
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** True when the request never got an answer, so the server may or may not have saved it. */
export function isNoAnswerError(err) {
  if (!err || err.response) return false;
  if (err.name === "CanceledError" || err.code === "ERR_CANCELED") return false;
  return true;
}

/**
 * True when the server may still have saved it (or be saving it): no answer, the
 * first try still running (409 IDEMPOTENCY_IN_PROGRESS) or a gateway error. The
 * form keeps its key for these, so the next click cannot record it twice.
 */
export function mayHaveSaved(err) {
  if (isNoAnswerError(err)) return true;
  const status = err?.response?.status;
  if (status === 502 || status === 503 || status === 504) return true;
  const code = err?.response?.data?.code || err?.normalized?.code;
  return status === 409 && code === "IDEMPOTENCY_IN_PROGRESS";
}

/** Axios config carrying the key, or undefined without one. */
export function idempotencyConfig(key, config = {}) {
  if (!key) return Object.keys(config).length ? config : undefined;
  return { ...config, headers: { ...(config.headers || {}), [IDEMPOTENCY_HEADER]: key } };
}

/**
 * Holds the key of one form. Call key() for each try and settle(err) after it:
 * settle() and settle(error with an answer) end the key; settle(err) keeps it
 * when mayHaveSaved(err).
 * key(target) ties the key to what is being saved (e.g. the member being checked
 * in): asking for another target starts a new key.
 */
export function createSubmitKey() {
  let current = null;
  let currentTarget;
  return {
    key(target) {
      if (current && target !== undefined && target !== currentTarget) current = null;
      if (!current) {
        current = newIdempotencyKey();
        currentTarget = target;
      }
      return current;
    },
    settle(err) {
      if (!mayHaveSaved(err)) current = null;
    },
    reset() {
      current = null;
    },
    peek() {
      return current;
    },
  };
}
