/**
 * The member app's coach section (Coaching tab): who their coach is, and the coach's latest notes on their
 * workouts, on plan workouts and on ones logged alone. Notes only, no replies (owner, 2026-12-18: no chat).
 */
const CoachAppProfile = require("../../models/CoachAppProfile");
const Member = require("../../models/Member");
const SelfWorkoutLog = require("../../models/SelfWorkoutLog");
const User = require("../../models/User");
const WorkoutLog = require("../../models/WorkoutLog");
const WorkoutPlan = require("../../models/WorkoutPlan");
const { profileView } = require("../memberApp/ptInterest");
const { feedbackView } = require("./workoutFeedback");
const { localDateKey } = require("../bi/time");
const { ptLogCoachId, sessionsOf } = require("../payroll/ptSessionValue");
const { tenantTimeZone } = require("./memberCoaching");
const { MEMBER_FIELDS, renewalReason, sincePtStart } = require("./monthlyReport");
const MemberRequest = require("../../models/MemberRequest");
const logger = require("../../utils/logger");

const NOTES_SHOWN = 20;
const HAS_NOTE = { "coachFeedback.text": { $exists: true, $ne: "" } };
async function renewalFor(memberId, tenant, now) {
    const member = await Member.findById(memberId).select(`${MEMBER_FIELDS} PT_sessions used_PT_sessions`).lean().exec();
    const timeZone = tenantTimeZone(tenant);
    const why = member && renewalReason(member, now, timeZone);
    if (!why) return null;
    const [progress, pending] = await Promise.all([
        sincePtStart(member, why.period, { timeZone, now }),
        MemberRequest.exists({ memberId, type: "pt_interest", status: "pending" }),
    ]);
    return {
        reason: why.reason,
        // Already asked: the gym will get back to them.
        requested: Boolean(pending),
        sessionsLeft: why.sessionsLeft,
        endsOn: localDateKey(why.period.endDate, timeZone),
        progress: {
            since: progress.from,
            workouts: progress.workouts,
            ptSessions: progress.ptSessions,
            records: progress.records.length,
            weightChangeKg: progress.body?.start.weightKg != null && progress.body?.end.weightKg != null
                ? Math.round((progress.body.end.weightKg - progress.body.start.weightKg) * 10) / 10
                : null,
        },
    };
}

/** For "Me and my coach", a picture the member shares: only with a coach who agreed to be in it. */
function togetherView(member, coachId, profile) {
    if (!profile?.inMemberPictures) return { inPictures: false, sessionsTogether: 0 };
    const logs = (member.userlog || []).filter((l) => l.type === "pt-session" && ptLogCoachId(l, member) === String(coachId));
    return { inPictures: true, sessionsTogether: logs.reduce((n, l) => n + sessionsOf(l), 0) };
}

async function getCoachSection({ memberId, tenant, pictures = false, now = new Date() }) {
    const member = await Member.findById(memberId).select("current_couch userlog.type userlog.coachId userlog.sessionCount").lean().exec();
    const coachId = member?.current_couch;
    const [coachUser, profile, planLogs, selfLogs] = await Promise.all([
        coachId ? User.findOne({ _id: coachId, isBlocked: { $ne: true } }).select("name").lean().exec() : null,
        coachId ? CoachAppProfile.findOne({ user: coachId }).lean().exec() : null,
        WorkoutLog.find({ memberId, ...HAS_NOTE }).select("planId date coachFeedback").sort({ "coachFeedback.at": -1 }).limit(NOTES_SHOWN).lean().exec(),
        SelfWorkoutLog.find({ memberId, ...HAS_NOTE }).select("clientId date title coachFeedback").sort({ "coachFeedback.at": -1 }).limit(NOTES_SHOWN).lean().exec(),
    ]);
    const planIds = [...new Set(planLogs.map((l) => String(l.planId)))];
    const titles = new Map(
        (planIds.length ? await WorkoutPlan.find({ _id: { $in: planIds }, memberId }).select("title").lean().exec() : []).map((p) => [String(p._id), p.title || ""])
    );
    const notes = [
        ...planLogs.map((log) => ({ kind: "plan", date: log.date, title: titles.get(String(log.planId)) || "", feedback: feedbackView(log.coachFeedback) })),
        ...selfLogs.map((log) => ({ kind: "self", workoutId: log.clientId, date: log.date, title: log.title || "", feedback: feedbackView(log.coachFeedback) })),
    ]
        .sort((a, b) => new Date(b.feedback.at || 0) - new Date(a.feedback.at || 0))
        .slice(0, NOTES_SHOWN);
    // Extra: a failure here never blocks the coach section.
    const renewal = await renewalFor(memberId, tenant, now).catch((error) => {
        logger.warn("coaching", "Renew prompt failed", { error: error.message });
        return null;
    });
    return { coach: coachUser ? { ...(await profileView(coachUser, profile)), ...togetherView(member, coachId, pictures ? profile : null) } : null, notes, renewal };
}

module.exports = { getCoachSection, renewalReason };
