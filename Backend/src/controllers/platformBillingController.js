const mongoose = require("mongoose");
const ManualPayment = require("../models/ManualPayment");
const Invoice = require("../models/Invoice");
const BillingEvent = require("../models/BillingEvent");
const Tenant = require("../models/Tenant");
const Plan = require("../models/Plan");
const TenantType = require("../models/TenantType");
const AuditLog = require("../models/AuditLog");
const billingService = require("../services/billing/billingService");
const invoiceService = require("../services/invoiceService");
const platformDeposit = require("../services/billing/platformDepositService");
const ownerMail = require("../services/ownerMail");
const { runAsPlatform } = require("../context/tenantContext");
const { parsePagination, buildPagination } = require("../utils/pagination");
const logger = require("../utils/logger");
const User = require("../models/User");
const mailer = require("../services/mailer");
const { BILLING_CURRENCY } = require("../config/currency");
const { assessLimitChange, overLimitResponse } = require("../services/planLimitService");
const { escapeRegex } = require("../utils/username");
const { invalidateAuthContext } = require("../middleware/authContextCache");
const { invalidateTenantCache, invalidatePlatformCache } = require("../utils/cacheInvalidator");
const { undoCancellation, clearDunning } = require("../services/billing/dunningService");
const { populateEntitlement, entitlementFromTenant } = require("../utils/entitlementLoader");
const { normalizePaymentMethod } = require("../constants/paymentMethods");

function normalizePaymentKind(value) {
    const kind = String(value || "full_period").trim();
    if (["full_period", "deposit", "deposit_settlement"].includes(kind)) return kind;
    return "full_period";
}

/**
 * Price for one billing period: the gym's own price when paying for its own type,
 * then the type's price, then a legacy plan price.
 */
async function resolvePeriodPrice(tenant, typeKey, periodMonths) {
    const ownType = tenant.tenantTypeId?.key ? tenant.tenantTypeId : null;
    const tenantType = ownType?.key === typeKey
        ? ownType
        : await TenantType.findOne({ key: typeKey, isActive: true });
    if (!tenantType) {
        const yearly = periodMonths % 12 === 0;
        const planPrice = await billingService.resolveActivePlanPrice(
            typeKey,
            yearly ? "yearly" : "monthly",
            yearly ? periodMonths / 12 : periodMonths
        );
        return Number(planPrice?.amount) || 0;
    }
    const override = tenant.billing?.priceOverride?.amount;
    if ((!ownType || ownType === tenantType) && override != null && Number.isFinite(Number(override))) {
        return Number(override);
    }
    return Number(TenantType.resolveTypePrice(tenantType, periodMonths)?.amount) || 0;
}

async function loadGracePeriodDays() {
    try {
        const schedule = await ownerMail.loadDunningSchedule();
        return schedule.gracePeriodDays;
    } catch (_) {
        return 14;
    }
}

async function issueInvoiceAndEmail({ tenant, payment, billingEvent, platformUser }) {
    const invoice = await invoiceService.createInvoiceForPayment({
        tenant,
        planKey: payment.planKey,
        cycle: payment.cycle,
        amount: payment.amount,
        currency: BILLING_CURRENCY,
        paymentRef: payment.paymentRef,
        paymentMethod: payment.method || "instapay_bank_transfer",
        billingEventId: billingEvent?._id || null,
    });

    try {
        let ownerEmail = invoice.buyerDetails?.ownerEmail;
        if (!ownerEmail && tenant.ownerUserId) {
            const ownerId = tenant.ownerUserId._id || tenant.ownerUserId;
            const owner = await User.findById(ownerId).select("email");
            ownerEmail = owner?.email;
        }
        if (ownerEmail) {
            await mailer.sendInvoiceEmail({
                to: ownerEmail,
                invoiceNumber: invoice.invoiceNumber,
                html: invoiceService.renderInvoiceHtml(invoice),
            });
        }
    } catch (mailErr) {
        logger.warn("platform", "Invoice email failed", { error: mailErr.message });
    }

    return invoice;
}

// ==========================================
// 1. Manual Payments Inbox
// ==========================================

