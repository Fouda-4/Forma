const jwt = require("jsonwebtoken");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const Member = require("../models/Member");
const Package = require("../models/Package");
const AuditLog = require("../models/AuditLog");
const BillingEvent = require("../models/BillingEvent");
const TenantNote = require("../models/TenantNote");
const CrossTenantStaffRequest = require("../models/CrossTenantStaffRequest");
const Announcement = require("../models/Announcement");
const ManualPayment = require("../models/ManualPayment");
const storageService = require("../services/storageService");
const { runAsPlatform } = require("../context/tenantContext");
const { parsePagination, buildPagination } = require("../utils/pagination");
const logger = require("../utils/logger");
const { writePlatformAudit } = require("../utils/audit");
const { escapeRegex } = require("../utils/username");
const { tenantOwnedModels } = require("../services/tenantPurge");
const { staffScopeFilter, removeMembership } = require("../utils/staffMembership");
const { bumpTokenVersion } = require("../utils/passwordUtils");
const { invalidateAuthContext } = require("../middleware/authContextCache");

// ==========================================
// 1. Secure Audited Impersonation
// ==========================================

async function createImpersonationSession(req, res) {
    try {
        const tenantId = req.body?.tenantId || req.params?.id;
        const { mode = "read_only", reason } = req.body || {};
        if (!tenantId) return res.status(400).json({ message: "tenantId is required" });

        const isWriteMode = mode === "read_write";
        if (isWriteMode) {
            if (req.platformUser.role !== "super_admin") {
                return res.status(403).json({
                    message: "Read-write impersonation is strictly restricted to platform super_admins",
                });
            }
            if (!reason || !reason.trim()) {
                return res.status(400).json({
                    message: "Mandatory 'reason' required for read-write impersonation sessions",
                });
            }
        }

        return runAsPlatform(async () => {
            const tenant = await Tenant.findById(tenantId);
            if (!tenant) return res.status(404).json({ message: "Tenant not found" });

            if (tenant.status === "suspended" || tenant.status === "cancelled") {
                return res.status(403).json({
                    code: "TENANT_SUSPENDED",
                    message: `Cannot impersonate '${tenant.name}' because its subscription is ${tenant.status}.`,
                });
            }

            if (tenant.status === "trial" && tenant.trialEndsAt && new Date(tenant.trialEndsAt) < new Date()) {
                return res.status(403).json({
                    code: "TRIAL_EXPIRED",
                    message: `Cannot impersonate '${tenant.name}' because its trial period has expired.`,
                });
            }

            const { withMembershipContext } = require("../utils/staffMembership");
            const notRestricted = { isBlocked: { $ne: true } };

            let targetUser = await User.findOne({
                ...notRestricted,
                $or: [
                    { tenantId: tenant._id, role: "Owner" },
                    { memberships: { $elemMatch: { tenantId: tenant._id, role: "Owner", status: "active" } } },
                ],
            });
            if (!targetUser) {
                targetUser = await User.findOne({
                    ...notRestricted,
                    $or: [
                        { tenantId: tenant._id },
                        { memberships: { $elemMatch: { tenantId: tenant._id, status: "active" } } },
                    ],
                });
            }

            if (!targetUser) {
                return res.status(404).json({ message: "No active unblocked user found in tenant gym to impersonate" });
            }

            const contextualUser = withMembershipContext(targetUser, tenant._id) || targetUser;

            // Write immutable audit log before token issue
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_impersonation",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: tenant._id.toString(),
                meta: {
                    platformAdminId: req.platformUser.id,
                    platformAdminEmail: req.platformUser.email,
                    impersonatedUserId: contextualUser._id.toString(),
                    impersonatedUserRole: contextualUser.role,
                    mode,
                    reason: reason || "Support investigation",
                },
            });

            const expiresInMinutes = 30;
            const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString();

            // 30-minute strictly time-limited tenant token
            const token = jwt.sign(
                {
                    id: contextualUser._id.toString(),
                    role: contextualUser.role,
                    tenantId: tenant._id.toString(),
                    tenantSlug: tenant.slug,
                    version: targetUser.tokenVersion || 0,
                    isImpersonation: true,
                    impersonatedBy: req.platformUser.id,
                    platformAdminName: req.platformUser.name,
                    readOnly: !isWriteMode,
                },
                process.env.JWT_SECRET,
                { expiresIn: `${expiresInMinutes}m` }
            );

            const { isCrossSiteAuthRequest } = require("../utils/crossSiteAuth");
            const crossSite = isCrossSiteAuthRequest(req);
            const { setTenantAuthCookie } = require("../utils/authCookies");
            setTenantAuthCookie(res, token, { crossSite });

            const body = {
                message: `Impersonation session initiated for ${tenant.name} (${mode})`,
                redirectPath: "/members",
                session: {
                    mode,
                    expiresInMinutes,
                    expiresAt,
                    tenant: { id: tenant._id, name: tenant.name, slug: tenant.slug },
                    user: { id: contextualUser._id, name: contextualUser.name, role: contextualUser.role },
                    admin: { id: req.platformUser.id, name: req.platformUser.name },
                },
            };
            if (crossSite) {
                body.token = token;
            }
            res.json(body);
        });
    } catch (err) {
        logger.error("platform", "createImpersonationSession error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 2. Tenant Data Export
// ==========================================

async function exportTenantData(req, res) {
    try {
        const { id } = req.params;
        return runAsPlatform(async () => {
            const tenant = await Tenant.findById(id).select("-settings.whatsapp.accessToken");
            if (!tenant) return res.status(404).json({ message: "Tenant not found" });

            const [
                members,
                staff,
                packages,
                notes,
                auditLogs,
                billingEvents,
            ] = await Promise.all([
                Member.find({ tenantId: tenant._id }).select("-password"),
                User.find({ tenantId: tenant._id }).select("-password"),
                Package.find({ tenantId: tenant._id }),
                TenantNote.find({ tenantId: tenant._id }),
                AuditLog.find({ tenantId: tenant._id }).limit(500),
                BillingEvent.find({ tenantId: tenant._id }),
            ]);

            const exportPayload = {
                exportMetadata: {
                    exportedAt: new Date().toISOString(),
                    exportedBy: req.platformUser.email,
                    tenantSlug: tenant.slug,
                    tenantName: tenant.name,
                },
                tenant: { ...JSON.parse(JSON.stringify(tenant)), settings: Tenant.settingsWithoutSecrets(tenant.settings) },
                staff,
                members,
                packages,
                notes,
                billingEvents,
                auditLogs,
            };

            res.setHeader("Content-Type", "application/json");
            res.setHeader("Content-Disposition", `attachment; filename="tenant-export-${tenant.slug}.json"`);
            res.send(JSON.stringify(exportPayload, null, 2));
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 3. Super Admin Hard Purge
// ==========================================

async function purgeTenant(req, res) {
    try {
        const { id } = req.params;
        const { slugConfirmation, reason } = req.body;

        if (!slugConfirmation || !reason || !reason.trim()) {
            return res.status(400).json({
                message: "Confirmation requires typing the exact tenant slug and providing a mandatory reason",
            });
        }

        return runAsPlatform(async () => {
            const tenant = await Tenant.findById(id);
            if (!tenant) return res.status(404).json({ message: "Tenant not found" });

            if (slugConfirmation.trim().toLowerCase() !== tenant.slug.toLowerCase()) {
                return res.status(400).json({
                    message: `Slug confirmation mismatch. Provided '${slugConfirmation}', expected '${tenant.slug}'.`,
                });
            }

            const tenantId = tenant._id;

            // Staff who also work at another gym keep their account and only leave this one.
            const staff = await User.find(staffScopeFilter(tenantId));
            const accountIds = [];
            for (const person of staff) {
                if (await removeMembership(person, tenantId)) {
                    bumpTokenVersion(person);
                    await person.save();
                } else {
                    accountIds.push(person._id);
                }
            }
            const deletedUsers = await User.deleteMany({ _id: { $in: accountIds } });

            const deletedCounts = { staff: deletedUsers.deletedCount, staffKeptAtOtherGyms: staff.length - accountIds.length };
            const owned = tenantOwnedModels().filter((model) => model.modelName !== "User");
            await Promise.all(owned.map(async (model) => {
                const { deletedCount } = await model.deleteMany({ tenantId });
                if (deletedCount) deletedCounts[model.modelName] = deletedCount;
            }));
            await CrossTenantStaffRequest.deleteMany({
                status: "pending",
                $or: [{ sourceTenantId: tenantId }, { requestingTenantId: tenantId }],
            });

            // Nobody is left to activate, so its unreviewed payments must not wait in the inbox.
            await ManualPayment.updateMany(
                { tenantId, status: "pending" },
                { $set: { status: "rejected", rejectReason: "Gym was purged" } }
            );

            try {
                await storageService.deleteTenantStorage(tenantId);
            } catch (storageErr) {
                logger.warn("platform", "Failed to delete tenant objects from R2 during purge", { error: storageErr.message });
            }

            // Delete Tenant document
            await Tenant.findByIdAndDelete(tenantId);
            invalidateAuthContext({ tenantId });

            // Write permanent tombstone audit log with tenantId = null so it survives
            await writePlatformAudit({
                action: "tenant_purged",
                actor: req.platformUser.id,
                req,
                targetType: "tenant",
                targetId: tenantId.toString(),
                meta: {
                    action: "tenant_purged",
                    purgedSlug: tenant.slug,
                    purgedName: tenant.name,
                    reason,
                    actorEmail: req.platformUser.email,
                    deletedCounts,
                },
            });

            res.json({
                message: `Tenant '${tenant.name}' (${tenant.slug}) and its data were deleted permanently. Invoices, payments and audit records are kept.`,
                purgedTenantSlug: tenant.slug,
            });
        });
    } catch (err) {
        logger.error("platform", "purgeTenant error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 4. Announcements
// ==========================================

async function getAnnouncements(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
        const { type, isActive, search } = req.query || {};

        const filter = {};
        if (type) filter.type = type;
        if (isActive !== undefined && isActive !== "") {
            filter.isActive = isActive === "true" || isActive === true;
        }
        if (search && search.trim()) {
            const regex = new RegExp(escapeRegex(search.trim()), "i");
            filter.$or = [{ title: regex }, { message: regex }];
        }

        const [announcements, total] = await Promise.all([
            Announcement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
            Announcement.countDocuments(filter),
        ]);

        res.json({
            announcements,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

function normalizeAnnouncementTarget(target) {
    const { sanitizeTargetRoles } = require("../utils/announcementAudience");
    const raw = target && typeof target === "object" ? target : {};
    const type = ["all", "plan", "tenant"].includes(raw.type) ? raw.type : "all";
    return {
        type,
        targetPlanKeys: type === "plan" && Array.isArray(raw.targetPlanKeys)
            ? raw.targetPlanKeys.map((k) => String(k).trim()).filter(Boolean)
            : [],
        targetTenantIds: type === "tenant" && Array.isArray(raw.targetTenantIds)
            ? raw.targetTenantIds
            : [],
        targetRoles: sanitizeTargetRoles(raw.targetRoles),
    };
}

async function createAnnouncement(req, res) {
    try {
        const { title, message, type, target, startDate, endDate, isActive } = req.body;
        if (!title || !message) {
            return res.status(400).json({ message: "Title and message are required" });
        }

        const announcement = await Announcement.create({
            title: title.trim(),
            message: message.trim(),
            type: type || "info",
            target: normalizeAnnouncementTarget(target),
            startDate: startDate || new Date(),
            endDate: endDate || null,
            isActive: isActive !== false,
            createdBy: req.platformUser.id,
        });

        res.status(201).json(announcement);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function updateAnnouncement(req, res) {
    try {
        const { id } = req.params;
        const { title, message, type, target, startDate, endDate, isActive } = req.body;
        const updates = {};
        if (title !== undefined) updates.title = String(title).trim();
        if (message !== undefined) updates.message = String(message).trim();
        if (type !== undefined) updates.type = type;
        if (target !== undefined) updates.target = normalizeAnnouncementTarget(target);
        if (startDate !== undefined) updates.startDate = startDate;
        if (endDate !== undefined) updates.endDate = endDate;
        if (isActive !== undefined) updates.isActive = Boolean(isActive);

        const announcement = await Announcement.findByIdAndUpdate(id, updates, { new: true });
        if (!announcement) return res.status(404).json({ message: "Announcement not found" });
        res.json(announcement);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function deleteAnnouncement(req, res) {
    try {
        const { id } = req.params;
        await Announcement.findByIdAndDelete(id);
        res.json({ message: "Announcement deleted successfully" });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 5. Platform Audit Log Viewer
// ==========================================

async function getPlatformAuditLogs(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 25 });

        const { tenantId, action, actor, fromDate, toDate, scope } = req.query;
        const filter = {};
        if (tenantId) filter.tenantId = tenantId;
        if (scope === "platform") filter.scope = "platform";
        else if (scope === "tenant") filter.scope = { $ne: "platform" };
        if (action) filter.action = action;
        if (actor) filter.actor = actor;
        if (fromDate || toDate) {
            filter.createdAt = {};
            if (fromDate) filter.createdAt.$gte = new Date(fromDate);
            if (toDate) filter.createdAt.$lte = new Date(toDate);
        }

        return runAsPlatform(async () => {
            const [logs, total] = await Promise.all([
                AuditLog.find(filter)
                    .populate("tenantId", "name slug")
                    .sort({ createdAt: -1 })
                    .skip(skip)
                    .limit(limit),
                AuditLog.countDocuments(filter),
            ]);

            res.json({
                logs,
                pagination: buildPagination(page, limit, total),
            });
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

module.exports = {
    createImpersonationSession,
    impersonateTenant: createImpersonationSession,
    exportTenantData,
    purgeTenant,
    getAnnouncements,
    createAnnouncement,
    updateAnnouncement,
    deleteAnnouncement,
    getPlatformAuditLogs,
};
