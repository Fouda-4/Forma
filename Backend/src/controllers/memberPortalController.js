const path = require("path");
const mongoose = require("mongoose");
const Member = require("../models/Member");
const Tenant = require("../models/Tenant");
const Location = require("../models/Location");
const MemberPortalAccount = require("../models/MemberPortalAccount");
const MemberDevice = require("../models/MemberDevice");
const MemberNews = require("../models/MemberNews");
const DailyHealth = require("../models/DailyHealth");
const logger = require("../utils/logger");
const { runWithTenant, runAsPlatform } = require("../context/tenantContext");
const { hashPassword, verifyPassword } = require("../utils/passwordUtils");
const { setMemberAuthCookie, clearMemberAuthCookie } = require("../utils/authCookies");
const { isCrossSiteAuthRequest } = require("../utils/crossSiteAuth");
const { tenantLoginDeniedPayload } = require("../utils/tenantLoginGate");
const { getLockState, recordLoginFailure, clearLoginFailures } = require("../middleware/loginLockout");
const { findMemberByIdentifier } = require("../utils/memberLookup");
const { writeAudit } = require("../utils/audit");
const storageService = require("../services/storageService");
const { replacePhoto, removePhoto } = require("../services/profilePhoto");
const {
    isClosedSubscription,
    isSessionPackage,
    subscriptionSessionLimit,
    subscriptionSessionsLeft,
} = require("../utils/subscriptionUtils");
const { resolveSubscriptionPackage } = require("../utils/packageSnapshot");
const { sessionSplitView, allocationNames } = require("../utils/sessionPackageUtils");
const Session = require("../models/Session");
const SessionCategory = require("../models/SessionCategory");
const {
    portalUsernameFor,
    isFullMember,
    parsePortalUsername,
    generatePortalPassword,
    validateMemberPassword,
    signMemberToken,
    portalAccessMessage,
} = require("../utils/memberPortal");
const {
    assertMonthlyAllowance,
    assertDailySessionAllowance,
    incrementCachedAllowance,
} = require("../utils/whatsappTracking");
const { sendText } = require("../services/whatsapp/sessionManager");
const { invalidateTenantCache } = require("../utils/cacheInvalidator");
const { populateEntitlement } = require("../utils/entitlementLoader");
const {
    PORTAL_TENANT_FIELDS,
    MOBILE_APP_DENIED,
    isMobileClient,
    tenantAllowsMobileApp,
} = require("../utils/mobileAccess");
const { topClasses, slotCoachNames } = require("../services/memberApp/classHistory");
const { tenantTimeZone, todayKey } = require("../services/coaching/memberCoaching");
const { resolveMemberAppConfig, guestsAllowed } = require("../services/memberApp/config");

const INVALID_LOGIN = {
    code: "AUTH_INVALID_CREDENTIALS",
    message: "Wrong username or password",
};

// Lockout keys are namespaced so a member username can never lock a staff login.
const lockKey = (username) => `member:${username}`;

function frontendOrigin() {
    return (process.env.FRONTEND_ORIGIN || "http://localhost:5173")
        .split(",")[0]
        .trim()
        .replace(/\/+$/, "");
}

function memberLoginUrl(username) {
    return `${frontendOrigin()}/member/login?u=${encodeURIComponent(username)}`;
}

/** Members always; guests (systemId, no member ID yet) only while the gym allows guests. */
function canHavePortal(member, tenant) {
    if (isFullMember(member)) return true;
    const hasSystemId = member?.systemId != null && String(member.systemId).trim() !== "";
    return hasSystemId && guestsAllowed(tenant);
}

function gymSummary(tenant) {
    const branding = tenant?.settings?.branding || {};
    const logoFile = branding.logoKey ? path.basename(String(branding.logoKey).split("\\").join("/")) : null;
    return {
        name: branding.displayName || tenant?.name || "",
        slug: tenant?.slug || "",
        // Gym logos are served publicly from /uploads/logo-* (same as the staff sidebar).
        logoUrl: logoFile ? `/uploads/${encodeURIComponent(logoFile)}` : null,
        palette: branding.palette || null,
        timezone: tenant?.settings?.locale?.timezone || "Africa/Cairo",
    };
}

