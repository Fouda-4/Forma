import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import Tenant from "../models/Tenant";
import Member from "../models/Member";
import MemberPortalAccount from "../models/MemberPortalAccount";
import {
    parsePortalUsername,
    portalUsername,
    generatePortalPassword,
    validateMemberPassword,
    signMemberToken,
    verifyMemberToken,
    portalAccessMessage,
} from "../utils/memberPortal";
import { protect } from "../middleware/authMiddleware";
import { protectMember } from "../middleware/memberAuth";
import {
    login,
    issuePortalAccess,
    subscriptionState,
    canHavePortal,
} from "../controllers/memberPortalController";
import { resetLoginLockoutState } from "../middleware/loginLockout";

function mockRes() {
    const res = {};
    res.status = vi.fn(() => res);
    res.json = vi.fn(() => res);
    res.cookie = vi.fn(() => res);
    res.clearCookie = vi.fn(() => res);
    return res;
}

function chain(value) {
    const q = {
        select: vi.fn(() => q),
        lean: vi.fn(() => q),
        exec: vi.fn(() => Promise.resolve(value)),
        then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
    };
    return q;
}

beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
});

describe("member portal usernames and passwords", () => {
    it("builds and parses slug.memberId usernames", () => {
        expect(portalUsername("Leap", 1024)).toBe("leap.1024");
        expect(parsePortalUsername(" LEAP.1024 ")).toEqual({ slug: "leap", kind: "member", memberId: 1024, username: "leap.1024" });
        expect(parsePortalUsername("my-gym.7")).toEqual({ slug: "my-gym", kind: "member", memberId: 7, username: "my-gym.7" });
        // Splits on the last period
        expect(parsePortalUsername("a.b.15")?.slug).toBe("a.b");
    });

    it("rejects anything that is not slug.digits", () => {
        for (const bad of ["", "1024", "leap", "leap.", ".1024", "leap.abc", "leap.10a", "le ap.1", "leap.12345678901234"]) {
            expect(parsePortalUsername(bad)).toBeNull();
        }
    });

    it("generates easy-to-type random passwords", () => {
        const seen = new Set();
        for (let i = 0; i < 50; i += 1) {
            const p = generatePortalPassword();
            expect(p).toMatch(/^[a-hj-km-np-z2-9]{10}$/);
            seen.add(p);
        }
        expect(seen.size).toBe(50);
    });

    it("needs 8+ characters with a letter and a number for member-chosen passwords", () => {
        expect(validateMemberPassword("short1").valid).toBe(false);
        expect(validateMemberPassword("lettersonly").valid).toBe(false);
        expect(validateMemberPassword("12345678").valid).toBe(false);
        expect(validateMemberPassword("gym2026pass").valid).toBe(true);
    });

    it("puts username, password and the login link in the WhatsApp text", () => {
        const text = portalAccessMessage({
            memberName: "Sara",
            gymName: "Leap",
            username: "leap.1024",
            password: "abcd234xyz",
            loginUrl: "https://app.example.com/member/login?u=leap.1024",
        });
        expect(text).toContain("Username: leap.1024");
        expect(text).toContain("Password: abcd234xyz");
        expect(text).toContain("/member/login?u=leap.1024");
    });
});

