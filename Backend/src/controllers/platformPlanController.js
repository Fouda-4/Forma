const mongoose = require("mongoose");
const Plan = require("../models/Plan");
const Feature = require("../models/Feature");
const featureRollout = require("../services/featureRollout");
const PlanPrice = require("../models/PlanPrice");
const Coupon = require("../models/Coupon");
const Tenant = require("../models/Tenant");
const BillingEvent = require("../models/BillingEvent");
const { writePlatformAudit } = require("../utils/audit");
const { parsePagination, buildPagination } = require("../utils/pagination");
const logger = require("../utils/logger");
const { BILLING_CURRENCY } = require("../config/currency");
const {
    FEATURES,
    FEATURE_BY_KEY,
    CATEGORIES,
    RETIRED_FEATURES,
    catalogEntry,
    registryMeta,
    MODULE_GROUPS,
} = require("../config/featureRegistry");
const featureSync = require("../services/featureSync");
const { escapeRegex } = require("../utils/username");

const DEFAULT_FEATURES = FEATURES.map(catalogEntry);

const SYSTEM_ROLES = [
    {
        key: "Owner",
        name: "Gym Owner",
        description: "Full administrative access to gym operations, financial reports, settings, and staff management.",
        defaultTier: "basic",
        category: "Management",
    },
    {
        key: "Receptionist",
        name: "Front Desk Receptionist",
        description: "Handles member check-ins, barcode scans, daily visitor inquiries, and basic renewals.",
        defaultTier: "basic",
        category: "Operations",
    },
    {
        key: "Coach",
        name: "Fitness Coach / Trainer",
        description: "Views assigned trainees, logs private sessions, and records member training progress.",
        defaultTier: "basic",
        category: "Coaching",
    },
    {
        key: "Head Coach",
        name: "Head Coach / Fitness Manager",
        description: "Oversees fitness coaches, assigns personal trainers, and manages session schedules.",
        defaultTier: "basic",
        category: "Coaching",
    },
    {
        key: "Accountant",
        name: "Gym Accountant / Cashier",
        description: "Manages daily cash drawer, payment vouchers, ledger expenses, and tax/invoice reconciliation.",
        defaultTier: "gold",
        category: "Finance",
    },
    {
        key: "Sales",
        name: "Sales Representative",
        description: "Manages inbound leads, calls prospects, books gym tours, and logs sale opportunities.",
        defaultTier: "gold",
        category: "Sales",
    },
    {
        key: "Sales Manager",
        name: "Commercial / Sales Manager",
        description: "Sets sales quotas, reassigns leads across sales reps, and reviews pipeline conversion funnels.",
        defaultTier: "gold",
        category: "Sales",
    },
    {
        key: "General Manager",
        name: "General Manager",
        description: "Runs day-to-day gym operations. The owner chooses which areas this role can use.",
        defaultTier: "gold",
        category: "Management",
    },
    {
        key: "Retail",
        name: "Retail / Bar & Shop",
        description: "Rings up bar, food, supplement, and towel sales. Owners can grant vendors, stock, and revenue access.",
        defaultTier: "basic",
        category: "Operations",
    },
];

// ==========================================
// 1. Feature Catalog & Roles Management
// ==========================================

/** Keeps the catalog in step with config/featureRegistry. Once per process. */
async function ensureDefaultFeatures() {
    try {
        await featureSync.ensureSynced();
    } catch (_) {
        // Non-blocking in case of race condition
    }
}

/** Registry metadata (pages / kind / module group) merged onto a catalog document. */
function withRegistryMeta(feature) {
    const plain = typeof feature.toObject === "function" ? feature.toObject() : feature;
    return { ...plain, ...registryMeta(plain.key) };
}