/** Find the gym for a slug, following renamed slugs so old usernames keep working. */
async function findTenantBySlug(slug, { withEntitlement = false } = {}) {
    const lookup = (filter) => {
        const query = Tenant.findOne(filter).select(PORTAL_TENANT_FIELDS);
        return withEntitlement ? populateEntitlement(query) : query;
    };
    return runAsPlatform(async () => {
        const current = await lookup({ slug });
        if (current) return current;
        return lookup({ "slugHistory.slug": slug });
    }, { reason: "member_portal_login_tenant_lookup" });
}

function loginFailed(res, username) {
    const fail = recordLoginFailure(lockKey(username));
    if (fail.lockedUntil) {
        const retryAfter = Math.max(1, Math.ceil((fail.lockedUntil - Date.now()) / 1000));
        return res.status(429).json({
            code: "AUTH_ACCOUNT_LOCKED",
            message: "Too many failed attempts. Try again later.",
            retryAfter,
        });
    }
    return res.status(401).json(INVALID_LOGIN);
}

// ── Member: auth ──────────────────────────────────────────────────────────────

const login = async (req, res) => {
    try {
        if (!process.env.JWT_SECRET) {
            return res.status(500).json({ message: "Server misconfigured: JWT_SECRET is missing" });
        }

        const password = req.body?.password;
        const parsed = parsePortalUsername(req.body?.username);
        if (!parsed || typeof password !== "string" || !password) {
            return res.status(400).json({
                code: "VALIDATION_ERROR",
                message: "Enter your username (like gym.1024 or gym.g512) and password",
            });
        }

        const lock = getLockState(lockKey(parsed.username));
        if (lock.locked) {
            const retryAfter = Math.max(1, Math.ceil((lock.lockedUntil - Date.now()) / 1000));
            return res.status(429).json({
                code: "AUTH_ACCOUNT_LOCKED",
                message: "Too many failed attempts. Try again later.",
                retryAfter,
            });
        }

        const mobile = isMobileClient(req);
        const tenant = await findTenantBySlug(parsed.slug, { withEntitlement: true });
        if (!tenant) return loginFailed(res, parsed.username);

        const tenantId = String(tenant._id);
        const tenantSlug = tenant.slug || null;

        const found = await runWithTenant({ tenantId, tenantSlug }, async () => {
            // Guest usernames ("slug.g512") look up by systemId and keep working
            // after the guest subscribes; member usernames look up by memberId.
            const filter = parsed.kind === "guest"
                ? { systemId: parsed.systemId }
                : { memberId: parsed.memberId };
            const member = await Member.findOne(filter)
                .select("_id name memberId systemId status isMember");
            if (!member) return null;
            const account = await MemberPortalAccount.findOne({ member: member._id });
            return account ? { member, account } : null;
        });

        if (!found || found.account.disabled) return loginFailed(res, parsed.username);

        const { match } = await verifyPassword(password, found.account.passwordHash, {
            userId: `member:${found.member._id}`,
        });
        if (!match) return loginFailed(res, parsed.username);

        // Only after the password is right, so this does not reveal which gyms exist.
        const denied = tenantLoginDeniedPayload(tenant);
        if (denied) {
            return res.status(denied.status).json({
                code: denied.code,
                message: denied.message,
                details: denied.details,
            });
        }

        // A guest who is still a guest needs the gym to allow guest sign-in.
        const viewer = isFullMember(found.member) ? "member" : "guest";
        if (viewer === "guest" && !guestsAllowed(tenant)) {
            return loginFailed(res, parsed.username);
        }

        // The mobile app is a per-gym entitlement; the web portal stays open either way.
        if (mobile && !tenantAllowsMobileApp(tenant)) {
            return res.status(MOBILE_APP_DENIED.status).json({
                code: MOBILE_APP_DENIED.code,
                message: MOBILE_APP_DENIED.message,
            });
        }

        clearLoginFailures(lockKey(parsed.username));

        // .exec() so the query runs inside the tenant context, not when awaited outside it.
        await runWithTenant({ tenantId, tenantSlug }, () =>
            MemberPortalAccount.updateOne(
                { _id: found.account._id },
                { $set: { lastLoginAt: new Date() } }
            ).exec()
        );

        const token = signMemberToken(found.account, found.member, tenant);
        const crossSite = isCrossSiteAuthRequest(req);
        // Native apps keep the bearer token themselves; cookies are for browsers.
        if (!mobile) setMemberAuthCookie(res, token, { crossSite });

        const body = {
            message: "Login successful",
            member: {
                id: String(found.member._id),
                name: found.member.name,
                memberId: found.member.memberId ?? null,
                systemId: found.member.systemId ?? null,
                username: portalUsernameFor(tenantSlug, found.member),
                viewer,
            },
            gym: gymSummary(tenant),
            appConfig: resolveMemberAppConfig(tenant, { viewer }),
            mustChangePassword: Boolean(found.account.mustChangePassword),
        };
        if (crossSite || mobile) body.token = token;
        return res.json(body);
    } catch (error) {
        logger.auth("error", "Member portal login error", { error: error.message });
        return res.status(500).json({ message: "Server error" });
    }
};

