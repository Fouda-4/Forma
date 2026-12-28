/**
 * Platform deposit lifecycle: partial payment before the subscription period starts.
 * Period activation (currentPeriodEnd) happens only when the deposit is settled
 * (paidAmount >= requiredAmount) or when a full_period payment is confirmed.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function roundMoney(value) {
    return Math.round(Number(value) * 100) / 100;
}

function roundPercent(value) {
    return Math.round(Number(value) * 100) / 100;
}

/**
 * Resolve deposit cash amount and percent of plan price.
 * Requires planPrice > 0 and either amount > 0 or percent in (0, 100].
 */
function resolveDepositAmounts({ planPrice, amount, percent }) {
    const price = Number(planPrice);
    if (!Number.isFinite(price) || price <= 0) {
        const error = new Error("Plan price is required to compute deposit amounts");
        error.code = "DEPOSIT_PLAN_PRICE_REQUIRED";
        error.statusCode = 400;
        throw error;
    }

    const hasAmount = amount != null && amount !== "" && Number.isFinite(Number(amount));
    const hasPercent = percent != null && percent !== "" && Number.isFinite(Number(percent));

    if (!hasAmount && !hasPercent) {
        const error = new Error("Deposit requires an amount or percent of plan price");
        error.code = "DEPOSIT_AMOUNT_REQUIRED";
        error.statusCode = 400;
        throw error;
    }

    let resolvedAmount;
    let resolvedPercent;

    if (hasAmount && hasPercent) {
        resolvedAmount = roundMoney(amount);
        resolvedPercent = roundPercent(percent);
    } else if (hasAmount) {
        resolvedAmount = roundMoney(amount);
        resolvedPercent = roundPercent((resolvedAmount / price) * 100);
    } else {
        resolvedPercent = roundPercent(percent);
        resolvedAmount = roundMoney((price * resolvedPercent) / 100);
    }

    if (!(resolvedAmount > 0) || !(resolvedPercent > 0)) {
        const error = new Error("Deposit must be greater than zero");
        error.code = "DEPOSIT_ZERO_NOT_ALLOWED";
        error.statusCode = 400;
        throw error;
    }
    if (resolvedAmount > price + 0.01) {
        const error = new Error("Deposit cannot exceed the plan price");
        error.code = "DEPOSIT_EXCEEDS_PLAN";
        error.statusCode = 400;
        throw error;
    }

    return {
        planPrice: roundMoney(price),
        amount: resolvedAmount,
        percent: Math.min(100, resolvedPercent),
        remaining: roundMoney(Math.max(0, price - resolvedAmount)),
    };
}

function depositSnapshot(tenant) {
    return tenant?.billing?.deposit && typeof tenant.billing.deposit === "object"
        ? tenant.billing.deposit
        : null;
}

function openDeposit(tenant) {
    const deposit = depositSnapshot(tenant);
    return ["pending", "partial", "overdue"].includes(deposit?.status) ? deposit : null;
}

/**
 * Keep an open deposit in step with a new price, or with money refunded from it.
 * Returns false, changing nothing, when what was paid already covers the new price.
 */
function rebaseOpenDeposit(tenant, { requiredAmount, maxPaid } = {}) {
    const deposit = openDeposit(tenant);
    if (!deposit) return true;
    const required = requiredAmount > 0 ? roundMoney(requiredAmount) : Number(deposit.requiredAmount) || 0;
    const paid = roundMoney(Math.max(0, Math.min(Number(deposit.paidAmount) || 0, maxPaid ?? Infinity)));
    if (paid > 0 && paid >= required) return false;
    deposit.requiredAmount = required;
    deposit.paidAmount = paid;
    deposit.paidPercent = required > 0 ? roundPercent((paid / required) * 100) : 0;
    if (paid === 0) deposit.status = "pending";
    return true;
}

function remainingDue(tenant) {
    const deposit = depositSnapshot(tenant);
    if (!deposit || deposit.status === "none" || deposit.status === "settled" || deposit.status === "waived") {
        return 0;
    }
    const required = Number(deposit.requiredAmount) || 0;
    const paid = Number(deposit.paidAmount) || 0;
    return roundMoney(Math.max(0, required - paid));
}

/**
 * Apply a confirmed deposit (partial) payment. Does not activate the billing period.
 */
