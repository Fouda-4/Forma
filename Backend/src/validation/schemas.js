const { z } = require("zod");
const { sanitizePlainText } = require("../utils/sanitizeText");
const { CLASS_ICONS } = require("../utils/classIcons");
const {
    MIN_PASSWORD_LENGTH,
    MAX_PASSWORD_LENGTH,
    validatePasswordStrength,
} = require("../utils/passwordUtils");
const {
    isValidPackageDuration,
    formatPackageDuration,
    durationToMonths,
} = require("../utils/packageDuration");

/** Shared Zod field for create / setup / staff passwords (not login). */
const strongPassword = z
    .string()
    .min(MIN_PASSWORD_LENGTH)
    .max(MAX_PASSWORD_LENGTH)
    .superRefine((value, ctx) => {
        const result = validatePasswordStrength(value);
        if (!result.valid) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
        }
    });

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");
/** Empty string, whitespace-only, or undefined → null (unassigned ObjectId fields). */
const emptyToNull = (v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === "string" && !v.trim()) return null;
    return v;
};
const nullableObjectId = z.preprocess(emptyToNull, objectId.nullable().optional());

const PROMOTION_TYPE_ENUM = [
    "package",
    "product",
    "freeze_days",
    "invitations",
    "pt_sessions",
    "session_credits",
];
const REF_REQUIRED_PROMOTION_TYPES = new Set(["package", "product"]);

const packagePromotionLineSchema = z.object({
    type: z.enum(PROMOTION_TYPE_ENUM),
    refId: z.preprocess(emptyToNull, objectId.nullable().optional()),
    quantity: z.coerce.number().int().min(1).default(1),
    name: z.string().trim().max(160).optional().default(""),
}).superRefine((line, ctx) => {
    if (REF_REQUIRED_PROMOTION_TYPES.has(line.type) && !line.refId) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${line.type} promotions require refId`,
            path: ["refId"],
        });
    }
    if (!REF_REQUIRED_PROMOTION_TYPES.has(line.type) && line.refId) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${line.type} promotions must not include refId`,
            path: ["refId"],
        });
    }
});

const packagePromotionsSchema = z.array(packagePromotionLineSchema).max(50).optional();

/** Accept systemId/memberId as number or string (frontend often sends numeric systemId). */
const memberIdInput = z.preprocess(
    (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : v),
    z.union([objectId, z.string().trim().min(1).max(40)])
);

/**
 * Optional hand-entered numeric id (System ID / Member ID). Blank means "assign automatically"
 * (500+); a typed value may be any free whole number, including ones below 500.
 */
const optionalManualId = (label) => z.preprocess(
    (v) => {
        if (v === "" || v === null || v === undefined) return undefined;
        if (typeof v === "string") {
            const trimmed = v.trim();
            return trimmed === "" ? undefined : Number(trimmed);
        }
        return v;
    },
    z.number({ error: `${label} must be a whole number` })
        .int(`${label} must be a whole number`)
        .min(1, `${label} must be at least 1`)
        .max(99999999, `${label} is too large`)
        .optional()
);

const plainText = (maxLen) =>
    z.string()
        .trim()
        .min(1)
        .max(maxLen)
        .transform(sanitizePlainText)
        .refine((val) => val.length >= 1, "Text is required");

const activityType = z.enum(["gym", "sessions"]);

/** Product-line category required when activityType is sessions; cleared for gym. */
function refineActivityCategory(data, ctx) {
    if (data.activityType === "sessions") {
        if (!data.categoryId) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Category is required when activity type is sessions",
                path: ["categoryId"],
            });
        }
    } else if (data.activityType === "gym" && data.categoryId != null && data.categoryId !== "") {
        // Allow clients to omit; strip is handled in controllers. Reject only if gym + categoryId set incorrectly.
        // Prefer forcing null at the API boundary by treating non-null as invalid for gym.
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Category must be empty when activity type is gym",
            path: ["categoryId"],
        });
    }
}
/** Any whole number of months (1–120), including legacy "1 year". */
const duration = z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((val) => isValidPackageDuration(val), {
        message: "Duration must be a whole number of months between 1 and 120",
    })
    .transform((val) => formatPackageDuration(durationToMonths(val)));
const accessType = z.enum(["unlimited", "sessions"]);

function refinePackageAccessType(data, ctx) {
    if (data.accessType === "sessions") {
        const limit = Number(data.sessionLimit);
        if (!Number.isFinite(limit) || limit < 1) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Session limit must be at least 1 for session packages",
                path: ["sessionLimit"],
            });
        }
    }
}

const memberSource = z.enum([
    "Social media", "Walk in", "Word of mouth", "referral", "sales call", "data entry", "others",
]);

const loginSchema = z.object({
    username: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().min(1).max(200).optional(),
    password: z.string().min(1).max(200),
}).refine((data) => Boolean(data.username || data.email), {
    message: "Username and password are required",
});

const selectTenantSchema = z.object({
    selectionToken: z.string().trim().min(20).max(2000),
    tenantId: z.string().trim().min(1).max(64),
});

const setupPasswordSchema = z.object({
    token: z.string().trim().min(20).max(200),
    password: strongPassword,
});

const forgotPasswordSchema = z.object({
    email: z.string().trim().email().max(200),
});

const createMemberSchema = z.object({
    name: z.string().trim().min(1).max(120),
    phones: z.string().trim().min(5).max(40),
    nationalId: z.preprocess(emptyToNull, z.string().trim().max(40).nullable().optional()),
    // photo is intentionally omitted — only set via PATCH /members/:id/photo
    gender: z.preprocess(emptyToNull, z.enum(["male", "female"]).nullable().optional()),
    birthdate: z.preprocess(emptyToNull, z.string().max(40).nullable().optional()),
    source: z.preprocess(emptyToNull, memberSource.nullable().optional()),
    packageId: nullableObjectId,
    assignedSales: nullableObjectId,
    coachId: nullableObjectId,
    // Branch the person is first added at (lists guests there; it ties them to nothing).
    locationId: nullableObjectId,
    // Optional hand-entered System ID (S-number). Blank = next automatic id (500+).
    systemId: optionalManualId("System ID"),
});

const updateMemberSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    phones: z.string().trim().min(5).max(40).optional(),
    gender: z.preprocess(emptyToNull, z.enum(["male", "female"]).nullable().optional()),
    birthdate: z.preprocess(emptyToNull, z.string().max(40).nullable().optional()),
    source: z.preprocess(emptyToNull, memberSource.nullable().optional()),
    createdLocationId: nullableObjectId,
}).superRefine((data, ctx) => {
    const hasPersonal =
        data.name !== undefined
        || data.phones !== undefined
        || data.gender !== undefined
        || data.birthdate !== undefined
        || data.source !== undefined
        || data.createdLocationId !== undefined;
    if (!hasPersonal) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "At least one field is required", path: ["name"] });
        return;
    }
    if (hasPersonal && (data.name === undefined || data.name === null || String(data.name).trim() === "")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Name is required", path: ["name"] });
    }
});

const freezeMemberSchema = z.object({
    startDate: z.string().min(1),
    endDate: z.string().min(1),
});

const blockMemberSchema = z.object({
    reason: z.preprocess(emptyToNull, plainText(500).nullable().optional()),
});

const suspendMemberSchema = z.object({
    suspendedUntil: z.string().min(1, "Suspension end date is required"),
    reason: z.preprocess(emptyToNull, plainText(500).nullable().optional()),
}).superRefine((data, ctx) => {
    const end = new Date(data.suspendedUntil);
    if (Number.isNaN(end.getTime())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid suspension end date", path: ["suspendedUntil"] });
        return;
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (end < today) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Suspension end date must be today or later", path: ["suspendedUntil"] });
    }
});