async function getPendingPayments(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
        const { status = "pending", tenantId, search } = req.query || {};

        const filter = {};
        if (status) filter.status = status;
        if (tenantId) filter.tenantId = tenantId;
        if (search && search.trim()) {
            const regex = new RegExp(escapeRegex(search.trim()), "i");
            filter.$or = [
                { paymentRef: regex },
                { notes: regex },
            ];
        }

        const [payments, total] = await Promise.all([
            ManualPayment.find(filter)
                .populate("tenantId", "name slug")
                .populate("submittedBy", "name email")
                .populate("reviewedBy", "name email")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit),
            ManualPayment.countDocuments(filter),
        ]);

        res.json({
            payments,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function confirmPayment(req, res) {
    return runAsPlatform(async () => {
        try {
            const { id } = req.params;
            const { reason } = req.body || {};
            if (!reason || !reason.trim()) {
                return res.status(400).json({ message: "Mandatory 'reason' required to confirm payment" });
            }

            const payment = await ManualPayment.findById(id)
                .populate({ path: "tenantId", populate: { path: "tenantTypeId" } });
            if (!payment) return res.status(404).json({ message: "Payment submission not found" });

            if (payment.status === "confirmed") {
                return res.status(400).json({ message: "Payment has already been confirmed" });
            }
            if (payment.status === "rejected") {
                return res.status(409).json({
                    code: "PAYMENT_NOT_PENDING",
                    message: "This payment was rejected. Record a new one instead.",
                });
            }

            const tenant = payment.tenantId;
            if (!tenant) return res.status(404).json({ message: "Tenant not found for payment" });

            if (payment.cycle === "lifetime") {
                return res.status(400).json({
                    code: "LIFETIME_DISABLED",
                    message: "Lifetime subscriptions are no longer available. Reject or refund this payment manually.",
                });
            }

            const now = new Date();
            const intervalCount = billingService.normalizeIntervalCount(payment.intervalCount);
            const months = billingService.periodMonths(payment.cycle, intervalCount);
            const paymentKind = normalizePaymentKind(req.body?.paymentKind || payment.paymentKind);
            payment.paymentKind = paymentKind;
            if (req.body?.percentOfPlan != null) payment.percentOfPlan = Number(req.body.percentOfPlan);
            if (req.body?.appliedToward) payment.appliedToward = req.body.appliedToward;

            // Money for a cancelled gym brings it back instead of leaving it hidden.
            if (tenant.isSoftDeleted) undoCancellation(tenant);

            let billingEvent;
            let depositResult = null;
            let periodActivated = false;
            const gracePeriodDays = await loadGracePeriodDays();

            if (paymentKind === "deposit") {
                const planPriceAmount = await resolvePeriodPrice(tenant, payment.planKey, months);
                depositResult = platformDeposit.applyDepositPayment(tenant, {
                    amount: payment.amount,
                    percent: payment.percentOfPlan,
                    planPrice: planPriceAmount,
                    now,
                    gracePeriodDays,
                });
                payment.percentOfPlan = depositResult.deposit.paidPercent;
                payment.appliedToward = "deposit";
                payment.amount = depositResult.appliedAmount;

                // Period starts only when the deposit is fully settled.
                if (depositResult.settled) {
                    platformDeposit.activateBillingPeriod(tenant, {
                        cycle: payment.cycle,
                        intervalCount,
                        periodMonths: months,
                        now,
                    });
                    periodActivated = true;
                } else if (!tenant.billing?.cycle) {
                    tenant.billing.cycle = payment.cycle;
                    tenant.billing.intervalCount = intervalCount;
                }

                await tenant.save();
                const createdEvents = await BillingEvent.create([{
                    tenantId: tenant._id,
                    type: "purchase",
                    planKey: payment.planKey,
                    cycle: payment.cycle,
                    intervalCount,
                    amount: payment.amount,
                    currency: BILLING_CURRENCY,
                    actorId: req.platformUser.id,
                    actorType: "PlatformAdmin",
                    externalRef: payment.paymentRef,
                    meta: {
                        confirmedBy: req.platformUser.email,
                        reason,
                        paymentKind,
                        depositStatus: tenant.billing.deposit?.status,
                        periodActivated,
                    },
                }]);
                billingEvent = createdEvents[0];
            } else if (paymentKind === "deposit_settlement") {
                depositResult = platformDeposit.applyDepositSettlement(tenant, {
                    amount: payment.amount,
                    now,
                    gracePeriodDays,
                });
                payment.appliedToward = "deposit";
                payment.percentOfPlan = depositResult.deposit.paidPercent;
                payment.amount = depositResult.appliedAmount;

                if (depositResult.settled) {
                    platformDeposit.activateBillingPeriod(tenant, {
                        cycle: payment.cycle || tenant.billing?.cycle,
                        intervalCount: intervalCount || tenant.billing?.intervalCount || 1,
                        periodMonths: months,
                        now,
                    });
                    periodActivated = true;
                }
                await tenant.save();
                const createdEvents = await BillingEvent.create([{
                    tenantId: tenant._id,
                    type: "purchase",
                    planKey: payment.planKey,
                    cycle: payment.cycle,
                    intervalCount,
                    amount: payment.amount,
                    currency: BILLING_CURRENCY,
                    actorId: req.platformUser.id,
                    actorType: "PlatformAdmin",
                    externalRef: payment.paymentRef,
                    meta: {
                        confirmedBy: req.platformUser.email,
                        reason,
                        paymentKind,
                        depositStatus: tenant.billing.deposit?.status,
                        periodActivated,
                    },
                }]);
                billingEvent = createdEvents[0];
            } else {
                // Full period payment — activates immediately and clears any open deposit.
                platformDeposit.activateBillingPeriod(tenant, {
                    cycle: payment.cycle,
                    intervalCount,
                    periodMonths: months,
                    now,
                });
                platformDeposit.markDepositSettled(tenant);
                if (tenant.billing.deposit) {
                    tenant.billing.deposit.status = "settled";
                    tenant.billing.deposit.paidAmount = tenant.billing.deposit.requiredAmount
                        || Number(payment.amount)
                        || tenant.billing.deposit.paidAmount;
                    tenant.billing.deposit.paidPercent = 100;
                    tenant.billing.deposit.graceEndsAt = null;
                }
                periodActivated = true;
                payment.appliedToward = "period";
                await tenant.save();

                const createdEvents = await BillingEvent.create([{
                    tenantId: tenant._id,
                    type: "purchase",
                    planKey: payment.planKey,
                    cycle: payment.cycle,
                    intervalCount,
                    amount: payment.amount,
                    currency: BILLING_CURRENCY,
                    actorId: req.platformUser.id,
                    actorType: "PlatformAdmin",
                    externalRef: payment.paymentRef,
                    meta: { confirmedBy: req.platformUser.email, reason, paymentKind },
                }]);
                billingEvent = createdEvents[0];
            }

            const invoice = await issueInvoiceAndEmail({
                tenant,
                payment,
                billingEvent,
                platformUser: req.platformUser,
            });

            payment.status = "confirmed";
            payment.currency = BILLING_CURRENCY;
            payment.reviewedBy = req.platformUser.id;
            payment.reviewedAt = new Date();
            await payment.save();

            invalidateTenantCache(tenant._id, "tenant");
            invalidateAuthContext({ tenantId: String(tenant._id) });
            invalidatePlatformCache("tenants", "analytics");

            res.json({
                message: periodActivated
                    ? "Payment confirmed, period activated, and invoice issued"
                    : "Deposit confirmed. Subscription period starts after the remaining balance is settled.",
                invoiceNumber: invoice.invoiceNumber,
                payment,
                deposit: tenant.billing?.deposit || null,
                periodActivated,
            });
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ code: err.code, message: err.message });
            }
            logger.error("platform", "confirmPayment error", { error: err.message });
            res.status(500).json({ message: "Server error", error: err.message });
        }
    }, { actorId: req.platformUser?.id, reason: "confirm_manual_payment" });
}

