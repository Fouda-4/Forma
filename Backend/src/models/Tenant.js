const mongoose = require("mongoose");
const { encryptSecret, decryptSecret } = require("../utils/tenantCrypto");
const { BILLING_CURRENCY } = require("../config/currency");
const brandingSchema = new mongoose.Schema(
    {
        logoKey: { type: String, default: null }, // Storage key, e.g. "tenant-123/branding/logo.png"
        displayName: { type: String, default: null },
        palette: {
            navbar: { type: String, default: "#142843" },
            primary: { type: String, default: "#142843" },
            secondary: { type: String, default: "#1E3A5F" },
            accent: { type: String, default: "#1E3A5F" },
            background: { type: String, default: "#FCF3E2" },
            text: { type: String, default: "#142843" },
            icon: { type: String, default: "#142843" },
        },
        // Palette stashed by the old showcase lock. Restored once when purpose returns to customer.
        savedPalette: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    { _id: false }
);

const localeSchema = new mongoose.Schema(
    {
        currency: { type: String, default: "EGP", uppercase: true },
        countryCode: { type: String, default: "20" },
        timezone: { type: String, default: "Africa/Cairo" },
        language: { type: String, default: "en" },
    },
    { _id: false }
);

const whatsappSettingsSchema = new mongoose.Schema(
    {
        phoneNumberId: { type: String, default: null },
        businessAccountId: { type: String, default: null },
        accessToken: { type: String, default: null }, // Encrypted at rest (AES-256-GCM)
    },
    { _id: false }
);

const lifetimeBillingSchema = new mongoose.Schema(
    {
        purchasedAt: { type: Date, default: null },
        amountPaid: { type: Number, default: null },
        currency: { type: String, default: "EGP", uppercase: true },
        priceSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
        paymentRef: { type: String, default: null },
        paymentMethod: {
            type: String,
            enum: ["online", "manual_transfer", "cash"],
            default: "manual_transfer",
        },
        entitlementPolicy: {
            type: String,
            enum: ["follow_tier", "snapshot"],
            default: "follow_tier",
        },
        featureSnapshot: [{ type: String }],
        lifetimeTermsVersion: { type: String, default: null },
        refundWindowEndsAt: { type: Date, default: null },
        revokedAt: { type: Date, default: null },
        revokeReason: { type: String, default: null },
        fairUseLimits: {
            storageGbLimit: { type: Number, default: 25 },
            whatsappMessagesMonthlyLimit: { type: Number, default: 2000 },
        },
    },
    { _id: false }
);

/**
 * Optional platform deposit: partial payment collected before the subscription
 * period starts. Missing deposit (legacy tenants) is treated as settled/none —
 * full payment at period start. Zero deposit is not allowed when a deposit is required.
 * Phase 2 wires payment UX; Phase 1 hard-locks login when status is overdue
 * (or graceEndsAt has passed while still unpaid).
 */
const tenantDepositSchema = new mongoose.Schema(
    {
        requiredAmount: { type: Number, min: 0, default: null },
        paidAmount: { type: Number, min: 0, default: 0 },
        paidPercent: { type: Number, min: 0, max: 100, default: null },
        dueAt: { type: Date, default: null },
        graceEndsAt: { type: Date, default: null },
        status: {
            type: String,
            enum: ["none", "pending", "partial", "settled", "overdue", "waived"],
            default: "none",
        },
    },
    { _id: false }
);

const priceOverrideSchema = new mongoose.Schema(
    {
        amount: { type: Number, min: 0, required: true },
        currency: { type: String, default: "EGP", uppercase: true, trim: true },
        note: { type: String, default: "", maxlength: 500 },
        updatedAt: { type: Date, default: Date.now },
    },
    { _id: false }
);

const tenantBillingSchema = new mongoose.Schema(
    {
        // Preferred billable period: 3 | 6 | 12. Legacy cycle/intervalCount kept for reads.
        periodMonths: {
            type: Number,
            enum: [3, 6, 12, null],
            default: null,
            index: true,
        },
        cycle: {
            type: String,
            enum: ["monthly", "yearly", "lifetime"],
            default: "monthly",
            index: true,
        },
        intervalCount: {
            type: Number,
            min: 1,
            default: 1,
        },
        // Per-tenant charge override; does not mutate TenantType.prices.
        priceOverride: {
            type: priceOverrideSchema,
            default: null,
        },
        lifetime: {
            type: lifetimeBillingSchema,
            default: () => ({}),
        },
        deposit: {
            type: tenantDepositSchema,
            default: undefined,
        },
    },
    { _id: false }
);

const dunningSchema = new mongoose.Schema(
    {
        pastDueSince: { type: Date, default: null },
        graceEndsAt: { type: Date, default: null },
        suspendedAt: { type: Date, default: null },
        suspendedByDunning: { type: Boolean, default: false },
        markedBy: { type: String, enum: ["system", "platform", null], default: null },
    },
    { _id: false }
);

/** Legal details printed on invoices. Optional until the gym fills them in. */
const billingProfileSchema = new mongoose.Schema(
    {
        legalName: { type: String, trim: true, maxlength: 200, default: "" },
        taxNumber: { type: String, trim: true, maxlength: 50, default: "" },
        commercialRegistration: { type: String, trim: true, maxlength: 50, default: "" },
        addressLine1: { type: String, trim: true, maxlength: 200, default: "" },
        addressLine2: { type: String, trim: true, maxlength: 200, default: "" },
        city: { type: String, trim: true, maxlength: 100, default: "" },
        region: { type: String, trim: true, maxlength: 100, default: "" },
        postalCode: { type: String, trim: true, maxlength: 20, default: "" },
        country: { type: String, trim: true, maxlength: 100, default: "Egypt" },
        billingEmail: { type: String, trim: true, lowercase: true, maxlength: 200, default: "" },
        phone: { type: String, trim: true, maxlength: 30, default: "" },
        updatedAt: { type: Date, default: null },
    },
    { _id: false }
);

/**
 * What the gym owner switched on for the member app and web portal.
 * A switch only takes effect when super admin also granted the matching
 * feature key (see services/memberApp/config.js), so these are wishes,
 * not entitlements. Payment modes are added with the phases that use them.
 */
const memberAppSettingsSchema = new mongoose.Schema(
    {
        modules: {
            catalog: { type: Boolean, default: false },
            booking: { type: Boolean, default: false },
            purchases: { type: Boolean, default: false },
            requests: { type: Boolean, default: false },
            coaching: { type: Boolean, default: false },
            training: { type: Boolean, default: false },
            pictures: { type: Boolean, default: false },
        },
        // Parts of My training (services/memberApp/config TRAINING_PARTS).
        training: {
            records: { type: Boolean, default: true },
            measurements: { type: Boolean, default: true },
            insights: { type: Boolean, default: true },
            ptPreview: { type: Boolean, default: true },
            // Members see only the coach they are linked to, not every coach.
            ownCoachOnly: { type: Boolean, default: false },
        },
        // Guests (people in the system without a member ID) may sign in with "<slug>.g<systemId>".
        guests: {
            enabled: { type: Boolean, default: false },
        },
        catalog: {
            showPrices: { type: Boolean, default: true },
            contactWhatsapp: { type: String, trim: true, maxlength: 30, default: "" },
        },
        // Look of the app schedule: pictures (class photo, else icon, + coach photo), icons
        // (class icon only) or plain. Each class can follow it or override it (Session.appPictures).
        // showPictures is the older on/off switch, read only while look is unset.
        schedule: {
            look: { type: String, enum: ["pictures", "icons", "plain", null], default: null },
            showPictures: { type: Boolean, default: true },
        },
        // Home's "Your progress" card (streak, month ring, badges).
        home: {
            showProgress: { type: Boolean, default: true },
            // The next class to book, for a member with nothing booked.
            showClassOffer: { type: Boolean, default: true },
        },
        // Branch photos shown on the app's Home. Only the listed branches appear.
        gallery: {
            enabled: { type: Boolean, default: false },
            locationIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Location" }],
        },
        booking: {
            windowDays: { type: Number, default: 7, min: 1, max: 60 },
            cancelCutoffHours: { type: Number, default: 2, min: 0, max: 72 },
            maxActiveBookings: { type: Number, default: 3, min: 1, max: 50 },
            // PT 1:1 sessions (services/coaching/ptBooking): free cancel in the app until this many hours before.
            ptCancelCutoffHours: { type: Number, default: 12, min: 0, max: 72 },
            // Members with active PT can book group classes this many days earlier than others (0 = off).
            ptPriorityDays: { type: Number, default: 2, min: 0, max: 14 },
        },
        // Payment modes the owner switched on (each also needs its app_pay_* key).
        payments: {
            atGym: {
                enabled: { type: Boolean, default: false },
                // How long an unpaid package order waits for reception.
                holdHours: { type: Number, default: 48, min: 1, max: 336 },
            },
            // Members transfer by InstaPay (or to a wallet number), upload a
            // screenshot, and staff verify it. There is no merchant API.
            instapay: {
                enabled: { type: Boolean, default: false },
                // InstaPay payment address, e.g. "mygym@instapay".
                ipa: { type: String, trim: true, maxlength: 80, default: "" },
                // Mobile number / wallet that receives transfers.
                mobile: { type: String, trim: true, maxlength: 20, default: "" },
                accountName: { type: String, trim: true, maxlength: 80, default: "" },
                // InstaPay "payment link" (https://ipn.eg/S/...), opens the InstaPay app.
                paymentLink: { type: String, trim: true, maxlength: 300, default: "" },
                instructions: { type: String, trim: true, maxlength: 500, default: "" },
                // How long a member has to upload the transfer screenshot.
                proofWithinHours: { type: Number, default: 24, min: 1, max: 168 },
            },
            // Card payments on the gym's own merchant account (Paymob or Geidea).
            // Secrets are stored encrypted (utils/tenantCrypto) and never sent
            // back to the dashboard.
            online: {
                enabled: { type: Boolean, default: false },
                provider: { type: String, enum: ["paymob", "geidea"], default: "paymob" },
                paymob: {
                    secretKey: { type: String, default: "" },
                    publicKey: { type: String, trim: true, maxlength: 200, default: "" },
                    hmacSecret: { type: String, default: "" },
                    integrationIds: { type: [Number], default: [] },
                },
                // Geidea Egypt: Basic auth (merchant public key : API password);
                // the API password also signs sessions and callbacks.
                geidea: {
                    publicKey: { type: String, trim: true, maxlength: 200, default: "" },
                    apiPassword: { type: String, default: "" },
                },
                // Last successful "Test connection".
                verifiedAt: { type: Date, default: null },
                verifiedMode: { type: String, enum: ["test", "live", null], default: null },
            },
        },
    },
    { _id: false }
);

const tenantSettingsSchema = new mongoose.Schema(
    {
        memberApp: { type: memberAppSettingsSchema, default: () => ({}) },
        // Coaching plans (docs/COACHING_PLANS_PLAN.md §4). Off: coaches edit plans only during an active PT period.
        coaching: {
            allowPlansWithoutActivePt: { type: Boolean, default: false },
            // Days a member's form clip is kept (services/coaching/formClips). Only super admin changes it;
            // null keeps clips until the member deletes them. Read at cleanup time, so a change covers old clips too.
            formClipDays: { type: Number, default: 7, min: 1, max: 365 },
            // Hours a coach has to answer a client's workout, check-in or clip (services/coaching/responseTime).
            // Set by the gym; null = no target.
            responseTargetHours: { type: Number, default: null, min: 1, max: 168 },
        },
        branding: { type: brandingSchema, default: () => ({}) },
        locale: { type: localeSchema, default: () => ({}) },
        enabledActivities: {
            type: [String],
            default: ["gym", "sessions"],
        },
        whatsapp: { type: whatsappSettingsSchema, default: () => ({}) },
        // Reserved for per-feature tuning (options inside a module). It never turns a
        // module on or off: access to modules comes only from type/plan features plus
        // featureOverrides, which super admin controls (see config/featureRegistry).
        featureConfig: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
        packageTransferFee: { type: Number, default: 0, min: 0 },
        // Default walk-in prices for gym types with drop-ins (overrides live on Session / Location).
        defaultSessionDropInPrice: { type: Number, default: 0, min: 0 },
        defaultOpenGymDropInPrice: { type: Number, default: 0, min: 0 },
        // How members check in at branches that do not pick their own mode.
        defaultCheckInMode: { type: String, enum: ["QR", "ACCESS_CARD"], default: "QR" },
        // Membership terms members sign; frozen onto each ContractSignature.
        contractTerms: { type: String, default: "", maxlength: 20000 },
        notifications: {
            weeklyDigest: { type: Boolean, default: true },
        },
        // Owner-dismissed onboarding checklist; the list itself is derived from live data.
        onboarding: {
            dismissedAt: { type: Date, default: null },
        },
    },
    { _id: false }
);

const tenantSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            trim: true,
        },
        slug: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
        },
        status: {
            type: String,
            enum: ["trial", "active", "past_due", "suspended", "cancelled"],
            default: "trial",
        },
        // "showcase" marks a test workspace. Its colors still come from the saved palette.
        purpose: {
            type: String,
            enum: ["customer", "showcase"],
            default: "customer",
            index: true,
        },
        // Soft-deprecated: prefer tenantTypeId. Kept optional for rollout / legacy reads.
        planId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Plan",
            required: false,
            default: null,
        },
        tenantTypeId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "TenantType",
            required: false,
            default: null,
            index: true,
        },
        featureOverrides: {
            add: [{ type: String }],
            remove: [{ type: String }],
        },
        // Time-boxed feature grants from approved FeatureTrialRequest rows.
        featureTrials: [
            {
                featureKey: { type: String, required: true, lowercase: true, trim: true },
                startsAt: { type: Date, default: Date.now },
                endsAt: { type: Date, required: true },
                requestId: { type: mongoose.Schema.Types.ObjectId, ref: "FeatureTrialRequest", default: null },
                grantedByPlatformUserId: {
                    type: mongoose.Schema.Types.ObjectId,
                    ref: "PlatformUser",
                    default: null,
                },
            },
        ],
        // Platform-controlled: which out-of-plan feature keys appear as locked
        // previews in the gym nav. Empty = hide all (default).
        featureVisibility: {
            showOutOfPlan: [{ type: String, lowercase: true, trim: true }],
        },
        roleOverrides: {
            add: [{ type: String }],
            remove: [{ type: String }],
        },
        // Saved area checklist per staff role. A missing role means "keep today's access".
        roleAccess: {
            type: mongoose.Schema.Types.Mixed,
            default: undefined,
        },
        // Default location grants per role when a user has no personal allowedLocationIds.
        // Shape: { "Receptionist": ["<ObjectId>", ...], ... }
        roleLocationAccess: {
            type: mongoose.Schema.Types.Mixed,
            default: undefined,
        },
        limitOverrides: {
            maxMembers: { type: Number, default: null },
            maxStaff: { type: Number, default: null },
            maxBranches: { type: Number, default: null },
        },
        trialEndsAt: {
            type: Date,
            default: null,
        },
        currentPeriodEnd: {
            type: Date,
            default: null,
        },
        billingProviderCustomerId: {
            type: String,
            default: null,
        },
        billing: {
            type: tenantBillingSchema,
            default: () => ({ cycle: "monthly" }),
        },
        dunning: {
            type: dunningSchema,
            default: () => ({}),
        },
        billingProfile: {
            type: billingProfileSchema,
            default: () => ({}),
        },
        ownerUserId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
        },
        tags: [{ type: String, trim: true }],
        slugHistory: [
            {
                slug: { type: String, required: true },
                changedAt: { type: Date, default: Date.now },
                changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "PlatformUser" },
            },
        ],
        isSoftDeleted: { type: Boolean, default: false },
        softDeletedAt: { type: Date, default: null },
        purgeScheduledAt: { type: Date, default: null },
        lastActivityAt: { type: Date, default: null },
        dbUri: {
            type: String,
            default: null, // Reserved for future dedicated database mode
        },
        settings: {
            type: tenantSettingsSchema,
            default: () => ({}),
        },
    },
    { timestamps: true }
);