const addNoteSchema = z.object({
    text: plainText(2000),
});

const addAlertSchema = z.object({
    text: plainText(2000),
});

const invitationSchema = z.object({
    invitedName: z.string().trim().min(1).max(120),
    invitedPhone: z.string().trim().min(5, "Invited phone is required").max(40),
});

/**
 * Optional payment-plan payload on assign (Phase 3–4 UI). Schema accepts it now
 * so controllers can persist without a second validation pass. Zero deposit is
 * rejected when mode is deposit. Sales/Receptionist request-flow is scaffolded
 * via existing package-exception pattern later.
 */
/** Member / platform cash payment methods (Visa, Cash, Instapay/Bank Transfer). */
const paymentMethodSchema = z.enum(["visa", "cash", "instapay_bank_transfer"]);

const memberPaymentPlanInputSchema = z.object({
    mode: z.enum(["full", "deposit", "installments"]).default("full"),
    listPrice: z.coerce.number().nonnegative().optional(),
    /** How the initial cash was collected (required for deposit / installments). */
    method: paymentMethodSchema.optional(),
    deposit: z.object({
        initialPaid: z.coerce.number().positive("Deposit must be greater than zero").optional(),
        initialPercent: z.coerce.number().gt(0).max(100).optional(),
        /** Date the first deposit was collected (defaults to assign time). */
        initialPaidAt: z.string().max(40).nullable().optional(),
        /** Expected 2nd deposit date (stored as settleBy). */
        settleBy: z.string().max(40).nullable().optional(),
        settleByMode: z.enum(["date", "period_days"]).optional(),
        periodDays: z.coerce.number().int().positive().optional(),
    }).optional(),
    installmentScheduleMeta: z.object({
        dueMode: z.enum(["equal_splits", "fixed_day_of_month"]).optional(),
        dayOfMonth: z.coerce.number().int().min(1).max(28).optional(),
        count: z.coerce.number().int().min(2).max(24).optional(),
    }).optional(),
    /** Explicit installment rows (amount and/or %). Blank rows share leftover equally. */
    installments: z.array(z.object({
        agreedAmount: z.coerce.number().nonnegative().optional(),
        agreedPercent: z.coerce.number().min(0).max(100).optional(),
    })).min(2).max(24).optional(),
}).optional();

const recordPaymentPlanPaymentSchema = z.object({
    amountPaid: z.coerce.number().nonnegative().optional(),
    waiveRemainder: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    installmentIndex: z.coerce.number().int().positive().optional(),
    method: paymentMethodSchema.optional(),
    note: z.string().trim().max(500).nullable().optional(),
    /** Actual date of this settlement payment (defaults to now). Becomes package start when deposit settles. */
    paidAt: z.string().max(40).nullable().optional(),
    settleBy: z.string().max(40).nullable().optional(),
    dueAt: z.string().max(40).nullable().optional(),
    periodDays: z.coerce.number().int().positive().optional(),
}).refine(
    (data) => (Number(data.amountPaid) > 0) || data.waiveRemainder === true || data.settleBy || data.dueAt || data.periodDays,
    { message: "Provide amountPaid, waiveRemainder, or an extend date" }
).refine(
    (data) => !(Number(data.amountPaid) > 0) || Boolean(data.method),
    { message: "Payment method is required when recording a payment", path: ["method"] }
);

const adjustInstallmentSchema = z.object({
    installmentIndex: z.coerce.number().int().positive(),
    agreedAmount: z.coerce.number().nonnegative(),
    reason: z.string().trim().max(500).nullable().optional(),
});

const sharePartnerSchema = z.object({
    mode: z.enum(["existing", "new"]),
    systemId: z.preprocess(
        (v) => (v == null || v === "" ? undefined : String(v).trim()),
        z.string().min(1).max(40).optional()
    ),
    name: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(1).max(40).optional(),
}).superRefine((data, ctx) => {
    if (data.mode === "existing" && !data.systemId) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Share partner system ID is required",
            path: ["systemId"],
        });
    }
    if (data.mode === "new") {
        if (!data.name) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Share partner name is required",
                path: ["name"],
            });
        }
        if (!data.phone) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Share partner phone is required",
                path: ["phone"],
            });
        }
    }
});

const assignPackageSchema = z.object({
    packageId: objectId,
    name: z.string().trim().min(1).max(120),
    activityType: activityType.optional(),
    categoryId: nullableObjectId,
    duration,
    accessType: accessType.optional(),
    sessionLimit: z.coerce.number().int().nonnegative().optional(),
    price: z.coerce.number().nonnegative().optional(),
    freezeLimitDays: z.coerce.number().int().nonnegative().optional(),
    invitationLimit: z.coerce.number().int().nonnegative().optional(),
    renewalDiscountPercent: z.coerce.number().min(0).max(100).optional(),
    // Cash collected now; must be > 0 (zero deposit / zero upfront not allowed).
    pricePaid: z.coerce.number().positive("Price paid must be greater than zero"),
    discountPercent: z.coerce.number().min(0).max(100).optional(),
    startDate: z.string().max(40).nullable().optional(),
    endDate: z.string().max(40).nullable().optional(),
    locationId: nullableObjectId,
    upgrade: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    paymentPlan: memberPaymentPlanInputSchema,
    shareAsShared: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    sharePartner: sharePartnerSchema.optional(),
    sharePartners: z.array(sharePartnerSchema).min(1).max(9).optional(),
    promotions: packagePromotionsSchema,
    // Hand-entered Member ID for a first subscription. Blank = automatic (500+).
    manualMemberId: optionalManualId("Member ID"),
    appOrderId: objectId.optional(),
}).superRefine((data, ctx) => {
    refinePackageAccessType(data, ctx);
    if (data.activityType != null) {
        refineActivityCategory(data, ctx);
    }
    const plan = data.paymentPlan;
    const mode = plan?.mode || "full";
    if (!plan?.method) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Payment method is required (visa, cash, or instapay_bank_transfer)",
            path: ["paymentPlan", "method"],
        });
    }
    if (mode === "full") return;
    if (plan.mode === "deposit") {
        const paid = plan.deposit?.initialPaid ?? data.pricePaid;
        const pct = plan.deposit?.initialPercent;
        if (!(Number(paid) > 0) && !(Number(pct) > 0)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Deposit requires an upfront amount greater than zero",
                path: ["paymentPlan", "deposit"],
            });
        }
    }
    if (plan.mode === "installments") {
        if (!(Number(data.pricePaid) > 0)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "First installment payment must be greater than zero",
                path: ["pricePaid"],
            });
        }
        const count = plan.installmentScheduleMeta?.count;
        const rows = plan.installments;
        if ((!rows || rows.length < 2) && !(Number(count) >= 2)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Installments require at least 2 rows or count >= 2",
                path: ["paymentPlan", "installments"],
            });
        }
        if (plan.installmentScheduleMeta?.dueMode === "fixed_day_of_month"
            && !(Number(plan.installmentScheduleMeta?.dayOfMonth) >= 1)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "dayOfMonth is required for fixed day-of-month schedules",
                path: ["paymentPlan", "installmentScheduleMeta", "dayOfMonth"],
            });
        }
    }
});

