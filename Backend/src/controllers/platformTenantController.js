const crypto = require("crypto");
const { isDeepStrictEqual } = require("util");
const Tenant = require("../models/Tenant");
const Plan = require("../models/Plan");
const TenantType = require("../models/TenantType");
const User = require("../models/User");
const Member = require("../models/Member");
const Location = require("../models/Location");
const AuditLog = require("../models/AuditLog");
const BillingEvent = require("../models/BillingEvent");
const TenantNote = require("../models/TenantNote");
const {
    getEffectiveFeatures,
    getEffectiveLimits,
    getEffectiveRoles,
    resolvePeriodMonths,
    resolveAmountDue,
    settingsWithoutSecrets,
} = require("../models/Tenant");
const { applyDefaultRoleAccess, roleAccessFromTypeDefaults } = require("../utils/tenantTypeAccess");
const { runAsPlatform, runWithTenant } = require("../context/tenantContext");
const storageService = require("../services/storageService");
const { normalizeEmail, hashPassword } = require("../utils/passwordUtils");
const { resolveUsername, escapeRegex } = require("../utils/username");
const { assertEmailAvailable, replyIfConflict } = require("../utils/identityUniqueness");
const passwordSetup = require("../services/passwordSetupService");
const mailer = require("../services/mailer");
const { parsePagination, buildPagination } = require("../utils/pagination");
const { BILLING_CURRENCY } = require("../config/currency");
const { WHATSAPP_AUDIT_ACTIONS, startOfMonth } = require("../utils/whatsappTracking");
const { SHOWCASE_PALETTE, applyShowcasePurpose } = require("../utils/showcasePalette");
const { invalidateTenantCache } = require("../utils/cacheInvalidator");
const logger = require("../utils/logger");
const { writePlatformAudit } = require("../utils/audit");
const { applyPastDue, clearDunning, undoCancellation, refreshTenantCaches } = require("../services/billing/dunningService");
const { activateBillingPeriod, rebaseOpenDeposit } = require("../services/billing/platformDepositService");
const { resolveFairUseLimits } = require("../utils/fairUse");
const { loadDunningSchedule } = require("../services/ownerMail");
const { assessLimitChange, findOverages, overLimitResponse } = require("../services/planLimitService");
const { isKnownFeature } = require("../config/featureRegistry");
const Feature = require("../models/Feature");
const { populateEntitlement, entitlementFromTenant } = require("../utils/entitlementLoader");
const { STAFF_ROLES, staffScopeFilter, upsertMembership } = require("../utils/staffMembership");
const { syncLegacyFields } = require("../utils/accessControl");
const { bumpTokenVersion } = require("../utils/passwordUtils");
const { invalidateAuthContext } = require("../middleware/authContextCache");

const BULK_ACTIONS = ["extend_trial", "suspend"];
const MAX_TRIAL_DAYS = 365;

function parseTrialDays(value) {
    const days = Number(value);
    return Number.isInteger(days) && days >= 1 && days <= MAX_TRIAL_DAYS ? days : null;
}

/** A trial would replace the period the gym already paid for. */
function hasPaidPeriod(tenant, now = new Date()) {
    return tenant.status === "active" && tenant.currentPeriodEnd && new Date(tenant.currentPeriodEnd) > now;
}

function extendTrial(tenant, days) {
    const now = new Date();
    const from = tenant.trialEndsAt && tenant.trialEndsAt > now ? tenant.trialEndsAt : now;
    tenant.trialEndsAt = new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
    tenant.status = "trial";
    clearDunning(tenant);
    if (tenant.isSoftDeleted) undoCancellation(tenant);
}

/** Cleans an { add, remove } override pair; keys already saved on the gym stay allowed. */
async function cleanOverrides(raw, saved, findUnknown) {
    const list = (value) => (Array.isArray(value)
        ? [...new Set(value.map((entry) => String(entry || "").trim()).filter(Boolean))]
        : []);
    const next = { add: list(raw?.add), remove: list(raw?.remove) };
    const known = new Set([...(saved?.add || []), ...(saved?.remove || [])]);
    const unknown = await findUnknown([...next.add, ...next.remove].filter((key) => !known.has(key)));
    return { next, unknown };
}

async function unknownFeatures(keys) {
    const candidates = keys.filter((key) => !isKnownFeature(key));
    if (!candidates.length) return [];
    const custom = await Feature.find({ key: { $in: candidates } }).select("key").lean();
    const found = new Set(custom.map((feature) => feature.key));
    return candidates.filter((key) => !found.has(key));
}

/** null when any value is not empty or a whole number of 0 or more. */
function cleanLimitOverrides(raw) {
    const next = {};
    for (const key of ["maxMembers", "maxStaff", "maxBranches"]) {
        const value = raw[key];
        if (value === null || value === undefined || value === "") {
            next[key] = null;
            continue;
        }
        const number = Number(value);
        if (!Number.isInteger(number) || number < 0) return null;
        next[key] = number;
    }
    return next;
}

/**
 * Measure tenant storage in bytes (local directory or R2 prefix).
 */
async function getTenantStorageBytes(tenantId) {
    try {
        return await storageService.sumTenantBytes(tenantId);
    } catch (err) {
        logger.warn("platform", "Failed to measure tenant storage", { error: err.message });
        return 0;
    }
}

/**
 * List Tenants with Server-Side Pagination, Filtering, Search, and Sort
 * GET /api/platform/tenants
 */
