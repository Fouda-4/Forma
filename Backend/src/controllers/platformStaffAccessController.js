const crypto = require("crypto");
const mongoose = require("mongoose");
const Tenant = require("../models/Tenant");
const { getEffectiveFeatures, getEffectiveLimits } = require("../models/Tenant");
const User = require("../models/User");
const AuditLog = require("../models/AuditLog");
const logger = require("../utils/logger");
const { groupFeaturesFor, diffConfirmedFeatures, syncLegacyFields } = require("../utils/accessControl");
const passwordUtils = require("../utils/passwordUtils");
const identityUniqueness = require("../utils/identityUniqueness");
const { invalidateAuthContext } = require("../middleware/authContextCache");
const passwordSetup = require("../services/passwordSetupService");
const { issueAndSendInvite } = require("../services/staffInviteService");
const { runWithTenant, runAsPlatform } = require("../context/tenantContext");
const { resolveUsername } = require("../utils/username");
const {
    applyLocationAccessToUser,
    applyLocationAccessInTenant,
    checkLocationIds,
    defaultLocationFieldsForRole,
} = require("../utils/userLocationAccess");
const { toIdStrings, userHasAllLocations } = require("../utils/locationScope");
const {
    AREAS,
    CHECKLIST_ROLES,
    canEditRoleChecklist,
    normalizeAreas,
    plainRoleAccess,
} = require("../config/roleAccess");
const { roleDefaults } = require("../utils/accessControl");
const {
    applyStaffRestriction,
    staffRestrictionDenied,
    isTimedSuspension,
    clearRestrictionFields,
} = require("../utils/staffRestriction");

const GYM_ROLES = [
    "Owner",
    "General Manager",
    "Receptionist",
    "Coach",
    "Head Coach",
    "Accountant",
    "Sales",
    "Sales Manager",
    "Retail",
];

const CREATABLE_ROLES = GYM_ROLES.filter((role) => role !== "Owner");

function isObjectId(value) {
    if (!mongoose.Types.ObjectId.isValid(value)) return false;
    return String(new mongoose.Types.ObjectId(value)) === String(value);
}

function platformActor(req) {
    return { role: "Owner", id: `platform:${req.platformUser.id}` };
}

function serializeStaff(user, ownerId, tenantId = null) {
    const { withMembershipContext } = require("../utils/staffMembership");
    const view = tenantId
        ? (withMembershipContext(user, tenantId) || user)
        : user;
    const canAccessAll = userHasAllLocations(view);
    return {
        _id: view._id,
        name: view.name,
        email: view.email,
        username: view.username || "",
        mobile_number: view.mobile_number || "",
        role: view.role,
        isPrimaryOwner: ownerId ? String(view._id) === String(ownerId) : false,
        canAccessAllLocations: canAccessAll,
        allowedLocationIds: canAccessAll ? [] : toIdStrings(view.allowedLocationIds),
        isBlocked: Boolean(view.isBlocked),
        restrictionType: view.restrictionType || null,
        suspendedUntil: view.suspendedUntil || null,
        blockedReason: view.blockedReason || null,
        blockedAt: view.blockedAt || null,
    };
}

async function findTenant(id) {
    if (!isObjectId(id)) return null;
    const { populateEntitlement } = require("../utils/entitlementLoader");
    return populateEntitlement(
        Tenant.findById(id).select(
            "ownerUserId roleAccess roleLocationAccess planId tenantTypeId featureOverrides billing slug limitOverrides name"
        )
    );
}

/**
 * The same type/plan and role-access context a gym owner sees, so a platform editor
 * greys out areas the gym's type has switched off and diffs against real defaults.
 */
function accessContextFor(tenant) {
    const { entitlementFromTenant } = require("../utils/entitlementLoader");
    const entitlement = entitlementFromTenant(tenant);
    return {
        roleAccess: tenant?.roleAccess || null,
        planFeatures: entitlement ? getEffectiveFeatures(tenant, entitlement) : null,
    };
}

