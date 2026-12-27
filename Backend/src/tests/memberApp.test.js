import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import Tenant from "../models/Tenant";
import Member from "../models/Member";
import MemberPortalAccount from "../models/MemberPortalAccount";
import {
    parsePortalUsername,
    guestPortalUsername,
    portalUsernameFor,
    isFullMember,
    signMemberToken,
    portalAccessMessage,
} from "../utils/memberPortal";
import {
    resolveMemberAppConfig,
    memberAppEntitlements,
    unentitledSwitches,
} from "../services/memberApp/config";
import { protectMember, requireMemberAppModule, requireFullMember, requireMobileClient } from "../middleware/memberAuth";
import { login, canHavePortal } from "../controllers/memberPortalController";
import { updateMemberAppSettings } from "../controllers/memberAppSettingsController";
import { memberAppSettingsSchema } from "../validation/schemas";
import { resetLoginLockoutState } from "../middleware/loginLockout";
import * as auditModule from "../utils/audit";
import { FEATURE_BY_KEY } from "../config/featureRegistry";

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

const ALL_APP_KEYS = ["mobile_app", "app_catalog", "app_booking", "app_purchases", "app_requests"];

function tenantWith({ features = [], memberApp } = {}) {
    return {
        _id: new mongoose.Types.ObjectId(),
        slug: "leap",
        name: "Leap",
        status: "active",
        featureOverrides: { add: features, remove: [] },
        settings: memberApp ? { memberApp } : {},
    };
}

beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
});

describe("member app feature keys", () => {
    it("registers every module and payment mode key, off by default, in the Member App group", () => {
        for (const key of ["app_catalog", "app_booking", "app_purchases", "app_requests", "app_pictures", "app_pay_at_gym", "app_pay_instapay", "app_pay_online"]) {
            const meta = FEATURE_BY_KEY.get(key);
            expect(meta, key).toBeTruthy();
            expect(meta.moduleGroup).toBe("member_app");
            expect(meta.backfill).toBeNull();
        }
    });
});

describe("guest usernames", () => {
    it("builds and parses slug.g<systemId>", () => {
        expect(guestPortalUsername("Leap", 512)).toBe("leap.g512");
        expect(parsePortalUsername("LEAP.G512")).toEqual({ slug: "leap", kind: "guest", systemId: 512, username: "leap.g512" });
        expect(parsePortalUsername("leap.512")).toMatchObject({ kind: "member", memberId: 512 });
        for (const bad of ["leap.g", "leap.gg5", "leap.x5", "leap.5g"]) {
            expect(parsePortalUsername(bad), bad).toBeNull();
        }
    });

    it("calls it a guest account in the WhatsApp text", () => {
        expect(portalAccessMessage({ memberName: "Omar", gymName: "Leap", username: "leap.g512", password: "x", guest: true }))
            .toContain("your Leap guest account is ready");
        expect(portalAccessMessage({ memberName: "Sara", gymName: "Leap", username: "leap.1", password: "x" }))
            .toContain("your Leap member account is ready");
    });

    it("uses the member username once a guest has a member ID", () => {
        const guest = { status: "guest", isMember: false, systemId: 512 };
        const member = { status: "active", isMember: true, systemId: 512, memberId: 1024 };
        expect(isFullMember(guest)).toBe(false);
        expect(isFullMember(member)).toBe(true);
        expect(portalUsernameFor("leap", guest)).toBe("leap.g512");
        expect(portalUsernameFor("leap", member)).toBe("leap.1024");
    });

    it("lets staff give guests an account only while the gym allows guests", () => {
        const guest = { status: "guest", isMember: false, systemId: 512 };
        expect(canHavePortal(guest, tenantWith())).toBe(false);
        expect(canHavePortal(guest, tenantWith({ memberApp: { guests: { enabled: true } } }))).toBe(true);
        expect(canHavePortal({ status: "guest", isMember: false }, tenantWith({ memberApp: { guests: { enabled: true } } }))).toBe(false);
        expect(canHavePortal({ status: "active", isMember: true, memberId: 3 }, tenantWith())).toBe(true);
    });
});

