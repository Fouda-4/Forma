const fs = require("fs");
const path = require("path");
const storageService = require("../services/storageService");
const Member = require("../models/Member");
const Package = require("../models/Package");
const User = require("../models/User");
const ProfileView = require("../models/ProfileView");
const { hasAccess, hasExplicitGrant, requiresTaskApproval, isTaskAssignmentSource } = require("../utils/accessControl");
const { createTaskAssignmentRequest } = require("../services/taskAssignmentService");
const { attachCurrentPackage, cairoDayBounds, dayKey, addLocalDays, CAIRO_ZONE } = require("../utils/revenueUtils");
const {
    attachPackageCheckInToSlot,
    packageNameFromSubscriptions,
    isPackageSessionLog,
} = require("../utils/sessionSlotAttendance");
const { findMemberByIdentifier, buildMemberFilter } = require("../utils/memberLookup");
const { userCanAccessLocation } = require("../utils/locationScope");
const { calcEndDate } = require("../utils/packageDuration");

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CHECKIN_BOARD_DAYS = 31;

/** Parse YYYY-MM-DD query values; invalid/empty → null. */
function parseDayKey(value) {
    if (!value) return null;
    const key = String(value).trim();
    return DATE_KEY_RE.test(key) ? key : null;
}

/**
 * Resolve the check-in board window from optional from/to query params.
 * Defaults to today (Cairo). Swaps reversed ranges, caps at today, limits span.
 */
function resolveCheckInBoardWindow(query = {}) {
    const today = dayKey(new Date());
    let from = parseDayKey(query.from) || today;
    let to = parseDayKey(query.to) || from;
    if (from > to) {
        const swap = from;
        from = to;
        to = swap;
    }
    if (to > today) to = today;
    if (from > to) from = to;
    const earliest = addLocalDays(to, -(MAX_CHECKIN_BOARD_DAYS - 1));
    if (from < earliest) from = earliest;
    return cairoDayBounds(from, to);
}

/**
 * Load member by id/systemId/memberId. Members are gym-wide (not tied to a branch),
 * so any staff branch may open them. Returns { member } or { error: { status, message } }.
 */
async function findScopedMember(req, identifier) {
    const member = await findMemberByIdentifier(identifier);
    if (!member) {
        return { error: { status: 404, message: "Member not found" } };
    }
    return { member };
}

function sendMemberScopeError(res, error) {
    return res.status(error.status || 500).json({
        code: error.code,
        message: error.message || "Member not found",
    });
}
const { notifyMemberAssigned, notifyTaskAssigned } = require("../utils/notificationService");
const {
    clearRestrictionFields,
    maybeClearExpiredSuspension,
    sendCheckInDenied,
    isTimedSuspension,
} = require("../utils/memberRestriction");
const Task = require("../models/Task");
const { parsePagination, buildPagination } = require("../utils/pagination");
const { buildMemberListFilter, statsFilterFromListFilter, getMemberStatusStats, numericId } = require("../utils/memberFilters");
const { escapeRegex } = require("../utils/username");
const { isAssignedToRep, redactMemberForViewer } = require("../utils/memberPrivacy");
const { assertAllowedUpload, assertAllowedImage } = require("../utils/fileMagic");
const { writeAudit } = require("../utils/audit");
const sequence = require("../utils/sequence");
const {
    applyManualMemberId,
    isManualMemberIdError,
    manualMemberIdErrorPayload,
} = require("../utils/manualMemberId");
const { normalizePhone, assertPhoneAvailable, findPhoneConflict, replyIfConflict } = require("../utils/identityUniqueness");
const { startMemberImport, getMemberImport } = require("../services/memberImportRunner");
const { remainingCapacity, planLimitPayload } = require("../services/planLimitService");
const { SALES_ASSIGNEE_ROLES, resolveSalesAssignee, ensureSalesManagerAssignments } = require("../utils/salesAssignment");
const { resolveCoachAssignee, ensureHeadCoachAssignments } = require("../utils/coachAssignment");
const { sanitizePlainText } = require("../utils/sanitizeText");
const {
    isEffectivelyShared,
    resolveSharedMemberCount,
    normalizeSharePartnersPayload,
    resolveSharedSaleEndDate,
    assertSharedFeatureOrThrow,
    resolveSharePartners,
    enrollSharedOnMembers,
    burnSharedSubscriptionSession,
    burnSharedSessionCredit,
    debitSharedFreezeDays,
    debitSharedInvitation,
    closeSharedGroupWithPartner,
    assertTransferAllowedForSubscription,
} = require("../utils/sharedPackageUtils");
const {
    validateNoOverlappingSubscription,
    resolveNextPackageStart,
    closeRefundedSubscription,
    settleMembershipAfterPackageClose,
    findActiveSubscription,
    findActiveSubscriptions,
    currentPackageSubscription,
    latestOpenSubscription,
    isClosedSubscription,
    getReviewStatus,
    isUnderReview,
    isForfeitedCancellation,
    isTransferredAway,
    isSessionPackage,
    subscriptionSessionLimit,
    subscriptionSessionsLeft,
    lazyExpireSubscription,
} = require("../utils/subscriptionUtils");
const {
    normalizeCheckInType,
    isMembershipCheckInType,
    checkInOptions,
    checkInChoiceKeys,
    ptSessionsLeft,
    COACH_ROLES,
    CHECK_IN_TYPES,
} = require("../utils/checkInOptions");
const {
    includesOpenGym,
    packageOpensSession,
    hasSessionCreditQuota,
    burnSessionCredit,
    sessionCreditsLeft,
    sessionCreditLimit,
    UNLIMITED_SESSION_CREDITS,
    classAccessTerms,
} = require("../utils/sessionPackageUtils");
const { tenantAllowsSessions } = require("../utils/tenantTypeBehavior");
const { qrCheckInBlocked } = require("../utils/checkInMode");
const { endFreezeOnCheckIn, resumeFrozenMember } = require("../utils/classCheckIn");
const { applyMemberFreeze, FreezeError } = require("../utils/memberFreeze");
const { fulfilPackageOrder } = require("../services/memberApp/orders");
const { addSubscriptionToMember } = require("../services/memberApp/enrolPackage");
const {
    subscriptionUsableAtLocation,
    subscriptionUsableAtLocationMongoCond,
} = require("../utils/packageLocationEligibility");

const PACKAGE_NOT_VALID_AT_BRANCH = {
    code: "PACKAGE_NOT_VALID_AT_BRANCH",
    message: "Cannot check in — this member's package can't be used at this branch",
};
const Tenant = require("../models/Tenant");
const Session = require("../models/Session");
const SessionSlot = require("../models/SessionSlot");
const DropIn = require("../models/DropIn");
const { setPackageTransferFee } = require("../utils/packageTransferFee");
const { buildPackageSnapshot, resolveSubscriptionPackage } = require("../utils/packageSnapshot");
const { normalizePromotions, promotionsDiffer } = require("../utils/packagePromotions");
const {
    fulfillPackagePromotions,
    enrichPromotionNames,
    assertPromotionRefsValid,
} = require("../utils/packagePromotionFulfillment");
const { generateBarcode } = require("../utils/barcodeHelper");
const { publishLive } = require("../utils/liveEvents");
const logger = require("../utils/logger");
const mongoose = require("mongoose");

async function tenantSessionsEnabled(req) {
    return tenantAllowsSessions(req.user.tenantId);
}

function findActiveSessionSubscription(subscriptions, sessionId, categoryId = null, now = new Date()) {
    const list = subscriptions || [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
        const sub = list[i];
        if (!sub) continue;
        if (isClosedSubscription(sub)) continue;
        if (!sub.startDate || !sub.endDate) continue;
        if (new Date(sub.startDate) > now || new Date(sub.endDate) <= now) continue;
        if (!packageOpensSession(sub, sessionId, categoryId)) continue;
        if (!hasSessionCreditQuota(sub)) continue;
        return sub;
    }
    return null;
}

function findActiveSubscriptionsOpenGym(subscriptions, now = new Date()) {
    const list = findActiveSubscriptions(subscriptions, now);
    for (let i = list.length - 1; i >= 0; i -= 1) {
        if (includesOpenGym(list[i])) return list[i];
    }
    return null;
}

async function recordSessionAttendance(req, res, { query, deskLoc, now }) {
    const memberDoc = await findMember(req.params.memberId);
    if (!memberDoc) {
        return res.status(404).json({ message: "Member not found" });
    }
    const member = memberDoc;

    await maybeClearExpiredSuspension(member);
    if (sendCheckInDenied(res, member)) return;

    if (resumeFrozenMember(member, req.user.id, now, "session check-in").expired) {
        await member.save();
        return res.status(400).json({ message: "Cannot check in — this member has an expired package" });
    }

    for (const sub of member.subscriptions || []) {
        lazyExpireSubscription(sub, now);
    }

    const sessionId = String(req.body?.sessionId || "").trim();
    if (!sessionId || !mongoose.Types.ObjectId.isValid(sessionId)) {
        const { activeSessionPackageOptions } = require("../utils/checkInOptions");
        const { expandSessionPackageOptions } = require("../utils/sessionPackageUtils");
        const sessionPackages = await expandSessionPackageOptions(
            activeSessionPackageOptions(member, now, deskLoc.locationId),
            Session
        );
        return res.status(400).json({
            code: "SESSION_ID_REQUIRED",
            message: "Select a session for this check-in",
            sessionPackages,
        });
    }

    const cls = await Session.findOne({ _id: sessionId, isActive: true })
        .select("_id name categoryId")
        .lean();
    if (!cls) {
        return res.status(404).json({ message: "Session not found" });
    }

    const currentSub = findActiveSessionSubscription(
        (member.subscriptions || []).filter((sub) => subscriptionUsableAtLocation(sub, deskLoc.locationId)),
        sessionId,
        cls.categoryId || null,
        now
    );
    if (!currentSub) {
        if (findActiveSessionSubscription(member.subscriptions, sessionId, cls.categoryId || null, now)) {
            return res.status(400).json(PACKAGE_NOT_VALID_AT_BRANCH);
        }
        return res.status(400).json({
            message: "Cannot check in — this member has no active package that opens this session",
        });
    }

    const freezeOutcome = endFreezeOnCheckIn(member, currentSub, req.user.id, now);
    if (freezeOutcome.expired) {
        await member.save();
        return res.status(400).json({ message: "Cannot check in — this member has an expired package" });
    }

    const sharedSessionBurn = await burnSharedSessionCredit(member, currentSub);
    const burn = sharedSessionBurn.handled
        ? sharedSessionBurn
        : burnSessionCredit(currentSub);
    if (!burn.ok) {
        return res.status(400).json({ message: burn.message });
    }

    const pkgName = currentSub?.packageSnapshot?.name
        || (currentSub?.package && typeof currentSub.package === "object" ? currentSub.package.name : null)
        || null;
    const left = sessionCreditsLeft(currentSub);
    const limit = sessionCreditLimit(currentSub);

    let timeZone = CAIRO_ZONE;
    try {
        const tenant = await Tenant.findById(req.user.tenantId).select("settings.locale.timezone").lean();
        if (tenant?.settings?.locale?.timezone) timeZone = tenant.settings.locale.timezone;
    } catch (_) { /* keep Cairo default */ }

    // Keep the scheduled-session roster in sync so session attendance shows package check-ins.
    let attachedSlot = null;
    try {
        attachedSlot = await attachPackageCheckInToSlot({
            sessionId: cls._id,
            locationId: deskLoc.locationId || null,
            member,
            packageName: pkgName || "",
            subscriptionId: currentSub?._id || null,
            slotId: req.body?.slotId || null,
            now,
            timeZone,
        });
    } catch (attachErr) {
        logger.warn("members", "Session slot roster was not updated after package check-in", {
            message: attachErr.message,
            sessionId: String(cls._id),
            memberId: String(member._id),
        });
    }

    const entry = {
        _id: new mongoose.Types.ObjectId(),
        type: "check-in",
        text: `Member checked in · session · ${cls.name}`,
        createdBy: req.user.id,
        createdAt: now,
        locationId: deskLoc.locationId || attachedSlot?.locationId || null,
        sessionId: cls._id,
        sessionName: cls.name,
        packageName: pkgName || "",
        subscriptionId: currentSub?._id || null,
        slotId: attachedSlot?._id || null,
    };
    member.userlog.push(entry);
    if (typeof member.markModified === "function") member.markModified("subscriptions");
    await member.save();

    const savedEntry = member.userlog[member.userlog.length - 1];

    publishLive(req.user.tenantId, {
        type: "check-in",
        message: `${member.name} checked in · ${cls.name}${pkgName ? ` · ${pkgName}` : ""}`,
        checkInId: savedEntry._id,
        systemId: member.systemId,
        memberName: member.name,
        status: member.status,
        packageName: pkgName,
    });
    return res.status(201).json({
        message: "Session check-in recorded",
        checkInType: "session",
        sessionId: cls._id,
        sessionName: cls.name,
        checkIn: savedEntry,
        status: member.status,
        ...(limit < UNLIMITED_SESSION_CREDITS ? {
            sessionCreditsLeft: left,
            sessionCredits: limit,
            subscriptionStatus: currentSub.subscriptionStatus,
        } : {}),
    });
}

// ─── Helper: purchased terms of the package that covers right now ─────────────
const getCurrentPackage = (member) => {
    const current = currentPackageSubscription(member?.subscriptions);
    if (!current) return null;
    return resolveSubscriptionPackage(current);
};

function finiteNumber(value) {
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : null;
}

/** After the latest sale is voided, keep a package that still covers today. */
function settleMembershipAfterPackageRefund(member, now, userId) {
    settleMembershipAfterPackageClose(member, now, userId);
}

const refId = (value) => {
    if (!value) return null;
    const id = value._id || value;
    const text = String(id);
    return mongoose.Types.ObjectId.isValid(text) ? text : null;
};

/**
 * Replace stored ids with the names the member screens render.
 * One user query and one package query, instead of a populate per array.
 * Profile views only need authors on the latest log entries.
 */
const hydrateMemberRefs = async (member, { userlogLimit = null, summary = false } = {}) => {
    if (!member) return member;
    const userIds = new Set();
    const packageIds = new Set();
    const addUser = (value) => {
        const id = refId(value);
        if (id) userIds.add(id);
    };

    addUser(member.assignedSales);
    for (const sub of member.subscriptions || []) {
        const pkg = refId(sub.package);
        if (pkg) packageIds.add(pkg);
    }

    const logs = userlogLimit == null ? [] : (member.userlog || []).slice(-userlogLimit);
    if (!summary) {
        addUser(member.createdBy);
        addUser(member.current_couch);
        for (const sub of member.subscriptions || []) {
            addUser(sub.createdBy);
            addUser(sub.approvedBy);
            addUser(sub.salesManager);
            addUser(sub.cancelledBy);
        }
        for (const note of member.notes || []) addUser(note.createdBy);
        for (const note of member.couch_notes || []) addUser(note.createdBy);
        for (const alert of member.alert || []) addUser(alert.createdBy);
        for (const freeze of member.freeze || []) {
            addUser(freeze.createdBy);
            addUser(freeze.endedBy);
        }
        for (const invite of member.invitations || []) addUser(invite.createdBy);
        for (const pt of member.pt_subscriptions || []) addUser(pt.createdBy);
        for (const log of logs) addUser(log.createdBy);
    }

    const locationIds = new Set();
    for (const sub of member.subscriptions || []) {
        if (sub.locationId) locationIds.add(refId(sub.locationId));
    }
    const [users, packages, locations] = await Promise.all([
        userIds.size ? User.find({ _id: { $in: [...userIds] } }).select("name email role").lean() : [],
        packageIds.size
            ? Package.find({ _id: { $in: [...packageIds] } })
                .select("name duration activityType categoryId price freezeLimitDays invitationLimit renewalDiscountPercent hasException")
                .lean()
            : [],
        locationIds.size
            ? Location.find({ _id: { $in: [...locationIds] } }).select("name").lean()
            : [],
    ]);
    const usersById = new Map(users.map((user) => [String(user._id), user]));
    const packagesById = new Map(packages.map((pkg) => [String(pkg._id), pkg]));
    const fillUser = (value) => usersById.get(refId(value)) || value;

    member.assignedSales = fillUser(member.assignedSales);
    const locationsById = new Map(locations.map((loc) => [String(loc._id), loc]));
    for (const sub of member.subscriptions || []) {
        sub.package = packagesById.get(refId(sub.package)) || sub.package;
        if (sub.locationId) sub.locationId = locationsById.get(refId(sub.locationId)) || sub.locationId;
    }
    if (summary) return member;

    member.createdBy = fillUser(member.createdBy);
    member.current_couch = fillUser(member.current_couch);
    for (const sub of member.subscriptions || []) {
        sub.createdBy = fillUser(sub.createdBy);
        sub.approvedBy = fillUser(sub.approvedBy);
        sub.salesManager = fillUser(sub.salesManager);
        sub.cancelledBy = fillUser(sub.cancelledBy);
    }
    for (const note of member.notes || []) note.createdBy = fillUser(note.createdBy);
    for (const note of member.couch_notes || []) note.createdBy = fillUser(note.createdBy);
    for (const alert of member.alert || []) alert.createdBy = fillUser(alert.createdBy);
    for (const freeze of member.freeze || []) {
        freeze.createdBy = fillUser(freeze.createdBy);
        freeze.endedBy = fillUser(freeze.endedBy);
    }
    for (const invite of member.invitations || []) invite.createdBy = fillUser(invite.createdBy);
    for (const pt of member.pt_subscriptions || []) pt.createdBy = fillUser(pt.createdBy);
    for (const log of logs) log.createdBy = fillUser(log.createdBy);
    return member;
};

// ─── Helper: validate sales assignee ─────────────────────────────────────────
const validateSalesAssignee = async (salesId) => {
    const salesUser = await User.findById(salesId);
    if (!salesUser || !SALES_ASSIGNEE_ROLES.includes(salesUser.role)) {
        return null;
    }
    return salesUser;
};

const validateCoachAssignee = async (CoachId) => {
    const CoachUser = await User.findById(CoachId);
    if (!CoachUser || !["Coach", "Head Coach"].includes(CoachUser.role)) {
        return null;
    }
    return CoachUser;
};

// ─── Helper: generate next systemId (everyone, starts at 100) ────────────────
const generateSystemId = () => sequence.nextSystemId();

// ─── Helper: generate next memberId (subscribers only, starts at 500) ────────
const generateMemberId = () => sequence.nextMemberId();

// ─── Helper: generate next subscriptionId (global counter, starts at 100) ────
const generateSubscriptionId = () => sequence.nextSubscriptionId();

// ─── Helper: calculate subscription end date ─────────────────────────────────
// ─── Helper: find by systemId, memberId, or MongoDB _id ──────────────────────
const findMember = async (id, req = null) => {
    const query = buildMemberFilter(id);
    if (!query) return null;
    const member = await Member.findOne(query).populate("subscriptions.package");
    return member;
};

// ─── 1. Add Person (guest or member) ─────────────────────────────────────────
const Location = require("../models/Location");

const { resolveSaleLocation } = require("../utils/saleLocation");

/** Sale branch (see utils/saleLocation): explicit, navbar scope, only branch, or must pick. */
function resolveSaleLocationId(req, explicitLocationId) {
    return resolveSaleLocation(req, explicitLocationId);
}

function existingMemberConflictPayload(memberDoc) {
    return {
        systemId: memberDoc.systemId,
        name: memberDoc.name,
    };
}

const createMember = async (req, res) => {
    try {
        const {
            name, phones,
            gender, birthdate, source,
            packageId, assignedSales, coachId,
            systemId: manualSystemId,
        } = req.body;
        const hasManualSystemId = Number.isInteger(manualSystemId);

        const conflict = await findPhoneConflict(phones, {
            for: "member",
            tenantId: req.user.tenantId,
        });
        // Staff User phones elsewhere (or here) do not block member create.
        if (conflict.kind === "member") {
            // Same-tenant only — cross-tenant member phones are allowed as independent records.
            // Members are gym-wide: one record serves every branch.
            return res.status(409).json({
                code: "MEMBER_EXISTS_HERE",
                message: "This phone already belongs to a member of this gym.",
                field: "phone",
                member: existingMemberConflictPayload(conflict.doc),
            });
        }
        const phoneKey = conflict.phoneKey;

        // A hand-entered id may be any free number (including below the automatic 500 floor).
        if (hasManualSystemId && await Member.exists({ systemId: manualSystemId })) {
            return res.status(409).json(systemIdTakenPayload(manualSystemId));
        }
        const systemId = hasManualSystemId ? manualSystemId : await generateSystemId();
        // Sales / Sales Manager / GM creating a person keeps the book (and target credit)
        // on themselves; others fall back to the primary sales manager.
        const salesAssignee = await resolveSalesAssignee(
            assignedSales || (SALES_ASSIGNEE_ROLES.includes(req.user.role) ? req.user.id : null)
        );
        let coachAssigneeId = null;
        if (coachId) {
            const coachAssignee = await validateCoachAssignee(coachId);
            if (!coachAssignee) {
                return res.status(400).json({ message: "Invalid coach — user not found or not a coach role" });
            }
            coachAssigneeId = coachAssignee._id;
        } else {
            coachAssigneeId = await resolveCoachAssignee(null);
        }

        const personData = {
            systemId,
            name,
            phones: String(phones ?? "").trim(),
            phoneKey,
            // photo must only be set via dedicated upload endpoint
            photo:         null,
            gender:        gender        || null,
            birthdate:     birthdate     || null,
            source:        source        || null,
            assignedSales: salesAssignee,
            current_couch: coachAssigneeId || null,
            couch_subscription_status: coachAssigneeId ? "active" : undefined,
            createdBy:     req.user.id
        };

        // A package is never attached at creation: that path skipped package approval and
        // recorded a paid sale with no payment method. Sell through POST /:memberId/package
        // (or a package exception) after the guest exists.
        if (packageId) {
            return res.status(400).json({
                code: "PACKAGE_ON_CREATE_NOT_ALLOWED",
                message: "Add the person first, then sell the package from their profile",
            });
        }
        personData.status   = "guest";
        personData.isMember = false;

        const member = await createMemberRecord(personData, 5, { fixedSystemId: hasManualSystemId });

        if (personData.assignedSales) {
            await notifyMemberAssigned({
                recipientId: personData.assignedSales,
                member,
                actorId: req.user.id,
            });
        }
        if (personData.current_couch) {
            await notifyMemberAssigned({
                recipientId: personData.current_couch,
                member,
                actorId: req.user.id,
            });
        }

        await writeAudit({
            action: "member_created",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: { systemId: member.systemId, withPackage: Boolean(packageId) },
            req,
        });

        res.status(201).json({ message: packageId ? "Member created" : "Guest added", member });
    } catch (error) {
        if (replyIfConflict(res, error)) return;
        if (Number.isInteger(req.body?.systemId) && sequence.isDuplicateKeyError(error, ["systemId"])) {
            return res.status(409).json(systemIdTakenPayload(req.body.systemId));
        }
        if (sequence.isDuplicateKeyError(error, ["systemId", "memberId"])) {
            return res.status(409).json({ message: "Member ID conflict, please retry" });
        }
        res.status(500).json({ message: error.message });
    }
};