function applyDepositPayment(tenant, {
    amount,
    percent,
    planPrice,
    now = new Date(),
    gracePeriodDays = 14,
    dueAt = null,
} = {}) {
    const resolved = resolveDepositAmounts({ planPrice, amount, percent });
    if (!tenant.billing) tenant.billing = {};

    // A finished deposit belongs to an earlier period; its money must not count toward this one.
    const existing = openDeposit(tenant);
    const requiredAmount = existing?.requiredAmount > 0
        ? Number(existing.requiredAmount)
        : resolved.planPrice;
    const previousPaid = Number(existing?.paidAmount) || 0;
    const paidAmount = roundMoney(previousPaid + resolved.amount);
    const paidPercent = requiredAmount > 0
        ? roundPercent(Math.min(100, (paidAmount / requiredAmount) * 100))
        : resolved.percent;

    const settled = paidAmount + 0.001 >= requiredAmount;
    const due = dueAt ? new Date(dueAt) : (existing?.dueAt ? new Date(existing.dueAt) : now);
    const graceDays = Number.isFinite(Number(gracePeriodDays)) ? Math.max(0, Math.floor(gracePeriodDays)) : 14;

    tenant.billing.deposit = {
        requiredAmount: roundMoney(requiredAmount),
        paidAmount: settled ? roundMoney(requiredAmount) : paidAmount,
        paidPercent: settled ? 100 : paidPercent,
        dueAt: due,
        graceEndsAt: settled ? null : new Date(due.getTime() + graceDays * DAY_MS),
        status: settled ? "settled" : (paidAmount > 0 ? "partial" : "pending"),
    };

    return {
        deposit: tenant.billing.deposit,
        settled,
        appliedAmount: resolved.amount,
        remaining: settled ? 0 : roundMoney(requiredAmount - paidAmount),
    };
}

/**
 * Apply a deposit settlement / balance payment toward remaining requiredAmount.
 */
function applyDepositSettlement(tenant, {
    amount,
    now = new Date(),
    gracePeriodDays = 14,
} = {}) {
    const deposit = depositSnapshot(tenant);
    if (!deposit || deposit.status === "none" || deposit.status === "settled" || deposit.status === "waived") {
        const error = new Error("No open platform deposit to settle");
        error.code = "DEPOSIT_NOT_OPEN";
        error.statusCode = 400;
        throw error;
    }

    const remaining = remainingDue(tenant);
    const pay = amount != null && amount !== "" ? roundMoney(amount) : remaining;
    if (!(pay > 0)) {
        const error = new Error("Settlement amount must be greater than zero");
        error.code = "DEPOSIT_ZERO_NOT_ALLOWED";
        error.statusCode = 400;
        throw error;
    }

    return applyDepositPayment(tenant, {
        amount: Math.min(pay, remaining || pay),
        planPrice: Number(deposit.requiredAmount) || pay,
        percent: null,
        now,
        gracePeriodDays,
        dueAt: deposit.dueAt || now,
    });
}

/**
 * Activate the subscription period after deposit settlement or full_period payment.
 */
function activateBillingPeriod(tenant, {
    cycle,
    intervalCount = 1,
    periodMonths,
    now = new Date(),
} = {}) {
    const months = Number(periodMonths);
    if (!Number.isFinite(months) || months < 1) {
        const error = new Error("Invalid billing period length");
        error.code = "INVALID_PERIOD";
        error.statusCode = 400;
        throw error;
    }
    if (!tenant.billing) tenant.billing = {};
    tenant.status = "active";
    tenant.billing.cycle = cycle || tenant.billing.cycle || "monthly";
    tenant.billing.intervalCount = intervalCount || tenant.billing.intervalCount || 1;
    if ([3, 6, 12].includes(months)) tenant.billing.periodMonths = months;
    tenant.currentPeriodEnd = new Date(now.getTime() + months * 30 * DAY_MS);
    if (tenant.dunning) {
        tenant.dunning = {
            pastDueSince: null,
            graceEndsAt: null,
            suspendedAt: null,
            suspendedByDunning: false,
            markedBy: null,
        };
    }
    return tenant;
}

function markDepositSettled(tenant) {
    if (!tenant.billing) tenant.billing = {};
    const deposit = depositSnapshot(tenant);
    const required = Number(deposit?.requiredAmount) || Number(deposit?.paidAmount) || 0;
    tenant.billing.deposit = {
        requiredAmount: required,
        paidAmount: required,
        paidPercent: 100,
        dueAt: deposit?.dueAt || null,
        graceEndsAt: null,
        status: "settled",
    };
    return tenant.billing.deposit;
}

module.exports = {
    DAY_MS,
    roundMoney,
    roundPercent,
    resolveDepositAmounts,
    depositSnapshot,
    remainingDue,
    rebaseOpenDeposit,
    applyDepositPayment,
    applyDepositSettlement,
    activateBillingPeriod,
    markDepositSettled,
};
