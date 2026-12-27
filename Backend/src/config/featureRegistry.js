/**
 * Single source of truth for every plan entitlement key.
 *
 * Entitlements are either:
 * - `kind: "module"` — opening this key unlocks a whole product surface
 *   (example: Bar & Shop / retail).
 * - `kind: "feature"` — opening this key unlocks a focused capability
 *   (example: transfer members to sales / tasks).
 *
 * Related keys share a `moduleGroup` so the admin UI can show progress toward
 * enabling a whole module family when many sibling features are selected.
 *
 * Super admin can add or remove any key on a tenant type / plan
 * (`TenantType.features` / `Plan.features`) or for one gym
 * (`Tenant.featureOverrides`). The `pages` list is shown in the super admin
 * panel so operators can see what a toggle controls.
 *
 * - `backfill: "all"`  new in a release. On first sync the key is added to
 *   every existing plan (and lifetime snapshot) so current gyms keep what they
 *   had. Super admin can remove it afterwards.
 * - `backfill: null`   shipped earlier. Sync only registers the catalog entry.
 */

/** Logical module families used for grouping + "close to whole module" progress. */
const MODULE_GROUPS = [
    {
        id: "members",
        name: "Members",
        description: "Member directory, check-in, and multi-branch access",
    },
    {
        id: "packages",
        name: "Packages & Memberships",
        description: "Packages, shared memberships, and exception approvals",
    },
    {
        id: "sales",
        name: "Sales",
        description: "CRM, conversion funnels, and member transfers to sales",
    },
    {
        id: "coaching",
        name: "Coaching",
        description: "Coaching workspace and personal training",
    },
    {
        id: "finance",
        name: "Finance & Accounting",
        description: "Ledger, contracts, and financial statements",
    },
    {
        id: "retail",
        name: "Bar & Shop",
        description: "Full retail POS, products, vendors, and revenue",
    },
    {
        id: "communication",
        name: "Communication",
        description: "WhatsApp, shared inbox, and notifications",
    },
    {
        id: "analytics",
        name: "Analytics & Reports",
        description: "Basic reports plus executive and BI analytics",
    },
    {
        id: "operations",
        name: "Operations",
        description: "Facility maintenance and contacts directory",
    },
    {
        id: "management",
        name: "Staff & Access",
        description: "Staff accounts, access control, and branch settings",
    },
    {
        id: "member_app",
        name: "Member App",
        description: "What members and guests can do in the member app and portal, and how they pay",
    },
    {
        id: "assistant",
        name: "Assistant",
        description: "Forma Bot, the chat helper for staff",
    },
    {
        id: "integrations",
        name: "Integrations",
        description: "Spreadsheet import and export tools",
    },
];