describe("resolveMemberAppConfig", () => {
    it("gives share pictures only to a gym that was granted them and switched them on", () => {
        const pictures = (features, on) => resolveMemberAppConfig(tenantWith({ features, memberApp: { modules: { pictures: on } } })).modules.pictures;
        expect([pictures([], true), pictures(["app_pictures"], false), pictures(["app_pictures"], true)]).toEqual([false, false, true]);
        expect(unentitledSwitches({ pictures: true }, memberAppEntitlements(tenantWith()))).toEqual(["app_pictures"]);
        expect(memberAppSettingsSchema.safeParse({ modules: { pictures: true } }).success).toBe(true);
    });

    it("needs both the Forma grant and the owner switch", () => {
        const switchedOn = { modules: { catalog: true, booking: true, requests: true } };
        // Owner switched on, not granted → off
        expect(resolveMemberAppConfig(tenantWith({ memberApp: switchedOn })).modules)
            .toEqual({ catalog: false, booking: false, purchases: false, requests: false, coaching: false, training: false, pictures: false });
        // Granted, not switched on → off
        expect(resolveMemberAppConfig(tenantWith({ features: ALL_APP_KEYS })).modules)
            .toEqual({ catalog: false, booking: false, purchases: false, requests: false, coaching: false, training: false, pictures: false });
        // Both → on
        expect(resolveMemberAppConfig(tenantWith({ features: ALL_APP_KEYS, memberApp: switchedOn })).modules)
            .toEqual({ catalog: true, booking: true, purchases: false, requests: true, coaching: false, training: false, pictures: false });
    });

    it("turns My training parts on by default, and the PT preview only with PT", () => {
        const on = (features, training) => resolveMemberAppConfig(tenantWith({ features, memberApp: { modules: { training: true }, training } })).training;
        expect(on([])).toBeNull();
        expect(on(["app_training"])).toEqual({ records: true, measurements: true, insights: true, ptPreview: false, ownCoachOnly: false });
        expect(on(["app_training", "pt_tracking"], { insights: false })).toEqual({ records: true, measurements: true, insights: false, ptPreview: true, ownCoachOnly: false });
        expect(on(["app_training", "pt_tracking"], { ownCoachOnly: true }).ownCoachOnly).toBe(true);
    });

    it("shows Home's progress card unless the gym turned it off", () => {
        expect(resolveMemberAppConfig(tenantWith({ features: ALL_APP_KEYS })).progress).toBe(true);
        expect(resolveMemberAppConfig(tenantWith({ features: ALL_APP_KEYS, memberApp: { home: { showProgress: true } } })).progress).toBe(true);
        expect(resolveMemberAppConfig(tenantWith({ features: ALL_APP_KEYS, memberApp: { home: { showProgress: false } } })).progress).toBe(false);
    });

    it("offers the next class on Home unless the gym turned it off", () => {
        const offer = (home) => resolveMemberAppConfig(tenantWith({ features: ALL_APP_KEYS, memberApp: { home } })).classOffer;
        expect([offer(undefined), offer({ showProgress: false }), offer({ showClassOffer: true }), offer({ showClassOffer: false })])
            .toEqual([true, true, true, false]);
    });

    it("never offers purchases without a payment mode", () => {
        const cfg = resolveMemberAppConfig(tenantWith({
            features: [...ALL_APP_KEYS, "app_pay_at_gym"],
            memberApp: { modules: { purchases: true } },
        }));
        expect(cfg.paymentModes).toEqual([]);
        expect(cfg.modules.purchases).toBe(false);
    });

    it("reports the viewer and safe defaults", () => {
        const cfg = resolveMemberAppConfig(tenantWith(), { viewer: "guest" });
        expect(cfg.viewer).toBe("guest");
        // Without a populated TenantType, behavior defaults to no drop-ins and no class schedule.
        expect(cfg.catalog).toEqual({ showPrices: true, contactWhatsapp: null, hasSchedule: false, hasDropIns: false });
        expect(cfg.booking).toEqual({ windowDays: 7, cancelCutoffHours: 2, maxActiveBookings: 3, ptCancelCutoffHours: 12, ptPriorityDays: 2 });
        expect(cfg.guestsEnabled).toBe(false);
    });

    it("lists what the owner may not switch on", () => {
        const ent = memberAppEntitlements(tenantWith({ features: ["app_catalog"] }));
        expect(unentitledSwitches({ catalog: true, booking: true, requests: false }, ent)).toEqual(["app_booking"]);
        expect(unentitledSwitches({ booking: false }, ent)).toEqual([]);
    });
});

