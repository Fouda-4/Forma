/**
 * My training: workouts every member logs on their own, with records, streaks, milestones and rule-based insights.
 * Runs in the gym's tenant context. Members see only their own data; staff see it only through listForStaff, which
 * needs an active PT period (owner rule, 2026-12-17: coaches never see a non-PT member's own logs).
 */
const mongoose = require("mongoose");
const Member = require("../../models/Member");
const ReferenceExercise = require("../../models/ReferenceExercise");
const SelfWorkoutLog = require("../../models/SelfWorkoutLog");
const WorkoutLog = require("../../models/WorkoutLog");
const WorkoutPlan = require("../../models/WorkoutPlan");
const BodyMeasurement = require("../../models/BodyMeasurement");
const { activePtSubscription } = require("../../utils/coachingAccess");
const { localDateKey, addLocalDays } = require("../bi/time");
const { sessionsOf } = require("../payroll/ptSessionValue");
const { pictureYear } = require("../memberApp/classHistory");
const { searchExercises } = require("../exercises/exerciseSearch");
const { loadLoggedVersions, workoutSessions } = require("./adherence");
const { feedbackView } = require("./workoutFeedback");
const { CoachingError, tenantTimeZone, todayKey } = require("./memberCoaching");
const { loadMemberForCoaching } = require("./planLifecycle");
const { computeRecords, computeLifts, muscleSets, weekStreak, visitMilestone, computeInsights } = require("./trainingInsights");

// Wider than a plan's 7 days: a workout kept on the phone offline must not be refused when it is finally sent.
const PAST_DAYS = 30;
const FUTURE_DAYS = 1; // time zone slack on the phone
const RECENT_WORKOUTS = 60;
// shortcut: records are worked out from the newest 1,000 workouts on each visit, store them if members pass that.
const MAX_WORKOUTS = 1000;
const MAX_RECORDS = 50;
const SEARCH_PAGE = 40;

const nameView = (name) => ({ en: name?.en || null, ar: name?.ar || null });

function workoutView(log) {
    return {
        id: log.clientId,
        date: log.date,
        title: log.title || "",
        notes: log.notes || "",
        feedback: feedbackView(log.coachFeedback),
        exercises: (log.exercises || []).map((ex) => ({
            exerciseId: String(ex.exerciseId),
            name: nameView(ex.nameSnapshot),
            primaryMuscle: ex.primaryMuscle || null,
            trackingType: ex.trackingType || "reps_weight",
            sets: (ex.sets || []).map((s) => ({
                reps: s.reps ?? null,
                weightKg: s.weightKg ?? null,
                durationSec: s.durationSec ?? null,
                distanceM: s.distanceM ?? null,
            })),
        })),
    };
}

/** Sets done on a coach's plan, in the shape trainingInsights reads. A bare tick counts as done as planned. */
function planWorkouts(sessions) {
    return sessions.map((session) => ({
        date: session.date,
        exercises: session.exercises.filter((ex) => ex.exerciseId).map((ex) => ({
            exerciseId: ex.exerciseId,
            name: nameView(ex.nameSnapshot),
            primaryMuscle: ex.primaryMuscle || null,
            trackingType: ex.trackingType,
            sets: ex.sets
                .filter((s) => s.target?.type !== "warmup" && (s.done || s.actualReps != null || s.actualWeightKg != null))
                .map((s) => ({
                    reps: s.actualReps ?? s.target?.reps ?? null,
                    weightKg: s.actualWeightKg ?? s.target?.targetWeightKg ?? null,
                    durationSec: s.target?.durationSec ?? null,
                    distanceM: s.target?.distanceM ?? null,
                })),
        })),
    }));
}

/** The member's PT periods, every check-in time and every PT session, without loading the whole member. */
async function loadActivity(memberId) {
    const [row] = await Member.aggregate([
        { $match: { _id: new mongoose.Types.ObjectId(String(memberId)) } },
        { $project: {
            pt_subscriptions: 1,
            subscriptions: 1,
            visits: { $map: {
                input: { $filter: { input: { $ifNull: ["$userlog", []] }, as: "l", cond: { $eq: ["$$l.type", "check-in"] } } },
                as: "l",
                in: "$$l.createdAt",
            } },
            ptLogs: { $filter: { input: { $ifNull: ["$userlog", []] }, as: "l", cond: { $eq: ["$$l.type", "pt-session"] } } },
        } },
    ]).exec();
    return row || { visits: [] };
}