describe("member and staff sessions stay apart", () => {
    const tenant = { _id: new mongoose.Types.ObjectId(), slug: "leap" };
    const member = { _id: new mongoose.Types.ObjectId() };

    it("staff auth rejects a member token", async () => {
        const token = signMemberToken({ tokenVersion: 0 }, member, tenant);
        const req = { headers: { authorization: `Bearer ${token}` }, cookies: {}, originalUrl: "/api/members" };
        const res = mockRes();
        const next = vi.fn();
        await protect(req, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
    });

    it("member auth rejects a staff token", async () => {
        const staffToken = jwt.sign(
            { id: String(new mongoose.Types.ObjectId()), role: "Owner", tenantId: String(tenant._id) },
            process.env.JWT_SECRET
        );
        expect(() => verifyMemberToken(staffToken)).toThrow();

        const req = { headers: { authorization: `Bearer ${staffToken}` }, cookies: {} };
        const res = mockRes();
        const next = vi.fn();
        await protectMember(req, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
    });

    it("member auth rejects a token from before the password changed", async () => {
        const token = signMemberToken({ tokenVersion: 0 }, member, tenant);
        vi.spyOn(Tenant, "findById").mockReturnValue(chain({ ...tenant, status: "active" }));
        vi.spyOn(MemberPortalAccount, "findOne").mockReturnValue(chain({ _id: "a1", tokenVersion: 1 }));
        vi.spyOn(Member, "findById").mockReturnValue(chain({ _id: member._id, memberId: 1, status: "active", isMember: true }));
        const req = { headers: { authorization: `Bearer ${token}` }, cookies: {} };
        const res = mockRes();
        const next = vi.fn();
        await protectMember(req, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json.mock.calls[0][0].code).toBe("AUTH_SESSION_REVOKED");
        vi.restoreAllMocks();
    });
});

describe("member portal login", () => {
    const tenant = { _id: new mongoose.Types.ObjectId(), slug: "leap", name: "Leap", status: "active" };
    const member = { _id: new mongoose.Types.ObjectId(), name: "Sara", memberId: 1024, status: "active", isMember: true };
    let passwordHash;

    beforeAll(async () => {
        passwordHash = await bcrypt.hash("abcd234xyz", 4);
    });

    beforeEach(() => {
        vi.restoreAllMocks();
        resetLoginLockoutState();
        vi.spyOn(Tenant, "findOne").mockImplementation((q) => chain(q.slug === "leap" ? tenant : null));
        vi.spyOn(Member, "findOne").mockImplementation((q) => chain(q.memberId === 1024 ? member : null));
        vi.spyOn(MemberPortalAccount, "findOne").mockImplementation(() =>
            chain({ _id: "acc1", member: member._id, passwordHash, tokenVersion: 3, mustChangePassword: true })
        );
        vi.spyOn(MemberPortalAccount, "updateOne").mockImplementation(() => chain({}));
    });

    const req = (body) => ({ body, headers: {}, get: () => undefined });

    it("signs in with slug.memberId and the generated password", async () => {
        const res = mockRes();
        await login(req({ username: "Leap.1024", password: "abcd234xyz" }), res);

        expect(res.status).not.toHaveBeenCalled();
        const body = res.json.mock.calls[0][0];
        expect(body.member).toMatchObject({ name: "Sara", memberId: 1024, username: "leap.1024" });
        expect(body.mustChangePassword).toBe(true);

        const [cookieName, token] = res.cookie.mock.calls[0];
        expect(cookieName).toBe("forma_member");
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        expect(decoded).toMatchObject({ kind: "member", id: String(member._id), tenantId: String(tenant._id), version: 3 });
    });

    it("gives the same answer for a wrong password, unknown member or unknown gym", async () => {
        for (const body of [
            { username: "leap.1024", password: "wrong" },
            { username: "leap.9999", password: "abcd234xyz" },
            { username: "nogym.1024", password: "abcd234xyz" },
        ]) {
            const res = mockRes();
            await login(req(body), res);
            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json.mock.calls[0][0].code).toBe("AUTH_INVALID_CREDENTIALS");
            expect(res.cookie).not.toHaveBeenCalled();
        }
    });

    it("locks the username after repeated failures", async () => {
        let res;
        for (let i = 0; i < 5; i += 1) {
            res = mockRes();
            await login(req({ username: "leap.1024", password: "wrong" }), res);
        }
        expect(res.status).toHaveBeenCalledWith(429);

        res = mockRes();
        await login(req({ username: "leap.1024", password: "abcd234xyz" }), res);
        expect(res.status).toHaveBeenCalledWith(429);
    });

    it("rejects a bare member ID without the gym prefix", async () => {
        const res = mockRes();
        await login(req({ username: "1024", password: "abcd234xyz" }), res);
        expect(res.status).toHaveBeenCalledWith(400);
    });
});

describe("staff issuing member portal access", () => {
    beforeEach(() => vi.restoreAllMocks());

    function staffReq(memberDoc, body = { send: false }) {
        return {
            params: { memberId: String(memberDoc._id) },
            body,
            user: { id: String(new mongoose.Types.ObjectId()), role: "Receptionist", tenantId: "t1", tenantSlug: "leap" },
            tenant: { name: "Leap", slug: "leap" },
            headers: {},
            get: () => undefined,
        };
    }

    it("stores only a hash, bumps the session version and returns the message to send by hand", async () => {
        const memberDoc = {
            _id: new mongoose.Types.ObjectId(),
            name: "Sara",
            memberId: 1024,
            status: "active",
            isMember: true,
            phones: "01001234567",
            userlog: [],
            save: vi.fn().mockResolvedValue(true),
        };
        vi.spyOn(Member, "findOne").mockResolvedValue(memberDoc);
        const existing = new MemberPortalAccount({ member: memberDoc._id, passwordHash: "old", tokenVersion: 2 });
        const save = vi.spyOn(existing, "save").mockResolvedValue(existing);
        vi.spyOn(MemberPortalAccount, "findOne").mockResolvedValue(existing);
        const audit = await import("../utils/audit");
        vi.spyOn(audit, "writeAudit").mockResolvedValue(undefined);

        const res = mockRes();
        const next = vi.fn();
        await issuePortalAccess(staffReq(memberDoc), res, next);

        expect(next).not.toHaveBeenCalled();
        const body = res.json.mock.calls[0][0];
        expect(body.username).toBe("leap.1024");
        expect(body.sent).toBe(false);
        const password = /Password: (\S+)/.exec(body.message)[1];
        expect(password).toHaveLength(10);

        expect(save).toHaveBeenCalled();
        expect(existing.passwordHash).not.toBe(password);
        expect(await bcrypt.compare(password, existing.passwordHash)).toBe(true);
        expect(existing.tokenVersion).toBe(3);
        expect(existing.mustChangePassword).toBe(true);
        expect(memberDoc.userlog).toHaveLength(1);
    });

    it("refuses guests and people without a member ID", async () => {
        const guest = { _id: new mongoose.Types.ObjectId(), status: "guest", isMember: false, systemId: 5 };
        vi.spyOn(Member, "findOne").mockResolvedValue(guest);
        const res = mockRes();
        await issuePortalAccess(staffReq(guest), res, vi.fn());
        expect(res.status).toHaveBeenCalledWith(400);
        expect(canHavePortal({ status: "active", isMember: true, memberId: null })).toBe(false);
    });
});

describe("member subscription states", () => {
    const now = new Date("2026-06-15T12:00:00Z");
    const base = { startDate: new Date("2026-06-01"), endDate: new Date("2026-07-01") };

    it("labels each package for the member", () => {
        expect(subscriptionState({ ...base }, now)).toBe("active");
        expect(subscriptionState({ ...base, startDate: new Date("2026-06-20") }, now)).toBe("upcoming");
        expect(subscriptionState({ ...base, endDate: new Date("2026-06-10") }, now)).toBe("expired");
        expect(subscriptionState({ ...base, refunded: true }, now)).toBe("refunded");
        expect(subscriptionState({ ...base, cancelled: true }, now)).toBe("cancelled");
        // Accounting review is internal: the package is usable while under review.
        expect(subscriptionState({ ...base, reviewStatus: "under_review" }, now)).toBe("active");
        expect(subscriptionState({ ...base, reviewStatus: "accepted" }, now)).toBe("active");
        expect(subscriptionState({
            ...base,
            packageSnapshot: { accessType: "sessions", sessionLimit: 8 },
            sessionsUsed: 8,
        }, now)).toBe("used_up");
    });
});

describe("member mobile app entitlement", () => {
    const tenantId = new mongoose.Types.ObjectId();
    const baseTenant = { _id: tenantId, slug: "leap", name: "Leap", status: "active", featureOverrides: { add: [], remove: [] } };
    const withMobile = { ...baseTenant, featureOverrides: { add: ["mobile_app"], remove: [] } };
    const member = { _id: new mongoose.Types.ObjectId(), name: "Sara", memberId: 1024, status: "active", isMember: true };
    let passwordHash;

    beforeAll(async () => {
        passwordHash = await bcrypt.hash("abcd234xyz", 4);
    });

    // Own username: the lockout test above leaves leap.1024 locked (the controller's
    // CJS copy of loginLockout is not the one this ESM test file resets).
    function stubLogin(tenant) {
        vi.restoreAllMocks();
        resetLoginLockoutState();
        vi.spyOn(Tenant, "findOne").mockImplementation((q) => chain(q.slug === "leap" ? tenant : null));
        vi.spyOn(Member, "findOne").mockImplementation(() => chain(member));
        vi.spyOn(MemberPortalAccount, "findOne").mockImplementation(() =>
            chain({ _id: "acc1", member: member._id, passwordHash, tokenVersion: 0, mustChangePassword: false })
        );
        vi.spyOn(MemberPortalAccount, "updateOne").mockImplementation(() => chain({}));
    }

    const mobileReq = (body) => ({
        body,
        headers: { "x-forma-client": "mobile" },
        get: (name) => (String(name).toLowerCase() === "x-forma-client" ? "mobile" : undefined),
    });

    it("refuses the app when the gym does not have mobile_app, after checking the password", async () => {
        stubLogin(baseTenant);
        const res = mockRes();
        await login(mobileReq({ username: "leap.2048", password: "abcd234xyz" }), res);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json.mock.calls[0][0].code).toBe("MOBILE_APP_NOT_ENABLED");
        expect(res.cookie).not.toHaveBeenCalled();

        // A wrong password still gets the generic answer, so the gate reveals nothing.
        const res2 = mockRes();
        await login(mobileReq({ username: "leap.2048", password: "wrong" }), res2);
        expect(res2.status).toHaveBeenCalledWith(401);
    });

    it("signs the app in with a bearer token and the gym palette when mobile_app is on", async () => {
        stubLogin({ ...withMobile, settings: { branding: { displayName: "Leap Gym", palette: { primary: "#AA0000" } } } });
        const res = mockRes();
        await login(mobileReq({ username: "leap.2048", password: "abcd234xyz" }), res);
        expect(res.status).not.toHaveBeenCalled();
        const body = res.json.mock.calls[0][0];
        expect(typeof body.token).toBe("string");
        expect(body.gym).toMatchObject({ name: "Leap Gym", slug: "leap", palette: { primary: "#AA0000" } });
        expect(res.cookie).not.toHaveBeenCalled();
    });

    it("keeps the web portal open for gyms without the app", async () => {
        stubLogin(baseTenant);
        const res = mockRes();
        await login({ body: { username: "leap.2048", password: "abcd234xyz" }, headers: {}, get: () => undefined }, res);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.cookie).toHaveBeenCalled();
    });

    it("ends open app sessions once the gym loses mobile_app", async () => {
        const token = signMemberToken({ tokenVersion: 0 }, member, baseTenant);
        vi.restoreAllMocks();
        vi.spyOn(Tenant, "findById").mockReturnValue(chain(baseTenant));
        vi.spyOn(MemberPortalAccount, "findOne").mockReturnValue(chain({ _id: "a1", tokenVersion: 0 }));
        vi.spyOn(Member, "findById").mockReturnValue(chain(member));
        const req = {
            headers: { authorization: `Bearer ${token}`, "x-forma-client": "mobile" },
            cookies: {},
        };
        const res = mockRes();
        const next = vi.fn();
        await protectMember(req, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json.mock.calls[0][0].code).toBe("MOBILE_APP_NOT_ENABLED");
    });

    it("lets app requests through when the gym has mobile_app", async () => {
        const token = signMemberToken({ tokenVersion: 0 }, member, withMobile);
        vi.restoreAllMocks();
        vi.spyOn(Tenant, "findById").mockReturnValue(chain(withMobile));
        vi.spyOn(MemberPortalAccount, "findOne").mockReturnValue(chain({ _id: "a1", tokenVersion: 0 }));
        vi.spyOn(Member, "findById").mockReturnValue(chain(member));
        const req = {
            headers: { authorization: `Bearer ${token}`, "x-forma-client": "mobile" },
            cookies: {},
        };
        const res = mockRes();
        const next = vi.fn();
        await protectMember(req, res, next);
        expect(next).toHaveBeenCalled();
        expect(req.memberAuth.mobile).toBe(true);
        expect(req.memberAuth.viewer).toBe("member");
        expect(req.memberAppConfig.modules).toEqual({ catalog: false, booking: false, purchases: false, requests: false, coaching: false, training: false, pictures: false });
        vi.restoreAllMocks();
    });
});