describe("member route guards", () => {
    it("requireMemberAppModule refuses modules that are off", () => {
        const guard = requireMemberAppModule("catalog");
        const res = mockRes();
        const next = vi.fn();
        guard({ memberAppConfig: { modules: { catalog: false } } }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json.mock.calls[0][0].code).toBe("APP_MODULE_DISABLED");

        const next2 = vi.fn();
        guard({ memberAppConfig: { modules: { catalog: true } } }, mockRes(), next2);
        expect(next2).toHaveBeenCalled();
    });

    it("requireMobileClient keeps app modules out of the web portal", () => {
        const res = mockRes();
        const next = vi.fn();
        requireMobileClient({ memberAuth: { mobile: false, viewer: "member" } }, res, next);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json.mock.calls[0][0].code).toBe("APP_ONLY");
        expect(next).not.toHaveBeenCalled();

        const next2 = vi.fn();
        requireMobileClient({ memberAuth: { mobile: true } }, mockRes(), next2);
        expect(next2).toHaveBeenCalled();
    });

    it("requireFullMember keeps guests out", () => {
        const res = mockRes();
        const next = vi.fn();
        requireFullMember({ memberAuth: { viewer: "guest" } }, res, next);
        expect(res.json.mock.calls[0][0].code).toBe("MEMBERS_ONLY");
        expect(next).not.toHaveBeenCalled();
    });
});

describe("guest sessions", () => {
    const guest = { _id: new mongoose.Types.ObjectId(), name: "Omar", systemId: 512, status: "guest", isMember: false };
    let passwordHash;

    beforeAll(async () => {
        passwordHash = await bcrypt.hash("abcd234xyz", 4);
    });

    beforeEach(() => {
        vi.restoreAllMocks();
        resetLoginLockoutState();
    });

    function stubLogin(tenant) {
        vi.spyOn(Tenant, "findOne").mockImplementation((q) => chain(q.slug === "leap" ? tenant : null));
        vi.spyOn(Member, "findOne").mockImplementation((q) => chain(q.systemId === 512 ? guest : null));
        vi.spyOn(MemberPortalAccount, "findOne").mockImplementation(() =>
            chain({ _id: "acc1", member: guest._id, passwordHash, tokenVersion: 0, mustChangePassword: true })
        );
        vi.spyOn(MemberPortalAccount, "updateOne").mockImplementation(() => chain({}));
    }

    const webReq = (body) => ({ body, headers: {}, get: () => undefined });

    it("signs a guest in with slug.g<systemId> when the gym allows guests", async () => {
        stubLogin(tenantWith({ memberApp: { guests: { enabled: true } } }));
        const res = mockRes();
        await login(webReq({ username: "leap.g512", password: "abcd234xyz" }), res);
        expect(res.status).not.toHaveBeenCalled();
        const body = res.json.mock.calls[0][0];
        expect(body.member).toMatchObject({ username: "leap.g512", viewer: "guest", systemId: 512, memberId: null });
        expect(body.appConfig.viewer).toBe("guest");
        expect(Member.findOne).toHaveBeenCalledWith({ systemId: 512 });
    });

    it("refuses guest sign-in with the generic answer when guests are off", async () => {
        stubLogin(tenantWith());
        const res = mockRes();
        await login(webReq({ username: "leap.g512", password: "abcd234xyz" }), res);
        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json.mock.calls[0][0].code).toBe("AUTH_INVALID_CREDENTIALS");
    });

    it("ends open guest sessions once the gym turns guests off", async () => {
        const tenant = tenantWith();
        const token = signMemberToken({ tokenVersion: 0 }, guest, tenant);
        vi.spyOn(Tenant, "findById").mockReturnValue(chain(tenant));
        vi.spyOn(MemberPortalAccount, "findOne").mockReturnValue(chain({ _id: "a1", tokenVersion: 0 }));
        vi.spyOn(Member, "findById").mockReturnValue(chain(guest));
        const res = mockRes();
        const next = vi.fn();
        await protectMember({ headers: { authorization: `Bearer ${token}` }, cookies: {} }, res, next);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json.mock.calls[0][0].code).toBe("GUEST_ACCESS_DISABLED");
    });

    it("lets a guest session through as viewer guest when allowed", async () => {
        const tenant = tenantWith({ memberApp: { guests: { enabled: true } } });
        const token = signMemberToken({ tokenVersion: 0 }, guest, tenant);
        vi.spyOn(Tenant, "findById").mockReturnValue(chain(tenant));
        vi.spyOn(MemberPortalAccount, "findOne").mockReturnValue(chain({ _id: "a1", tokenVersion: 0 }));
        vi.spyOn(Member, "findById").mockReturnValue(chain(guest));
        const req = { headers: { authorization: `Bearer ${token}` }, cookies: {} };
        const next = vi.fn();
        await protectMember(req, mockRes(), next);
        expect(next).toHaveBeenCalled();
        expect(req.memberAuth.viewer).toBe("guest");
        expect(req.memberAppConfig.viewer).toBe("guest");
    });
});