/** Platform manual payment proof fields used by signup / deposit flows (Phase 2). */
const manualPaymentKindSchema = z.object({
    paymentKind: z.enum(["full_period", "deposit", "deposit_settlement"]).optional(),
    percentOfPlan: z.coerce.number().min(0).max(100).nullable().optional(),
    appliedToward: z.enum(["period", "deposit"]).optional(),
    method: paymentMethodSchema.optional(),
});

/** Managerial accept/deny for a post-create contract review. */
const reviewSubscriptionSchema = z.object({
    decision: z.enum(["accept", "deny"]),
    reason: z.string().trim().max(500).nullable().optional(),
});

/** Partial update of an already-assigned subscription (Owner / GM / Sales Manager). */
const updateSubscriptionSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    activityType: activityType.optional(),
    categoryId: nullableObjectId,
    duration: duration.optional(),
    accessType: accessType.optional(),
    sessionLimit: z.coerce.number().int().nonnegative().optional(),
    price: z.coerce.number().nonnegative().optional(),
    freezeLimitDays: z.coerce.number().int().nonnegative().optional(),
    invitationLimit: z.coerce.number().int().nonnegative().optional(),
    renewalDiscountPercent: z.coerce.number().min(0).max(100).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    pricePaid: z.coerce.number().nonnegative().optional(),
    discountPercent: z.coerce.number().min(0).max(100).optional(),
    startDate: z.string().max(40).nullable().optional(),
    endDate: z.string().max(40).nullable().optional(),
    /** Sales / Sales Manager credited on this contract. Empty string clears. */
    salesPersonId: z.preprocess(emptyToNull, objectId.nullable().optional()),
    reason: z.string().trim().max(1000).nullable().optional(),
}).refine(
    (data) => Object.prototype.hasOwnProperty.call(data, "salesPersonId")
        || Object.entries(data).some(([key, value]) => key !== "salesPersonId" && value !== undefined && value !== null && value !== ""),
    { message: "At least one field is required" }
).superRefine((data, ctx) => {
    if (data.accessType === "sessions") {
        refinePackageAccessType(data, ctx);
    }
    if (data.activityType != null) {
        refineActivityCategory(data, ctx);
    }
});

const createExceptionSchema = z.object({
    memberId: memberIdInput,
    // Set when the request sells a package a member asked for in the app.
    appOrderId: objectId.optional(),
    // Hand-entered Member ID applied on approval. Blank = automatic (500+).
    manualMemberId: optionalManualId("Member ID"),
    basePackageId: objectId,
    hasException: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    activityType: activityType.optional(),
    categoryId: nullableObjectId,
    duration: duration.optional(),
    accessType: accessType.optional(),
    sessionLimit: z.coerce.number().int().nonnegative().optional(),
    price: z.coerce.number().nonnegative().optional(),
    freezeLimitDays: z.coerce.number().int().nonnegative().optional(),
    invitationLimit: z.coerce.number().int().nonnegative().optional(),
    renewalDiscountPercent: z.coerce.number().min(0).max(100).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    pricePaid: z.coerce.number().nonnegative().optional(),
    discountPercent: z.coerce.number().min(0).max(100).optional(),
    startDate: z.string().max(40).nullable().optional(),
    endDate: z.string().max(40).nullable().optional(),
    reason: z.string().trim().max(1000).nullable().optional(),
    locationId: nullableObjectId,
    upgrade: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    paymentPlan: memberPaymentPlanInputSchema,
    shareAsShared: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    sharePartner: sharePartnerSchema.optional(),
    sharePartners: z.array(sharePartnerSchema).min(1).max(9).optional(),
    promotions: packagePromotionsSchema,
}).superRefine((data, ctx) => {
    if (data.accessType === "sessions") {
        refinePackageAccessType(data, ctx);
    }
    if (data.activityType != null) {
        refineActivityCategory(data, ctx);
    }
    const plan = data.paymentPlan;
    const mode = plan?.mode || "full";
    if (!plan?.method) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Payment method is required (visa, cash, or instapay_bank_transfer)",
            path: ["paymentPlan", "method"],
        });
    }
    if (mode === "full") return;
    if (plan.mode === "deposit") {
        const paid = plan.deposit?.initialPaid ?? data.pricePaid;
        const pct = plan.deposit?.initialPercent;
        if (!(Number(paid) > 0) && !(Number(pct) > 0)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Deposit requires an upfront amount greater than zero",
                path: ["paymentPlan", "deposit"],
            });
        }
    }
    if (plan.mode === "installments") {
        if (!(Number(data.pricePaid) > 0)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "First installment payment must be greater than zero",
                path: ["pricePaid"],
            });
        }
        const count = plan.installmentScheduleMeta?.count;
        const rows = plan.installments;
        if ((!rows || rows.length < 2) && !(Number(count) >= 2)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Installments require at least 2 rows or count >= 2",
                path: ["paymentPlan", "installments"],
            });
        }
        if (plan.installmentScheduleMeta?.dueMode === "fixed_day_of_month"
            && !(Number(plan.installmentScheduleMeta?.dayOfMonth) >= 1)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "dayOfMonth is required for fixed day-of-month schedules",
                path: ["paymentPlan", "installmentScheduleMeta", "dayOfMonth"],
            });
        }
    }
});

const exceptionStatusSchema = z.object({
    status: z.enum(["accepted", "rejected"]),
    reviewNote: z.string().trim().max(500).nullable().optional(),
});

const salesRequestSchema = z.object({
    memberId: memberIdInput,
});

const salesRequestStatusSchema = z.object({
    status: z.enum(["accepted", "rejected"]),
});

const GYM_ROLES = ["Owner", "General Manager", "Receptionist", "Coach", "Head Coach", "Accountant", "Sales", "Sales Manager", "Retail"];

const createStaffSchema = z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().max(200),
    // Omit or blank → invite email so the staff member sets their own password.
    password: z.preprocess(
        (value) => (value == null || String(value).trim() === "" ? undefined : value),
        strongPassword.optional()
    ),
    mobile_number: z.string().trim().min(5).max(40).optional(),
    username: z.preprocess(
        (value) => (value == null || String(value).trim() === "" ? undefined : String(value).trim()),
        z.string().min(3).max(30).optional()
    ),
    role: z.enum(GYM_ROLES),
    canAccessAllLocations: z.boolean().optional(),
    allowedLocationIds: z.array(z.string().trim().min(1)).optional(),
}).superRefine((data, ctx) => {
    if (
        data.canAccessAllLocations === false
        && Array.isArray(data.allowedLocationIds)
        && data.allowedLocationIds.length === 0
    ) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Select at least one branch, or enable access to all locations",
            path: ["allowedLocationIds"],
        });
    }
});

// Zod v4: .partial() cannot run on schemas that already have refinements — keep the
// object shape separate, then attach superRefine to create/update variants.
const packageFieldsSchema = z.object({
    name: z.string().trim().min(1).max(120),
    activityType,
    categoryId: nullableObjectId,
    duration,
    accessType: accessType.optional(),
    sessionLimit: z.coerce.number().int().nonnegative().optional(),
    price: z.coerce.number().nonnegative(),
    freezeLimitDays: z.coerce.number().int().nonnegative().optional(),
    invitationLimit: z.coerce.number().int().nonnegative().optional(),
    renewalDiscountPercent: z.coerce.number().min(0).max(100).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    isShared: z.preprocess(
        (v) => v === true || v === "true" || v === 1 || v === "1",
        z.boolean()
    ).optional(),
    sharedMemberCount: z.coerce.number().int().min(2).max(10).optional(),
    includesOpenGym: z.boolean().optional(),
    visibleInApp: z.boolean().optional(),
    opensAllSessions: z.boolean().optional(),
    opensSessionIds: z.array(z.string().trim().min(1)).optional(),
    opensCategoryIds: z.array(z.string().trim().min(1)).optional(),
    sessionCredits: z.coerce.number().int().nonnegative().optional(),
    sessionAllocations: z.array(z.object({
        refType: z.enum(["session", "category"]),
        refId: z.string().trim().min(1),
        credits: z.coerce.number().int().min(1),
    })).max(200).optional(),
    locationScope: z.enum(["all", "branches"]).optional(),
    eligibleLocationIds: z.array(z.string().trim().min(1)).optional(),
    promotions: packagePromotionsSchema,
});