const FEATURES = [
    {
        key: "members",
        name: "Members Management",
        category: "members",
        kind: "module",
        moduleGroup: "members",
        description: "Full membership directory, profiles, barcodes, and statuses",
        isCore: true,
        backfill: null,
        pages: ["Members", "Member profile", "Analytics home"],
    },
    {
        key: "checkin",
        name: "Access & Check-in",
        category: "core",
        kind: "module",
        moduleGroup: "members",
        description: "Front desk barcode scanning, access gates, and attendance tracking",
        isCore: true,
        backfill: null,
        pages: ["Check In"],
    },
    {
        key: "packages",
        name: "Packages & Subscriptions",
        category: "finance",
        kind: "module",
        moduleGroup: "packages",
        description: "Gym membership packages, durations, session tracking, and renewals",
        isCore: true,
        backfill: null,
        pages: ["Manage packages", "Assign package"],
    },
    {
        key: "pt_tracking",
        name: "Personal Training (PT)",
        category: "coaching",
        kind: "feature",
        moduleGroup: "coaching",
        description: "PT assignment, coach session balances, and coach commissions",
        isCore: false,
        backfill: null,
        pages: ["Coach check-in", "PT tab on member profile", "PT sessions"],
    },
    {
        key: "accounting",
        name: "Ledger & Accounting",
        category: "finance",
        kind: "module",
        moduleGroup: "finance",
        description: "Income, expense transactions, cash drawer tracking, and financial statements",
        isCore: false,
        backfill: null,
        pages: ["Accounting dashboard", "Contract history", "Sales targets", "Refunds and package transfers"],
    },
    {
        key: "payroll",
        name: "Payroll",
        category: "finance",
        kind: "module",
        moduleGroup: "finance",
        description: "Staff salaries, sales commissions, PT session share, bonuses, deductions, and monthly payslips",
        isCore: false,
        backfill: null,
        pages: ["Payroll", "My Pay"],
    },
    {
        key: "staff_attendance",
        name: "Staff Attendance",
        category: "management",
        kind: "module",
        moduleGroup: "management",
        description: "Staff shifts, clock in and out, lateness, and absences",
        isCore: false,
        backfill: null,
        pages: ["Staff attendance", "Clock in"],
    },
    {
        key: "exception_approvals",
        name: "Exception Approvals",
        category: "finance",
        kind: "feature",
        moduleGroup: "packages",
        description: "Discount, freeze, refund, and package exception approval workflows",
        isCore: false,
        backfill: null,
        pages: ["Package requests"],
    },
    {
        key: "shared_packages",
        name: "Shared Packages",
        category: "finance",
        kind: "feature",
        moduleGroup: "packages",
        description: "Sell multi-holder shared memberships with one pooled sessions, session credits, freeze, and invitation budget",
        isCore: false,
        backfill: null,
        pages: ["Manage packages", "Assign package", "Package requests", "Member packages"],
    },
    {
        key: "sales_crm",
        name: "Sales Pipeline & CRM",
        category: "sales",
        kind: "module",
        moduleGroup: "sales",
        description: "Lead tracking, pipeline stages, sales rep assignment, and conversion reports",
        isCore: false,
        backfill: null,
        pages: ["Sales dashboard", "Sales members", "Pipeline", "Requests", "Sales team", "Call center", "Sales subscriptions"],
    },
    {
        key: "whatsapp",
        name: "WhatsApp Automation",
        category: "communication",
        kind: "module",
        moduleGroup: "communication",
        description: "Automated WhatsApp notifications, payment receipts, and expiring reminders",
        isCore: false,
        backfill: null,
        pages: ["Connect WhatsApp", "WhatsApp templates"],
    },
    {
        key: "excel_import",
        name: "Excel Import & Export",
        category: "integrations",
        kind: "feature",
        moduleGroup: "integrations",
        description: "Bulk member import from spreadsheet and CSV financial export",
        isCore: false,
        backfill: null,
        pages: ["Import members"],
    },
    {
        key: "exec_analytics",
        name: "Executive Analytics",
        category: "analytics",
        kind: "feature",
        moduleGroup: "analytics",
        description: "Churn analytics, revenue forecasting, retention cohorts, and attendance heatmaps",
        isCore: false,
        backfill: null,
        pages: ["Churn report", "Forecast report", "Cohort report", "Attendance report"],
    },
    {
        key: "funnels",
        name: "Sales Conversion Funnels",
        category: "analytics",
        kind: "feature",
        moduleGroup: "sales",
        description: "Lead-to-member conversion tracking, drop-off analysis, and marketing ROI",
        isCore: false,
        backfill: null,
        pages: ["Funnel report"],
    },
    {
        key: "business_intelligence",
        name: "Business Intelligence",
        category: "analytics",
        kind: "feature",
        moduleGroup: "analytics",
        description: "Custom KPI dashboards, executive summaries, and multi-branch rollups",
        isCore: false,
        backfill: null,
        pages: ["Executive summary"],
    },
    {
        key: "multi_branches",
        name: "Multi-Branch Locations",
        category: "core",
        kind: "feature",
        moduleGroup: "members",
        description: "Link multiple gym branches, switch location data in the navbar, and grant staff per-location access",
        isCore: false,
        backfill: null,
        pages: ["Branch switcher", "Per-branch staff access"],
    },
    {
        key: "inbox",
        name: "Shared Inbox",
        category: "communication",
        kind: "feature",
        moduleGroup: "communication",
        description: "One shared WhatsApp inbox for the gym with assignment and member linking",
        isCore: false,
        backfill: null,
        pages: ["Inbox", "Connect channels"],
    },

    // ── Module-level keys added so every tenant page can be switched per plan / gym ──
    {
        key: "retail",
        name: "Bar & Shop (Retail POS)",
        category: "operations",
        kind: "module",
        moduleGroup: "retail",
        description: "Point of sale, products, stock, vendors, and retail revenue reports",
        isCore: false,
        backfill: "all",
        pages: ["POS", "Retail sales", "Products", "Vendors", "Retail reports"],
    },
    {
        key: "maintenance",
        name: "Facility Maintenance",
        category: "operations",
        kind: "module",
        moduleGroup: "operations",
        description: "Maintenance checklists, recurring items, and completion history",
        isCore: false,
        backfill: "all",
        pages: ["Maintenance"],
    },
    {
        key: "tasks",
        name: "Tasks & Transfers",
        category: "operations",
        kind: "feature",
        moduleGroup: "sales",
        description: "Assigning members to staff, task filters, assigned tasks, and quick transfer to sales",
        isCore: false,
        backfill: "all",
        pages: ["Tasks", "Assign tasks", "Task filter", "Assigned tasks", "Quick transfer"],
    },
    {
        key: "coaching",
        name: "Coaching Workspace",
        category: "coaching",
        kind: "module",
        moduleGroup: "coaching",
        description: "Coach dashboard, trainees, transfers, team, targets, and coach team profiles",
        isCore: false,
        backfill: "all",
        pages: ["Coach dashboard", "Trainees", "My transfers", "Coach team", "Coach targets", "Coach staff"],
    },
    // ── Coaching plans (workout, nutrition, InBody progress) ─────────────────
    // Off by default: super admin grants them per tenant type or gym. The food and exercise libraries only
    // need pt_tracking; these gate the plans themselves (docs/COACHING_PLANS_PLAN.md, phases C2–C4).
    {
        key: "coaching_workouts",
        name: "Coaching: Workout Plans",
        category: "coaching",
        kind: "feature",
        moduleGroup: "coaching",
        description: "Coaches build workout plans for their PT members: days, exercises, sets, reps and weights",
        isCore: false,
        backfill: null,
        pages: ["Workout plan builder", "Plans tab on member profile"],
    },
    {
        key: "coaching_nutrition",
        name: "Coaching: Nutrition Plans",
        category: "coaching",
        kind: "feature",
        moduleGroup: "coaching",
        description: "Coaches build nutrition plans with macro targets and meals from the food database",
        isCore: false,
        backfill: null,
        pages: ["Nutrition plan builder", "Plans tab on member profile"],
    },
    {
        key: "coaching_progress",
        name: "Coaching: Body Progress",
        category: "coaching",
        kind: "feature",
        moduleGroup: "coaching",
        description: "InBody measurements and progress charts across every PT period",
        isCore: false,
        backfill: null,
        pages: ["Progress tab on member profile", "InBody entry"],
    },
    {
        key: "reports_basic",
        name: "Basic Reports",
        category: "analytics",
        kind: "module",
        moduleGroup: "analytics",
        description: "Reports hub plus guest, expired, and imported member reports",
        isCore: false,
        backfill: "all",
        pages: ["Reports hub", "Guest members", "Expired members", "Imported members"],
    },
    {
        key: "contacts",
        name: "Contacts Directory",
        category: "operations",
        kind: "feature",
        moduleGroup: "operations",
        description: "Staff and reception contact directory",
        isCore: false,
        backfill: "all",
        pages: ["Contacts"],
    },
    {
        key: "staff_management",
        name: "Staff Management",
        category: "management",
        kind: "module",
        moduleGroup: "management",
        description: "Staff accounts, teams overview, role changes, and password resets",
        isCore: false,
        backfill: "all",
        pages: ["Management hub", "Manage staff", "Teams overview"],
    },
    {
        key: "access_control",
        name: "Access Control",
        category: "management",
        kind: "feature",
        moduleGroup: "management",
        description: "Per-role and per-user access checklists for gym staff",
        isCore: false,
        backfill: "all",
        pages: ["Role access", "Management access"],
    },
    {
        key: "locations",
        name: "Branch Settings",
        category: "management",
        kind: "feature",
        moduleGroup: "management",
        description: "Create, edit, and remove branches from gym settings",
        isCore: false,
        backfill: "all",
        pages: ["Branches in gym settings"],
    },
    {
        key: "notifications",
        name: "Notifications & Announcements",
        category: "communication",
        kind: "feature",
        moduleGroup: "communication",
        description: "In-app notification bell and platform announcements",
        isCore: false,
        backfill: "all",
        pages: ["Notification bell", "Announcement banners"],
    },
    {
        // Off by default (backfill null): super admin grants it per tenant type or gym.
        key: "mobile_app",
        name: "Member Mobile App",
        category: "members",
        kind: "module",
        moduleGroup: "members",
        description: "Members sign in to the Forma mobile app, themed with the gym's branding palette",
        isCore: false,
        backfill: null,
        pages: ["Forma member mobile app"],
    },
    // ── Member app modules and payment modes ─────────────────────────────────
    // Off by default. Super admin grants them; the gym owner then switches on
    // the ones the gym wants in Settings → Member App (settings.memberApp).
    // The effective value is entitlement AND owner switch (services/memberApp/config).
    {
        key: "app_catalog",
        name: "Member App: Catalog",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Members and guests browse the gym's packages, class schedule and drop-in prices",
        isCore: false,
        backfill: null,
        pages: ["Member app Shop tab", "Member portal Shop tab"],
    },
    {
        key: "app_booking",
        name: "Member App: Class Booking",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Members book places in scheduled classes from the app",
        isCore: false,
        backfill: null,
        pages: ["Member app Schedule tab"],
    },
    {
        key: "app_purchases",
        name: "Member App: Purchases",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Members buy or renew packages and drop-ins. Needs at least one payment mode",
        isCore: false,
        backfill: null,
        pages: ["Member app checkout", "App orders queue"],
    },
    {
        key: "app_requests",
        name: "Member App: Requests",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Members ask for a freeze or a PT session; staff approve in the dashboard",
        isCore: false,
        backfill: null,
        pages: ["Member app requests", "Requests inbox"],
    },
    {
        key: "app_coaching",
        name: "Member App: Coaching",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "PT members see their workout and nutrition plans, tick them off, and log InBody results",
        isCore: false,
        backfill: null,
        pages: ["Member app Today", "Member app plans", "Member app progress"],
    },
    {
        key: "app_training",
        name: "Member App: My Training",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Every member logs their own workouts, sees records, streaks and insights, and can ask about PT",
        isCore: false,
        backfill: null,
        pages: ["Member app My training", "Member app PT preview", "PT in the app"],
    },
    {
        key: "app_pictures",
        name: "Member App: Share Pictures",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Members post pictures of their visits, classes, records and progress, with the gym's name and logo",
        isCore: false,
        backfill: null,
        pages: ["Member app My pictures", "PT in the app"],
    },
    {
        key: "app_pay_at_gym",
        name: "Member App: Pay at Gym",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Payment mode: members reserve in the app and pay at reception",
        isCore: false,
        backfill: null,
        pages: ["Member app checkout"],
    },
    {
        key: "app_pay_instapay",
        name: "Member App: InstaPay / Bank Transfer",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Payment mode: members transfer by InstaPay and upload proof; staff verify",
        isCore: false,
        backfill: null,
        pages: ["Member app checkout", "App payments to verify"],
    },
    {
        key: "app_pay_online",
        name: "Member App: Online Payment",
        category: "members",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Payment mode: card and wallet payments through the gym's own Paymob or Geidea account",
        isCore: false,
        backfill: null,
        pages: ["Member app checkout", "Member App settings"],
    },
    {
        key: "app_notifications",
        name: "Member App: Push Notifications",
        category: "communication",
        kind: "feature",
        moduleGroup: "member_app",
        description: "Staff send their own push notifications to members' phones, with a phone preview",
        isCore: false,
        backfill: null,
        pages: ["App notifications"],
    },
    {
        key: "forma_bot",
        name: "Forma Bot",
        category: "operations",
        kind: "feature",
        moduleGroup: "assistant",
        description: "Staff ask the dashboard for a page or the gym's numbers, in English, Arabic, or Franco",
        isCore: false,
        backfill: null,
        pages: ["Ask Forma button in the top bar"],
    },
];