function systemIdTakenPayload(systemId) {
    return {
        code: "SYSTEM_ID_TAKEN",
        message: `Member ID S${systemId} is already in use.`,
        field: "systemId",
    };
}

/**
 * Create a member, re-allocating automatic ids on a duplicate-key race.
 * With fixedSystemId (hand-entered), a systemId clash is thrown instead of replaced.
 */
async function createMemberRecord(personData, maxAttempts = 5, { fixedSystemId = false } = {}) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            if (attempt > 0) {
                if (!fixedSystemId) personData.systemId = await generateSystemId();
                if (personData.memberId != null) {
                    personData.memberId = await generateMemberId();
                    personData.barcode = generateBarcode(personData.memberId);
                }
                if (personData.subscriptions?.length) {
                    personData.subscriptions[0].subscriptionId = await generateSubscriptionId();
                }
            }
            return await Member.create(personData);
        } catch (error) {
            if (fixedSystemId && sequence.isDuplicateKeyError(error, ["systemId"])) {
                throw error;
            }
            if (sequence.isDuplicateKeyError(error, ["systemId", "memberId"]) && attempt < maxAttempts - 1) {
                continue;
            }
            throw error;
        }
    }
    throw new Error("Failed to allocate unique member identifiers");
}

// ─── 2. Get All Members ───────────────────────────────────────────────────────
// PT_sessions must be on the normal list select — Members report Categories=PT
// filters client-side and previously saw every row as 0 when the field was omitted.
const MEMBER_LIST_SELECT = "systemId memberId barcode name phones photo status isMember gender source assignedSales createdBy current_couch couch_subscription_status subscriptions freezeDaysUsed invitationsUsed isBlocked createdAt userlog PT_sessions used_PT_sessions";
// Large list / report fetches (limit >= 1000) use this lean select. Include
// coach + report filter fields so Guest/Members reports can show trainers.
const MEMBER_SEARCH_SELECT = "systemId memberId name phones photo status gender source PT_sessions used_PT_sessions subscriptions assignedSales current_couch createdAt";
const MEMBER_SORT_FIELDS = new Set(["createdAt", "systemId", "name"]);

function memberListSort(query = {}) {
    const large = parseInt(query.limit, 10) >= 1000 || query.all === "true" || query.all === true;
    const sortField = MEMBER_SORT_FIELDS.has(query.sortBy)
        ? query.sortBy
        : (query.source || large ? "createdAt" : "systemId");
    const sortDir = query.sortDir !== undefined
        ? (parseInt(query.sortDir, 10) === -1 ? -1 : 1)
        : (query.source || large ? -1 : 1);
    return sortField === "createdAt"
        ? { createdAt: sortDir, _id: sortDir }
        : { [sortField]: sortDir, _id: sortDir };
}