const logout = async (req, res) => {
    clearMemberAuthCookie(res, { crossSite: isCrossSiteAuthRequest(req) });
    res.json({ message: "Signed out" });
};

const changePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (typeof currentPassword !== "string" || !currentPassword) {
            return res.status(400).json({ code: "VALIDATION_ERROR", message: "Current password is required" });
        }
        const strength = validateMemberPassword(newPassword);
        if (!strength.valid) {
            return res.status(400).json({ code: "VALIDATION_ERROR", message: strength.message });
        }
        if (newPassword === currentPassword) {
            return res.status(400).json({ code: "VALIDATION_ERROR", message: "Choose a password different from the current one" });
        }

        const account = await MemberPortalAccount.findById(req.memberAuth.accountId);
        if (!account) return res.status(401).json({ message: "Please sign in again." });

        const { match } = await verifyPassword(currentPassword, account.passwordHash, {
            userId: `member:${req.memberAuth.memberId}`,
        });
        if (!match) {
            return res.status(400).json({ code: "AUTH_INVALID_CREDENTIALS", message: "Current password is wrong" });
        }

        account.passwordHash = await hashPassword(newPassword);
        account.tokenVersion = (Number(account.tokenVersion) || 0) + 1;
        account.mustChangePassword = false;
        account.passwordChangedAt = new Date();
        await account.save();

        // Old sessions on other devices stop working; keep this one signed in.
        const token = signMemberToken(account, { _id: req.memberAuth.memberId }, req.tenant);
        const crossSite = isCrossSiteAuthRequest(req);
        const mobile = isMobileClient(req);
        if (!mobile) setMemberAuthCookie(res, token, { crossSite });

        const body = { message: "Password changed" };
        if (crossSite || mobile) body.token = token;
        return res.json(body);
    } catch (error) {
        logger.auth("error", "Member portal password change error", { error: error.message });
        return res.status(500).json({ message: "Server error" });
    }
};

/**
 * POST /member-portal/account/delete { password }
 * The member deletes their own app account (App Store / Play account-deletion rule).
 * Removes the login, the phones registered for push, their News and watch data, and ends every session.
 * The member record, subscriptions and payments are the gym's records and stay;
 * staff can issue a new login later if the member asks.
 */