describe("owner member app settings", () => {
    beforeEach(() => vi.restoreAllMocks());

    function tenantDoc(features) {
        const doc = tenantWith({ features, memberApp: { modules: { catalog: false } } });
        doc.markModified = vi.fn();
        doc.save = vi.fn(() => Promise.resolve(doc));
        return doc;
    }

    function stubTenant(doc) {
        vi.spyOn(Tenant, "findById").mockReturnValue({
            populate: () => Promise.resolve(doc),
        });
        vi.spyOn(Tenant, "updateOne").mockImplementation(() => ({ exec: () => doc.save() }));
        vi.spyOn(auditModule, "writeAudit").mockResolvedValue(undefined);
    }

    const req = (body) => ({ body, user: { id: "u1", role: "Owner", tenantId: "t1" } });

    it("refuses switching on a module Forma did not grant", async () => {
        const doc = tenantDoc(["mobile_app"]);
        stubTenant(doc);
        const res = mockRes();
        await updateMemberAppSettings(req({ modules: { booking: true } }), res, vi.fn());
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json.mock.calls[0][0]).toMatchObject({ code: "FEATURE_NOT_IN_PLAN", features: ["app_booking"] });
        expect(doc.save).not.toHaveBeenCalled();
    });

    it("saves granted switches and returns the effective config", async () => {
        const doc = tenantDoc(["mobile_app", "app_catalog"]);
        stubTenant(doc);
        const res = mockRes();
        await updateMemberAppSettings(req({ modules: { catalog: true }, guests: { enabled: true } }), res, vi.fn());
        expect(res.status).not.toHaveBeenCalled();
        expect(doc.save).toHaveBeenCalled();
        const body = res.json.mock.calls[0][0];
        expect(body.settings.modules.catalog).toBe(true);
        expect(body.settings.guests.enabled).toBe(true);
        expect(body.effective.modules.catalog).toBe(true);
        expect(body.entitlements.modules).toMatchObject({ catalog: true, booking: false });
    });

    it("validates the body strictly", () => {
        expect(memberAppSettingsSchema.safeParse({ modules: { catalog: true } }).success).toBe(true);
        expect(memberAppSettingsSchema.safeParse({ modules: { payroll: true } }).success).toBe(false);
        expect(memberAppSettingsSchema.safeParse({ booking: { windowDays: 0 } }).success).toBe(false);
        expect(memberAppSettingsSchema.safeParse({ catalog: { contactWhatsapp: "<script>" } }).success).toBe(false);
    });
});