/** Feature keys that no longer gate anything. Sync removes them from the catalog and plans. */
const RETIRED_FEATURES = ["audit", "qa_feature"];

const FEATURE_KEYS = FEATURES.map((feature) => feature.key);
const FEATURE_KEY_SET = new Set(FEATURE_KEYS);
const FEATURE_BY_KEY = new Map(FEATURES.map((feature) => [feature.key, feature]));
const MODULE_GROUP_BY_ID = new Map(MODULE_GROUPS.map((group) => [group.id, group]));

const CATEGORIES = [
    "core",
    "members",
    "sales",
    "coaching",
    "finance",
    "communication",
    "analytics",
    "integrations",
    "operations",
    "management",
];

/** Keys introduced with backfill "all"; the default for freshly seeded plans. */
const MODULE_KEYS = FEATURES.filter((feature) => feature.backfill === "all").map((feature) => feature.key);

/** Keys whose entitlement kind is a whole product module. */
const WHOLE_MODULE_KEYS = FEATURES.filter((feature) => feature.kind === "module").map((feature) => feature.key);

/** Keys whose entitlement kind is a focused capability/feature. */
const CAPABILITY_FEATURE_KEYS = FEATURES.filter((feature) => feature.kind === "feature").map(
    (feature) => feature.key
);

