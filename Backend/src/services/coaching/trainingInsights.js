/**
 * Records, streaks, milestones and insights for My training. Pure functions, rules only: nothing is stored and no AI
 * is involved. Workouts come in one shape, whether the member logged them alone or on a coach's plan:
 *   { date: "YYYY-MM-DD", exercises: [{ exerciseId, name: {en, ar}, trackingType, sets: [{reps, weightKg, durationSec, distanceM}] }] }
 */
const { addLocalDays } = require("../bi/time");

const STALL_DAYS = 21;
const STALL_SESSIONS = 3; // workouts since the best one that did not beat it
const STALL_ACTIVE_DAYS = 14; // still doing the exercise
const PR_DAYS = 7;
const FLAT_WEIGHT_DAYS = 42;
const FLAT_WEIGHT_SPAN = 21;
const FLAT_WEIGHT_KG = 0.5;
const BUSY_VISITS = 12; // in the last 30 days
const STREAK_WEEKS = [4, 8, 12, 26, 52];
const MILESTONES = [10, 25, 50, 100, 150, 200, 300, 400, 500, 750, 1000];
const MAX_PER_TYPE = 2;
const LIFT_DAYS = 3; // days with an exercise before "then and now" says anything
const MAX_LIFTS = 10;

const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/**
 * How good a set is, comparable within one exercise; null when it has nothing to compare.
 * Weights use estimated one-rep max (Epley) so 60 kg × 10 beats 60 kg × 8. Reps past 12 say little about strength.
 */
function setScore(trackingType, set) {
    const n = (v) => (Number(v) > 0 ? Number(v) : null);
    switch (trackingType) {
        case "reps": return n(set.reps);
        case "time": return n(set.durationSec);
        case "distance_time": return n(set.distanceM);
        default: {
            const weight = n(set.weightKg);
            const reps = n(set.reps);
            return weight && reps ? weight * (1 + Math.min(reps, 12) / 30) : null;
        }
    }
}