const deleteAccount = async (req, res) => {
    try {
        const password = req.body?.password;
        if (typeof password !== "string" || !password) {
            return res.status(400).json({ code: "VALIDATION_ERROR", message: "Enter your password to delete your account" });
        }

        const account = await MemberPortalAccount.findById(req.memberAuth.accountId);
        if (!account) return res.status(401).json({ message: "Please sign in again." });

        const { match } = await verifyPassword(password, account.passwordHash, {
            userId: `member:${req.memberAuth.memberId}`,
        });
        if (!match) {
            return res.status(400).json({ code: "AUTH_INVALID_CREDENTIALS", message: "Password is wrong" });
        }

        await MemberDevice.deleteMany({ member: account.member });
        await DailyHealth.deleteMany({ memberId: account.member });
        await MemberPortalAccount.deleteOne({ _id: account._id });
        // After the login: without one, no new News is kept.
        await MemberNews.deleteMany({ member: account.member });
        // Their own picture goes with the account; the gym's check-in picture stays.
        await removePhoto({ model: Member, filter: { _id: account.member }, field: "appPhoto", tenantId: req.memberAuth.tenantId })
            .catch((error) => logger.error("member_portal", "App photo not removed on account delete", { error: error.message }));

        logger.auth("info", "Member deleted their app account", {
            memberId: String(account.member),
            tenantSlug: req.memberAuth.tenantSlug,
        });

        clearMemberAuthCookie(res, { crossSite: isCrossSiteAuthRequest(req) });
        return res.json({ message: "Account deleted" });
    } catch (error) {
        logger.auth("error", "Member account deletion error", { error: error.message });
        return res.status(500).json({ message: "Server error" });
    }
};

// ── Member: data ──────────────────────────────────────────────────────────────

function subscriptionState(sub, now) {
    if (sub.transferredTo) return "transferred";
    if (Number(sub.refundAmount) > 0 || sub.refunded) return "refunded";
    if (sub.cancelled || sub.subscriptionStatus === "cancelled") return "cancelled";
    // reviewStatus is the accountant's internal contract check. The package works
    // while under review (check-in ignores it) and a denial refunds it, so members
    // never see it.
    if (sub.subscriptionStatus === "completed") return "completed";
    const start = sub.startDate ? new Date(sub.startDate) : null;
    const end = sub.endDate ? new Date(sub.endDate) : null;
    if (end && end <= now) return "expired";
    if (start && start > now) return "upcoming";
    if (isSessionPackage(sub) && subscriptionSessionsLeft(sub) <= 0) return "used_up";
    if (isClosedSubscription(sub)) return "closed";
    return "active";
}

function formatSubscription(sub, now, splitNames = new Map()) {
    const pkg = resolveSubscriptionPackage(sub) || {};
    const sessionBased = isSessionPackage(sub);
    return {
        id: String(sub._id),
        subscriptionId: sub.subscriptionId ?? null,
        packageName: pkg.name || "Package",
        accessType: pkg.accessType || null,
        startDate: sub.startDate || null,
        endDate: sub.endDate || null,
        status: subscriptionState(sub, now),
        sessionLimit: sessionBased ? subscriptionSessionLimit(sub) : null,
        sessionsUsed: sessionBased ? Number(sub.sessionsUsed) || 0 : null,
        sessionsLeft: sessionBased ? subscriptionSessionsLeft(sub) : null,
        sessionCredits: Number(pkg.sessionCredits) || 0,
        sessionCreditsUsed: Number(sub.sessionCreditsUsed) || 0,
        sessionSplit: sessionSplitView(sub, splitNames),
        freezeLimitDays: Number(pkg.freezeLimitDays) || 0,
        invitationLimit: Number(pkg.invitationLimit) || 0,
    };
}

function openFreeze(member, now) {
    const list = Array.isArray(member.freeze) ? member.freeze : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
        const f = list[i];
        const start = f?.startDate ? new Date(f.startDate) : null;
        const end = f?.endDate ? new Date(f.endDate) : null;
        if (start && start <= now && (!end || end > now)) {
            return { startDate: f.startDate, endDate: f.endDate || null };
        }
    }
    return null;
}

