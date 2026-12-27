/**
 * PT preview in My training: coach profiles, and "I'm interested in PT".
 * One tap makes a pt_interest MemberRequest for the head coach to assign, and a pt_interest lead for the member's
 * sales rep at gyms with the sales pipeline (owner decision, 2026-12-17).
 */
const { isValidObjectId: isValidId } = require("mongoose");
const CoachAppProfile = require("../../models/CoachAppProfile");
const Lead = require("../../models/Lead");
const Member = require("../../models/Member");
const MemberRequest = require("../../models/MemberRequest");
const Notification = require("../../models/Notification");
const User = require("../../models/User");
const { getEffectiveFeatures } = require("../../models/Tenant");
const { activePtSubscription, PT_MEMBER_FIELDS } = require("../../utils/coachingAccess");
const { renewalReason } = require("../coaching/monthlyReport");
const { entitlementFromTenant } = require("../../utils/entitlementLoader");
const { notifyMemberAssigned } = require("../../utils/notificationService");
const logger = require("../../utils/logger");
const push = require("../push/memberPush");
const storageService = require("../storageService");
const { gymToday, defaultNextStep } = require("../leadService");
const { CoachingError, tenantTimeZone } = require("../coaching/memberCoaching");

const COACH_ROLES = ["Coach", "Head Coach"];
const MANAGER_ROLES = ["Head Coach", "Owner", "General Manager"];
const PHOTO_URL_SECONDS = 24 * 60 * 60;
const ASK_AGAIN_DAYS = 30; // after a coach was assigned, before the button comes back
const DAY_MS = 24 * 60 * 60 * 1000;
const NOT_BLOCKED = { isBlocked: { $ne: true } };

async function photoUrl(profile) {
    if (!profile?.photoKey) return null;
    try {
        return await storageService.getSignedUrl(String(profile.tenantId), profile.photoKey, PHOTO_URL_SECONDS);
    } catch (error) {
        logger.error("member_app", "Could not sign coach photo", { profileId: String(profile._id), error: error.message });
        return null;
    }
}

async function profileView(user, profile) {
    return {
        id: String(user._id),
        name: user.name || "",
        photoUrl: await photoUrl(profile),
        bio: profile?.bio || "",
        specialties: profile?.specialties || [],
        certificates: profile?.certificates || [],
        results: (profile?.results || []).map((r) => r.text),
    };
}

// ── Member ───────────────────────────────────────────────────────────────────

/** Where the member's last "I'm interested" stands. */
async function interestState(memberId, now) {
    const [request, member] = await Promise.all([
        MemberRequest.findOne({ memberId, type: "pt_interest" }).sort({ createdAt: -1 }).lean().exec(),
        Member.findById(memberId).select(PT_MEMBER_FIELDS).populate("current_couch", "name").lean().exec(),
    ]);
    const hasPt = Boolean(activePtSubscription(member, now));
    let status = "none";
    if (request?.status === "pending") status = "pending";
    else if (request?.status === "approved" && now - new Date(request.reviewedAt) < ASK_AGAIN_DAYS * DAY_MS) status = "assigned";
    else if (request?.status === "denied") status = "declined";
    return {
        hasPt,
        status,
        canAsk: !hasPt && (status === "none" || status === "declined"),
        coachName: status === "assigned" ? member?.current_couch?.name || null : null,
        note: status === "declined" ? request.staffNote || "" : "",
    };
}

/** Every published coach, or only the member's linked coach where the gym chose that (`ownCoachOnly`). */
async function getPreview({ memberId, ownCoachOnly = false, now = new Date() }) {
    const [member, interest] = await Promise.all([
        ownCoachOnly ? Member.findById(memberId).select("current_couch").lean().exec() : null,
        interestState(memberId, now),
    ]);
    const coachId = member?.current_couch;
    const profiles = ownCoachOnly && !coachId
        ? []
        : await CoachAppProfile.find({ published: true, ...(ownCoachOnly && { user: coachId }) }).lean().exec();
    // The member already knows their own coach, so the name shows even without a published profile.
    const ids = ownCoachOnly ? [coachId].filter(Boolean) : profiles.map((p) => p.user);
    const users = ids.length
        ? await User.find({ _id: { $in: ids }, role: { $in: COACH_ROLES }, ...NOT_BLOCKED })
            .select("name").sort({ name: 1 }).lean().exec()
        : [];
    const byUser = new Map(profiles.map((p) => [String(p.user), p]));
    return { coaches: await Promise.all(users.map((u) => profileView(u, byUser.get(String(u._id))))), ownCoachOnly, interest };
}