function isKnownFeature(key) {
    return FEATURE_KEY_SET.has(key);
}

function entitlementKind(key) {
    return FEATURE_BY_KEY.get(key)?.kind || "feature";
}

function isWholeModule(key) {
    return entitlementKind(key) === "module";
}

function moduleGroupOf(key) {
    const groupId = FEATURE_BY_KEY.get(key)?.moduleGroup;
    return groupId ? MODULE_GROUP_BY_ID.get(groupId) || null : null;
}

function keysInModuleGroup(groupId) {
    return FEATURES.filter((feature) => feature.moduleGroup === groupId).map((feature) => feature.key);
}

/**
 * Progress toward enabling every entitlement in a module family.
 * Returns null when the group has fewer than 2 keys (nothing meaningful to progress).
 *
 * "Near complete" when at least 2 keys are enabled, not all are enabled, and
 * enabled/total >= 2/3 (or only one key remains).
 */
function getModuleGroupProgress(groupId, enabledKeys = []) {
    const group = MODULE_GROUP_BY_ID.get(groupId);
    if (!group) return null;

    const keys = keysInModuleGroup(groupId);
    if (keys.length < 2) {
        const only = keys[0];
        const enabled = only ? enabledKeys.includes(only) : false;
        return {
            groupId,
            name: group.name,
            description: group.description,
            total: keys.length,
            enabled: enabled ? 1 : 0,
            missingKeys: enabled ? [] : keys.slice(),
            ratio: enabled ? 1 : 0,
            complete: enabled,
            nearComplete: false,
        };
    }

    const enabledSet = new Set(enabledKeys);
    const enabled = keys.filter((key) => enabledSet.has(key));
    const missingKeys = keys.filter((key) => !enabledSet.has(key));
    const ratio = enabled.length / keys.length;
    const complete = missingKeys.length === 0;
    const nearComplete =
        !complete && enabled.length >= 2 && (missingKeys.length === 1 || ratio >= 2 / 3);

    return {
        groupId,
        name: group.name,
        description: group.description,
        total: keys.length,
        enabled: enabled.length,
        missingKeys,
        ratio,
        complete,
        nearComplete,
    };
}

