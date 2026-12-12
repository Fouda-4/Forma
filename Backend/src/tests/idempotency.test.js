/**
 * Dashboard saves sent twice with the same Idempotency-Key (a resend after a
 * timeout) are recorded once and answered the same way.
 *
 * Part 1 runs the real middleware against an in-memory IdempotencyRecord store.
 * Part 2 mounts the real members and retail routers (auth, plan and role gates
 * stubbed) and sends each money/session save twice through its real controller
 * (package sale, check-in on both routes, retail sale, installment payment) on
 * mocked models.
 */
import { createRequire } from "node:module";
import express from "express";
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { runWithTenant, getTenantId } = require("../context/tenantContext");
const IdempotencyRecord = require("../models/IdempotencyRecord");

const oid = () => new mongoose.Types.ObjectId();
const TENANT_A = oid().toString();
const TENANT_B = oid().toString();
const USER_1 = oid().toString();
const USER_2 = oid().toString();

// ── In-memory IdempotencyRecord (unique on tenant + user + key + scope) ───────────
const store = [];
function query(run) {
    let promise;
    const exec = () => (promise ||= Promise.resolve().then(run));
    return { exec, lean() { return this; }, then: (a, b) => exec().then(a, b) };
}
const sameIdentity = (doc, filter) => String(doc.tenantId) === String(getTenantId())
    && String(doc.userId) === String(filter.userId)
    && doc.key === filter.key
    && doc.scope === filter.scope;
const findIn = (filter) => store.find((doc) => (filter._id
    ? String(doc._id) === String(filter._id)
        && (!("status" in filter) || doc.status === filter.status)
        && (!("lockedUntil" in filter) || +doc.lockedUntil === +filter.lockedUntil)
    : sameIdentity(doc, filter)));

function installStoreMocks() {
    vi.spyOn(IdempotencyRecord, "findOne").mockImplementation((filter) => query(() => {
        const doc = findIn(filter);
        return doc ? { ...doc } : null;
    }));
    vi.spyOn(IdempotencyRecord, "create").mockImplementation(async (doc) => {
        if (!getTenantId()) throw new Error("TenantContext missing");
        if (store.some((row) => sameIdentity(row, doc))) {
            throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
        }
        const row = { _id: oid(), tenantId: getTenantId(), ...doc };
        store.push(row);
        return { ...row };
    });
    vi.spyOn(IdempotencyRecord, "updateOne").mockImplementation((filter, update) => query(() => {
        if (!getTenantId()) throw new Error("TenantContext missing");
        const doc = findIn(filter);
        if (!doc) return { modifiedCount: 0 };
        Object.assign(doc, update.$set);
        return { modifiedCount: 1 };
    }));
    vi.spyOn(IdempotencyRecord, "deleteOne").mockImplementation((filter) => query(() => {
        if (!getTenantId()) throw new Error("TenantContext missing");
        const idx = store.findIndex((doc) => String(doc._id) === String(filter._id));
        if (idx >= 0) store.splice(idx, 1);
        return { deletedCount: idx >= 0 ? 1 : 0 };
    }));
}

async function listen(app) {
    return new Promise((resolve) => {
        const server = app.listen(0, "127.0.0.1", () => resolve(server));
    });
}
async function close(server) {
    if (!server) return;
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}
async function send(server, method, path, { key, body, tenant = TENANT_A, user = USER_1 } = {}) {
    const { port } = server.address();
    const headers = { "content-type": "application/json", "x-test-tenant": tenant, "x-test-user": user };
    if (key) headers["Idempotency-Key"] = key;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, replay: res.headers.get("idempotent-replay") };
}
// Let the response 'finish' handler store its result before the next request.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const fakeAuth = (req, _res, next) => {
    const tenantId = req.get("x-test-tenant") || TENANT_A;
    req.user = { id: req.get("x-test-user") || USER_1, tenantId, role: "Owner" };
    req.tenant = { _id: tenantId, featureOverrides: { add: [], remove: [] } };
    req.planFeatures = ["members", "checkin", "packages", "retail", "pt_tracking"];
    runWithTenant({ tenantId }, () => next());
};