/** The best set ever per exercise, newest record first, with what the stall rule needs. */
function computeRecords(workouts) {
    const byExercise = new Map();
    for (const workout of [...workouts].sort((a, b) => (a.date < b.date ? -1 : 1))) {
        for (const ex of workout.exercises || []) {
            if (!ex.exerciseId) continue;
            let best = null;
            for (const set of ex.sets || []) {
                const score = setScore(ex.trackingType, set);
                if (score != null && (!best || score > best.score)) best = { score, set };
            }
            if (!best) continue;
            const key = String(ex.exerciseId);
            const row = byExercise.get(key) || { exerciseId: key, score: 0, date: null, dates: new Set(), firstDate: workout.date };
            row.name = ex.name;
            row.trackingType = ex.trackingType;
            row.dates.add(workout.date);
            if (best.score > row.score) Object.assign(row, { score: best.score, set: best.set, date: workout.date });
            byExercise.set(key, row);
        }
    }
    return [...byExercise.values()]
        .map(({ dates, firstDate, ...row }) => {
            const days = [...dates].sort();
            return {
                ...row,
                sessions: days.length,
                sessionsSinceBest: days.filter((d) => d > row.date).length,
                lastDate: days[days.length - 1],
                beatsEarlier: row.date > firstDate,
            };
        })
        .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/**
 * Weight exercises the member got stronger at, biggest gain first: the heaviest weight of the first day, then each day
 * that beat every earlier one.
 */
function computeLifts(workouts) {
    const byExercise = new Map();
    for (const workout of [...workouts].sort((a, b) => (a.date < b.date ? -1 : 1))) {
        for (const ex of workout.exercises || []) {
            if (!ex.exerciseId || ex.trackingType !== "reps_weight") continue;
            const weightKg = Math.max(0, ...(ex.sets || []).filter((s) => s.reps > 0).map((s) => Number(s.weightKg) || 0));
            if (!weightKg) continue;
            const key = String(ex.exerciseId);
            const row = byExercise.get(key) || { exerciseId: key, days: new Set(), points: [] };
            row.name = ex.name;
            row.days.add(workout.date);
            const last = row.points[row.points.length - 1];
            if (last?.date === workout.date) last.weightKg = Math.max(last.weightKg, weightKg);
            else if (!last || weightKg > last.weightKg) row.points.push({ date: workout.date, weightKg });
            byExercise.set(key, row);
        }
    }
    const gain = ({ points }) => points[points.length - 1].weightKg / points[0].weightKg;
    return [...byExercise.values()]
        .filter((row) => row.days.size >= LIFT_DAYS && row.points.length > 1)
        .sort((a, b) => gain(b) - gain(a))
        .slice(0, MAX_LIFTS)
        .map(({ exerciseId, name, points }) => ({ exerciseId, name, points }));
}

/** Sets done per main muscle, most first. Cardio trains no one muscle. */
function muscleSets(workouts) {
    const sets = new Map();
    for (const ex of workouts.flatMap((w) => w.exercises || [])) {
        if (!ex.primaryMuscle || ex.primaryMuscle === "cardio" || !ex.sets?.length) continue;
        sets.set(ex.primaryMuscle, (sets.get(ex.primaryMuscle) || 0) + ex.sets.length);
    }
    return [...sets].map(([muscle, count]) => ({ muscle, sets: count })).sort((a, b) => b.sets - a.sets);
}

/** Weeks in a row (Saturday to Friday) with at least one active day. This week does not break it while it is still open. */
function weekStreak(dates, today) {
    // 1970-01-03 was a Saturday.
    const weekOf = (key) => Math.floor(daysBetween("1970-01-03", key) / 7);
    const weeks = new Set(dates.filter((d) => d <= today).map(weekOf));
    let week = weekOf(today);
    if (!weeks.has(week)) week -= 1;
    let streak = 0;
    while (weeks.has(week)) {
        streak += 1;
        week -= 1;
    }
    return streak;
}

function visitMilestone(visits) {
    return {
        visits,
        reached: MILESTONES.filter((m) => m <= visits).pop() || null,
        next: MILESTONES.find((m) => m > visits) || null,
    };
}

/**
 * @param {object} input
 * @param {object[]} input.records      from computeRecords
 * @param {{ date: string, weightKg: number }[]} input.weights
 * @param {number} input.visitsLast30
 * @param {number} input.streakWeeks
 * @param {boolean} input.hasPt         members with a coach get no "you need help" nudges
 * @param {string} input.today
 * @returns {{ type, offerPt, exercise?, days?, set?, trackingType?, visits?, weeks?, weightKg? }[]}
 */
function computeInsights({ records, weights, visitsLast30, streakWeeks, hasPt, today }) {
    const stalls = [];
    const wins = [];
    for (const r of records) {
        const age = daysBetween(r.date, today);
        if (r.beatsEarlier && age <= PR_DAYS) {
            wins.push({ type: "record", offerPt: false, exercise: r.name, trackingType: r.trackingType, set: r.set });
        } else if (age >= STALL_DAYS && r.sessionsSinceBest >= STALL_SESSIONS && daysBetween(r.lastDate, today) <= STALL_ACTIVE_DAYS) {
            stalls.push({ type: "stall", offerPt: !hasPt, exercise: r.name, days: age });
        }
    }
    const out = [...wins.slice(0, MAX_PER_TYPE), ...stalls.slice(0, MAX_PER_TYPE)];

    const recent = weights
        .filter((w) => w.weightKg && w.date >= addLocalDays(today, -FLAT_WEIGHT_DAYS) && w.date <= today)
        .sort((a, b) => (a.date < b.date ? -1 : 1));
    if (recent.length >= 3) {
        const span = daysBetween(recent[0].date, recent[recent.length - 1].date);
        const kgs = recent.map((w) => w.weightKg);
        if (span >= FLAT_WEIGHT_SPAN && Math.max(...kgs) - Math.min(...kgs) <= FLAT_WEIGHT_KG) {
            out.push({ type: "weight_flat", offerPt: !hasPt, days: span, weightKg: kgs[kgs.length - 1] });
        }
    }
    if (!hasPt && visitsLast30 >= BUSY_VISITS) out.push({ type: "no_plan", offerPt: true, visits: visitsLast30 });
    if (STREAK_WEEKS.includes(streakWeeks)) out.push({ type: "streak", offerPt: false, weeks: streakWeeks });
    return out;
}

module.exports = { setScore, computeRecords, computeLifts, muscleSets, weekStreak, visitMilestone, computeInsights, daysBetween, STREAK_WEEKS };