const getMe = async (req, res) => {
    try {
        const member = await Member.findById(req.memberAuth.memberId)
            .select("name memberId systemId barcode phones gender birthdate status isMember subscriptions freeze freezeDaysUsed invitationsUsed isBlocked restrictionType suspendedUntil PT_sessions used_PT_sessions PT_sessions_expDate current_couch appPhoto")
            .populate("subscriptions.package", "name accessType sessionLimit sessionCredits freezeLimitDays invitationLimit")
            .populate("subscriptions.locationId", "name")
            .populate("current_couch", "name");
        if (!member) return res.status(404).json({ message: "Member not found" });

        const now = new Date();
        const splitNames = await allocationNames(member.subscriptions || [], Session, SessionCategory);
        const subscriptions = (member.subscriptions || [])
            .map((sub) => formatSubscription(sub, now, splitNames))
            .reverse();
        const current = subscriptions.find((s) => s.status === "active")
            || subscriptions.find((s) => s.status === "upcoming")
            || null;

        const ptTotal = Number(member.PT_sessions) || 0;
        const ptUsed = Number(member.used_PT_sessions) || 0;

        return res.json({
            member: {
                id: String(member._id),
                name: member.name,
                memberId: member.memberId ?? null,
                systemId: member.systemId ?? null,
                username: portalUsernameFor(req.memberAuth.tenantSlug, member),
                photoUrl: await appPhotoUrl(req.memberAuth.tenantId, member.appPhoto),
                viewer: req.memberAuth.viewer,
                // Same value reception scans for check-in. Guests have none yet.
                checkInCode: req.memberAuth.viewer === "member" && member.memberId != null
                    ? String(member.memberId)
                    : null,
                barcode: member.barcode || null,
                phone: member.phones || null,
                gender: member.gender || null,
                birthdate: member.birthdate || null,
                status: member.status,
                branch: (member.subscriptions || []).slice().reverse().find((s) => s?.locationId?.name)?.locationId?.name || null,
                coach: member.current_couch?.name || null,
                blocked: Boolean(member.isBlocked),
                suspendedUntil: member.restrictionType === "suspend" ? member.suspendedUntil || null : null,
                freeze: openFreeze(member, now),
                freezeDaysUsed: Number(member.freezeDaysUsed) || 0,
                invitationsUsed: Number(member.invitationsUsed) || 0,
                pt: ptTotal > ptUsed && !(member.PT_sessions_expDate && new Date(member.PT_sessions_expDate) < now)
                    ? {
                        total: ptTotal,
                        used: ptUsed,
                        left: Math.max(0, ptTotal - ptUsed),
                        expiresAt: member.PT_sessions_expDate || null,
                    }
                    : null,
            },
            currentSubscription: current,
            subscriptions,
            gym: gymSummary(req.tenant),
            appConfig: req.memberAppConfig,
            mustChangePassword: req.memberAuth.mustChangePassword,
        });
    } catch (error) {
        logger.error("member_portal", "getMe failed", { error: error.message });
        return res.status(500).json({ message: "Server error" });
    }
};

const APP_PHOTO_URL_SECONDS = 24 * 60 * 60;

/** A day-long signed link to the member's own picture (the app has no staff cookie for /uploads). */
async function appPhotoUrl(tenantId, key) {
    if (!key) return null;
    try {
        return await storageService.getSignedUrl(String(tenantId), key, APP_PHOTO_URL_SECONDS);
    } catch (error) {
        logger.error("member_portal", "Could not sign app photo", { error: error.message });
        return null;
    }
}

/** POST /member-portal/me/photo, DELETE /member-portal/me/photo: the picture the member sets for themselves. */
async function appPhoto(req, res, action) {
    const { memberId, tenantId } = req.memberAuth;
    const args = { model: Member, filter: { _id: memberId }, field: "appPhoto", tenantId };
    try {
        const key = action === "update" ? await replacePhoto({ ...args, file: req.file }) : (await removePhoto(args), null);
        return res.json({ photoUrl: await appPhotoUrl(tenantId, key) });
    } catch (error) {
        const status = Number(error.statusCode) || 500;
        if (status === 500) logger.error("member_portal", "App photo failed", { error: error.message });
        return res.status(status).json({ message: status === 500 ? "Could not save the picture. Try again." : error.message });
    }
}

const uploadAppPhoto = (req, res) => appPhoto(req, res, "update");
const deleteAppPhoto = (req, res) => appPhoto(req, res, "remove");