function refinePackageLocationScope(data, ctx) {
    if (data.locationScope === "branches" && (!data.eligibleLocationIds || data.eligibleLocationIds.length === 0)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Select at least one branch when location scope is branches",
            path: ["eligibleLocationIds"],
        });
    }
}

function refinePackageSessionInclusions(data, ctx) {
    if (data.opensAllSessions === true) return;
    const opens = Array.isArray(data.opensSessionIds) ? data.opensSessionIds : [];
    const categories = Array.isArray(data.opensCategoryIds) ? data.opensCategoryIds : [];
    const hasPool = opens.length > 0 || categories.length > 0;
    if (hasPool) {
        const credits = Number(data.sessionCredits);
        if (!Number.isFinite(credits) || credits < 1) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Session credits must be at least 1 when the package opens sessions or categories",
                path: ["sessionCredits"],
            });
        }
    }
    if (data.includesOpenGym === false && !hasPool) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Package must include open gym and/or at least one session or category",
            path: ["includesOpenGym"],
        });
    }
}

const createPackageSchema = packageFieldsSchema
    .superRefine(refinePackageLocationScope)
    .superRefine(refinePackageAccessType)
    .superRefine(refinePackageSessionInclusions)
    .superRefine(refineActivityCategory);

const updatePackageSchema = packageFieldsSchema.partial().extend({
    isActive: z.boolean().optional(),
}).superRefine(refinePackageLocationScope).superRefine((data, ctx) => {
    if (data.accessType === "sessions" || (data.sessionLimit !== undefined && data.accessType !== "unlimited")) {
        refinePackageAccessType(
            { accessType: data.accessType ?? "sessions", sessionLimit: data.sessionLimit },
            ctx,
        );
    }
}).superRefine(refinePackageSessionInclusions).superRefine((data, ctx) => {
    if (data.activityType != null) {
        refineActivityCategory(data, ctx);
    }
});

const sessionFieldsSchema = z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).nullable().optional(),
    categoryId: z.preprocess(
        (v) => (v === "" || v === undefined ? undefined : v === null ? null : v),
        z.union([z.string().trim().min(1), z.null()]).optional()
    ),
    defaultDurationMinutes: z.coerce.number().int().min(15).max(24 * 60).optional(),
    defaultCapacity: z.coerce.number().int().min(1).max(500).optional(),
    allowDropIn: z.boolean().optional(),
    visibleInApp: z.boolean().optional(),
    appPictures: z.enum(["default", "show", "icons", "hide"]).optional(),
    appIcon: z.enum(CLASS_ICONS).nullable().optional(),
    dropInPrice: z.preprocess(
        (v) => (v === "" || v === undefined ? undefined : v === null ? null : v),
        // nullable first: coerce alone turns null (use the gym default) into 0.
        z.coerce.number().min(0).nullable().optional()
    ),
    locationScope: z.enum(["all", "branches"]).optional(),
    eligibleLocationIds: z.array(z.string().trim().min(1)).optional(),
});

const flexibleDate = z.preprocess(
    (v) => {
        if (v == null || v === "") return undefined;
        const s = String(v).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.000Z`;
        return s;
    },
    z.string().datetime().optional()
);

function refineSeriesCoachAssignment(data, ctx) {
    const coaches = Array.isArray(data.coachIds) ? data.coachIds : [];
    const guest = String(data.guestCoachName || "").trim();
    if (!coaches.length && !guest) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Select at least one coach or enter a guest coach name",
            path: ["coachIds"],
        });
    }
}

const sessionSeriesFieldsSchema = z.object({
    sessionId: objectId,
    locationId: objectId,
    // No .default() here — validate middleware replaces req.body with parsed data,
    // and defaults on a .partial() update schema would inject empty coach fields.
    coachIds: z.array(objectId).optional(),
    guestCoachName: z.string().trim().max(120).optional(),
    dayOfWeek: z.coerce.number().int().min(0).max(6),
    startTimeLocal: z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    durationMinutes: z.coerce.number().int().min(15).max(24 * 60).optional(),
    capacity: z.coerce.number().int().min(1).max(500).optional(),
    effectiveFrom: flexibleDate,
    effectiveUntil: z.preprocess(
        (v) => {
            if (v == null || v === "") return null;
            const s = String(v).trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.000Z`;
            return s;
        },
        z.string().datetime().nullable().optional()
    ),
});

const createSessionSeriesSchema = sessionSeriesFieldsSchema.superRefine((data, ctx) => {
    refineSeriesCoachAssignment({
        coachIds: data.coachIds ?? [],
        guestCoachName: data.guestCoachName ?? "",
    }, ctx);
});

const updateSessionSeriesSchema = sessionSeriesFieldsSchema.partial().superRefine((data, ctx) => {
    // Only when both coach fields are in the payload; otherwise the controller merges with existing values
    if (data.coachIds === undefined || data.guestCoachName === undefined) return;
    refineSeriesCoachAssignment(data, ctx);
});

const updateSessionSlotSchema = z.object({
    sessionId: objectId.optional(),
    startAt: z.string().datetime().optional(),
    endAt: z.string().datetime().optional(),
    slotDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    startTimeLocal: z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    durationMinutes: z.coerce.number().int().min(15).max(24 * 60).optional(),
    coachIds: z.array(objectId).optional(),
    guestCoachName: z.string().trim().max(120).optional(),
    capacity: z.coerce.number().int().min(1).max(500).optional(),
    locationId: objectId.optional(),
    status: z.enum(["scheduled", "cancelled"]).optional(),
}).superRefine((data, ctx) => {
    if (data.slotDate && !data.startTimeLocal && !data.startAt) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "startTimeLocal is required when slotDate is provided",
            path: ["startTimeLocal"],
        });
    }
    if (data.coachIds === undefined || data.guestCoachName === undefined) return;
    refineSeriesCoachAssignment(data, ctx);
});

/** One-off timetable slot (not generated from a weekly series). */
const createSessionSlotSchema = z.object({
    sessionId: objectId,
    locationId: objectId,
    coachIds: z.array(objectId).optional(),
    guestCoachName: z.string().trim().max(120).optional(),
    slotDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
    startTimeLocal: z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    durationMinutes: z.coerce.number().int().min(15).max(24 * 60).optional(),
    capacity: z.coerce.number().int().min(1).max(500).optional(),
}).superRefine((data, ctx) => {
    refineSeriesCoachAssignment({
        coachIds: data.coachIds ?? [],
        guestCoachName: data.guestCoachName ?? "",
    }, ctx);
});

const createSessionSchema = sessionFieldsSchema.superRefine(refinePackageLocationScope);

const updateSessionSchema = sessionFieldsSchema.partial().extend({
    isActive: z.boolean().optional(),
}).superRefine(refinePackageLocationScope);

const optionalText = (maxLen) =>
    z.preprocess(
        emptyToNull,
        z.string().trim().max(maxLen).nullable().optional()
    );

