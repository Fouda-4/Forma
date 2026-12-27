/**
 * Member app configuration: which modules and payment modes a gym's members
 * and guests actually get.
 *
 * Three layers:
 *   1. Platform entitlement: super admin grants feature keys (app_catalog, ...).
 *   2. Owner switch: Tenant.settings.memberApp (owner turns on what was granted).
 *   3. Effective config: entitlement AND switch. The backend enforces it on every
 *      member route (requireMemberAppModule); the app and web portal only read it
 *      to decide which tabs and buttons to show.
 */
const { getEffectiveFeatures } = require("../../models/Tenant");
const { entitlementFromTenant } = require("../../utils/entitlementLoader");
const { onlineConfigured } = require("./payments");
const {
    allowsSessionsAndSchedule,
    allowsOpenGymDropIns,
    allowsSessionDropIns,
} = require("../../utils/tenantTypeBehavior");

/** Owner switch name → feature key that must be granted for it to work. */
const MODULE_FEATURES = Object.freeze({
    catalog: "app_catalog",
    booking: "app_booking",
    purchases: "app_purchases",
    requests: "app_requests",
    coaching: "app_coaching",
    training: "app_training",
    pictures: "app_pictures",
});

/** Payment mode → feature key. Owner switches for these arrive with their phases. */
const PAYMENT_MODE_FEATURES = Object.freeze({
    at_gym: "app_pay_at_gym",
    instapay: "app_pay_instapay",
    online: "app_pay_online",
});

/** Payment mode → its owner switch under settings.memberApp.payments. */
const PAYMENT_MODE_SWITCHES = Object.freeze({
    at_gym: "atGym",
    instapay: "instapay",
    online: "online",
});

const DEFAULT_HOLD_HOURS = 48;
const DEFAULT_PROOF_HOURS = 24;
// How long an unpaid card order (and a class seat it holds) waits for the payment.
const ONLINE_HOLD_MINUTES = 30;

/** InstaPay can be offered only with somewhere to send the money. */
function instapayHasDestination(instapay) {
    const v = plain(instapay);
    return Boolean(String(v.ipa || "").trim() || String(v.mobile || "").trim() || String(v.paymentLink || "").trim());
}

const MODULE_KEYS = Object.keys(MODULE_FEATURES);

/** Parts of My training the owner can turn off one by one (settings.memberApp.training). On by default. */
const TRAINING_PARTS = ["records", "measurements", "insights", "ptPreview"];

const DEFAULT_BOOKING = Object.freeze({ windowDays: 7, cancelCutoffHours: 2, maxActiveBookings: 3, ptCancelCutoffHours: 12, ptPriorityDays: 2 });
const numberOr = (value, fallback) => (value != null && Number.isFinite(Number(value)) ? Number(value) : fallback);

function trainingParts(value) {
    const saved = plain(value);
    return {
        ...Object.fromEntries(TRAINING_PARTS.map((part) => [part, saved[part] !== false])),
        // Off by default: members see every coach (services/memberApp/ptInterest getPreview).
        ownCoachOnly: saved.ownCoachOnly === true,
    };
}

function plain(value) {
    if (!value) return {};
    return typeof value.toObject === "function" ? value.toObject() : value;
}

function featureSet(tenant, features) {
    if (Array.isArray(features)) return new Set(features);
    if (!tenant) return new Set();
    return new Set(getEffectiveFeatures(tenant, entitlementFromTenant(tenant)));
}

/**
 * What super admin granted, per module and payment mode. Used by the owner
 * settings panel to lock switches the gym is not entitled to.
 */
function memberAppEntitlements(tenant, features) {
    const granted = featureSet(tenant, features);
    const modules = {};
    for (const [name, key] of Object.entries(MODULE_FEATURES)) modules[name] = granted.has(key);
    const paymentModes = {};
    for (const [mode, key] of Object.entries(PAYMENT_MODE_FEATURES)) paymentModes[mode] = granted.has(key);
    return { mobileApp: granted.has("mobile_app"), modules, paymentModes };
}

/**
 * Effective member app config for one viewer.
 *
 * @param {object} tenant  Tenant with tenantTypeId / planId populated (or pass `features`).
 * @param {object} [opts]
 * @param {"member"|"guest"} [opts.viewer]
 * @param {string[]} [opts.features] effective feature keys, when already computed.
 */