async function loadPlanWorkouts(memberId) {
    const logs = await WorkoutLog.find({ memberId }).sort({ date: -1 }).limit(MAX_WORKOUTS).lean().exec();
    if (!logs.length) return [];
    const plans = await WorkoutPlan.find({ _id: { $in: logs.map((l) => l.planId) }, memberId }).select("title version published").lean().exec();
    return planWorkouts(workoutSessions(logs, plans, await loadLoggedVersions(logs, plans)));
}

/** Every workout the member logged, alone or on a coach's plan, in the shape trainingInsights reads. */
async function loadAllWorkouts(memberId) {
    const [own, planned] = await Promise.all([
        SelfWorkoutLog.find({ memberId }).sort({ date: -1, _id: -1 }).limit(MAX_WORKOUTS).lean().exec(),
        loadPlanWorkouts(memberId),
    ]);
    return [...own.map(workoutView), ...planned];
}

/** The member's year in numbers, for the picture they share. All of January still shows the year that just ended. */
function yearTotals({ workouts, visits, ptLogs = [], today, timeZone }) {
    const year = String(pictureYear(today));
    const inYear = (date) => date.startsWith(year);
    const done = workouts.filter((w) => inYear(w.date) && w.exercises.some((ex) => ex.sets.length));
    const kg = done.flatMap((w) => w.exercises)
        .filter((ex) => ex.trackingType === "reps_weight")
        .flatMap((ex) => ex.sets)
        .reduce((sum, s) => sum + (s.reps || 0) * (s.weightKg || 0), 0);
    return {
        year: Number(year),
        workouts: done.length,
        kg: Math.round(kg),
        records: computeRecords(workouts.filter((w) => w.date.slice(0, 4) <= year)).filter((r) => inYear(r.date) && r.beatsEarlier).length,
        visits: new Set(visits.filter(inYear)).size,
        ptSessions: ptLogs.filter((l) => l.createdAt && inYear(localDateKey(new Date(l.createdAt), timeZone))).reduce((n, l) => n + sessionsOf(l), 0),
    };
}

/** @param {{ records, measurements, insights, ptPreview, pictures }} parts  what the owner left on (services/memberApp/config) */
async function getOverview({ memberId, tenant, parts, now = new Date() }) {
    const timeZone = tenantTimeZone(tenant);
    const today = todayKey(tenant, now);
    const [member, own, planned, weights] = await Promise.all([
        loadActivity(memberId),
        SelfWorkoutLog.find({ memberId }).sort({ date: -1, _id: -1 }).limit(MAX_WORKOUTS).lean().exec(),
        loadPlanWorkouts(memberId),
        parts.insights
            ? BodyMeasurement.find({ memberId, deletedAt: null }).select("measuredAt weightKg").sort({ measuredAt: -1 }).limit(100).lean().exec()
            : [],
    ]);
    const workouts = own.map(workoutView);
    const everything = [...workouts, ...planned];
    const visits = (member.visits || []).filter(Boolean).map((at) => localDateKey(new Date(at), timeZone));
    const monthAgo = addLocalDays(today, -29);
    const records = computeRecords(everything);
    const streakWeeks = weekStreak([...visits, ...everything.map((w) => w.date)], today);
    const hasPt = Boolean(activePtSubscription(member, now));
    const forPictures = parts.records && parts.pictures;
    const insights = parts.insights
        ? computeInsights({
            records,
            weights: weights.map((w) => ({ date: localDateKey(w.measuredAt, timeZone), weightKg: w.weightKg })),
            visitsLast30: new Set(visits.filter((d) => d >= monthAgo && d <= today)).size,
            streakWeeks,
            hasPt,
            today,
        })
        : [];

    return {
        today,
        hasPt,
        workoutCount: everything.length,
        workouts: workouts.slice(0, RECENT_WORKOUTS),
        streakWeeks: parts.records ? streakWeeks : null,
        milestone: parts.records ? visitMilestone(visits.length) : null,
        year: forPictures ? yearTotals({ workouts: everything, visits, ptLogs: member.ptLogs, today, timeZone }) : null,
        // Both are for pictures the member shares.
        lifts: forPictures ? computeLifts(everything) : [],
        muscles: forPictures ? muscleSets(everything.filter((w) => w.date >= monthAgo && w.date <= today)) : [],
        records: parts.records
            ? records.slice(0, MAX_RECORDS).map((r) => ({
                exerciseId: r.exerciseId, name: r.name, trackingType: r.trackingType, set: r.set, date: r.date,
                beatsEarlier: r.beatsEarlier,
            }))
            : [],
        // With the PT preview off there is nothing to offer, so a tip that only sells PT says nothing.
        insights: parts.ptPreview
            ? insights
            : insights.filter((i) => i.type !== "no_plan").map((i) => ({ ...i, offerPt: false })),
    };
}