const createWhatsAppTemplateSchema = z.object({
    name: z.string().trim().min(1).max(120),
    type: z.string().trim().min(1).max(60),
    introText: optionalText(2000),
    bodyText: optionalText(4000),
    introTextAr: optionalText(2000),
    bodyTextAr: optionalText(4000),
    includeLiveData: z.preprocess(
        (v) => {
            if (v === undefined || v === null || v === "") return undefined;
            if (v === true || v === "true" || v === 1 || v === "1") return true;
            if (v === false || v === "false" || v === 0 || v === "0") return false;
            return Boolean(v);
        },
        z.boolean().optional()
    ),
    defaultPackageIds: z.array(objectId).optional(),
    defaultDiscountPercent: z.coerce.number().min(0).max(100).optional(),
    allowedRoles: z.array(z.enum([
        "Owner", "General Manager", "Sales Manager", "Sales", "Receptionist", "Accountant",
        "Coach", "Head Coach", "Retail",
    ])).optional(),
    isDefault: z.preprocess(
        (v) => {
            if (v === undefined || v === null || v === "") return undefined;
            if (v === true || v === "true" || v === 1 || v === "1") return true;
            if (v === false || v === "false" || v === 0 || v === "0") return false;
            return Boolean(v);
        },
        z.boolean().optional()
    ),
});

const updateWhatsAppTemplateSchema = createWhatsAppTemplateSchema.partial().extend({
    isActive: z.boolean().optional(),
});

const logWhatsAppTemplateSendSchema = z.object({
    memberId: z.union([objectId, z.string().trim().min(1).max(40)]).optional().nullable(),
    memberName: z.string().trim().max(120).optional().nullable(),
    kind: z.string().trim().max(50).optional().nullable(),
    code: z.string().trim().max(100).optional().nullable(),
    templateId: objectId.optional().nullable(),
});

const sendWhatsAppMessageSchema = z.object({
    phone: z.string().trim().min(3).max(32),
    text: plainText(4000),
    memberId: z.preprocess(emptyToNull, memberIdInput.nullable().optional()),
    memberName: z.string().trim().max(120).optional().nullable(),
    kind: z.string().trim().max(50).optional().nullable(),
    code: z.string().trim().max(100).optional().nullable(),
    templateId: nullableObjectId,
    sendAsUserId: nullableObjectId,
});

const sendWhatsAppImageSchema = z.object({
    phone: z.string().trim().min(3).max(32),
    caption: z.string().trim().max(1000).optional().default(""),
    memberId: z.preprocess(emptyToNull, memberIdInput.nullable().optional()),
    memberName: z.string().trim().max(120).optional().nullable(),
    kind: z.string().trim().max(50).optional().nullable(),
    code: z.string().trim().max(100).optional().nullable(),
});

const egpCurrency = z.preprocess(() => "EGP", z.literal("EGP"));
// Plan keys are free-form slugs so super admin can create any tier.
const planKeySchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,31}$/, "Plan key must be 2-32 lowercase letters, numbers, hyphens or underscores");

const createPlanSchema = z.object({
    key: planKeySchema,
    name: z.string().trim().min(1).max(100),
    priceMonthly: z.coerce.number().min(0),
    priceYearly: z.coerce.number().min(0),
    currency: egpCurrency,
    features: z.array(z.string()).default([]),
    allowedRoles: z.array(z.string()).default([]),
    limits: z.object({
        maxMembers: z.coerce.number().min(1).default(500),
        maxStaff: z.coerce.number().min(1).default(10),
        maxBranches: z.coerce.number().min(1).default(1),
    }).default({}),
    isActive: z.boolean().optional(),
});

const updatePlanSchema = createPlanSchema.partial();

const tenantSlugSchema = z.string().trim().min(2).max(50).toLowerCase().regex(/^[a-z0-9-]+$/, "Slug must only contain lowercase alphanumeric characters and dashes");

const brandingDisplayName = z.preprocess(
    (v) => (v == null || v === "" ? v : sanitizePlainText(String(v)).slice(0, 120) || null),
    z.string().nullable().optional()
);

const profileText = (max) => z.preprocess(
    (v) => (v == null ? v : sanitizePlainText(String(v)).trim().slice(0, max) || null),
    z.string().nullable().optional()
);

const tenantNotificationSettingsSchema = z.object({
    weeklyDigest: z.boolean().optional(),
}).optional();

const tenantOnboardingSettingsSchema = z.object({
    dismissed: z.boolean().optional(),
}).optional();

const tenantBillingProfileSchema = z.object({
    legalName: profileText(160),
    taxNumber: profileText(40),
    commercialRegistration: profileText(40),
    addressLine1: profileText(200),
    addressLine2: profileText(200),
    city: profileText(80),
    region: profileText(80),
    postalCode: profileText(20),
    country: profileText(80),
    billingEmail: z.preprocess(
        (v) => (v == null || v === "" ? null : String(v).trim().toLowerCase()),
        z.string().email("Enter a valid billing email").max(160).nullable().optional()
    ),
    phone: profileText(30),
}).optional();

const contractTermsText = z.preprocess(
    (v) => (v == null ? v : sanitizePlainText(String(v))),
    z.string().max(20000, "Contract terms must be under 20,000 characters").optional()
);

const tenantSettingsSchema = z.object({
    notifications: tenantNotificationSettingsSchema,
    onboarding: tenantOnboardingSettingsSchema,
    billingProfile: tenantBillingProfileSchema,
    contractTerms: contractTermsText,
    branding: z.object({
        logoKey: z.string().nullable().optional(),
        displayName: brandingDisplayName,
        palette: z.object({
            navbar: z.string().optional(),
            primary: z.string().optional(),
            secondary: z.string().optional(),
            accent: z.string().optional(),
            background: z.string().optional(),
            text: z.string().optional(),
            icon: z.string().optional(),
        }).optional(),
    }).optional(),
    locale: z.object({
        currency: z.string().trim().length(3).toUpperCase().optional(),
        countryCode: z.string().trim().max(6).optional(),
        timezone: z.string().trim().max(100).optional(),
        language: z.string().trim().max(10).optional(),
    }).optional(),
    enabledActivities: z.array(z.string().trim().min(1)).optional(),
    defaultSessionDropInPrice: z.coerce.number().min(0).optional(),
    defaultOpenGymDropInPrice: z.coerce.number().min(0).optional(),
    whatsapp: z.object({
        phoneNumberId: z.string().trim().nullable().optional(),
        businessAccountId: z.string().trim().nullable().optional(),
        accessToken: z.string().trim().nullable().optional(),
    }).optional(),
    featureConfig: z.record(z.string(), z.any()).optional(),
    packageTransferFee: z.coerce.number().min(0).optional(),
    settings: z.object({
        notifications: tenantNotificationSettingsSchema,
        onboarding: tenantOnboardingSettingsSchema,
        contractTerms: contractTermsText,
        defaultSessionDropInPrice: z.coerce.number().min(0).optional(),
        defaultOpenGymDropInPrice: z.coerce.number().min(0).optional(),
        branding: z.object({
            logoKey: z.string().nullable().optional(),
            displayName: brandingDisplayName,
            palette: z.object({
                navbar: z.string().optional(),
                primary: z.string().optional(),
                secondary: z.string().optional(),
                accent: z.string().optional(),
                background: z.string().optional(),
                text: z.string().optional(),
                icon: z.string().optional(),
            }).optional(),
        }).optional(),
        locale: z.object({
            currency: z.string().trim().length(3).toUpperCase().optional(),
            countryCode: z.string().trim().max(6).optional(),
            timezone: z.string().trim().max(100).optional(),
            language: z.string().trim().max(10).optional(),
        }).optional(),
        enabledActivities: z.array(z.string().trim().min(1)).optional(),
        defaultSessionDropInPrice: z.coerce.number().min(0).optional(),
        defaultOpenGymDropInPrice: z.coerce.number().min(0).optional(),
        whatsapp: z.object({
            phoneNumberId: z.string().trim().nullable().optional(),
            businessAccountId: z.string().trim().nullable().optional(),
            accessToken: z.string().trim().nullable().optional(),
        }).optional(),
        featureConfig: z.record(z.string(), z.any()).optional(),
        packageTransferFee: z.coerce.number().min(0).optional(),
    }).optional(),
});