/**
 * Platform-created manual payment proof (deposit / settlement / full period).
 * POST /api/platform/billing/payments
 */
async function recordManualPayment(req, res) {
    return runAsPlatform(async () => {
        try {
            const {
                tenantId,
                typeKey: rawTypeKey,
                planKey: rawPlanKey,
                periodMonths: rawPeriodMonths,
                cycle = "monthly",
                intervalCount: rawIntervalCount,
                amount,
                percentOfPlan,
                paymentKind: rawKind = "full_period",
                method: rawMethod,
                notes = "",
                paymentRef: customRef,
            } = req.body || {};

            const typeOrPlanKey = String(rawTypeKey || rawPlanKey || "")
                .trim()
                .toLowerCase()
                .replace(/^academies$/, "academy");
            if (!tenantId || !typeOrPlanKey) {
                return res.status(400).json({ message: "tenantId and typeKey (or planKey) are required" });
            }

            let paymentMethod;
            try {
                paymentMethod = normalizePaymentMethod(rawMethod, { required: true });
            } catch (methodErr) {
                return res.status(methodErr.statusCode || 400).json({
                    code: methodErr.code,
                    message: methodErr.message,
                });
            }

            const paymentKind = normalizePaymentKind(rawKind);
            const tenant = await Tenant.findById(tenantId).populate("tenantTypeId");
            if (!tenant) return res.status(404).json({ message: "Tenant not found" });

            if (cycle === "lifetime") {
                return res.status(400).json({
                    code: "LIFETIME_DISABLED",
                    message: "Lifetime subscriptions are no longer available",
                });
            }

            const { resolvePeriodMonths } = require("../models/Tenant");

            let periodMonths = Number(rawPeriodMonths);
            if (![3, 6, 12].includes(periodMonths)) {
                // Derive from legacy cycle/interval or tenant billing.
                const intervalCount = billingService.normalizeIntervalCount(rawIntervalCount);
                if (cycle === "yearly") periodMonths = 12;
                else if (intervalCount === 3 || intervalCount === 6 || intervalCount === 12) periodMonths = intervalCount;
                else periodMonths = resolvePeriodMonths(tenant);
            }

            const planPriceAmount = await resolvePeriodPrice(tenant, typeOrPlanKey, periodMonths);

            const planKey = typeOrPlanKey;
            const intervalCount = periodMonths === 12 ? 1 : periodMonths;
            const resolvedCycle = periodMonths === 12 ? "yearly" : "monthly";

            let resolvedAmount = amount != null && amount !== "" ? Number(amount) : null;
            let resolvedPercent = percentOfPlan != null && percentOfPlan !== "" ? Number(percentOfPlan) : null;
            let appliedToward = "period";

            if (paymentKind === "deposit") {
                const resolved = platformDeposit.resolveDepositAmounts({
                    planPrice: planPriceAmount,
                    amount: resolvedAmount,
                    percent: resolvedPercent,
                });
                resolvedAmount = resolved.amount;
                resolvedPercent = resolved.percent;
                appliedToward = "deposit";
            } else if (paymentKind === "deposit_settlement") {
                const remaining = platformDeposit.remainingDue(tenant);
                if (!(remaining > 0) && resolvedAmount == null) {
                    return res.status(400).json({
                        code: "DEPOSIT_NOT_OPEN",
                        message: "No open platform deposit balance to settle",
                    });
                }
                if (resolvedAmount == null) resolvedAmount = remaining;
                if (!(resolvedAmount > 0)) {
                    return res.status(400).json({ message: "Settlement amount must be greater than zero" });
                }
                if (planPriceAmount > 0) {
                    resolvedPercent = platformDeposit.roundPercent((resolvedAmount / planPriceAmount) * 100);
                }
                appliedToward = "deposit";
            } else {
                if (resolvedAmount == null) resolvedAmount = planPriceAmount;
                if (!(resolvedAmount > 0)) {
                    return res.status(400).json({ message: "Amount must be greater than zero" });
                }
                if (planPriceAmount > 0) {
                    resolvedPercent = platformDeposit.roundPercent((resolvedAmount / planPriceAmount) * 100);
                }
            }

            const paymentRef = customRef?.trim()
                || `MANUAL-${paymentKind.toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

            const payment = await ManualPayment.create({
                tenantId: tenant._id,
                paymentRef,
                planKey,
                cycle: resolvedCycle,
                intervalCount,
                periodMonths,
                amount: resolvedAmount,
                currency: BILLING_CURRENCY,
                status: "pending",
                paymentKind,
                method: paymentMethod,
                percentOfPlan: resolvedPercent,
                appliedToward,
                notes: notes || `Recorded by ${req.platformUser.email}`,
                submittedBy: null,
            });

            res.status(201).json({
                message: "Manual payment recorded. Confirm to apply it.",
                payment,
                planPrice: planPriceAmount,
                periodMonths,
                typeKey: planKey,
                remainingDeposit: platformDeposit.remainingDue(tenant),
            });
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ code: err.code, message: err.message });
            }
            if (err.code === 11000) {
                return res.status(409).json({ message: "paymentRef already exists" });
            }
            logger.error("platform", "recordManualPayment error", { error: err.message });
            res.status(500).json({ message: "Server error", error: err.message });
        }
    }, { actorId: req.platformUser?.id, reason: "record_manual_payment" });
}

async function rejectPayment(req, res) {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: "Mandatory 'reason' required to reject payment" });
        }

        const payment = await ManualPayment.findById(id);
        if (!payment) return res.status(404).json({ message: "Payment not found" });
        // A confirmed payment already activated the gym and issued an invoice; rejecting it
        // would leave both in place. Undo money that came in with a refund instead.
        if (payment.status !== "pending") {
            return res.status(409).json({
                code: "PAYMENT_NOT_PENDING",
                message: payment.status === "confirmed"
                    ? "This payment is already confirmed. Use a refund to reverse it."
                    : "This payment was already rejected",
            });
        }

        payment.status = "rejected";
        payment.rejectReason = reason.trim();
        payment.reviewedBy = req.platformUser.id;
        payment.reviewedAt = new Date();
        await payment.save();

        const ownerMail = require("../services/ownerMail");
        await ownerMail.notifyPaymentRejected(payment, payment.rejectReason);

        res.json({ message: "Payment rejected", payment });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 2. Invoices
// ==========================================

async function getInvoices(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
        const { search, tenantId, status } = req.query;
        const filter = {};
        if (tenantId) filter.tenantId = tenantId;
        if (status) filter.status = status;
        if (search) {
            const regex = new RegExp(escapeRegex(search.trim()), "i");
            filter.$or = [
                { invoiceNumber: regex },
                { "buyerDetails.tenantName": regex },
                { "buyerDetails.tenantSlug": regex },
            ];
        }

        const [invoices, total] = await Promise.all([
            Invoice.find(filter).sort({ issuedAt: -1 }).skip(skip).limit(limit),
            Invoice.countDocuments(filter),
        ]);

        res.json({
            invoices,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function downloadInvoice(req, res) {
    try {
        const { id } = req.params;
        const invoice = await Invoice.findById(id);
        if (!invoice) return res.status(404).json({ message: "Invoice not found" });

        const html = invoiceService.renderInvoiceHtml(invoice);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(html);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

// ==========================================
// 3. Refunds & License Revocation
// ==========================================

async function processRefund(req, res) {
    return runAsPlatform(async () => {
        try {
            const { tenantId, amount, reason, revokeLifetimeIfApplicable = false } = req.body;
            if (!tenantId || amount == null || !reason || !reason.trim()) {
                return res.status(400).json({ message: "tenantId, amount, and mandatory 'reason' are required" });
            }

            if (!mongoose.Types.ObjectId.isValid(String(tenantId))) {
                return res.status(400).json({ message: "Invalid tenant id" });
            }
            const requestedRefund = Number(amount);
            if (!Number.isFinite(requestedRefund) || requestedRefund <= 0) {
                return res.status(400).json({ message: "Refund amount must be a number greater than zero" });
            }

            const tenant = await populateEntitlement(Tenant.findById(tenantId));
            if (!tenant) return res.status(404).json({ message: "Tenant not found" });

            // Never refund more than the gym actually paid, minus what was already refunded.
            const ledger = await BillingEvent.aggregate([
                { $match: { tenantId: tenant._id, type: { $in: ["purchase", "upgrade", "refund"] } } },
                { $group: { _id: "$type", total: { $sum: "$amount" } } },
            ]);
            const sumOf = (type) => Number(ledger.find((row) => row._id === type)?.total) || 0;
            const refundable = Math.round((sumOf("purchase") + sumOf("upgrade") - sumOf("refund")) * 100) / 100;
            if (requestedRefund > refundable + 0.005) {
                return res.status(400).json({
                    code: "REFUND_EXCEEDS_PAID",
                    message: `Refund (${requestedRefund}) is more than this gym's refundable balance (${Math.max(0, refundable)})`,
                    refundable: Math.max(0, refundable),
                });
            }

            const isLifetime = tenant.billing?.cycle === "lifetime";

            if (isLifetime && revokeLifetimeIfApplicable) {
                await billingService.revokeLifetime({
                    tenantId: tenant._id,
                    reason,
                    actorId: req.platformUser.id,
                    refundAmount: Number(amount),
                });
                return res.json({ message: "Lifetime subscription refunded and revoked successfully" });
            }

            // Standard refund record
            const refundAmount = Number(amount);
            const billingEvent = await BillingEvent.create({
                tenantId: tenant._id,
                type: "refund",
                planKey: (entitlementFromTenant(tenant) || tenant.planId)?.key || "basic",
                cycle: tenant.billing?.cycle || "monthly",
                amount: refundAmount,
                currency: BILLING_CURRENCY,
                actorId: req.platformUser.id,
                actorType: "PlatformAdmin",
                meta: { reason, refundedBy: req.platformUser.email },
            });
            // Money given back can no longer count toward an open deposit.
            if (platformDeposit.remainingDue(tenant) > 0) {
                platformDeposit.rebaseOpenDeposit(tenant, { maxPaid: refundable - refundAmount });
                await tenant.save();
            }

            await AuditLog.create({
                tenantId: tenant._id,
                action: "tenant_status_updated",
                actor: req.platformUser.id,
                actorRole: "PlatformUser",
                targetType: "tenant",
                targetId: tenant._id.toString(),
                meta: { action: "refund_processed", amount: refundAmount, reason },
            });

            res.json({ message: "Refund processed successfully", billingEvent });
        } catch (err) {
            logger.error("platform", "processRefund error", { error: err.message });
            res.status(500).json({ message: "Server error", error: err.message });
        }
    }, { actorId: req.platformUser?.id, reason: "process_refund" });
}