/** Library exercises for the member's picker. Only the shared library: a gym's own exercises stay with its coaches. */
async function findExercises({ q, muscleGroup, page }) {
    const { exercises, total } = await searchExercises({ query: q, muscleGroup, kind: "reference", page, limit: SEARCH_PAGE });
    return {
        exercises: exercises.map((ex) => ({
            id: ex.id,
            name: ex.name,
            primaryMuscle: ex.primaryMuscle,
            trackingType: ex.trackingType,
            thumbnailUrl: ex.thumbnail?.url || null,
        })),
        page,
        hasMore: page * SEARCH_PAGE < total,
    };
}

/** The numbers a set needs to mean anything, per kind of exercise. */
function isFilled(trackingType, set) {
    if (trackingType === "time") return set.durationSec > 0;
    if (trackingType === "distance_time") return set.distanceM > 0 || set.durationSec > 0;
    return set.reps > 0;
}

/** Saves (or replaces) one workout. Safe to send again: the phone's `clientId` names it. */
async function saveWorkout({ memberId, tenant, clientId, body, now = new Date() }) {
    const today = todayKey(tenant, now);
    if (body.date > addLocalDays(today, FUTURE_DAYS)) throw new CoachingError(400, "LOG_DATE_IN_FUTURE", "You can't log a workout ahead of time.");
    if (body.date < addLocalDays(today, -PAST_DAYS)) {
        throw new CoachingError(400, "LOG_DATE_TOO_OLD", `Workouts can be logged or changed for the last ${PAST_DAYS} days only.`);
    }
    const ids = [...new Set(body.exercises.map((ex) => ex.exerciseId))];
    const found = await ReferenceExercise.find({ _id: { $in: ids } }).select("name primaryMuscle trackingType").lean().exec();
    const byId = new Map(found.map((ex) => [String(ex._id), ex]));
    const exercises = body.exercises.map((ex) => {
        const known = byId.get(ex.exerciseId.toLowerCase());
        if (!known) throw new CoachingError(400, "EXERCISE_NOT_FOUND", "An exercise in this workout is no longer available.");
        const trackingType = known.trackingType || "reps_weight";
        if (!ex.sets.every((set) => isFilled(trackingType, set))) {
            throw new CoachingError(400, "SET_EMPTY", "Fill in every set, or remove the empty ones.");
        }
        return { exerciseId: known._id, nameSnapshot: nameView(known.name), primaryMuscle: known.primaryMuscle, trackingType, sets: ex.sets };
    });
    const log = await SelfWorkoutLog.findOneAndUpdate(
        { memberId, clientId },
        { $set: { date: body.date, title: body.title, notes: body.notes, exercises } },
        { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    ).lean().exec();
    return { workout: workoutView(log) };
}

async function deleteWorkout({ memberId, clientId }) {
    await SelfWorkoutLog.deleteOne({ memberId, clientId }).exec();
    return { deleted: true };
}

/**
 * The member's own workouts for their coach, in the shape the dashboard's logged-workout list shows. Their whole
 * history, but only while PT is active.
 */
async function listForStaff(user, memberId) {
    const { member, access } = await loadMemberForCoaching(user, memberId, "view");
    if (!access.activePt) return { activePt: false, workouts: [] };
    const logs = await SelfWorkoutLog.find({ memberId: member._id }).sort({ date: -1, _id: -1 }).limit(MAX_WORKOUTS).lean().exec();
    return {
        activePt: true,
        workouts: logs.map((log) => ({
            logId: String(log._id),
            kind: "self",
            feedback: feedbackView(log.coachFeedback),
            planId: log.clientId,
            date: log.date,
            planTitle: "",
            dayName: log.title || "",
            notes: log.notes || "",
            setsDone: log.exercises.reduce((n, ex) => n + ex.sets.length, 0),
            setsTotal: null,
            exercises: log.exercises.map((ex, i) => ({
                number: i + 1,
                exerciseId: String(ex.exerciseId),
                nameSnapshot: ex.nameSnapshot,
                trackingType: ex.trackingType,
                sets: ex.sets.map((s, n) => ({
                    number: n + 1,
                    target: null,
                    done: true,
                    actualReps: s.reps ?? null,
                    actualWeightKg: s.weightKg ?? null,
                    actualDurationSec: s.durationSec ?? null,
                    actualDistanceM: s.distanceM ?? null,
                })),
            })),
        })),
    };
}

module.exports = { getOverview, findExercises, saveWorkout, deleteWorkout, listForStaff, planWorkouts, loadAllWorkouts, yearTotals };