/** A lead for the sales rep. The member's request already stands, so a problem here is logged, not returned. */
async function openLead(tenant, member) {
    const base = entitlementFromTenant(tenant);
    if (!base || !getEffectiveFeatures(tenant, base).includes("sales_crm")) return;
    try {
        await Lead.create({
            member: member._id,
            type: "pt_interest",
            owner: member.assignedSales || null,
            nextStepOn: defaultNextStep("pt_interest", gymToday(tenant)),
        });
    } catch (error) {
        if (error?.code !== 11000) logger.error("sales", "PT interest lead not created", { memberId: String(member._id), error: error.message });
    }
}

async function notifyHeadCoaches(member, request, renew = false) {
    let people = await User.find({ role: "Head Coach", ...NOT_BLOCKED }).select("_id").lean().exec();
    if (!people.length) people = await User.find({ role: { $in: ["Owner", "General Manager"] }, ...NOT_BLOCKED }).select("_id").lean().exec();
    const memberName = member.name || "A member";
    await Promise.all(people.map((person) => Notification.create({
        recipient: person._id,
        type: "pt_interest",
        title: renew ? "Wants to renew PT" : "Interested in PT",
        message: renew
            ? `${memberName} wants to renew personal training (asked in the app).`
            : `${memberName} asked about personal training in the app. Pick a coach for them.`,
        member: member._id,
        metadata: { memberName, requestId: String(request._id) },
        dedupeKey: `pt_interest:${request._id}`,
    })));
}

/**
 * "I'm interested in PT", or with `renew` the renew button of a PT client near the end (2 sessions or fewer, or a week
 * left): the same request to the head coach and lead for sales, noted as a renewal.
 */
async function expressInterest({ tenant, memberId, renew = false, now = new Date() }) {
    const member = await Member.findById(memberId).select(`name isBlocked assignedSales PT_sessions used_PT_sessions ${PT_MEMBER_FIELDS}`).lean().exec();
    if (!member) throw new CoachingError(404, "MEMBER_NOT_FOUND", "Member not found.");
    if (member.isBlocked) throw new CoachingError(403, "MEMBER_BLOCKED", "Your account is on hold. Please ask reception.");
    const before = await interestState(memberId, now);
    if (renew) {
        if (!renewalReason(member, now, tenantTimeZone(tenant))) throw new CoachingError(409, "RENEW_NOT_DUE", "Your personal training isn't ending yet.");
        if (before.status === "pending") return { interest: before };
    } else {
        if (before.hasPt) throw new CoachingError(409, "PT_ALREADY_ACTIVE", "You already have personal training.");
        // Tapped again: their earlier request stands.
        if (!before.canAsk) return { interest: before };
    }
    let request;
    try {
        request = await MemberRequest.create({
            type: "pt_interest", memberId: member._id, memberName: member.name || "", ...(renew && { note: "Wants to renew PT", renew: true }),
        });
    } catch (error) {
        // Two taps at once: the unique index let one through.
        if (error?.code === 11000) return { interest: await interestState(memberId, now) };
        throw error;
    }
    await openLead(tenant, member);
    await notifyHeadCoaches(member, request, renew).catch((error) => {
        logger.error("member_app", "PT interest notification failed", { requestId: String(request._id), error: error.message });
    });
    return { interest: await interestState(memberId, now) };
}

// ── Staff ────────────────────────────────────────────────────────────────────

const isManager = (user) => MANAGER_ROLES.includes(user.role);

function assertManager(user) {
    if (!isManager(user)) throw new CoachingError(403, "FORBIDDEN", "Only the head coach or a manager can do this.");
}

const findCoaches = (filter = {}) =>
    User.find({ role: { $in: COACH_ROLES }, ...NOT_BLOCKED, ...filter }).select("name role").sort({ name: 1 }).lean().exec();

/** Waiting requests, oldest first, and the coaches to pick from. Says nothing about what the member logged. */
async function listInterests(user) {
    assertManager(user);
    const [requests, coaches] = await Promise.all([
        MemberRequest.find({ type: "pt_interest", status: "pending" }).sort({ createdAt: 1 }).limit(200)
            .populate("memberId", "name memberId").lean().exec(),
        findCoaches(),
    ]);
    return {
        coaches: coaches.map((c) => ({ id: String(c._id), name: c.name || "", role: c.role })),
        requests: requests.filter((r) => r.memberId).map((r) => ({
            id: String(r._id),
            createdAt: r.createdAt,
            member: { id: String(r.memberId._id), name: r.memberId.name || "", memberId: r.memberId.memberId ?? null },
        })),
    };
}