async function getFeatures(_req, res) {
    try {
        await ensureDefaultFeatures();
        const features = await Feature.find({ key: { $nin: RETIRED_FEATURES } })
            .populate("rollout.pilotTenantIds", "slug name")
            .sort({ category: 1, name: 1 });
        res.json(features.map(withRegistryMeta));
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/** Module family catalog + helpers for admin open/close UIs. */
async function getModuleGroups(_req, res) {
    try {
        res.json({
            groups: MODULE_GROUPS,
            features: FEATURES.map((feature) => ({
                key: feature.key,
                kind: feature.kind,
                moduleGroup: feature.moduleGroup,
                name: feature.name,
            })),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function getRoles(_req, res) {
    try {
        res.json(SYSTEM_ROLES);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function createFeature(req, res) {
    try {
        const { key, name, description, category, isCore, isActive } = req.body;
        if (!key || !name) {
            return res.status(400).json({ message: "Feature key and name are required" });
        }

        const normalizedKey = key.trim().toLowerCase();
        const existing = await Feature.findOne({ key: normalizedKey });
        if (existing) {
            return res.status(400).json({ message: `Feature key '${normalizedKey}' already exists` });
        }

        const feature = await Feature.create({
            key: normalizedKey,
            name: name.trim(),
            description: description || "",
            category: category || "core",
            isCore: Boolean(isCore),
            isActive: isActive !== false,
        });

        res.status(201).json(feature);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Validates a rollout payload. Pilot gyms may be given as ids or slugs.
 */
async function parseRollout(rollout) {
    if (!rollout || typeof rollout !== "object") return { error: "rollout must be an object" };
    const mode = rollout.mode || "all";
    if (!featureRollout.MODES.includes(mode)) {
        return { error: `rollout.mode must be one of: ${featureRollout.MODES.join(", ")}` };
    }
    const percentage = Number(rollout.percentage ?? 0);
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
        return { error: "rollout.percentage must be between 0 and 100" };
    }

    const refs = Array.isArray(rollout.pilotTenants) ? rollout.pilotTenants : rollout.pilotTenantIds || [];
    const cleaned = [...new Set(refs.map((ref) => String(ref).trim().toLowerCase()).filter(Boolean))];
    if (cleaned.length > 500) return { error: "At most 500 pilot gyms per feature" };
    const ids = cleaned.filter((ref) => mongoose.Types.ObjectId.isValid(ref) && /^[a-f0-9]{24}$/.test(ref));
    const slugs = cleaned.filter((ref) => !ids.includes(ref));
    const tenants = cleaned.length
        ? await Tenant.find({ $or: [{ _id: { $in: ids } }, { slug: { $in: slugs } }] }).select("_id slug").lean()
        : [];
    const found = new Set(tenants.flatMap((t) => [String(t._id), t.slug]));
    const missing = cleaned.filter((ref) => !found.has(ref));
    if (missing.length) return { error: `Unknown gyms: ${missing.slice(0, 10).join(", ")}` };

    return {
        rollout: {
            mode,
            percentage: Math.round(percentage),
            pilotTenantIds: tenants.map((t) => t._id),
        },
    };
}

async function updateFeature(req, res) {
    try {
        const { id } = req.params;
        const { key, name, description, category, isCore, isActive, rollout } = req.body;
        const updates = {};
        if (key !== undefined) {
            const nextKey = String(key).trim().toLowerCase();
            const current = await Feature.findById(id).select("key").lean();
            if (current && current.key !== nextKey && FEATURE_BY_KEY.has(current.key)) {
                return res.status(400).json({ message: "Built-in feature keys can't be renamed because the app checks them by key." });
            }
            updates.key = nextKey;
        }
        if (name !== undefined) updates.name = String(name).trim();
        if (description !== undefined) updates.description = description;
        if (category !== undefined) {
            if (!CATEGORIES.includes(category)) {
                return res.status(400).json({ message: `category must be one of: ${CATEGORIES.join(", ")}` });
            }
            updates.category = category;
        }
        if (isCore !== undefined) updates.isCore = Boolean(isCore);
        if (isActive !== undefined) updates.isActive = Boolean(isActive);

        if (updates.isActive === false) {
            const current = await Feature.findById(id).select("key isCore").lean();
            if (current?.isCore) {
                return res.status(400).json({ message: "Core features can't be deactivated." });
            }
        }

        let before = null;
        if (rollout !== undefined) {
            const parsed = await parseRollout(rollout);
            if (parsed.error) return res.status(400).json({ message: parsed.error });
            updates.rollout = parsed.rollout;
            before = await Feature.findById(id).select("key isCore rollout").lean();
            if (before?.isCore && parsed.rollout.mode !== "all") {
                return res.status(400).json({ message: "Core features are always on for every gym and can't be staged." });
            }
        }

        const feature = await Feature.findByIdAndUpdate(id, updates, { new: true });
        if (!feature) return res.status(404).json({ message: "Feature not found" });

        if (rollout !== undefined || updates.isActive !== undefined) {
            await featureRollout.refreshRules();
        }
        if (rollout !== undefined) {
            await writePlatformAudit({
                action: "feature_rollout_updated",
                actor: req.platformUser.id,
                targetType: "feature",
                targetId: feature._id.toString(),
                meta: {
                    featureKey: feature.key,
                    before: featureRollout.rolloutSummary(before?.rollout),
                    after: featureRollout.rolloutSummary(feature.rollout),
                    reason: typeof req.body.reason === "string" ? req.body.reason.trim() : undefined,
                },
                req,
            });
        }
        res.json(feature);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 2. Plans & Impact Preview
// ==========================================

async function getPlans(_req, res) {
    try {
        await featureSync.ensureSynced();
        const plans = await Plan.find().sort({ sortOrder: 1, priceMonthly: 1 });
        res.json(plans);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Plan features must exist in the catalog. Returns an error message, or null when valid.
 */
async function unknownFeatureError(features) {
    if (features === undefined) return null;
    if (!Array.isArray(features) || features.some((key) => typeof key !== "string")) {
        return "features must be an array of feature keys";
    }
    const wanted = [...new Set(features)].filter((key) => !FEATURE_BY_KEY.has(key));
    if (!wanted.length) return null;
    const known = await Feature.find({ key: { $in: wanted } }).select("key").lean();
    const knownSet = new Set(known.map((item) => item.key));
    const missing = wanted.filter((key) => !knownSet.has(key));
    return missing.length ? `Unknown feature: ${missing.slice(0, 5).join(", ")}` : null;
}

async function createPlan(req, res) {
    try {
        const { key, name, priceMonthly, priceYearly, features, allowedRoles, limits, fairUseCaps, visibility, description, featured } = req.body;

        const normalizedKey = key?.trim()?.toLowerCase();
        if (!normalizedKey || !Plan.PLAN_KEY_PATTERN.test(normalizedKey)) {
            return res.status(400).json({ message: "Plan key must be 2-32 lowercase letters, numbers, hyphens or underscores" });
        }
        const featureError = await unknownFeatureError(features);
        if (featureError) return res.status(400).json({ message: featureError });

        const existing = await Plan.findOne({ key: normalizedKey });
        if (existing) {
            return res.status(400).json({ message: `Plan key '${key}' already exists` });
        }

        const plan = await Plan.create({
            key: normalizedKey,
            featured: Boolean(featured),
            name: name?.trim(),
            priceMonthly,
            priceYearly,
            currency: BILLING_CURRENCY,
            features: features || [],
            allowedRoles: allowedRoles || [],
            limits: limits || { maxMembers: 500, maxStaff: 10, maxBranches: 1 },
            fairUseCaps: fairUseCaps || { storageGb: 25, whatsappMessagesMonthly: 2000 },
            visibility: visibility || "public",
            description: description || "",
        });

        res.status(201).json(plan);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
}

async function getPlanImpactPreview(req, res) {
    try {
        const { id } = req.params;
        const { targetFeatures = [] } = req.body;

        const plan = await Plan.findById(id);
        if (!plan) return res.status(404).json({ message: "Plan not found" });

        const currentFeatures = new Set(plan.features || []);
        const nextFeatures = new Set(targetFeatures);

        const featuresAdded = targetFeatures.filter((f) => !currentFeatures.has(f));
        const featuresRemoved = (plan.features || []).filter((f) => !nextFeatures.has(f));

        const activeTenants = await Tenant.find({
            planId: plan._id,
            status: { $in: ["trial", "active", "past_due"] },
        }).select("name slug billing");

        let recurringCount = 0;
        let lifetimeFollowTierCount = 0;
        let lifetimeSnapshotCount = 0;

        for (const t of activeTenants) {
            if (t.billing?.cycle === "lifetime") {
                if (t.billing.lifetime?.entitlementPolicy === "snapshot") {
                    lifetimeSnapshotCount++;
                } else {
                    lifetimeFollowTierCount++;
                }
            } else {
                recurringCount++;
            }
        }

        const totalAffectedTenants = recurringCount + lifetimeFollowTierCount;

        res.json({
            plan: { id: plan._id, key: plan.key, name: plan.name },
            featuresAdded,
            featuresRemoved,
            totalSubscribers: activeTenants.length,
            impact: {
                totalAffectedTenants,
                recurringSubscribersAffected: recurringCount,
                lifetimeFollowTierAffected: lifetimeFollowTierCount,
                lifetimeSnapshotProtected: lifetimeSnapshotCount,
            },
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function updatePlan(req, res) {
    try {
        const { id } = req.params;
        const plan = await Plan.findById(id);
        if (!plan) return res.status(404).json({ message: "Plan not found" });

        const {
            name,
            priceMonthly,
            priceYearly,
            features,
            allowedRoles,
            limits,
            fairUseCaps,
            visibility,
            description,
            sortOrder,
            isActive,
            featured,
        } = req.body;

        const featureError = await unknownFeatureError(features);
        if (featureError) return res.status(400).json({ message: featureError });

        if (featured !== undefined) plan.featured = Boolean(featured);
        if (name !== undefined) plan.name = String(name).trim();
        if (priceMonthly !== undefined) plan.priceMonthly = priceMonthly;
        if (priceYearly !== undefined) plan.priceYearly = priceYearly;
        if (features !== undefined) plan.features = features;
        if (allowedRoles !== undefined) plan.allowedRoles = allowedRoles;
        if (limits !== undefined) plan.limits = limits;
        if (fairUseCaps !== undefined) plan.fairUseCaps = fairUseCaps;
        if (visibility !== undefined) plan.visibility = visibility;
        if (description !== undefined) plan.description = description;
        if (sortOrder !== undefined) plan.sortOrder = sortOrder;
        if (isActive !== undefined) plan.isActive = Boolean(isActive);
        plan.currency = BILLING_CURRENCY;
        await plan.save();

        res.json({ message: "Plan updated successfully", plan });
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
}

async function archivePlan(req, res) {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: "Mandatory 'reason' required to archive a plan" });
        }

        const plan = await Plan.findById(id);
        if (!plan) return res.status(404).json({ message: "Plan not found" });

        plan.visibility = "archived";
        plan.isActive = false;
        await plan.save();

        await writePlatformAudit({
            action: "plan_archived",
            actor: req.platformUser.id,
            targetType: "plan",
            targetId: plan._id.toString(),
            meta: {
                action: "plan_archived",
                planKey: plan.key,
                reason,
            },
            req,
        });

        res.json({ message: `Plan '${plan.name}' archived. Existing subscribers remain untouched.`, plan });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 3. PlanPrice (Tiers, Cycles, Caps, Price Changes)
// ==========================================

async function getPlanPrices(_req, res) {
    try {
        const prices = await PlanPrice.find()
            .populate("planId", "key name")
            .sort({ planId: 1, cycle: 1, intervalCount: 1 });
        res.json(prices);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function createPlanPrice(req, res) {
    try {
        const { planId, cycle, amount, maxLifetimeSeats, validFrom, validUntil, isActive } = req.body;
        const intervalCount = Math.max(1, Math.floor(Number(req.body.intervalCount) || 1));
        if (!planId || !cycle || amount == null) {
            return res.status(400).json({ message: "planId, cycle, and amount are required" });
        }

        if (cycle === "lifetime") {
            return res.status(400).json({
                code: "LIFETIME_DISABLED",
                message: "Lifetime prices cannot be created",
            });
        }

        if (!Number.isFinite(intervalCount) || intervalCount < 1) {
            return res.status(400).json({ message: "intervalCount must be an integer >= 1" });
        }

        const duplicate = await PlanPrice.findOne({
            planId,
            cycle,
            intervalCount,
            isActive: true,
        });
        if (duplicate) {
            return res.status(409).json({
                code: "PRICE_DURATION_EXISTS",
                message: `An active ${cycle} × ${intervalCount} price already exists for this plan`,
            });
        }

        const price = await PlanPrice.create({
            planId,
            cycle,
            intervalCount,
            amount: Number(amount),
            currency: BILLING_CURRENCY,
            maxLifetimeSeats: cycle === "lifetime" ? (maxLifetimeSeats != null ? Number(maxLifetimeSeats) : null) : null,
            validFrom: validFrom || new Date(),
            validUntil: validUntil || null,
            isActive: isActive !== false,
        });

        res.status(201).json(price);
    } catch (err) {
        if (err && err.code === 11000) {
            return res.status(409).json({
                code: "PRICE_DURATION_EXISTS",
                message: "An active price already exists for this plan duration",
            });
        }
        res.status(400).json({ message: err.message });
    }
}

async function updatePlanPrice(req, res) {
    try {
        const { id } = req.params;
        const { amount, maxLifetimeSeats, validUntil, isActive, reason } = req.body;

        const price = await PlanPrice.findById(id).populate("planId", "key name");
        if (!price) return res.status(404).json({ message: "PlanPrice not found" });

        const oldAmount = price.amount;
        if (amount != null && Number(amount) !== oldAmount) {
            if (!reason || !reason.trim()) {
                return res.status(400).json({
                    message: "Mandatory 'reason' field required when modifying pricing amounts",
                });
            }

            // Write price_change BillingEvent
            await BillingEvent.create({
                tenantId: price.planId._id, // Platform reference
                type: "price_change",
                planKey: price.planId.key,
                cycle: price.cycle,
                intervalCount: price.intervalCount || 1,
                amount: Number(amount),
                currency: BILLING_CURRENCY,
                actorId: req.platformUser.id,
                actorType: "PlatformAdmin",
                meta: {
                    planPriceId: price._id.toString(),
                    oldAmount,
                    newAmount: Number(amount),
                    reason,
                    intervalCount: price.intervalCount || 1,
                },
            });
        }

        if (amount != null) price.amount = Number(amount);
        price.currency = BILLING_CURRENCY;
        if (maxLifetimeSeats !== undefined) price.maxLifetimeSeats = maxLifetimeSeats != null ? Number(maxLifetimeSeats) : null;
        if (validUntil !== undefined) price.validUntil = validUntil;
        if (isActive !== undefined) price.isActive = Boolean(isActive);

        await price.save();

        res.json({ message: "Price updated successfully", price });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function togglePlanPriceSales(req, res) {
    try {
        const { id } = req.params;
        const price = await PlanPrice.findById(id);
        if (!price) return res.status(404).json({ message: "PlanPrice not found" });

        price.isActive = !price.isActive;
        await price.save();

        const count = price.intervalCount || 1;
        res.json({
            message: `Sales for ${price.cycle} × ${count} are now ${price.isActive ? "OPEN" : "CLOSED"}`,
            isActive: price.isActive,
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 4. Coupons & Promotions Management
// ==========================================

async function getCoupons(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
        const { isActive, search } = req.query || {};

        const filter = {};
        if (isActive !== undefined && isActive !== "") {
            filter.isActive = isActive === "true" || isActive === true;
        }
        if (search && search.trim()) {
            filter.code = new RegExp(escapeRegex(search.trim()), "i");
        }

        const [coupons, total] = await Promise.all([
            Coupon.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
            Coupon.countDocuments(filter),
        ]);

        res.json({
            coupons,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function createCoupon(req, res) {
    try {
        const { code, type, discountValue, appliesTo, maxRedemptions, expiresAt, isActive } = req.body;
        if (!code || !type || discountValue == null) {
            return res.status(400).json({ message: "code, type, and discountValue are required" });
        }

        const normalizedCode = code.trim().toUpperCase();
        const existing = await Coupon.findOne({ code: normalizedCode });
        if (existing) {
            return res.status(400).json({ message: `Coupon '${normalizedCode}' already exists` });
        }

        const coupon = await Coupon.create({
            code: normalizedCode,
            type,
            discountValue: Number(discountValue),
            currency: BILLING_CURRENCY,
            appliesTo: appliesTo || { planKeys: [], cycles: [] },
            maxRedemptions: maxRedemptions != null ? Number(maxRedemptions) : null,
            expiresAt: expiresAt || null,
            isActive: isActive !== false,
        });

        res.status(201).json(coupon);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
}

async function updateCoupon(req, res) {
    try {
        const { id } = req.params;
        const { code, type, discountValue, appliesTo, maxRedemptions, expiresAt, isActive } = req.body;
        const updates = { currency: BILLING_CURRENCY };
        if (code !== undefined) updates.code = String(code).trim().toUpperCase();
        if (type !== undefined) updates.type = type;
        if (discountValue !== undefined) updates.discountValue = Number(discountValue);
        if (appliesTo !== undefined) updates.appliesTo = appliesTo;
        if (maxRedemptions !== undefined) {
            updates.maxRedemptions = maxRedemptions != null ? Number(maxRedemptions) : null;
        }
        if (expiresAt !== undefined) updates.expiresAt = expiresAt || null;
        if (isActive !== undefined) updates.isActive = Boolean(isActive);

        const coupon = await Coupon.findById(id);
        if (!coupon) return res.status(404).json({ message: "Coupon not found" });
        coupon.set(updates);
        await coupon.validate(); // a type change must recheck the saved discount
        await coupon.save();
        res.json(coupon);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
}

async function deleteCoupon(req, res) {
    try {
        const { id } = req.params;
        await Coupon.findByIdAndDelete(id);
        res.json({ message: "Coupon deleted" });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

module.exports = {
    getFeatures,
    getModuleGroups,
    getRoles,
    SYSTEM_ROLES,
    DEFAULT_FEATURES,
    createFeature,
    updateFeature,
    getPlans,
    createPlan,
    getPlanImpactPreview,
    updatePlan,
    archivePlan,
    getPlanPrices,
    createPlanPrice,
    updatePlanPrice,
    togglePlanPriceSales,
    getCoupons,
    createCoupon,
    updateCoupon,
    deleteCoupon,
};