tenantSchema.index({ isSoftDeleted: 1, status: 1, createdAt: -1 });
tenantSchema.index({ status: 1, trialEndsAt: 1 });
tenantSchema.index({ status: 1, currentPeriodEnd: 1 });
tenantSchema.index({ "slugHistory.slug": 1 });

function forceTenantCurrency(doc) {
    // A field left out of select() reads as undefined; filling it in would
    // overwrite the gym's stored settings (logo, palette, WhatsApp...) with defaults.
    if (doc.isSelected("settings.locale")) {
        if (!doc.settings) doc.settings = {};
        if (!doc.settings.locale) doc.settings.locale = {};
        doc.settings.locale.currency = BILLING_CURRENCY;
    }
    if (!doc.isSelected("billing.lifetime")) return;
    if (!doc.billing) doc.billing = {};
    if (!doc.billing.lifetime) doc.billing.lifetime = {};
    doc.billing.lifetime.currency = BILLING_CURRENCY;
    const snapshot = doc.billing.lifetime.priceSnapshot;
    if (snapshot && typeof snapshot === "object") {
        snapshot.currency = BILLING_CURRENCY;
    }
}

tenantSchema.pre(["findOneAndUpdate", "updateOne", "updateMany"], function () {
    const update = this.getUpdate() || {};
    const hasOperator = Object.keys(update).some((key) => key.startsWith("$"));
    if (hasOperator) {
        update.$set = { ...(update.$set || {}) };
        if (update.$set.settings && typeof update.$set.settings === "object") {
            if (!update.$set.settings.locale) update.$set.settings.locale = {};
            update.$set.settings.locale.currency = BILLING_CURRENCY;
        } else {
            update.$set["settings.locale.currency"] = BILLING_CURRENCY;
        }
        if (update.$set.billing && typeof update.$set.billing === "object") {
            if (!update.$set.billing.lifetime) update.$set.billing.lifetime = {};
            update.$set.billing.lifetime.currency = BILLING_CURRENCY;
        } else {
            update.$set["billing.lifetime.currency"] = BILLING_CURRENCY;
            const snapshot = update.$set["billing.lifetime.priceSnapshot"];
            if (snapshot && typeof snapshot === "object") snapshot.currency = BILLING_CURRENCY;
        }
        this.setUpdate(update);
        return;
    }

    const next = { ...update };
    if (next.settings) {
        if (!next.settings.locale) next.settings.locale = {};
        next.settings.locale.currency = BILLING_CURRENCY;
    } else {
        next["settings.locale.currency"] = BILLING_CURRENCY;
    }
    if (next.billing) {
        if (!next.billing.lifetime) next.billing.lifetime = {};
        next.billing.lifetime.currency = BILLING_CURRENCY;
    } else {
        next["billing.lifetime.currency"] = BILLING_CURRENCY;
    }
    this.setUpdate({ $set: next });
});