async function reviewInterest(user, requestId, body, now = new Date()) {
    assertManager(user);
    if (!isValidId(requestId)) throw new CoachingError(404, "REQUEST_NOT_FOUND", "Request not found.");
    const assign = body.decision === "assign";
    const [coach] = assign ? await findCoaches({ _id: body.coachId }) : [null];
    if (assign && !coach) throw new CoachingError(400, "INVALID_COACH", "Pick a coach who works here.");

    // Claimed first, so two managers can't assign two coaches.
    const request = await MemberRequest.findOneAndUpdate(
        { _id: requestId, type: "pt_interest", status: "pending" },
        { $set: { status: assign ? "approved" : "denied", staffNote: body.note || "", reviewedBy: user.id, reviewedAt: now } },
        { new: true }
    ).exec();
    if (!request) throw new CoachingError(409, "REQUEST_NOT_PENDING", "This request was already handled.");

    if (!assign) {
        push.notifyMember(request.memberId, "pt_interest_declined", { note: request.staffNote });
        return { request, coach: null };
    }
    let member;
    try {
        member = await Member.findById(request.memberId).exec();
        if (!member) throw new CoachingError(404, "MEMBER_NOT_FOUND", "Member not found.");
        member.current_couch = coach._id;
        member.couch_subscription_status = "active";
        member.userlog.push({ type: "assign", text: `Assigned to ${coach.name} (asked about PT in the app)`, createdBy: user.id });
        await member.save();
    } catch (error) {
        await MemberRequest.updateOne({ _id: request._id }, { $set: { status: "pending", reviewedBy: null, reviewedAt: null } }).exec();
        throw error;
    }
    await notifyMemberAssigned({ recipientId: coach._id, member, actorId: user.id }).catch((error) => {
        logger.error("member_app", "Coach assignment notification failed", { error: error.message });
    });
    push.notifyMember(request.memberId, "pt_coach_assigned", { coach: coach.name });
    return { request, coach };
}

async function staffProfileView(user, profile) {
    return {
        ...(await profileView(user, profile)),
        role: user.role,
        published: Boolean(profile?.published),
        inMemberPictures: Boolean(profile?.inMemberPictures),
        results: (profile?.results || []).map((r) => ({ text: r.text, clientAgreed: Boolean(r.clientAgreed) })),
    };
}

/** A coach manages their own profile; the head coach, owner and GM manage every coach's. */
async function listProfiles(user) {
    const coaches = await findCoaches(isManager(user) ? {} : { _id: user.id });
    const profiles = await CoachAppProfile.find({ user: { $in: coaches.map((c) => c._id) } }).lean().exec();
    const byUser = new Map(profiles.map((p) => [String(p.user), p]));
    return Promise.all(coaches.map((c) => staffProfileView(c, byUser.get(String(c._id)))));
}

async function loadEditableCoach(user, coachId) {
    if (String(user.id) !== String(coachId)) assertManager(user);
    const [coach] = isValidId(coachId) ? await findCoaches({ _id: coachId }) : [];
    if (!coach) throw new CoachingError(404, "COACH_NOT_FOUND", "Coach not found.");
    return coach;
}

async function saveProfile(user, coachId, body) {
    const coach = await loadEditableCoach(user, coachId);
    const profile = await CoachAppProfile.findOneAndUpdate(
        { user: coach._id },
        { $set: { ...body, updatedBy: user.id } },
        { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    ).lean().exec();
    return staffProfileView(coach, profile);
}

async function setProfilePhoto(user, coachId, file) {
    if (!file) throw new CoachingError(400, "FILE_REQUIRED", "Choose a picture to upload.");
    const coach = await loadEditableCoach(user, coachId);
    const tenantId = String(user.tenantId);
    const before = await CoachAppProfile.findOne({ user: coach._id }).select("photoKey").lean().exec();
    const key = await storageService.persistUpload(tenantId, file);
    let profile;
    try {
        profile = await CoachAppProfile.findOneAndUpdate(
            { user: coach._id },
            { $set: { photoKey: key, updatedBy: user.id } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        ).lean().exec();
    } catch (error) {
        await storageService.deleteFile(tenantId, key).catch(() => {});
        throw error;
    }
    if (before?.photoKey) await storageService.deleteFile(tenantId, before.photoKey).catch(() => {});
    return staffProfileView(coach, profile);
}

module.exports = { photoUrl, profileView, getPreview, expressInterest, listInterests, reviewInterest, listProfiles, saveProfile, setProfilePhoto };