function resolveMemberAppConfig(tenant, { viewer = "member", features } = {}) {
    const entitlements = memberAppEntitlements(tenant, features);
    const settings = plain(tenant?.settings?.memberApp);
    const switches = plain(settings.modules);

    const modules = {};
    for (const name of MODULE_KEYS) {
        modules[name] = Boolean(entitlements.modules[name] && switches[name] === true);
    }

    // A payment mode works when Forma granted it AND the owner switched it on.
    // Buying needs at least one way to pay, so purchases is off without one.
    const payments = plain(settings.payments);
    const paymentModes = [];
    for (const [mode, switchName] of Object.entries(PAYMENT_MODE_SWITCHES)) {
        if (entitlements.paymentModes[mode] && plain(payments[switchName]).enabled === true) {
            if (mode === "instapay" && !instapayHasDestination(payments.instapay)) continue;
            if (mode === "online" && !onlineConfigured(tenant)) continue;
            paymentModes.push(mode);
        }
    }
    if (paymentModes.length === 0) modules.purchases = false;
    const instapay = plain(payments.instapay);

    const training = trainingParts(settings.training);
    // Nothing to preview at a gym without personal training.
    if (!featureSet(tenant, features).has("pt_tracking")) training.ptPreview = false;

    const catalog = plain(settings.catalog);
    const booking = plain(settings.booking);

    return {
        viewer: viewer === "guest" ? "guest" : "member",
        modules,
        paymentModes,
        guestsEnabled: settings.guests?.enabled === true,
        catalog: {
            showPrices: catalog.showPrices !== false,
            contactWhatsapp: catalog.contactWhatsapp || null,
            // What this gym type offers, so the app can skip empty screens.
            hasSchedule: allowsSessionsAndSchedule(tenant),
            hasDropIns: allowsOpenGymDropIns(tenant) || allowsSessionDropIns(tenant),
        },
        booking: {
            windowDays: Number(booking.windowDays) || DEFAULT_BOOKING.windowDays,
            cancelCutoffHours: Number.isFinite(Number(booking.cancelCutoffHours))
                ? Number(booking.cancelCutoffHours)
                : DEFAULT_BOOKING.cancelCutoffHours,
            maxActiveBookings: Number(booking.maxActiveBookings) || DEFAULT_BOOKING.maxActiveBookings,
            ptCancelCutoffHours: numberOr(booking.ptCancelCutoffHours, DEFAULT_BOOKING.ptCancelCutoffHours),
            ptPriorityDays: numberOr(booking.ptPriorityDays, DEFAULT_BOOKING.ptPriorityDays),
        },
        atGym: {
            holdHours: Number(plain(payments.atGym).holdHours) || DEFAULT_HOLD_HOURS,
        },
        // Where to send an InstaPay transfer; null unless InstaPay is on.
        instapay: paymentModes.includes("instapay")
            ? {
                ipa: instapay.ipa || null,
                mobile: instapay.mobile || null,
                accountName: instapay.accountName || null,
                paymentLink: instapay.paymentLink || null,
                instructions: instapay.instructions || null,
                proofWithinHours: Number(instapay.proofWithinHours) || DEFAULT_PROOF_HOURS,
            }
            : null,
        // Card payments: which provider's checkout the app opens; null unless on.
        online: paymentModes.includes("online") ? { provider: plain(payments.online).provider || "paymob" } : null,
        // Branch photos on Home; the app skips the request when off.
        gallery: settings.gallery?.enabled === true,
        // Home's "Your progress" card; on unless the gym turned it off.
        progress: settings.home?.showProgress !== false,
        // Home offers the next class to book; on unless the gym turned it off.
        classOffer: settings.home?.showClassOffer !== false,
        // My health (watch data); tells the app this server has the routes. Members only.
        health: viewer !== "guest",
        // Which parts of My training are on; null unless the module is.
        training: modules.training ? training : null,
    };
}

/** True when the gym lets guests sign in to the member portal / app. */
function guestsAllowed(tenant) {
    return tenant?.settings?.memberApp?.guests?.enabled === true;
}

/**
 * Feature keys the owner is trying to switch on without the gym holding them.
 * Switching off is always allowed.
 */
function unentitledSwitches(requestedModules = {}, entitlements, requestedPayments = {}) {
    const missing = [];
    for (const [name, key] of Object.entries(MODULE_FEATURES)) {
        if (requestedModules?.[name] === true && !entitlements.modules[name]) missing.push(key);
    }
    for (const [mode, switchName] of Object.entries(PAYMENT_MODE_SWITCHES)) {
        if (requestedPayments?.[switchName]?.enabled === true && !entitlements.paymentModes[mode]) {
            missing.push(PAYMENT_MODE_FEATURES[mode]);
        }
    }
    return missing;
}

module.exports = {
    MODULE_FEATURES,
    PAYMENT_MODE_FEATURES,
    PAYMENT_MODE_SWITCHES,
    DEFAULT_HOLD_HOURS,
    DEFAULT_PROOF_HOURS,
    ONLINE_HOLD_MINUTES,
    MODULE_KEYS,
    trainingParts,
    instapayHasDestination,
    memberAppEntitlements,
    resolveMemberAppConfig,
    guestsAllowed,
    unentitledSwitches,
};