async function getTenants(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });

        const {
            search,
            status,
            plan,
            cycle,
            pastDue,
            lifetime,
            trialExpiringDays,
            createdFrom,
            createdTo,
            sortBy = "createdAt",
            sortOrder = "desc",
        } = req.query;

        const filter = { isSoftDeleted: { $ne: true } };

        if (status) {
            filter.status = status;
            // Cancelling hides a gym everywhere else; this filter is the way back to it.
            if (status === "cancelled") delete filter.isSoftDeleted;
        }

        if (cycle) {
            filter["billing.cycle"] = cycle;
        }

        if (lifetime === "true") {
            filter["billing.cycle"] = "lifetime";
        }

        if (pastDue === "true") {
            filter.status = "past_due";
        }

        if (trialExpiringDays) {
            const days = parseInt(trialExpiringDays, 10);
            const now = new Date();
            const future = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
            filter.status = "trial";
            filter.trialEndsAt = { $gte: now, $lte: future };
        }

        if (createdFrom || createdTo) {
            filter.createdAt = {};
            if (createdFrom) filter.createdAt.$gte = new Date(createdFrom);
            if (createdTo) filter.createdAt.$lte = new Date(createdTo);
        }

        if (search && search.trim()) {
            const regex = new RegExp(escapeRegex(search.trim()), "i");
            filter.$or = [{ name: regex }, { slug: regex }];
        }

        const sort = { [sortBy]: sortOrder === "asc" ? 1 : -1 };

        const [tenants, total] = await Promise.all([
            Tenant.find(filter)
                .populate("tenantTypeId", "key name features allowedRoles prices limits fairUseCaps behavior")
                .populate("planId", "key name features allowedRoles priceMonthly priceYearly limits fairUseCaps")
                .populate("ownerUserId", "name email")
                .sort(sort)
                .skip(skip)
                .limit(limit),
            Tenant.countDocuments(filter),
        ]);

        // Aggregate lightweight metrics for summary rows
        const summaryRows = await Promise.all(
            tenants.map(async (t) => {
                const [memberCount, staffCount] = await Promise.all([
                    Member.collection.countDocuments({ tenantId: t._id }),
                    User.collection.countDocuments({ tenantId: t._id }),
                ]);

                const entitlement = t.tenantTypeId || t.planId;
                const storageBytes = await getTenantStorageBytes(t._id);
                const effectiveLimits = getEffectiveLimits(t, entitlement);
                const storageLimitGb = resolveFairUseLimits(t, entitlement).storageGb;
                const periodMonths = resolvePeriodMonths(t);
                const amountDue = resolveAmountDue(t, t.tenantTypeId);

                // Calculate MRR contribution from period price
                let mrrContribution = 0;
                if (t.status === "active" && amountDue.amount > 0 && periodMonths > 0) {
                    mrrContribution = Math.round((amountDue.amount / periodMonths) * 100) / 100;
                }

                const typeKey = t.tenantTypeId?.key || t.planId?.key || null;
                const typeName = t.tenantTypeId?.name || t.planId?.name || null;

                return {
                    id: t._id,
                    name: t.name,
                    slug: t.slug,
                    status: t.status,
                    cycle: t.billing?.cycle || "monthly",
                    periodMonths,
                    plan: {
                        id: entitlement?._id,
                        key: typeKey,
                        name: typeName,
                        features: entitlement?.features || [],
                        allowedRoles: entitlement?.allowedRoles || [],
                        limits: entitlement?.limits || null,
                    },
                    tenantType: t.tenantTypeId
                        ? {
                              id: t.tenantTypeId._id,
                              key: t.tenantTypeId.key,
                              name: t.tenantTypeId.name,
                              features: t.tenantTypeId.features || [],
                              allowedRoles: t.tenantTypeId.allowedRoles || [],
                              limits: t.tenantTypeId.limits || null,
                          }
                        : null,
                    featureOverrides: t.featureOverrides || { add: [], remove: [] },
                    roleOverrides: t.roleOverrides || { add: [], remove: [] },
                    limitOverrides: t.limitOverrides || {},
                    owner: t.ownerUserId
                        ? { id: t.ownerUserId._id, name: t.ownerUserId.name, email: t.ownerUserId.email }
                        : null,
                    usage: {
                        members: memberCount,
                        maxMembers: effectiveLimits.maxMembers,
                        staff: staffCount,
                        maxStaff: effectiveLimits.maxStaff,
                        storageBytes,
                        storageGb: Math.round((storageBytes / (1024 * 1024 * 1024)) * 100) / 100,
                        storageLimitGb,
                    },
                    trialEndsAt: t.trialEndsAt,
                    currentPeriodEnd: t.currentPeriodEnd,
                    mrrContribution,
                    tags: t.tags || [],
                    purpose: t.purpose === "showcase" ? "showcase" : "customer",
                    lastActivityAt: t.lastActivityAt || t.updatedAt,
                    createdAt: t.createdAt,
                };
            })
        );

        res.json({
            tenants: summaryRows,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        logger.error("platform", "getTenants failed", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Get Comprehensive Tenant Detail
 * GET /api/platform/tenants/:id
 */
async function getTenantDetail(req, res) {
    try {
        const tenant = await Tenant.findById(req.params.id)
            .populate("tenantTypeId")
            .populate("planId")
            .populate("ownerUserId", "name email mobile_number createdAt");

        if (!tenant) {
            return res.status(404).json({ message: "Tenant not found" });
        }
        const entitlement = tenant.tenantTypeId || tenant.planId;

        const [
            memberCount,
            staffCount,
            notes,
            recentAudit,
            recentLedger,
            monthlyWhatsAppCount,
            branchCount,
        ] = await Promise.all([
            Member.collection.countDocuments({ tenantId: tenant._id }),
            User.collection.countDocuments({ tenantId: tenant._id }),
            TenantNote.find({ tenantId: tenant._id }).sort({ pinned: -1, createdAt: -1 }),
            AuditLog.find({ tenantId: tenant._id }).sort({ createdAt: -1 }).limit(25),
            BillingEvent.find({ tenantId: tenant._id }).sort({ createdAt: -1 }).limit(25),
            AuditLog.countDocuments({
                tenantId: tenant._id,
                action: { $in: WHATSAPP_AUDIT_ACTIONS },
                createdAt: {
                    $gte: startOfMonth(tenant?.settings?.locale?.timezone),
                },
            }),
            Location.collection.countDocuments({ tenantId: tenant._id }),
        ]);

        const storageBytes = await getTenantStorageBytes(tenant._id);
        const effectiveFeatures = getEffectiveFeatures(tenant, entitlement);
        const effectiveRoles = getEffectiveRoles(tenant, entitlement);
        const baseLimits = getEffectiveLimits(tenant, entitlement);

        const effectiveLimits = {
            ...baseLimits,
            ...resolveFairUseLimits(tenant, entitlement),
        };
        const storageLimitGb = effectiveLimits.storageGb;
        const overLimits = findOverages(baseLimits, {
            members: memberCount,
            staff: staffCount,
            branches: branchCount,
        });
        const periodMonths = resolvePeriodMonths(tenant);
        const amountDue = resolveAmountDue(tenant, tenant.tenantTypeId);

        res.json({
            tenant: {
                id: tenant._id,
                name: tenant.name,
                slug: tenant.slug,
                status: tenant.status,
                purpose: tenant.purpose === "showcase" ? "showcase" : "customer",
                plan: entitlement,
                tenantType: tenant.tenantTypeId || null,
                periodMonths,
                amountDue,
                owner: tenant.ownerUserId,
                billing: tenant.billing,
                featureOverrides: tenant.featureOverrides || { add: [], remove: [] },
                featureTrials: (tenant.featureTrials || [])
                    .filter((t) => t?.featureKey && t?.endsAt && new Date(t.endsAt) > new Date())
                    .map((t) => ({
                        featureKey: t.featureKey,
                        startsAt: t.startsAt || null,
                        endsAt: t.endsAt,
                        requestId: t.requestId || null,
                    })),
                // Form clip retention in days; null keeps clips (services/coaching/formClips).
                formClipDays: tenant.settings?.coaching?.formClipDays === null ? null : (tenant.settings?.coaching?.formClipDays ?? 7),
                featureVisibility: {
                    showOutOfPlan: Array.isArray(tenant.featureVisibility?.showOutOfPlan)
                        ? tenant.featureVisibility.showOutOfPlan
                        : [],
                },
                roleOverrides: tenant.roleOverrides || { add: [], remove: [] },
                limitOverrides: tenant.limitOverrides || {},
                effectiveFeatures,
                effectiveRoles,
                effectiveLimits,
                trialEndsAt: tenant.trialEndsAt,
                currentPeriodEnd: tenant.currentPeriodEnd,
                dunning: tenant.dunning || null,
                billingProfile: tenant.billingProfile || null,
                overLimits,
                billingProviderCustomerId: tenant.billingProviderCustomerId,
                tags: tenant.tags || [],
                slugHistory: tenant.slugHistory || [],
                settings: settingsWithoutSecrets(tenant.settings),
                createdAt: tenant.createdAt,
                updatedAt: tenant.updatedAt,
                isSoftDeleted: tenant.isSoftDeleted,
                softDeletedAt: tenant.softDeletedAt,
                purgeScheduledAt: tenant.purgeScheduledAt,
            },
            usage: {
                members: memberCount,
                staff: staffCount,
                branches: branchCount,
                storageBytes,
                storageGb: Math.round((storageBytes / (1024 * 1024 * 1024)) * 100) / 100,
                storageLimitGb,
                monthlyWhatsApp: monthlyWhatsAppCount,
            },
            notes,
            recentAudit,
            recentLedger,
        });
    } catch (err) {
        logger.error("platform", "getTenantDetail failed", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Safe Onboarding Endpoint
 * Creates Tenant, Owner user with one-time invite token, and initial subscription/ledger.
 * POST /api/platform/tenants
 */
async function onboardTenant(req, res) {
    try {
        const {
            name,
            slug,
            ownerName,
            ownerEmail,
            ownerUsername,
            // New: typeKey + periodMonths. Legacy planKey/cycle still accepted briefly.
            typeKey,
            periodMonths: rawPeriodMonths,
            planKey,
            cycle = "monthly",
            intervalCount: rawIntervalCount = 1,
            trialDays = 0,
            isLifetime = false,
            amountPaid = 0,
            priceOverride: rawPriceOverride,
            tags = [],
            settings = {},
            purpose,
        } = req.body;

        const isShowcase = purpose === "showcase";

        if (!name || !slug || !ownerName || !ownerEmail) {
            return res.status(400).json({ message: "name, slug, ownerName, and ownerEmail are required" });
        }

        const normalizedSlug = slug.trim().toLowerCase();
        if (!/^[a-z0-9-]+$/.test(normalizedSlug)) {
            return res.status(400).json({
                message: "Slug must contain only lowercase alphanumeric characters and hyphens",
            });
        }

        // Check uniqueness across slug and slugHistory
        const existingTenant = await Tenant.findOne({
            $or: [{ slug: normalizedSlug }, { "slugHistory.slug": normalizedSlug }],
        });
        if (existingTenant) {
            return res.status(400).json({ message: `Slug '${normalizedSlug}' is already taken` });
        }

        if (isLifetime || cycle === "lifetime") {
            return res.status(400).json({
                code: "LIFETIME_DISABLED",
                message: "Lifetime subscriptions are no longer available",
            });
        }

        const resolvedTypeKey = String(typeKey || planKey || "gym")
            .trim()
            .toLowerCase()
            .replace(/^academies$/, "academy");

        const tenantType = await TenantType.findOne({ key: resolvedTypeKey, isActive: true });
        if (!tenantType) {
            return res.status(400).json({ message: `Tenant type '${resolvedTypeKey}' not found` });
        }

        let periodMonths = Number(rawPeriodMonths);
        if (![3, 6, 12].includes(periodMonths)) {
            // Derive from legacy cycle/intervalCount when periodMonths omitted.
            const intervalCount = Math.max(1, Math.floor(Number(rawIntervalCount) || 1));
            if (cycle === "yearly") periodMonths = 12;
            else if (intervalCount === 3 || intervalCount === 6 || intervalCount === 12) periodMonths = intervalCount;
            else periodMonths = 3;
        }

        let priceOverride = null;
        if (rawPriceOverride && rawPriceOverride.amount != null) {
            const amount = Number(rawPriceOverride.amount);
            if (!Number.isFinite(amount) || amount < 0) {
                return res.status(400).json({ message: "priceOverride.amount must be a non-negative number" });
            }
            priceOverride = {
                amount,
                currency: BILLING_CURRENCY,
                note: String(rawPriceOverride.note || "").slice(0, 500),
                updatedAt: new Date(),
            };
        }

        const normalizedEmail = normalizeEmail(ownerEmail);
        await assertEmailAvailable(normalizedEmail);

        // Calculate trial or period dates (0 / omitted = no trial, start billing package now)
        const now = new Date();
        const days = Math.max(0, Math.floor(Number(trialDays) || 0));
        let status = "trial";
        let trialEndsAt = null;
        let currentPeriodEnd = null;

        const billing = {
            periodMonths,
            cycle: periodMonths === 12 ? "yearly" : "monthly",
            intervalCount: periodMonths === 12 ? 1 : periodMonths,
            priceOverride,
            lifetime: {},
        };

        if (days > 0) {
            trialEndsAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
        } else {
            const activated = activateBillingPeriod(
                { status: "active", billing, currentPeriodEnd: null },
                {
                    cycle: billing.cycle,
                    intervalCount: billing.intervalCount,
                    periodMonths,
                    now,
                }
            );
            status = activated.status;
            currentPeriodEnd = activated.currentPeriodEnd;
        }

        // Create Tenant
        const tenant = await Tenant.create({
            name: name.trim(),
            slug: normalizedSlug,
            status,
            tenantTypeId: tenantType._id,
            planId: null,
            trialEndsAt,
            currentPeriodEnd,
            billing,
            tags,
            purpose: isShowcase ? "showcase" : "customer",
            settings: {
                branding: {
                    ...(settings.branding || {}),
                    ...(isShowcase ? { palette: { ...SHOWCASE_PALETTE } } : {}),
                },
                locale: {
                    ...(settings.locale || {}),
                    currency: BILLING_CURRENCY,
                    timezone: settings.locale?.timezone || "Africa/Cairo",
                },
            },
        });

        applyDefaultRoleAccess(tenant, tenantType, { force: true });
        await tenant.save();

        // Generate secure temporary random password for user creation
        const temporaryPassword = crypto.randomBytes(16).toString("hex") + "A1!";
        const passwordHash = await hashPassword(temporaryPassword);

        // Create Owner User inside tenant context so tenantPlugin stamps correctly
        const ownerUser = await runWithTenant(
            { tenantId: String(tenant._id), tenantSlug: tenant.slug },
            async () => {
                const username = await resolveUsername(User, tenant, {
                    name: ownerName,
                    email: normalizedEmail,
                    username: ownerUsername,
                });
                const { membershipShape } = require("../utils/staffMembership");
                return User.create({
                    tenantId: tenant._id,
                    name: ownerName.trim(),
                    email: normalizedEmail,
                    username,
                    password: passwordHash,
                    role: "Owner",
                    canAccessAllLocations: true,
                    allowedLocationIds: [],
                    memberships: [
                        membershipShape({
                            tenantId: tenant._id,
                            role: "Owner",
                            canAccessAllLocations: true,
                            allowedLocationIds: [],
                        }),
                    ],
                });
            }
        );

        // Attach owner to tenant
        tenant.ownerUserId = ownerUser._id;
        await tenant.save();

        // Bootstrap Main branch so members always have a home location
        try {
            const { ensureMainLocation } = require("./locationController");
            await runWithTenant(
                { tenantId: String(tenant._id), tenantSlug: tenant.slug },
                () => ensureMainLocation(tenant._id)
            );
        } catch (locErr) {
            logger.warn("platform", "Main location bootstrap failed during onboard", {
                tenantId: String(tenant._id),
                error: locErr.message,
            });
        }

        // One-time invite token (72h). Raw token is emailed and returned once; only the hash is stored.
        const issued = await passwordSetup.issueToken({
            userId: ownerUser._id,
            tenantId: tenant._id,
            email: ownerUser.email,
            purpose: "invite",
            hours: passwordSetup.INVITE_HOURS,
        });
        const inviteToken = issued.token;
        const inviteUrl = passwordSetup.relativeUrl(inviteToken, ownerUser.email);

        try {
            await mailer.sendInvite({
                to: ownerUser.email,
                name: ownerUser.name,
                gymName: tenant.name,
                setupUrl: passwordSetup.absoluteUrl(inviteToken, ownerUser.email),
            });
        } catch (mailErr) {
            logger.warn("mail", "Owner invite email failed", { error: mailErr.message });
        }

        // Audit must never drop the invite response (QA F01)
        try {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "tenant_status_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: tenant._id.toString(),
                meta: {
                    action: "tenant_onboarded",
                    tenantName: tenant.name,
                    slug: tenant.slug,
                    ownerEmail: ownerUser.email,
                    typeKey: tenantType.key,
                    planKey: tenantType.key,
                    periodMonths: tenant.billing.periodMonths,
                    cycle: tenant.billing.cycle,
                    onboardedBy: req.platformUser.email,
                },
            });
        } catch (auditErr) {
            logger.error("platform", "onboardTenant audit failed (invite still returned)", {
                tenantId: String(tenant._id),
                error: auditErr.message,
            });
        }

        res.status(201).json({
            message: "Tenant onboarded successfully",
            tenant: {
                id: tenant._id,
                name: tenant.name,
                slug: tenant.slug,
                status: tenant.status,
                purpose: tenant.purpose === "showcase" ? "showcase" : "customer",
                typeKey: tenantType.key,
                planKey: tenantType.key,
                periodMonths: tenant.billing.periodMonths,
                cycle: tenant.billing.cycle,
            },
            owner: {
                id: ownerUser._id,
                name: ownerUser.name,
                email: ownerUser.email,
                username: ownerUser.username,
            },
            invite: {
                inviteToken,
                inviteUrl,
                expiresInHours: issued.expiresInHours,
            },
        });
    } catch (err) {
        if (replyIfConflict(res, err)) return;
        if (err.statusCode && err.statusCode < 500) {
            return res.status(err.statusCode).json({
                code: err.code,
                message: err.message,
                field: err.field,
            });
        }
        logger.error("platform", "onboardTenant error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Lifecycle Actions on Tenant (Suspend, Reactivate, Cancel, Extend Trial, Overrides, etc.)
 * Every action requires a mandatory `reason` field and writes an append-only AuditLog.
 * PATCH /api/platform/tenants/:id/lifecycle
 */
async function updateTenantLifecycle(req, res) {
    try {
        const { id } = req.params;
        const { action, reason, ...payload } = req.body;

        if (!action) {
            return res.status(400).json({ message: "Lifecycle 'action' is required" });
        }

        if (!reason || !reason.trim()) {
            return res.status(400).json({
                message: "Mandatory 'reason' field is required for all tenant lifecycle actions",
            });
        }

        const tenant = await populateEntitlement(Tenant.findById(id));
        if (!tenant) return res.status(404).json({ message: "Tenant not found" });
        const entitlement = entitlementFromTenant(tenant) || tenant.planId;

        const beforeState = {
            status: tenant.status,
            planKey: entitlement?.key,
            cycle: tenant.billing?.cycle,
            trialEndsAt: tenant.trialEndsAt,
            slug: tenant.slug,
            featureOverrides: tenant.featureOverrides,
            featureVisibility: tenant.featureVisibility || { showOutOfPlan: [] },
            roleOverrides: tenant.roleOverrides,
            limitOverrides: tenant.limitOverrides,
            entitlementPolicy: tenant.billing?.lifetime?.entitlementPolicy,
        };

        const afterState = {};

        switch (action) {
            case "suspend":
                if (tenant.isSoftDeleted) {
                    return res.status(400).json({ message: "This gym is cancelled. Reactivate it before suspending it." });
                }
                tenant.status = "suspended";
                afterState.status = "suspended";
                break;

            case "reactivate":
                tenant.status = "active";
                clearDunning(tenant);
                afterState.status = "active";
                // Undo a cancellation fully: a soft-deleted gym is hidden from the tenant
                // list and analytics, and rename/billing/purpose refuse it.
                if (tenant.isSoftDeleted) {
                    undoCancellation(tenant);
                    afterState.isSoftDeleted = false;
                    afterState.purgeScheduledAt = null;
                }
                break;

            case "mark_past_due": {
                if (tenant.billing?.cycle === "lifetime") {
                    return res.status(400).json({ message: "Lifetime tenants cannot be marked past due" });
                }
                if (!["active", "trial"].includes(tenant.status)) {
                    return res.status(400).json({ message: `Cannot mark a ${tenant.status} tenant as past due` });
                }
                const { gracePeriodDays: defaultGrace } = await loadDunningSchedule();
                const requested = parseInt(payload.gracePeriodDays, 10);
                const gracePeriodDays = Number.isInteger(requested) && requested >= 0 && requested <= 60 ? requested : defaultGrace;
                applyPastDue(tenant, { gracePeriodDays, markedBy: "platform" });
                afterState.status = "past_due";
                afterState.graceEndsAt = tenant.dunning.graceEndsAt;
                break;
            }

            case "cancel": {
                tenant.status = "cancelled";
                tenant.isSoftDeleted = true;
                tenant.softDeletedAt = new Date();
                const retentionDays = parseInt(process.env.PLATFORM_TENANT_RETENTION_DAYS, 10) || 90;
                tenant.purgeScheduledAt = new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000);
                afterState.status = "cancelled";
                afterState.purgeScheduledAt = tenant.purgeScheduledAt;
                break;
            }

            case "extend_trial": {
                const days = parseTrialDays(payload.days);
                if (!days) {
                    return res.status(400).json({ message: `Trial days must be a whole number from 1 to ${MAX_TRIAL_DAYS}` });
                }
                if (hasPaidPeriod(tenant)) {
                    return res.status(400).json({
                        code: "SUBSCRIPTION_ACTIVE",
                        message: "This gym has a running subscription, and a trial would replace it. Issue a complimentary grant to add free time.",
                    });
                }
                extendTrial(tenant, days);
                afterState.trialEndsAt = tenant.trialEndsAt;
                afterState.status = "trial";
                break;
            }

            case "change_plan": {
                if (tenant.tenantTypeId) {
                    return res.status(400).json({ message: "This gym follows a gym type, not a plan. Change its type instead." });
                }
                const { newPlanKey, newPlanId } = payload;
                const newPlan = newPlanKey
                    ? await Plan.findOne({ key: newPlanKey })
                    : await Plan.findById(newPlanId);
                if (!newPlan) return res.status(400).json({ message: "Plan not found" });
                const { overages } = await assessLimitChange(tenant, { plan: newPlan });
                if (overages.length && payload.force !== true) {
                    return res.status(409).json(overLimitResponse(overages, newPlan.name));
                }
                tenant.planId = newPlan._id;
                afterState.planKey = newPlan.key;
                if (overages.length) afterState.overLimits = overages;
                break;
            }

            case "change_type": {
                const newType = await TenantType.findOne({ key: String(payload.newTypeKey || ""), isActive: true });
                if (!newType) return res.status(400).json({ message: "Gym type not found" });
                const { overages } = await assessLimitChange(tenant, { plan: newType });
                if (overages.length && payload.force !== true) {
                    return res.status(409).json(overLimitResponse(overages, newType.name));
                }
                if (refusedByDeposit(tenant, newType, res)) return;
                // Role access still on the old type's defaults follows the new type; a customised one stays.
                const savedAccess = JSON.parse(JSON.stringify(tenant.roleAccess || null));
                const untouched = isDeepStrictEqual(
                    savedAccess,
                    roleAccessFromTypeDefaults(tenant.tenantTypeId?.defaultRoleAccess)
                );
                applyDefaultRoleAccess(tenant, newType, { force: untouched });
                tenant.tenantTypeId = newType._id;
                afterState.planKey = newType.key;
                if (overages.length) afterState.overLimits = overages;
                break;
            }

            case "change_cycle": {
                const { newCycle } = payload;
                if (!["monthly", "yearly"].includes(newCycle)) {
                    return res.status(400).json({ message: "Invalid cycle. Must be monthly or yearly." });
                }
                tenant.billing.cycle = newCycle;
                tenant.billing.periodMonths = newCycle === "yearly" ? 12 : 3;
                tenant.billing.intervalCount = newCycle === "yearly" ? 1 : 3;
                afterState.cycle = newCycle;
                break;
            }

            case "change_overrides": {
                if (payload.featureOverrides) {
                    const { next, unknown } = await cleanOverrides(
                        payload.featureOverrides, beforeState.featureOverrides, unknownFeatures
                    );
                    if (unknown.length) {
                        return res.status(400).json({ code: "INVALID_FEATURE", message: `Unknown feature key: ${unknown.join(", ")}` });
                    }
                    tenant.featureOverrides = next;
                    tenant.markModified("featureOverrides");
                    afterState.featureOverrides = tenant.featureOverrides;
                }
                if (payload.roleOverrides) {
                    const { next, unknown } = await cleanOverrides(
                        payload.roleOverrides, beforeState.roleOverrides,
                        async (roles) => roles.filter((role) => !STAFF_ROLES.includes(role))
                    );
                    if (unknown.length) {
                        return res.status(400).json({ code: "INVALID_ROLE", message: `Unknown role: ${unknown.join(", ")}` });
                    }
                    tenant.roleOverrides = next;
                    afterState.roleOverrides = next;
                }
                if (payload.limitOverrides) {
                    const limitOverrides = cleanLimitOverrides(payload.limitOverrides);
                    if (!limitOverrides) {
                        return res.status(400).json({ message: "Limits must be whole numbers of 0 or more, or empty" });
                    }
                    const { overages } = await assessLimitChange(tenant, {
                        plan: entitlement,
                        limitOverrides,
                    });
                    if (overages.length && payload.force !== true) {
                        return res.status(409).json(overLimitResponse(overages));
                    }
                    if (overages.length) afterState.overLimits = overages;
                    tenant.limitOverrides = limitOverrides;
                    afterState.limitOverrides = limitOverrides;
                }
                break;
            }

            // Form clips: days kept (1-365), or null to keep them until the member deletes them.
            case "set_form_clip_days": {
                const days = payload.formClipDays;
                if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 365)) {
                    return res.status(400).json({ message: "formClipDays must be 1 to 365 days, or null to keep clips" });
                }
                beforeState.formClipDays = tenant.settings?.coaching?.formClipDays ?? 7;
                tenant.set("settings.coaching.formClipDays", days);
                afterState.formClipDays = days;
                break;
            }

            case "change_feature_visibility": {
                const raw = payload.featureVisibility?.showOutOfPlan;
                if (!Array.isArray(raw)) {
                    return res.status(400).json({
                        message: "featureVisibility.showOutOfPlan must be an array of feature keys",
                    });
                }
                const normalized = [];
                const seen = new Set();
                for (const entry of raw) {
                    const key = String(entry || "").trim().toLowerCase();
                    if (!key || seen.has(key)) continue;
                    if (!isKnownFeature(key)) {
                        return res.status(400).json({
                            code: "INVALID_FEATURE",
                            message: `Unknown feature key: ${key}`,
                        });
                    }
                    seen.add(key);
                    normalized.push(key);
                }
                if (!tenant.featureVisibility) tenant.featureVisibility = { showOutOfPlan: [] };
                tenant.featureVisibility.showOutOfPlan = normalized;
                tenant.markModified("featureVisibility");
                afterState.featureVisibility = { showOutOfPlan: normalized };
                break;
            }

            case "change_entitlement_policy": {
                const { entitlementPolicy } = payload;
                if (!["follow_tier", "snapshot"].includes(entitlementPolicy)) {
                    return res.status(400).json({ message: "Invalid entitlement policy" });
                }
                tenant.billing.lifetime.entitlementPolicy = entitlementPolicy;
                afterState.entitlementPolicy = entitlementPolicy;
                break;
            }

            case "change_slug": {
                const { newSlug } = payload;
                if (!newSlug || !/^[a-z0-9-]+$/.test(newSlug.trim().toLowerCase())) {
                    return res.status(400).json({ message: "Valid slug format required" });
                }
                const normalized = newSlug.trim().toLowerCase();
                const existing = await Tenant.findOne({
                    _id: { $ne: tenant._id },
                    $or: [{ slug: normalized }, { "slugHistory.slug": normalized }],
                });
                if (existing) {
                    return res.status(400).json({ message: `Slug '${normalized}' already in use` });
                }

                // Add old slug to slugHistory
                tenant.slugHistory.push({
                    slug: tenant.slug,
                    changedAt: new Date(),
                    changedBy: req.platformUser.id,
                });
                tenant.slug = normalized;
                afterState.slug = normalized;
                break;
            }

            case "transfer_ownership": {
                const { newOwnerUserId } = payload;
                const newOwner = await User.findOne(staffScopeFilter(tenant._id, { _id: newOwnerUserId }));
                if (!newOwner) {
                    return res.status(400).json({ message: "New owner user not found in this gym" });
                }
                if (newOwner.isBlocked) {
                    return res.status(400).json({ message: "This account is locked or suspended. Unlock it before making it the owner." });
                }
                upsertMembership(newOwner, { tenantId: tenant._id, role: "Owner", canAccessAllLocations: true });
                newOwner.featureAccess = { grants: [], revokes: [] };
                newOwner.accessOverrides = { add: [], remove: [] };
                syncLegacyFields(newOwner);
                bumpTokenVersion(newOwner);
                await newOwner.save();
                invalidateAuthContext({ userId: newOwner._id, tenantId: tenant._id });
                tenant.ownerUserId = newOwner._id;
                afterState.ownerUserId = newOwner._id.toString();
                break;
            }

            default:
                return res.status(400).json({ message: `Unknown lifecycle action: ${action}` });
        }

        await tenant.save();
        refreshTenantCaches(tenant._id);

        if (action === "suspend") {
            const ownerMail = require("../services/ownerMail");
            await ownerMail.notifySuspended(tenant);
        }

        // Write append-only audit trail
        await writePlatformAudit({
            tenantId: tenant._id,
            action: action === "mark_past_due" ? "tenant_marked_past_due" : "tenant_status_updated",
            actor: req.platformUser.id,
            targetType: "tenant",
            targetId: tenant._id.toString(),
            meta: {
                lifecycleAction: action,
                beforeState,
                afterState,
                reason,
                actorEmail: req.platformUser.email,
            },
            req,
        });

        res.json({
            message: `Tenant action '${action}' applied successfully`,
            tenant: {
                id: tenant._id,
                name: tenant.name,
                slug: tenant.slug,
                status: tenant.status,
                billing: tenant.billing,
                trialEndsAt: tenant.trialEndsAt,
                featureOverrides: tenant.featureOverrides,
                featureVisibility: tenant.featureVisibility || { showOutOfPlan: [] },
                roleOverrides: tenant.roleOverrides,
                limitOverrides: tenant.limitOverrides,
            },
        });
    } catch (err) {
        logger.error("platform", "updateTenantLifecycle failed", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Add Internal Note to Tenant
 * POST /api/platform/tenants/:id/notes
 */
async function addTenantNote(req, res) {
    try {
        const { text, pinned } = req.body;
        if (!text || !text.trim()) {
            return res.status(400).json({ message: "Note text is required" });
        }

        const note = await TenantNote.create({
            tenantId: req.params.id,
            authorId: req.platformUser.id,
            authorName: req.platformUser.name,
            authorEmail: req.platformUser.email,
            text: text.trim(),
            pinned: Boolean(pinned),
        });

        res.status(201).json(note);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Delete Internal Note
 * DELETE /api/platform/tenants/:id/notes/:noteId
 */
async function deleteTenantNote(req, res) {
    try {
        const note = await TenantNote.findOneAndDelete({
            _id: req.params.noteId,
            tenantId: req.params.id,
        });
        if (!note) return res.status(404).json({ message: "Note not found" });
        res.json({ message: "Note deleted successfully" });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Update Tenant Tags
 * PATCH /api/platform/tenants/:id/tags
 */
async function updateTenantTags(req, res) {
    try {
        const { tags } = req.body;
        if (!Array.isArray(tags)) {
            return res.status(400).json({ message: "Tags must be an array of strings" });
        }

        const tenant = await Tenant.findByIdAndUpdate(
            req.params.id,
            { $set: { tags: tags.map((t) => String(t).trim()).filter(Boolean) } },
            { new: true }
        );

        if (!tenant) return res.status(404).json({ message: "Tenant not found" });
        res.json({ message: "Tags updated", tags: tenant.tags });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Bulk Tenant Actions (dry-run preview or execute)
 * POST /api/platform/tenants/bulk
 */
async function bulkTenantActions(req, res) {
    try {
        const { action, tenantIds, previewOnly = true, payload = {}, reason } = req.body;
        if (!action || !Array.isArray(tenantIds) || !tenantIds.length) {
            return res.status(400).json({ message: "action and non-empty tenantIds array are required" });
        }

        if (!BULK_ACTIONS.includes(action)) {
            return res.status(400).json({ message: `Unknown bulk action: ${action}` });
        }

        // Hard cap on batch size
        const MAX_BATCH_SIZE = 100;
        if (tenantIds.length > MAX_BATCH_SIZE) {
            return res.status(400).json({
                message: `Batch size exceeds maximum limit of ${MAX_BATCH_SIZE} tenants`,
            });
        }

        if (!previewOnly && (!reason || !reason.trim())) {
            return res.status(400).json({ message: "Mandatory 'reason' required to execute bulk action" });
        }

        const trialDays = action === "extend_trial" ? parseTrialDays(payload.days) : null;
        if (action === "extend_trial" && !previewOnly && !trialDays) {
            return res.status(400).json({ message: `Trial days must be a whole number from 1 to ${MAX_TRIAL_DAYS}` });
        }

        const tenants = await Tenant.find({ _id: { $in: tenantIds } }).select(
            "name slug status trialEndsAt ownerUserId currentPeriodEnd dunning isSoftDeleted softDeletedAt purgeScheduledAt"
        );

        if (previewOnly) {
            return res.json({
                message: `Previewing bulk ${action} for ${tenants.length} tenants`,
                tenantCount: tenants.length,
                action,
                sampleTenants: tenants.slice(0, 5).map((t) => ({ id: t._id, name: t.name, status: t.status })),
                proposedChanges: payload,
            });
        }

        // Execute bulk action
        let modifiedCount = 0;
        const skipped = [];
        for (const t of tenants) {
            if (action === "extend_trial" ? hasPaidPeriod(t) : t.isSoftDeleted) {
                skipped.push(t.name);
                continue;
            }
            if (action === "extend_trial") {
                extendTrial(t, trialDays);
                await t.save();
                modifiedCount++;
            } else {
                t.status = "suspended";
                await t.save();
                modifiedCount++;
                const ownerMail = require("../services/ownerMail");
                await ownerMail.notifySuspended(t);
            }

            await AuditLog.create({
                tenantId: t._id,
                action: "tenant_status_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: t._id.toString(),
                meta: {
                    bulkAction: action,
                    reason,
                    payload,
                },
            });
        }

        res.json({
            message: `Bulk ${action} executed successfully on ${modifiedCount} tenants`
                + (skipped.length
                    ? `. Skipped ${skipped.join(", ")}: ${action === "extend_trial" ? "subscription is running" : "already cancelled"}`
                    : ""),
            modifiedCount,
            skipped,
        });
    } catch (err) {
        logger.error("platform", "bulkTenantActions error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Rename a tenant (gym display/system name).
 * PATCH /api/platform/tenants/:id/name
 * Body: { name: string }
 */
async function updateTenantName(req, res) {
    try {
        const name = String(req.body?.name || "").trim();
        if (!name) {
            return res.status(400).json({ message: "Gym name is required" });
        }
        if (name.length > 120) {
            return res.status(400).json({ message: "Gym name must not exceed 120 characters" });
        }

        const tenant = await Tenant.findById(req.params.id);
        if (!tenant || tenant.isSoftDeleted) {
            return res.status(404).json({ message: "Tenant not found" });
        }

        const previousName = tenant.name;
        if (previousName === name) {
            return res.json({
                message: "Gym name unchanged",
                tenant: { id: tenant._id, name: tenant.name },
            });
        }

        tenant.name = name;
        await tenant.save();
        invalidateTenantCache(tenant._id, "tenant");

        try {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "tenant_status_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: tenant._id.toString(),
                meta: {
                    action: "tenant_name_updated",
                    from: previousName,
                    to: name,
                    updatedBy: req.platformUser.email,
                },
            });
        } catch (auditErr) {
            logger.error("platform", "updateTenantName audit failed", {
                tenantId: String(tenant._id),
                error: auditErr.message,
            });
        }

        res.json({
            message: "Gym name updated",
            tenant: { id: tenant._id, name: tenant.name },
        });
    } catch (err) {
        logger.error("platform", "updateTenantName error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/** The gym's open deposit follows its new price; answers 400 when the money paid already covers it. */
function refusedByDeposit(tenant, tenantType, res) {
    const { amount } = resolveAmountDue(tenant, tenantType);
    if (rebaseOpenDeposit(tenant, { requiredAmount: amount })) return false;
    res.status(400).json({
        code: "DEPOSIT_COVERS_PRICE",
        message: `This gym already paid a deposit of ${tenant.billing.deposit.paidAmount} EGP, which covers the new price of ${amount} EGP. Settle or refund the deposit first.`,
    });
    return true;
}

/**
 * Update tenant billing period and/or per-tenant price override.
 * PATCH /api/platform/tenants/:id/billing
 * Body: { periodMonths?: 3|6|12, priceOverride?: { amount, note } | null }
 */
async function updateTenantBilling(req, res) {
    try {
        const tenant = await Tenant.findById(req.params.id).populate("tenantTypeId");
        if (!tenant || tenant.isSoftDeleted) {
            return res.status(404).json({ message: "Tenant not found" });
        }
        if (!tenant.billing) tenant.billing = {};

        const { periodMonths: rawPeriod, priceOverride: rawOverride } = req.body || {};
        if (rawPeriod !== undefined) {
            const periodMonths = Number(rawPeriod);
            if (![3, 6, 12].includes(periodMonths)) {
                return res.status(400).json({ message: "periodMonths must be 3, 6, or 12" });
            }
            tenant.billing.periodMonths = periodMonths;
            if (tenant.billing.cycle !== "lifetime") {
                tenant.billing.cycle = periodMonths === 12 ? "yearly" : "monthly";
                tenant.billing.intervalCount = periodMonths === 12 ? 1 : periodMonths;
            }
        }

        if (rawOverride !== undefined) {
            if (rawOverride === null) {
                tenant.billing.priceOverride = null;
            } else {
                const amount = Number(rawOverride.amount);
                if (!Number.isFinite(amount) || amount < 0) {
                    return res.status(400).json({ message: "priceOverride.amount must be a non-negative number" });
                }
                tenant.billing.priceOverride = {
                    amount,
                    currency: BILLING_CURRENCY,
                    note: String(rawOverride.note || "").slice(0, 500),
                    updatedAt: new Date(),
                };
            }
        }

        if (refusedByDeposit(tenant, tenant.tenantTypeId, res)) return;
        tenant.markModified("billing");
        await tenant.save();
        invalidateTenantCache(tenant._id, "tenant");

        const amountDue = resolveAmountDue(tenant, tenant.tenantTypeId);
        res.json({
            message: "Tenant billing updated",
            billing: {
                periodMonths: resolvePeriodMonths(tenant),
                cycle: tenant.billing.cycle,
                intervalCount: tenant.billing.intervalCount,
                priceOverride: tenant.billing.priceOverride || null,
                amountDue,
            },
        });
    } catch (err) {
        logger.error("platform", "updateTenantBilling error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Mark or unmark a tenant as a locked Forma showcase workspace.
 * PATCH /api/platform/tenants/:id/purpose
 * Body: { purpose: "showcase" | "customer" }
 */
async function updateTenantPurpose(req, res) {
    try {
        const purpose = req.body?.purpose;
        if (purpose !== "showcase" && purpose !== "customer") {
            return res.status(400).json({ message: "purpose must be showcase or customer" });
        }

        const tenant = await Tenant.findById(req.params.id);
        if (!tenant || tenant.isSoftDeleted) {
            return res.status(404).json({ message: "Tenant not found" });
        }

        const previous = tenant.purpose === "showcase" ? "showcase" : "customer";
        applyShowcasePurpose(tenant, purpose);
        await tenant.save();
        invalidateTenantCache(tenant._id, "tenant");

        try {
            await AuditLog.create({
                tenantId: tenant._id,
                action: "tenant_status_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: tenant._id.toString(),
                meta: {
                    action: "tenant_purpose_updated",
                    from: previous,
                    to: tenant.purpose,
                    tenantName: tenant.name,
                    updatedBy: req.platformUser.email,
                },
            });
        } catch (auditErr) {
            logger.error("platform", "updateTenantPurpose audit failed", {
                tenantId: String(tenant._id),
                error: auditErr.message,
            });
        }

        res.json({
            message: tenant.purpose === "showcase"
                ? "Tenant marked as a showcase. Its saved colors stay in effect."
                : "Tenant set back to a customer gym.",
            tenant: {
                id: tenant._id,
                purpose: tenant.purpose,
                brandingLocked: false,
            },
        });
    } catch (err) {
        logger.error("platform", "updateTenantPurpose error", { error: err.message });
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

module.exports = {
    getTenants,
    getTenantDetail,
    onboardTenant,
    updateTenantName,
    updateTenantPurpose,
    updateTenantBilling,
    updateTenantLifecycle,
    addTenantNote,
    deleteTenantNote,
    updateTenantTags,
    bulkTenantActions,
    getTenantStorageBytes,
};