// ── Part 1: the middleware ───────────────────────────────────────────────────────
describe("idempotency middleware", () => {
    const { idempotent, LEASE_MS } = require("../middleware/idempotency");
    let server;
    let writes;
    let handler;

    beforeAll(async () => {
        const app = express();
        app.use(express.json());
        app.post("/api/things", fakeAuth, idempotent(), (req, res, next) => handler(req, res, next));
        server = await listen(app);
    });
    afterAll(() => close(server));

    beforeEach(() => {
        vi.restoreAllMocks();
        store.length = 0;
        writes = [];
        installStoreMocks();
        handler = (req, res) => {
            writes.push(req.body);
            res.status(201).json({ id: `thing-${writes.length}`, at: new Date().toISOString() });
        };
    });

    it("runs the save once and replays the same answer for a resend with the same key", async () => {
        const first = await send(server, "POST", "/api/things", { key: "key-aaaa-0001", body: { amount: 100 } });
        await settle();
        const second = await send(server, "POST", "/api/things", { key: "key-aaaa-0001", body: { amount: 100 } });

        expect(writes).toHaveLength(1);
        expect(first.status).toBe(201);
        expect(second.status).toBe(201);
        expect(second.body).toEqual(first.body);
        expect(first.replay).toBeNull();
        expect(second.replay).toBe("true");
        expect(store).toHaveLength(1);
        expect(store[0]).toMatchObject({ status: "done", responseStatus: 201, tenantId: TENANT_A });
        // Kept for about a day (TTL index on expiresAt).
        const ttlMs = new Date(store[0].expiresAt).getTime() - Date.now();
        expect(ttlMs).toBeGreaterThan(23 * 3600 * 1000);
        expect(ttlMs).toBeLessThanOrEqual(24 * 3600 * 1000);
    });

    it("replays a large answer (a member with a long history) whole", async () => {
        const history = Array.from({ length: 4000 }, (_, i) => ({ i, text: "x".repeat(200) }));
        handler = (req, res) => {
            writes.push(req.body);
            res.status(200).json({ member: { userlog: history } });
        };
        const first = await send(server, "POST", "/api/things", { key: "key-large-0001", body: { a: 1 } });
        await settle();
        const second = await send(server, "POST", "/api/things", { key: "key-large-0001", body: { a: 1 } });
        expect(JSON.stringify(first.body).length).toBeGreaterThan(800 * 1024);
        expect(second.replay).toBe("true");
        expect(second.body).toEqual(first.body);
        expect(writes).toHaveLength(1);
    });

    it("answers 409 to a resend while the first try is still running", async () => {
        let release;
        handler = async (req, res) => {
            writes.push(req.body);
            await new Promise((resolve) => { release = resolve; });
            res.status(201).json({ ok: true });
        };
        const first = send(server, "POST", "/api/things", { key: "key-slow-0001", body: { a: 1 } });
        await vi.waitFor(() => expect(writes).toHaveLength(1));
        const second = await send(server, "POST", "/api/things", { key: "key-slow-0001", body: { a: 1 } });
        expect(second.status).toBe(409);
        expect(second.body.code).toBe("IDEMPOTENCY_IN_PROGRESS");
        release();
        expect((await first).status).toBe(201);
        expect(writes).toHaveLength(1);
    });

    it("keeps the claim when the dashboard gives up (timeout) while the save still finishes", async () => {
        let release;
        handler = async (req, res) => {
            writes.push(req.body);
            await new Promise((resolve) => { release = resolve; });
            res.status(201).json({ id: "sale-1" });
        };
        const { port } = server.address();
        const abort = new AbortController();
        const first = fetch(`http://127.0.0.1:${port}/api/things`, {
            method: "POST",
            headers: { "content-type": "application/json", "Idempotency-Key": "key-abort-001", "x-test-tenant": TENANT_A, "x-test-user": USER_1 },
            body: JSON.stringify({ a: 1 }),
            signal: abort.signal,
        }).catch(() => "aborted");
        await vi.waitFor(() => expect(writes).toHaveLength(1));
        abort.abort();
        expect(await first).toBe("aborted");
        await settle();
        // Resent while the first is still working: told to wait, nothing recorded.
        const during = await send(server, "POST", "/api/things", { key: "key-abort-001", body: { a: 1 } });
        expect(during.status).toBe(409);
        release();
        await settle();
        const after = await send(server, "POST", "/api/things", { key: "key-abort-001", body: { a: 1 } });
        expect(after.status).toBe(201);
        expect(after.replay).toBe("true");
        expect(after.body).toEqual({ id: "sale-1" });
        expect(writes).toHaveLength(1);
    });

    it("frees the key after a non-2xx answer so a corrected resend runs", async () => {
        handler = (req, res) => {
            writes.push(req.body);
            if (writes.length === 1) return res.status(409).json({ code: "CHECKIN_TYPE_REQUIRED" });
            return res.status(201).json({ ok: true });
        };
        const first = await send(server, "POST", "/api/things", { key: "key-retry-001", body: { a: 1 } });
        await settle();
        const second = await send(server, "POST", "/api/things", { key: "key-retry-001", body: { a: 1 } });
        expect(first.status).toBe(409);
        expect(second.status).toBe(201);
        expect(writes).toHaveLength(2);
    });

    it("refuses the same key with a different body", async () => {
        await send(server, "POST", "/api/things", { key: "key-body-0001", body: { amount: 100 } });
        await settle();
        const other = await send(server, "POST", "/api/things", { key: "key-body-0001", body: { amount: 250 } });
        expect(other.status).toBe(422);
        expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
        expect(writes).toHaveLength(1);
    });

    it("keeps keys apart per staff user and per gym", async () => {
        await send(server, "POST", "/api/things", { key: "key-shared-01", body: { a: 1 } });
        await settle();
        await send(server, "POST", "/api/things", { key: "key-shared-01", body: { a: 1 }, user: USER_2 });
        await settle();
        await send(server, "POST", "/api/things", { key: "key-shared-01", body: { a: 1 }, tenant: TENANT_B });
        expect(writes).toHaveLength(3);
    });

    it("runs every request without a key, as before", async () => {
        await send(server, "POST", "/api/things", { body: { a: 1 } });
        await send(server, "POST", "/api/things", { body: { a: 1 } });
        expect(writes).toHaveLength(2);
        expect(store).toHaveLength(0);
    });

    it("rejects a malformed key", async () => {
        const res = await send(server, "POST", "/api/things", { key: "bad key!", body: {} });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("IDEMPOTENCY_KEY_INVALID");
        expect(writes).toHaveLength(0);
    });

    it("takes over a claim left by a request that died", async () => {
        const realNow = Date.now();
        await runWithTenant({ tenantId: TENANT_A }, () => IdempotencyRecord.create({
            userId: USER_1,
            key: "key-dead-0001",
            scope: "POST /api/things",
            bodyHash: require("../middleware/idempotency")._internals.hashBody({ a: 1 }),
            status: "in_progress",
            lockedUntil: new Date(realNow - LEASE_MS),
            expiresAt: new Date(realNow + 3600_000),
        }));
        const res = await send(server, "POST", "/api/things", { key: "key-dead-0001", body: { a: 1 } });
        expect(res.status).toBe(201);
        expect(writes).toHaveLength(1);
    });

    it("still saves when the idempotency store is down", async () => {
        IdempotencyRecord.findOne.mockImplementation(() => query(() => { throw new Error("db down"); }));
        const res = await send(server, "POST", "/api/things", { key: "key-down-0001", body: { a: 1 } });
        expect(res.status).toBe(201);
        expect(writes).toHaveLength(1);
    });
});