async function findStaff(tenantId, userId) {
    if (!isObjectId(userId)) return null;
    const { staffScopeFilter } = require("../utils/staffMembership");
    return runAsPlatform(async () =>
        User.findOne(staffScopeFilter(tenantId, { _id: userId })).select(
            "name email username mobile_number role abilities canViewPhones featureAccess accessOverrides password tokenVersion allowedLocationIds canAccessAllLocations phoneKey tenantId memberships isBlocked restrictionType suspendedUntil blockedReason blockedAt blockedBy"
        )
    , { reason: "platform find dual-aware staff" });
}

function staffQuotaSnapshot(tenant, staffCount) {
    const { entitlementFromTenant } = require("../utils/entitlementLoader");
    const entitlement = entitlementFromTenant(tenant);
    const limits = getEffectiveLimits(tenant, entitlement);
    const maxStaff = limits.maxStaff != null ? limits.maxStaff : 10;
    const overStaffQuota = maxStaff > 0 && staffCount > maxStaff;
    return {
        current: staffCount,
        max: maxStaff,
        overStaffQuota,
        staffQuotaWarning: overStaffQuota
            ? `This gym is over its allowed staff quota (${staffCount}/${maxStaff}).`
            : null,
    };
}

/**
 * GET /api/platform/tenants/:id/staff
 * Every gym user, including the owner.
 */