// Pre-save hook: keep billing in EGP and encrypt WhatsApp access token if updated and plaintext
tenantSchema.pre("save", function () {
    forceTenantCurrency(this);
    if (this.settings?.whatsapp?.accessToken) {
        const token = this.settings.whatsapp.accessToken;
        // Check if token is already in iv:tag:cipher format (hex with 2 colons)
        const parts = token.split(":");
        const isEncrypted = parts.length === 3 && parts.every((p) => /^[a-f0-9]+$/i.test(p));
        if (!isEncrypted) {
            this.settings.whatsapp.accessToken = encryptSecret(token);
        }
    }
});

// Decrypt WhatsApp credentials for internal messaging operations
tenantSchema.methods.getDecryptedWhatsApp = function () {
    const wa = this.settings?.whatsapp;
    if (!wa) return null;
    return {
        phoneNumberId: wa.phoneNumberId,
        businessAccountId: wa.businessAccountId,
        accessToken: wa.accessToken ? decryptSecret(wa.accessToken) : null,
    };
};

/**
 * Entitlement base document: TenantType (gym/academy) wins over legacy Plan tiers.
 * When the tenant has a populated type, caller-supplied planOrType is ignored so
 * Basic/Gold/Platinum (or a stale auth-cache plan) cannot override the type.
 * Unmigrated tenants without tenantTypeId still fall back to planId / planOrType.
 */
