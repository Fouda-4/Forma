const mongoose = require("mongoose");
const Member = require("../../models/Member");
const WorkoutPlan = require("../../models/WorkoutPlan");
const NutritionPlan = require("../../models/NutritionPlan");
const WorkoutLog = require("../../models/WorkoutLog");
const SelfWorkoutLog = require("../../models/SelfWorkoutLog");
const FormClip = require("../../models/FormClip");
const WeeklyCheckIn = require("../../models/WeeklyCheckIn");
const NutritionLog = require("../../models/NutritionLog");
const BodyMeasurement = require("../../models/BodyMeasurement");
const CoachingPlanVersion = require("../../models/CoachingPlanVersion");
const Tenant = require("../../models/Tenant");
const { canCoachMember, activePtSubscription, staffMeasurementFilter, PT_MEMBER_FIELDS } = require("../../utils/coachingAccess");
const { runAsPlatform } = require("../../context/tenantContext");
const { localDateKey, addLocalDays } = require("../bi/time");
const lifecycle = require("./planLifecycle");
const { feedbackView } = require("./workoutFeedback");
const { loadTarget } = require("./responseTime");

/**
 * Coach oversight: how well each PT client follows their plans (docs/COACHING_PLANS_PLAN.md §C7).
 *
 * The first half of this file is pure: it takes plans, logs and measurements and returns numbers. The second half
 * loads them for the oversight routes and the inactivity-alert job.
 *
 * Definitions (all days are the gym's local calendar days, "YYYY-MM-DD"):
 *   - A workout plan is in force from its startDate (or creation) to the earliest of endDate, the day it was hidden
 *     and the day it was archived. Only plans that were published at least once count.
 *   - A scheduled workout day is a weekday that one of the plan's days is assigned to. Plans whose days have no
 *     weekdays are "flexible": they expect `days.length` sessions a week, and any logged day counts.
 *   - A day's set ratio is the share of working sets (not warm-ups) ticked in the best log of that day. The day is
 *     completed when the ratio is at least 80%. Workout adherence = completed / scheduled; sets % = the mean ratio.
 *   - Logs carry the plan version they were made with. Only the latest published version is stored, so a log for an
 *     older version is measured against the same day of the latest version when it still exists, otherwise against
 *     the sets the log itself lists.
 *   - Nutrition: every day a nutrition plan is in force is a planned day. Meals % = ticked meals / planned meals,
 *     where a meal that is not ticked counts by the share of its items ticked.
 *   - Today counts only when something was logged: the day isn't over.
 *   - Streaks: consecutive scheduled days hit (workout completed / meals ≥ 80%). Rest days never break a streak.
 */

const WORKING_SET_TYPES = new Set(["working", "dropset", "failure"]);
const DAY_COMPLETE_RATIO = 0.8;
const MEALS_HIT_RATIO = 0.8;
const INACTIVE_DAYS = 4;
const LOW_ADHERENCE_WINDOW = 14;
const LOW_ADHERENCE_RATIO = 0.5;
const WEIGHT_TOLERANCE_KG = 0.5;
const ALLOWED_DAYS = [7, 14, 30, 90];
const DEFAULT_TIME_ZONE = "Africa/Cairo";
const GOAL_DIRECTION = { fat_loss: -1, hypertrophy: 1 };

const idOf = (v) => (v == null ? null : String(v._id || v));
const round = (n, digits = 3) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** digits) / 10 ** digits);