/** GET /member-portal/config: what this gym's app shows this viewer (modules, payment modes). */
const getConfig = async (req, res) => {
    return res.json({ appConfig: req.memberAppConfig, gym: gymSummary(req.tenant) });
};

function checkInKind(entry) {
    if (entry.sessionId) return "session";
    if (/\bPT\b/.test(String(entry.text || ""))) return "pt";
    return "gym";
}

const getAttendance = async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const skip = (page - 1) * limit;
        // The year's classes and the class coaches are only for the app's share pictures.
        const pictures = req.memberAppConfig?.modules?.pictures === true;

        const [row] = await Member.aggregate([
            { $match: { _id: new mongoose.Types.ObjectId(req.memberAuth.memberId) } },
            {
                $project: {
                    checkins: {
                        $filter: {
                            input: { $ifNull: ["$userlog", []] },
                            as: "l",
                            cond: { $eq: ["$$l.type", "check-in"] },
                        },
                    },
                },
            },
            {
                $project: {
                    total: { $size: "$checkins" },
                    items: { $slice: [{ $reverseArray: "$checkins" }, skip, limit] },
                    // Only the first page carries the year's classes.
                    ...(pictures && page === 1 ? { classes: { $map: {
                        input: { $filter: { input: "$checkins", as: "c", cond: { $ne: [{ $ifNull: ["$$c.sessionId", null] }, null] } } },
                        as: "c",
                        in: { sessionId: "$$c.sessionId", sessionName: "$$c.sessionName", createdAt: "$$c.createdAt" },
                    } } } : {}),
                },
            },
        ]);

        const items = row?.items || [];
        const locationIds = [...new Set(items.map((i) => i.locationId).filter(Boolean).map(String))];
        const [locations, coaches] = await Promise.all([
            locationIds.length ? Location.find({ _id: { $in: locationIds } }).select("name").lean() : [],
            slotCoachNames(pictures ? [...new Set(items.map((i) => i.slotId).filter(Boolean).map(String))] : []),
        ]);
        const locationName = new Map(locations.map((l) => [String(l._id), l.name]));

        return res.json({
            ...(pictures && page === 1
                ? { topClasses: topClasses(row?.classes || [], { today: todayKey(req.tenant, new Date()), timeZone: tenantTimeZone(req.tenant) }) }
                : {}),
            items: items.map((entry) => ({
                id: String(entry._id),
                at: entry.createdAt || null,
                kind: checkInKind(entry),
                sessionName: entry.sessionName || null,
                coachName: coaches.get(String(entry.slotId)) || null,
                packageName: entry.packageName || null,
                branch: entry.locationId ? locationName.get(String(entry.locationId)) || null : null,
            })),
            page,
            limit,
            total: row?.total || 0,
        });
    } catch (error) {
        logger.error("member_portal", "getAttendance failed", { error: error.message });
        return res.status(500).json({ message: "Server error" });
    }
};

// ── Staff: give a member portal access ───────────────────────────────────────