function resolveEntitlementBase(tenant, planOrType) {
    if (tenant?.tenantTypeId && Array.isArray(tenant.tenantTypeId.features)) {
        return tenant.tenantTypeId;
    }
    if (tenant?.planId && Array.isArray(tenant.planId.features)) {
        return tenant.planId;
    }
    if (planOrType && Array.isArray(planOrType.features)) return planOrType;
    return planOrType || null;
}

/**
 * Returns effective features:
 * - If tenant has lifetime cycle and entitlementPolicy is 'snapshot' and has featureSnapshot:
 *   baseFeatures = featureSnapshot
 * - Else: baseFeatures = tenantType.features (or legacy plan.features)
 * - Then apply: + overrides.add - overrides.remove
 * - Then + active featureTrials (endsAt > now)
 * - Then rollout filter
 */
function getEffectiveFeatures(tenant, planOrType, now = new Date()) {
    const base = resolveEntitlementBase(tenant, planOrType);
    let baseFeaturesList = base?.features || [];
    if (
        tenant?.billing?.cycle === "lifetime" &&
        tenant?.billing?.lifetime?.entitlementPolicy === "snapshot" &&
        Array.isArray(tenant?.billing?.lifetime?.featureSnapshot) &&
        tenant.billing.lifetime.featureSnapshot.length > 0
    ) {
        baseFeaturesList = tenant.billing.lifetime.featureSnapshot;
    }

    const baseFeatures = new Set(baseFeaturesList);
    const add = tenant?.featureOverrides?.add || [];
    const remove = new Set(tenant?.featureOverrides?.remove || []);

    add.forEach((f) => baseFeatures.add(f));
    remove.forEach((f) => baseFeatures.delete(f));

    const trials = Array.isArray(tenant?.featureTrials) ? tenant.featureTrials : [];
    for (const trial of trials) {
        if (!trial?.featureKey || !trial?.endsAt) continue;
        if (new Date(trial.endsAt) > now) {
            baseFeatures.add(trial.featureKey);
        }
    }

    const { applyRollout } = require("../services/featureRollout");
    return applyRollout(Array.from(baseFeatures), tenant);
}