// ── Part 2: the four dashboard saves through the real routes ─────────────────────
function installStub(specifier, exports) {
    const resolved = require.resolve(specifier);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
const pass = (_req, _res, next) => next();

describe("dashboard saves sent twice with the same key", () => {
    const realAuth = require("../middleware/authMiddleware");
    installStub("../middleware/authMiddleware", { ...realAuth, protect: fakeAuth });
    const realTenantStatus = require("../middleware/tenantStatus");
    installStub("../middleware/tenantStatus", { ...realTenantStatus, enforceSubscriptionStatus: pass, enforceMemberLimit: pass });
    const realGating = require("../middleware/featureGating");
    installStub("../middleware/featureGating", { ...realGating, requireFeature: () => pass });
    const realAccess = require("../middleware/accessMiddleware");
    installStub("../middleware/accessMiddleware", { ...realAccess, allowRoles: () => pass, allowAnyFeature: () => pass });
    const realScope = require("../middleware/locationScope");
    installStub("../middleware/locationScope", { ...realScope, locationScopeOptional: pass });

    delete require.cache[require.resolve("../routes/membersRoutes")];
    delete require.cache[require.resolve("../routes/retailRoutes")];
    const membersRoutes = require("../routes/membersRoutes");
    const retailRoutes = require("../routes/retailRoutes");

    const Member = require("../models/Member");
    const Tenant = require("../models/Tenant");
    const Product = require("../models/Product");
    const Vendor = require("../models/Vendor");
    const Counter = require("../models/Counter");
    const Location = require("../models/Location");
    const Sale = require("../models/Sale");
    const StockMovement = require("../models/StockMovement");
    const AuditLog = require("../models/AuditLog");
    const Package = require("../models/Package");
    const PackageExceptionRequest = require("../models/PackageExceptionRequest");

    const DAY = 86400000;
    let server;

    beforeAll(async () => {
        const app = express();
        app.use(express.json());
        app.use("/api/members", membersRoutes);
        app.use("/api/retail", retailRoutes);
        app.use((err, _req, res, _next) => res.status(err.status || 400).json({ message: err.message }));
        server = await listen(app);
    });
    afterAll(() => close(server));

    beforeEach(() => {
        vi.restoreAllMocks();
        store.length = 0;
        installStoreMocks();
        vi.spyOn(Tenant, "findById").mockReturnValue({
            select: () => ({
                populate: () => ({ lean: vi.fn().mockResolvedValue({ tenantTypeId: null }) }),
                lean: vi.fn().mockResolvedValue({}),
            }),
        });
    });

    async function twice(method, path, body) {
        const key = `key-${Math.random().toString(36).slice(2, 12)}`;
        const first = await send(server, method, path, { key, body });
        await settle();
        const second = await send(server, method, path, { key, body });
        return { first, second };
    }

    it("lists the guard on every route that records money or a session", () => {
        const guarded = (router, method, path) => {
            const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
            expect(layer, path).toBeTruthy();
            return layer.route.stack.some((s) => s.name === "idempotencyMiddleware");
        };
        expect(guarded(membersRoutes, "post", "/:memberId/package")).toBe(true);
        expect(guarded(membersRoutes, "post", "/:memberId/checkin")).toBe(true);
        expect(guarded(membersRoutes, "post", "/check-in")).toBe(true);
        expect(guarded(membersRoutes, "post", "/:memberId/subscriptions/:subscriptionId/payment-plan/pay")).toBe(true);
        expect(guarded(membersRoutes, "post", "/:memberId/subscriptions/:subscriptionId/deposit/settle")).toBe(true);
        expect(guarded(retailRoutes, "post", "/sales")).toBe(true);
    });

    function packageSaleSetup() {
        const packageId = oid();
        const catalogPkg = {
            _id: packageId,
            name: "3 Month Gym",
            activityType: "gym",
            duration: "3 months",
            accessType: "unlimited",
            sessionLimit: 0,
            price: 1500,
            freezeLimitDays: 0,
            invitationLimit: 0,
            renewalDiscountPercent: 0,
            promotions: [],
            isActive: true,
            hasException: false,
        };
        // A real Member document: the controller casts the subscription into it.
        const memberDoc = runWithTenant({ tenantId: TENANT_A }, () => new Member({
            tenantId: TENANT_A,
            systemId: 100,
            memberId: 7,
            name: "New Member",
            phones: ["01000000000"],
            status: "guest",
            isMember: false,
            subscriptions: [],
            userlog: [],
        }));
        const save = vi.spyOn(memberDoc, "save").mockResolvedValue(memberDoc);
        vi.spyOn(Member, "findOne").mockReturnValue({ populate: vi.fn().mockResolvedValue(memberDoc) });
        vi.spyOn(Location, "find").mockReturnValue({ select: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue([{ _id: oid() }]) });
        vi.spyOn(PackageExceptionRequest, "findOne").mockResolvedValue(null);
        vi.spyOn(Package, "findById").mockResolvedValue(catalogPkg);
        const packageCreate = vi.spyOn(Package, "create");
        let seq = 500;
        vi.spyOn(Counter, "findOneAndUpdate").mockImplementation(() => {
            const out = { seq: ++seq };
            return { exec: async () => out, lean: () => ({ exec: async () => out }), then: (a, b) => Promise.resolve(out).then(a, b) };
        });
        vi.spyOn(AuditLog, "create").mockResolvedValue({});
        const body = {
            packageId: String(packageId),
            name: "3 Month Gym",
            duration: "3 months",
            pricePaid: 1500,
            price: 1500,
            paymentPlan: { mode: "full", method: "cash" },
        };
        return { memberDoc, save, packageCreate, body };
    }

    it("package sale without a key: the repeat is booked as a second sale (why the key matters)", async () => {
        const { memberDoc, body } = packageSaleSetup();
        await send(server, "POST", "/api/members/S100/package", { body });
        await send(server, "POST", "/api/members/S100/package", { body });
        expect(memberDoc.subscriptions).toHaveLength(2);
    });

    it("package sale: one package added and one sale booked, same answer", async () => {
        const { memberDoc, save, packageCreate, body } = packageSaleSetup();
        const { first, second } = await twice("POST", "/api/members/S100/package", body);
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        expect(second.status).toBe(200);
        expect(second.replay).toBe("true");
        expect(second.body).toEqual(first.body);
        // One sale: one subscription, saved once. Without the key the repeat would
        // queue a second package after this one (resolveNextPackageStart).
        expect(memberDoc.subscriptions).toHaveLength(1);
        expect(memberDoc.subscriptions[0].pricePaid).toBe(1500);
        expect(save).toHaveBeenCalledTimes(1);
        expect(packageCreate).not.toHaveBeenCalled();
    });

    describe("check-in", () => {
        const member = () => ({
            _id: oid(),
            systemId: 100,
            name: "Gym Member",
            status: "active",
            subscriptions: [{
                packageSnapshot: { name: "3 Month Gym", activityType: "gym" },
                startDate: new Date(Date.now() - 5 * DAY),
                endDate: new Date(Date.now() + 30 * DAY),
                pricePaid: 1000,
            }],
        });
        let pushes;
        let userlog;
        // The repeat-window lookup: Member.findOne({ userlog: { $elemMatch } }).select({ "userlog.$": 1 }).
        const recentMatch = (match) => userlog.find((e) => e.type === match.type
            && e.createdAt >= match.createdAt.$gte
            && String(e.locationId || "") === String(match.locationId || "")
            && (!match.text || e.text === match.text));

        beforeEach(() => {
            pushes = 0;
            userlog = [];
            // Scanner check-ins look up the branch check-in mode: one QR branch.
            vi.spyOn(Location, "find").mockReturnValue({
                select: vi.fn().mockReturnThis(),
                limit: vi.fn().mockReturnThis(),
                lean: vi.fn().mockResolvedValue([{ _id: oid(), checkInMode: "QR", tenantId: TENANT_A }]),
            });
            vi.spyOn(Member, "findOne").mockImplementation((filter) => {
                if (filter?.userlog?.$elemMatch) {
                    const entry = recentMatch(filter.userlog.$elemMatch);
                    const doc = entry ? { name: "Gym Member", systemId: 100, status: "active", userlog: [entry] } : null;
                    return { select: () => ({ lean: vi.fn().mockResolvedValue(doc) }) };
                }
                return { select: () => ({ lean: vi.fn().mockResolvedValue({ ...member(), isBlocked: false }) }) };
            });
            vi.spyOn(Member, "findOneAndUpdate").mockImplementation((_filter, update) => {
                pushes += 1;
                userlog.push(update.$push.userlog);
                return { lean: vi.fn().mockResolvedValue(member()) };
            });
        });

        it("member check-in: one entry, same answer", async () => {
            const { first, second } = await twice("POST", "/api/members/S100/checkin", { type: "gym" });
            expect(first.status).toBe(201);
            expect(second.status).toBe(201);
            expect(second.body).toEqual(first.body);
            expect(second.body.checkIn._id).toBe(first.body.checkIn._id);
            expect(pushes).toBe(1);
        });

        it("scanner check-in: one entry, same answer", async () => {
            const { first, second } = await twice("POST", "/api/members/check-in", { identifier: "S100", type: "gym" });
            expect(first.status).toBe(201);
            expect(second.body).toEqual(first.body);
            expect(pushes).toBe(1);
        });

        it("a second scan within 2 minutes (no key, or a new key) returns the first entry", async () => {
            const first = await send(server, "POST", "/api/members/check-in", { body: { identifier: "S100", type: "gym" } });
            const again = await send(server, "POST", "/api/members/check-in", { key: "key-newscan-01", body: { identifier: "S100", type: "gym" } });
            expect(first.status).toBe(201);
            expect(again.status).toBe(200);
            expect(again.body).toMatchObject({ duplicate: true, message: "Already checked in", checkInType: "gym" });
            expect(again.body.checkIn._id).toBe(first.body.checkIn._id);
            expect(pushes).toBe(1);
        });

        it("checks in again once the 2 minutes are over", async () => {
            userlog.push({ _id: oid(), type: "check-in", text: "Member checked in", createdAt: new Date(Date.now() - 3 * 60 * 1000), locationId: null });
            const res = await send(server, "POST", "/api/members/S100/checkin", { body: { type: "gym" } });
            expect(res.status).toBe(201);
            expect(pushes).toBe(1);
        });

        it("a different activity, or another branch, is not a repeat", async () => {
            userlog.push({ _id: oid(), type: "check-in", text: "Member checked in · crossfit", createdAt: new Date(), locationId: null });
            userlog.push({ _id: oid(), type: "check-in", text: "Member checked in", createdAt: new Date(), locationId: oid() });
            const res = await send(server, "POST", "/api/members/S100/checkin", { body: { type: "gym" } });
            expect(res.status).toBe(201);
            expect(pushes).toBe(1);
        });
    });

    it("retail sale: one sale and one stock change, same answer", async () => {
        const locationId = oid();
        const vendorId = oid();
        const whey = { _id: oid(), name: "Whey 2kg", price: 1000, vendorId, trackStock: true, stockQty: 5, active: true };
        vi.spyOn(Location, "findById").mockReturnValue({ select: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue({ _id: locationId }) });
        vi.spyOn(Product, "find").mockImplementation((q) => {
            if (q?._id?.$in && q.locationId) return { lean: vi.fn().mockResolvedValue([whey]) };
            return { select: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue([{ _id: whey._id, stockQty: 3 }]) };
        });
        vi.spyOn(Vendor, "find").mockReturnValue({ lean: vi.fn().mockResolvedValue([{ _id: vendorId, name: "Brand", commissionPercent: 20, active: true }]) });
        let receipt = 0;
        vi.spyOn(Counter, "findOneAndUpdate").mockImplementation(async () => ({ seq: ++receipt }));
        const stock = vi.spyOn(Product, "updateOne").mockResolvedValue({ modifiedCount: 1 });
        const created = vi.spyOn(Sale, "create").mockImplementation(async (doc) => {
            const row = { _id: oid(), ...doc };
            return { ...row, toObject: () => row };
        });
        vi.spyOn(StockMovement, "insertMany").mockResolvedValue([]);
        vi.spyOn(AuditLog, "create").mockResolvedValue({});

        const body = { items: [{ productId: String(whey._id), qty: 2 }], paymentMethod: "cash", locationId: String(locationId) };
        const { first, second } = await twice("POST", "/api/retail/sales", body);
        expect(first.status).toBe(201);
        expect(second.status).toBe(201);
        expect(second.body).toEqual(first.body);
        expect(created).toHaveBeenCalledTimes(1);
        expect(stock).toHaveBeenCalledTimes(1);
    });

    it("installment payment: amountPaid added once, same answer", async () => {
        const subId = oid();
        const memberDoc = {
            _id: oid(),
            systemId: 100,
            name: "Paying Member",
            userlog: [],
            subscriptions: [{
                _id: subId,
                pricePaid: 500,
                paymentPlan: {
                    mode: "installments",
                    status: "active",
                    listPrice: 1500,
                    amountPaidTotal: 500,
                    balanceDue: 1000,
                    installments: [
                        { index: 1, agreedAmount: 500, paidAmount: 500, status: "paid", dueAt: new Date(Date.now() - DAY) },
                        { index: 2, agreedAmount: 500, paidAmount: 0, status: "pending", dueAt: new Date(Date.now() + 10 * DAY) },
                        { index: 3, agreedAmount: 500, paidAmount: 0, status: "pending", dueAt: new Date(Date.now() + 40 * DAY) },
                    ],
                    payments: [],
                },
            }],
        };
        memberDoc.save = vi.fn().mockResolvedValue(memberDoc);
        vi.spyOn(Member, "findOne").mockReturnValue({ populate: vi.fn().mockResolvedValue(memberDoc) });

        const { first, second } = await twice(
            "POST",
            `/api/members/S100/subscriptions/${subId}/payment-plan/pay`,
            { amountPaid: 500, method: "cash", installmentIndex: 2 }
        );
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(second.body).toEqual(first.body);
        expect(memberDoc.save).toHaveBeenCalledTimes(1);
        expect(memberDoc.subscriptions[0].paymentPlan.amountPaidTotal).toBe(1000);
        expect(memberDoc.subscriptions[0].paymentPlan.payments).toHaveLength(1);
    });
});