const trimmedText = (max) => z.preprocess((v) => (v == null ? "" : String(v).trim()), z.string().max(max));

/** PATCH /api/tenant/me/member-app: the owner's member app switches. */
const memberAppSettingsSchema = z.object({
    modules: z.object({
        catalog: z.boolean().optional(),
        booking: z.boolean().optional(),
        purchases: z.boolean().optional(),
        requests: z.boolean().optional(),
        coaching: z.boolean().optional(),
        training: z.boolean().optional(),
        pictures: z.boolean().optional(),
    }).strict().optional(),
    training: z.object({
        records: z.boolean().optional(),
        measurements: z.boolean().optional(),
        insights: z.boolean().optional(),
        ptPreview: z.boolean().optional(),
        ownCoachOnly: z.boolean().optional(),
    }).strict().optional(),
    guests: z.object({
        enabled: z.boolean().optional(),
    }).strict().optional(),
    catalog: z.object({
        showPrices: z.boolean().optional(),
        contactWhatsapp: z.preprocess(
            (v) => (v == null ? "" : String(v).trim()),
            z.string().max(30).regex(/^[+\d\s-]*$/, "Enter a phone number")
        ).optional(),
    }).strict().optional(),
    schedule: z.object({
        look: z.enum(["pictures", "icons", "plain"]).optional(),
        showPictures: z.boolean().optional(),
    }).strict().optional(),
    home: z.object({
        showProgress: z.boolean().optional(),
        showClassOffer: z.boolean().optional(),
    }).strict().optional(),
    gallery: z.object({
        enabled: z.boolean().optional(),
        locationIds: z.array(objectId).max(100).optional(),
    }).strict().optional(),
    booking: z.object({
        windowDays: z.coerce.number().int().min(1).max(60).optional(),
        cancelCutoffHours: z.coerce.number().int().min(0).max(72).optional(),
        maxActiveBookings: z.coerce.number().int().min(1).max(50).optional(),
        ptCancelCutoffHours: z.coerce.number().int().min(0).max(72).optional(),
        ptPriorityDays: z.coerce.number().int().min(0).max(14).optional(),
    }).strict().optional(),
    payments: z.object({
        atGym: z.object({
            enabled: z.boolean().optional(),
            holdHours: z.coerce.number().int().min(1).max(336).optional(),
        }).strict().optional(),
        instapay: z.object({
            enabled: z.boolean().optional(),
            ipa: trimmedText(80).optional(),
            mobile: z.preprocess(
                (v) => (v == null ? "" : String(v).trim()),
                z.string().max(20).regex(/^[+\d\s-]*$/, "Enter a phone number")
            ).optional(),
            accountName: trimmedText(80).optional(),
            paymentLink: z.preprocess(
                (v) => (v == null ? "" : String(v).trim()),
                z.string().max(300).refine((v) => v === "" || /^https:\/\/\S+$/i.test(v), "Enter an https:// link")
            ).optional(),
            instructions: trimmedText(500).optional(),
            proofWithinHours: z.coerce.number().int().min(1).max(168).optional(),
        }).strict().optional(),
        online: z.object({
            enabled: z.boolean().optional(),
            provider: z.enum(["paymob", "geidea"]).optional(),
            // Secrets are write-only: send a value to replace, leave out to keep.
            paymob: z.object({
                secretKey: z.string().trim().max(400).regex(/^\S*$/, "No spaces").optional(),
                publicKey: z.string().trim().max(200).regex(/^\S*$/, "No spaces").optional(),
                hmacSecret: z.string().trim().max(200).regex(/^\S*$/, "No spaces").optional(),
                integrationIds: z.preprocess(
                    (v) => (typeof v === "string" ? v.split(/[\s,]+/).filter(Boolean) : v),
                    z.array(z.coerce.number().int().positive()).max(10)
                ).optional(),
            }).strict().optional(),
            geidea: z.object({
                publicKey: z.string().trim().max(200).regex(/^\S*$/, "No spaces").optional(),
                apiPassword: z.string().trim().max(400).regex(/^\S*$/, "No spaces").optional(),
            }).strict().optional(),
        }).strict().optional(),
    }).strict().optional(),
}).strict();

const packageTransferFeeSchema = z.object({
    packageTransferFee: z.coerce.number().min(0),
});

const createTenantSchema = z.object({
    name: z.string().trim().min(1).max(120),
    slug: tenantSlugSchema,
    planId: objectId,
    status: z.enum(["trial", "active", "past_due", "suspended", "cancelled"]).optional(),
    featureOverrides: z.object({
        add: z.array(z.string()).optional(),
        remove: z.array(z.string()).optional(),
    }).optional(),
    roleOverrides: z.object({
        add: z.array(z.string()).optional(),
        remove: z.array(z.string()).optional(),
    }).optional(),
    limitOverrides: z.object({
        maxMembers: z.coerce.number().nullable().optional(),
        maxStaff: z.coerce.number().nullable().optional(),
        maxBranches: z.coerce.number().nullable().optional(),
    }).optional(),
    trialEndsAt: z.preprocess(emptyToNull, z.string().datetime().nullable().optional()),
    currentPeriodEnd: z.preprocess(emptyToNull, z.string().datetime().nullable().optional()),
    billingProviderCustomerId: z.preprocess(emptyToNull, z.string().nullable().optional()),
    settings: tenantSettingsSchema.optional(),
});

const updateTenantSchema = createTenantSchema.partial();

const updateTenantNameSchema = z.object({
    name: z.string().trim().min(1, "Gym name is required").max(120),
});

const updateEntitlementPolicySchema = z.object({
    entitlementPolicy: z.enum(["follow_tier", "snapshot"]),
});

const planPriceSchema = z.object({
    planId: objectId,
    cycle: z.enum(["monthly", "yearly"]),
    intervalCount: z.coerce.number().int().min(1).default(1),
    amount: z.coerce.number().min(0),
    currency: egpCurrency,
    isActive: z.boolean().default(true),
    validFrom: z.preprocess(emptyToNull, z.string().datetime().nullable().optional()),
    validUntil: z.preprocess(emptyToNull, z.string().datetime().nullable().optional()),
});

const publicSignupSchema = z.object({
    name: z.string().trim().min(2).max(120),
    slug: tenantSlugSchema,
    ownerName: z.string().trim().min(2).max(120),
    ownerEmail: z.string().trim().email().toLowerCase(),
    planKey: planKeySchema.default("basic"),
    cycle: z.enum(["monthly", "yearly"]).default("monthly"),
    intervalCount: z.coerce.number().int().min(1).default(1),
    trialDays: z.coerce.number().int().min(1).max(90).optional().default(14),
});

const maintenanceIntervalUnit = z.enum(["hour", "day", "week", "month"]);