async function issueManualGrant(req, res) {
    return runAsPlatform(async () => {
        try {
            const {
                tenantId,
                planKey,
                cycle = "monthly",
                intervalCount: rawIntervalCount,
                durationMonths = 1,
                reason,
            } = req.body;
            if (!tenantId || !reason || !reason.trim()) {
                return res.status(400).json({ message: "tenantId and mandatory 'reason' are required" });
            }
            const months = Number(durationMonths);
            if (!Number.isInteger(months) || months < 1 || months > 60) {
                return res.status(400).json({ message: "durationMonths must be a whole number from 1 to 60" });
            }

            const tenant = await populateEntitlement(Tenant.findById(tenantId));
            if (!tenant) return res.status(404).json({ message: "Tenant not found" });

            if (cycle === "lifetime" || tenant.billing?.cycle === "lifetime") {
                return res.status(400).json({
                    code: "LIFETIME_DISABLED",
                    message: tenant.billing?.cycle === "lifetime"
                        ? "This gym already has a lifetime license"
                        : "Lifetime subscriptions are no longer available",
                });
            }

            // A gym with a type keeps its type and billing period; the grant only adds free time.
            let plan = tenant.tenantTypeId || null;
            let overages = [];
            if (plan) {
                if (planKey && planKey !== plan.key) {
                    return res.status(400).json({ message: `This gym's type is ${plan.name}. Change its type first.` });
                }
            } else {
                plan = await Plan.findOne({ key: planKey });
                if (!plan) return res.status(400).json({ message: "Plan not found" });
                ({ overages } = await assessLimitChange(tenant, { plan }));
                if (overages.length && req.body.force !== true) {
                    return res.status(409).json(overLimitResponse(overages, plan.name));
                }
                tenant.planId = plan._id;
                tenant.billing.cycle = cycle;
                tenant.billing.intervalCount = billingService.normalizeIntervalCount(
                    rawIntervalCount != null ? rawIntervalCount : months
                );
            }

            // Free time is added after any period the gym already has.
            const now = new Date();
            const from = tenant.currentPeriodEnd > now ? tenant.currentPeriodEnd : now;
            tenant.status = "active";
            tenant.currentPeriodEnd = new Date(from.getTime() + months * 30 * 24 * 60 * 60 * 1000);
            clearDunning(tenant);
            if (tenant.isSoftDeleted) undoCancellation(tenant);
            await tenant.save();

            const billingEvent = await BillingEvent.create({
                tenantId: tenant._id,
                type: "manual_grant",
                planKey: plan.key,
                cycle: tenant.billing.cycle,
                intervalCount: tenant.billing.intervalCount || 1,
                amount: 0,
                currency: BILLING_CURRENCY,
                actorId: req.platformUser.id,
                actorType: "PlatformAdmin",
                meta: {
                    reason,
                    durationMonths: months,
                    grantedBy: req.platformUser.email,
                    ...(overages.length ? { overLimits: overages } : {}),
                },
            });

            res.json({ message: "Complimentary grant issued successfully",
                tenant: { id: tenant._id, name: tenant.name, status: tenant.status, currentPeriodEnd: tenant.currentPeriodEnd },
                billingEvent,
            });
        } catch (err) {
            res.status(500).json({ message: "Server error", error: err.message });
        }
    }, { actorId: req.platformUser?.id, reason: "issue_manual_grant" });
}

