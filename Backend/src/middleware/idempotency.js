const crypto = require("crypto");
const IdempotencyRecord = require("../models/IdempotencyRecord");
const { getTenantId, runWithTenant } = require("../context/tenantContext");
const logger = require("../utils/logger");

/**
 * Makes a dashboard save safe to send twice.
 *
 * The dashboard creates an Idempotency-Key once per form submit and sends the same
 * key again when the first try timed out with no answer. Per (gym, staff user, key,
 * route):
 *   - the first request claims the key and runs;
 *   - a 2xx answer is stored for RECORD_TTL_MS and replayed for any repeat
 *     (header Idempotent-Replay: true), so nothing is recorded twice;
 *   - a repeat while the first is still running gets 409 IDEMPOTENCY_IN_PROGRESS;
 *   - the same key with a different body gets 422 IDEMPOTENCY_KEY_REUSED;
 *   - any non-2xx answer frees the key, so the staff member can fix and resend.
 *
 * Without the header the request runs as before. Mount after protect (tenant
 * context, req.user) and validate. If the store fails, the save still runs.
 * The member app's package orders follow the same idea (MemberOrder.idempotencyKey).
 */

const HEADER = "Idempotency-Key";
const RECORD_TTL_MS = 24 * 60 * 60 * 1000;
// A claim older than this belongs to a request that died (process crash); a
// repeat may take it over. Long enough that no live save is ever taken over.
const LEASE_MS = 5 * 60 * 1000;
// Answers are kept whole up to this size (well under MongoDB's 16MB document
// limit; a payment answer carries the whole member). Anything larger, which no
// dashboard save returns today, is replayed as a short "already recorded" answer
// with the same status.
const MAX_STORED_BYTES = 8 * 1024 * 1024;
const KEY_RE = /^[A-Za-z0-9_-]{8,80}$/;

function readKey(req) {
    const raw = req.get(HEADER);
    if (raw === undefined || raw === null || raw === "") return { key: null };
    const key = String(raw).trim();
    if (!KEY_RE.test(key)) return { invalid: true };
    return { key };
}

function stableStringify(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function hashBody(body) {
    return crypto.createHash("sha256").update(stableStringify(body ?? null)).digest("hex");
}

function routeScope(req) {
    const path = String(req.originalUrl || req.url || "").split("?")[0];
    return `${req.method} ${path}`.slice(0, 300);
}

function replay(res, record) {
    res.set("Idempotent-Replay", "true");
    const body = record.responseBody === undefined || record.responseBody === null
        ? { message: "This save was already recorded", replayed: true }
        : record.responseBody;
    return res.status(record.responseStatus || 200).json(body);
}

function inProgress(res) {
    return res.status(409).json({
        code: "IDEMPOTENCY_IN_PROGRESS",
        message: "This save is still being processed. Please wait a moment and check before trying again.",
    });
}

function keyReused(res) {
    return res.status(422).json({
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "This retry does not match the original save. Please reopen the form and try again.",
    });
}

const isDuplicateKeyError = (err) => err && (err.code === 11000 || err.code === 11001);

/** Try to claim the key. Returns { claimed: record } or { existing: record }. */
async function claim(filter, bodyHash, now) {
    const existing = await IdempotencyRecord.findOne(filter).lean().exec();
    if (existing) return { existing };
    try {
        const record = await IdempotencyRecord.create({
            ...filter,
            bodyHash,
            status: "in_progress",
            lockedUntil: new Date(now.getTime() + LEASE_MS),
            expiresAt: new Date(now.getTime() + RECORD_TTL_MS),
        });
        return { claimed: record };
    } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        const winner = await IdempotencyRecord.findOne(filter).lean().exec();
        if (winner) return { existing: winner };
        throw err;
    }
}

/** Take over a claim whose request died. Returns the record when this request won it. */
async function takeOver(record, bodyHash, now) {
    const result = await IdempotencyRecord.updateOne(
        { _id: record._id, status: "in_progress", lockedUntil: record.lockedUntil },
        { $set: { bodyHash, lockedUntil: new Date(now.getTime() + LEASE_MS), expiresAt: new Date(now.getTime() + RECORD_TTL_MS) } }
    ).exec();
    return (result?.modifiedCount ?? result?.nModified ?? 0) > 0 ? record : null;
}

function storableBody(body) {
    if (body === undefined) return null;
    try {
        const json = JSON.stringify(body);
        if (json === undefined) return null;
        if (Buffer.byteLength(json) > MAX_STORED_BYTES) return null;
        return JSON.parse(json);
    } catch (_) {
        return null;
    }
}

function idempotent() {
    return async function idempotencyMiddleware(req, res, next) {
        const { key, invalid } = readKey(req);
        if (invalid) {
            return res.status(400).json({
                code: "IDEMPOTENCY_KEY_INVALID",
                message: "Idempotency-Key must be 8-80 letters, digits, '-' or '_'",
            });
        }
        const userId = req.user?.id || req.user?._id;
        const tenantId = getTenantId();
        if (!key || !userId || !tenantId) return next();

        const filter = { userId, key, scope: routeScope(req) };
        const bodyHash = hashBody(req.body);
        const now = new Date();

        let record;
        try {
            const result = await claim(filter, bodyHash, now);
            if (result.existing) {
                const existing = result.existing;
                if (existing.bodyHash && existing.bodyHash !== bodyHash) return keyReused(res);
                if (existing.status === "done") return replay(res, existing);
                const leaseOver = !existing.lockedUntil || new Date(existing.lockedUntil) <= now;
                if (!leaseOver) return inProgress(res);
                record = await takeOver(existing, bodyHash, now);
                if (!record) return inProgress(res);
            } else {
                record = result.claimed;
            }
        } catch (err) {
            logger.warn("idempotency", "store unavailable, running without the guard", {
                error: err.message,
                scope: filter.scope,
            });
            return next();
        }

        let capturedBody;
        const originalJson = res.json.bind(res);
        res.json = function captureJson(body) {
            capturedBody = body;
            return originalJson(body);
        };

        let settled = false;
        const settle = () => {
            if (settled) return;
            settled = true;
            const ok = res.statusCode >= 200 && res.statusCode < 300;
            const write = () => (ok
                ? IdempotencyRecord.updateOne(
                    { _id: record._id },
                    {
                        $set: {
                            status: "done",
                            lockedUntil: null,
                            responseStatus: res.statusCode,
                            responseBody: storableBody(capturedBody),
                        },
                    }
                )
                // Errors, validation answers and questions back (e.g. pick a check-in type)
                // are not the final answer for this key: free it.
                : IdempotencyRecord.deleteOne({ _id: record._id }));
            new Promise((resolve) => resolve(runWithTenant({ tenantId }, write))).catch((err) => {
                logger.warn("idempotency", "could not save the idempotency result", {
                    error: err.message,
                    scope: filter.scope,
                });
            });
        };
        // Settle when the controller answers, not on socket events: a dashboard that
        // timed out closes the connection while the save keeps running, and that
        // claim must stay until the save's own answer is stored. A request that
        // never answers (crash) keeps its claim until the lease runs out.
        const originalEnd = res.end;
        res.end = function endWithIdempotency(...args) {
            settle();
            return originalEnd.apply(this, args);
        };

        return next();
    };
}

module.exports = {
    idempotent,
    HEADER,
    RECORD_TTL_MS,
    LEASE_MS,
    MAX_STORED_BYTES,
    _internals: { hashBody, routeScope, stableStringify },
};