/** 0 = Sunday, for a calendar day key. */
function weekdayOf(dateKey) {
    const [y, m, d] = dateKey.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Whole days from `a` to `b` (both "YYYY-MM-DD"). */
function daysBetween(a, b) {
    const toUtc = (k) => {
        const [y, m, d] = k.split("-").map(Number);
        return Date.UTC(y, m - 1, d);
    };
    return Math.round((toUtc(b) - toUtc(a)) / 86400000);
}

/** Every day key from `from` to `to`, inclusive. */
function dayKeys(from, to) {
    const out = [];
    for (let k = from; k <= to; k = addLocalDays(k, 1)) out.push(k);
    return out;
}

function toKey(date, timeZone) {
    if (!date) return null;
    const d = new Date(date);
    return Number.isNaN(d.getTime()) ? null : localDateKey(d, timeZone);
}

/** The first and last day a plan is in force, or null when it was never published. */
function planWindow(plan, timeZone = DEFAULT_TIME_ZONE) {
    if (!plan || !plan.version || !plan.published || plan.status === "draft") return null;
    const from = toKey(plan.startDate || plan.createdAt || plan.publishedAt, timeZone);
    if (!from) return null;
    const ends = [toKey(plan.endDate, timeZone)];
    if (plan.visibleToMember === false && plan.hiddenAt) ends.push(toKey(plan.hiddenAt, timeZone));
    if (plan.status === "archived") ends.push(toKey(plan.archivedAt || plan.updatedAt, timeZone));
    const to = ends.filter(Boolean).sort()[0] || null;
    if (to && to < from) return null;
    return { from, to };
}

/** The plan in force on a day: the most recently started one when several overlap. */
function planOn(windows, dateKey) {
    let best = null;
    for (const w of windows) {
        if (w.from > dateKey || (w.to && w.to < dateKey)) continue;
        if (!best || w.from > best.from || (w.from === best.from && String(w.publishedAt || "") > String(best.publishedAt || ""))) best = w;
    }
    return best;
}

function withWindows(plans, timeZone) {
    return (plans || [])
        .map((plan) => {
            const w = planWindow(plan, timeZone);
            return w ? { ...w, plan, id: idOf(plan._id), publishedAt: plan.publishedAt ? new Date(plan.publishedAt).toISOString() : "" } : null;
        })
        .filter(Boolean);
}

function isFlexible(plan) {
    const days = plan?.published?.days || [];
    return days.length > 0 && days.every((d) => !(d.weekdays || []).length);
}

/** Workout plan days assigned to this weekday. */
function scheduledDays(plan, weekday) {
    return (plan?.published?.days || []).filter((d) => (d.weekdays || []).includes(weekday));
}

function workingSetIndexes(day) {
    const keys = new Set();
    (day?.exercises || []).forEach((ex, exerciseIdx) => {
        (ex.sets || []).forEach((set, setIdx) => {
            if (WORKING_SET_TYPES.has(set?.type || "working")) keys.add(`${exerciseIdx}:${setIdx}`);
        });
    });
    return keys;
}

/**
 * Share of working sets ticked in one workout log, 0..1, or null when nothing can be measured.
 * @param {object} log   WorkoutLog
 * @param {object} plan  the log's plan (latest published version), or null
 */
function workoutLogRatio(log, plan) {
    const entries = log?.entries || [];
    const day = (plan?.published?.days || []).find((d) => d.key === log?.dayKey);
    if (day) {
        const working = workingSetIndexes(day);
        if (working.size) {
            let done = 0;
            for (const e of entries) if (e.done && working.has(`${e.exerciseIdx}:${e.setIdx}`)) done += 1;
            return Math.min(1, done / working.size);
        }
    }
    // The day is gone from the latest version (or has no working sets): fall back to what the log lists.
    if (log?.completedAt && !entries.length) return 1;
    if (!entries.length) return null;
    return entries.filter((e) => e.done).length / entries.length;
}

/** Meals planned for a nutrition log's day (or the plan's day for that weekday when there is no log). */
function mealsFor(plan, { dayTypeKey, weekday } = {}) {
    const types = plan?.published?.dayTypes || [];
    if (!types.length) return [];
    const byKey = dayTypeKey ? types.find((t) => t.key === dayTypeKey) : null;
    if (byKey) return byKey.meals || [];
    const byWeekday = weekday != null ? types.find((t) => (t.weekdays || []).includes(weekday)) : null;
    return (byWeekday || types[0]).meals || [];
}

/** Ticked meals in a nutrition log, counting an unticked meal by the share of its items ticked. */
function mealsDone(log, meals) {
    let done = 0;
    for (const m of log?.meals || []) {
        const meal = meals[m.mealIdx];
        if (!meal) continue;
        if (m.done) done += 1;
        else if ((meal.items || []).length) done += Math.min(1, new Set(m.itemsDone || []).size / meal.items.length);
    }
    return Math.min(done, meals.length);
}

function hasWorkoutActivity(log) {
    return Boolean(log?.completedAt) || (log?.entries || []).some((e) => e.done);
}

function hasNutritionActivity(log) {
    return (log?.meals || []).some((m) => m.done || (m.itemsDone || []).length);
}

function streaks(days, isScheduled, isHit, today) {
    let best = 0;
    let run = 0;
    for (const d of days) {
        if (!isScheduled(d)) continue;
        if (isHit(d)) {
            run += 1;
            best = Math.max(best, run);
        } else if (d.date !== today) {
            run = 0;
        }
    }
    return { current: run, best };
}

/**
 * The adherence of one member over [from, to].
 * @param {object} input
 * @param {string} input.from              first day, "YYYY-MM-DD"
 * @param {string} input.to                last day (usually today)
 * @param {string} [input.today]           defaults to `to`
 * @param {object[]} [input.workoutPlans]  published or archived WorkoutPlans (lean)
 * @param {object[]} [input.nutritionPlans]
 * @param {object[]} [input.workoutLogs]
 * @param {object[]} [input.nutritionLogs]
 * @param {object[]} [input.measurements]  BodyMeasurements (deleted ones are ignored)
 * @param {string} [input.timeZone]
 */
function computeAdherence(input) {
    const { from, to, timeZone = DEFAULT_TIME_ZONE } = input;
    const today = input.today || to;
    const wWindows = withWindows(input.workoutPlans, timeZone);
    const nWindows = withWindows(input.nutritionPlans, timeZone);
    const wPlanById = new Map(wWindows.map((w) => [w.id, w.plan]));
    const nPlanById = new Map(nWindows.map((w) => [w.id, w.plan]));

    const wLogsByDate = new Map();
    for (const log of input.workoutLogs || []) {
        if (!wLogsByDate.has(log.date)) wLogsByDate.set(log.date, []);
        wLogsByDate.get(log.date).push(log);
    }
    const nLogsByDate = new Map();
    for (const log of input.nutritionLogs || []) {
        if (!nLogsByDate.has(log.date)) nLogsByDate.set(log.date, []);
        nLogsByDate.get(log.date).push(log);
    }

    const weightByDate = new Map();
    const measurements = (input.measurements || [])
        .filter((m) => !m.deletedAt && Number.isFinite(Number(m.weightKg)))
        .map((m) => ({ date: toKey(m.measuredAt, timeZone), at: new Date(m.measuredAt).getTime(), weightKg: Number(m.weightKg) }))
        .filter((m) => m.date && m.date >= from && m.date <= to)
        .sort((a, b) => a.at - b.at);
    for (const m of measurements) weightByDate.set(m.date, m.weightKg); // the day's last reading wins

    const days = [];
    let lastActivity = null;
    let flexibleExpected = 0;
    let flexibleCompleted = 0;
    let flexibleRatioSum = 0;
    const flexibleWeeks = new Map(); // planId -> days in force in range

    for (const date of dayKeys(from, to)) {
        const weekday = weekdayOf(date);
        const wLogs = wLogsByDate.get(date) || [];
        const nLogs = nLogsByDate.get(date) || [];

        // Workout
        const wInForce = planOn(wWindows, date);
        const ratios = wLogs.map((log) => workoutLogRatio(log, wPlanById.get(idOf(log.planId)) || wInForce?.plan)).filter((r) => r != null);
        const ratio = ratios.length ? Math.max(...ratios) : null;
        const workoutLogged = wLogs.some(hasWorkoutActivity);
        const flexible = Boolean(wInForce && isFlexible(wInForce.plan));
        if (flexible) flexibleWeeks.set(wInForce.id, { plan: wInForce.plan, days: (flexibleWeeks.get(wInForce.id)?.days || 0) + 1 });
        let wScheduled = Boolean(wInForce) && !flexible && scheduledDays(wInForce.plan, weekday).length > 0;
        if (wScheduled && date === today && !workoutLogged) wScheduled = false; // pending, the day isn't over
        if (flexible && workoutLogged) {
            flexibleCompleted += (ratio ?? 0) >= DAY_COMPLETE_RATIO ? 1 : 0;
            flexibleRatioSum += ratio ?? 0;
        }

        // Nutrition
        const nInForce = planOn(nWindows, date);
        let planned = 0;
        let done = 0;
        if (nInForce) {
            const log = nLogs.find((l) => idOf(l.planId) === nInForce.id) || nLogs[0] || null;
            const plan = (log && nPlanById.get(idOf(log.planId))) || nInForce.plan;
            const meals = mealsFor(plan, { dayTypeKey: log?.dayTypeKey, weekday });
            planned = meals.length;
            done = log ? mealsDone(log, meals) : 0;
        }
        const nutritionLogged = nLogs.some(hasNutritionActivity);
        let nActive = planned > 0;
        if (nActive && date === today && !nutritionLogged) nActive = false;

        if (workoutLogged || nutritionLogged) lastActivity = date;

        days.push({
            date,
            workout: {
                inForce: Boolean(wInForce),
                scheduled: wScheduled,
                flexible,
                logged: workoutLogged,
                pct: wScheduled || workoutLogged ? round(ratio ?? 0) : null,
                completed: (ratio ?? 0) >= DAY_COMPLETE_RATIO,
            },
            nutrition: {
                active: nActive,
                logged: nutritionLogged,
                planned: nActive ? planned : 0,
                done: nActive ? round(done) : 0,
                pct: nActive ? round(planned ? done / planned : 0) : null,
            },
            weightKg: weightByDate.get(date) ?? null,
        });
    }

    // Workout totals
    const sched = days.filter((d) => d.workout.scheduled);
    let scheduledCount = sched.length;
    let completedCount = sched.filter((d) => d.workout.completed).length;
    let ratioSum = sched.reduce((s, d) => s + (d.workout.pct || 0), 0);
    for (const { plan, days: inForceDays } of flexibleWeeks.values()) {
        flexibleExpected += Math.round(((plan.published?.days || []).length * inForceDays) / 7);
    }
    if (flexibleExpected > 0) {
        scheduledCount += flexibleExpected;
        completedCount += Math.min(flexibleCompleted, flexibleExpected);
        ratioSum += Math.min(flexibleRatioSum, flexibleExpected);
    }
    const workout = {
        hasPlan: wWindows.some((w) => w.from <= to && (!w.to || w.to >= from)),
        scheduledDays: scheduledCount,
        completedDays: completedCount,
        adherencePct: scheduledCount ? round(completedCount / scheduledCount) : null,
        setsPct: scheduledCount ? round(ratioSum / scheduledCount) : null,
        extraSessions: days.filter((d) => !d.workout.scheduled && !d.workout.flexible && d.workout.logged).length,
    };

    // Nutrition totals
    const nDays = days.filter((d) => d.nutrition.active);
    const plannedMeals = nDays.reduce((s, d) => s + d.nutrition.planned, 0);
    const doneMeals = nDays.reduce((s, d) => s + d.nutrition.done, 0);
    const nutrition = {
        hasPlan: nWindows.some((w) => w.from <= to && (!w.to || w.to >= from)),
        activeDays: nDays.length,
        plannedMeals,
        mealsDone: round(doneMeals, 2),
        adherencePct: plannedMeals ? round(doneMeals / plannedMeals) : null,
    };

    const workoutStreak = streaks(days, (d) => d.workout.scheduled, (d) => d.workout.completed, today);
    const nutritionStreak = streaks(days, (d) => d.nutrition.active, (d) => (d.nutrition.pct || 0) >= MEALS_HIT_RATIO, today);

    const weight = measurements.length
        ? {
            first: measurements[0].weightKg,
            last: measurements[measurements.length - 1].weightKg,
            deltaKg: round(measurements[measurements.length - 1].weightKg - measurements[0].weightKg, 2),
            count: measurements.length,
            points: measurements.map((m) => ({ date: m.date, weightKg: m.weightKg })),
        }
        : { first: null, last: null, deltaKg: null, count: 0, points: [] };

    const latestW = [...wWindows].sort((a, b) => (a.from < b.from ? 1 : -1))[0];
    const latestN = [...nWindows].sort((a, b) => (a.from < b.from ? 1 : -1))[0];
    const goal = latestW?.plan?.published?.goal || latestN?.plan?.published?.goal || null;
    const firstInForce = [...wWindows, ...nWindows].filter((w) => !w.to || w.to >= today).map((w) => w.from).sort()[0] || null;

    const parts = [workout.adherencePct, nutrition.adherencePct].filter((v) => v != null);
    const overallPct = parts.length ? round(parts.reduce((s, v) => s + v, 0) / parts.length) : null;

    return {
        from,
        to,
        goal,
        workout,
        nutrition,
        overallPct,
        streaks: { workout: workoutStreak, nutrition: nutritionStreak },
        lastActivity,
        daysSinceActivity: lastActivity ? daysBetween(lastActivity, today) : null,
        activePlanSince: firstInForce,
        weight,
        days,
    };
}

/** True when the weight moved the wrong way for the plan goal (fat loss → down, hypertrophy → up). */
function weightAgainstGoal(goal, deltaKg, tolerance = WEIGHT_TOLERANCE_KG) {
    const dir = GOAL_DIRECTION[goal];
    if (!dir || deltaKg == null) return false;
    return dir < 0 ? deltaKg > tolerance : deltaKg < -tolerance;
}

/**
 * Flags for one member.
 * @param {object} metrics   computeAdherence result for the chosen period
 * @param {object} recent    computeAdherence result for the last 14 days
 * @param {string} today
 * @returns {string[]} "no_logs_4d" | "low_adherence_14d" | "weight_against_goal"
 */
function computeFlags(metrics, recent, today) {
    const flags = [];
    const since = recent.activePlanSince || metrics.activePlanSince;
    const planActiveLongEnough = since && daysBetween(since, today) >= INACTIVE_DAYS;
    const lastActivity = [metrics.lastActivity, recent.lastActivity].filter(Boolean).sort().pop() || null;
    if (planActiveLongEnough && (!lastActivity || daysBetween(lastActivity, today) >= INACTIVE_DAYS)) flags.push("no_logs_4d");
    if (recent.overallPct != null && recent.overallPct < LOW_ADHERENCE_RATIO) flags.push("low_adherence_14d");
    if (metrics.weight.count >= 2 && weightAgainstGoal(metrics.goal, metrics.weight.deltaKg)) flags.push("weight_against_goal");
    return flags;
}

const versionKey = (planId, version) => `${idOf(planId)}:${version}`;

/**
 * What the member logged, set by set, newest first. Entries are positions in the plan version they were logged
 * against, so they are only ever named from that version: without a copy of it the exercise stays unnamed
 * (nameSnapshot null) rather than taking the name of whatever sits at that position now.
 * @param {object[]} logs      WorkoutLogs
 * @param {object[]} plans     the member's WorkoutPlans (title, version, published)
 * @param {object[]} versions  CoachingPlanVersions for logs made against an older version
 */
function workoutSessions(logs, plans, versions = []) {
    const planById = new Map((plans || []).map((p) => [idOf(p._id), p]));
    const contents = new Map((plans || []).map((p) => [versionKey(p._id, p.version), p.published]));
    for (const v of versions) contents.set(versionKey(v.planId, v.version), v.content);

    return (logs || [])
        .filter((log) => log.completedAt || (log.entries || []).some((e) => e.done || e.actualReps != null || e.actualWeightKg != null))
        .sort((a, b) => (a.date < b.date ? 1 : -1))
        .map((log) => {
            const day = (contents.get(versionKey(log.planId, log.planVersion))?.days || []).find((d) => d.key === log.dayKey);
            const logged = new Map((log.entries || []).map((e) => [`${e.exerciseIdx}:${e.setIdx}`, e]));
            const setView = (set, e, setIdx) => ({
                number: setIdx + 1,
                target: set,
                done: Boolean(e?.done),
                actualReps: e?.actualReps ?? null,
                actualWeightKg: e?.actualWeightKg ?? null,
            });
            let exercises;
            if (day) {
                exercises = (day.exercises || []).map((ex, i) => ({
                    number: i + 1,
                    exerciseId: idOf(ex.exerciseId),
                    nameSnapshot: ex.nameSnapshot || null,
                    primaryMuscle: ex.primaryMuscle || null,
                    trackingType: ex.trackingType || "reps_weight",
                    sets: (ex.sets || []).map((set, s) => setView(set, logged.get(`${i}:${s}`), s)),
                }));
            } else {
                const byExercise = new Map();
                for (const e of log.entries || []) {
                    if (!byExercise.has(e.exerciseIdx)) byExercise.set(e.exerciseIdx, []);
                    byExercise.get(e.exerciseIdx).push(setView(null, e, e.setIdx));
                }
                exercises = [...byExercise].map(([i, sets]) => ({ number: i + 1, exerciseId: null, nameSnapshot: null, trackingType: null, sets }));
            }
            const sets = exercises.flatMap((ex) => ex.sets);
            return {
                logId: idOf(log._id),
                kind: "plan",
                feedback: feedbackView(log.coachFeedback),
                planId: idOf(log.planId),
                date: log.date,
                planTitle: planById.get(idOf(log.planId))?.title || "",
                dayName: day?.name || "",
                setsDone: sets.filter((s) => s.done).length,
                setsTotal: day ? sets.length : null,
                exercises,
            };
        });
}

function parseDays(raw, fallback = 14) {
    const n = Number(raw);
    return ALLOWED_DAYS.includes(n) ? n : fallback;
}

// ---------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------

const COACH_ROLE = "Coach";
const ALL_CLIENT_ROLES = new Set(["Head Coach", "Owner", "General Manager"]);
const PLAN_FIELDS = "memberId coachId title status version publishedAt startDate endDate visibleToMember hiddenAt archivedAt createdAt updatedAt published";
const SUMMARY_MEMBER_FIELDS = `name memberId systemId phone couch_subscription_status ${PT_MEMBER_FIELDS}`;

async function gymTimeZone(tenantId) {
    if (!tenantId) return DEFAULT_TIME_ZONE;
    const tenant = await runAsPlatform(() => Tenant.findById(tenantId).select("settings.locale.timezone").lean());
    return tenant?.settings?.locale?.timezone || DEFAULT_TIME_ZONE;
}

/** Plans, logs and measurements for these members since `from`, grouped by member id. */
/** `members` need PT_MEMBER_FIELDS, or measurements they logged for themselves are left out. */
async function loadCoachingData(members, from, to) {
    const memberIds = members.map((m) => m._id);
    const ids = memberIds.map((id) => new mongoose.Types.ObjectId(String(id)));
    const fromDate = new Date(`${addLocalDays(from, -1)}T00:00:00Z`);
    const planQuery = { memberId: { $in: ids }, status: { $in: ["published", "archived"] }, version: { $gt: 0 } };
    const [wPlans, nPlans, wLogs, nLogs, measurements] = await Promise.all([
        WorkoutPlan.find(planQuery).select(PLAN_FIELDS).lean(),
        NutritionPlan.find(planQuery).select(PLAN_FIELDS).lean(),
        WorkoutLog.find({ memberId: { $in: ids }, date: { $gte: from, $lte: to } }).select("memberId planId planVersion dayKey date entries completedAt coachFeedback").lean(),
        NutritionLog.find({ memberId: { $in: ids }, date: { $gte: from, $lte: to } }).select("memberId planId planVersion dayTypeKey date meals").lean(),
        BodyMeasurement.find({ memberId: { $in: ids }, measuredAt: { $gte: fromDate }, deletedAt: null, ...staffMeasurementFilter(members) }).select("memberId measuredAt weightKg deletedAt").sort({ measuredAt: 1 }).lean(),
    ]);
    const by = new Map(memberIds.map((id) => [String(id), { workoutPlans: [], nutritionPlans: [], workoutLogs: [], nutritionLogs: [], measurements: [] }]));
    const push = (key, rows) => rows.forEach((r) => by.get(idOf(r.memberId))?.[key].push(r));
    push("workoutPlans", wPlans);
    push("nutritionPlans", nPlans);
    push("workoutLogs", wLogs);
    push("nutritionLogs", nLogs);
    push("measurements", measurements);
    return by;
}

/** The stored copies of older plan versions these logs were made against. */
async function loadLoggedVersions(logs, plans) {
    const current = new Set(plans.map((p) => versionKey(p._id, p.version)));
    const older = new Map();
    for (const log of logs) {
        const key = versionKey(log.planId, log.planVersion);
        if (!current.has(key)) older.set(key, { planId: log.planId, version: log.planVersion });
    }
    if (!older.size) return [];
    return CoachingPlanVersion.find({ kind: "workout", $or: [...older.values()] }).select("planId version content").lean();
}

/**
 * The members this user may oversee, with the coach list for the filter.
 * Coach: their own clients (current_couch). Head Coach, Owner, GM: every member with a coach, optionally one coach's.
 */
async function scopedMembers(user, { coachId } = {}) {
    const role = user?.role;
    if (role !== COACH_ROLE && !ALL_CLIENT_ROLES.has(role)) {
        throw lifecycle.httpError(403, "Only coaches can open coaching plans", "COACHING_NOT_COACHING_ROLE");
    }
    const filter = role === COACH_ROLE ? { current_couch: user.id } : { current_couch: { $ne: null } };
    const members = await Member.find(filter).select(SUMMARY_MEMBER_FIELDS).populate("current_couch", "name").lean();
    const coaches = new Map();
    for (const m of members) {
        const c = m.current_couch;
        if (c && c._id) coaches.set(String(c._id), c.name || "");
    }
    let rows = members;
    if (coachId && role !== COACH_ROLE) rows = members.filter((m) => idOf(m.current_couch) === String(coachId));
    return {
        members: rows,
        coaches: role === COACH_ROLE ? [] : [...coaches].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    };
}

function rowFor(member, metrics, recent, today, now) {
    const coach = member.current_couch;
    const { days: _days, ...rest } = metrics;
    return {
        memberId: String(member._id),
        memberCode: member.memberId ?? null,
        systemId: member.systemId ?? null,
        name: member.name || "",
        coach: coach ? { id: idOf(coach), name: coach.name || "" } : null,
        activePt: Boolean(activePtSubscription(member, now)),
        ...rest,
        weight: { first: metrics.weight.first, last: metrics.weight.last, deltaKg: metrics.weight.deltaKg, count: metrics.weight.count },
        recent: { overallPct: recent.overallPct, workoutPct: recent.workout.adherencePct, nutritionPct: recent.nutrition.adherencePct },
        flags: computeFlags(metrics, recent, today),
    };
}

/**
 * GET /summary — one row per PT client the user may see: members with a published plan or an active PT period.
 * Sorted by number of flags, then name.
 */
async function summary(user, { days = 14, coachId = null, now = new Date() } = {}) {
    const period = parseDays(days);
    const timeZone = await gymTimeZone(user.tenantId);
    const today = localDateKey(now, timeZone);
    const from = addLocalDays(today, -(period - 1));
    const recentFrom = addLocalDays(today, -(LOW_ADHERENCE_WINDOW - 1));
    const loadFrom = from < recentFrom ? from : recentFrom;

    const { members, coaches } = await scopedMembers(user, { coachId });
    const visible = members.filter((m) => canCoachMember(user, m, { now }).canView);
    const data = visible.length ? await loadCoachingData(visible, loadFrom, today) : new Map();

    const rows = [];
    for (const member of visible) {
        const d = data.get(String(member._id));
        const hasPlans = d.workoutPlans.length || d.nutritionPlans.length;
        if (!hasPlans && !activePtSubscription(member, now)) continue;
        const metrics = computeAdherence({ ...d, from, to: today, today, timeZone });
        const recent = computeAdherence({ ...d, from: recentFrom, to: today, today, timeZone });
        rows.push(rowFor(member, metrics, recent, today, now));
    }
    rows.sort((a, b) => b.flags.length - a.flags.length || a.name.localeCompare(b.name));
    return { days: period, from, to: today, coaches, rows };
}

/** GET /member/:memberId — the daily series behind the charts, the sets logged, plus the same metrics and flags as the summary. */
async function memberDetail(user, memberId, { days = 30, now = new Date() } = {}) {
    const period = parseDays(days, 30);
    const { member } = await lifecycle.loadMemberForCoaching(user, memberId, "view");
    const timeZone = await gymTimeZone(user.tenantId);
    const today = localDateKey(now, timeZone);
    const from = addLocalDays(today, -(period - 1));
    const recentFrom = addLocalDays(today, -(LOW_ADHERENCE_WINDOW - 1));
    const loadFrom = from < recentFrom ? from : recentFrom;
    const data = (await loadCoachingData([member], loadFrom, today)).get(String(member._id));
    const metrics = computeAdherence({ ...data, from, to: today, today, timeZone });
    const recent = computeAdherence({ ...data, from: recentFrom, to: today, today, timeZone });
    const logs = data.workoutLogs.filter((l) => l.date >= from);
    const versions = await loadLoggedVersions(logs, data.workoutPlans);
    return {
        days: period,
        from,
        to: today,
        member: { id: String(member._id), name: member.name || "", memberId: member.memberId ?? null },
        metrics: { ...metrics, days: undefined },
        flags: computeFlags(metrics, recent, today),
        series: metrics.days.map((d) => ({
            date: d.date,
            workoutPct: d.workout.pct,
            workoutScheduled: d.workout.scheduled,
            workoutCompleted: d.workout.scheduled || d.workout.logged ? d.workout.completed : null,
            mealsPct: d.nutrition.pct,
            weightKg: d.weightKg,
        })),
        weightPoints: metrics.weight.points,
        workouts: workoutSessions(logs, data.workoutPlans, versions),
    };
}

const QUEUE_DAYS = 14;
const QUEUE_MAX = 200;

/**
 * GET /review-queue — workouts the user's PT clients logged in the last 14 days that have no coach note yet, newest
 * first, plus each client's last workout day. Plan workouts and workouts logged alone (My training) alike. Only
 * clients with an active PT period: a workout logged alone is visible to staff only then.
 */
async function reviewQueue(user, { now = new Date() } = {}) {
    const timeZone = await gymTimeZone(user.tenantId);
    const today = localDateKey(now, timeZone);
    const from = addLocalDays(today, -(QUEUE_DAYS - 1));
    const { members } = await scopedMembers(user);
    const clients = members.filter((m) => activePtSubscription(m, now) && canCoachMember(user, m, { now }).canView);
    if (!clients.length) return { from, to: today, items: [], lastWorkout: {} };
    const byId = new Map(clients.map((m) => [String(m._id), m]));
    const range = { memberId: { $in: [...byId.keys()] }, date: { $gte: from, $lte: today } };
    const [planLogs, selfLogs, clips, checkIns] = await Promise.all([
        WorkoutLog.find(range).select("memberId planId date entries completedAt coachFeedback createdAt").lean().exec(),
        SelfWorkoutLog.find(range).select("memberId date title exercises coachFeedback createdAt").lean().exec(),
        // Form clips wait for a note too; kept a week by default, so all of them are recent.
        FormClip.find({ memberId: range.memberId, status: "ready", "coachFeedback.text": { $exists: false } }).select("memberId exercise createdAt").lean().exec(),
        WeeklyCheckIn.find({ memberId: range.memberId, weekKey: { $gte: addLocalDays(from, -6) }, "coachFeedback.text": { $exists: false } })
            .select("memberId weekKey createdAt updatedAt").lean().exec(),
    ]);
    const planIds = [...new Set(planLogs.map((l) => String(l.planId)))];
    const titles = new Map(
        (planIds.length ? await WorkoutPlan.find({ _id: { $in: planIds } }).select("title").lean() : []).map((p) => [String(p._id), p.title || ""])
    );

    const lastWorkout = {};
    const items = [];
    const add = (log, kind, title, sets) => {
        const id = String(log.memberId);
        if (!lastWorkout[id] || lastWorkout[id] < log.date) lastWorkout[id] = log.date;
        if (log.coachFeedback?.text) return;
        const member = byId.get(id);
        items.push({
            memberId: id,
            systemId: member.systemId ?? null,
            memberCode: member.memberId ?? null,
            name: member.name || "",
            coach: member.current_couch?.name || "",
            kind,
            logId: String(log._id),
            sentAt: log.createdAt || null,
            date: log.date,
            title,
            sets,
        });
    };
    for (const log of planLogs) {
        if (!hasWorkoutActivity(log)) continue;
        add(log, "plan", titles.get(String(log.planId)) || "", (log.entries || []).filter((e) => e.done).length);
    }
    for (const log of selfLogs) add(log, "self", log.title || "", (log.exercises || []).reduce((n, ex) => n + (ex.sets || []).length, 0));
    for (const row of checkIns) {
        const member = byId.get(String(row.memberId));
        items.push({
            memberId: String(row.memberId),
            systemId: member.systemId ?? null,
            memberCode: member.memberId ?? null,
            name: member.name || "",
            coach: member.current_couch?.name || "",
            kind: "checkin",
            logId: String(row._id),
            sentAt: row.createdAt || null,
            date: localDateKey(row.updatedAt, timeZone),
            title: "",
            sets: 0,
        });
    }
    for (const clip of clips) {
        const member = byId.get(String(clip.memberId));
        items.push({
            memberId: String(clip.memberId),
            systemId: member.systemId ?? null,
            memberCode: member.memberId ?? null,
            name: member.name || "",
            coach: member.current_couch?.name || "",
            kind: "clip",
            logId: String(clip._id),
            sentAt: clip.createdAt || null,
            date: localDateKey(clip.createdAt, timeZone),
            title: clip.exercise || "",
            sets: 0,
        });
    }
    items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name)));
    // The gym's response target (null = none): the dashboard marks items waiting longer as late.
    const responseTargetHours = await loadTarget(user.tenantId);
    return { from, to: today, items: items.slice(0, QUEUE_MAX), total: items.length, lastWorkout, responseTargetHours };
}

module.exports = {
    // pure
    WORKING_SET_TYPES,
    DAY_COMPLETE_RATIO,
    INACTIVE_DAYS,
    ALLOWED_DAYS,
    weekdayOf,
    daysBetween,
    dayKeys,
    planWindow,
    workoutLogRatio,
    mealsFor,
    mealsDone,
    computeAdherence,
    computeFlags,
    weightAgainstGoal,
    workoutSessions,
    hasWorkoutActivity,
    parseDays,
    // queries
    gymTimeZone,
    loadCoachingData,
    loadLoggedVersions,
    scopedMembers,
    summary,
    memberDetail,
    reviewQueue,
};