const listTenantStaff = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const ownerId = tenant.ownerUserId ? String(tenant.ownerUserId) : "";
        const {
            findStaffInTenant,
            withMembershipContext,
        } = require("../utils/staffMembership");
        const usersRaw = await findStaffInTenant(tenant._id, {}, {
            select: "name email username mobile_number role allowedLocationIds canAccessAllLocations tenantId memberships isBlocked restrictionType suspendedUntil blockedReason blockedAt",
            sort: { name: 1 },
            lean: true,
        });
        const users = usersRaw
            .map((u) => withMembershipContext(u, tenant._id))
            .filter(Boolean);

        const quota = staffQuotaSnapshot(tenant, users.length);
        res.json({
            users: users.map((user) => serializeStaff(user, ownerId, tenant._id)),
            overStaffQuota: quota.overStaffQuota,
            staffQuotaWarning: quota.staffQuotaWarning,
            staffQuota: { current: quota.current, max: quota.max },
        });
    } catch (error) {
        logger.error("platform", "listTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * GET /api/platform/tenants/:id/staff/:userId/access
 */
const getTenantStaffAccess = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const { withMembershipContext } = require("../utils/staffMembership");
        const contextual = withMembershipContext(user, tenant._id) || user;

        res.json({
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
            groups: groupFeaturesFor(platformActor(req), contextual, accessContextFor(tenant)),
        });
    } catch (error) {
        logger.error("platform", "getTenantStaffAccess failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * POST /api/platform/tenants/:id/staff
 * Body: name, email, mobile_number, role; optional username, password, location grants.
 * Without password → invite token (same flow as tenant onboard).
 */
const createTenantStaff = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const {
            name,
            email,
            mobile_number,
            role,
            username: rawUsername,
            password,
            canAccessAllLocations,
            allowedLocationIds,
        } = req.body || {};

        const nextName = String(name || "").trim();
        if (!nextName) return res.status(400).json({ message: "name is required" });
        if (nextName.length > 120) return res.status(400).json({ message: "name must not exceed 120 characters" });

        const normalizedEmail = passwordUtils.normalizeEmail(email);
        if (!normalizedEmail) return res.status(400).json({ message: "email is required" });

        const nextMobile = String(mobile_number || "").trim();
        if (!nextMobile) return res.status(400).json({ message: "mobile_number is required" });

        if (!CREATABLE_ROLES.includes(role)) {
            return res.status(400).json({
                message: role === "Owner"
                    ? "Cannot create another Owner from platform. Transfer ownership first."
                    : "Invalid role",
            });
        }

        let useInvite = password === undefined || password === null || password === "";
        let passwordHash;
        if (!useInvite) {
            const strength = passwordUtils.validatePasswordStrength(password);
            if (!strength.valid) {
                return res.status(400).json({ message: strength.message });
            }
            passwordHash = await passwordUtils.hashPassword(password);
        } else {
            const temporaryPassword = crypto.randomBytes(16).toString("hex") + "A1!";
            passwordHash = await passwordUtils.hashPassword(temporaryPassword);
        }

        await identityUniqueness.assertEmailAvailable(normalizedEmail);
        const phoneKey = await identityUniqueness.assertPhoneAvailable(nextMobile);

        const locationDefaults = defaultLocationFieldsForRole(role);
        const explicitLocation =
            canAccessAllLocations !== undefined || allowedLocationIds !== undefined;
        let locationPayload = explicitLocation
            ? {
                canAccessAllLocations: canAccessAllLocations !== undefined
                    ? Boolean(canAccessAllLocations)
                    : false,
                allowedLocationIds: Array.isArray(allowedLocationIds) ? allowedLocationIds : [],
            }
            : { ...locationDefaults };

        const actor = platformActor(req);

        const user = await runWithTenant(
            { tenantId: String(tenant._id), tenantSlug: tenant.slug },
            async () => {
                if (explicitLocation) {
                    const probe = {
                        role,
                        canAccessAllLocations: false,
                        allowedLocationIds: [],
                        markModified() {},
                    };
                    const grant = await applyLocationAccessToUser(
                        actor,
                        probe,
                        locationPayload,
                        { requireBranches: true }
                    );
                    if (grant?.error) {
                        const err = new Error(grant.error);
                        err.status = grant.status || 400;
                        throw err;
                    }
                    locationPayload.canAccessAllLocations = probe.canAccessAllLocations;
                    locationPayload.allowedLocationIds = probe.allowedLocationIds;
                }

                const username = await resolveUsername(User, tenant, {
                    name: nextName,
                    email: normalizedEmail,
                    username: rawUsername,
                });

                const { membershipShape } = require("../utils/staffMembership");
                const locationIds = locationPayload.canAccessAllLocations
                    ? []
                    : (locationPayload.allowedLocationIds || []);
                return User.create({
                    tenantId: tenant._id,
                    name: nextName,
                    email: normalizedEmail,
                    username,
                    password: passwordHash,
                    role,
                    mobile_number: nextMobile,
                    phoneKey,
                    canAccessAllLocations: Boolean(locationPayload.canAccessAllLocations),
                    allowedLocationIds: locationIds,
                    memberships: [
                        membershipShape({
                            tenantId: tenant._id,
                            role,
                            canAccessAllLocations: Boolean(locationPayload.canAccessAllLocations),
                            allowedLocationIds: locationIds,
                        }),
                    ],
                });
            }
        );

        let invite = null;
        let mail = null;
        if (useInvite) {
            const issued = await issueAndSendInvite({
                userId: user._id,
                tenantId: tenant._id,
                email: user.email,
                name: user.name,
                gymName: tenant.name,
                kind: "staff",
            });
            invite = issued.invite;
            mail = issued.mail;
        }

        const staffCount = await User.collection.countDocuments({ tenantId: tenant._id });
        const quota = staffQuotaSnapshot(tenant, staffCount);

        await runAsPlatform(async () => {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_created",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    role: user.role,
                    invite: Boolean(invite),
                    mailSent: Boolean(mail?.sent),
                    mailSkipped: Boolean(mail?.skipped),
                    mailReason: mail?.reason || null,
                    overStaffQuota: quota.overStaffQuota,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform create tenant staff" });

        res.status(201).json({
            message: invite
                ? (mail?.sent ? "Staff created; invite email sent" : "Staff created; invite issued")
                : "Staff created",
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
            invite,
            mail,
            overStaffQuota: quota.overStaffQuota,
            staffQuotaWarning: quota.staffQuotaWarning,
            staffQuota: { current: quota.current, max: quota.max },
        });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ message: error.message });
        if (identityUniqueness.replyIfConflict(res, error)) return;
        logger.error("platform", "createTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * POST /api/platform/tenants/:id/staff/:userId/resend-invite
 * Re-issues a password-setup invite and emails the staff member.
 */
const resendTenantStaffInvite = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });
        if (!user.email) {
            return res.status(400).json({ message: "Staff member has no email address" });
        }

        const { invite, mail } = await issueAndSendInvite({
            userId: user._id,
            tenantId: tenant._id,
            email: user.email,
            name: user.name,
            gymName: tenant.name,
            kind: "staff",
        });

        await runAsPlatform(async () => {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_invite_resent",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    mailSent: Boolean(mail?.sent),
                    mailSkipped: Boolean(mail?.skipped),
                    mailReason: mail?.reason || null,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform resend staff invite" });

        res.json({
            message: mail?.sent
                ? "Invite email sent"
                : mail?.skipped
                    ? "Invite reissued; email was not sent (mail not configured)"
                    : "Invite reissued; email failed to send",
            invite,
            mail,
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
        });
    } catch (error) {
        logger.error("platform", "resendTenantStaffInvite failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * PATCH /api/platform/tenants/:id/staff/:userId
 * Body: any of name, email, username, mobile_number, role, password,
 * canAccessAllLocations, allowedLocationIds.
 */
const updateTenantStaff = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const {
            name,
            email,
            username: rawUsername,
            mobile_number,
            role,
            password,
            canAccessAllLocations,
            allowedLocationIds,
        } = req.body || {};

        const changes = {};
        const isPrimaryOwner = tenant.ownerUserId && String(user._id) === String(tenant.ownerUserId);

        if (name !== undefined) {
            const nextName = String(name || "").trim();
            if (!nextName) return res.status(400).json({ message: "name is required" });
            if (nextName.length > 120) return res.status(400).json({ message: "name must not exceed 120 characters" });
            if (nextName !== user.name) {
                changes.name = { from: user.name, to: nextName };
                user.name = nextName;
            }
        }

        if (email !== undefined) {
            const normalized = passwordUtils.normalizeEmail(email);
            if (!normalized) return res.status(400).json({ message: "email is required" });
            if (normalized !== user.email) {
                await identityUniqueness.assertEmailAvailable(normalized, { excludeUserId: user._id });
                changes.email = { from: user.email, to: normalized };
                user.email = normalized;
            }
        }

        if (rawUsername !== undefined) {
            const nextUsername = await identityUniqueness.assertUsernameAvailable(rawUsername, {
                excludeUserId: user._id,
            });
            if (nextUsername !== user.username) {
                changes.username = { from: user.username || "", to: nextUsername };
                user.username = nextUsername;
            }
        }

        if (mobile_number !== undefined) {
            const nextMobile = String(mobile_number || "").trim();
            if (!nextMobile) return res.status(400).json({ message: "mobile_number is required" });
            if (nextMobile !== user.mobile_number) {
                const phoneKey = await identityUniqueness.assertPhoneAvailable(nextMobile, {
                    excludeUserId: user._id,
                });
                changes.mobile_number = { from: user.mobile_number || "", to: nextMobile };
                user.mobile_number = nextMobile;
                user.phoneKey = phoneKey;
            }
        }

        const {
            setStaffRoleInTenant,
            repairSingleTenantRoleDrift,
            resolveMembership,
        } = require("../utils/staffMembership");

        // Heal single-gym drift from older platform role writes before comparing.
        if (repairSingleTenantRoleDrift(user)) {
            changes.membershipRoleRepaired = true;
            passwordUtils.bumpTokenVersion(user);
        }
        const currentMembershipRole =
            resolveMembership(user, tenant._id)?.role || user.role;

        if (role !== undefined) {
            if (!GYM_ROLES.includes(role)) {
                return res.status(400).json({ message: "Invalid role" });
            }
            if (isPrimaryOwner && role !== "Owner") {
                return res.status(400).json({
                    message: "Cannot change the primary owner's role. Transfer ownership first.",
                });
            }
            if (role !== currentMembershipRole || role !== user.role) {
                changes.role = { from: currentMembershipRole, to: role };
                setStaffRoleInTenant(user, tenant._id, role);
                user.featureAccess = { grants: [], revokes: [] };
                user.accessOverrides = { add: [], remove: [] };
                if (typeof user.markModified === "function") {
                    user.markModified("featureAccess");
                    user.markModified("accessOverrides");
                }
                syncLegacyFields(user);
                passwordUtils.bumpTokenVersion(user);
            }
        }

        let passwordChanged = false;
        if (password !== undefined && password !== "") {
            const strength = passwordUtils.validatePasswordStrength(password);
            if (!strength.valid) {
                return res.status(400).json({ message: strength.message });
            }
            user.password = await passwordUtils.hashPassword(password);
            passwordUtils.bumpTokenVersion(user);
            passwordChanged = true;
            changes.password = true;
        }

        const effectiveRole =
            resolveMembership(user, tenant._id)?.role || user.role;

        if (canAccessAllLocations !== undefined || allowedLocationIds !== undefined) {
            const isOwner = isPrimaryOwner || effectiveRole === "Owner";
            const grant = await runWithTenant(
                { tenantId: String(tenant._id), tenantSlug: tenant.slug },
                () => applyLocationAccessInTenant(
                    platformActor(req),
                    user,
                    tenant._id,
                    isOwner ? { canAccessAllLocations: true } : { canAccessAllLocations, allowedLocationIds },
                    { requireBranches: true }
                )
            );
            if (grant.error) {
                return res.status(grant.status || 400).json({ message: grant.error });
            }
            changes.locationAccess = {
                canAccessAllLocations: grant.canAccessAllLocations,
                allowedLocationIds: grant.allowedLocationIds,
            };
        }

        if (Object.keys(changes).length === 0) {
            return res.json({
                message: "No changes",
                user: serializeStaff(user, tenant.ownerUserId, tenant._id),
            });
        }

        // Explicit platform context: protectPlatform ALS can be lost across
        // awaits in Express 4, and User/AuditLog require tenant or platform ALS.
        await runAsPlatform(async () => {
            await user.save();
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    changes,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform update tenant staff" });

        if (passwordChanged) {
            invalidateAuthContext({ userId: user._id, tenantId: tenant._id });
            await passwordSetup.revokeUnusedTokens(user._id);
        } else if (changes.locationAccess || changes.role || changes.membershipRoleRepaired) {
            invalidateAuthContext({ userId: user._id, tenantId: tenant._id });
        }

        res.json({
            message: "Staff updated",
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
        });
    } catch (error) {
        if (identityUniqueness.replyIfConflict(res, error)) return;
        logger.error("platform", "updateTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * DELETE /api/platform/tenants/:id/staff/:userId
 */
const deleteTenantStaff = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const isPrimaryOwner = tenant.ownerUserId && String(user._id) === String(tenant.ownerUserId);
        if (isPrimaryOwner) {
            return res.status(400).json({
                message: "Cannot delete the primary owner. Transfer ownership first.",
            });
        }

        const { removeMembership, resolveMembership } = require("../utils/staffMembership");
        const snapshot = {
            _id: user._id,
            name: user.name,
            email: user.email,
            role: resolveMembership(user, tenant._id)?.role || user.role,
        };

        let accountKept = false;
        await runAsPlatform(async () => {
            // Someone who also works at another gym only leaves this one.
            accountKept = await removeMembership(user, tenant._id);
            if (accountKept) {
                passwordUtils.bumpTokenVersion(user);
                await user.save();
            } else {
                await User.deleteOne({ _id: user._id, tenantId: user.tenantId });
            }
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_deleted",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(snapshot._id),
                meta: {
                    name: snapshot.name,
                    email: snapshot.email,
                    role: snapshot.role,
                    accountKept,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform delete tenant staff" });
        invalidateAuthContext({ userId: user._id, tenantId: tenant._id });
        if (!accountKept) await passwordSetup.revokeUnusedTokens(user._id);

        const staffCount = await User.collection.countDocuments({ tenantId: tenant._id });
        const quota = staffQuotaSnapshot(tenant, staffCount);

        res.json({
            message: accountKept ? "Staff removed from this gym. Their other gym is unchanged." : "Staff deleted",
            accountKept,
            overStaffQuota: quota.overStaffQuota,
            staffQuotaWarning: quota.staffQuotaWarning,
            staffQuota: { current: quota.current, max: quota.max },
        });
    } catch (error) {
        logger.error("platform", "deleteTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * PUT /api/platform/tenants/:id/staff/:userId/access
 * Body: { features: string[] } enabled feature keys.
 */
const updateTenantStaffAccess = async (req, res) => {
    try {
        const { features } = req.body || {};
        if (!Array.isArray(features) || features.some((key) => typeof key !== "string")) {
            return res.status(400).json({ message: "features must be an array of feature keys" });
        }

        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const actor = platformActor(req);
        const context = accessContextFor(tenant);
        // The person's role in this gym, which differs from User.role when home is another gym.
        const { resolveMembership, withMembershipContext } = require("../utils/staffMembership");
        const inThisGym = () => withMembershipContext(user, tenant._id) || user;
        const diff = diffConfirmedFeatures(actor, inThisGym(), features, context);
        if (diff.error) return res.status(400).json({ message: diff.error });

        user.featureAccess = { grants: diff.grants, revokes: diff.revokes };
        if (typeof user.markModified === "function") user.markModified("featureAccess");
        syncLegacyFields(user);

        const membershipRole = resolveMembership(user, tenant._id)?.role || user.role;
        await runAsPlatform(async () => {
            await user.save();
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_access_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    grants: diff.grants,
                    revokes: diff.revokes,
                    role: membershipRole,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform update tenant staff access" });
        invalidateAuthContext({ userId: user._id, tenantId: tenant._id });

        res.json({
            message: "Access updated",
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
            groups: groupFeaturesFor(actor, inThisGym(), context),
        });
    } catch (error) {
        logger.error("platform", "updateTenantStaffAccess failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * GET /api/platform/tenants/:id/role-access
 * Live Role Defaults for a gym (mirrors tenant /tenant/me access fields).
 */
const getTenantRoleAccess = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        res.json({
            roleAccess: plainRoleAccess(tenant.roleAccess) || {},
            roleLocationAccess: plainRoleAccess(tenant.roleLocationAccess) || {},
            accessCatalog: AREAS,
            checklistRoles: CHECKLIST_ROLES,
            roleDefaults: Object.fromEntries(
                CHECKLIST_ROLES.map((role) => [role, roleDefaults(role)])
            ),
        });
    } catch (error) {
        logger.error("platform", "getTenantRoleAccess failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * PUT /api/platform/tenants/:id/role-access/:role
 * Body: { areas: string[], locationIds?: string[] }
 * Platform acts as Owner for checklist edits.
 */
const updateTenantRoleAccess = async (req, res) => {
    try {
        const role = decodeURIComponent(req.params.role || "");
        const actor = platformActor(req);
        if (!canEditRoleChecklist(actor, role)) {
            return res.status(403).json({ message: "You cannot change this role's access" });
        }

        const parsed = normalizeAreas(req.body?.areas);
        if (parsed.error) return res.status(400).json({ message: parsed.error });

        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const areas = parsed.areas;
        const next = { ...(plainRoleAccess(tenant.roleAccess) || {}) };
        next[role] = areas;
        tenant.roleAccess = next;
        tenant.markModified("roleAccess");

        let nextRoleLocations = plainRoleAccess(tenant.roleLocationAccess) || {};
        if (Array.isArray(req.body?.locationIds)) {
            const checked = await runWithTenant(
                { tenantId: String(tenant._id), tenantSlug: tenant.slug },
                () => checkLocationIds(req.body.locationIds, nextRoleLocations[role], "locationIds")
            );
            if (checked.error) return res.status(checked.status).json({ message: checked.error });
            nextRoleLocations = { ...nextRoleLocations, [role]: checked.ids };
            tenant.roleLocationAccess = nextRoleLocations;
            tenant.markModified("roleLocationAccess");
        }

        await runAsPlatform(async () => {
            await tenant.save();
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_role_access_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: String(tenant._id),
                meta: {
                    role,
                    areas,
                    locationIds: nextRoleLocations[role],
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform update role access" });
        // Cached req.tenant carries roleAccess; drop every session of this gym.
        invalidateAuthContext({ tenantId: tenant._id });

        res.json({
            message: "Role access updated",
            role,
            areas,
            roleAccess: next,
            roleLocationAccess: nextRoleLocations,
            locationIds: nextRoleLocations[role] || [],
        });
    } catch (error) {
        logger.error("platform", "updateTenantRoleAccess failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

async function persistPlatformStaffRestriction(target, tenantId) {
    await runAsPlatform(
        async () => { await target.save(); },
        { reason: "platform persist staff restriction" }
    );
    invalidateAuthContext({ userId: target._id, tenantId: tenantId || target.tenantId });
}

/**
 * PATCH /api/platform/tenants/:id/staff/:userId/lock
 */
const lockTenantStaff = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const isPrimaryOwner = tenant.ownerUserId && String(user._id) === String(tenant.ownerUserId);
        if (isPrimaryOwner || user.role === "Owner") {
            return res.status(400).json({ message: "Cannot lock the primary owner" });
        }

        const denied = staffRestrictionDenied("Owner", null, user);
        if (denied) return res.status(403).json({ message: denied });

        if (user.isBlocked && user.restrictionType === "lock") {
            return res.status(400).json({ message: "Staff account is already locked" });
        }

        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
        applyStaffRestriction(user, {
            type: "lock",
            reason: reason || null,
            actorId: req.platformUser.id,
        });
        passwordUtils.bumpTokenVersion(user);
        await persistPlatformStaffRestriction(user, tenant._id);

        await runAsPlatform(async () => {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_locked",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    reason: reason || null,
                    role: user.role,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform lock tenant staff" });

        res.json({
            message: "Staff account locked",
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
        });
    } catch (error) {
        logger.error("platform", "lockTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * PATCH /api/platform/tenants/:id/staff/:userId/suspend
 */
const suspendTenantStaff = async (req, res) => {
    try {
        const { suspendedUntil, reason } = req.body || {};
        const until = new Date(suspendedUntil);
        if (!suspendedUntil || Number.isNaN(until.getTime())) {
            return res.status(400).json({ message: "Suspension end date is required" });
        }
        if (until <= new Date()) {
            return res.status(400).json({ message: "Suspension end date must be in the future" });
        }

        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const isPrimaryOwner = tenant.ownerUserId && String(user._id) === String(tenant.ownerUserId);
        if (isPrimaryOwner || user.role === "Owner") {
            return res.status(400).json({ message: "Cannot suspend the primary owner" });
        }

        const denied = staffRestrictionDenied("Owner", null, user);
        if (denied) return res.status(403).json({ message: denied });

        if (user.isBlocked && user.restrictionType === "lock") {
            return res.status(400).json({ message: "Staff account is locked — unlock before suspending" });
        }

        applyStaffRestriction(user, {
            type: "suspend",
            until,
            reason: typeof reason === "string" && reason.trim() ? reason.trim() : null,
            actorId: req.platformUser.id,
        });
        passwordUtils.bumpTokenVersion(user);
        await persistPlatformStaffRestriction(user, tenant._id);

        await runAsPlatform(async () => {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "platform_staff_suspended",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    suspendedUntil: until.toISOString(),
                    reason: typeof reason === "string" ? reason.trim() || null : null,
                    role: user.role,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform suspend tenant staff" });

        res.json({
            message: "Staff account suspended",
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
        });
    } catch (error) {
        logger.error("platform", "suspendTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * PATCH /api/platform/tenants/:id/staff/:userId/unlock
 */
const unlockTenantStaff = async (req, res) => {
    try {
        const tenant = await findTenant(req.params.id);
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });

        const user = await findStaff(tenant._id, req.params.userId);
        if (!user) return res.status(404).json({ message: "User not found" });

        const denied = staffRestrictionDenied("Owner", null, user);
        if (denied) return res.status(403).json({ message: denied });

        if (!user.isBlocked) {
            return res.status(400).json({ message: "Staff account is not locked or suspended" });
        }

        const wasSuspend = isTimedSuspension(user);
        clearRestrictionFields(user);
        passwordUtils.bumpTokenVersion(user);
        await persistPlatformStaffRestriction(user, tenant._id);

        await runAsPlatform(async () => {
            await AuditLog.create({
                tenantId: tenant._id,
                action: wasSuspend ? "platform_staff_unsuspended" : "platform_staff_unlocked",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "user",
                targetId: String(user._id),
                meta: {
                    role: user.role,
                    actorEmail: req.platformUser.email,
                },
            });
        }, { reason: "platform unlock tenant staff" });

        res.json({
            message: wasSuspend ? "Staff account unsuspended" : "Staff account unlocked",
            user: serializeStaff(user, tenant.ownerUserId, tenant._id),
        });
    } catch (error) {
        logger.error("platform", "unlockTenantStaff failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

module.exports = {
    listTenantStaff,
    getTenantStaffAccess,
    createTenantStaff,
    resendTenantStaffInvite,
    updateTenantStaff,
    updateTenantStaffAccess,
    deleteTenantStaff,
    getTenantRoleAccess,
    updateTenantRoleAccess,
    lockTenantStaff,
    suspendTenantStaff,
    unlockTenantStaff,
};