const getPortalAccessStatus = async (req, res, next) => {
    try {
        const member = await findMemberByIdentifier(req.params.memberId);
        if (!member) return res.status(404).json({ message: "Member not found" });

        const account = await MemberPortalAccount.findOne({ member: member._id })
            .select("issuedAt lastSentAt lastLoginAt passwordChangedAt mustChangePassword disabled")
            .lean();
        const guest = !isFullMember(member);
        return res.json({
            eligible: canHavePortal(member, req.tenant),
            guest,
            guestsAllowed: guestsAllowed(req.tenant),
            username: portalUsernameFor(req.user?.tenantSlug || req.tenant?.slug, member),
            hasAccess: Boolean(account && !account.disabled),
            issuedAt: account?.issuedAt || null,
            lastSentAt: account?.lastSentAt || null,
            lastLoginAt: account?.lastLoginAt || null,
            passwordChangedAt: account?.passwordChangedAt || null,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Generate a new portal password for the member and send it on WhatsApp from
 * the staff member's own session. Any older password and portal sessions stop
 * working. When WhatsApp cannot send, the message is returned so staff can send
 * it by hand; the password is never stored in readable form.
 */
const issuePortalAccess = async (req, res, next) => {
    try {
        const member = await findMemberByIdentifier(req.params.memberId);
        if (!member) return res.status(404).json({ message: "Member not found" });
        if (!canHavePortal(member, req.tenant)) {
            return res.status(400).json({
                code: "MEMBER_PORTAL_NOT_ELIGIBLE",
                message: isFullMember(member)
                    ? "This member cannot get an account."
                    : "Guest accounts are off. Turn them on in Settings → Member App, or subscribe the guest first.",
            });
        }

        const tenantSlug = req.user?.tenantSlug || req.tenant?.slug;
        const username = portalUsernameFor(tenantSlug, member);
        if (!username) {
            return res.status(400).json({ message: "This gym has no username prefix yet." });
        }

        const password = generatePortalPassword();
        const now = new Date();
        const passwordHash = await hashPassword(password);

        const existing = await MemberPortalAccount.findOne({ member: member._id });
        const account = existing || new MemberPortalAccount({ member: member._id });
        account.passwordHash = passwordHash;
        account.tokenVersion = existing ? (Number(existing.tokenVersion) || 0) + 1 : 0;
        account.mustChangePassword = true;
        account.disabled = false;
        account.issuedAt = now;
        account.issuedBy = req.user.id;
        await account.save();

        const gymName = req.tenant?.settings?.branding?.displayName || req.tenant?.name || "";
        const text = portalAccessMessage({
            memberName: member.name,
            gymName,
            username,
            password,
            loginUrl: memberLoginUrl(username),
            guest: !isFullMember(member),
        });

        const wantSend = req.body?.send !== false;
        let sent = false;
        let sendError = null;
        if (wantSend && member.phones) {
            try {
                await assertMonthlyAllowance(req);
                await assertDailySessionAllowance(req);
                await sendText({ tenantId: req.user.tenantId, userId: req.user.id, phone: member.phones, text });
                incrementCachedAllowance(req.user.tenantId, req.user.id);
                invalidateTenantCache(req.user.tenantId, "tenant");
                sent = true;
                account.lastSentAt = new Date();
                await account.save();
            } catch (error) {
                sendError = error?.message || "Could not send on WhatsApp";
            }
        }

        if (!Array.isArray(member.userlog)) member.userlog = [];
        member.userlog.push({
            type: "other",
            text: sent
                ? `Member account login sent via WhatsApp to ${member.phones}`
                : "Member account password generated",
            createdBy: req.user.id,
        });
        await member.save();

        await writeAudit({
            action: existing ? "member_portal_password_reset" : "member_portal_access_created",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: String(member._id),
            meta: { memberName: member.name, username, sentOnWhatsApp: sent },
            req,
        });

        return res.status(existing ? 200 : 201).json({
            username,
            sent,
            sendError,
            issuedAt: now,
            lastSentAt: sent ? account.lastSentAt : existing?.lastSentAt || null,
            // Only when WhatsApp did not send, so staff can pass it on by hand.
            message: sent ? null : text,
            phone: sent ? null : member.phones || null,
        });
    } catch (error) {
        next(error);
    }
};

const revokePortalAccess = async (req, res, next) => {
    try {
        const member = await findMemberByIdentifier(req.params.memberId);
        if (!member) return res.status(404).json({ message: "Member not found" });
        const account = await MemberPortalAccount.findOne({ member: member._id });
        if (!account) return res.json({ message: "No member account" });
        account.disabled = true;
        account.tokenVersion = (Number(account.tokenVersion) || 0) + 1;
        await account.save();
        await writeAudit({
            action: "member_portal_access_revoked",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: String(member._id),
            meta: { memberName: member.name },
            req,
        });
        return res.json({ message: "Member account turned off" });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    login,
    logout,
    changePassword,
    deleteAccount,
    getMe,
    getAttendance,
    getConfig,
    uploadAppPhoto,
    deleteAppPhoto,
    getPortalAccessStatus,
    issuePortalAccess,
    revokePortalAccess,
    // Exported for unit tests
    subscriptionState,
    canHavePortal,
};