/** Near-complete module families for a given enabled key set (admin UI hints). */
function getNearCompleteModuleGroups(enabledKeys = []) {
    return MODULE_GROUPS.map((group) => getModuleGroupProgress(group.id, enabledKeys)).filter(
        (progress) => progress?.nearComplete
    );
}

/** Catalog fields only (what gets stored on the Feature document). */
function catalogEntry(feature) {
    const { key, name, category, description, isCore } = feature;
    return { key, name, category, description, isCore };
}

/** Runtime/API metadata merged onto Feature documents for the admin panel. */
function registryMeta(featureOrKey) {
    const meta =
        typeof featureOrKey === "string" ? FEATURE_BY_KEY.get(featureOrKey) : featureOrKey;
    if (!meta) {
        return {
            pages: [],
            builtIn: false,
            kind: "feature",
            entitlementKind: "feature",
            moduleGroup: null,
            moduleGroupName: null,
        };
    }
    const group = MODULE_GROUP_BY_ID.get(meta.moduleGroup) || null;
    return {
        pages: meta.pages || [],
        builtIn: true,
        kind: meta.kind || "feature",
        entitlementKind: meta.kind || "feature",
        moduleGroup: meta.moduleGroup || null,
        moduleGroupName: group?.name || null,
    };
}

module.exports = {
    FEATURES,
    FEATURE_KEYS,
    FEATURE_BY_KEY,
    RETIRED_FEATURES,
    CATEGORIES,
    MODULE_KEYS,
    MODULE_GROUPS,
    MODULE_GROUP_BY_ID,
    WHOLE_MODULE_KEYS,
    CAPABILITY_FEATURE_KEYS,
    isKnownFeature,
    entitlementKind,
    isWholeModule,
    moduleGroupOf,
    keysInModuleGroup,
    getModuleGroupProgress,
    getNearCompleteModuleGroups,
    catalogEntry,
    registryMeta,
};
