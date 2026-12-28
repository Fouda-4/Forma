const User = require("../models/User");
const Tenant = require("../models/Tenant");
const { getEffectiveFeatures } = require("../models/Tenant");
const jwt = require("jsonwebtoken");
const { formatUserResponse } = require("../utils/userAbilities");
const logger = require("../utils/logger");
const { hashPassword, verifyPassword, normalizeEmail, validatePasswordStrength, bumpTokenVersion } = require("../utils/passwordUtils");
const crypto = require("crypto");
const passwordSetup = require("../services/passwordSetupService");
const staffInviteService = require("../services/staffInviteService");
const { invalidateAuthContext } = require("../middleware/authContextCache");
const {
    maybeClearExpiredSuspension,
    loginDeniedPayload,
    clearRestrictionFields,
    isTimedSuspension,
    staffRestrictionDenied,
    applyStaffRestriction: applyStaffRestrictionFields,
} = require("../utils/staffRestriction");
const {
    normalizeUsername,
    uniqueUsername,
    tenantUsername,
    resolveUsername,
    validateUsernameFormat,
    isUsernameTaken,
    escapeRegex,
} = require("../utils/username");
const {
    assertEmailAvailable,
    assertUsernameAvailable,
    assertPhoneAvailable,
    findPhoneConflict,
    replyIfConflict,
} = require("../utils/identityUniqueness");
const { runWithTenant, runAsPlatform } = require("../context/tenantContext");
const {
    CREDITED_SELLER_ROLES,
    subscriptionSellerId,
    dropInSellerId,
    dropInAmount,
    loadAttributableDropIns,
    buildRepStats,
    buildTeamRevenue,
} = require("../utils/salesCredit");
const {
    getLockState,
    recordLoginFailure,
    clearLoginFailures,
} = require("../middleware/loginLockout");
const { writeAudit } = require("../utils/audit");
const { setFeatureEnabled, featureKeyForAbility, canAssignRole, syncLegacyFields, assignableRolesFor } = require("../utils/accessControl");
const { respondIfRoleNotInPlan } = require("../middleware/tenantStatus");
const {
    monthKey,
    dayKey,
    buildMonthlyMap,
    cairoDayBounds,
    dateRangeError,
    subscriptionSalePrice,
} = require("../utils/revenueUtils");
const { resolveSubscriptionPackage } = require("../utils/packageSnapshot");
const { PT_MEMBER_FIELDS } = require("../utils/coachingAccess");
const { ptClientSummary } = require("../utils/ptClientSummary");
const { redactMemberForViewer } = require("../utils/memberPrivacy");
const { getPtReport } = require("../services/ptReport");
const {
    filterUsersByLocationScope,
    userVisibleInLocationScope,
    resolveAllowedLocationIds,
    memberSaleLocationFilter,
    subscriptionInLocationScope,
    keepSubscriptionsInLocationScope,
} = require("../utils/locationScope");

const FINANCE_ROLES = ["Sales Manager", "Owner", "General Manager", "Accountant"];

function accessContextFor(tenant) {
    if (!tenant) return null;
    const { entitlementFromTenant } = require("../utils/entitlementLoader");
    const entitlement = entitlementFromTenant(tenant);
    return {
        roleAccess: tenant.roleAccess || null,
        planFeatures: entitlement ? getEffectiveFeatures(tenant, entitlement) : null,
    };
}
const GENERIC_LOGIN_FAILURE = "Invalid username or password";

function respondAfterLoginFailure(res, fail, req) {
    if (fail.lockedUntil) {
        const retryAfter = Math.max(1, Math.ceil((fail.lockedUntil - Date.now()) / 1000));
        const message = "Account temporarily locked due to failed login attempts";
        return res.status(429).json({
            error: {
                code: "AUTH_ACCOUNT_LOCKED",
                message,
                status: 429,
                requestId: req?.requestId,
                retryAfter,
                details: { lockedUntil: new Date(fail.lockedUntil).toISOString() },
            },
            code: "AUTH_ACCOUNT_LOCKED",
            message,
            lockedUntil: new Date(fail.lockedUntil).toISOString(),
            retryAfter,
        });
    }
    const message = GENERIC_LOGIN_FAILURE;
    return res.status(400).json({
        error: {
            code: "AUTH_INVALID_CREDENTIALS",
            message,
            status: 400,
            requestId: req?.requestId,
        },
        code: "AUTH_INVALID_CREDENTIALS",
        message,
    });
}