const getAllMembers = async (req, res) => {
    try {
        // Empty sales and coach fields belong to the sales manager and head coach.
        // A rep or coach already stored on the member is left alone.
        await ensureSalesManagerAssignments();
        await ensureHeadCoachAssignments();

        // Bulk "all" prefetch (limit >= 1000) or typed quick search (search + small limit)
        // use the light select path — skip countDocuments/stats.
        const requestedLimit = parseInt(req.query.limit, 10);
        const hasSearch = Boolean(String(req.query.search || "").trim());
        const isQuickSearch = hasSearch && Number.isFinite(requestedLimit) && requestedLimit > 0 && requestedLimit <= 50;
        const isGlobalSearch = requestedLimit >= 1000 || isQuickSearch;

        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 500 });
        const sortObj = memberListSort(req.query);

        const filter = buildMemberListFilter({
            status:          req.query.status,
            search:          req.query.search,
            assignedSales:   req.query.assignedSales,
            subscribedToday: req.query.subscribedToday,
            transferred:     req.query.transferred,
            recent:          req.query.recent,
            expiringSoon:    req.query.expiringSoon,
            expiringWithinDays: req.query.expiringWithinDays,
            currentCouch:    req.query.currentCouch,
            dateFrom:        req.query.dateFrom,
            dateTo:          req.query.dateTo,
            dateField:       req.query.dateField,
            packageId:       req.query.packageId,
            gender:          req.query.gender,
            transferType:    req.query.transferType,
            source:          req.query.source,
            activityType:    req.query.activityType || req.query.type,
        });

        const statsFilter = statsFilterFromListFilter(filter);

        if (isGlobalSearch) {
            // Still count so clients know when the page is truncated and can
            // follow hasNextPage (reports used to treat returned.length as total).
            const [total, members] = await Promise.all([
                Member.countDocuments(filter),
                Member.find(filter)
                    .select(MEMBER_SEARCH_SELECT)
                    .populate("subscriptions.package", "name duration activityType categoryId")
                    .populate("assignedSales", "name role")
                    .populate("current_couch", "name role")
                    .sort(sortObj)
                    .skip(skip)
                    .limit(limit)
                    .lean(),
            ]);

            const redacted = members.map(m => redactMemberForViewer(m, req.user));

            return res.status(200).json({
                count: total,
                members: redacted,
                pagination: buildPagination(page, limit, total),
            });
        }

        const [total, members, stats] = await Promise.all([
            Member.countDocuments(filter),
            Member.find(filter)
                .select(MEMBER_LIST_SELECT)
                .populate("subscriptions.package", "name duration activityType categoryId")
                .populate("subscriptions.salesManager", "name role")
                .populate("createdBy", "name")
                .populate("assignedSales", "name role")
                .populate("current_couch", "name role")
                .populate("userlog.createdBy", "name role")
                .sort(sortObj)
                .skip(skip)
                .limit(limit)
                .lean(),
            getMemberStatusStats(Member, statsFilter),
        ]);

        const redactedMembers = members.map(m => redactMemberForViewer(m, req.user));

        res.status(200).json({
            count: total,
            members: redactedMembers,
            pagination: buildPagination(page, limit, total),
            stats,
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ─── 3. Get Member Profile ────────────────────────────────────────────────────
const getMemberProfile = async (req, res) => {
    try {
        const { memberId } = req.params;
        const query = buildMemberFilter(memberId);
        if (!query) {
            return res.status(400).json({ message: "Invalid member ID" });
        }

        // Names the profile screen renders, without populating every log author.
        // Ended freezes are applied by the 30-minute freeze cycle, not on this read.
        // Counts use the full log; only the latest entries are returned.
        const monthStart = new Date();
        monthStart.setDate(1);
        monthStart.setHours(0, 0, 0, 0);
        // Aggregate $match does not cast strings the way findOne does.
        const match = { ...query };
        if (typeof match._id === "string") match._id = new mongoose.Types.ObjectId(match._id);
        const { withQueryMaxTime } = require("../config/queryBudgets");
        const [member] = await withQueryMaxTime(Member.aggregate([
            { $match: match },
            {
                $addFields: {
                    _checkInCount: {
                        $size: {
                            $filter: {
                                input: { $ifNull: ["$userlog", []] },
                                as: "log",
                                cond: { $eq: ["$$log.type", "check-in"] },
                            },
                        },
                    },
                    _ptCount: {
                        $size: {
                            $filter: {
                                input: { $ifNull: ["$userlog", []] },
                                as: "log",
                                cond: { $eq: ["$$log.type", "pt-session"] },
                            },
                        },
                    },
                    _monthCheckIns: {
                        $size: {
                            $filter: {
                                input: { $ifNull: ["$userlog", []] },
                                as: "log",
                                cond: {
                                    $and: [
                                        { $eq: ["$$log.type", "check-in"] },
                                        { $gte: ["$$log.createdAt", monthStart] },
                                    ],
                                },
                            },
                        },
                    },
                    userlog: { $slice: [{ $ifNull: ["$userlog", []] }, -100] },
                },
            },
        ]));

        if (!member) {
            return res.status(404).json({ message: "Member not found" });
        }


        const checkInCount = member._checkInCount || 0;
        const ptCount = member._ptCount || 0;
        const monthCheckIns = member._monthCheckIns || 0;
        delete member._checkInCount;
        delete member._ptCount;
        delete member._monthCheckIns;

        const recentLog = member.userlog || [];
        const checkIns = recentLog
            .filter(log => log.type === "check-in")
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

        const ptSessions = recentLog
            .filter(log => log.type === "pt-session")
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

        // The view write is recorded for the history tab, but it does not delay the profile.
        ProfileView.create({ member: member._id, viewedBy: req.user.id }).catch((error) => {
            logger.warn("members", "Profile view was not recorded", { message: error.message });
        });

        const [, profileViews] = await Promise.all([
            hydrateMemberRefs(member, { userlogLimit: 100 }),
            ProfileView.find({ member: member._id })
                .populate("viewedBy", "name role")
                .sort({ createdAt: -1 })
                .limit(50)
                .lean(),
        ]);

        const currentPkg = getCurrentPackage(member);

        const memberPayload = redactMemberForViewer(member, req.user);

        res.status(200).json({
            member: memberPayload,
            checkIns,
            ptSessions,
            profileViews,
            stats: {
                totalCheckIns:        checkInCount,
                thisMonthCheckIns:    monthCheckIns,
                totalPTSessions:      ptCount,
                totalSubscriptions:   (member.subscriptions || []).length,
                totalFreezes:         (member.freeze || []).length,
                freezeDaysUsed:       member.freezeDaysUsed,
                freezeDaysRemaining:  (currentPkg?.freezeLimitDays || 0) - member.freezeDaysUsed,
                invitationsUsed:      member.invitationsUsed,
                invitationsRemaining: (currentPkg?.invitationLimit || 0) - member.invitationsUsed,
            }
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/**
 * Drop-in history + scheduled session attendance for a member profile.
 * GET /api/members/:memberId/session-activity
 */
const getMemberSessionActivity = async (req, res) => {
    try {
        const { memberId } = req.params;
        const query = buildMemberFilter(memberId);
        if (!query) {
            return res.status(400).json({ message: "Invalid member ID" });
        }

        const member = await Member.findOne(query)
            .select("_id name userlog subscriptions")
            .lean();
        if (!member) {
            return res.status(404).json({ message: "Member not found" });
        }


        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));

        const [dropIns, slots] = await Promise.all([
            DropIn.find({ memberId: member._id })
                .populate("locationId", "name locationId")
                .populate("sessionId", "name")
                .populate("createdBy", "name role")
                .populate("slotId", "startAt endAt")
                .sort({ createdAt: -1 })
                .limit(limit)
                .lean(),
            SessionSlot.find({
                "attendees.memberId": member._id,
                status: { $ne: "cancelled" },
            })
                .populate("sessionId", "name")
                .populate("locationId", "name locationId")
                .sort({ startAt: -1 })
                .limit(limit)
                .lean(),
        ]);

        const sessionAttendance = slots.map((slot) => {
            const attendee = (slot.attendees || []).find(
                (a) => a.memberId && String(a.memberId) === String(member._id)
            );
            const checkedInAt = attendee?.checkedInAt || attendee?.createdAt || slot.startAt;
            return {
                slotId: slot._id,
                startAt: slot.startAt,
                endAt: slot.endAt,
                sessionId: slot.sessionId?._id || slot.sessionId,
                sessionName: slot.sessionId?.name || "",
                locationId: slot.locationId?._id || slot.locationId,
                locationName: slot.locationId?.name || "",
                method: attendee?.method || "package",
                packageName: attendee?.packageName
                    || packageNameFromSubscriptions(member.subscriptions, checkedInAt, slot.sessionId?._id || slot.sessionId)
                    || "",
                dropInId: attendee?.dropInId || null,
                checkedInAt,
            };
        });

        // Package session check-ins that never landed on a roster (or predate roster sync).
        const slotKeys = new Set(
            sessionAttendance.map((row) => {
                const sessionKey = row.sessionId ? String(row.sessionId) : "";
                const day = row.checkedInAt ? dayKey(row.checkedInAt) : "";
                return `${sessionKey}|${day}`;
            })
        );
        // Also suppress log rows already linked by slotId.
        const linkedSlotIds = new Set(
            sessionAttendance.map((row) => (row.slotId ? String(row.slotId) : "")).filter(Boolean)
        );

        const orphanLogs = (member.userlog || [])
            .filter(isPackageSessionLog)
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .filter((log) => {
                if (log.slotId && linkedSlotIds.has(String(log.slotId))) return false;
                const day = log.createdAt ? dayKey(log.createdAt) : "";
                const key = `${String(log.sessionId)}|${day}`;
                if (slotKeys.has(key)) return false;
                slotKeys.add(key);
                return true;
            })
            .slice(0, limit);

        // Resolve branch names from log.locationId and/or a same-day SessionSlot.
        const orphanSessionIds = [...new Set(orphanLogs.map((log) => String(log.sessionId)).filter(Boolean))];
        const dayKeys = [...new Set(orphanLogs.map((log) => (log.createdAt ? dayKey(log.createdAt) : "")).filter(Boolean))];
        const dayBounds = dayKeys.length
            ? cairoDayBounds(dayKeys.reduce((a, b) => (a < b ? a : b)), dayKeys.reduce((a, b) => (a > b ? a : b)))
            : null;

        const sameDaySlots = (orphanSessionIds.length && dayBounds)
            ? await SessionSlot.find({
                sessionId: { $in: orphanSessionIds },
                status: { $ne: "cancelled" },
                startAt: { $gte: dayBounds.start, $lte: dayBounds.end },
            })
                .populate("locationId", "name")
                .select("sessionId locationId startAt")
                .lean()
            : [];

        const orphanLocationIds = [...new Set(
            orphanLogs
                .map((log) => (log.locationId ? String(log.locationId) : null))
                .filter(Boolean)
        )];
        const locationNameById = new Map();
        if (orphanLocationIds.length) {
            const locations = await Location.find({ _id: { $in: orphanLocationIds } })
                .select("name")
                .lean();
            for (const loc of locations) {
                locationNameById.set(String(loc._id), loc.name || "");
            }
        }

        const logOnly = orphanLogs.map((log) => {
            let locId = log.locationId || null;
            let locationName = locId ? (locationNameById.get(String(locId)) || "") : "";
            let slotId = log.slotId || null;

            const candidates = sameDaySlots.filter((s) => {
                if (String(s.sessionId) !== String(log.sessionId)) return false;
                if (dayKey(s.startAt) !== dayKey(log.createdAt)) return false;
                if (locId && s.locationId && String(s.locationId._id || s.locationId) !== String(locId)) {
                    return false;
                }
                return true;
            });
            const nearest = candidates.length
                ? candidates.reduce((best, s) => {
                    if (!best) return s;
                    const bestDiff = Math.abs(new Date(best.startAt) - new Date(log.createdAt));
                    const diff = Math.abs(new Date(s.startAt) - new Date(log.createdAt));
                    return diff < bestDiff ? s : best;
                }, null)
                : null;

            if (nearest) {
                slotId = slotId || nearest._id;
                if (!locId && nearest.locationId) {
                    locId = nearest.locationId._id || nearest.locationId;
                    locationName = nearest.locationId?.name || locationName;
                } else if (locId && !locationName && nearest.locationId?.name) {
                    locationName = nearest.locationId.name;
                }
            }

            return {
                slotId,
                startAt: log.createdAt,
                endAt: log.createdAt,
                sessionId: log.sessionId,
                sessionName: log.sessionName || "",
                locationId: locId,
                locationName: locationName || "",
                method: "package",
                packageName: log.packageName
                    || packageNameFromSubscriptions(member.subscriptions, log.createdAt, log.sessionId)
                    || "",
                dropInId: null,
                checkedInAt: log.createdAt,
                source: "userlog",
            };
        });

        const mergedAttendance = [...sessionAttendance, ...logOnly]
            .sort((a, b) => new Date(b.checkedInAt || b.startAt) - new Date(a.checkedInAt || a.startAt))
            .slice(0, limit);

        res.json({
            dropIns,
            sessionAttendance: mergedAttendance,
            counts: {
                dropIns: dropIns.length,
                sessionAttendance: mergedAttendance.length,
            },
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/**
 * Desk branch for a check-in stamp.
 * Prefer explicit body.locationId (multi-branch desks), else navbar single-branch scope.
 */
async function resolveCheckInLocationId(req) {
    const bodyLoc = req.body?.locationId || req.body?.checkInLocationId || null;
    const scopeLoc = req.locationScope?.locationId
        || (req.locationFilter?.locationId && !(req.locationFilter.locationId.$in)
            ? req.locationFilter.locationId
            : null);
    const raw = bodyLoc || scopeLoc || null;

    if (!raw) {
        const multiOn = Array.isArray(req.planFeatures)
            ? req.planFeatures.includes("multi_branches")
            : false;
        const mode = req.locationScope?.mode;
        // Multi-branch desks viewing All / multiple grants must pick a desk branch
        if (multiOn && (mode === "unrestricted" || mode === "subset")) {
            return {
                error: "Select which branch this check-in is for",
                code: "CHECKIN_LOCATION_REQUIRED",
                status: 400,
            };
        }
        return { locationId: null };
    }

    if (!mongoose.Types.ObjectId.isValid(String(raw))) {
        return { error: "Invalid check-in location", code: "INVALID_LOCATION", status: 400 };
    }

    if (!userCanAccessLocation(req.user, req.tenant, raw) && req.user.role !== "Owner") {
        return {
            error: "You do not have access to this location",
            code: "LOCATION_FORBIDDEN",
            status: 403,
        };
    }

    const exists = await Location.findById(raw).select("_id").lean();
    if (!exists) {
        return { error: "Location not found", code: "LOCATION_NOT_FOUND", status: 404 };
    }

    return { locationId: exists._id };
}

const PT_ELIGIBLE_FILTER = {
    couch_subscription_status: "active",
    $expr: {
        $gt: [{ $ifNull: ["$PT_sessions", 0] }, { $ifNull: ["$used_PT_sessions", 0] }],
    },
};

const PT_DESK_FIELDS = "name systemId memberId status isMember isBlocked subscriptions couch_subscription_status current_couch PT_sessions used_PT_sessions PT_sessions_expDate";

/**
 * Front-desk PT check-in. Deducts one session and logs a pt-session entry stamped with the desk branch.
 * One update guards balance, expiry and the one-per-day rule together, so two scans cannot double deduct.
 */
async function recordFrontDeskPtSession(req, res, { query, deskLoc, now }) {
    const { start: dayStart } = cairoDayBounds();
    const entry = {
        _id: new mongoose.Types.ObjectId(),
        type: "pt-session",
        text: "Private session check-in (1 session) at the front desk",
        createdBy: req.user.id,
        createdAt: now,
        locationId: deskLoc.locationId || null,
    };

    const updated = await Member.findOneAndUpdate(
        {
            $and: [
                query,
                { isBlocked: { $ne: true } },
                PT_ELIGIBLE_FILTER,
                { $or: [{ PT_sessions_expDate: null }, { PT_sessions_expDate: { $gte: dayStart } }] },
                { userlog: { $not: { $elemMatch: { type: "pt-session", createdAt: { $gte: dayStart } } } } },
            ],
        },
        { $inc: { used_PT_sessions: 1 }, $push: { userlog: entry } },
        { new: true, projection: { name: 1, systemId: 1, status: 1, PT_sessions: 1, used_PT_sessions: 1, current_couch: 1 } },
    ).lean();

    if (updated) {
        if (updated.current_couch) {
            entry.coachId = updated.current_couch;
            if (mongoose.connection?.readyState === 1 || typeof Member.updateOne?.mock === "object") {
                await Member.updateOne(
                    { _id: updated._id, "userlog._id": entry._id },
                    { $set: { "userlog.$.coachId": updated.current_couch } },
                );
            }
        }
        publishLive(req.user.tenantId, {
            type: "check-in",
            message: `${updated.name} checked in · PT session`,
            checkInId: entry._id,
            systemId: updated.systemId,
            memberName: updated.name,
            status: updated.status,
            packageName: "PT session",
        });
        return res.status(201).json({
            message: "PT session checked in",
            checkInType: "pt",
            checkIn: entry,
            status: updated.status,
            ptSessionsLeft: ptSessionsLeft(updated),
        });
    }

    // Nothing matched. Say exactly why.
    const member = await Member.findOne(query).select(`${PT_DESK_FIELDS} userlog`).lean();
    if (!member) return res.status(404).json({ message: "Member not found" });
    await maybeClearExpiredSuspension(member);
    if (sendCheckInDenied(res, member)) return;
    if (member.couch_subscription_status !== "active") {
        return res.status(400).json({ message: "Cannot check in — this member has no active PT package" });
    }
    const options = checkInOptions(member, { now, dayStart });
    if (options.ptSessionsLeft <= 0) {
        return res.status(400).json({ message: "Cannot check in — this member has no PT sessions left" });
    }
    if (options.ptExpired) {
        return res.status(400).json({ message: "Cannot check in — this member's PT package has expired" });
    }
    const alreadyToday = (member.userlog || []).some(
        (log) => log.type === "pt-session" && new Date(log.createdAt) >= dayStart,
    );
    if (alreadyToday) {
        return res.status(400).json({ message: "This member already has a PT session check-in today" });
    }
    return res.status(409).json({ message: "Could not record the PT check-in. Please try again." });
}

// Mongo cond for an open unlimited subscription covering `now`.
// Session packages are excluded so the fast path never burns visits — they use the slow path.
function activeSubscriptionMongoCond(now, activityType = null, locationId = null) {
    const parts = [
        { $lte: ["$$sub.startDate", now] },
        { $gt: ["$$sub.endDate", now] },
        { $ne: ["$$sub.refunded", true] },
        { $ne: ["$$sub.cancelled", true] },
        { $ne: ["$$sub.subscriptionStatus", "cancelled"] },
        { $ne: ["$$sub.subscriptionStatus", "completed"] },
        { $lte: [{ $ifNull: ["$$sub.refundAmount", 0] }, 0] },
        // Fast path is unlimited-only; session packages fall through to burn on save
        { $ne: [{ $ifNull: ["$$sub.packageSnapshot.accessType", "unlimited"] }, "sessions"] },
        // Session-only packages must not match open-gym check-in
        { $ne: [{ $ifNull: ["$$sub.packageSnapshot.includesOpenGym", true] }, false] },
    ];
    if (activityType) {
        parts.push({
            $eq: [{ $ifNull: ["$$sub.packageSnapshot.activityType", "gym"] }, activityType],
        });
    }
    // Branch-limited packages only work at their branches
    const locationCond = subscriptionUsableAtLocationMongoCond(locationId);
    if (locationCond) parts.push(locationCond);
    return { $and: parts };
}

/** Consume one session on a session package; mark completed when the quota is used up. */
function burnSubscriptionSession(sub) {
    if (!isSessionPackage(sub)) return { ok: true, completed: false };
    const left = subscriptionSessionsLeft(sub);
    if (left <= 0) {
        return { ok: false, message: "Cannot check in — this package has no sessions left" };
    }
    sub.sessionsUsed = (Number(sub.sessionsUsed) || 0) + 1;
    const limit = subscriptionSessionLimit(sub);
    if (sub.sessionsUsed >= limit) {
        sub.subscriptionStatus = "completed";
        return { ok: true, completed: true };
    }
    return { ok: true, completed: false };
}

async function checkInTypeRequiredPayload(member, options, coachName = null) {
    const { expandSessionPackageOptions } = require("../utils/sessionPackageUtils");
    const packages = options.packages || [];
    const sessionPackages = await expandSessionPackageOptions(options.sessionPackages || [], Session);
    const expandedOptions = { ...options, sessionPackages };
    const choices = checkInChoiceKeys(expandedOptions);
    const gymPkg = packages.find((pkg) => pkg.activityType === "gym") || null;
    const hasMultiplePackages = packages.length > 1;
    const hasPt = Boolean(options.pt);
    const hasSession = Boolean(options.session);
    let message = "This member has more than one active package. Ask what they are attending.";
    if (hasSession && (packages.length > 0 || hasPt)) {
        message = "This member can check in for open gym and/or a session. Ask what they are attending.";
    } else if (hasMultiplePackages && hasPt) {
        message = "This member has multiple active packages and PT sessions. Ask what they are attending.";
    } else if (!hasMultiplePackages && hasPt && packages.length === 1) {
        message = "This member has both a membership package and PT sessions. Ask what they are attending.";
    }
    return {
        code: "CHECKIN_TYPE_REQUIRED",
        message,
        options: choices,
        packages,
        sessionPackages,
        member: {
            name: member.name,
            systemId: member.systemId,
            memberId: member.memberId,
            packages,
            sessionPackages,
            gymPackage: gymPkg?.packageName || packages[0]?.packageName || null,
            gymEndsAt: gymPkg?.endsAt || packages[0]?.endsAt || null,
            ptSessionsLeft: options.ptSessionsLeft,
            ptExpiresAt: member.PT_sessions_expDate || null,
            coachName: coachName || null,
        },
    };
}

// ─── 4. Check In Member ───────────────────────────────────────────────────────
// Front desk check-in. Body `type` is a membership activity (gym, crossfit, …) or "pt".
// Without it, more than one active choice (multiple package categories and/or PT) returns
// 409 CHECKIN_TYPE_REQUIRED so the desk can ask what the member is attending.
// Coaches never check in membership packages; they use the PT session check-in.
// Same member, same desk branch, within this window: a repeat, not a new visit.
const CHECKIN_REPEAT_WINDOW_MS = 2 * 60 * 1000;

/**
 * The member's gym check-in at this branch in the last CHECKIN_REPEAT_WINDOW_MS,
 * as a check-in answer (duplicate: true), or null. With a type, only a check-in
 * of that activity counts ("Member checked in · crossfit" is not a gym repeat).
 * Never blocks a check-in: any lookup problem returns null.
 */
async function findRecentCheckIn(query, { now, locationId, type }) {
    try {
        const typeText = type && type !== "gym" ? `Member checked in · ${type}` : "Member checked in";
        const match = {
            type: "check-in",
            createdAt: { $gte: new Date(now.getTime() - CHECKIN_REPEAT_WINDOW_MS) },
            locationId: locationId ? new mongoose.Types.ObjectId(String(locationId)) : null,
            ...(type ? { text: typeText } : {}),
        };
        const found = Member.findOne({ ...query, userlog: { $elemMatch: match } })
            .select({ name: 1, systemId: 1, status: 1, "userlog.$": 1 });
        const doc = typeof found?.lean === "function" ? await found.lean() : await found;
        const entry = doc?.userlog?.[0];
        if (!entry || entry.type !== "check-in") return null;
        const at = new Date(entry.createdAt).getTime();
        if (!(at >= now.getTime() - CHECKIN_REPEAT_WINDOW_MS)) return null;
        if (String(entry.locationId || "") !== String(locationId || "")) return null;
        const text = String(entry.text || "");
        if (type && text !== typeText) return null;
        const checkInType = text.includes(" · ") ? text.split(" · ").pop() : "gym";
        return {
            message: "Already checked in",
            duplicate: true,
            checkInType,
            checkIn: entry,
            status: doc.status,
        };
    } catch (_) {
        return null;
    }
}

const checkInMember = async (req, res) => {
    try {
        const { memberId } = req.params;

        if (COACH_ROLES.includes(req.user.role)) {
            return res.status(403).json({
                code: "COACH_GYM_CHECKIN_FORBIDDEN",
                message: "Coaches can only check in PT sessions",
            });
        }

        const query = buildMemberFilter(memberId);
        if (!query) {
            return res.status(404).json({ message: "Member not found" });
        }

        const rawType = req.body?.type;
        const requestedType = normalizeCheckInType(rawType);
        if (rawType !== undefined && rawType !== null && rawType !== "" && !requestedType) {
            return res.status(400).json({
                message: `Check-in type must be one of: ${CHECK_IN_TYPES.join(", ")}`,
            });
        }

        const deskLoc = await resolveCheckInLocationId(req);
        if (deskLoc.error) {
            return res.status(deskLoc.status || 400).json({
                code: deskLoc.code,
                message: deskLoc.error,
            });
        }

        // Access-card branches refuse a scan of the member's QR code (staff may override).
        const modeBlock = await qrCheckInBlocked(req, { locationId: deskLoc.locationId, type: requestedType });
        if (modeBlock) return res.status(403).json(modeBlock);

        const now = new Date();
        const ptEnabled = Array.isArray(req.planFeatures) ? req.planFeatures.includes("pt_tracking") : true;
        const sessionsEnabled = await tenantSessionsEnabled(req);

        // Deposit overdue / blockedForPayment must fail before the fast-path write.
        try {
            const previewQuery = Member.findOne(query)
                .select("isBlocked restrictionType suspendedUntil subscriptions");
            const preview = typeof previewQuery?.lean === "function"
                ? await previewQuery.lean()
                : await previewQuery;
            if (preview) {
                await maybeClearExpiredSuspension(preview, { save: false });
                if (sendCheckInDenied(res, preview, now)) return;
            }
        } catch (_) {
            // Fall through — slow path still enforces restriction / payment blocks.
        }

        // A card scanned twice, or a second click: the same member already checked in
        // at this desk a moment ago. Answer with that entry instead of a second one.
        if (requestedType !== "pt" && requestedType !== "session") {
            const repeat = await findRecentCheckIn(query, {
                now,
                locationId: deskLoc.locationId || null,
                type: isMembershipCheckInType(requestedType) ? requestedType : null,
            });
            if (repeat) return res.status(200).json(repeat);
        }

        if (requestedType === "pt") {
            if (!ptEnabled) {
                return res.status(403).json({ message: "PT tracking is not enabled for your gym's plan" });
            }
            return await recordFrontDeskPtSession(req, res, { query, deskLoc, now });
        }

        if (requestedType === "session") {
            if (!sessionsEnabled) {
                return res.status(403).json({
                    code: "SESSIONS_DISABLED",
                    message: "Sessions aren't available for this gym's type",
                });
            }
            return await recordSessionAttendance(req, res, { query, deskLoc, now });
        }

        // No explicit type: skip the fast path when the member might have more than one choice
        // (multiple package categories, session credits, and/or PT). Slow path loads the member and asks or auto-picks.
        const decideType = !requestedType;
        const membershipType = isMembershipCheckInType(requestedType) ? requestedType : null;

        const entry = {
            _id: new mongoose.Types.ObjectId(),
            type: "check-in",
            text: membershipType && membershipType !== "gym"
                ? `Member checked in · ${membershipType}`
                : "Member checked in",
            createdBy: req.user.id,
            createdAt: now,
            locationId: deskLoc.locationId || null,
        };

        // Active members with exactly one matching active subscription append a log entry.
        // When deciding type, require a single open package and exclude PT-eligible members.
        // Do not filter by member home branch — guests can check in at any desk the staff may operate.
        const activeSizeCompare = decideType ? "$eq" : "$gt";
        const activeSizeThreshold = decideType ? 1 : 0;
        const updated = await Member.findOneAndUpdate(
            {
                ...query,
                isBlocked: { $ne: true },
                isMember: true,
                status: "active",
                "subscriptions.0": { $exists: true },
                ...(decideType && ptEnabled ? { $nor: [PT_ELIGIBLE_FILTER] } : {}),
                $expr: {
                    [activeSizeCompare]: [
                        {
                            $size: {
                                $filter: {
                                    input: { $ifNull: ["$subscriptions", []] },
                                    as: "sub",
                                    cond: activeSubscriptionMongoCond(now, membershipType, deskLoc.locationId),
                                },
                            },
                        },
                        activeSizeThreshold,
                    ],
                },
            },
            { $push: { userlog: entry } },
            { new: false, projection: { name: 1, systemId: 1, status: 1, subscriptions: 1 } }
        ).lean();

        if (updated) {
            const currentSub = membershipType
                ? findActiveSubscription(updated.subscriptions, now, membershipType)
                : findActiveSubscription(updated.subscriptions, now);
            const pkgName = currentSub?.packageSnapshot?.name || null;
            const checkInType = membershipType
                || currentSub?.packageSnapshot?.activityType
                || "gym";
            publishLive(req.user.tenantId, {
                type: "check-in",
                message: `${updated.name} checked in${pkgName ? ` · ${pkgName}` : ""}`,
                checkInId: entry._id,
                systemId: updated.systemId,
                memberName: updated.name,
                status: updated.status,
                packageName: pkgName,
            });
            return res.status(201).json({
                message: "Check-in recorded",
                checkInType,
                checkIn: entry,
                status: updated.status,
            });
        }

        // Fast-path did not match. Inspect the member to return the exact reason or handle frozen members.
        const memberDoc = await findMember(memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        await maybeClearExpiredSuspension(member);
        if (sendCheckInDenied(res, member)) return;

        if (decideType) {
            const options = checkInOptions(member, {
                now,
                dayStart: cairoDayBounds().start,
                ptEnabled,
                sessionsEnabled,
                locationId: deskLoc.locationId,
            });
            const choices = checkInChoiceKeys(options);
            if (choices.length > 1) {
                const coach = options.pt && member.current_couch
                    ? await User.findById(member.current_couch).select("name").lean()
                    : null;
                return res.status(409).json(
                    await checkInTypeRequiredPayload(member, options, coach?.name || null)
                );
            }
            if (choices.length === 1 && choices[0] === "pt") {
                return await recordFrontDeskPtSession(req, res, { query, deskLoc, now });
            }
            if (choices.length === 1 && choices[0] === "session") {
                return await recordSessionAttendance(req, res, { query, deskLoc, now });
            }
        }

        // End a freeze before picking a package: the package may have "ended" during the freeze.
        if (resumeFrozenMember(member, req.user.id, now, "check-in").expired) {
            await member.save();
            return res.status(400).json({ message: "Cannot check in — this member has an expired package" });
        }

        // Lazily mark past-window subscriptions as expired before resolving access
        for (const sub of member.subscriptions || []) {
            lazyExpireSubscription(sub, now);
        }

        // Only packages usable at this desk branch can be checked in here.
        const usableSubs = (member.subscriptions || [])
            .filter((sub) => subscriptionUsableAtLocation(sub, deskLoc.locationId));
        const blockedAtBranch = usableSubs.length < (member.subscriptions || []).length
            && !findActiveSubscription(usableSubs, now)
            && Boolean(findActiveSubscription(member.subscriptions, now));
        if (blockedAtBranch) {
            return res.status(400).json(PACKAGE_NOT_VALID_AT_BRANCH);
        }

        if (membershipType) {
            const typedSub = findActiveSubscription(usableSubs, now, membershipType);
            if (!typedSub) {
                if (findActiveSubscription(member.subscriptions, now, membershipType)) {
                    return res.status(400).json(PACKAGE_NOT_VALID_AT_BRANCH);
                }
                return res.status(400).json({
                    message: `Cannot check in — this member has no active ${membershipType} package`,
                });
            }
            if (!includesOpenGym(typedSub)) {
                return res.status(400).json({
                    message: "Cannot check in — this package does not include open gym access",
                });
            }
        }

        const hasSubscriptions = Array.isArray(member.subscriptions) && member.subscriptions.length > 0;
        let currentSub = membershipType
            ? findActiveSubscription(usableSubs, now, membershipType)
            : findActiveSubscription(usableSubs, now);
        // Prefer an open-gym-capable subscription when type was not forced.
        if (currentSub && !includesOpenGym(currentSub) && !membershipType) {
            currentSub = findActiveSubscriptionsOpenGym(usableSubs, now);
        }
        const currentPkg = currentSub?.packageSnapshot || currentSub?.package || null;

        if (!currentSub || !currentPkg) {
            const isGuest = member.status === "guest" || !member.isMember;
            if (isGuest || !hasSubscriptions) {
                return res.status(400).json({
                    message: isGuest
                        ? "Cannot check in — this member is a guest and does not have a package"
                        : "Cannot check in — this member does not have a package",
                });
            }
            if (member.status !== "expired" && member.status !== "frozen") {
                member.status = "expired";
                await member.save();
            }
            return res.status(400).json({ message: "Cannot check in — this member has an expired package" });
        }

        if (!includesOpenGym(currentSub)) {
            return res.status(400).json({
                message: "Cannot check in — this package does not include open gym access",
            });
        }

        if (isSessionPackage(currentSub) && subscriptionSessionsLeft(currentSub) <= 0) {
            return res.status(400).json({ message: "Cannot check in — this package has no sessions left" });
        }

        // A frozen member checking in ends the freeze early (same rule as class check-in).
        if (endFreezeOnCheckIn(member, currentSub, req.user.id, now, "check-in").expired) {
            await member.save();
            return res.status(400).json({ message: "Cannot check in — this member has an expired package" });
        }

        const resolvedType = membershipType
            || currentSub?.packageSnapshot?.activityType
            || (typeof currentSub?.package === "object" && currentSub.package?.activityType)
            || "gym";
        if (resolvedType && resolvedType !== "gym" && entry.text === "Member checked in") {
            entry.text = `Member checked in · ${resolvedType}`;
        }

        const sharedBurn = await burnSharedSubscriptionSession(member, currentSub);
        const burn = sharedBurn.handled
            ? sharedBurn
            : burnSubscriptionSession(currentSub);
        if (!burn.ok) {
            return res.status(400).json({ message: burn.message });
        }

        member.userlog.push(entry);
        if (typeof member.markModified === "function") member.markModified("subscriptions");
        await member.save();

        const savedEntry = member.userlog[member.userlog.length - 1];
        const pkgName = currentSub?.packageSnapshot?.name || currentSub?.package?.name || null;
        const sessionsLeft = isSessionPackage(currentSub) ? subscriptionSessionsLeft(currentSub) : null;
        publishLive(req.user.tenantId, {
            type: "check-in",
            message: `${member.name} checked in${pkgName ? ` · ${pkgName}` : ""}`,
            checkInId: savedEntry._id,
            systemId: member.systemId,
            memberName: member.name,
            status: member.status,
            packageName: pkgName,
        });
        return res.status(201).json({
            message: "Check-in recorded",
            checkInType: resolvedType,
            checkIn: savedEntry,
            status: member.status,
            ...(sessionsLeft != null ? {
                sessionsLeft,
                sessionLimit: subscriptionSessionLimit(currentSub),
                subscriptionStatus: currentSub.subscriptionStatus,
            } : {}),
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ─── 5. Assign Salesman ───────────────────────────────────────────────────────
const assignSalesman = async (req, res) => {
    try {
        const { memberId } = req.params;
        const { salesId } = req.body;

        const salesUser = await validateSalesAssignee(salesId);
        if (!salesUser) {
            return res.status(400).json({
                message: "Invalid salesman — user not found or not a sales role"
            });
        }

        const memberDoc = await findMember(memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        // Only managers can move a member away from their current rep. Everyone else
        // (Receptionist, Sales, …) can only assign members who have no rep yet; a Sales rep
        // who wants someone else's member goes through the takeover request flow.
        const canReassign = ["Owner", "General Manager", "Sales Manager"].includes(req.user.role);
        const currentRep = member.assignedSales ? String(member.assignedSales._id || member.assignedSales) : null;
        if (!canReassign && currentRep && currentRep !== String(salesId)) {
            return res.status(403).json({
                code: "SALES_REASSIGN_REQUIRES_MANAGER",
                message: "Member already has an assigned sales rep. Ask for a takeover, or a Sales Manager can reassign.",
            });
        }

        member.assignedSales = salesId;
        member.userlog.push({
            type: "assign",
            text: `Assigned to ${salesUser.name}`,
            createdBy: req.user.id,
        });
        await member.save();
        await member.populate("assignedSales", "name role");

        await notifyMemberAssigned({
            recipientId: salesId,
            member,
            actorId: req.user.id,
        });

        res.status(200).json({ message: "Salesman assigned", member });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ─── 6. Freeze Member ─────────────────────────────────────────────────────────
const freezeMember = async (req, res) => {
    try {
        const { memberId } = req.params;
        const { startDate, endDate } = req.body;

        if (!startDate || !endDate) {
            return res.status(400).json({ message: "startDate and endDate are required" });
        }
        if (new Date(endDate) <= new Date(startDate)) {
            return res.status(400).json({ message: "endDate must be after startDate" });
        }

        const memberDoc = await findMember(memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        let freezeResult;
        try {
            freezeResult = await applyMemberFreeze(member, { startDate, endDate, createdBy: req.user.id });
        } catch (freezeErr) {
            if (!(freezeErr instanceof FreezeError)) throw freezeErr;
            return res.status(freezeErr.statusCode).json({ message: freezeErr.message });
        }
        const { start, end, requestedDays, allowedDays } = freezeResult;

        await member.save();

        publishLive(req.user.tenantId, {
            type: "member",
            message: `${member.name} is now ${member.status}`,
            systemId: member.systemId,
            memberName: member.name,
            status: member.status,
        });

        await writeAudit({
            action: "member_frozen",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: { startDate: start, endDate: end, requestedDays },
            req,
        });

        res.status(200).json({
            message:         "Member frozen",
            freezeDaysUsed:  member.freezeDaysUsed,
            freezeLimitDays: allowedDays,
            member: redactMemberForViewer(member.toObject ? member.toObject() : member, req.user),
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

function formatSalesMember(memberObj, userId, role) {
    attachCurrentPackage(memberObj);
    if (memberObj.assignedSales) {
        memberObj.salesRep = memberObj.assignedSales;
    }
    memberObj.Type = memberObj.source;
    memberObj.isAssignedToMe = isAssignedToRep(memberObj, userId);
    return redactMemberForViewer(memberObj, { id: userId, role });
}

function formatCoachMember(memberObj, userId, role) {
    attachCurrentPackage(memberObj);
    memberObj.Type = memberObj.source;
    const coachId = memberObj.current_couch?._id
        ? memberObj.current_couch._id.toString()
        : memberObj.current_couch?.toString();
    memberObj.isAssignedToMe = Boolean(coachId && coachId === userId.toString());
    if (role === "Coach" && !memberObj.isAssignedToMe) {
        memberObj.phones = null;
    }
    return memberObj;
}

const salesMemberQuery = () =>
    Member.find()
        .populate("assignedSales", "name email")
        .populate("current_couch", "name email")
        .populate("subscriptions.package", "name price duration activityType categoryId");

const getMembers = async (req, res) => {
    try {
        if (req.user.role === "Coach") {
            const coachFilter = {
                current_couch: req.user.id,
            };
            const members = await Member.find(coachFilter)
                .select(MEMBER_LIST_SELECT)
                .populate("current_couch", "name email")
                .populate("subscriptions.package", "name price duration activityType categoryId");

            const formatted = members.map((member) =>
                formatCoachMember(member.toObject(), req.user.id, req.user.role)
            );
            return res.status(200).json({ count: formatted.length, members: formatted });
        }

        // Sales reps see their own book. A sales manager's scope is the whole gym
        // (tenant plugin), including members held by the primary sales manager.
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 500 });
        const showAllMembers = req.query.allMembers === "true" || req.query.showAll === "true";
        const filter = buildMemberListFilter({
            status: req.query.status,
            search: req.query.search,
            assignedSales: showAllMembers ? undefined : (req.user.role === "Sales" ? req.user.id : req.query.assignedSales),
            subscribedToday: req.query.subscribedToday,
            transferred: req.query.transferred,
            recent: req.query.recent,
            expiringSoon: req.query.expiringSoon,
            expiringWithinDays: req.query.expiringWithinDays,
            currentCouch: req.query.currentCouch,
            dateFrom: req.query.dateFrom,
            dateTo: req.query.dateTo,
            dateField: req.query.dateField,
            packageId: req.query.packageId,
            gender: req.query.gender,
            transferType: req.query.transferType,
            source: req.query.source,
            activityType: req.query.activityType || req.query.type,
        });

        const statsFilter = statsFilterFromListFilter(filter);

        const [total, members] = await Promise.all([
            Member.countDocuments(filter),
            Member.find(filter)
                .select(MEMBER_LIST_SELECT)
                .populate("assignedSales", "name email role")
                .populate("current_couch", "name role")
                .populate("subscriptions.package", "name price duration activityType categoryId")
                .populate("subscriptions.salesManager", "name role")
                .sort(memberListSort(req.query))
                .skip(skip)
                .limit(limit)
                .lean(),
        ]);

        const formatted = members.map((member) =>
            formatSalesMember(member, req.user.id, req.user.role)
        );

        const stats = await getMemberStatusStats(Member, statsFilter);

        res.status(200).json({
            count: total,
            members: formatted,
            pagination: buildPagination(page, limit, total),
            stats,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getMemberById = async (req, res) => {
    try {
        const identifier = req.params.memberId || req.params.id;
        const query = buildMemberFilter(identifier);
        if (!query) {
            return res.status(400).json({ message: "Invalid member ID" });
        }
        const member = await Member.findOne(query).lean();
        if (!member) {
            return res.status(404).json({ message: "Member not found" });
        }


        await hydrateMemberRefs(member, { summary: true });

        const memberObj = redactMemberForViewer(member, req.user);
        if (["Sales", "Sales Manager"].includes(req.user.role)) {
            return res.json(formatSalesMember(memberObj, req.user.id, req.user.role));
        }

        res.json(memberObj);
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

////////////// add note /////////////////////////
const addNote = async (req, res) => {
    try {
        const { text } = req.body;
        if (!text) {
            return res.status(400).json({ message: "Note text is required" });
        }

        if ((["Sales", "Receptionist"].includes(req.user.role) || hasExplicitGrant(req.user, "comments")) && !hasAccess(req.user, "comments")) {
            return res.status(403).json({ message: "You are not allowed to comment on members" });
        }

        const identifier = req.params.memberId || req.params.id;
        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        member.notes.push({ text: sanitizePlainText(text), createdBy: req.user.id });
        await member.save();
        res.status(201).json({ message: "Note added successfully", member });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

///////////////// add alert ///////////////

const addAlert = async (req, res) => {
    try {
        const { text } = req.body;

        if (!text) {
            return res.status(400).json({
                message: "Alert text is required"
            });
        }

        const identifier = req.params.memberId || req.params.id;

        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        member.alert.push({
            text: sanitizePlainText(text),
            createdBy: req.user.id
        });

        await member.save();

        res.status(201).json({
            message: "Alert added successfully",
            member
        });

    } catch (error) {
        res.status(500).json({
            message: "Server error",
            error: error.message
        });
    }
};




const switchSalesRep = async (req, res) => {
    try {
        const { newSalesRepId } = req.body;
        if (!newSalesRepId) {
            return res.status(400).json({ message: "New Sales Rep ID is required" });
        }

        const salesUser = await validateSalesAssignee(newSalesRepId);
        if (!salesUser) {
            return res.status(400).json({
                message: "Invalid salesman — user not found or not a sales role"
            });
        }

        const identifier = req.params.memberId || req.params.id;
        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        const isTask = isTaskAssignmentSource(req.body);
        if (isTask && requiresTaskApproval(req.user)) {
            const request = await createTaskAssignmentRequest({
                actor: req.user,
                assignedTo: newSalesRepId,
                targetRole: salesUser.role,
                kind: "sales",
                transferType: "quick",
                members: [member],
                title: "Quick Transfer (1 member)",
                reason: req.body.reason || null,
            });
            return res.status(201).json({
                message: "Task assignment submitted for manager approval",
                pendingApproval: true,
                requestId: request._id,
                request,
            });
        }

        member.assignedSales = newSalesRepId;
        member.userlog.push({
            type: "assign",
            text: `Transferred to ${salesUser.name}`,
            createdBy: req.user.id,
        });
        await member.save();

        let taskId = null;
        if (isTask) {
            const task = await Task.create({
                createdBy: req.user.id,
                assignedTo: newSalesRepId,
                targetRole: salesUser.role,
                transferType: "quick",
                title: "Quick Transfer (1 member)",
                members: [{
                    member: member._id,
                    name: member.name,
                    systemId: member.systemId,
                    memberId: member.memberId ?? null,
                    phone: member.phones,
                    status: "pending",
                }],
                totalCount: 1,
                completedCount: 0,
                status: "pending",
            });
            taskId = task._id;
            await notifyTaskAssigned({
                recipientId: newSalesRepId,
                members: [member],
                actorId: req.user.id,
                taskId: task._id,
            });
        } else {
            await notifyMemberAssigned({
                recipientId: newSalesRepId,
                member,
                actorId: req.user.id,
            });
        }

        res.json({ message: "Sales representative updated successfully", member, taskId });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const bulkTransferSalesReps = async (req, res) => {
    try {
        const { fromSalesRepId, memberIds } = req.body;
        // Tasks UI historically sent newSalesRepId; Transfer/Profile send toSalesRepId.
        const toSalesRepId = req.body.toSalesRepId || req.body.newSalesRepId;

        if (!toSalesRepId) {
            return res.status(400).json({ message: "toSalesRepId is required" });
        }

        const toUser = await validateSalesAssignee(toSalesRepId);
        if (!toUser) {
            return res.status(400).json({ message: "Invalid destination sales rep" });
        }

        if (fromSalesRepId && fromSalesRepId === toSalesRepId) {
            return res.status(400).json({ message: "Source and destination sales reps must differ" });
        }

        let fromUser = null;
        if (fromSalesRepId) {
            fromUser = await User.findById(fromSalesRepId);
            if (!fromUser || !SALES_ASSIGNEE_ROLES.includes(fromUser.role)) {
                return res.status(400).json({ message: "Invalid source sales rep" });
            }
        }

        let members;

        if (memberIds?.length > 0) {
            members = await Member.find({ _id: { $in: memberIds } });
            if (members.length !== memberIds.length) {
                const found = new Set(members.map((m) => m._id.toString()));
                const missing = memberIds.filter((id) => !found.has(String(id)));
                return res.status(400).json({
                    message: "One or more members not found",
                    invalidMemberIds: missing,
                });
            }
            if (fromSalesRepId) {
                const invalid = members.filter(
                    (m) => !m.assignedSales || m.assignedSales.toString() !== fromSalesRepId
                );
                if (invalid.length > 0) {
                    return res.status(400).json({
                        message: "Some members are not assigned to the source sales rep",
                        invalidMemberIds: invalid.map((m) => m._id),
                    });
                }
            }
        } else if (fromSalesRepId) {
            members = await Member.find({ assignedSales: fromSalesRepId });
        } else {
            return res.status(400).json({ message: "Provide memberIds or fromSalesRepId" });
        }

        members = members.filter(
            (m) => !m.assignedSales || m.assignedSales.toString() !== toSalesRepId
        );

        if (!members.length) {
            return res.status(400).json({ message: "No members to transfer" });
        }

        if (isTaskAssignmentSource(req.body) && requiresTaskApproval(req.user)) {
            const request = await createTaskAssignmentRequest({
                actor: req.user,
                assignedTo: toSalesRepId,
                targetRole: toUser.role,
                kind: "sales",
                transferType: "bulk",
                members,
                title: `Bulk Transfer (${members.length} members)`,
                reason: req.body.reason || null,
                fromSalesRepId: fromSalesRepId || null,
            });
            return res.status(201).json({
                message: "Task assignment submitted for manager approval",
                pendingApproval: true,
                requestId: request._id,
                request,
                transferredCount: 0,
                memberIds: members.map((m) => m._id),
            });
        }

        await Member.populate(members, { path: "assignedSales", select: "name" });

        const transferredIds = [];
        const taskMemberItems = [];
        for (const member of members) {
            const prevName = member.assignedSales?.name ?? null;
            member.assignedSales = toSalesRepId;
            const logText = fromUser && prevName
                ? `Bulk transferred from ${prevName} to ${toUser.name}`
                : prevName
                    ? `Transferred from ${prevName} to ${toUser.name}`
                    : `Assigned to ${toUser.name}`;
            member.userlog.push({
                type: "assign",
                text: logText,
                createdBy: req.user.id,
            });
            await member.save();
            transferredIds.push(member._id);
            taskMemberItems.push({
                member: member._id,
                name: member.name,
                systemId: member.systemId,
                memberId: member.memberId ?? null,
                phone: member.phones,
                status: "pending",
            });
        }

        const task = await Task.create({
            createdBy: req.user.id,
            assignedTo: toSalesRepId,
            targetRole: toUser.role,
            transferType: "bulk",
            title: `Bulk Transfer (${transferredIds.length} members)`,
            members: taskMemberItems,
            totalCount: transferredIds.length,
            completedCount: 0,
            status: "pending",
        });

        await notifyTaskAssigned({
            recipientId: toSalesRepId,
            members,
            actorId: req.user.id,
            taskId: task._id,
        });

        res.json({
            message: "Members transferred successfully",
            transferredCount: transferredIds.length,
            memberIds: transferredIds,
            taskId: task._id,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// ─── 8. Add Invitation ────────────────────────────────────────────────────────
const addInvitation = async (req, res) => {
    try {
        const { memberId } = req.params;
        const { invitedName, invitedPhone } = req.body;

        if (!invitedName || !invitedName.trim()) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(400).json({ message: "Invited person name is required" });
        }
        const phone = typeof invitedPhone === "string" ? invitedPhone.trim() : "";
        if (!phone) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(400).json({ message: "Invited phone is required" });
        }

        const memberDoc = await findMember(memberId);
        if (!memberDoc) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        // Must have an active subscription with invitation slots
        const currentPkg = getCurrentPackage(member);
        if (!currentPkg) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(400).json({ message: "No active package found" });
        }

        const currentSub = currentPackageSubscription(member.subscriptions);
        const allowedInvitations = currentPkg.invitationLimit || 0;

        // Store basename only; magic-byte check rejects spoofed MIME/extension
        let idFileName = null;
        if (req.file) {
            try {
                await assertAllowedUpload(req.file);
                await storageService.persistUpload(member.tenantId || req.user.tenantId, req.file);
                idFileName = path.basename(req.file.filename);
            } catch (err) {
                if (req.file?.path) fs.unlink(req.file.path, () => {});
                return res.status(err.statusCode || 400).json({ message: err.message });
            }
        }

        member.invitations.push({
            invitedName:  invitedName.trim(),
            invitedPhone: phone,
            idFile:       idFileName,
            usedAt:       new Date(),
            createdBy:    req.user.id
        });

        try {
            const sharedInvite = await debitSharedInvitation(member, currentSub);
            if (!sharedInvite.handled) {
                if (member.invitationsUsed >= allowedInvitations) {
                    if (req.file?.path) fs.unlink(req.file.path, () => {});
                    return res.status(400).json({
                        message: `Invitation limit reached. Allowed: ${allowedInvitations}`
                    });
                }
                member.invitationsUsed += 1;
            }
        } catch (inviteErr) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(inviteErr.statusCode || 400).json({ message: inviteErr.message });
        }

        await member.save();
        await member.populate("invitations.createdBy", "name role");
        const newInvitation = member.invitations[member.invitations.length - 1];

        res.status(201).json({ message: "Invitation added", invitation: newInvitation });
    } catch (error) {
        if (req.file?.path) fs.unlink(req.file.path, () => {});
        res.status(500).json({ message: error.message });
    }
};

// ─── 10. Get today's check-ins ────────────────────────────────────────────────
const getTodayCheckIns = async (req, res) => {
    try {
        const { start, end, from, to } = resolveCheckInBoardWindow(req.query);
        const { checkInLocationElemMatch } = require("../utils/locationScope");
        // Check-ins are stamped with the desk branch; members carry no branch of their own.
        const elem = checkInLocationElemMatch(req.locationScope, { start, end });
        const match = { userlog: { $elemMatch: elem } };
        const logLocationCond = elem.locationId
            ? (elem.locationId.$in
                ? { $in: ["$$log.locationId", elem.locationId.$in] }
                : { $eq: ["$$log.locationId", elem.locationId] })
            : null;

        // Project log entries in the selected window only. Populating userlog.createdBy
        // loaded every historical author for each member who checked in.
        const { withQueryMaxTime: withQueryMaxTimeCheckins } = require("../config/queryBudgets");
        const members = await withQueryMaxTimeCheckins(Member.aggregate([
            { $match: match },
            {
                $project: {
                    name: 1,
                    systemId: 1,
                    memberId: 1,
                    phones: 1,
                    status: 1,
                    photo: 1,
                    assignedSales: 1,
                    current_couch: 1,
                    package: {
                        $let: {
                            vars: { last: { $arrayElemAt: ["$subscriptions", -1] } },
                            in: "$$last.package",
                        },
                    },
                    checkIns: {
                        $filter: {
                            input: "$userlog",
                            as: "log",
                            cond: {
                                $and: [
                                    { $eq: ["$$log.type", "check-in"] },
                                    { $gte: ["$$log.createdAt", start] },
                                    { $lte: ["$$log.createdAt", end] },
                                    ...(logLocationCond ? [logLocationCond] : []),
                                ],
                            },
                        },
                    },
                },
            },
            {
                $lookup: {
                    from: "users",
                    let: { salesId: "$assignedSales", authorIds: "$checkIns.createdBy" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$_id", "$$salesId"] },
                                        { $in: ["$_id", { $ifNull: ["$$authorIds", []] }] },
                                    ],
                                },
                            },
                        },
                        { $project: { name: 1, role: 1 } },
                    ],
                    as: "staff",
                },
            },
            {
                $lookup: {
                    from: "packages",
                    localField: "package",
                    foreignField: "_id",
                    pipeline: [{ $project: { name: 1, activityType: 1, duration: 1 } }],
                    as: "packageDoc",
                },
            },
        ]));

        const checkIns = [];
        for (const member of members) {
            const staffById = new Map((member.staff || []).map((user) => [String(user._id), user]));
            const pkg = member.packageDoc?.[0] || member.package || null;
            // Same phone privacy as member profile / lists: Sales only for their book,
            // Coach only for their trainees, Receptionist when view_phones is on.
            const visibleMember = redactMemberForViewer({
                _id: member._id,
                name: member.name,
                systemId: member.systemId,
                memberId: member.memberId,
                phones: member.phones,
                status: member.status,
                photo: member.photo,
                package: pkg,
                assignedSales: staffById.get(refId(member.assignedSales)) || member.assignedSales,
                current_couch: member.current_couch,
            }, req.user);
            const { current_couch: _coach, ...memberRow } = visibleMember;
            for (const log of member.checkIns || []) {
                checkIns.push({
                    _id: log._id,
                    time: log.createdAt,
                    checkedInBy: staffById.get(refId(log.createdBy)) || log.createdBy,
                    member: memberRow,
                });
            }
        }

        // Sort newest first
        checkIns.sort((a, b) => new Date(b.time) - new Date(a.time));

        res.json({ count: checkIns.length, checkIns, from, to });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ─── 9. Get All Notes (for Call Center page — Sales Manager / Owner) ──────────
const getAllNotes = async (req, res) => {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10 });
        const match = {
            "notes.0": { $exists: true },
        };

        // Sales reps are always scoped to their own notes — ignore any createdBy param they pass
        const createdBy = req.user.role === "Sales"
            ? req.user.id
            : req.query.createdBy || null;

        if (createdBy) {
            match["notes.createdBy"] = new mongoose.Types.ObjectId(createdBy);
        }

        // Date range filter on note createdAt
        if (req.query.dateFrom || req.query.dateTo) {
            const dateFilter = {};
            if (req.query.dateFrom) {
                const from = new Date(req.query.dateFrom);
                if (!isNaN(from.getTime())) {
                    from.setHours(0, 0, 0, 0);
                    dateFilter.$gte = from;
                }
            }
            if (req.query.dateTo) {
                const to = new Date(req.query.dateTo);
                if (!isNaN(to.getTime())) {
                    to.setHours(23, 59, 59, 999);
                    dateFilter.$lte = to;
                }
            }
            if (Object.keys(dateFilter).length > 0) {
                match["notes.createdAt"] = dateFilter;
            }
        }

        const search = req.query.search?.trim();
        let searchMatch = null;
        if (search) {
            const safe = escapeRegex(search);
            const or = [
                { name: { $regex: safe, $options: "i" } },
                { phones: { $regex: safe, $options: "i" } },
                { "notes.text": { $regex: safe, $options: "i" } },
                { "noteAuthor.name": { $regex: safe, $options: "i" } },
                { "salesRep.name": { $regex: safe, $options: "i" } },
            ];
            const num = numericId(search);
            if (num != null) {
                or.push({ systemId: num }, { memberId: num });
            }
            searchMatch = { $or: or };
        }

        const pipeline = [
            { $match: match },
            { $unwind: "$notes" },
            ...(createdBy ? [{ $match: { "notes.createdBy": new mongoose.Types.ObjectId(createdBy) } }] : []),
            // Re-apply date filter after unwind (match.notes.createdAt filters docs, this filters individual notes)
            ...((req.query.dateFrom || req.query.dateTo) ? [{
                $match: {
                    "notes.createdAt": {
                        ...(req.query.dateFrom ? (() => { const d = new Date(req.query.dateFrom); if (isNaN(d.getTime())) return {}; d.setHours(0, 0, 0, 0); return { $gte: d }; })() : {}),
                        ...(req.query.dateTo ? (() => { const d = new Date(req.query.dateTo); if (isNaN(d.getTime())) return {}; d.setHours(23, 59, 59, 999); return { $lte: d }; })() : {}),
                    }
                }
            }] : []),
            {
                $lookup: {
                    from: "users",
                    let: { authorId: "$notes.createdBy" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $eq: ["$_id", "$$authorId"] },
                                        ...(req.user?.tenantId ? [{ $eq: ["$tenantId", new mongoose.Types.ObjectId(req.user.tenantId)] }] : []),
                                    ],
                                },
                            },
                        },
                    ],
                    as: "noteAuthor",
                },
            },
            { $unwind: { path: "$noteAuthor", preserveNullAndEmptyArrays: true } },
            {
                $lookup: {
                    from: "users",
                    let: { salesId: "$assignedSales" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $eq: ["$_id", "$$salesId"] },
                                        ...(req.user?.tenantId ? [{ $eq: ["$tenantId", new mongoose.Types.ObjectId(req.user.tenantId)] }] : []),
                                    ],
                                },
                            },
                        },
                    ],
                    as: "salesRep",
                },
            },
            { $unwind: { path: "$salesRep", preserveNullAndEmptyArrays: true } },
            ...(searchMatch ? [{ $match: searchMatch }] : []),
            { $sort: { "notes.createdAt": -1 } },
            {
                $facet: {
                    data: [
                        { $skip: skip },
                        { $limit: limit },
                        {
                            $project: {
                                _id: "$notes._id",
                                text: "$notes.text",
                                createdAt: "$notes.createdAt",
                                createdBy: {
                                    _id: "$noteAuthor._id",
                                    name: "$noteAuthor.name",
                                    role: "$noteAuthor.role",
                                },
                                member: {
                                    _id: "$_id",
                                    name: "$name",
                                    systemId: "$systemId",
                                    memberId: "$memberId",
                                    phones: "$phones",
                                    status: "$status",
                                    assignedSales: {
                                        _id: "$salesRep._id",
                                        name: "$salesRep.name",
                                        role: "$salesRep.role",
                                    },
                                },
                            },
                        },
                    ],
                    total: [{ $count: "count" }],
                },
            },
        ];

        const { withQueryMaxTime: withQueryMaxTimeNotes } = require("../config/queryBudgets");
        const result = await withQueryMaxTimeNotes(Member.aggregate(pipeline));
        const notes = result[0]?.data ?? [];
        const total = result[0]?.total[0]?.count ?? 0;

        res.status(200).json({
            count: total,
            notes,
            pagination: buildPagination(page, limit, total),
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const sameCategoryId = (a, b) => {
    const left = a == null || a === "" ? null : String(a._id || a);
    const right = b == null || b === "" ? null : String(b._id || b);
    return left === right;
};

const packageTermsDiffer = (basePkg, terms) => {
    const num = (v, def = 0) => (v != null && v !== "" ? Number(v) : def);
    const accessType = (v) => (v === "sessions" ? "sessions" : "unlimited");
    return (
        terms.name !== basePkg.name ||
        terms.activityType !== basePkg.activityType ||
        !sameCategoryId(terms.categoryId, basePkg.categoryId) ||
        terms.duration !== basePkg.duration ||
        accessType(terms.accessType) !== accessType(basePkg.accessType) ||
        num(terms.sessionLimit) !== num(basePkg.sessionLimit) ||
        num(terms.price) !== basePkg.price ||
        num(terms.freezeLimitDays) !== (basePkg.freezeLimitDays ?? 0) ||
        num(terms.invitationLimit) !== (basePkg.invitationLimit ?? 0) ||
        num(terms.renewalDiscountPercent) !== (basePkg.renewalDiscountPercent ?? 0) ||
        promotionsDiffer(basePkg.promotions, terms.promotions)
    );
};

// ─── Assign package directly (Accountant only — no approval) ───────────────
const assignPackage = async (req, res) => {
    try {
        const {
            packageId,
            name,
            activityType,
            categoryId,
            duration,
            accessType,
            sessionLimit,
            price,
            freezeLimitDays,
            invitationLimit,
            renewalDiscountPercent,
            pricePaid,
            discountPercent,
            startDate,
            endDate: endDateOverride,
            ptSessionsExpDate,
            upgrade,
            paymentPlan: paymentPlanInput,
            shareAsShared,
            sharePartner,
            sharePartners,
            promotions: rawPromotions,
            manualMemberId,
            // Set when reception sells a package a member asked for in the app.
            appOrderId,
        } = req.body;

        if (!packageId) {
            return res.status(400).json({ message: "Package ID is required" });
        }
        if (!name?.trim()) {
            return res.status(400).json({ message: "Package name is required" });
        }
        if (!duration) {
            return res.status(400).json({ message: "Duration is required" });
        }
        if (pricePaid == null || pricePaid === "") {
            return res.status(400).json({ message: "Price paid is required" });
        }
        if (Number(pricePaid) <= 0) {
            return res.status(400).json({ message: "Price paid must be greater than zero" });
        }

        const paymentMode = paymentPlanInput?.mode || "full";

        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        // A hand-entered Member ID is claimed up front so the automatic one is skipped.
        try {
            await applyManualMemberId(member, manualMemberId);
        } catch (idErr) {
            if (!isManualMemberIdError(idErr)) throw idErr;
            return res.status(idErr.statusCode).json(manualMemberIdErrorPayload(idErr));
        }

        // The desk branch is recorded on the sale for reporting only. It does not tie
        // the member to a branch; the package decides where it can be used.
        const saleLoc = await resolveSaleLocationId(req, req.body?.locationId);
        if (saleLoc.error) {
            return res.status(saleLoc.status || 400).json({
                code: saleLoc.code,
                message: saleLoc.error,
            });
        }
        const deskLocationRaw = saleLoc.locationId;


        if (member.isBlocked) {
            return res.status(403).json({ message: "Cannot assign package — member is blocked" });
        }

        const PackageExceptionRequest = require("../models/PackageExceptionRequest");
        const pending = await PackageExceptionRequest.findOne({ member: member._id, status: "pending" });
        if (pending) {
            return res.status(400).json({ message: "This member has a pending package exception awaiting approval" });
        }

        const basePkg = await Package.findById(packageId);
        if (!basePkg || !basePkg.isActive || basePkg.hasException) {
            return res.status(400).json({ message: "Package not found or unavailable" });
        }

        const wantsShared = isEffectivelyShared({
            catalogPackage: basePkg,
            shareAsShared: Boolean(shareAsShared),
        });
        try {
            assertSharedFeatureOrThrow(req.tenant, req.plan, wantsShared);
        } catch (featureErr) {
            return res.status(featureErr.statusCode || 403).json({
                code: featureErr.code || "FEATURE_NOT_IN_PLAN",
                message: featureErr.message,
            });
        }
        const sharedMemberCount = wantsShared
            ? resolveSharedMemberCount({ catalogPackage: basePkg })
            : 2;
        const partnerPayloads = normalizeSharePartnersPayload({ sharePartner, sharePartners });
        if (wantsShared && partnerPayloads.length !== sharedMemberCount - 1) {
            const needed = sharedMemberCount - 1;
            return res.status(400).json({
                message: `Shared packages require exactly ${needed} share partner${needed === 1 ? "" : "s"}`,
            });
        }

        const resolvedAccessType = (accessType ?? basePkg.accessType) === "sessions"
            ? "sessions"
            : "unlimited";
        const resolvedSessionLimit = resolvedAccessType === "sessions"
            ? Math.max(0, Number(sessionLimit ?? basePkg.sessionLimit) || 0)
            : 0;
        if (resolvedAccessType === "sessions" && resolvedSessionLimit < 1) {
            return res.status(400).json({ message: "Session limit must be at least 1 for session packages" });
        }

        const promotionsInput = rawPromotions !== undefined ? rawPromotions : basePkg.promotions;
        const promotionsRefError = await assertPromotionRefsValid(promotionsInput);
        if (promotionsRefError) {
            return res.status(400).json({ message: promotionsRefError });
        }
        const resolvedPromotions = await enrichPromotionNames(promotionsInput);

        const assignActivityType = activityType ?? basePkg.activityType ?? "gym";
        const assignCategoryId = assignActivityType === "sessions"
            ? (categoryId ?? basePkg.categoryId ?? null)
            : null;
        if (assignActivityType === "sessions" && !assignCategoryId) {
            return res.status(400).json({ message: "Category is required when activity type is sessions" });
        }

        const terms = {
            name: name.trim(),
            activityType: assignActivityType,
            categoryId: assignCategoryId,
            duration,
            accessType: resolvedAccessType,
            sessionLimit: resolvedSessionLimit,
            price: price != null && price !== "" ? Number(price) : basePkg.price,
            freezeLimitDays: Number(freezeLimitDays) || 0,
            invitationLimit: Number(invitationLimit) || 0,
            renewalDiscountPercent: Number(renewalDiscountPercent) || 0,
            isShared: wantsShared,
            sharedMemberCount: wantsShared ? sharedMemberCount : 2,
            promotions: resolvedPromotions,
        };

        // The amount taken can be discounted but never more than the package price
        // (a typo like 99999 on a 1200 package would otherwise be booked as revenue).
        if (Number.isFinite(terms.price) && Number(pricePaid) > terms.price + 0.005) {
            return res.status(400).json({
                code: "PRICE_PAID_ABOVE_PACKAGE_PRICE",
                message: `Price paid (${Number(pricePaid)}) cannot be more than the package price (${terms.price})`,
            });
        }

        const {
            buildDepositPaymentPlan,
            buildInstallmentPaymentPlan,
            buildFullPaymentPlan,
        } = require("../services/billing/memberPaymentPlan");
        // Deposit / full can be built before start resolution; installments need start for dueAt.
        let builtPaymentPlan = undefined;
        if (paymentMode === "deposit") {
            try {
                const initialPaidAtRaw = paymentPlanInput?.deposit?.initialPaidAt;
                const initialPaidAt = initialPaidAtRaw
                    ? new Date(initialPaidAtRaw)
                    : new Date();
                if (Number.isNaN(initialPaidAt.getTime())) {
                    return res.status(400).json({ message: "Invalid first deposit date" });
                }
                builtPaymentPlan = buildDepositPaymentPlan({
                    listPrice: paymentPlanInput?.listPrice ?? terms.price,
                    amountPaid: paymentPlanInput?.deposit?.initialPaid ?? pricePaid,
                    percent: paymentPlanInput?.deposit?.initialPercent,
                    settleBy: paymentPlanInput?.deposit?.settleBy,
                    settleByMode: paymentPlanInput?.deposit?.settleByMode,
                    periodDays: paymentPlanInput?.deposit?.periodDays,
                    method: paymentPlanInput?.method,
                    recordedBy: req.user.id,
                    now: initialPaidAt,
                });
            } catch (planErr) {
                return res.status(planErr.statusCode || 400).json({
                    code: planErr.code,
                    message: planErr.message,
                });
            }
        } else if (paymentMode === "full") {
            try {
                builtPaymentPlan = buildFullPaymentPlan({
                    listPrice: paymentPlanInput?.listPrice ?? terms.price,
                    amountPaid: pricePaid,
                    method: paymentPlanInput?.method,
                    recordedBy: req.user.id,
                });
            } catch (planErr) {
                return res.status(planErr.statusCode || 400).json({
                    code: planErr.code,
                    message: planErr.message,
                });
            }
        }

        let packageToAssign = basePkg._id;
        let packageName = basePkg.name;
        let snapshotSource = {
            ...terms,
            hasException: false,
            isShared: wantsShared,
            sharedMemberCount: wantsShared ? sharedMemberCount : 2,
            free_pt_sessions: basePkg.free_pt_sessions || 0,
            description: basePkg.description ?? null,
            locationScope: basePkg.locationScope || "all",
            eligibleLocationIds: basePkg.eligibleLocationIds || [],
            includesOpenGym: basePkg.includesOpenGym,
            opensAllSessions: basePkg.opensAllSessions,
            opensSessionIds: basePkg.opensSessionIds,
            opensCategoryIds: basePkg.opensCategoryIds,
            sessionCredits: basePkg.sessionCredits,
            promotions: resolvedPromotions,
        };

        if (packageTermsDiffer(basePkg, terms) || (wantsShared && !basePkg.isShared)) {
            const exceptionPkg = await Package.create({
                name: terms.name,
                activityType: terms.activityType,
                categoryId: terms.categoryId,
                duration: terms.duration,
                accessType: terms.accessType,
                sessionLimit: terms.sessionLimit,
                price: terms.price,
                freezeLimitDays: terms.freezeLimitDays,
                invitationLimit: terms.invitationLimit,
                renewalDiscountPercent: terms.renewalDiscountPercent,
                locationScope: basePkg.locationScope || "all",
                eligibleLocationIds: basePkg.eligibleLocationIds || [],
                isShared: wantsShared,
                sharedMemberCount: wantsShared ? sharedMemberCount : 2,
                promotions: resolvedPromotions,
                ...classAccessTerms(basePkg),
                free_pt_sessions: basePkg.free_pt_sessions || 0,
                description: basePkg.description ?? null,
                isActive: true,
                hasException: true,
                basedOn: basePkg._id,
                forMember: member._id,
                createdBy: req.user.id,
            });
            packageToAssign = exceptionPkg._id;
            packageName = exceptionPkg.name;
            snapshotSource = {
                ...(typeof exceptionPkg.toObject === "function" ? exceptionPkg.toObject() : exceptionPkg),
                promotions: resolvedPromotions,
            };
        }

        const now = new Date();
        const upgrading = Boolean(upgrade);

        const resolvedStart = resolveNextPackageStart({
            subscriptions: member.subscriptions,
            startDate,
            upgrade: upgrading,
            now,
            activityType: assignActivityType,
            categoryId: assignCategoryId,
        });
        if (resolvedStart.error) {
            return res.status(400).json({ message: resolvedStart.error });
        }
        const start = resolvedStart.start;

        if (paymentMode === "installments") {
            try {
                const meta = paymentPlanInput?.installmentScheduleMeta || {};
                builtPaymentPlan = buildInstallmentPaymentPlan({
                    listPrice: paymentPlanInput?.listPrice ?? terms.price,
                    initialPaid: pricePaid,
                    rows: paymentPlanInput?.installments || null,
                    count: meta.count,
                    dueMode: meta.dueMode || "equal_splits",
                    dayOfMonth: meta.dayOfMonth,
                    startDate: start,
                    method: paymentPlanInput?.method,
                    recordedBy: req.user.id,
                });
            } catch (planErr) {
                return res.status(planErr.statusCode || 400).json({
                    code: planErr.code,
                    message: planErr.message,
                });
            }
        }

        const overlapError = upgrading
            ? null
            : validateNoOverlappingSubscription(
                member.subscriptions,
                start,
                now,
                assignActivityType,
                assignCategoryId
            );
        if (overlapError) {
            return res.status(400).json({ message: overlapError });
        }

        let endDate = calcEndDate(start, terms.duration);
        if (endDateOverride != null && endDateOverride !== "") {
            const customEnd = new Date(endDateOverride);
            if (Number.isNaN(customEnd.getTime())) {
                return res.status(400).json({ message: "Invalid end date" });
            }
            if (!(customEnd > start)) {
                return res.status(400).json({ message: "End date must be after start date" });
            }
            endDate = customEnd;
        }
        // Unlimited shared: concurrent equal windows (duration ÷ N). Sessions keep full window.
        endDate = resolveSharedSaleEndDate({
            startDate: start,
            fullEndDate: endDate,
            wantsShared,
            accessType: terms.accessType,
            sharedMemberCount,
        });
        const hadSubscription = member.subscriptions?.length > 0;
        const cashPaid = builtPaymentPlan
            ? Number(builtPaymentPlan.amountPaidTotal)
            : Number(pricePaid);
        // Deposit packages only become usable after the 2nd deposit settles.
        const depositPending = builtPaymentPlan?.mode === "deposit"
            && !["settled", "waived"].includes(builtPaymentPlan.status)
            && (Number(builtPaymentPlan.balanceDue) || 0) > 0.001;
        const startsNowOrPast = !depositPending && start <= new Date();
        const assignmentLabel = upgrading ? "upgraded" : "assigned";
        const snapshot = buildPackageSnapshot({
            ...snapshotSource,
            isShared: wantsShared || Boolean(snapshotSource?.isShared),
            sharedMemberCount: wantsShared ? sharedMemberCount : 2,
        });

        let secondaryMembers = [];
        let sharedGroup = null;

        if (wantsShared) {
            let partnerResults;
            try {
                partnerResults = await resolveSharePartners(partnerPayloads, {
                    primaryMember: member,
                    actorId: req.user.id,
                    tenantId: req.user.tenantId,
                    sharedMemberCount,
                    helpers: {
                        findMemberByIdentifier,
                        createMemberRecord,
                        generateSystemId,
                        assertPhoneAvailable,
                        resolveSalesAssignee,
                    },
                });
            } catch (partnerErr) {
                return res.status(partnerErr.statusCode || 400).json({ message: partnerErr.message });
            }

            for (const partnerResult of partnerResults) {
                const secondaryMember = partnerResult.partner;
                const secondaryOverlap = upgrading
                    ? null
                    : validateNoOverlappingSubscription(
                        secondaryMember.subscriptions,
                        start,
                        now,
                        assignActivityType,
                        assignCategoryId
                    );
                if (secondaryOverlap) {
                    return res.status(400).json({
                        message: `Share partner ${secondaryMember.name || ""}: ${secondaryOverlap}`.trim(),
                    });
                }
            }

            const primarySubscriptionId = await generateSubscriptionId();
            const secondaryEntries = [];
            for (const partnerResult of partnerResults) {
                secondaryEntries.push({
                    member: partnerResult.partner,
                    subscriptionId: await generateSubscriptionId(),
                });
            }
            secondaryMembers = secondaryEntries.map((e) => e.member);

            sharedGroup = await enrollSharedOnMembers({
                primaryMember: member,
                secondaryMembers: secondaryEntries,
                packageToAssign,
                snapshot,
                startDate: start,
                endDate,
                cashPaid,
                discountPercent: Number(discountPercent) || 0,
                paymentPlan: builtPaymentPlan,
                createdBy: req.user.id,
                approvedBy: req.user.id,
                salesManager: null,
                isRenewal: hadSubscription,
                isUpgrade: upgrading,
                primarySubscriptionId,
                startsNowOrPast,
                generateMemberId,
                generateBarcode,
                locationId: deskLocationRaw,
            });
            const partnerNames = secondaryMembers
                .map((p) => `${p.name} (S${p.systemId})`)
                .join(", ");
            member.userlog.push({
                type: hadSubscription ? "renewal" : "other",
                text: `Shared package ${assignmentLabel}: ${packageName} with ${partnerNames}`,
                createdBy: req.user.id,
            });
            for (const secondaryMember of secondaryMembers) {
                secondaryMember.userlog = secondaryMember.userlog || [];
                secondaryMember.userlog.push({
                    type: "other",
                    text: `Shared package received with ${member.name} (S${member.systemId}): ${packageName}`,
                    createdBy: req.user.id,
                });
                secondaryMember.PT_sessions =
                    (secondaryMember.PT_sessions || 0) + (basePkg.free_pt_sessions || 0);
            }
            member.PT_sessions = (member.PT_sessions || 0) + (basePkg.free_pt_sessions || 0);
        } else {
            await addSubscriptionToMember(member, {
                locationId: deskLocationRaw,
                packageId: packageToAssign,
                snapshot,
                startDate: start,
                endDate,
                pricePaid: cashPaid,
                discountPercent,
                paymentPlan: builtPaymentPlan,
                actorId: req.user.id,
                isRenewal: hadSubscription,
                isUpgrade: upgrading,
                startsNowOrPast,
                freePtSessions: basePkg.free_pt_sessions || 0,
                logText: packageTermsDiffer(basePkg, terms)
                    ? `Package ${assignmentLabel} (exception): ${packageName}`
                    : `Package ${assignmentLabel}: ${packageName}`,
            });
        }

        if (ptSessionsExpDate) {
            const ptExpDate = new Date(ptSessionsExpDate);

            const startDay = new Date(start);
            startDay.setHours(0, 0, 0, 0);

            const expDay = new Date(ptExpDate);
            expDay.setHours(0, 0, 0, 0);

            if (expDay < startDay) {
                return res.status(400).json({
                    message: "PT sessions expiration date must be on or after the package start date",
                });
            }

            member.PT_sessions_expDate = ptExpDate;
        }

        const primarySub = member.subscriptions?.[member.subscriptions.length - 1];
        if (primarySub && resolvedPromotions.length) {
            try {
                await fulfillPackagePromotions({
                    member,
                    primarySubscription: primarySub,
                    promotions: resolvedPromotions,
                    actorId: req.user.id,
                    locationId: deskLocationRaw,
                    startDate: start,
                    note: `Package promotion · ${packageName}`,
                });
            } catch (promoErr) {
                return res.status(promoErr.statusCode || 400).json({
                    code: promoErr.code,
                    message: promoErr.message,
                });
            }
        }

        for (const secondaryMember of secondaryMembers) {
            await secondaryMember.save();
        }
        await member.save();

        let appOrder = null;
        if (appOrderId) {
            const newSub = member.subscriptions[member.subscriptions.length - 1];
            appOrder = await fulfilPackageOrder({
                orderId: appOrderId,
                memberId: member._id,
                subscriptionId: newSub?._id || null,
                userId: req.user.id,
            });
        }

        publishLive(req.user.tenantId, {
            type: "member",
            message: `${member.name} is now on ${name.trim()} · ${member.status}`,
            systemId: member.systemId,
            memberName: member.name,
            status: member.status,
            packageName: name.trim(),
        });

        await writeAudit({
            action: "package_assigned",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: {
                packageName,
                packageId: packageToAssign,
                shared: Boolean(sharedGroup),
                sharedGroupId: sharedGroup?._id || null,
                sharePartnerIds: secondaryMembers.map((p) => p._id),
                sharePartnerId: secondaryMembers[0]?._id || null,
            },
            req,
        });

        res.status(200).json({
            message: "Package assigned successfully",
            member,
            ...(appOrder ? { appOrder: { id: String(appOrder._id), orderNo: appOrder.orderNo, status: appOrder.status } } : {}),
            ...(secondaryMembers.length
                ? {
                    sharePartner: secondaryMembers[0],
                    sharePartners: secondaryMembers,
                }
                : {}),
            ...(sharedGroup ? { sharedGroupId: sharedGroup._id } : {}),
        });
    } catch (error) {
        if (req.body?.manualMemberId != null && sequence.isDuplicateKeyError(error, ["memberId"])) {
            return res.status(409).json({
                code: "MEMBER_ID_TAKEN",
                message: `Member ID ${req.body.manualMemberId} is already in use.`,
                field: "memberId",
            });
        }
        res.status(error.statusCode || 500).json({
            code: error.code,
            message: error.message,
        });
    }
};

/**
 * Edit an already-assigned open subscription (Owner / GM / Sales Manager).
 * Updates packageSnapshot terms and/or pricePaid / dates. Rejects closed or signed contracts.
 */
const updateSubscription = async (req, res) => {
    try {
        const {
            name,
            activityType,
            categoryId,
            duration,
            accessType,
            sessionLimit,
            price,
            freezeLimitDays,
            invitationLimit,
            renewalDiscountPercent,
            description,
            pricePaid,
            discountPercent,
            startDate,
            endDate,
            salesPersonId,
            reason,
        } = req.body;

        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        const ref = String(req.params.subscriptionId);
        const sub = (member.subscriptions || []).find(
            (s) => String(s._id) === ref || (s.subscriptionId != null && String(s.subscriptionId) === ref)
        );
        if (!sub) {
            return res.status(404).json({ message: "Subscription not found" });
        }
        if (isClosedSubscription(sub) || isTransferredAway(sub)) {
            return res.status(400).json({ message: "Cannot edit a refunded, cancelled, or transferred package" });
        }

        const termPatchRequested = [
            name, activityType, categoryId, duration, accessType, sessionLimit, price, freezeLimitDays, invitationLimit,
            renewalDiscountPercent, description, pricePaid, discountPercent, startDate, endDate,
        ].some((value) => value !== undefined);

        const ContractSignature = require("../models/ContractSignature");
        const signed = await ContractSignature.exists({ subscription: sub._id });
        if (signed && termPatchRequested) {
            return res.status(409).json({
                code: "CONTRACT_ALREADY_SIGNED",
                message: "This package has a signed contract and cannot be edited",
            });
        }

        let salesPersonName = null;
        if (salesPersonId !== undefined) {
            if (salesPersonId === null) {
                sub.salesManager = null;
            } else {
                const salesPerson = await User.findById(salesPersonId).select("name role");
                if (!salesPerson || !SALES_ASSIGNEE_ROLES.includes(salesPerson.role)) {
                    return res.status(400).json({ message: "Select a valid sales person" });
                }
                sub.salesManager = salesPerson._id;
                salesPersonName = salesPerson.name;
            }
        }

        let nextSnapshot = resolveSubscriptionPackage(sub) || {};
        let nextStart = sub.startDate ? new Date(sub.startDate) : null;
        let nextEnd = sub.endDate ? new Date(sub.endDate) : null;
        let nextPricePaid = Number(sub.pricePaid);
        let nextDiscount = Number(sub.discountPercent) || 0;

        if (termPatchRequested) {
            const currentTerms = resolveSubscriptionPackage(sub) || {};
            const nextAccessType = accessType !== undefined
                ? (accessType === "sessions" ? "sessions" : "unlimited")
                : (currentTerms.accessType === "sessions" ? "sessions" : "unlimited");
            const nextSessionLimit = nextAccessType === "sessions"
                ? Math.max(0, Number(
                    sessionLimit !== undefined ? sessionLimit : currentTerms.sessionLimit
                ) || 0)
                : 0;
            if (nextAccessType === "sessions" && nextSessionLimit < 1) {
                return res.status(400).json({ message: "Session limit must be at least 1 for session packages" });
            }
            const usedSessions = Number(sub.sessionsUsed) || 0;
            if (nextAccessType === "sessions" && nextSessionLimit < usedSessions) {
                return res.status(400).json({
                    message: `Session limit cannot be below sessions already used (${usedSessions})`,
                });
            }

            const nextActivityType = activityType !== undefined
                ? activityType
                : (currentTerms.activityType || "gym");
            const nextCategoryId = nextActivityType === "sessions"
                ? (categoryId !== undefined ? categoryId : (currentTerms.categoryId || null))
                : null;
            if (nextActivityType === "sessions" && !nextCategoryId) {
                return res.status(400).json({ message: "Category is required when activity type is sessions" });
            }

            const termsChanged = packageTermsDiffer(currentTerms, {
                name: name !== undefined ? String(name).trim() : currentTerms.name,
                activityType: nextActivityType,
                categoryId: nextCategoryId,
                duration: duration !== undefined ? duration : currentTerms.duration,
                accessType: nextAccessType,
                sessionLimit: nextSessionLimit,
                price: price !== undefined ? Number(price) : (Number(currentTerms.price) || 0),
                freezeLimitDays: freezeLimitDays !== undefined
                    ? Number(freezeLimitDays)
                    : (Number(currentTerms.freezeLimitDays) || 0),
                invitationLimit: invitationLimit !== undefined
                    ? Number(invitationLimit)
                    : (Number(currentTerms.invitationLimit) || 0),
                renewalDiscountPercent: renewalDiscountPercent !== undefined
                    ? Number(renewalDiscountPercent)
                    : (Number(currentTerms.renewalDiscountPercent) || 0),
            });

            nextSnapshot = buildPackageSnapshot({
                ...currentTerms,
                name: name !== undefined ? String(name).trim() : currentTerms.name,
                activityType: nextActivityType,
                categoryId: nextCategoryId,
                duration: duration !== undefined ? duration : currentTerms.duration,
                accessType: nextAccessType,
                sessionLimit: nextSessionLimit,
                price: price !== undefined ? Number(price) : (Number(currentTerms.price) || 0),
                freezeLimitDays: freezeLimitDays !== undefined
                    ? Number(freezeLimitDays)
                    : (Number(currentTerms.freezeLimitDays) || 0),
                invitationLimit: invitationLimit !== undefined
                    ? Number(invitationLimit)
                    : (Number(currentTerms.invitationLimit) || 0),
                renewalDiscountPercent: renewalDiscountPercent !== undefined
                    ? Number(renewalDiscountPercent)
                    : (Number(currentTerms.renewalDiscountPercent) || 0),
                description: description !== undefined ? description : (currentTerms.description ?? null),
                hasException: termsChanged ? true : Boolean(currentTerms.hasException),
                free_pt_sessions: currentTerms.free_pt_sessions || 0,
                locationScope: currentTerms.locationScope || "all",
                eligibleLocationIds: currentTerms.eligibleLocationIds || [],
            });

            if (!nextSnapshot?.name || !nextSnapshot?.duration) {
                return res.status(400).json({ message: "Package name and duration are required" });
            }

            const now = new Date();
            nextStart = startDate != null && startDate !== ""
                ? new Date(startDate)
                : new Date(sub.startDate);
            if (Number.isNaN(nextStart.getTime())) {
                return res.status(400).json({ message: "Invalid start date" });
            }

            if (endDate != null && endDate !== "") {
                nextEnd = new Date(endDate);
                if (Number.isNaN(nextEnd.getTime())) {
                    return res.status(400).json({ message: "Invalid end date" });
                }
            } else if (duration !== undefined && duration !== currentTerms.duration) {
                nextEnd = calcEndDate(nextStart, nextSnapshot.duration);
            } else if (startDate != null && startDate !== "" && duration === undefined) {
                const prevStart = new Date(sub.startDate);
                const prevEnd = new Date(sub.endDate);
                const spanMs = prevEnd.getTime() - prevStart.getTime();
                nextEnd = Number.isFinite(spanMs) && spanMs > 0
                    ? new Date(nextStart.getTime() + spanMs)
                    : calcEndDate(nextStart, nextSnapshot.duration);
            } else {
                nextEnd = new Date(sub.endDate);
            }

            if (!(nextEnd > nextStart)) {
                return res.status(400).json({ message: "End date must be after start date" });
            }

            const coversNow = nextStart <= now && nextEnd > now;
            if (coversNow) {
                const freezeUsed = Number(member.freezeDaysUsed) || 0;
                if (nextSnapshot.freezeLimitDays < freezeUsed) {
                    return res.status(400).json({
                        message: `Freeze limit cannot be below days already used (${freezeUsed})`,
                    });
                }
                const invitesUsed = Number(member.invitationsUsed) || 0;
                if (nextSnapshot.invitationLimit < invitesUsed) {
                    return res.status(400).json({
                        message: `Invitation slots cannot be below invitations already used (${invitesUsed})`,
                    });
                }
            }

            nextPricePaid = pricePaid !== undefined ? Number(pricePaid) : Number(sub.pricePaid);
            if (!Number.isFinite(nextPricePaid) || nextPricePaid < 0) {
                return res.status(400).json({ message: "Price paid must be a non-negative number" });
            }
            const refundedSoFar = Number(sub.refundAmount) || 0;
            if (nextPricePaid < refundedSoFar) {
                return res.status(400).json({
                    message: `Price paid cannot be below refunds already issued (${refundedSoFar})`,
                });
            }

            nextDiscount = discountPercent !== undefined
                ? Number(discountPercent)
                : (Number(sub.discountPercent) || 0);
            if (!Number.isFinite(nextDiscount) || nextDiscount < 0 || nextDiscount > 100) {
                return res.status(400).json({ message: "Discount percent must be between 0 and 100" });
            }

            sub.packageSnapshot = nextSnapshot;
            sub.startDate = nextStart;
            sub.endDate = nextEnd;
            sub.pricePaid = nextPricePaid;
            sub.discountPercent = nextDiscount;
        }

        if (typeof member.markModified === "function") member.markModified("subscriptions");

        const note = String(reason || "").trim();
        const packageLabel = nextSnapshot?.name || resolveSubscriptionPackage(sub)?.name || "package";
        const salesNote = salesPersonId !== undefined
            ? (salesPersonId === null
                ? "sales person cleared"
                : `sales person set to ${salesPersonName || salesPersonId}`)
            : null;
        const summaryParts = [
            termPatchRequested ? `Package edited: ${packageLabel}` : null,
            salesNote,
            note || null,
        ].filter(Boolean);
        member.userlog = member.userlog || [];
        member.userlog.push({
            type: "other",
            text: summaryParts.join(" — "),
            createdBy: req.user.id,
        });

        await member.save();

        await writeAudit({
            action: "subscription_updated",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: {
                subscriptionId: sub.subscriptionId ?? String(sub._id),
                packageName: packageLabel,
                salesPersonId: salesPersonId !== undefined ? salesPersonId : undefined,
                reason: note || null,
            },
            req,
        });

        res.status(200).json({ message: "Package updated successfully", member });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/** Managerial accept/deny after a package is already on the member. */
const reviewSubscription = async (req, res) => {
    try {
        const { decision, reason } = req.body;
        const reviewReason = String(reason || "").trim() || null;

        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        const ref = String(req.params.subscriptionId);
        const sub = (member.subscriptions || []).find(
            (s) => String(s._id) === ref || (s.subscriptionId != null && String(s.subscriptionId) === ref)
        );
        if (!sub) {
            return res.status(404).json({ message: "Subscription not found" });
        }
        if (!isUnderReview(sub)) {
            return res.status(400).json({
                message: "This contract is not awaiting review",
                reviewStatus: getReviewStatus(sub),
            });
        }
        if (isClosedSubscription(sub) || isTransferredAway(sub)) {
            return res.status(400).json({
                message: "Cannot review a refunded, cancelled, or transferred package",
            });
        }

        const now = new Date();
        const pkgName = sub.packageSnapshot?.name || "Package";
        member.userlog = member.userlog || [];

        if (decision === "accept") {
            sub.reviewStatus = "accepted";
            sub.reviewedBy = req.user.id;
            sub.reviewedAt = now;
            sub.reviewReason = reviewReason;
            if (typeof member.markModified === "function") member.markModified("subscriptions");

            member.userlog.push({
                type: "other",
                text: reviewReason
                    ? `Contract review accepted: ${pkgName} — ${reviewReason}`
                    : `Contract review accepted: ${pkgName}`,
                createdBy: req.user.id,
            });

            await member.save();

            await writeAudit({
                action: "subscription_review_accepted",
                actor: req.user.id,
                actorRole: req.user.role,
                targetType: "member",
                targetId: member._id,
                meta: {
                    subscriptionId: sub.subscriptionId ?? String(sub._id),
                    packageName: pkgName,
                    reason: reviewReason,
                },
                req,
            });

            return res.status(200).json({
                message: "Contract accepted",
                reviewStatus: sub.reviewStatus,
                member,
            });
        }

        // deny → close like a full remaining refund
        const currency = req.tenant?.settings?.locale?.currency || "EGP";
        const pricePaid = finiteNumber(sub.pricePaid) ?? 0;
        const alreadyRefunded = finiteNumber(sub.refundAmount) ?? 0;
        const refundAmount = Math.max(0, pricePaid - alreadyRefunded);
        const firstRefund = alreadyRefunded <= 0 && !sub.refunded;
        const denyReason = reviewReason || "Contract review denied";

        sub.reviewStatus = "denied";
        sub.reviewedBy = req.user.id;
        sub.reviewedAt = now;
        sub.reviewReason = denyReason;

        if (refundAmount > 0) {
            sub.refundAmount = alreadyRefunded + refundAmount;
        }
        sub.refundReason = denyReason;
        sub.refundedBy = req.user.id;
        sub.refundedAt = now;
        sub.refunded = true;
        sub.cancelled = true;
        sub.cancelledAt = now;
        sub.cancelledBy = req.user.id;
        sub.subscriptionStatus = "cancelled";
        closeRefundedSubscription(sub, now);
        if (typeof member.markModified === "function") member.markModified("subscriptions");

        await closeSharedGroupWithPartner(sub, {
            actorId: req.user.id,
            now,
            cancelReason: denyReason,
            skipMemberId: member._id,
            markRefunded: true,
            clawbackFreePt: firstRefund,
        });

        settleMembershipAfterPackageRefund(member, now, req.user.id);

        if (firstRefund) {
            const freePt = Number(sub.packageSnapshot?.free_pt_sessions) || 0;
            if (freePt > 0) {
                member.PT_sessions = Math.max(0, (member.PT_sessions || 0) - freePt);
            }
        }

        member.userlog.push({
            type: "other",
            text: refundAmount > 0
                ? `Contract review denied: ${pkgName}. Treated as refund ${refundAmount} ${currency}: ${denyReason}`
                : `Contract review denied: ${pkgName}: ${denyReason}`,
            createdBy: req.user.id,
        });

        await member.save();

        await writeAudit({
            action: "subscription_review_denied",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: {
                subscriptionId: sub.subscriptionId ?? String(sub._id),
                packageName: pkgName,
                refundAmount,
                reason: denyReason,
                currency,
            },
            req,
        });

        return res.status(200).json({
            message: "Contract denied",
            reviewStatus: sub.reviewStatus,
            refundAmount: sub.refundAmount,
            member,
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ─── Upload National ID (Accountant only) ─────────────────────────────────────
const uploadNationalId = async (req, res) => {
    try {
        if (!["Accountant", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only accountants, general managers, and owners can upload national IDs" });
        }

        const identifier = req.params.memberId;
        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        if (!req.file) {
            return res.status(400).json({ message: "National ID file is required" });
        }

        let idFileName;
        try {
            await assertAllowedUpload(req.file);
            await storageService.persistUpload(member.tenantId || req.user.tenantId, req.file);
            idFileName = path.basename(req.file.filename);
        } catch (err) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(err.statusCode || 400).json({ message: err.message });
        }

        if (member.nationalId) {
            await storageService.deleteFile(member.tenantId || req.user.tenantId, member.nationalId);
        }

        member.nationalId = idFileName;
        await member.save();

        res.json({ message: "National ID uploaded", nationalId: member.nationalId });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const uploadProfilePhoto = async (req, res) => {
    try {
        if (!["Receptionist", "Accountant", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only receptionists, accountants, general managers, and owners can upload profile photos" });
        }

        const identifier = req.params.memberId;
        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        if (!req.file) {
            return res.status(400).json({ message: "Profile photo is required" });
        }

        let photoFileName;
        try {
            await assertAllowedImage(req.file);
            await storageService.persistUpload(member.tenantId || req.user.tenantId, req.file);
            photoFileName = path.basename(req.file.filename);
        } catch (err) {
            if (req.file?.path) fs.unlink(req.file.path, () => {});
            return res.status(err.statusCode || 400).json({ message: err.message });
        }

        // Remove previous photo file if present
        if (member.photo) {
            await storageService.deleteFile(member.tenantId || req.user.tenantId, member.photo);
        }

        member.photo = photoFileName;
        await member.save();

        await writeAudit({
            action: "member_photo_uploaded",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: { photo: photoFileName },
            req,
        });

        res.json({ message: "Profile photo uploaded", photo: member.photo });
    } catch (error) {
        if (req.file?.path) fs.unlink(req.file.path, () => {});
        res.status(500).json({ message: error.message });
    }
};

const deleteProfilePhoto = async (req, res) => {
    try {
        if (!["Receptionist", "Accountant", "Owner", "General Manager"].includes(req.user.role)) {
            return res.status(403).json({ message: "Only receptionists, accountants, general managers, and owners can delete profile photos" });
        }

        const scoped = await findScopedMember(req, req.params.memberId);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;
        if (!member.photo) {
            return res.status(404).json({ message: "Member does not have a profile photo" });
        }

        const photoName = path.basename(member.photo);
        member.photo = null;
        await member.save();

        await storageService.deleteFile(member.tenantId || req.user.tenantId, photoName);

        await writeAudit({
            action: "member_photo_deleted",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            req,
        });

        res.json({ message: "Profile photo deleted", photo: null });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
////////////////// deactivate alert////////////////////
const deactivateAlert = async (req, res) => {
    try {
        const identifier = req.params.memberId;
        const alertId = req.params.alertId;

        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        const alert = member.alert.id(alertId);
        if (!alert) {
            return res.status(404).json({ message: "Alert not found" });
        }

        alert.active = false;
        await member.save();

        res.json({ message: "Alert deactivated", alert });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// ─── Block Member ─────────────────────────────────────────────────────────────//
const blockMember = async (req, res) => {
    try {
        const identifier = req.params.memberId;
        const { reason } = req.body;

        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        if (member.isBlocked) {
            const label = isTimedSuspension(member) ? "suspended" : "blocked";
            return res.status(400).json({ message: `Member is already ${label}` });
        }

        member.isBlocked = true;
        member.restrictionType = "lock";
        member.suspendedUntil = null;
        member.blockedReason = reason || null;
        member.blockedBy = req.user.id;
        member.blockedAt = new Date();

        member.userlog.push({
            type: "other",
            text: `Member locked${reason ? `: ${reason}` : ""}`,
            createdBy: req.user.id,
        });

        await member.save();
        publishLive(req.user.tenantId, {
            type: "member",
            message: `${member.name} was locked`,
            systemId: member.systemId,
            memberName: member.name,
            status: "blocked",
        });
        res.json({ message: "Member locked", member });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ─── Unblock Member ───────────────────────────────────────────────────────────//
const unblockMember = async (req, res) => {
    try {
        const identifier = req.params.memberId;

        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        if (!member.isBlocked) {
            return res.status(400).json({ message: "Member is not blocked or suspended" });
        }

        const wasSuspend = isTimedSuspension(member);
        clearRestrictionFields(member);

        member.userlog.push({
            type: "other",
            text: wasSuspend ? "Member suspension lifted" : "Member unlocked",
            createdBy: req.user.id,
        });

        await member.save();
        publishLive(req.user.tenantId, {
            type: "member",
            message: wasSuspend ? `${member.name} suspension was lifted` : `${member.name} was unlocked`,
            systemId: member.systemId,
            memberName: member.name,
            status: member.status,
        });
        res.json({ message: wasSuspend ? "Member unsuspended" : "Member unlocked", member });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const suspendMember = async (req, res) => {
    try {
        const identifier = req.params.memberId;
        const { suspendedUntil, reason } = req.body;

        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        const until = new Date(suspendedUntil);
        if (Number.isNaN(until.getTime())) {
            return res.status(400).json({ message: "Invalid suspension end date" });
        }
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (until < today) {
            return res.status(400).json({ message: "Suspension end date must be today or later" });
        }

        if (member.isBlocked && member.restrictionType === "lock") {
            return res.status(400).json({ message: "Member is locked — unlock before suspending" });
        }

        member.isBlocked = true;
        member.restrictionType = "suspend";
        member.suspendedUntil = until;
        member.blockedReason = reason || null;
        member.blockedBy = req.user.id;
        member.blockedAt = new Date();

        member.userlog.push({
            type: "other",
            text: `Member suspended until ${until.toISOString().slice(0, 10)}${reason ? `: ${reason}` : ""}`,
            createdBy: req.user.id,
        });

        await member.save();
        publishLive(req.user.tenantId, {
            type: "member",
            message: `${member.name} was suspended`,
            systemId: member.systemId,
            memberName: member.name,
            status: "suspended",
        });
        res.json({ message: "Member suspended", member });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const sessionCheckIn_for_couch = async (req, res) => {
    try {
        if(req.user.role==="Coach"){
            const { memberId } = req.body;
            const scoped = await findScopedMember(req, memberId);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;
            // A coach can only use PT sessions of their own clients (the session is credited
            // to the assigned coach, and it blocks that coach's check-in for the day).
            const assignedCoach = member.current_couch ? String(member.current_couch._id || member.current_couch) : null;
            if (assignedCoach !== String(req.user.id)) {
                return res.status(403).json({
                    code: "PT_NOT_ASSIGNED_COACH",
                    message: "This member is not one of your PT clients",
                });
            }
            if (member.couch_subscription_status !== "active") {
                return res.status(400).json({ message: "Member is not active" });
            }

            // Check if coach already checked in this member today
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const alreadyCheckedIn = member.userlog.some(log =>
                log.type === "pt-session" && new Date(log.createdAt) >= today
            );
            if (alreadyCheckedIn) {
                return res.status(400).json({ message: "This member already has a session check-in today" });
            }

            if(member.PT_sessions > member.used_PT_sessions) {
                member.used_PT_sessions++;
                member.userlog.push({
                    type: "pt-session",
                    text: "Private session check-in (1 session)",
                    createdBy: req.user.id,
                    coachId: member.current_couch || null,
                    sessionCount: 1,
                });
                await member.save();
                return res.status(200).json({ message: "Session checked in" });
            } else {
                return res.status(400).json({ message: "Member has no free PT sessions" });
            }

        }else if (req.user.role==="Head Coach"){
            const { memberId } = req.body;
            // Must be a whole number ≥ 1 — a string "2" used to be concatenated (5 + "2" = 52).
            const numberOfSessions = Number(req.body?.numberOfSessions);
            if (!Number.isInteger(numberOfSessions) || numberOfSessions < 1) {
                return res.status(400).json({ message: "Number of sessions must be a whole number of at least 1" });
            }
            const scoped = await findScopedMember(req, memberId);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;
            if (member.couch_subscription_status !== "active") {
                return res.status(400).json({ message: "Member is not active" });
            }
            const usedPt = Number(member.used_PT_sessions) || 0;
            if(((Number(member.PT_sessions) || 0) - usedPt) >= numberOfSessions) {

                member.used_PT_sessions = usedPt + numberOfSessions;
                member.userlog.push({
                    type: "pt-session",
                    text: `Private session check-in (${numberOfSessions} session${numberOfSessions > 1 ? 's' : ''})`,
                    createdBy: req.user.id,
                    coachId: member.current_couch || null,
                    sessionCount: numberOfSessions,
                });
                await member.save();
                return res.status(200).json({ message: "Session checked in" });
            } else {
                return res.status(400).json({ message: "Member doesn't have enough PT sessions" });
            }
        }
        // Other roles that hold the coach_checkin key used to get no response at all.
        return res.status(403).json({ message: "Only coaches and head coaches can check in PT sessions" });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};


const assignCoach = async (req, res) => {
    try {
        const { memberId } = req.params;
        const { coachId } = req.body;

        const coachUser = await User.findById(coachId);
        if (!coachUser || !["Coach", "Head Coach"].includes(coachUser.role)) {
            return res.status(404).json({ message: "Invalid Coach — user not found or not a Coach role" });
        }

        const memberDoc = await findMember(memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        member.current_couch = coachId;
        member.userlog.push({
            type: "assign",
            text: `Assigned to ${coachUser.name}`,
            createdBy: req.user.id,
        });

        member.couch_subscription_status="active";

        await member.save();
        await member.populate("current_couch", "name role");

        await notifyMemberAssigned({
            recipientId: coachId,
            member,
            actorId: req.user.id,
        });

        res.status(200).json({ message: "Coach assigned", member });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const addCouch_notes = async (req, res) => {
    try {
        const { text } = req.body;
        if (!text) {
            return res.status(400).json({ message: "Note text is required" });
        }

        if (!hasAccess(req.user, "coach_notes")) {
            return res.status(403).json({ message: "You are not allowed to comment on members" });
        }

        const identifier = req.params.memberId || req.params.id;
        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        member.couch_notes.push({ text: sanitizePlainText(text), createdBy: req.user.id });
        await member.save();
        res.status(201).json({ message: "Note added successfully", member });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const switchCoach = async (req, res) => {
    try {
        const { newCoachId } = req.body;
        if (!newCoachId) {
            return res.status(400).json({ message: "New Coach Rep ID is required" });
        }

        const coachUser = await validateCoachAssignee(newCoachId);
        if (!coachUser) {
            return res.status(400).json({
                message: "Invalid coach — user not found or not a coach role"
            });
        }

        const identifier = req.params.memberId || req.params.id;
        const scoped = await findScopedMember(req, identifier);
        if (scoped.error) return sendMemberScopeError(res, scoped.error);
        const member = scoped.member;

        const isTask = isTaskAssignmentSource(req.body);
        if (isTask && requiresTaskApproval(req.user)) {
            const request = await createTaskAssignmentRequest({
                actor: req.user,
                assignedTo: newCoachId,
                targetRole: coachUser.role,
                kind: "coach",
                transferType: "quick",
                members: [member],
                title: "Quick Transfer (1 member)",
                reason: req.body.reason || null,
            });
            return res.status(201).json({
                message: "Task assignment submitted for manager approval",
                pendingApproval: true,
                requestId: request._id,
                request,
            });
        }

        member.current_couch = newCoachId;
        member.userlog.push({
            type: "assign",
            text: `Transferred to ${coachUser.name}`,
            createdBy: req.user.id,
        });
        await member.save();

        let taskId = null;
        if (isTask) {
            const task = await Task.create({
                createdBy: req.user.id,
                assignedTo: newCoachId,
                targetRole: coachUser.role,
                transferType: "quick",
                title: "Quick Transfer (1 member)",
                members: [{
                    member: member._id,
                    name: member.name,
                    systemId: member.systemId,
                    memberId: member.memberId ?? null,
                    phone: member.phones,
                    status: "pending",
                }],
                totalCount: 1,
                completedCount: 0,
                status: "pending",
            });
            taskId = task._id;
            await notifyTaskAssigned({
                recipientId: newCoachId,
                members: [member],
                actorId: req.user.id,
                taskId: task._id,
            });
        } else {
            await notifyMemberAssigned({
                recipientId: newCoachId,
                member,
                actorId: req.user.id,
            });
        }

        res.json({ message: "Coach updated successfully", member, taskId });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};


const addPT_sessions = async (req, res) => {
    try {
        const { memberId } = req.params;
        const { numberOfSessions, startDate, durationMonths, pricePaid } = req.body;

        const memberDoc = await findMember(memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        const sessions = Number(numberOfSessions);
        if (sessions <= 0 || Number.isNaN(sessions)) {
            return res.status(400).json({
                message: "Number of sessions must be greater than zero"
            });
        }

        const months = Number(durationMonths);
        if (months <= 0 || Number.isNaN(months)) {
            return res.status(400).json({
                message: "Duration (months) must be greater than zero"
            });
        }

        const start = startDate ? new Date(startDate) : new Date();
        // Convert months to days: full months (30 days each) + half month (15 days)
        const fullMonths = Math.floor(months);
        const hasHalf = months - fullMonths >= 0.5;
        const end = new Date(start);
        end.setMonth(end.getMonth() + fullMonths);
        if (hasHalf) end.setDate(end.getDate() + 15);

        member.PT_sessions = (member.PT_sessions || 0) + sessions;
        member.PT_sessions_startDate = start;
        member.PT_sessions_expDate = end;

        // Add to history
        member.pt_subscriptions.push({
            sessions,
            startDate: start,
            endDate: end,
            durationMonths: months,
            pricePaid: Number(pricePaid) || 0,
            createdBy: req.user.id,
        });

        await member.save();

        res.json({
            message: "PT sessions updated successfully",
            member
        });
    } catch (error) {
        res.status(500).json({
            message: "Server error",
            error: error.message
        });
    }
};

const bulkTransferCoach = async (req, res) => {
    try {
        // Tasks UI historically sent newCoachId; Coach Transfer sends coachId.
        const coachId = req.body.coachId || req.body.newCoachId;
        const { memberIds } = req.body;

        if (!coachId) {
            return res.status(400).json({ message: "coachId is required" });
        }
        if (!memberIds || !Array.isArray(memberIds) || memberIds.length === 0) {
            return res.status(400).json({ message: "memberIds array is required" });
        }

        const coachUser = await User.findById(coachId);
        if (!coachUser || !["Coach", "Head Coach"].includes(coachUser.role)) {
            return res.status(400).json({ message: "Invalid coach — user not found or not a Coach role" });
        }

        if (isTaskAssignmentSource(req.body) && requiresTaskApproval(req.user)) {
            const members = await Member.find({ _id: { $in: memberIds } })
                .select("name systemId memberId phones");
            if (!members.length) {
                return res.status(400).json({ message: "No members to transfer" });
            }
            const request = await createTaskAssignmentRequest({
                actor: req.user,
                assignedTo: coachId,
                targetRole: coachUser.role,
                kind: "coach",
                transferType: "bulk",
                members,
                title: `Bulk Transfer (${members.length} members)`,
                reason: req.body.reason || null,
            });
            return res.status(201).json({
                message: "Task assignment submitted for manager approval",
                pendingApproval: true,
                requestId: request._id,
                request,
                transferredCount: 0,
            });
        }

        // Use bulkWrite for speed instead of saving one by one — explicitly scope each op to tenant
        const tenantFilter = req.user?.tenantId ? { tenantId: req.user.tenantId } : {};
        const bulkOps = memberIds.map(id => ({
            updateOne: {
                filter: { _id: id, ...tenantFilter },
                update: {
                    $set: { current_couch: coachId, couch_subscription_status: "active" },
                    $push: {
                        userlog: {
                            type: "assign",
                            text: `Bulk assigned to ${coachUser.name}`,
                            createdBy: req.user.id,
                            createdAt: new Date(),
                        },
                    },
                },
            },
        }));

        const result = await Member.bulkWrite(bulkOps);
        const transferredCount = result.modifiedCount || 0;

        let createdTaskId = null;
        if (transferredCount > 0) {
            const transferredMembers = await Member.find({ _id: { $in: memberIds } })
                .select("name systemId memberId phones");

            const taskMemberItems = transferredMembers.map((m) => ({
                member: m._id,
                name: m.name,
                systemId: m.systemId,
                memberId: m.memberId ?? null,
                phone: m.phones,
                status: "pending",
            }));

            const task = await Task.create({
                createdBy: req.user.id,
                assignedTo: coachId,
                targetRole: coachUser.role,
                transferType: "bulk",
                title: `Bulk Transfer (${transferredCount} members)`,
                members: taskMemberItems,
                totalCount: transferredCount,
                completedCount: 0,
                status: "pending",
            });
            createdTaskId = task._id;

            await notifyTaskAssigned({
                recipientId: coachId,
                members: transferredMembers,
                actorId: req.user.id,
                taskId: task._id,
            }).catch(() => {});
        }

        res.json({
            message: "Members transferred successfully",
            transferredCount,
            taskId: createdTaskId,
        });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const getTodayCoachTransfers = async (req, res) => {
    try {
        const { start: today, end: tomorrow } = cairoDayBounds();

        // Find members with coach-assign userlog entries today
        const filter = {
            "userlog": {
                $elemMatch: {
                    type: "assign",
                    createdAt: { $gte: today, $lte: tomorrow },
                },
            },
        };

        // Coach only sees members currently assigned to them
        if (req.user.role === "Coach") {
            const mongoose = require("mongoose");
            filter.current_couch = new mongoose.Types.ObjectId(req.user.id);
        }

        const members = await Member.find(filter)
            .populate("current_couch", "name role")
            .populate("userlog.createdBy", "name role")
            .select("name systemId memberId phones status couch_subscription_status current_couch userlog");

        const transfers = [];
        members.forEach(m => {
            (m.userlog || []).forEach(log => {
                if (log.type === "assign" && new Date(log.createdAt) >= today && new Date(log.createdAt) < tomorrow) {
                    transfers.push({
                        _id: log._id,
                        member: {
                            _id: m._id,
                            name: m.name,
                            systemId: m.systemId,
                            memberId: m.memberId,
                            status: m.status,
                            couch_subscription_status: m.couch_subscription_status,
                            current_couch: m.current_couch,
                        },
                        text: log.text,
                        time: log.createdAt,
                        by: log.createdBy?.name || "Unknown",
                        byRole: log.createdBy?.role || null,
                    });
                }
            });
        });

        transfers.sort((a, b) => new Date(b.time) - new Date(a.time));
        res.json({ transfers, count: transfers.length });
    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};


const refund = async (req, res) => {
    try {
        const memberID = req.params?.memberId || req.body.memberID;
        const { refund_amount, reason } = req.body;

        if (!memberID) {
            return res.status(400).json({
                message: "Please enter the member ID"
            });
        }

        const refundAmount = finiteNumber(refund_amount);
        if (refundAmount == null || refundAmount <= 0) {
            return res.status(400).json({
                message: "Please enter a valid refund amount"
            });
        }

        const member = await Member.findById(memberID);

        if (!member) {
            return res.status(404).json({
                message: "Invalid member ID"
            });
        }


        if (member.subscriptions.length === 0) {
            return res.status(400).json({
                message: "Member has no subscriptions"
            });
        }

        const lastSubscription = member.subscriptions[member.subscriptions.length - 1];
        if (isTransferredAway(lastSubscription)) {
            return res.status(400).json({
                message: "This package was transferred and the member is not entitled to a refund"
            });
        }
        if (isForfeitedCancellation(lastSubscription)) {
            return res.status(400).json({
                message: "This package was cancelled and the member is not entitled to a refund"
            });
        }
        const pricePaid = finiteNumber(lastSubscription.pricePaid) ?? 0;
        const alreadyRefunded = finiteNumber(lastSubscription.refundAmount) ?? 0;
        const maxRefundable = pricePaid - alreadyRefunded;
        const currency = req.tenant?.settings?.locale?.currency || "EGP";

        if (refundAmount > maxRefundable) {
            return res.status(400).json({
                message: `Refund amount exceeds the refundable amount. Max refundable: ${maxRefundable} ${currency}`
            });
        }

        const firstRefund = alreadyRefunded <= 0 && !lastSubscription.refunded;
        const newRefundTotal = alreadyRefunded + refundAmount;
        lastSubscription.refundAmount = newRefundTotal;
        lastSubscription.refundReason = reason || null;
        lastSubscription.refundedBy   = req.user.id;
        lastSubscription.refundedAt   = new Date();
        lastSubscription.refunded     = true;

        lastSubscription.cancelled = true;
        lastSubscription.cancelledAt = new Date();
        lastSubscription.cancelledBy = req.user.id;
        lastSubscription.subscriptionStatus = "cancelled";
        closeRefundedSubscription(lastSubscription, lastSubscription.refundedAt);
        if (typeof member.markModified === "function") member.markModified("subscriptions");

        const refundAt = lastSubscription.refundedAt;
        await closeSharedGroupWithPartner(lastSubscription, {
            actorId: req.user.id,
            now: refundAt,
            cancelReason: reason || "refunded",
            skipMemberId: member._id,
            markRefunded: true,
            clawbackFreePt: firstRefund,
        });

        settleMembershipAfterPackageRefund(member, refundAt, req.user.id);

        if (firstRefund) {
            const freePt = Number(lastSubscription.packageSnapshot?.free_pt_sessions) || 0;
            if (freePt > 0) {
                member.PT_sessions = Math.max(0, (member.PT_sessions || 0) - freePt);
            }
        }

        const pkgName = lastSubscription.packageSnapshot?.name || "Package";
        const reasonText = reason ? `: ${reason}` : "";
        member.userlog = member.userlog || [];
        member.userlog.push({
            type: "other",
            text: firstRefund
                ? `Package refunded and cancelled: ${pkgName}. Refund ${refundAmount} ${currency}${reasonText}`
                : `Additional package refund: ${pkgName}. Refund ${refundAmount} ${currency}${reasonText}`,
            createdBy: req.user.id,
        });

        await member.save();

        await writeAudit({
            action: "package_refunded",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: {
                packageName: pkgName,
                refundAmount,
                totalRefunded: newRefundTotal,
                reason: reason || null,
                currency,
            },
            req,
        });

        res.status(200).json({
            message: "Amount refunded successfully",
            refundAmount: lastSubscription.refundAmount,
            member,
        });

    } catch (error) {
        res.status(500).json({
            message: "Server error",
            error: error.message
        });
    }
};

const cancelPackage = async (req, res) => {
    try {
        const memberID = req.params?.memberId || req.body.memberID;
        const reason = String(req.body?.reason || "").trim();

        if (!memberID) {
            return res.status(400).json({ message: "Please enter the member ID" });
        }
        if (!reason) {
            return res.status(400).json({ message: "A cancellation reason is required" });
        }
        if (reason.length > 500) {
            return res.status(400).json({ message: "Cancellation reason is too long" });
        }

        const member = await Member.findById(memberID);
        if (!member) {
            return res.status(404).json({ message: "Invalid member ID" });
        }


        if (!member.subscriptions?.length) {
            return res.status(400).json({ message: "Member has no subscriptions" });
        }

        const now = new Date();
        const target = findActiveSubscription(member.subscriptions, now)
            || latestOpenSubscription(member.subscriptions);
        if (!target) {
            return res.status(400).json({ message: "There is no open package to cancel" });
        }

        target.cancelled = true;
        target.cancelledAt = now;
        target.cancelledBy = req.user.id;
        target.cancelReason = reason;
        target.subscriptionStatus = "cancelled";
        closeRefundedSubscription(target, now);
        if (typeof member.markModified === "function") member.markModified("subscriptions");

        await closeSharedGroupWithPartner(target, {
            actorId: req.user.id,
            now,
            cancelReason: reason,
            skipMemberId: member._id,
            clawbackFreePt: true,
        });

        settleMembershipAfterPackageRefund(member, now, req.user.id);

        const freePt = Number(target.packageSnapshot?.free_pt_sessions) || 0;
        if (freePt > 0) {
            member.PT_sessions = Math.max(0, (member.PT_sessions || 0) - freePt);
        }

        const pkgName = target.packageSnapshot?.name || "Package";
        const currency = req.tenant?.settings?.locale?.currency || "EGP";
        member.userlog = member.userlog || [];
        member.userlog.push({
            type: "other",
            text: `Package cancelled without refund: ${pkgName}. Reason: ${reason}`,
            createdBy: req.user.id,
        });

        await member.save();

        await writeAudit({
            action: "package_cancelled",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: {
                packageName: pkgName,
                reason,
                refundAmount: 0,
                pricePaid: finiteNumber(target.pricePaid) ?? 0,
                currency,
            },
            req,
        });

        res.status(200).json({
            message: "Package cancelled. No refund is due.",
            member,
        });
    } catch (error) {
        res.status(500).json({
            message: "Server error",
            error: error.message,
        });
    }
};

function plainPackageSnapshot(sub) {
    const snap = sub?.packageSnapshot;
    if (!snap) return null;
    if (typeof snap.toObject === "function") return snap.toObject();
    return { ...snap };
}

function membershipSnapshot(member) {
    return {
        memberId: member.memberId ?? null,
        barcode: member.barcode ?? null,
        isMember: Boolean(member.isMember),
        status: member.status,
        freezeDaysUsed: member.freezeDaysUsed || 0,
        invitationsUsed: member.invitationsUsed || 0,
        subscriptionCount: (member.subscriptions || []).length,
        userlogCount: (member.userlog || []).length,
    };
}

function restoreMembership(member, snap) {
    member.memberId = snap.memberId;
    member.barcode = snap.barcode;
    member.isMember = snap.isMember;
    member.status = snap.status;
    member.freezeDaysUsed = snap.freezeDaysUsed;
    member.invitationsUsed = snap.invitationsUsed;
    member.subscriptions = (member.subscriptions || []).slice(0, snap.subscriptionCount);
    member.userlog = (member.userlog || []).slice(0, snap.userlogCount);
    if (typeof member.markModified === "function") {
        member.markModified("subscriptions");
        member.markModified("userlog");
    }
}

const transferPackage = async (req, res) => {
    let createdRecipientId = null;
    let recipient = null;
    let recipientBefore = null;
    let donorSaved = false;

    try {
        const memberID = req.params?.memberId || req.body.memberID;
        if (!memberID) {
            return res.status(400).json({ message: "Please enter the member ID" });
        }

        const transferFee = finiteNumber(req.body?.transferFee);
        if (transferFee == null || transferFee < 0) {
            return res.status(400).json({ message: "Enter a valid transfer fee" });
        }

        const recipientSystemId = String(req.body?.recipientSystemId || "").trim();
        const newName = String(req.body?.name || "").trim();
        const newPhones = String(req.body?.phones || "").trim();
        const creating = !recipientSystemId;
        if (creating && (!newName || !newPhones)) {
            return res.status(400).json({ message: "Enter a system ID or the new person's name and phone" });
        }

        const gender = req.body?.gender || null;
        if (gender && !["male", "female"].includes(gender)) {
            return res.status(400).json({ message: "Gender must be male or female" });
        }

        const donor = await Member.findById(memberID);
        if (!donor) {
            return res.status(404).json({ message: "Invalid member ID" });
        }
        if (donor.isBlocked) {
            return res.status(403).json({ message: "Cannot transfer a package — member is blocked" });
        }
        if (donor.status === "frozen") {
            return res.status(400).json({ message: "A frozen membership cannot be transferred. End the freeze first." });
        }

        const now = new Date();
        const target = findActiveSubscription(donor.subscriptions, now);
        if (!target) {
            return res.status(400).json({ message: "There is no current package to transfer" });
        }
        try {
            assertTransferAllowedForSubscription(target);
        } catch (transferErr) {
            return res.status(transferErr.statusCode || 400).json({
                code: transferErr.code,
                message: transferErr.message,
            });
        }
        // An unpaid balance (deposit or installments) lives on the donor's subscription, which
        // the transfer cancels; the recipient would get an active, unpaid package. Settle first.
        const outstanding = Number(target.paymentPlan?.balanceDue) || 0;
        if (
            target.paymentPlan
            && !["settled", "waived"].includes(target.paymentPlan.status)
            && outstanding > 0.001
        ) {
            return res.status(400).json({
                code: "TRANSFER_BALANCE_OUTSTANDING",
                message: `This package still has ${outstanding} unpaid. Settle the balance before transferring it.`,
            });
        }

        if (creating) {
            const capacity = await remainingCapacity(req.user.tenantId, "maxMembers");
            if (capacity && capacity.remaining <= 0) {
                return res.status(403).json(planLimitPayload({
                    ...capacity,
                    message: `You have reached your plan limit of ${capacity.max} members. Transfer to an existing member or upgrade your plan.`,
                    requestId: req.requestId,
                }));
            }
            const phoneKey = await assertPhoneAvailable(newPhones, {
                for: "member",
                tenantId: req.user.tenantId,
            });
            const salesAssignee = await resolveSalesAssignee(null);
            const personData = {
                systemId: await generateSystemId(),
                name: newName,
                phones: newPhones,
                phoneKey,
                gender,
                birthdate: req.body?.birthdate || null,
                createdBy: req.user.id,
                assignedSales: salesAssignee,
                status: "guest",
                isMember: false,
                subscriptions: [],
                userlog: [],
            };
            recipient = await createMemberRecord(personData);
            createdRecipientId = recipient._id;
        } else {
            recipient = await findMemberByIdentifier(recipientSystemId);
            if (!recipient) {
                return res.status(404).json({ message: "No person found with that system ID" });
            }
            if (String(recipient._id) === String(donor._id)) {
                return res.status(400).json({ message: "Choose a different person" });
            }
            if (recipient.memberId != null) {
                return res.status(400).json({ message: "This person already has a membership and cannot receive a transferred package" });
            }
            if (recipient.isBlocked) {
                return res.status(403).json({ message: "This person is blocked" });
            }
            if (latestOpenSubscription(recipient.subscriptions)) {
                return res.status(400).json({ message: "This person already has a package" });
            }
        }

        const startDate = new Date(target.startDate);
        const endDate = new Date(target.endDate);
        const packageId = refId(target.package) || target.package;
        const snapshot = plainPackageSnapshot(target);
        const subscriptionId = await generateSubscriptionId();
        const pkgName = snapshot?.name || "Package";
        const currency = req.tenant?.settings?.locale?.currency || "EGP";
        recipientBefore = createdRecipientId ? null : membershipSnapshot(recipient);

        if (!recipient.memberId) {
            recipient.memberId = await generateMemberId();
            recipient.barcode = generateBarcode(recipient.memberId);
        }
        recipient.isMember = true;
        recipient.status = "active";
        recipient.freezeDaysUsed = donor.freezeDaysUsed || 0;
        recipient.invitationsUsed = donor.invitationsUsed || 0;
        recipient.subscriptions = recipient.subscriptions || [];
        recipient.userlog = recipient.userlog || [];
        recipient.subscriptions.push({
            subscriptionId,
            package: packageId,
            packageSnapshot: snapshot,
            startDate,
            endDate,
            pricePaid: 0,
            discountPercent: Number(target.discountPercent) || 0,
            sessionsUsed: Number(target.sessionsUsed) || 0,
            subscriptionStatus: target.subscriptionStatus === "completed" ? "completed" : "active",
            reviewStatus: getReviewStatus(target),
            reviewedBy: target.reviewedBy || null,
            reviewedAt: target.reviewedAt || null,
            reviewReason: target.reviewReason || null,
            isRenewal: false,
            isUpgrade: false,
            createdBy: req.user.id,
            approvedBy: req.user.id,
            locationId: target.locationId || null,
            transferredFrom: donor._id,
            transferredFromName: donor.name,
            transferredAt: now,
            transferredBy: req.user.id,
        });
        recipient.userlog.push({
            type: "other",
            text: `Package received by transfer from ${donor.name} (S${donor.systemId}): ${pkgName}`,
            createdBy: req.user.id,
        });
        if (typeof recipient.markModified === "function") recipient.markModified("subscriptions");

        await recipient.save();

        target.cancelled = true;
        target.cancelledAt = now;
        target.cancelledBy = req.user.id;
        target.subscriptionStatus = "cancelled";
        target.transferredTo = recipient._id;
        target.transferredToName = recipient.name;
        target.transferFee = transferFee;
        target.transferredAt = now;
        target.transferredBy = req.user.id;
        closeRefundedSubscription(target, now);
        if (typeof donor.markModified === "function") donor.markModified("subscriptions");

        settleMembershipAfterPackageRefund(donor, now, req.user.id);
        donor.userlog = donor.userlog || [];
        donor.userlog.push({
            type: "other",
            text: `Package transferred to ${recipient.name} (S${recipient.systemId}). Transfer fee ${transferFee} ${currency}`,
            createdBy: req.user.id,
        });

        try {
            await donor.save();
            donorSaved = true;
        } catch (saveError) {
            if (createdRecipientId) {
                await Member.deleteOne({ _id: createdRecipientId });
            } else if (recipientBefore) {
                restoreMembership(recipient, recipientBefore);
                await recipient.save();
            }
            throw saveError;
        }

        if (recipient.assignedSales && createdRecipientId) {
            try {
                await notifyMemberAssigned({
                    recipientId: recipient.assignedSales,
                    member: recipient,
                    actorId: req.user.id,
                });
            } catch (notifyError) {
                logger.error("transfer", "Failed to notify sales assignee", { error: notifyError.message });
            }
        }

        publishLive(req.user.tenantId, {
            type: "member",
            message: `${pkgName} transferred from ${donor.name} to ${recipient.name}`,
            systemId: recipient.systemId,
            memberName: recipient.name,
            status: recipient.status,
            packageName: pkgName,
        });

        let defaultFeeSaved = false;
        if (req.body?.saveAsDefault) {
            try {
                await setPackageTransferFee(req.user?.tenantId, transferFee);
                defaultFeeSaved = true;
            } catch (feeError) {
                logger.error("transfer", "Failed to save the gym transfer fee", { error: feeError.message });
            }
        }

        await writeAudit({
            action: "package_transferred",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: donor._id,
            meta: {
                packageName: pkgName,
                transferFee,
                pricePaid: finiteNumber(target.pricePaid) ?? 0,
                currency,
                recipientId: String(recipient._id),
                recipientName: recipient.name,
                recipientSystemId: recipient.systemId,
            },
            req,
        });

        res.status(200).json({
            message: `Package transferred to ${recipient.name}. Transfer fee ${transferFee} ${currency} charged to ${donor.name}.`,
            member: donor,
            recipient,
            defaultFeeSaved,
        });
    } catch (error) {
        if (createdRecipientId && !donorSaved) {
            try { await Member.deleteOne({ _id: createdRecipientId }); } catch { /* already removed */ }
        }
        if (replyIfConflict(res, error)) return;
        const status = Number(error.statusCode) || 500;
        if (status !== 500) {
            return res.status(status).json({ message: error.message });
        }
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

const refundPT_Sessions = async (req, res) => {
    try {
        const memberID = req.params?.memberId || req.body.memberID;
        const { refund_amount, reason } = req.body;

        if (!memberID) {
            return res.status(400).json({ message: "Please enter the member ID" });
        }

        const refundAmount = finiteNumber(refund_amount);
        if (refundAmount == null || refundAmount <= 0) {
            return res.status(400).json({ message: "Please enter a valid refund amount" });
        }

        const member = await Member.findById(memberID);
        if (!member) {
            return res.status(404).json({ message: "Invalid member ID" });
        }


        if (member.pt_subscriptions.length === 0) {
            return res.status(400).json({ message: "Member has no PT subscriptions" });
        }

        const lastSub = member.pt_subscriptions[member.pt_subscriptions.length - 1];
        const pricePaid = finiteNumber(lastSub.pricePaid) ?? 0;
        const alreadyRefunded = finiteNumber(lastSub.refundAmount) ?? 0;
        const maxRefundable   = pricePaid - alreadyRefunded;
        const currency        = req.tenant?.settings?.locale?.currency || "EGP";

        if (refundAmount > maxRefundable) {
            return res.status(400).json({
                message: `Refund amount exceeds the refundable amount. Max refundable: ${maxRefundable} ${currency}`
            });
        }

        const firstRefund = alreadyRefunded <= 0 && !lastSub.refunded;
        lastSub.refundAmount = alreadyRefunded + refundAmount;
        lastSub.refundReason = reason || null;
        lastSub.refundedBy   = req.user.id;
        lastSub.refundedAt   = new Date();
        lastSub.refunded     = true;
        closeRefundedSubscription(lastSub, lastSub.refundedAt);
        if (firstRefund) {
            const packSessions = Number(lastSub.sessions) || 0;
            member.PT_sessions = Math.max(
                member.used_PT_sessions || 0,
                (member.PT_sessions || 0) - packSessions
            );
        }
        if (typeof member.markModified === "function") member.markModified("pt_subscriptions");
        const reasonText = reason ? `: ${reason}` : "";
        member.userlog = member.userlog || [];
        member.userlog.push({
            type: "other",
            text: firstRefund
                ? `PT sessions refunded and cancelled. Refund ${refundAmount} ${currency}${reasonText}`
                : `Additional PT refund. Refund ${refundAmount} ${currency}${reasonText}`,
            createdBy: req.user.id,
        });

        await member.save();

        await writeAudit({
            action: "pt_refunded",
            actor: req.user.id,
            actorRole: req.user.role,
            targetType: "member",
            targetId: member._id,
            meta: {
                refundAmount,
                totalRefunded: lastSub.refundAmount,
                sessions: Number(lastSub.sessions) || 0,
                reason: reason || null,
                currency,
            },
            req,
        });

        res.status(200).json({
            message: "PT sessions refund issued successfully",
            refundAmount: lastSub.refundAmount,
            member,
        });

    } catch (error) {
        res.status(500).json({ message: "Server error", error: error.message });
    }
};

// ─── Bulk Import Members from Excel ──────────────────────────────────────────
const bulkImportMembers = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: "No file uploaded" });
        }
        if (!req.user?.tenantId) {
            return res.status(400).json({ message: "Gym context is missing for this import" });
        }

        const job = await startMemberImport({
            buffer: req.file.buffer,
            fileName: req.file.originalname,
            userId: req.user.id,
            tenantId: req.user.tenantId,
            tenantSlug: req.user.tenantSlug,
        });
        res.status(202).json(job);
    } catch (error) {
        const status = Number(error.statusCode) || 500;
        if (status >= 500) {
            res.status(500).json({ message: "Server error", error: error.message });
            return;
        }
        res.status(status).json({ message: error.message });
    }
};

const updateMember = async (req, res) => {
    try {
        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) {
            return res.status(404).json({ message: "Member not found" });
        }
        const member = memberDoc;

        const { name, phones, gender, birthdate, source } = req.body;
        const canFullEdit = hasAccess(req.user, "edit_member_profile");
        const canEditNameGender = hasAccess(req.user, "edit_member_name_gender");
        const hasOtherPersonalUpdate =
            phones !== undefined
            || birthdate !== undefined
            || source !== undefined;

        // Name & gender only (no phone/birthdate/source).
        if (!canFullEdit && canEditNameGender && !hasOtherPersonalUpdate
            && (name !== undefined || gender !== undefined)) {
            if (name !== undefined) {
                if (!String(name).trim()) {
                    return res.status(400).json({ message: "Name is required" });
                }
                member.name = String(name).trim();
            }
            if (gender !== undefined) {
                if (gender && !["male", "female"].includes(gender)) {
                    return res.status(400).json({ message: "Invalid gender" });
                }
                member.gender = gender || null;
            }
            member.userlog.push({
                type: "other",
                text: "Name / gender updated",
                createdBy: req.user.id,
            });
            await member.save();
            return res.json({ message: "Member updated" });
        }

        if (!canFullEdit) {
            return res.status(403).json({ message: "Not allowed to edit member profile" });
        }

        if (!name || !String(name).trim()) {
            return res.status(400).json({ message: "Name is required" });
        }

        const visible = redactMemberForViewer(member.toObject(), req.user);
        const canEditPhone = Boolean(visible.phones && visible.phones !== "hidden");

        member.name = String(name).trim();
        if (canEditPhone && phones !== undefined) {
            const phoneKey = await assertPhoneAvailable(phones, {
                excludeMemberId: member._id,
                for: "member",
                tenantId: req.user.tenantId,
            });
            member.phones = String(phones).trim();
            member.phoneKey = phoneKey;
        }
        member.gender = gender || null;
        member.birthdate = birthdate || null;
        member.source = source || null;

        member.userlog.push({
            type: "other",
            text: "Personal information updated",
            createdBy: req.user.id,
        });
        await member.save();

        res.json({ message: "Member updated" });
    } catch (error) {
        if (replyIfConflict(res, error)) return;
        res.status(500).json({ message: error.message });
    }
};

const getMemberImportJob = async (req, res) => {
    try {
        const job = await getMemberImport(req.params.jobId);
        if (!job) return res.status(404).json({ message: "Import not found" });
        res.json(job);
    } catch (error) {
        const status = Number(error.statusCode) || 500;
        res.status(status).json({ message: error.message || "Server error" });
    }
};

function findSubscriptionOnMember(member, subscriptionId) {
    const ref = String(subscriptionId);
    return (member.subscriptions || []).find(
        (s) => String(s._id) === ref || (s.subscriptionId != null && String(s.subscriptionId) === ref)
    );
}

function clearPaymentPlanAlert(memberDoc, sub) {
    if (!sub.paymentPlan?.restriction?.alertId) return;
    const alert = (memberDoc.alerts || []).id?.(sub.paymentPlan.restriction.alertId)
        || (memberDoc.alerts || []).find((a) => String(a._id) === String(sub.paymentPlan.restriction.alertId));
    if (alert) alert.active = false;
}

/**
 * Extend deposit settleBy or installment dueAt (Owner / GM / Sales Manager).
 * POST .../deposit/extend and .../payment-plan/extend
 */
const extendDepositSettleBy = async (req, res) => {
    try {
        const { settleBy, periodDays, dueAt, installmentIndex } = req.body || {};
        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) return res.status(404).json({ message: "Member not found" });

        const sub = findSubscriptionOnMember(memberDoc, req.params.subscriptionId);
        if (!sub) return res.status(404).json({ message: "Subscription not found" });

        const {
            extendSettleBy,
            extendInstallmentDue,
        } = require("../services/billing/memberPaymentPlan");
        try {
            if (sub.paymentPlan?.mode === "installments") {
                extendInstallmentDue(sub, {
                    installmentIndex: installmentIndex ?? null,
                    dueAt: dueAt || settleBy,
                });
            } else {
                extendSettleBy(sub, { settleBy: settleBy || dueAt, periodDays });
            }
        } catch (err) {
            return res.status(err.statusCode || 400).json({ code: err.code, message: err.message });
        }

        clearPaymentPlanAlert(memberDoc, sub);

        const label = sub.paymentPlan?.mode === "installments"
            ? `Installment due date extended to ${new Date(dueAt || settleBy).toISOString().slice(0, 10)}`
            : `Deposit settle-by extended to ${new Date(sub.paymentPlan.deposit.settleBy).toISOString().slice(0, 10)}`;
        memberDoc.userlog.push({
            type: "other",
            text: label,
            createdBy: req.user.id,
        });
        await memberDoc.save();
        res.json({ message: label, subscription: sub });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/**
 * Record payment / settle deposit or installment plan (Owner / GM / Sales Manager).
 * POST .../deposit/settle and .../payment-plan/pay
 */
const settleMemberDeposit = async (req, res) => {
    try {
        const {
            amountPaid = 0,
            waiveRemainder = false,
            note,
            installmentIndex,
            method,
            paidAt,
        } = req.body || {};
        const cash = Number(amountPaid) || 0;
        if (cash <= 0 && !waiveRemainder) {
            return res.status(400).json({
                message: "Provide amountPaid greater than zero, or set waiveRemainder to true",
            });
        }

        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) return res.status(404).json({ message: "Member not found" });

        const sub = findSubscriptionOnMember(memberDoc, req.params.subscriptionId);
        if (!sub) return res.status(404).json({ message: "Subscription not found" });

        const wasOpenDeposit = sub.paymentPlan?.mode === "deposit"
            && !["settled", "waived", "cancelled"].includes(sub.paymentPlan?.status);

        const {
            settleDeposit,
            recordInstallmentPayment,
            applyDepositSettlementStart,
        } = require("../services/billing/memberPaymentPlan");
        const paymentMoment = paidAt ? new Date(paidAt) : new Date();
        if (paidAt && Number.isNaN(paymentMoment.getTime())) {
            return res.status(400).json({ message: "Invalid payment date" });
        }

        try {
            if (sub.paymentPlan?.mode === "installments") {
                recordInstallmentPayment(sub, {
                    amountPaid: cash,
                    waiveRemainder: Boolean(waiveRemainder),
                    installmentIndex: installmentIndex ?? null,
                    method,
                    recordedBy: req.user.id,
                    note,
                    now: paymentMoment,
                });
            } else {
                settleDeposit(sub, {
                    amountPaid: cash,
                    waiveRemainder: Boolean(waiveRemainder),
                    method,
                    recordedBy: req.user.id,
                    note,
                    paidAt: paymentMoment,
                    now: paymentMoment,
                });
            }
        } catch (err) {
            return res.status(err.statusCode || 400).json({ code: err.code, message: err.message });
        }

        // Keep pricePaid = cash collected so far (revenue).
        if (cash > 0) {
            sub.pricePaid = Number(sub.paymentPlan.amountPaidTotal) || (Number(sub.pricePaid) + cash);
        }

        // Deposit packages start only when fully settled — start date = 2nd deposit payment date.
        const depositJustSettled = wasOpenDeposit
            && ["settled", "waived"].includes(sub.paymentPlan?.status);
        if (depositJustSettled) {
            try {
                const terms = sub.packageSnapshot
                    || (sub.package && typeof sub.package === "object" ? sub.package : null);
                applyDepositSettlementStart(sub, {
                    settledAt: paymentMoment,
                    calcEndDate,
                    resolveSharedEndDate: ({ startDate: s, fullEndDate }) => resolveSharedSaleEndDate({
                        startDate: s,
                        fullEndDate,
                        wantsShared: Boolean(sub.sharedGroupId),
                        accessType: terms?.accessType,
                        sharedMemberCount: terms?.sharedMemberCount || 2,
                    }),
                });
                memberDoc.isMember = true;
                if (new Date(sub.startDate) <= new Date()) {
                    memberDoc.status = "active";
                    memberDoc.freezeDaysUsed = 0;
                    memberDoc.invitationsUsed = 0;
                }
                if (sub.sharedGroupId) {
                    const SharedPackageGroup = require("../models/SharedPackageGroup");
                    const Member = require("../models/Member");
                    const group = await SharedPackageGroup.findById(sub.sharedGroupId);
                    if (group) {
                        group.startDate = sub.startDate;
                        group.endDate = sub.endDate;
                        if (group.subscriptionStatus === "expired") {
                            group.subscriptionStatus = "active";
                        }
                        await group.save();
                        for (const holder of group.holders || []) {
                            if (String(holder.member) === String(memberDoc._id)) continue;
                            const partner = await Member.findById(holder.member);
                            if (!partner) continue;
                            const partnerSub = (partner.subscriptions || []).find(
                                (row) => String(row.subscriptionId) === String(holder.subscriptionId)
                                    || (row.sharedGroupId && String(row.sharedGroupId) === String(group._id))
                            );
                            if (!partnerSub) continue;
                            partnerSub.startDate = sub.startDate;
                            partnerSub.endDate = sub.endDate;
                            if (partnerSub.subscriptionStatus === "expired") {
                                partnerSub.subscriptionStatus = "active";
                            }
                            partner.isMember = true;
                            if (new Date(sub.startDate) <= new Date()) {
                                partner.status = "active";
                            }
                            partner.markModified("subscriptions");
                            await partner.save();
                        }
                    }
                }
            } catch (err) {
                return res.status(err.statusCode || 400).json({ code: err.code, message: err.message });
            }
        }

        clearPaymentPlanAlert(memberDoc, sub);

        const modeLabel = sub.paymentPlan?.mode === "installments" ? "Installment" : "Deposit";
        const startNote = depositJustSettled
            ? ` · package started ${new Date(sub.startDate).toISOString().slice(0, 10)}`
            : "";
        memberDoc.userlog.push({
            type: "other",
            text: waiveRemainder && cash <= 0
                ? `${modeLabel} remainder waived${startNote}`
                : `${modeLabel} payment recorded${cash > 0 ? ` (+${cash} collected)` : ""}${waiveRemainder ? " (remainder waived)" : ""}${startNote}`,
            createdBy: req.user.id,
        });
        await memberDoc.save();
        res.json({
            message: depositJustSettled
                ? `${modeLabel} settled — package started`
                : `${modeLabel} payment recorded`,
            subscription: sub,
            member: memberDoc,
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/**
 * Adjust agreed amount on a pending/partial installment (Owner / GM / Sales Manager).
 * POST .../payment-plan/adjust
 */
const adjustMemberInstallment = async (req, res) => {
    try {
        const { installmentIndex, agreedAmount, reason } = req.body || {};
        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) return res.status(404).json({ message: "Member not found" });

        const sub = findSubscriptionOnMember(memberDoc, req.params.subscriptionId);
        if (!sub) return res.status(404).json({ message: "Subscription not found" });

        const { adjustInstallmentAgreed } = require("../services/billing/memberPaymentPlan");
        try {
            adjustInstallmentAgreed(sub, {
                installmentIndex,
                agreedAmount,
                reason,
                by: req.user.id,
            });
        } catch (err) {
            return res.status(err.statusCode || 400).json({ code: err.code, message: err.message });
        }

        memberDoc.userlog.push({
            type: "other",
            text: `Installment #${installmentIndex} agreed amount set to ${agreedAmount}${reason ? ` (${reason})` : ""}`,
            createdBy: req.user.id,
        });
        await memberDoc.save();
        res.json({ message: "Installment adjusted", subscription: sub });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/**
 * Terminate a deposit or installment package early (Owner / GM / Sales Manager).
 * POST .../deposit/terminate and .../payment-plan/terminate
 */
const terminateDepositPackage = async (req, res) => {
    try {
        const { reason } = req.body || {};
        const memberDoc = await findMember(req.params.memberId);
        if (!memberDoc) return res.status(404).json({ message: "Member not found" });

        const sub = findSubscriptionOnMember(memberDoc, req.params.subscriptionId);
        if (!sub) return res.status(404).json({ message: "Subscription not found" });
        if (!sub.paymentPlan || !["deposit", "installments"].includes(sub.paymentPlan.mode)) {
            return res.status(400).json({ message: "Subscription has no open payment plan" });
        }

        const modeLabel = sub.paymentPlan.mode === "installments" ? "Installment" : "Deposit";
        sub.cancelled = true;
        sub.cancelledAt = new Date();
        sub.cancelledBy = req.user.id;
        sub.cancelReason = reason || `${modeLabel} package terminated`;
        sub.subscriptionStatus = "cancelled";
        sub.paymentPlan.status = "cancelled";
        if (!sub.paymentPlan.restriction) sub.paymentPlan.restriction = {};
        sub.paymentPlan.restriction.blockedForPayment = false;
        sub.paymentPlan.restriction.resolvedBy = req.user.id;
        sub.paymentPlan.restriction.resolvedAt = new Date();
        sub.paymentPlan.restriction.resolution = "terminated";
        clearPaymentPlanAlert(memberDoc, sub);

        memberDoc.userlog.push({
            type: "other",
            text: `${modeLabel} package terminated${reason ? `: ${reason}` : ""}`,
            createdBy: req.user.id,
        });
        await memberDoc.save();
        res.json({ message: `${modeLabel} package terminated`, subscription: sub });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

module.exports = {
    createMember,
    updateMember,
    getAllMembers,
    getMemberProfile,
    getMemberSessionActivity,
    checkInMember,
    assignSalesman,
    freezeMember,
    getMembers,
    getMemberById,
    addNote,
    addAlert,
    deactivateAlert,
    switchSalesRep,
    bulkTransferSalesReps,
    addInvitation,
    getAllNotes,
    assignPackage,
    updateSubscription,
    reviewSubscription,
    extendDepositSettleBy,
    settleMemberDeposit,
    adjustMemberInstallment,
    terminateDepositPackage,
    getTodayCheckIns,
    uploadNationalId,
    uploadProfilePhoto,
    deleteProfilePhoto,
    blockMember,
    unblockMember,
    suspendMember,
    sessionCheckIn_for_couch,
    bulkImportMembers,
    getMemberImportJob,
    assignCoach,
    addCouch_notes,
    switchCoach,
    bulkTransferCoach,
    getTodayCoachTransfers,
    addPT_sessions,
    refund,
    cancelPackage,
    transferPackage,
    refundPT_Sessions
};