// ==========================================
// 5. Append-Only Financial Ledger Explorer
// ==========================================

async function getLedgerEvents(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 25 });

        const { tenantId, type, fromDate, toDate } = req.query;
        const filter = {};
        if (tenantId) filter.tenantId = tenantId;
        if (type) filter.type = type;
        if (fromDate || toDate) {
            filter.createdAt = {};
            if (fromDate) filter.createdAt.$gte = new Date(fromDate);
            if (toDate) filter.createdAt.$lte = new Date(toDate);
        }

        const [events, total] = await Promise.all([
            BillingEvent.find(filter)
                .populate("tenantId", "name slug")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit),
            BillingEvent.countDocuments(filter),
        ]);

        res.json({
            events,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

async function exportLedgerCsv(req, res) {
    try {
        const { tenantId, type, fromDate, toDate } = req.query;
        const filter = {};
        if (tenantId) filter.tenantId = tenantId;
        if (type) filter.type = type;
        if (fromDate || toDate) {
            filter.createdAt = {};
            if (fromDate) filter.createdAt.$gte = new Date(fromDate);
            if (toDate) filter.createdAt.$lte = new Date(toDate);
        }

        const events = await BillingEvent.find(filter).populate("tenantId", "name slug").sort({ createdAt: -1 });

        let csv = "ID,Date,Tenant Slug,Tenant Name,Type,Plan,Cycle,Amount,Currency,Actor,Payment Ref,Reason\n";
        for (const e of events) {
            const dateStr = new Date(e.createdAt).toISOString();
            const tenantSlug = e.tenantId?.slug || "";
            const tenantName = `"${(e.tenantId?.name || "").replace(/"/g, '""')}"`;
            const reason = `"${(e.meta?.reason || "").replace(/"/g, '""')}"`;
            csv += `${e._id},${dateStr},${tenantSlug},${tenantName},${e.type},${e.planKey},${e.cycle},${e.amount},${BILLING_CURRENCY},${e.actorType},${e.externalRef || ""},${reason}\n`;
        }

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", 'attachment; filename="billing-ledger.csv"');
        res.send(csv);
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

module.exports = {
    getPendingPayments,
    confirmPayment,
    rejectPayment,
    recordManualPayment,
    getInvoices,
    downloadInvoice,
    processRefund,
    issueManualGrant,
    getLedgerEvents,
    exportLedgerCsv,
};