/**
 * Returns effective allowed roles applying roleOverrides over type/plan.allowedRoles
 */
function getEffectiveRoles(tenant, planOrType) {
    const base = resolveEntitlementBase(tenant, planOrType);
    const baseRoles = new Set(base?.allowedRoles || []);
    const add = tenant?.roleOverrides?.add || [];
    const remove = new Set(tenant?.roleOverrides?.remove || []);

    add.forEach((r) => baseRoles.add(r));
    remove.forEach((r) => baseRoles.delete(r));

    return Array.from(baseRoles);
}

/**
 * Returns effective limits applying limitOverrides over type/plan.limits
 */
function getEffectiveLimits(tenant, planOrType) {
    const base = resolveEntitlementBase(tenant, planOrType);
    const planLimits = base?.limits || { maxMembers: 500, maxStaff: 10, maxBranches: 1 };
    const overrides = tenant?.limitOverrides || {};

    return {
        maxMembers: overrides.maxMembers != null ? overrides.maxMembers : planLimits.maxMembers,
        maxStaff: overrides.maxStaff != null ? overrides.maxStaff : planLimits.maxStaff,
        maxBranches: overrides.maxBranches != null ? overrides.maxBranches : planLimits.maxBranches,
    };
}

/**
 * Billable period months for a tenant (3|6|12), derived from periodMonths or legacy cycle.
 */
