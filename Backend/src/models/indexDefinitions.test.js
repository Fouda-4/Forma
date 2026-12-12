import { describe, it, expect } from "vitest";
import { loadAllModels, indexMatchSignature } from "../scripts/migrateIndexes";

/**
 * Intentionally cross-tenant / platform / TTL indexes on tenantPlugin models.
 * Every other index on a tenantPlugin model must start with `tenantId: 1`.
 */
const ALLOWED_NON_TENANT_PREFIX_INDEXES = new Set([
    "users:{\"email\":1}",
    "users:{\"username\":1}",
    "users:{\"phoneKey\":1}",
    "users:{\"memberships.tenantId\":1,\"memberships.status\":1}",
    "users:{\"suspendedUntil\":1}",
    "members:{\"status\":1}",
    "members:{\"freeze.startDate\":1}",
    "members:{\"suspendedUntil\":1}",
    "inboxchannels:{\"type\":1,\"externalId\":1}",
    "inboxmessages:{\"channelId\":1,\"externalMessageId\":1}",
    "whatsappsessions:{\"status\":1}",
    "invoices:{\"invoiceNumber\":1}",
    "invoices:{\"status\":1,\"issuedAt\":-1}",
    "invoices:{\"issuedAt\":-1}",
    "manualpayments:{\"paymentRef\":1}",
    "manualpayments:{\"status\":1,\"createdAt\":-1}",
    "auditlogs:{\"scope\":1,\"createdAt\":-1}",
    "auditlogs:{\"action\":1,\"createdAt\":-1}",
    "auditlogs:{\"createdAt\":-1}",
    "notifications:{\"createdAt\":1}",
    "profileviews:{\"createdAt\":1}",
    "migrationdrafts:{\"expiresAt\":1}",
    // Global TTL sweep of dashboard idempotency keys (middleware/idempotency.js).
    "idempotencyrecords:{\"expiresAt\":1}",
    // Push devices: TTL, and the FID lookup that drops a phone from its old gym.
    "memberdevices:{\"lastSeenAt\":1}",
    "memberdevices:{\"fid\":1}",
]);

function isPrefix(shorterKeys, longerKeys) {
    const a = Object.entries(shorterKeys);
    const b = Object.entries(longerKeys);
    if (a.length >= b.length) return false;
    return a.every(([k, v], i) => b[i][0] === k && b[i][1] === v);
}

describe("Database Schema Index Definitions", () => {
    const collections = loadAllModels();

    it("discovers all Mongoose collections dynamically", () => {
        expect(collections.length).toBeGreaterThanOrEqual(45);
    });

    it("has no duplicate index key signatures or colliding index names within a collection", () => {
        for (const col of collections) {
            const seenSigs = new Set();
            const seenNames = new Set();

            for (const [keys, opts = {}] of col.schemaIndexes) {
                const sig = indexMatchSignature(keys, opts);
                expect(
                    seenSigs.has(sig),
                    `${col.collection} has duplicate index definition: ${sig}`
                ).toBe(false);
                seenSigs.add(sig);

                if (opts.name) {
                    expect(
                        seenNames.has(opts.name),
                        `${col.collection} has duplicate index name: ${opts.name}`
                    ).toBe(false);
                    seenNames.add(opts.name);
                }
            }
        }
    });

    it("has no redundant non-partial, non-unique single-field indexes shadowed by compound prefixes", () => {
        for (const col of collections) {
            for (const [keys, opts = {}] of col.schemaIndexes) {
                const entries = Object.entries(keys);
                if (entries.length !== 1) continue;
                if (opts.unique || opts.partialFilterExpression || opts.expireAfterSeconds !== undefined) {
                    continue;
                }
                // tenantPlugin guarantees `{ tenantId: 1 }` as a baseline on every tenant-scoped schema.
                if (entries[0][0] === "tenantId") continue;

                const shadowedBy = col.schemaIndexes.find(([otherKeys, otherOpts = {}]) => {
                    if (otherOpts.partialFilterExpression) return false;
                    return isPrefix(keys, otherKeys);
                });

                expect(
                    shadowedBy,
                    `${col.collection} index ${JSON.stringify(keys)} is shadowed by ${JSON.stringify(shadowedBy?.[0])}`
                ).toBeUndefined();
            }
        }
    });

    it("scopes tenantPlugin collection indexes to tenantId unless explicitly allowlisted", () => {
        for (const col of collections) {
            if (!col.usesTenantPlugin) continue;

            for (const [keys] of col.schemaIndexes) {
                const firstKey = Object.keys(keys)[0];
                if (firstKey === "tenantId") continue;
                const keyId = `${col.collection}:${JSON.stringify(keys)}`;
                expect(
                    ALLOWED_NON_TENANT_PREFIX_INDEXES.has(keyId),
                    `Unexpected non-tenantId leading index on ${col.collection}: ${keyId}`
                ).toBe(true);
            }
        }
    });
});