describe("member deletes their own app account", () => {
    let passwordHash;
    beforeAll(async () => {
        passwordHash = await bcrypt.hash("gym2026pass", 4);
    });

    function deleteReq(body) {
        return {
            body,
            headers: {},
            get: () => undefined,
            memberAuth: { memberId: "m1", accountId: "acc1", tenantSlug: "leap" },
        };
    }

    it("needs the right password and removes nothing otherwise", async () => {
        const { deleteAccount } = await import("../controllers/memberPortalController");
        const MemberDevice = (await import("../models/MemberDevice")).default;
        const memberId = new mongoose.Types.ObjectId();
        vi.spyOn(MemberPortalAccount, "findById").mockResolvedValue({ _id: "acc1", member: memberId, passwordHash });
        const delAccount = vi.spyOn(MemberPortalAccount, "deleteOne").mockResolvedValue({ deletedCount: 1 });
        const delDevices = vi.spyOn(MemberDevice, "deleteMany").mockResolvedValue({ deletedCount: 2 });
        const MemberNews = (await import("../models/MemberNews")).default;
        const delNews = vi.spyOn(MemberNews, "deleteMany").mockResolvedValue({ deletedCount: 3 });
        const DailyHealth = (await import("../models/DailyHealth")).default;
        const delHealth = vi.spyOn(DailyHealth, "deleteMany").mockResolvedValue({ deletedCount: 30 });
        const clearPhoto = vi.spyOn(Member, "findOneAndUpdate").mockReturnValue(chain({ appPhoto: null }));

        const missing = mockRes();
        await deleteAccount(deleteReq({}), missing);
        expect(missing.status).toHaveBeenCalledWith(400);

        const wrong = mockRes();
        await deleteAccount(deleteReq({ password: "nope1234" }), wrong);
        expect(wrong.status).toHaveBeenCalledWith(400);
        expect(wrong.json.mock.calls[0][0].code).toBe("AUTH_INVALID_CREDENTIALS");
        expect(delAccount).not.toHaveBeenCalled();
        expect(delDevices).not.toHaveBeenCalled();
        expect(delNews).not.toHaveBeenCalled();
        expect(delHealth).not.toHaveBeenCalled();

        const ok = mockRes();
        await deleteAccount(deleteReq({ password: "gym2026pass" }), ok);
        expect(ok.status).not.toHaveBeenCalled();
        expect(ok.json).toHaveBeenCalledWith({ message: "Account deleted" });
        expect(delDevices).toHaveBeenCalledWith({ member: memberId });
        expect(delNews).toHaveBeenCalledWith({ member: memberId });
        expect(delHealth).toHaveBeenCalledWith({ memberId });
        expect(delAccount).toHaveBeenCalledWith({ _id: "acc1" });
        expect(clearPhoto).toHaveBeenCalledWith({ _id: memberId }, { $set: { appPhoto: null } }, { new: false });
        vi.restoreAllMocks();
    });
});