const registerUser = async (req, res) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
        logger.auth("info", "Register attempt", {
            requestId,
            ip: req.ip,
            actorId: req.user?.id,
            hasJwtSecret: Boolean(process.env.JWT_SECRET),
        });

        if (!process.env.JWT_SECRET) {
            logger.auth("error", "Register blocked: JWT_SECRET missing", { requestId });
            return res.status(500).json({ message: "Server misconfigured: JWT_SECRET is missing" });
        }

        const { name, password } = req.body;
        const email = normalizeEmail(req.body.email);

        if (!email || !password) {
            logger.auth("warn", "Register validation failed", { requestId, reason: "missing_fields" });
            return res.status(400).json({ message: "Email and password are required" });
        }

        const registerStrength = validatePasswordStrength(password);
        if (!registerStrength.valid) {
            return res.status(400).json({ message: registerStrength.message });
        }

        await assertEmailAvailable(email);

        const hashedPassword = await hashPassword(password);
        const username = await uniqueUsername(User, email);
        const user = await User.create({ name, email, username, password: hashedPassword, role: "Receptionist" });

        logger.auth("info", "Register success", {
            requestId,
            userId: user._id.toString(),
            role: user.role,
            createdBy: req.user?.id,
        });

        res.status(201).json({
            message: "User created",
            user: { _id: user._id, name: user.name, email: user.email, role: user.role },
        });
    } catch (error) {
        if (replyIfConflict(res, error)) return;
        logger.auth("error", "Register error", { requestId, error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const loginUser = async (req, res) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
        const loginId = normalizeUsername(req.body?.username || req.body?.email);

        logger.auth("info", "Login attempt", {
            requestId,
            ip: req.ip,
            userAgent: req.get("user-agent"),
            hasEmail: Boolean(loginId),
            hasJwtSecret: Boolean(process.env.JWT_SECRET),
            apiBaseHint: req.get("origin") || req.get("referer") || null,
        });

        if (!process.env.JWT_SECRET) {
            logger.auth("error", "Login blocked: JWT_SECRET missing", { requestId });
            return res.status(500).json({ message: "Server misconfigured: JWT_SECRET is missing" });
        }

        if (!loginId || !req.body?.password) {
            logger.auth("warn", "Login validation failed", { requestId, reason: "missing_fields" });
            return res.status(400).json({ message: "Username and password are required" });
        }

        const lock = getLockState(loginId);
        if (lock.locked) {
            logger.auth("warn", "Login blocked: account locked", { requestId });
            const retryAfter = Math.max(1, Math.ceil((lock.lockedUntil - Date.now()) / 1000));
            const message = "Account temporarily locked due to failed login attempts";
            return res.status(429).json({
                error: {
                    code: "AUTH_ACCOUNT_LOCKED",
                    message,
                    status: 429,
                    requestId: req.requestId,
                    retryAfter,
                    details: { lockedUntil: new Date(lock.lockedUntil).toISOString() },
                },
                code: "AUTH_ACCOUNT_LOCKED",
                message,
                lockedUntil: new Date(lock.lockedUntil).toISOString(),
                retryAfter,
            });
        }

        // Username first. Accounts that only have an email still match the
        // local-part or the full address so existing staff are not locked out.
        const candidateUsers = await runAsPlatform(async () => {
            const byUsername = await User.find({ username: loginId });
            if (byUsername.length) return byUsername;
            if (loginId.includes("@")) {
                return User.find({ email: normalizeEmail(loginId) });
            }
            return User.find({
                $or: [
                    { username: loginId },
                    { email: new RegExp(`^${escapeRegex(loginId)}@`, "i") },
                ],
            });
        });

        if (!candidateUsers || candidateUsers.length === 0) {
            const fail = recordLoginFailure(loginId);
            logger.auth("warn", "Login failed: invalid credentials", {
                requestId,
                failureCount: fail.count,
                locked: Boolean(fail.lockedUntil),
            });
            return respondAfterLoginFailure(res, fail, req);
        }

        let user = null;
        let verifiedNeedsRehash = false;

        // Optional gym hint (subdomain / legacy header / body) if available
        let gymHint = req.body?.gymCode || req.body?.gymSlug || req.get("x-tenant-slug") || req.get("x-gym-code");
        if (!gymHint) {
            const host = req.get("host") || "";
            const hostNoPort = host.split(":")[0];
            const isPlatformHost = /\.(onrender\.com|render\.com|railway\.app|vercel\.app|herokuapp\.com|netlify\.app|elasticbeanstalk\.com|azurewebsites\.net)$/i.test(hostNoPort);
            if (!isPlatformHost) {
                const parts = hostNoPort.split(".");
                if (parts.length > 2 && !["www", "api", "app", "localhost"].includes(parts[0])) {
                    gymHint = parts[0];
                }
            }
        }

        let sortedCandidates = candidateUsers;
        if (gymHint && candidateUsers.length > 1) {
            const hintTenant = await runAsPlatform(async () => {
                return await Tenant.findOne({ slug: String(gymHint).toLowerCase().trim() });
            });
            if (hintTenant) {
                sortedCandidates = [...candidateUsers].sort((a, b) => {
                    const aMatch = String(a.tenantId) === String(hintTenant._id);
                    const bMatch = String(b.tenantId) === String(hintTenant._id);
                    return bMatch - aMatch;
                });
            }
        }

        for (const candidate of sortedCandidates) {
            const { match, compareSkipped, needsRehash } = await verifyPassword(
                req.body.password,
                candidate.password,
                { requestId, userId: candidate._id.toString() }
            );
            if (!compareSkipped && match) {
                user = candidate;
                verifiedNeedsRehash = needsRehash;
                break;
            }
        }

        if (!user) {
            const fail = recordLoginFailure(loginId);
            logger.auth("warn", "Login failed: invalid credentials", {
                requestId,
                failureCount: fail.count,
                locked: Boolean(fail.lockedUntil),
            });
            return respondAfterLoginFailure(res, fail, req);
        }

        clearLoginFailures(loginId);

        if (!user.username && typeof user.save === "function") {
            try {
                user.username = await runAsPlatform(async () => {
                    if (!user.tenantId) return uniqueUsername(User, user.email, { excludeId: user._id });
                    const backfillTenant = await Tenant.findById(user.tenantId).select("slug");
                    return tenantUsername(
                        User,
                        backfillTenant,
                        { name: user.name, email: user.email },
                        { excludeId: user._id }
                    );
                });
                await runAsPlatform(async () => {
                    await user.save();
                });
            } catch (error) {
                logger.auth("warn", "Username backfill skipped", { requestId, error: error.message });
            }
        }

        if (verifiedNeedsRehash) {
            user.password = await hashPassword(req.body.password);
            await runAsPlatform(async () => {
                await user.save();
            });
            logger.auth("info", "Password rehashed to current cost factor", {
                requestId,
                userId: user._id.toString(),
            });
        }

        if (!user.tenantId) {
            logger.auth("warn", "Login rejected: user is not assigned to a gym", {
                requestId,
                userId: user._id.toString(),
            });
            return res.status(401).json({
                code: "AUTH_NO_TENANT",
                message: "This account is not associated with an active gym.",
            });
        }

        await maybeClearExpiredSuspension(user);
        const staffDenied = loginDeniedPayload(user);
        if (staffDenied) {
            logger.auth("warn", "Login rejected: staff account restricted", {
                requestId,
                userId: user._id.toString(),
                code: staffDenied.code,
            });
            return res.status(staffDenied.status).json({
                code: staffDenied.code,
                message: staffDenied.message,
                details: staffDenied.details,
            });
        }

        const {
            loadLoginMemberships,
            signSelectionToken,
            buildLoginResponse,
        } = require("../utils/loginSession");
        const { tenantLoginDeniedPayload } = require("../utils/tenantLoginGate");

        const allMemberships = await loadLoginMemberships(user, { includeLocked: true });
        let memberships = allMemberships.filter((m) => !m.locked);

        // Optional gym hint collapses multi-membership to one when it matches.
        if (gymHint && memberships.length > 1) {
            const hinted = memberships.filter(
                (m) => String(m.slug).toLowerCase() === String(gymHint).toLowerCase().trim()
            );
            if (hinted.length === 1) memberships = hinted;
        }

        if (!memberships.length) {
            if (allMemberships.some((m) => m.locked)) {
                const lockedId = allMemberships.find((m) => m.locked)?.tenantId;
                const lockedTenant = lockedId
                    ? await runAsPlatform(() => Tenant.findById(lockedId).select("name slug status billing.deposit"))
                    : null;
                const denied = tenantLoginDeniedPayload(lockedTenant) || {
                    code: "TENANT_SUSPENDED",
                    message: "Your gym's subscription has expired. Please contact Forma support or renew your plan to sign in again.",
                    status: 403,
                };
                logger.auth("warn", "Login rejected: gym subscription locked", {
                    requestId,
                    userId: user._id.toString(),
                    code: denied.code,
                });
                return res.status(denied.status).json({
                    code: denied.code,
                    message: denied.message,
                    details: denied.details,
                });
            }
            logger.auth("warn", "Login rejected: no active gym memberships", {
                requestId,
                userId: user._id.toString(),
            });
            return res.status(401).json({
                code: "AUTH_NO_TENANT",
                message: "This account is not associated with an active gym.",
            });
        }

        if (memberships.length > 1) {
            const selectionToken = signSelectionToken(user);
            logger.auth("info", "Login requires gym selection", {
                requestId,
                userId: user._id.toString(),
                membershipCount: memberships.length,
            });
            return res.json({
                requiresTenantSelection: true,
                selectionToken,
                memberships: memberships.map(({ tenantId, name, slug, role }) => ({
                    tenantId,
                    name,
                    slug,
                    role,
                })),
            });
        }

        const chosen = memberships[0];
        const tenant = await runAsPlatform(() => Tenant.findById(chosen.tenantId));
        if (!tenant) {
            return res.status(401).json({
                code: "AUTH_NO_TENANT",
                message: "This account's gym was not found.",
            });
        }

        const denied = tenantLoginDeniedPayload(tenant);
        if (denied) {
            logger.auth("warn", "Login rejected: gym subscription locked", {
                requestId,
                userId: user._id.toString(),
                code: denied.code,
            });
            return res.status(denied.status).json({
                code: denied.code,
                message: denied.message,
                details: denied.details,
            });
        }

        logger.auth("info", "Login success", {
            requestId,
            userId: user._id.toString(),
            role: chosen.role,
            tenantSlug: tenant.slug,
        });

        return res.json(buildLoginResponse(req, res, user, tenant));
    } catch (error) {
        logger.auth("error", "Login error", { requestId, error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const selectTenant = async (req, res) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
        if (!process.env.JWT_SECRET) {
            return res.status(500).json({ message: "Server misconfigured: JWT_SECRET is missing" });
        }

        const { selectionToken, tenantId } = req.body || {};
        if (!selectionToken || !tenantId) {
            return res.status(400).json({ message: "selectionToken and tenantId are required" });
        }

        const {
            verifySelectionToken,
            buildLoginResponse,
            loadLoginMemberships,
        } = require("../utils/loginSession");
        const { hasActiveMembership } = require("../utils/staffMembership");

        let decoded;
        try {
            decoded = verifySelectionToken(selectionToken);
        } catch (error) {
            return res.status(401).json({
                code: "AUTH_SELECTION_EXPIRED",
                message: "Gym selection expired. Please sign in again.",
            });
        }

        const user = await runAsPlatform(() => User.findById(decoded.id));
        if (!user) {
            return res.status(401).json({ message: "Not authorized, user not found" });
        }
        if ((Number(user.tokenVersion) || 0) !== (Number(decoded.version) || 0)) {
            return res.status(401).json({
                code: "AUTH_SESSION_REVOKED",
                message: "Session revoked. Please sign in again.",
            });
        }

        await maybeClearExpiredSuspension(user);
        const staffDenied = loginDeniedPayload(user);
        if (staffDenied) {
            return res.status(staffDenied.status).json({
                code: staffDenied.code,
                message: staffDenied.message,
                details: staffDenied.details,
            });
        }

        if (!hasActiveMembership(user, tenantId)) {
            return res.status(403).json({
                code: "AUTH_NO_MEMBERSHIP",
                message: "You do not have access to that gym.",
            });
        }

        const tenant = await runAsPlatform(() => Tenant.findById(tenantId));
        if (!tenant) {
            return res.status(401).json({
                code: "AUTH_NO_TENANT",
                message: "This account's gym was not found.",
            });
        }
        {
            const { tenantLoginDeniedPayload } = require("../utils/tenantLoginGate");
            const denied = tenantLoginDeniedPayload(tenant);
            if (denied) {
                return res.status(denied.status).json({
                    code: denied.code,
                    message: denied.message,
                    details: denied.details,
                });
            }
        }

        // Confirm still listed (membership not disabled between steps)
        const memberships = await loadLoginMemberships(user);
        if (!memberships.some((m) => String(m.tenantId) === String(tenantId))) {
            return res.status(403).json({
                code: "AUTH_NO_MEMBERSHIP",
                message: "You do not have access to that gym.",
            });
        }

        logger.auth("info", "Login gym selected", {
            requestId,
            userId: user._id.toString(),
            tenantSlug: tenant.slug,
        });

        return res.json(buildLoginResponse(req, res, user, tenant));
    } catch (error) {
        logger.auth("error", "Select tenant error", { requestId, error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getSalesUsers = async (req, res) => {
    try {
        const {
            findStaffInTenant,
            withMembershipContext,
        } = require("../utils/staffMembership");
        // A GM can hold members like a rep, so they are offered as a sales assignee too.
        const { SALES_ASSIGNEE_ROLES: SALES_ROLES } = require("../utils/salesAssignment");
        const usersRaw = await findStaffInTenant(req.user.tenantId, {}, {
            select: "name role _id createdAt allowedLocationIds canAccessAllLocations tenantId memberships",
            sort: { name: 1 },
            lean: true,
        });
        const salesUsers = usersRaw
            .map((u) => withMembershipContext(u, req.user.tenantId))
            .filter((u) => u && SALES_ROLES.includes(u.role));

        res.status(200).json({
            salesUsers: filterUsersByLocationScope(salesUsers, req.tenant, req.locationScope)
                .map(({ _id, name, role, createdAt }) => ({ _id, name, role, createdAt })),
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const getReceptionists = async (req, res) => {
    try {
        // Staff directory for Contacts — scoped by navbar branch (access grants).
        // Owner / GM included so managers appear under All and on branches they can access.
        const {
            findStaffInTenant,
            withMembershipContext,
        } = require("../utils/staffMembership");
        const usersRaw = await findStaffInTenant(req.user.tenantId, {}, {
            select: "name mobile_number role _id email createdAt allowedLocationIds canAccessAllLocations tenantId memberships",
            sort: { role: 1, name: 1 },
            lean: true,
        });
        const staff = usersRaw
            .map((u) => withMembershipContext(u, req.user.tenantId))
            .filter(Boolean);

        res.json({
            receptionists: filterUsersByLocationScope(staff, req.tenant, req.locationScope)
                .map(({ allowedLocationIds, canAccessAllLocations, memberships, tenantId, ...rest }) => rest),
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const getSalesRevenue = async (req, res) => {
    try {
        if (req.user.role !== "Sales") {
            return res.status(403).json({ message: "Only sales representatives can access this" });
        }

        const Member = require("../models/Member");
        require("../models/Package");

        const salesUserId = String(req.user.id);
        // Credit contracts this rep sold (salesManager/createdBy), including on others' books.
        const now = new Date();
        const [members, dropIns] = await Promise.all([
            Member.find({
                $or: [
                    { assignedSales: req.user.id },
                    { "subscriptions.salesManager": req.user.id },
                    { "subscriptions.createdBy": req.user.id },
                ],
                ...memberSaleLocationFilter(req.locationScope),
            })
                // assignedSales is needed to attribute desk-assigned contracts.
                .select("subscriptions status createdAt assignedSales")
                .populate("subscriptions.package", "name price duration")
                .lean()
                .then((rows) => keepSubscriptionsInLocationScope(rows, req.locationScope)),
            loadAttributableDropIns({ locationFilter: req.locationFilter || {}, sellerId: req.user.id }),
        ]);
        const currentYear = now.getFullYear();
        const currentMonth = now.getMonth();
        const lastMonthDate = new Date(currentYear, currentMonth - 1, 1);
        const lastMonthYear = lastMonthDate.getFullYear();
        const lastMonth = lastMonthDate.getMonth();

        const isInMonth = (date, year, month) => {
            const d = new Date(date);
            return d.getFullYear() === year && d.getMonth() === month;
        };

        const monthlyMap = buildMonthlyMap(6, now);

        let currentMonthRevenue = 0;
        let lastMonthRevenue = 0;
        let totalRevenue = 0;

        members.forEach((member) => {
            for (const sub of member.subscriptions || []) {
                if (subscriptionSellerId(sub, member) !== salesUserId) continue;
                const price = subscriptionSalePrice(sub);
                if (!price) continue;

                const saleDate = sub.startDate || sub.createdAt;
                if (!saleDate) continue;

                totalRevenue += price;
                const key = monthKey(saleDate);

                if (monthlyMap[key]) {
                    monthlyMap[key].revenue += price;
                    monthlyMap[key].salesCount += 1;
                }

                if (isInMonth(saleDate, currentYear, currentMonth)) {
                    currentMonthRevenue += price;
                }
                if (isInMonth(saleDate, lastMonthYear, lastMonth)) {
                    lastMonthRevenue += price;
                }
            }
        });

        // Drop-ins credited to this rep count toward the same target.
        let currentMonthDropInRevenue = 0;
        for (const dropIn of dropIns) {
            if (dropInSellerId(dropIn) !== salesUserId) continue;
            const amount = dropInAmount(dropIn);
            if (!amount) continue;
            totalRevenue += amount;
            const key = monthKey(dropIn.createdAt);
            if (monthlyMap[key]) {
                monthlyMap[key].revenue += amount;
                monthlyMap[key].salesCount += 1;
            }
            if (isInMonth(dropIn.createdAt, currentYear, currentMonth)) {
                currentMonthRevenue += amount;
                currentMonthDropInRevenue += amount;
            }
            if (isInMonth(dropIn.createdAt, lastMonthYear, lastMonth)) {
                lastMonthRevenue += amount;
            }
        }

        const currency = req.tenant?.settings?.locale?.currency || "EGP";
        const timeZone = req.tenant?.settings?.locale?.timezone || "Africa/Cairo";

        res.json({
            currency,
            currentMonth: monthKey(now, timeZone),
            currentMonthRevenue,
            currentMonthDropInRevenue,
            lastMonthRevenue,
            totalRevenue,
            monthlyBreakdown: Object.values(monthlyMap),
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getSalesManagerRevenue = async (req, res) => {
    try {
        if (!FINANCE_ROLES.includes(req.user.role)) {
            return res.status(403).json({ message: "Not authorized" });
        }

        const Member = require("../models/Member");
        require("../models/Package");

        const DropIn = require("../models/DropIn");
        const { dropInLocationFilter } = require("../utils/dropInContracts");
        const { buildRevenueBreakdown, buildRevenueRange, revenueWindowStart } = require("../utils/revenueBreakdown");

        const now          = new Date();
        const timeZone     = req.tenant?.settings?.locale?.timezone || "Africa/Cairo";
        const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : null;

        const currency     = req.tenant?.settings?.locale?.currency || "EGP";

        const { from, to } = req.query;
        if (from || to) {
            const rangeError = dateRangeError(from, to);
            if (rangeError) return res.status(400).json({ message: rangeError });
            const { start, end } = cairoDayBounds(from, to, timeZone);
            const sold = { $gte: start, $lte: end };
            const [members, dropIns] = await Promise.all([
                // PT packs store no branch: the location filter gives them to every branch the member bought a package at.
                Member.find({
                    ...memberSaleLocationFilter(req.locationScope),
                    $or: [
                        { subscriptions: { $elemMatch: { startDate: sold } } },
                        { pt_subscriptions: { $elemMatch: { createdAt: sold } } },
                    ],
                })
                    .select("subscriptions pt_subscriptions")
                    .populate("subscriptions.package", "name price")
                    .lean()
                    .then((rows) => keepSubscriptionsInLocationScope(rows, req.locationScope)),
                DropIn.find({ ...dropInLocationFilter(req.locationFilter || {}), createdAt: sold })
                    .select("amount kind createdAt")
                    .lean(),
            ]);
            return res.json({ currency, range: buildRevenueRange({ members, dropIns, from, to, timeZone }) });
        }

        // Drop-ins: the 12-month window, reaching back further when a past date is picked.
        let dropInFrom = revenueWindowStart(now, timeZone);
        if (selectedDate) {
            const picked = cairoDayBounds(selectedDate, selectedDate, timeZone).start;
            if (picked < dropInFrom) dropInFrom = picked;
        }

        const memberQuery = memberSaleLocationFilter(req.locationScope);
        const [members, dropIns] = await Promise.all([
            Member.find(memberQuery)
                .select("subscriptions assignedSales status")
                .populate("subscriptions.package", "name price")
                .lean()
                .then((rows) => keepSubscriptionsInLocationScope(rows, req.locationScope)),
            DropIn.find({
                ...dropInLocationFilter(req.locationFilter || {}),
                createdAt: { $gte: dropInFrom },
            })
                .select("amount kind createdAt")
                .lean(),
        ]);

        // Totals include subscriptions + gym drop-ins + class drop-ins; each
        // bucket also carries the split so the page can filter by source.
        res.json({
            currency,
            ...buildRevenueBreakdown({ members, dropIns, now, selectedDate, timeZone }),
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getSalesReps = async (req, res) => {
    try {
        if (!["Sales Manager", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Not authorized" });
        }

        const {
            findStaffInTenant,
            withMembershipContext,
        } = require("../utils/staffMembership");
        const usersRaw = await findStaffInTenant(req.user.tenantId, {}, {
            select: "name email role _id abilities monthlyTarget createdAt tenantId memberships allowedLocationIds canAccessAllLocations",
            lean: true,
        });
        const reps = usersRaw
            .map((u) => withMembershipContext(u, req.user.tenantId))
            .filter((u) => u && u.role === "Sales");
        res.json(reps.map(formatUserResponse));
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getMyProfile = async (req, res) => {
    try {
        const { withMembershipContext } = require("../utils/staffMembership");
        const user = await runAsPlatform(
            () => User.findById(req.user.id),
            { reason: "getMyProfile dual-aware lookup" }
        );
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        const contextual = req.user?.tenantId
            ? (withMembershipContext(user, req.user.tenantId) || user)
            : user;

        let accessContext = null;
        if (req.user?.tenantId) {
            const { populateEntitlement, entitlementFromTenant } = require("../utils/entitlementLoader");
            const tenant = (req.tenant && entitlementFromTenant(req.tenant))
                ? req.tenant
                : await runAsPlatform(async () => populateEntitlement(Tenant.findById(req.user.tenantId)));
            accessContext = accessContextFor(tenant);
        }
        const tenantForLoc = accessContext
            ? (req.tenant || null)
            : null;
        const formatted = formatUserResponse(contextual, {
            includeAccess: true,
            accessContext,
            tenant: tenantForLoc || req.tenant || null,
        });
        if (req.user?.tenantSlug) formatted.tenantSlug = req.user.tenantSlug;
        if (req.user?.tenantId) formatted.tenantId = req.user.tenantId;
        if (req.user?.isImpersonation) {
            formatted.isImpersonation = true;
            formatted.readOnly = Boolean(req.user.readOnly);
            formatted.impersonatedBy = req.user.impersonatedBy || null;
            formatted.platformAdminName = req.user.platformAdminName || null;
        }

        res.json(formatted);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getUserById = async (req, res) => {
    try {
        const { hasActiveMembership, withMembershipContext } = require("../utils/staffMembership");
        const user = await runAsPlatform(
            () => User.findById(req.params.id),
            { reason: "getUserById dual-aware lookup" }
        );
        if (!user || (req.user.tenantId && !hasActiveMembership(user, req.user.tenantId))) {
            return res.status(404).json({ message: "User not found" });
        }

        await maybeClearExpiredSuspension(user);

        const isSelf = req.user.id === user._id.toString();
        const isManager = ["Sales Manager", "Owner", "Head Coach", "General Manager"].includes(req.user.role);

        if (!isSelf && !isManager) {
            return res.status(403).json({ message: "Not authorized" });
        }

        const contextual = req.user.tenantId
            ? (withMembershipContext(user, req.user.tenantId) || user)
            : user;

        res.json(formatUserResponse(contextual));
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/** Drop-ins only need loading back to the start of the current month. */
function dropInWindowStart(now = new Date()) {
    // One extra day of slack covers the tenant-timezone month boundary.
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 24 * 60 * 60 * 1000);
}

const getSalesTeam = async (req, res) => {
    try {
        const Member = require("../models/Member");
        require("../models/Package");

        const now = new Date();
        const [team, members, dropIns] = await Promise.all([
            User.find({ role: { $in: CREDITED_SELLER_ROLES } })
                .select("name email role monthlyTarget abilities createdAt allowedLocationIds canAccessAllLocations")
                .sort({ name: 1 })
                .lean(),
            Member.find(memberSaleLocationFilter(req.locationScope))
                .select("assignedSales status subscriptions createdAt")
                .populate("subscriptions.package", "name price duration")
                .lean()
                .then((rows) => keepSubscriptionsInLocationScope(rows, req.locationScope)),
            loadAttributableDropIns({ from: dropInWindowStart(now), locationFilter: req.locationFilter || {} }),
        ]);

        const salesRepIds = team.filter((u) => u.role === "Sales").map((u) => u._id);
        const teamWithStats = team
            .map((user) => {
                const stats = buildRepStats(members, user._id, now, dropIns);
                // Sales Manager team target progress = whole team revenue (all Sales + this manager).
                if (user.role === "Sales Manager") {
                    const sellerIds = salesRepIds.concat(user._id);
                    Object.assign(stats, buildTeamRevenue(members, sellerIds, now, dropIns));
                }
                return {
                    user,
                    row: {
                        ...formatUserResponse(user),
                        stats,
                    },
                };
            })
            .filter(({ user, row }) => (
                userVisibleInLocationScope(user, req.tenant, req.locationScope)
                || (row.stats?.total > 0)
            ))
            .map(({ row }) => row);

        res.json({ team: teamWithStats });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getSalesProfile = async (req, res) => {
    try {
        const Member = require("../models/Member");
        require("../models/Package");

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        if (!CREDITED_SELLER_ROLES.includes(user.role)) {
            return res.status(400).json({ message: "Profile is only available for sales team members" });
        }

        const now = new Date();
        // Drop-ins are stamped with their branch; package sales use the sale branch.
        const locationFilter = req.locationFilter || {};
        const saleFilter = memberSaleLocationFilter(req.locationScope);
        const isManager = user.role === "Sales Manager";
        const salesRepsPromise = isManager
            ? User.find({ role: "Sales" }).select("_id").lean()
            : Promise.resolve([]);

        // Book = members assigned to this person. Revenue also needs contracts this
        // person sold on other reps' books (and, for a manager, the whole team's sales).
        const [members, revenueMembers, dropIns, salesReps] = await Promise.all([
            // The book is gym-wide: members are not tied to a branch.
            Member.find({ assignedSales: user._id })
                .select("systemId memberId name phones photo status isMember subscriptions assignedSales source createdAt")
                .populate("subscriptions.package", "name price duration activityType"),
            Member.find(isManager ? { ...saleFilter } : {
                $or: [
                    { assignedSales: user._id },
                    { "subscriptions.salesManager": user._id },
                    { "subscriptions.createdBy": user._id },
                ],
                ...saleFilter,
            })
                .select("assignedSales status subscriptions")
                .populate("subscriptions.package", "name price duration")
                .lean()
                .then((rows) => keepSubscriptionsInLocationScope(rows, req.locationScope)),
            loadAttributableDropIns({ from: dropInWindowStart(now), locationFilter }),
            salesRepsPromise,
        ]);

        // Book counts come from this person's own book; revenue from everything they sold.
        const stats = buildRepStats(members.map((m) => m.toObject()), user._id, now, []);
        const sold = isManager
            ? buildTeamRevenue(revenueMembers, salesReps.map((rep) => rep._id).concat(user._id), now, dropIns)
            : buildTeamRevenue(revenueMembers, [user._id], now, dropIns);
        Object.assign(stats, sold);

        res.json({
            user: formatUserResponse(user),
            stats,
            members: members.map((m) => m.toObject()),
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateSalesRepTarget = async (req, res) => {
    try {
        const actorRole = req.user.role;
        // Sales Manager, Owner, and GM can set both Sales and Sales Manager targets.
        // Accountant can set Sales rep targets only (legacy accounting workflow).
        const targetEditors = ["Sales Manager", "Owner", "Accountant", "General Manager"];
        if (!targetEditors.includes(actorRole)) {
            return res.status(403).json({ message: "You do not have access to this feature" });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        if (user.role === "Sales Manager") {
            if (!["Sales Manager", "Owner", "General Manager"].includes(actorRole)) {
                return res.status(403).json({
                    message: "Only Sales Manager, Owner, or General Manager can set sales manager targets",
                });
            }
        } else if (user.role !== "Sales") {
            return res.status(400).json({
                message: "Targets can only be set for sales representatives or sales managers",
            });
        }

        const { monthlyTarget } = req.body;
        if (monthlyTarget === undefined || monthlyTarget === null) {
            return res.status(400).json({ message: "monthlyTarget is required" });
        }

        const target = Number(monthlyTarget);
        if (isNaN(target) || target < 0) {
            return res.status(400).json({ message: "monthlyTarget must be a number >= 0" });
        }

        user.monthlyTarget = target;
        await user.save();
        res.json({ message: "Target updated", user: formatUserResponse(user) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const createStaffUser = async (req, res) => {
    try {
        const creatable = assignableRolesFor(req.user);
        if (!creatable.length) {
            return res.status(403).json({ message: "Not authorized" });
        }

        const {
            name,
            email,
            password,
            role,
            mobile_number,
            username: rawUsername,
            canAccessAllLocations,
            allowedLocationIds,
        } = req.body;

        if (!name || !email || !role || !mobile_number) {
            return res.status(400).json({ message: "name, email, mobile_number and role are required" });
        }

        if (!creatable.includes(role)) {
            return res.status(400).json({ message: "You cannot create that role" });
        }

        const useInvite = password === undefined || password === null || password === "";
        if (!useInvite) {
            const strength = validatePasswordStrength(password);
            if (!strength.valid) {
                return res.status(400).json({ message: strength.message });
            }
        }

        const normalizedEmail = normalizeEmail(email);

        // Cross-tenant staff conflicts → Super Admin request instead of a hard duplicate error.
        const phoneConflict = await findPhoneConflict(mobile_number);
        if (phoneConflict.kind === "user") {
            const sameTenant = String(phoneConflict.tenantId || "") === String(req.user.tenantId || "");
            if (!sameTenant) {
                const sourceTenant = await runAsPlatform(
                    () => Tenant.findById(phoneConflict.tenantId).select("name slug"),
                    { reason: "staff create other-tenant phone conflict" }
                );
                return res.status(409).json({
                    code: "STAFF_EXISTS_OTHER_TENANT",
                    message: "This phone belongs to staff at another gym. You can request Super Admin to grant access.",
                    field: "phone",
                    existing: {
                        userId: String(phoneConflict.doc._id),
                        name: phoneConflict.doc.name || "",
                        tenantId: phoneConflict.tenantId ? String(phoneConflict.tenantId) : null,
                        tenantName: sourceTenant?.name || "",
                        tenantSlug: sourceTenant?.slug || "",
                    },
                });
            }
            return res.status(409).json({
                code: "CONFLICT_DUPLICATE",
                message: "This phone number is already in use.",
                field: "phone",
            });
        }
        // Member phones (any tenant) may coexist with staff — same as member-create vs staff.

        const emailOwner = await runAsPlatform(
            () => User.findOne({ email: normalizedEmail }).select("_id name tenantId"),
            { reason: "staff create email conflict check" }
        );
        if (emailOwner) {
            const sameTenant = String(emailOwner.tenantId || "") === String(req.user.tenantId || "");
            if (!sameTenant) {
                const sourceTenant = await runAsPlatform(
                    () => Tenant.findById(emailOwner.tenantId).select("name slug"),
                    { reason: "staff create other-tenant email conflict" }
                );
                return res.status(409).json({
                    code: "STAFF_EXISTS_OTHER_TENANT",
                    message: "This email belongs to staff at another gym. You can request Super Admin to grant access.",
                    field: "email",
                    existing: {
                        userId: String(emailOwner._id),
                        name: emailOwner.name || "",
                        tenantId: emailOwner.tenantId ? String(emailOwner.tenantId) : null,
                        tenantName: sourceTenant?.name || "",
                        tenantSlug: sourceTenant?.slug || "",
                    },
                });
            }
            return res.status(409).json({
                code: "CONFLICT_DUPLICATE",
                message: "This email is already in use.",
                field: "email",
            });
        }

        const phoneKey = phoneConflict.phoneKey;
        await assertEmailAvailable(normalizedEmail);

        const hashedPassword = useInvite
            ? await hashPassword(crypto.randomBytes(16).toString("hex") + "A1!")
            : await hashPassword(password);
        const staffTenant = req.tenant?.slug
            ? req.tenant
            : await runAsPlatform(() => Tenant.findById(req.user.tenantId).select("slug name"));
        const username = await resolveUsername(User, staffTenant, {
            name,
            email: normalizedEmail,
            username: rawUsername,
        });

        const {
            applyLocationAccessToUser,
            defaultLocationFieldsForRole,
        } = require("../utils/userLocationAccess");

        const maySetLocations = ["Owner", "General Manager"].includes(req.user.role);
        const locationDefaults = defaultLocationFieldsForRole(role);
        const explicitLocation =
            maySetLocations
            && (canAccessAllLocations !== undefined || allowedLocationIds !== undefined);

        let locationPayload = explicitLocation
            ? {
                canAccessAllLocations: canAccessAllLocations !== undefined
                    ? Boolean(canAccessAllLocations)
                    : false,
                allowedLocationIds: Array.isArray(allowedLocationIds) ? allowedLocationIds : [],
            }
            : { ...locationDefaults };

        // When creator didn't send grants: stamp the selected navbar branch, else inherit creator grants
        if (!explicitLocation && role !== "General Manager" && role !== "Owner") {
            if (req.locationScope?.mode === "one" && req.locationScope.locationId) {
                locationPayload = {
                    canAccessAllLocations: false,
                    allowedLocationIds: [String(req.locationScope.locationId)],
                };
            } else {
                const creatorAllowed = resolveAllowedLocationIds(req.user, req.tenant);
                if (Array.isArray(creatorAllowed) && creatorAllowed.length) {
                    locationPayload = {
                        canAccessAllLocations: false,
                        allowedLocationIds: creatorAllowed,
                    };
                }
            }
        }

        if (explicitLocation) {
            const probe = {
                role,
                canAccessAllLocations: false,
                allowedLocationIds: [],
                markModified() {},
            };
            const grant = await applyLocationAccessToUser(
                req.user,
                probe,
                locationPayload,
                { requireBranches: true }
            );
            if (grant?.error) {
                return res.status(grant.status || 400).json({ message: grant.error });
            }
            locationPayload.canAccessAllLocations = probe.canAccessAllLocations;
            locationPayload.allowedLocationIds = probe.allowedLocationIds;
        }

        const { membershipShape } = require("../utils/staffMembership");
        const homeMembership = membershipShape({
            tenantId: req.user.tenantId,
            role,
            canAccessAllLocations: Boolean(locationPayload.canAccessAllLocations),
            allowedLocationIds: locationPayload.canAccessAllLocations
                ? []
                : (locationPayload.allowedLocationIds || []),
        });

        const user = await User.create({
            name,
            email: normalizedEmail,
            username,
            password: hashedPassword,
            role,
            mobile_number: String(mobile_number).trim(),
            phoneKey,
            canAccessAllLocations: Boolean(locationPayload.canAccessAllLocations),
            allowedLocationIds: locationPayload.canAccessAllLocations
                ? []
                : (locationPayload.allowedLocationIds || []),
            memberships: [homeMembership],
        });

        let invite = null;
        let mail = null;
        if (useInvite) {
            const gymName = staffTenant?.name
                || (await runAsPlatform(
                    () => Tenant.findById(req.user.tenantId).select("name"),
                    { reason: "staff create invite gym name" }
                ))?.name
                || "your gym";
            const issued = await staffInviteService.issueAndSendInvite({
                userId: user._id,
                tenantId: req.user.tenantId,
                email: user.email,
                name: user.name,
                gymName,
                kind: "staff",
            });
            invite = issued.invite;
            mail = issued.mail;
        }

        logger.auth("info", "Staff user created", {
            createdBy: req.user.id,
            userId: user._id.toString(),
            role: user.role,
            invite: Boolean(invite),
            mailSent: Boolean(mail?.sent),
        });

        await writeAudit({
            action: "staff_created",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            meta: {
                role: user.role,
                invite: Boolean(invite),
                mailSent: Boolean(mail?.sent),
                mailReason: mail?.reason || null,
            },
            req,
        });

        res.status(201).json({
            message: invite
                ? (mail?.sent ? "Staff user created; invite email sent" : "Staff user created; invite issued")
                : "Staff user created",
            user: formatUserResponse(user),
            invite,
            mail,
        });
    } catch (error) {
        if (replyIfConflict(res, error)) return;
        logger.auth("error", "Staff user create error", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateSalesRepAbilities = async (req, res) => {
    try {
        if (!["Sales Manager", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only sales managers can update representative permissions" });
        }
        if (req.user.role === "General Manager") {
            const targetRole = (await User.findById(req.params.id).select("role"))?.role;
            if (targetRole === "Owner" || targetRole === "General Manager") {
                return res.status(403).json({ message: "You cannot edit this user" });
            }
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        if (user.role !== "Sales") {
            return res.status(400).json({ message: "Abilities can only be updated for sales representatives" });
        }

        const { abilities } = req.body;
        if (!abilities || typeof abilities !== "object") {
            return res.status(400).json({ message: "Abilities object is required" });
        }

        const allowedKeys = ["canCommentOnMembers", "canRequestAssignment", "canRequestTakeover", "canSendWhatsAppTemplates"];
        for (const key of allowedKeys) {
            if (abilities[key] !== undefined) {
                const enabled = Boolean(abilities[key]);
                user.abilities[key] = enabled;
                const featureKey = featureKeyForAbility(user.role, key);
                if (featureKey) setFeatureEnabled(user, featureKey, enabled);
            }
        }
        user.markModified("abilities");

        await user.save();

        await writeAudit({
            action: "sales_abilities_updated",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            meta: { abilities: user.abilities },
            req,
        });

        res.json({ message: "Abilities updated", user: formatUserResponse(user) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// Returns all subscriptions (with member info) whose startDate falls within a date range
// Query params: dateFrom (YYYY-MM-DD), dateTo (YYYY-MM-DD), salesRepId (optional)
// Defaults: dateFrom = today, dateTo = today
const getSubscriptionsByDate = async (req, res) => {
    try {
        if (!FINANCE_ROLES.includes(req.user.role)) {
            return res.status(403).json({ message: "Not authorized" });
        }

        const Member = require("../models/Member");

        const timeZone = req.tenant?.settings?.locale?.timezone || "Africa/Cairo";
        const { start: dayStart, end: dayEnd, from: dateFrom, to: dateTo } = cairoDayBounds(
            req.query.dateFrom || req.query.date,
            req.query.dateTo || req.query.date,
            timeZone
        );
        const salesRepId = req.query.salesRepId || null;

        if (dayEnd < dayStart) {
            return res.status(400).json({ message: "dateTo must be on or after dateFrom" });
        }

        const filter = {
            "subscriptions.startDate": { $gte: dayStart, $lte: dayEnd },
            ...memberSaleLocationFilter(req.locationScope),
        };
        if (salesRepId) {
            filter.assignedSales = salesRepId;
        }

        const members = await Member.find(filter)
            .populate("subscriptions.package", "name price duration activityType")
            .populate("assignedSales", "name role")
            .populate("createdBy", "name role")
            .lean();
        keepSubscriptionsInLocationScope(members, req.locationScope);

        // Flatten to one entry per matching subscription
        const entries = [];
        members.forEach((member) => {
            member.subscriptions.forEach((sub) => {
                const sd = new Date(sub.startDate);
                if (sd >= dayStart && sd <= dayEnd) {
                    entries.push({
                        member: {
                            _id:           member._id,
                            name:          member.name,
                            systemId:      member.systemId,
                            memberId:      member.memberId,
                            phones:        member.phones,
                            status:        member.status,
                            assignedSales: member.assignedSales,
                        },
                        subscription: {
                            _id:             sub._id,
                            subscriptionId:  sub.subscriptionId,
                            package:         resolveSubscriptionPackage(sub),
                            packageSnapshot: sub.packageSnapshot || null,
                            startDate:       sub.startDate,
                            endDate:         sub.endDate,
                            pricePaid:       sub.pricePaid,
                            refundAmount:    Number(sub.refundAmount) || 0,
                            refunded:        Boolean(sub.refunded) || Number(sub.refundAmount) > 0,
                            netPaid:         subscriptionSalePrice(sub),
                            discountPercent: sub.discountPercent,
                            isRenewal:       sub.isRenewal,
                        },
                    });
                }
            });
        });

        entries.sort((a, b) => new Date(b.subscription.startDate) - new Date(a.subscription.startDate));

        const totalRevenue = entries.reduce((s, e) => s + (e.subscription.netPaid || 0), 0);

        res.json({
            dateFrom,
            dateTo,
            salesRepId,
            count: entries.length,
            totalRevenue,
            entries,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/** Targets page: every drop-in payment in the date range, with who paid, how, and who is credited. */
const getDropInPayments = async (req, res) => {
    try {
        if (!FINANCE_ROLES.includes(req.user.role)) {
            return res.status(403).json({ message: "Not authorized" });
        }

        const { loadDropInContracts, summarizeDropInRows } = require("../utils/dropInContracts");

        const timeZone = req.tenant?.settings?.locale?.timezone || "Africa/Cairo";
        const { start, end, from: dateFrom, to: dateTo } = cairoDayBounds(req.query.dateFrom, req.query.dateTo, timeZone);
        if (end < start) {
            return res.status(400).json({ message: "dateTo must be on or after dateFrom" });
        }

        const rows = await loadDropInContracts({
            dateFrom,
            dateTo,
            timeZone,
            locationFilter: req.locationFilter || {},
            kind: req.query.kind,
        });
        const { salesRepId } = req.query;
        const dropIns = salesRepId
            ? rows.filter((row) => String(row.salesManager?._id) === String(salesRepId))
            : rows;

        res.json({ dateFrom, dateTo, summary: summarizeDropInRows(dropIns), dropIns });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// Sales rep version — same logic but scoped to req.user.id automatically
const getSalesMySubscriptions = async (req, res) => {
    try {
        if (req.user.role !== "Sales") {
            return res.status(403).json({ message: "Only sales representatives can access this" });
        }

        const Member = require("../models/Member");

        const timeZone = req.tenant?.settings?.locale?.timezone || "Africa/Cairo";
        const { start: dayStart, end: dayEnd, from: dateFrom, to: dateTo } = cairoDayBounds(
            req.query.dateFrom,
            req.query.dateTo,
            timeZone
        );

        if (dayEnd < dayStart) {
            return res.status(400).json({ message: "dateTo must be on or after dateFrom" });
        }

        const salesUserId = String(req.user.id);
        const members = await Member.find({
            $or: [
                { "subscriptions.salesManager": req.user.id },
                { "subscriptions.createdBy": req.user.id },
                // Legacy rows credited only via book ownership
                { assignedSales: req.user.id },
            ],
            "subscriptions.startDate": { $gte: dayStart, $lte: dayEnd },
            ...memberSaleLocationFilter(req.locationScope),
        })
            .populate("subscriptions.package", "name price duration activityType")
            .populate("assignedSales", "name role");

        const entries = [];
        members.forEach((member) => {
            member.subscriptions.forEach((sub) => {
                if (!subscriptionInLocationScope(sub, req.locationScope)) return;
                const sd = new Date(sub.startDate);
                if (sd < dayStart || sd > dayEnd) return;
                if (subscriptionSellerId(sub, member) !== salesUserId) return;
                entries.push({
                    member: {
                        _id:           member._id,
                        name:          member.name,
                        systemId:      member.systemId,
                        phones:        member.phones,
                        status:        member.status,
                    },
                    subscription: {
                        _id:             sub._id,
                        subscriptionId:  sub.subscriptionId,
                        package:         resolveSubscriptionPackage(sub),
                        packageSnapshot: sub.packageSnapshot || null,
                        startDate:       sub.startDate,
                        endDate:         sub.endDate,
                        pricePaid:       sub.pricePaid,
                        refundAmount:    Number(sub.refundAmount) || 0,
                        refunded:        Boolean(sub.refunded) || Number(sub.refundAmount) > 0,
                        netPaid:         subscriptionSalePrice(sub),
                        discountPercent: sub.discountPercent,
                        isRenewal:       sub.isRenewal,
                    },
                });
            });
        });

        entries.sort((a, b) => new Date(b.subscription.startDate) - new Date(a.subscription.startDate));

        res.json({
            dateFrom,
            dateTo,
            count: entries.length,
            totalRevenue: entries.reduce((s, e) => s + (e.subscription.netPaid || 0), 0),
            entries,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};
// ─── Helper: build coach stats from members assigned to a coach ───────────────
const COACH_STATUS_KEYS = {
    active:           "active",
    transferred:      "transferred",
    expired:          "expired",
    interested:       "interested",
    "not interested": "notInterested",
};

function buildCoachStats(members, coachId, now = new Date()) {
    const stats = {
        total:             0,
        active:            0,
        transferred:       0,
        expired:           0,
        interested:        0,
        notInterested:     0,
        totalPTSessions:   0,
        usedPTSessions:    0,
        monthlyPTSessions: 0,
    };
    const coachKey = coachId.toString();
    const currentMonthKey = monthKey(now);

    members.forEach((member) => {
        const assignedId = member.current_couch?._id?.toString() || member.current_couch?.toString() || null;

        if (assignedId === coachKey) {
            stats.total += 1;
            const statKey = COACH_STATUS_KEYS[member.couch_subscription_status];
            if (statKey) stats[statKey] += 1;

            stats.totalPTSessions += member.PT_sessions   || 0;
            stats.usedPTSessions  += member.used_PT_sessions || 0;
        }

        // Monthly PT sessions are credited to the coach assigned at the time of each check-in,
        // so changing a member's coach stops X's count and starts Y's count.
        for (const log of member.userlog || []) {
            if (log.type !== "pt-session") continue;
            if (monthKey(log.createdAt) !== currentMonthKey) continue;
            const logCoachId = log.coachId !== undefined
                ? (log.coachId?._id?.toString() || log.coachId?.toString() || null)
                : assignedId;
            if (logCoachId !== coachKey) continue;
            const count = Number(log.sessionCount) > 0 ? Number(log.sessionCount) : 1;
            stats.monthlyPTSessions += count;
        }
    });

    return stats;
}

// GET /api/users/coach-team  —  Head Coach / Owner
const getCoachTeam = async (req, res) => {
    try {
        const Member = require("../models/Member");
        const {
            findStaffInTenant,
            withMembershipContext,
        } = require("../utils/staffMembership");
        const now = new Date();
        const currentMonth = monthKey(now);
        const { start: monthStart } = cairoDayBounds(`${currentMonth}-01`, `${currentMonth}-01`);
        const COACH_ROLES = ["Coach", "Head Coach"];

        const [teamRaw, members] = await Promise.all([
            findStaffInTenant(req.user.tenantId, {}, {
                select: "name email role abilities createdAt allowedLocationIds canAccessAllLocations tenantId memberships",
                sort: { name: 1 },
                lean: true,
            }),
            Member.find({
                $or: [
                    { current_couch: { $ne: null } },
                    { userlog: { $elemMatch: { type: "pt-session", createdAt: { $gte: monthStart } } } },
                ],
            })
                .select("current_couch couch_subscription_status PT_sessions used_PT_sessions userlog.type userlog.createdAt userlog.coachId userlog.sessionCount")
                .lean(),
        ]);

        const team = teamRaw
            .map((u) => withMembershipContext(u, req.user.tenantId))
            .filter((u) => u && COACH_ROLES.includes(u.role));

        const teamWithStats = team
            .map((user) => {
                const stats = buildCoachStats(members, user._id, now);
                return {
                    user,
                    row: {
                        ...formatUserResponse(user),
                        stats,
                    },
                };
            })
            .filter(({ user, row }) => (
                userVisibleInLocationScope(user, req.tenant, req.locationScope)
                || (row.stats?.total > 0)
            ))
            .map(({ row }) => row);

        res.json({ team: teamWithStats });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// GET /api/users/coach-team/:id  —  Head Coach / Owner
const getCoachProfile = async (req, res) => {
    try {
        const Member = require("../models/Member");

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        if (!["Coach", "Head Coach"].includes(user.role)) {
            return res.status(400).json({ message: "Profile is only available for coach team members" });
        }

        const now = new Date();
        const currentMonth = monthKey(now);
        const { start: monthStart } = cairoDayBounds(`${currentMonth}-01`, `${currentMonth}-01`);

        const [assignedMembers, ptLogMembers] = await Promise.all([
            Member.find({
                current_couch: user._id,
            })
                .select(`name systemId memberId phones couch_subscription_status PT_sessions used_PT_sessions PT_sessions_expDate userlog.type userlog.createdAt userlog.coachId userlog.sessionCount ${PT_MEMBER_FIELDS}`)
                .lean(),
            Member.find({
                current_couch: { $ne: user._id },
                userlog: {
                    $elemMatch: {
                        type: "pt-session",
                        coachId: user._id,
                        createdAt: { $gte: monthStart },
                    },
                },
            })
                .select("current_couch userlog.type userlog.createdAt userlog.coachId userlog.sessionCount")
                .lean(),
        ]);

        const stats = buildCoachStats([...assignedMembers, ...ptLogMembers], user._id, now);
        const members = assignedMembers.map((member) => {
            const { userlog: _log, pt_subscriptions: _pt, subscriptions: _subs, PT_sessions_expDate: _exp, ...rest } = member;
            return { ...redactMemberForViewer(rest, req.user), pt: ptClientSummary(member, now) };
        });

        res.json({
            user: formatUserResponse(user),
            stats,
            members,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// GET /api/users/pt-report?from&to&coachId  —  every coach: PT delivered and sold in the period, and their clients now
const getPtReportData = async (req, res) => {
    try {
        const { from, to, coachId } = req.query;
        const problem = dateRangeError(from, to);
        if (problem) return res.status(400).json({ message: problem });
        res.json(await getPtReport(req, { from, to, coachId: coachId ? String(coachId) : null }));
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// GET /api/users/my-coach-stats  —  Coach / Head Coach
const getMyCoachStats = async (req, res) => {
    try {
        const Member = require("../models/Member");
        const now = new Date();
        const currentMonth = monthKey(now);
        const { start: monthStart } = cairoDayBounds(`${currentMonth}-01`, `${currentMonth}-01`);

        const members = await Member.find({
            $or: [
                { current_couch: req.user.id },
                {
                    userlog: {
                        $elemMatch: {
                            type: "pt-session",
                            coachId: req.user.id,
                            createdAt: { $gte: monthStart },
                        },
                    },
                },
            ],
        })
            .select("current_couch couch_subscription_status PT_sessions used_PT_sessions userlog.type userlog.createdAt userlog.coachId userlog.sessionCount")
            .lean();

        const stats = buildCoachStats(members, req.user.id, now);
        res.json({ stats, month: currentMonth });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const change_Role = async (req, res) => {
    try {
        const { id, new_role } = req.params;
        const tenantId = req.user.tenantId;
        const {
            hasActiveMembership,
            withMembershipContext,
            setStaffRoleInTenant,
            repairSingleTenantRoleDrift,
        } = require("../utils/staffMembership");

        // Dual-aware lookup so secondary-gym staff can have their role changed.
        const user = await runAsPlatform(
            () => User.findById(id),
            { reason: "change_Role dual-aware lookup" }
        );
        if (!user || (tenantId && !hasActiveMembership(user, tenantId))) {
            return res.status(404).json({ message: "User not found" });
        }

        // Capture membership role before heal so we can audit the real previous role.
        const roleBeforeRepair = tenantId
            ? (withMembershipContext(user, tenantId)?.role || user.role)
            : user.role;
        const repairedDrift = repairSingleTenantRoleDrift(user);

        const contextual = tenantId
            ? (withMembershipContext(user, tenantId) || user)
            : user;

        const decision = canAssignRole(req.user, contextual, new_role);
        if (!decision.ok) {
            return res.status(decision.status).json({ message: decision.message });
        }

        const alreadyEffective = contextual.role === new_role && user.role === new_role;
        if (alreadyEffective) {
            if (repairedDrift) {
                bumpTokenVersion(user);
                await user.save();
                invalidateAuthContext({ userId: user._id, tenantId });
                await writeAudit({
                    action: "role_changed",
                    actor: req.user.id,
                    actorRole: req.user.role,
                    targetType: "user",
                    targetId: user._id,
                    meta: {
                        previousRole: roleBeforeRepair,
                        newRole: new_role,
                        repairedMembershipDrift: true,
                    },
                    req,
                });
                return res.json({
                    message: "Role updated",
                    user: formatUserResponse(contextual),
                });
            }
            return res.json({
                message: "Role unchanged",
                user: formatUserResponse(contextual),
            });
        }

        if (respondIfRoleNotInPlan(req, res, new_role)) return;

        const previousRole = roleBeforeRepair;
        if (tenantId) {
            setStaffRoleInTenant(user, tenantId, new_role);
        } else {
            user.role = new_role;
        }
        user.featureAccess = { grants: [], revokes: [] };
        user.accessOverrides = { add: [], remove: [] };
        user.markModified("featureAccess");
        user.markModified("accessOverrides");
        syncLegacyFields(user);
        // Force the target session to re-auth so JWT/frontend pick up the new role.
        bumpTokenVersion(user);
        await user.save();

        invalidateAuthContext({ userId: user._id, tenantId });

        const updated = tenantId
            ? (withMembershipContext(user, tenantId) || user)
            : user;

        await writeAudit({
            action: "role_changed",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            meta: {
                previousRole,
                newRole: new_role,
                repairedMembershipDrift: repairedDrift || undefined,
            },
            req,
        });

        res.json({ message: "Role updated", user: formatUserResponse(updated) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateCoachRepAbilities = async (req, res) => {
    try {
        if (!["Head Coach", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only Head Coaches can update coach permissions" });
        }
        if (req.user.role === "General Manager") {
            const targetRole = (await User.findById(req.params.id).select("role"))?.role;
            if (targetRole === "Owner" || targetRole === "General Manager") {
                return res.status(403).json({ message: "You cannot edit this user" });
            }
        }
 
        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }
 
        if (user.role !== "Coach") {
            return res.status(400).json({ message: "Abilities can only be updated for coaches" });
        }
 
        const { abilities } = req.body;
        if (!abilities || typeof abilities !== "object") {
            return res.status(400).json({ message: "Abilities object is required" });
        }
 
        const allowedKeys = ["canCommentOnMembers", "canRequestAssignment", "canRequestTakeover"];
        for (const key of allowedKeys) {
            if (abilities[key] !== undefined) {
                const enabled = Boolean(abilities[key]);
                user.abilities[key] = enabled;
                const featureKey = featureKeyForAbility(user.role, key);
                if (featureKey) setFeatureEnabled(user, featureKey, enabled);
            }
        }
        user.markModified("abilities");

        await user.save();
        res.json({ message: "Coach abilities updated", user: formatUserResponse(user) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateStaffMobile = async (req, res) => {
    try {
        if (!["Sales Manager", "Owner", "General Manager", "Head Coach"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only managers can update staff mobile numbers" });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }
        if (user.role === "Owner" && req.user.role !== "Owner") {
            return res.status(403).json({ message: "You cannot edit this user" });
        }
        if (req.user.role === "General Manager" && (user.role === "Owner" || user.role === "General Manager")) {
            return res.status(403).json({ message: "You cannot edit this user" });
        }
        if (req.user.role === "Sales Manager" && !["Sales", "Receptionist"].includes(user.role)) {
            return res.status(403).json({ message: "Sales managers can only update mobile numbers for their own team" });
        }
        if (req.user.role === "Head Coach" && user.role !== "Coach") {
            return res.status(403).json({ message: "Head Coaches can only update mobile numbers for their own team" });
        }

        const { mobile_number } = req.body;
        if (!mobile_number || typeof mobile_number !== "string" || !mobile_number.trim()) {
            return res.status(400).json({ message: "mobile_number (string) is required" });
        }

        const phoneKey = await assertPhoneAvailable(mobile_number, { excludeUserId: user._id });
        const previousValue = user.mobile_number;
        user.mobile_number = mobile_number.trim();
        user.phoneKey = phoneKey;
        await user.save();

        await writeAudit({
            action: "staff_mobile_updated",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            meta: { previousValue, newValue: mobile_number.trim() },
            req,
        });

        res.json({ message: "Mobile number updated", user: formatUserResponse(user) });
    } catch (error) {
        if (replyIfConflict(res, error)) return;
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getReceptionistTeam = async (req, res) => {
    try {
        const team = await User.find({ role: "Receptionist" })
            .select("name email role mobile_number canViewPhones abilities createdAt allowedLocationIds canAccessAllLocations")
            .sort({ name: 1 })
            .lean();

        res.json({
            team: filterUsersByLocationScope(team, req.tenant, req.locationScope)
                .map(formatUserResponse),
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updatePhonePrivacy = async (req, res) => {
    try {
        if (!["Sales Manager", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only sales managers can update phone privacy settings" });
        }
        if (req.user.role === "General Manager") {
            const targetRole = (await User.findById(req.params.id).select("role"))?.role;
            if (targetRole === "Owner" || targetRole === "General Manager") {
                return res.status(403).json({ message: "You cannot edit this user" });
            }
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        if (user.role !== "Sales" && user.role !== "Receptionist") {
            return res.status(400).json({ message: "Phone privacy can only be updated for Sales Representatives and Receptionists." });
        }

        const { canViewPhones } = req.body;
        if (typeof canViewPhones !== "boolean") {
            return res.status(400).json({ message: "canViewPhones (boolean) is required" });
        }

        const previousValue = user.canViewPhones ?? true;
        user.canViewPhones = canViewPhones;
        setFeatureEnabled(user, "view_phones", canViewPhones);
        await user.save();

        await writeAudit({
            action: "phone_privacy_updated",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            meta: { previousValue, newValue: canViewPhones },
            req,
        });

        res.json({ message: "Phone privacy updated", user: formatUserResponse(user) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};


const getTeamsPage = async (req, res) => {
    try {
        if (!["Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({
                message: "Only the owner or general manager can view this page"
            });
        }

        const { findStaffInTenant, withMembershipContext } = require("../utils/staffMembership");
        const usersRaw = await findStaffInTenant(req.user.tenantId, {}, {
            select: "name email role mobile_number canViewPhones abilities createdAt allowedLocationIds canAccessAllLocations tenantId memberships",
            sort: { name: 1 },
            lean: true,
        });
        const users = usersRaw
            .map((u) => withMembershipContext(u, req.user.tenantId))
            .filter(Boolean);

        const formatted = filterUsersByLocationScope(users, req.tenant, req.locationScope)
            .map((u) => formatUserResponse(u));

        const sales = formatted.filter(
            (user) => user.role === "Sales"
        );

        const coach = formatted.filter(
            (user) => user.role === "Coach"
        );

        const acc = formatted.filter(
            (user) => user.role === "Accountant"
        );

        const rece = formatted.filter(
            (user) => user.role === "Receptionist"
        );

        const managers = formatted.filter(
            (user) =>
                user.role === "General Manager"
                || user.role === "Owner"
                || user.role === "Head Coach"
                || user.role === "Sales Manager"
        );

        res.status(200).json({
            sales,
            coach,
            acc,
            rece,
            managers,
        });

    } catch (error) {
        res.status(500).json({
            message: "Server error",
            error: error.message
        });
    }
};


const changeAuthorities=async (req,res)=>{

};

function resetPasswordDenied(actorRole, targetRole) {
    if (actorRole === "Owner") return null;
    if (actorRole === "General Manager") {
        if (targetRole === "Owner" || targetRole === "General Manager") {
            return "You cannot edit this user";
        }
        return null;
    }
    if (actorRole === "Sales Manager") {
        if (!["Sales", "Receptionist"].includes(targetRole)) {
            return "Sales managers can only reset passwords for Sales and Receptionist staff";
        }
        return null;
    }
    if (actorRole === "Head Coach") {
        if (targetRole !== "Coach") {
            return "Head Coaches can only reset passwords for Coaches";
        }
        return null;
    }
    return "You cannot reset this password";
}

/**
 * Load a staff member for reset-password / resend-invite from the caller's gym.
 * Staff share one login across gyms, so the lookup is dual-aware and the role
 * checked is the person's role in THIS gym, not their top-level role.
 * `otherGymIds` lists every other gym the login belongs to (any status), because
 * a password set here would also open those gyms.
 */
async function loadPasswordTarget(req) {
    const { resolveMembership, listMemberships } = require("../utils/staffMembership");
    const tenantId = req.user.tenantId ? String(req.user.tenantId) : null;
    if (!tenantId) return { status: 404, message: "User not found" };

    const target = await runAsPlatform(
        () => User.findById(req.params.id),
        { reason: "password reset dual-aware lookup" }
    );
    const membership = target ? resolveMembership(target, tenantId) : null;
    if (!target || !membership) return { status: 404, message: "User not found" };

    const gymIds = new Set(listMemberships(target).map((m) => String(m.tenantId)));
    if (target.tenantId) gymIds.add(String(target.tenantId));
    gymIds.delete(tenantId);

    return { target, role: membership.role, otherGymIds: [...gymIds] };
}

function applyStaffRestriction(target, { type, until = null, reason = null, actorId }) {
    applyStaffRestrictionFields(target, { type, until, reason, actorId });
    bumpTokenVersion(target);
}

async function persistStaffRestriction(target) {
    await target.save();
    invalidateAuthContext({ userId: target._id, tenantId: target.tenantId });
}

// ─── Lock / suspend / unlock staff accounts (Owner / GM) ─────────────────────
const lockStaffUser = async (req, res) => {
    try {
        const target = await User.findById(req.params.id);
        if (!target) return res.status(404).json({ message: "User not found" });

        const denied = staffRestrictionDenied(req.user.role, req.user.id, target);
        if (denied) return res.status(403).json({ message: denied });

        if (target.isBlocked && target.restrictionType === "lock") {
            return res.status(400).json({ message: "Staff account is already locked" });
        }

        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
        applyStaffRestriction(target, {
            type: "lock",
            reason: reason || null,
            actorId: req.user.id,
        });
        await persistStaffRestriction(target);

        logger.auth("info", "Staff account locked", {
            actorId: req.user.id,
            actorRole: req.user.role,
            targetId: target._id.toString(),
            targetRole: target.role,
        });

        res.json({ message: "Staff account locked", user: formatUserResponse(target) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const suspendStaffUser = async (req, res) => {
    try {
        const { suspendedUntil, reason } = req.body || {};
        const until = new Date(suspendedUntil);
        if (!suspendedUntil || Number.isNaN(until.getTime())) {
            return res.status(400).json({ message: "Suspension end date is required" });
        }
        if (until <= new Date()) {
            return res.status(400).json({ message: "Suspension end date must be in the future" });
        }

        const target = await User.findById(req.params.id);
        if (!target) return res.status(404).json({ message: "User not found" });

        const denied = staffRestrictionDenied(req.user.role, req.user.id, target);
        if (denied) return res.status(403).json({ message: denied });

        if (target.isBlocked && target.restrictionType === "lock") {
            return res.status(400).json({ message: "Staff account is locked — unlock before suspending" });
        }

        applyStaffRestriction(target, {
            type: "suspend",
            until,
            reason: typeof reason === "string" && reason.trim() ? reason.trim() : null,
            actorId: req.user.id,
        });
        await persistStaffRestriction(target);

        logger.auth("info", "Staff account suspended", {
            actorId: req.user.id,
            actorRole: req.user.role,
            targetId: target._id.toString(),
            targetRole: target.role,
            suspendedUntil: until.toISOString(),
        });

        res.json({ message: "Staff account suspended", user: formatUserResponse(target) });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const unlockStaffUser = async (req, res) => {
    try {
        const target = await User.findById(req.params.id);
        if (!target) return res.status(404).json({ message: "User not found" });

        const denied = staffRestrictionDenied(req.user.role, req.user.id, target);
        if (denied) return res.status(403).json({ message: denied });

        if (!target.isBlocked) {
            return res.status(400).json({ message: "Staff account is not locked or suspended" });
        }

        const wasSuspend = isTimedSuspension(target);
        clearRestrictionFields(target);
        bumpTokenVersion(target);
        await persistStaffRestriction(target);

        logger.auth("info", wasSuspend ? "Staff account unsuspended" : "Staff account unlocked", {
            actorId: req.user.id,
            actorRole: req.user.role,
            targetId: target._id.toString(),
            targetRole: target.role,
        });

        res.json({
            message: wasSuspend ? "Staff account unsuspended" : "Staff account unlocked",
            user: formatUserResponse(target),
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// ─── Reset another user's password (Owner / GM / Sales Manager / Head Coach) ─
const resetUserPassword = async (req, res) => {
    try {
        const { newPassword } = req.body;

        const strength = validatePasswordStrength(newPassword);
        if (!strength.valid) {
            return res.status(400).json({ message: strength.message });
        }

        const found = await loadPasswordTarget(req);
        if (!found.target) return res.status(found.status).json({ message: found.message });
        const { target, role: targetRole, otherGymIds } = found;

        if (String(target._id) === String(req.user.id)) {
            return res.status(403).json({ message: "You cannot reset your own password here" });
        }

        const denied = resetPasswordDenied(req.user.role, targetRole);
        if (denied) {
            return res.status(403).json({ message: denied });
        }

        if (otherGymIds.length) {
            return res.status(403).json({
                code: "STAFF_MULTI_GYM",
                message: "This person also works at another gym, so their password can't be set here. Use Resend invite to email them a link to choose a new password.",
            });
        }

        target.password = await hashPassword(newPassword);
        target.mustChangePassword = true;
        bumpTokenVersion(target);
        await runAsPlatform(() => target.save(), { reason: "manager password reset" });
        invalidateAuthContext({ userId: target._id, tenantId: target.tenantId });
        await passwordSetup.revokeUnusedTokens(target._id);

        await writeAudit({
            action: "staff_password_reset",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: target._id,
            meta: { targetRole },
            req,
        });

        logger.auth("info", "Password reset by manager", {
            actorId: req.user.id,
            actorRole: req.user.role,
            targetId: target._id.toString(),
            targetRole,
        });

        res.json({ message: `Password reset successfully for ${target.name}. They will be asked to choose a new password when they sign in.` });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * After a password change bumps tokenVersion the caller's own token is stale.
 * Sign a fresh one (cookie + body) so only OTHER sessions are signed out.
 * Returns the login-shaped body, or null when the gym can't be loaded.
 */
async function reissueSession(req, res, user) {
    if (!req.user?.tenantId || req.user.isImpersonation) return null;
    const { buildLoginResponse } = require("../utils/loginSession");
    const { populateEntitlement } = require("../utils/entitlementLoader");
    const tenant = await runAsPlatform(async () => populateEntitlement(Tenant.findById(req.user.tenantId)));
    if (!tenant) return null;
    return buildLoginResponse(req, res, user, tenant);
}

/**
 * POST /api/users/me/password
 * Staff change their own password (also clears mustChangePassword after a manager reset).
 * Other sessions are signed out; this one gets a fresh token.
 */
const changeMyPassword = async (req, res) => {
    try {
        if (req.user.isImpersonation) {
            return res.status(403).json({ message: "Password can't be changed while viewing as this user" });
        }
        const { currentPassword, newPassword } = req.body || {};
        if (typeof currentPassword !== "string" || !currentPassword) {
            return res.status(400).json({ message: "Current password is required" });
        }
        const strength = validatePasswordStrength(newPassword);
        if (!strength.valid) {
            return res.status(400).json({ message: strength.message });
        }
        if (newPassword === currentPassword) {
            return res.status(400).json({ message: "Choose a password different from the current one" });
        }

        const user = await runAsPlatform(
            () => User.findById(req.user.id),
            { reason: "change own password" }
        );
        if (!user) return res.status(401).json({ message: "Please sign in again." });

        const { match } = await verifyPassword(currentPassword, user.password, {
            userId: user._id.toString(),
            requestId: req.requestId,
        });
        if (!match) {
            return res.status(400).json({ code: "AUTH_INVALID_CREDENTIALS", message: "Current password is wrong" });
        }

        user.password = await hashPassword(newPassword);
        user.mustChangePassword = false;
        bumpTokenVersion(user);
        await runAsPlatform(() => user.save(), { reason: "change own password" });
        invalidateAuthContext({ userId: user._id, tenantId: user.tenantId });
        await passwordSetup.revokeUnusedTokens(user._id);

        await writeAudit({
            action: "staff_password_changed",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            req,
        });

        const body = await reissueSession(req, res, user);
        if (!body) return res.json({ message: "Password changed. Please sign in again." });
        body.message = "Password changed";
        res.json(body);
    } catch (error) {
        logger.auth("error", "changeMyPassword error", { error: error.message });
        res.status(500).json({ message: "Server error" });
    }
};

/**
 * POST /api/users/:id/resend-invite
 * Re-issues a password-setup invite email (same privilege gate as reset-password).
 */
const resendStaffInvite = async (req, res) => {
    try {
        const found = await loadPasswordTarget(req);
        if (!found.target) return res.status(found.status).json({ message: found.message });
        const { target } = found;

        if (String(target._id) === String(req.user.id)) {
            return res.status(403).json({ message: "You cannot resend your own invite" });
        }

        const denied = resetPasswordDenied(req.user.role, found.role);
        if (denied) {
            return res.status(403).json({ message: denied });
        }

        if (!target.email) {
            return res.status(400).json({ message: "Staff member has no email address" });
        }

        const gymName = req.tenant?.name
            || (await runAsPlatform(
                () => Tenant.findById(req.user.tenantId).select("name"),
                { reason: "staff resend invite gym name" }
            ))?.name
            || "your gym";

        const { invite, mail } = await staffInviteService.issueAndSendInvite({
            userId: target._id,
            tenantId: req.user.tenantId,
            email: target.email,
            name: target.name,
            gymName,
            kind: "staff",
        });

        await writeAudit({
            action: "staff_invite_resent",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: target._id,
            meta: {
                mailSent: Boolean(mail?.sent),
                mailSkipped: Boolean(mail?.skipped),
                mailReason: mail?.reason || null,
            },
            req,
        });

        logger.auth("info", "Staff invite resent", {
            actorId: req.user.id,
            targetId: target._id.toString(),
            mailSent: Boolean(mail?.sent),
            mailReason: mail?.reason || null,
        });

        res.json({
            message: mail?.sent
                ? "Invite email sent"
                : mail?.skipped
                    ? "Invite reissued; email was not sent (mail not configured)"
                    : "Invite reissued; email failed to send",
            invite,
            mail,
        });
    } catch (error) {
        logger.auth("error", "resendStaffInvite error", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};


const checkUsernameAvailability = async (req, res) => {
    try {
        const parsed = validateUsernameFormat(req.query?.username);
        if (!parsed.ok) {
            return res.json({
                available: false,
                username: normalizeUsername(req.query?.username),
                reason: "invalid",
                message: parsed.message,
            });
        }

        const excludeId = req.user?.id || null;
        const taken = await isUsernameTaken(User, parsed.username, { excludeId });
        if (taken) {
            return res.json({
                available: false,
                username: parsed.username,
                reason: "taken",
                message: "This username is already in use.",
            });
        }

        return res.json({
            available: true,
            username: parsed.username,
            message: "Username is available",
        });
    } catch (error) {
        logger.auth("error", "Username availability check failed", { error: error.message });
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const updateMyProfile = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ message: "User not found" });

        const { name, username: rawUsername, currentPassword, newPassword } = req.body;

        // Update name
        if (name && name.trim()) {
            user.name = name.trim();
        }

        let usernameChanged = false;
        if (rawUsername !== undefined) {
            const nextUsername = await assertUsernameAvailable(rawUsername, { excludeUserId: user._id });
            if (nextUsername !== user.username) {
                user.username = nextUsername;
                usernameChanged = true;
            }
        }

        // Update password — require current password first
        let passwordChanged = false;
        if (newPassword) {
            if (!currentPassword) {
                return res.status(400).json({ message: "Current password is required to set a new password" });
            }
            const strength = validatePasswordStrength(newPassword);
            if (!strength.valid) {
                return res.status(400).json({ message: strength.message });
            }
            const { match } = await verifyPassword(currentPassword, user.password, { requestId: req.requestId });
            if (!match) {
                return res.status(400).json({ message: "Current password is incorrect" });
            }
            user.password = await hashPassword(newPassword);
            user.mustChangePassword = false;
            bumpTokenVersion(user);
            passwordChanged = true;
        }

        await user.save();

        if (passwordChanged) {
            invalidateAuthContext({ userId: user._id, tenantId: user.tenantId });
            await passwordSetup.revokeUnusedTokens(user._id);
        }

        logger.auth("info", "Profile updated", {
            userId: user._id.toString(),
            nameChanged: Boolean(name),
            usernameChanged,
            passwordChanged,
        });

        const session = passwordChanged ? await reissueSession(req, res, user) : null;
        if (session) {
            session.message = "Profile updated successfully";
            return res.json(session);
        }
        res.json({ message: "Profile updated successfully", user: formatUserResponse(user, { includeAccess: true }) });
    } catch (error) {
        if (replyIfConflict(res, error)) return;
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

/**
 * POST /api/users/me/photo, DELETE /api/users/me/photo: the signed-in staff member's own picture.
 * Read across gyms (a login can work at several), stored under their home gym so it stays put whichever gym they use.
 */
async function myPhoto(req, res, action) {
    const { replacePhoto, removePhoto } = require("../services/profilePhoto");
    try {
        const user = await runAsPlatform(() => User.findById(req.user.id).select("tenantId").lean(), { reason: "own staff photo" });
        if (!user?.tenantId) return res.status(404).json({ message: "User not found" });
        const args = { model: User, filter: { _id: user._id }, field: "photo", tenantId: user.tenantId };
        const photo = await runAsPlatform(
            () => (action === "update" ? replacePhoto({ ...args, file: req.file }) : removePhoto(args).then(() => null)),
            { reason: "own staff photo" }
        );
        await writeAudit({
            action: action === "update" ? "staff_photo_updated" : "staff_photo_removed",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "user",
            targetId: user._id,
            req,
        });
        return res.json({ photo });
    } catch (error) {
        const status = Number(error.statusCode) || 500;
        if (status === 500) logger.error("users", "Own photo failed", { userId: String(req.user.id), error: error.message });
        return res.status(status).json({ message: status === 500 ? "Could not save the picture" : error.message });
    }
}

const uploadMyPhoto = (req, res) => myPhoto(req, res, "update");
const deleteMyPhoto = (req, res) => myPhoto(req, res, "remove");

const logoutUser = async (req, res) => {
    const { isCrossSiteAuthRequest } = require("../utils/crossSiteAuth");
    const { clearTenantAuthCookie } = require("../utils/authCookies");
    // Clear both cookie shapes (same-site Domain + cross-site host-only).
    clearTenantAuthCookie(res, { crossSite: isCrossSiteAuthRequest(req) });
    clearTenantAuthCookie(res, { crossSite: false });
    res.json({ message: "Logged out" });
};

module.exports = {
    registerUser,
    loginUser,
    selectTenant,
    logoutUser,
    getSalesUsers,
    getReceptionists,
    getSalesRevenue,
    getSalesManagerRevenue,
    getSalesReps,
    getMyProfile,
    getUserById,
    updateSalesRepTarget,
    createStaffUser,
    updateSalesRepAbilities,
    updatePhonePrivacy,
    updateStaffMobile,
    getReceptionistTeam,
    getSalesTeam,
    getSalesProfile,
    getDropInPayments,
    getSubscriptionsByDate,
    getSalesMySubscriptions,
    change_Role,
    updateCoachRepAbilities,
    getCoachTeam,
    getCoachProfile,
    getPtReportData,
    getMyCoachStats,
    buildCoachStats,
    getTeamsPage,
    checkUsernameAvailability,
    updateMyProfile,
    uploadMyPhoto,
    deleteMyPhoto,
    resetUserPassword,
    changeMyPassword,
    resendStaffInvite,
    lockStaffUser,
    suspendStaffUser,
    unlockStaffUser,
};