const createMaintenanceItemSchema = z.object({
    title: plainText(200),
    description: z.string().trim().max(1000).optional().default(""),
    intervalValue: z.coerce.number().int().min(1).max(999),
    intervalUnit: maintenanceIntervalUnit,
    locationId: objectId.optional(),
    targetLocationIds: z.array(objectId).optional(),
    allLocations: z.boolean().optional().default(false),
}).superRefine((data, ctx) => {
    if (data.allLocations) return;
    if (Array.isArray(data.targetLocationIds) && data.targetLocationIds.length) return;
    if (data.locationId) return;
    ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "locationId, targetLocationIds, or allLocations is required",
        path: ["locationId"],
    });
});

const updateMaintenanceItemSchema = z.object({
    title: plainText(200).optional(),
    description: z.string().trim().max(1000).optional(),
    intervalValue: z.coerce.number().int().min(1).max(999).optional(),
    intervalUnit: maintenanceIntervalUnit.optional(),
    active: z.boolean().optional(),
}).refine(
    (data) => Object.keys(data).length > 0,
    { message: "At least one field is required" }
);

const copyMaintenanceItemSchema = z.object({
    targetLocationIds: z.array(objectId).optional(),
    allLocations: z.boolean().optional().default(false),
}).superRefine((data, ctx) => {
    if (data.allLocations) return;
    if (Array.isArray(data.targetLocationIds) && data.targetLocationIds.length) return;
    ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "targetLocationIds or allLocations is required",
        path: ["targetLocationIds"],
    });
});

const completeMaintenanceItemSchema = z.object({
    notes: z.string().trim().max(1000).optional().default(""),
});

// ── Retail, inventory and bar POS ────────────────────────────────────────────
const retailText = (maxLen) =>
    z.string().trim().max(maxLen).transform(sanitizePlainText).optional();
const money = z.coerce.number().finite().min(0).max(10_000_000);
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const requireAnyField = (data) => Object.keys(data).length > 0;

const createVendorSchema = z.object({
    name: plainText(120),
    type: z.enum(["in_house", "external"]).optional().default("external"),
    contactName: retailText(120),
    phone: retailText(40),
    email: z.string().trim().max(160).optional(),
    notes: retailText(500),
    commissionPercent: z.coerce.number().min(0).max(100).optional().default(0),
    locationId: objectId.optional(),
});

const updateVendorSchema = z.object({
    name: plainText(120).optional(),
    contactName: retailText(120),
    phone: retailText(40),
    email: z.string().trim().max(160).optional(),
    notes: retailText(500),
    commissionPercent: z.coerce.number().min(0).max(100).optional(),
    active: z.boolean().optional(),
}).refine(requireAnyField, { message: "At least one field is required" });

const createProductCategorySchema = z.object({
    name: plainText(80),
    section: z.enum(["retail", "bar"]),
    sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
});

const updateProductCategorySchema = z.object({
    name: plainText(80).optional(),
    section: z.enum(["retail", "bar"]).optional(),
    sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
    active: z.boolean().optional(),
}).refine(requireAnyField, { message: "At least one field is required" });

const createProductSchema = z.object({
    name: plainText(160),
    categoryId: objectId,
    vendorId: objectId.optional(),
    price: money,
    sku: retailText(64),
    trackStock: z.boolean().optional(),
    stockQty: z.coerce.number().int().min(0).max(1_000_000).optional().default(0),
    lowStockThreshold: z.coerce.number().int().min(0).max(1_000_000).optional().default(0),
    imageUrl: z.string().trim().max(500).optional(),
    locationId: objectId.optional(),
});

const updateProductSchema = z.object({
    name: plainText(160).optional(),
    categoryId: objectId.optional(),
    vendorId: objectId.optional(),
    price: money.optional(),
    sku: retailText(64),
    trackStock: z.boolean().optional(),
    lowStockThreshold: z.coerce.number().int().min(0).max(1_000_000).optional(),
    imageUrl: z.string().trim().max(500).optional(),
    active: z.boolean().optional(),
}).refine(requireAnyField, { message: "At least one field is required" });

const stockChangeSchema = z.object({
    mode: z.enum(["restock", "adjust"]),
    qty: z.coerce.number().int().min(-1_000_000).max(1_000_000),
    reason: retailText(300),
}).superRefine((data, ctx) => {
    if (data.qty === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Quantity cannot be zero", path: ["qty"] });
    }
    if (data.mode === "restock" && data.qty < 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Restock quantity must be positive", path: ["qty"] });
    }
});

const createSaleSchema = z.object({
    items: z.array(z.object({
        productId: objectId,
        qty: z.coerce.number().int().min(1).max(999),
    })).min(1).max(100),
    discount: money.optional().default(0),
    paymentMethod: z.enum(["cash", "card", "wallet"]).optional().default("cash"),
    memberId: nullableObjectId,
    note: retailText(300),
    locationId: objectId.optional(),
});

const refundSaleSchema = z.object({
    items: z.array(z.object({
        itemId: objectId,
        qty: z.coerce.number().int().min(1).max(999),
    })).min(1).optional(),
    reason: retailText(300),
});

const createVendorPayoutSchema = z.object({
    vendorId: objectId,
    periodFrom: dateKey,
    periodTo: dateKey,
    note: retailText(300),
});

const inboxReplySchema = z.object({
    text: plainText(4000),
});

/** Optional caption for multipart inbox image replies (field may be absent). */
const inboxImageReplySchema = z.object({
    caption: z.preprocess(
        (value) => (value === undefined || value === null ? "" : String(value)),
        z.string().trim().max(4000).transform(sanitizePlainText).default("")
    ),
});

/** Optional caption for multipart document replies. */
const inboxDocumentReplySchema = z.object({
    caption: z.preprocess(
        (value) => (value === undefined || value === null ? "" : String(value)),
        z.string().trim().max(4000).transform(sanitizePlainText).default("")
    ),
});

/** Voice/audio multipart — no body fields required. */
const inboxAudioReplySchema = z.object({
    ptt: z.preprocess(
        (value) => {
            if (value === undefined || value === null || value === "") return true;
            if (value === false || value === "false" || value === "0") return false;
            return true;
        },
        z.boolean()
    ).optional().default(true),
});

/** Start a WhatsApp conversation by phone (optional first message). */
const inboxStartConversationSchema = z.object({
    phone: z.string().trim().min(8).max(32),
    text: z.preprocess(
        (value) => (value === undefined || value === null ? "" : String(value)),
        z.string().trim().max(4000).transform(sanitizePlainText).default("")
    ),
    channelId: objectId.optional(),
});

// emptyToNull would turn an omitted field into null and silently unassign or
// unlink, so a patch must keep "missing" distinct from "clear".
const clearableObjectId = z
    .union([objectId, z.literal(""), z.null()])
    .optional()
    .transform((value) => (value === "" ? null : value));

const inboxConversationPatchSchema = z.object({
    assignedTo: clearableObjectId,
    status: z.enum(["open", "done", "snoozed"]).optional(),
    snoozedUntil: z.coerce.date().optional(),
    memberId: clearableObjectId,
    markRead: z.boolean().optional(),
}).refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: "At least one field is required",
});


// ── Foods (coaching nutrition plans) ─────────────────────────────────────────
const { FOOD_CATEGORIES } = require("../models/foodSchemas");

const foodText = (maxLen) =>
    z.preprocess(emptyToNull, z.string().trim().max(maxLen).transform(sanitizePlainText).nullable().optional());
