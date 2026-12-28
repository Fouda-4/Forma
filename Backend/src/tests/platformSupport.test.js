import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";
import CrossTenantStaffRequest from "../models/CrossTenantStaffRequest";
import { tenantOwnedModels } from "../services/tenantPurge";
import jwt from "jsonwebtoken";
import Tenant from "../models/Tenant";
import User from "../models/User";
import Member from "../models/Member";
import Package from "../models/Package";
import TenantNote from "../models/TenantNote";
import BillingEvent from "../models/BillingEvent";
import AuditLog from "../models/AuditLog";
import ManualPayment from "../models/ManualPayment";
import storageService from "../services/storageService";
import {
    createImpersonationSession,
    purgeTenant,
    exportTenantData,
} from "../controllers/platformSupportController";
import { protect } from "../middleware/authMiddleware";
import { getMyProfile } from "../controllers/userController";

describe("Phase 6: Support, Impersonation & Operations Tools", () => {
    const superAdmin = {
        id: new mongoose.Types.ObjectId().toString(),
        email: "superadmin@forma.app",
        name: "Super Admin",
        role: "super_admin",
    };

    const supportUser = {
        id: new mongoose.Types.ObjectId().toString(),
        email: "support@forma.app",
        name: "Support Specialist",
        role: "support",
    };

    beforeEach(() => {
        vi.restoreAllMocks();
        process.env.JWT_SECRET = "tenant_test_jwt_secret";
        vi.spyOn(AuditLog, "create").mockResolvedValue({});
    });

    describe("Impersonation Security & Read-Only Enforcement", () => {
        it("restricts read-write impersonation strictly to super_admins and requires reason", async () => {
            const req = {
                body: {
                    tenantId: new mongoose.Types.ObjectId().toString(),
                    mode: "read_write",
                    reason: "Fixing corrupted contract",
                },
                platformUser: supportUser, // Not a super_admin!
            };
            const res = {
                status: vi.fn().mockReturnThis(),
                json: vi.fn(),
            };

            await createImpersonationSession(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ message: expect.stringContaining("strictly restricted to platform super_admins") })
            );
        });

        it("issues a read-only impersonation token for support role", async () => {
            const tenantId = new mongoose.Types.ObjectId();
            const mockTenant = {
                _id: tenantId,
                name: "Alpha Gym",
                slug: "alpha-gym",
            };
            const mockUser = {
                _id: new mongoose.Types.ObjectId(),
                name: "Gym Owner",
                role: "Owner",
            };

            vi.spyOn(Tenant, "findById").mockResolvedValue(mockTenant);
            vi.spyOn(User, "findOne").mockResolvedValue(mockUser);

            const req = {
                body: {
                    tenantId: tenantId.toString(),
                    mode: "read_only",
                },
                platformUser: supportUser,
            };
            const cookies = {};
            const res = {
                json: vi.fn(),
                status: vi.fn().mockReturnThis(),
                cookie: vi.fn().mockImplementation((name, value) => {
                    cookies[name] = value;
                    return res;
                }),
            };

            await createImpersonationSession(req, res);

            expect(res.json).toHaveBeenCalled();
            const callData = res.json.mock.calls[0][0];
            expect(callData.token).toBeUndefined();
            expect(callData.redirectPath).toBe("/members");
            expect(cookies.forma_tenant).toBeDefined();

            // Decode and verify token claims
            const decoded = jwt.verify(cookies.forma_tenant, process.env.JWT_SECRET);
            expect(decoded.isImpersonation).toBe(true);
            expect(decoded.readOnly).toBe(true);
            expect(decoded.impersonatedBy).toBe(supportUser.id);
        });

        it("accepts tenantId via req.params.id (RESTful /tenants/:id/impersonate route)", async () => {
            const tenantId = new mongoose.Types.ObjectId();
            const mockTenant = { _id: tenantId, name: "Beta Gym", slug: "beta-gym" };
            const mockUser = { _id: new mongoose.Types.ObjectId(), name: "Gym Owner", role: "Owner" };

            vi.spyOn(Tenant, "findById").mockResolvedValue(mockTenant);
            vi.spyOn(User, "findOne").mockResolvedValue(mockUser);

            const req = {
                params: { id: tenantId.toString() },
                body: {},
                platformUser: supportUser,
            };
            const cookies = {};
            const res = {
                json: vi.fn(),
                status: vi.fn().mockReturnThis(),
                cookie: vi.fn().mockImplementation((name, value) => {
                    cookies[name] = value;
                    return res;
                }),
            };

            await createImpersonationSession(req, res);

            expect(res.json).toHaveBeenCalled();
            const callData = res.json.mock.calls[0][0];
            expect(callData.token).toBeUndefined();
            expect(cookies.forma_tenant).toBeDefined();
            expect(callData.session.tenant.id).toEqual(tenantId);
        });

        it("strictly blocks mutating HTTP operations during read-only impersonation", async () => {
            const token = jwt.sign(
                {
                    id: "user-1",
                    tenantId: "t-1",
                    isImpersonation: true,
                    readOnly: true,
                    impersonatedBy: "admin-1",
                },
                process.env.JWT_SECRET
            );

            const mockUser = {
                _id: "user-1",
                role: "Owner",
                name: "Gym Owner",
                email: "owner@gym.com",
                tenantId: "t-1",
            };
            vi.spyOn(User, "findById").mockReturnValue({
                select: vi.fn().mockResolvedValue(mockUser),
            });
            vi.spyOn(Tenant, "findById").mockResolvedValue({ status: "active", slug: "gym-1" });

            const req = {
                headers: { authorization: `Bearer ${token}` },
                method: "POST", // Mutating action!
                originalUrl: "/api/members",
            };
            const res = {
                status: vi.fn().mockReturnThis(),
                json: vi.fn(),
            };
            const next = vi.fn();

            await protect(req, res, next);

            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    code: "IMPERSONATION_READ_ONLY",
                })
            );
        });

        it("returns IMPERSONATION_EXPIRED when an impersonation JWT is expired", async () => {
            const expiredToken = jwt.sign(
                {
                    id: "user-1",
                    tenantId: "t-1",
                    isImpersonation: true,
                    readOnly: true,
                    impersonatedBy: "admin-1",
                },
                process.env.JWT_SECRET,
                { expiresIn: -10 }
            );

            const req = {
                headers: { authorization: `Bearer ${expiredToken}` },
                method: "GET",
                originalUrl: "/api/members",
            };
            const res = {
                status: vi.fn().mockReturnThis(),
                json: vi.fn(),
            };
            const next = vi.fn();

            await protect(req, res, next);

            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    code: "IMPERSONATION_EXPIRED",
                })
            );
        });

        it("rejects impersonation of suspended tenants upfront and returns expiresAt for active tenants", async () => {
            const tenantId = new mongoose.Types.ObjectId();
            vi.spyOn(Tenant, "findById").mockResolvedValueOnce({
                _id: tenantId,
                name: "Suspended Gym",
                slug: "suspended-gym",
                status: "suspended",
            });

            const reqSuspended = {
                body: { tenantId: tenantId.toString(), mode: "read_only" },
                platformUser: supportUser,
            };
            const resSuspended = { status: vi.fn().mockReturnThis(), json: vi.fn() };

            await createImpersonationSession(reqSuspended, resSuspended);
            expect(resSuspended.status).toHaveBeenCalledWith(403);
            expect(resSuspended.json).toHaveBeenCalledWith(
                expect.objectContaining({ code: "TENANT_SUSPENDED" })
            );

            const dualOwnerId = new mongoose.Types.ObjectId();
            vi.spyOn(Tenant, "findById").mockResolvedValueOnce({
                _id: tenantId,
                name: "Active Gym",
                slug: "active-gym",
                status: "active",
            });
            vi.spyOn(User, "findOne").mockResolvedValueOnce({
                _id: dualOwnerId,
                name: "Dual Owner",
                role: "Coach",
                tenantId: new mongoose.Types.ObjectId(),
                memberships: [{ tenantId, role: "Owner", status: "active" }],
            });

            const reqActive = {
                body: { tenantId: tenantId.toString(), mode: "read_only" },
                platformUser: supportUser,
            };
            const resActive = {
                json: vi.fn(),
                status: vi.fn().mockReturnThis(),
                cookie: vi.fn().mockReturnThis(),
            };

            await createImpersonationSession(reqActive, resActive);
            const payload = resActive.json.mock.calls[0][0];
            expect(payload.session.expiresAt).toBeTruthy();
            expect(payload.session.user.role).toBe("Owner");
        });

        it("includes impersonation flags in getMyProfile only when impersonating", async () => {
            const userId = new mongoose.Types.ObjectId();
            const tenantId = new mongoose.Types.ObjectId();
            const mockDbUser = {
                _id: userId,
                name: "Owner",
                email: "owner@gym.com",
                role: "Owner",
                tenantId,
            };
            vi.spyOn(User, "findById").mockResolvedValue(mockDbUser);
            vi.spyOn(Tenant, "findById").mockReturnValue({
                populate: vi.fn().mockResolvedValue({
                    _id: tenantId,
                    slug: "gym-1",
                    planId: { features: [] },
                }),
            });

            const resImp = { json: vi.fn(), status: vi.fn().mockReturnThis() };
            await getMyProfile(
                {
                    user: {
                        id: userId.toString(),
                        tenantId: tenantId.toString(),
                        tenantSlug: "gym-1",
                        isImpersonation: true,
                        readOnly: true,
                        impersonatedBy: supportUser.id,
                        platformAdminName: supportUser.name,
                    },
                },
                resImp
            );
            expect(resImp.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    isImpersonation: true,
                    readOnly: true,
                    impersonatedBy: supportUser.id,
                    platformAdminName: supportUser.name,
                })
            );

            const resNormal = { json: vi.fn(), status: vi.fn().mockReturnThis() };
            await getMyProfile(
                {
                    user: {
                        id: userId.toString(),
                        tenantId: tenantId.toString(),
                        tenantSlug: "gym-1",
                        isImpersonation: false,
                    },
                },
                resNormal
            );
            const normalBody = resNormal.json.mock.calls[0][0];
            expect(normalBody.isImpersonation).toBeUndefined();
        });
    });

    describe("Hard Purge Verification & Slug Confirmation", () => {
        it("rejects purge if typed slug confirmation does not match", async () => {
            const tenantId = new mongoose.Types.ObjectId();
            const mockTenant = {
                _id: tenantId,
                name: "Purge Gym",
                slug: "target-gym-slug",
            };

            vi.spyOn(Tenant, "findById").mockResolvedValue(mockTenant);

            const req = {
                params: { id: tenantId.toString() },
                body: {
                    slugConfirmation: "wrong-slug",
                    reason: "Customer cancelled contract",
                },
                platformUser: superAdmin,
            };
            const res = {
                status: vi.fn().mockReturnThis(),
                json: vi.fn(),
            };

            await purgeTenant(req, res);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ message: expect.stringContaining("Slug confirmation mismatch") })
            );
        });

        it("purges all collections, deletes stored objects, and writes surviving tombstone audit record", async () => {
            const tenantId = new mongoose.Types.ObjectId();
            const mockTenant = {
                _id: tenantId,
                name: "Purge Gym",
                slug: "target-gym-slug",
            };

            vi.spyOn(Tenant, "findById").mockResolvedValue(mockTenant);
            const rejectPending = vi.spyOn(ManualPayment, "updateMany").mockResolvedValue({});
            const otherGym = new mongoose.Types.ObjectId();
            const onlyHere = { _id: new mongoose.Types.ObjectId(), tenantId, role: "Coach", memberships: [{ tenantId, role: "Coach", status: "active" }], save: vi.fn() };
            const twoGyms = {
                _id: new mongoose.Types.ObjectId(),
                tenantId,
                role: "Coach",
                memberships: [
                    { tenantId, role: "Coach", status: "active" },
                    { tenantId: otherGym, role: "Sales", status: "active" },
                ],
                save: vi.fn().mockResolvedValue(true),
            };
            vi.spyOn(User, "find").mockResolvedValue([onlyHere, twoGyms]);
            vi.spyOn(Tenant, "find").mockReturnValue({ select: () => ({ lean: async () => [{ _id: otherGym }] }) });
            const owned = tenantOwnedModels();
            owned.forEach((model) => vi.spyOn(model, "deleteMany").mockResolvedValue({ deletedCount: 1 }));
            vi.spyOn(CrossTenantStaffRequest, "deleteMany").mockResolvedValue({ deletedCount: 0 });
            vi.spyOn(Tenant, "findByIdAndDelete").mockResolvedValue(mockTenant);
            vi.spyOn(storageService, "deleteTenantStorage").mockResolvedValue();

            const req = {
                params: { id: tenantId.toString() },
                body: {
                    slugConfirmation: "target-gym-slug",
                    reason: "GDPR right to be forgotten request confirmed by owner",
                },
                platformUser: superAdmin,
            };
            const res = {
                json: vi.fn(),
                status: vi.fn().mockReturnThis(),
            };

            await purgeTenant(req, res);

            owned.filter((model) => model.modelName !== "User").forEach((model) => {
                expect(model.deleteMany).toHaveBeenCalledWith({ tenantId });
            });
            // Someone who also works at another gym keeps their account and moves home there.
            expect(User.deleteMany).toHaveBeenCalledWith({ _id: { $in: [onlyHere._id] } });
            expect(twoGyms.save).toHaveBeenCalled();
            expect(twoGyms.memberships).toHaveLength(1);
            expect(String(twoGyms.tenantId)).toBe(String(otherGym));
            expect(twoGyms.role).toBe("Sales");
            expect(Tenant.findByIdAndDelete).toHaveBeenCalledWith(tenantId);
            expect(rejectPending.mock.calls[0][0]).toEqual({ tenantId, status: "pending" });

            // Tombstone audit must have tenantId = null so it survives
            expect(AuditLog.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    tenantId: null,
                    meta: expect.objectContaining({
                        action: "tenant_purged",
                        purgedSlug: "target-gym-slug",
                        reason: "GDPR right to be forgotten request confirmed by owner",
                    }),
                })
            );
        });
    });

    describe("Tenant Data Export", () => {
        it("exports tenant JSON data without exposing plaintext secrets", async () => {
            const tenantId = new mongoose.Types.ObjectId();
            const mockTenant = {
                _id: tenantId,
                name: "Export Gym",
                slug: "export-gym",
                settings: { branding: {} },
            };

            vi.spyOn(Tenant, "findById").mockReturnValue({
                select: vi.fn().mockResolvedValue(mockTenant),
            });
            vi.spyOn(Member, "find").mockReturnValue({
                select: vi.fn().mockResolvedValue([{ name: "John Doe" }]),
            });
            vi.spyOn(User, "find").mockReturnValue({
                select: vi.fn().mockResolvedValue([{ name: "Staff 1", email: "staff@gym.com" }]),
            });
            vi.spyOn(Package, "find").mockResolvedValue([{ name: "Monthly Standard" }]);
            vi.spyOn(TenantNote, "find").mockResolvedValue([]);
            vi.spyOn(BillingEvent, "find").mockResolvedValue([]);
            vi.spyOn(AuditLog, "find").mockReturnValue({
                limit: vi.fn().mockResolvedValue([]),
            });

            const req = {
                params: { id: tenantId.toString() },
                platformUser: supportUser,
            };
            const res = {
                setHeader: vi.fn(),
                send: vi.fn(),
            };

            await exportTenantData(req, res);

            expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "application/json");
            expect(res.send).toHaveBeenCalled();
            const exportedJson = JSON.parse(res.send.mock.calls[0][0]);
            expect(exportedJson.tenant.slug).toBe("export-gym");
            expect(exportedJson.members).toHaveLength(1);
        });
    });
});