function resolvePeriodMonths(tenant) {
    const explicit = Number(tenant?.billing?.periodMonths);
    if (explicit === 3 || explicit === 6 || explicit === 12) return explicit;
    const cycle = tenant?.billing?.cycle;
    const count = Math.max(1, Math.floor(Number(tenant?.billing?.intervalCount) || 1));
    if (cycle === "yearly") {
        const months = count * 12;
        if (months === 3 || months === 6 || months === 12) return months;
        if (months < 6) return 3;
        if (months < 12) return 6;
        return 12;
    }
    if (cycle === "monthly") {
        if (count === 3 || count === 6 || count === 12) return count;
        if (count <= 3) return 3;
        if (count <= 6) return 6;
        return 12;
    }
    return 12;
}

/**
 * Charge amount = priceOverride ?? type template price for period.
 */
function resolveAmountDue(tenant, tenantType) {
    const override = tenant?.billing?.priceOverride;
    if (override && override.amount != null && Number.isFinite(Number(override.amount))) {
        return {
            amount: Number(override.amount),
            currency: (override.currency || "EGP").toUpperCase(),
            source: "override",
            periodMonths: resolvePeriodMonths(tenant),
        };
    }
    const period = resolvePeriodMonths(tenant);
    const { resolveTypePrice } = require("./TenantType");
    const price = resolveTypePrice(tenantType || tenant?.tenantTypeId, period);
    if (price) {
        return {
            amount: Number(price.amount),
            currency: (price.currency || "EGP").toUpperCase(),
            source: "type",
            periodMonths: period,
        };
    }
    return {
        amount: 0,
        currency: "EGP",
        source: "missing",
        periodMonths: period,
    };
}

try {
    module.exports = mongoose.model("Tenant");
} catch (_) {
    module.exports = mongoose.model("Tenant", tenantSchema);
}
/** Gym settings without the stored credentials, safe to send to a browser or a file. */
function settingsWithoutSecrets(settings) {
    if (!settings) return settings;
    const plain = JSON.parse(JSON.stringify(settings));
    const online = plain.memberApp?.payments?.online;
    if (plain.whatsapp) delete plain.whatsapp.accessToken;
    if (online?.paymob) {
        delete online.paymob.secretKey;
        delete online.paymob.hmacSecret;
    }
    if (online?.geidea) delete online.geidea.apiPassword;
    return plain;
}

module.exports.settingsWithoutSecrets = settingsWithoutSecrets;
module.exports.getEffectiveFeatures = getEffectiveFeatures;
module.exports.getEffectiveRoles = getEffectiveRoles;
module.exports.getEffectiveLimits = getEffectiveLimits;
module.exports.resolveEntitlementBase = resolveEntitlementBase;
module.exports.resolvePeriodMonths = resolvePeriodMonths;
module.exports.resolveAmountDue = resolveAmountDue;