const foodAliases = z.array(z.string().trim().min(1).max(80).transform(sanitizePlainText)).max(10).optional();
const nutrient = (max) => z.coerce.number().finite().min(0).max(max);
const optionalNutrient = (max) => z.preprocess(emptyToNull, nutrient(max).nullable().optional());

const foodPer100gSchema = z
    .object({
        kcal: nutrient(950),
        protein: nutrient(100),
        carbs: nutrient(100),
        fat: nutrient(100),
        fiber: optionalNutrient(100),
        sugar: optionalNutrient(100),
        satFat: optionalNutrient(100),
        sodiumMg: optionalNutrient(100000),
    })
    .refine((p) => p.protein + p.carbs + p.fat <= 101, {
        message: "Protein, carbs and fat can't add up to more than 100 g per 100 g",
        path: ["fat"],
    })
    .refine((p) => p.sugar == null || p.sugar <= p.carbs + 0.5, { message: "Sugar can't be more than carbs", path: ["sugar"] })
    .refine((p) => p.satFat == null || p.satFat <= p.fat + 0.5, { message: "Saturated fat can't be more than fat", path: ["satFat"] });

const foodServingSchema = z
    .object({
        label: z.object({ en: foodText(80), ar: foodText(80) }),
        grams: z.coerce.number().finite().min(0.1).max(5000),
    })
    .refine((s) => s.label.en || s.label.ar, { message: "A serving needs a label", path: ["label"] });

const customFoodFields = {
    name: z.object({ en: foodText(200), ar: foodText(200) }),
    aliases: z.object({ en: foodAliases, ar: foodAliases }).optional(),
    brand: foodText(120),
    category: z.enum(FOOD_CATEGORIES).optional(),
    per100g: foodPer100gSchema,
    servings: z.array(foodServingSchema).max(12).optional(),
    sourceNote: foodText(200),
};
const hasFoodName = (d) => !d.name || Boolean(d.name.en || d.name.ar);

const createCustomFoodSchema = z
    .object(customFoodFields)
    .refine(hasFoodName, { message: "Give the food a name in English or Arabic", path: ["name"] });

const updateCustomFoodSchema = z
    .object({ ...customFoodFields, archived: z.boolean() })
    .partial()
    .refine(requireAnyField, "Nothing to update")
    .refine(hasFoodName, { message: "Give the food a name in English or Arabic", path: ["name"] });

// ── Exercises (coaching workout plans) ───────────────────────────────────────
const { MUSCLES, MOVEMENTS, EQUIPMENT_TYPES, TRACKING_TYPES, LEVELS, CATEGORIES } = require("../models/exerciseSchemas");

const exerciseLines = z.array(z.string().trim().min(1).max(200).transform(sanitizePlainText)).max(8).optional();
const instructionLines = z.array(z.string().trim().min(1).max(600).transform(sanitizePlainText)).max(15).optional();
const equipmentSlug = z.preprocess(emptyToNull, z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,80}$/).nullable().optional());
const httpsUrl = z.preprocess(
    emptyToNull,
    z.string().trim().max(500).url().refine((u) => /^https:\/\//i.test(u), { message: "Use an https:// link" }).nullable().optional()
);

const customExerciseFields = {
    name: z.object({ en: foodText(160), ar: foodText(160) }),
    aliases: z.object({ en: foodAliases, ar: foodAliases }).optional(),
    primaryMuscle: z.enum(MUSCLES),
    secondaryMuscles: z.array(z.enum(MUSCLES)).max(6).optional(),
    movement: z.enum(MOVEMENTS),
    equipmentType: z.enum(EQUIPMENT_TYPES),
    trackingType: z.enum(TRACKING_TYPES).optional(),
    level: z.enum(LEVELS).optional(),
    unilateral: z.boolean().optional(),
    equipmentKey: equipmentSlug,
    category: z.enum(CATEGORIES).optional(),
    cues: z.object({ en: exerciseLines, ar: exerciseLines }).optional(),
    instructions: z.object({ en: instructionLines, ar: instructionLines }).optional(),
    mediaUrl: httpsUrl,
};
const hasExerciseName = (d) => !d.name || Boolean(d.name.en || d.name.ar);

const createCustomExerciseSchema = z
    .object(customExerciseFields)
    .refine(hasExerciseName, { message: "Give the exercise a name in English or Arabic", path: ["name"] });

const updateCustomExerciseSchema = z
    .object({ ...customExerciseFields, archived: z.boolean() })
    .partial()
    .refine(requireAnyField, "Nothing to update")
    .refine(hasExerciseName, { message: "Give the exercise a name in English or Arabic", path: ["name"] });

// ── Coaching plans (shared lifecycle) ────────────────────────────────────────
const coachingPlanHideSchema = z.object({
    note: z.preprocess(emptyToNull, z.string().trim().max(300).transform(sanitizePlainText).nullable().optional()),
});

const exerciseImageSchema = z.object({
    position: z.enum(["start", "end", "demo"]).optional(),
});

const exerciseDevicesSchema = z.object({
    equipmentIds: z.array(objectId).max(20),
});

module.exports = {
    inboxReplySchema,
    inboxImageReplySchema,
    inboxDocumentReplySchema,
    inboxAudioReplySchema,
    inboxStartConversationSchema,
    inboxConversationPatchSchema,
    loginSchema,
    selectTenantSchema,
    setupPasswordSchema,
    forgotPasswordSchema,
    createMemberSchema,
    updateMemberSchema,
    freezeMemberSchema,
    blockMemberSchema,
    suspendMemberSchema,
    // Staff account lock/suspend reuse the same body shape as members.
    blockStaffSchema: blockMemberSchema,
    suspendStaffSchema: suspendMemberSchema,
    addNoteSchema,
    addAlertSchema,
    invitationSchema,
    assignPackageSchema,
    memberPaymentPlanInputSchema,
    paymentMethodSchema,
    recordPaymentPlanPaymentSchema,
    adjustInstallmentSchema,
    manualPaymentKindSchema,
    updateSubscriptionSchema,
    reviewSubscriptionSchema,
    createExceptionSchema,
    exceptionStatusSchema,
    salesRequestSchema,
    salesRequestStatusSchema,
    createStaffSchema,
    createPackageSchema,
    updatePackageSchema,
    createSessionSchema,
    updateSessionSchema,
    createSessionSeriesSchema,
    updateSessionSeriesSchema,
    createSessionSlotSchema,
    updateSessionSlotSchema,
    createWhatsAppTemplateSchema,
    updateWhatsAppTemplateSchema,
    logWhatsAppTemplateSendSchema,
    sendWhatsAppMessageSchema,
    sendWhatsAppImageSchema,
    createPlanSchema,
    updatePlanSchema,
    createTenantSchema,
    updateTenantSchema,
    updateTenantNameSchema,
    tenantSettingsSchema,
    memberAppSettingsSchema,
    packageTransferFeeSchema,
    updateEntitlementPolicySchema,
    planPriceSchema,
    publicSignupSchema,
    createMaintenanceItemSchema,
    updateMaintenanceItemSchema,
    copyMaintenanceItemSchema,
    completeMaintenanceItemSchema,
    createVendorSchema,
    updateVendorSchema,
    createProductCategorySchema,
    updateProductCategorySchema,
    createProductSchema,
    updateProductSchema,
    stockChangeSchema,
    createSaleSchema,
    refundSaleSchema,
    createVendorPayoutSchema,
    createCustomFoodSchema,
    updateCustomFoodSchema,
    createCustomExerciseSchema,
    exerciseImageSchema,
    coachingPlanHideSchema,
    updateCustomExerciseSchema,
    exerciseDevicesSchema,
};
