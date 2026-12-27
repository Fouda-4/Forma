import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const mongoose = require("mongoose");
const Member = require("../models/Member");
const MemberRequest = require("../models/MemberRequest");
const Lead = require("../models/Lead");
const Notification = require("../models/Notification");
const User = require("../models/User");
const ReferenceExercise = require("../models/ReferenceExercise");
const CoachAppProfile = require("../models/CoachAppProfile");
const SelfWorkoutLog = require("../models/SelfWorkoutLog");
const WorkoutLog = require("../models/WorkoutLog");
const BodyMeasurement = require("../models/BodyMeasurement");
const Tenant = require("../models/Tenant");
const insights = require("../services/coaching/trainingInsights");
const training = require("../services/coaching/selfTraining");
const memberCoaching = require("../services/coaching/memberCoaching");
const measurements = require("../services/coaching/measurements");
const ptInterest = require("../services/memberApp/ptInterest");
const workoutFeedback = require("../services/coaching/workoutFeedback");
const adherence = require("../services/coaching/adherence");
const coachNotes = require("../services/coaching/coachNotes");
const WorkoutPlan = require("../models/WorkoutPlan");
const FormClip = require("../models/FormClip");
const WeeklyCheckIn = require("../models/WeeklyCheckIn");
const Location = require("../models/Location");
const SessionSlot = require("../models/SessionSlot");
const { getAttendance } = require("../controllers/memberPortalController");
const { topClasses } = require("../services/memberApp/classHistory");
const push = require("../services/push/memberPush");
const { staffMeasurementFilter } = require("../utils/coachingAccess");
const { selfWorkoutSchema, coachProfileSchema, reviewInterestSchema } = require("../validation/memberTrainingSchemas");

const NOW = new Date("2026-12-17T10:00:00Z");
const oid = () => new mongoose.Types.ObjectId();
const tenant = { _id: oid(), settings: { locale: { timezone: "Africa/Cairo" } } };
const memberId = oid();
const coachId = oid();
const PT = { startDate: new Date("2026-12-01"), endDate: new Date("2026-12-31"), sessions: 8 };
const allParts = { records: true, measurements: true, insights: true, ptPreview: true, pictures: true };

/** A query that resolves to `value` however it is chained. */
function query(value) {
    const q = {};
    for (const m of ["select", "sort", "limit", "populate", "lean"]) q[m] = () => q;
    q.exec = async () => value;
    q.then = (ok, fail) => Promise.resolve(value).then(ok, fail);
    return q;
}

const bench = { en: "Bench press", ar: null };
const set = (weightKg, reps) => ({ weightKg, reps, durationSec: null, distanceM: null });
const workout = (date, sets, exerciseId = "a".repeat(24)) => ({ date, exercises: [{ exerciseId, name: bench, trackingType: "reps_weight", sets }] });

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ["Date"] }); });
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("insight rules", () => {
    const base = { records: [], weights: [], visitsLast30: 0, streakWeeks: 0, hasPt: false, today: "2026-12-17" };

    it("finds the best set, and calls it a record only when it beat an earlier day", () => {
        const [first] = insights.computeRecords([workout("2026-12-15", [set(60, 10), set(70, 5)])]);
        expect(first).toMatchObject({ set: { weightKg: 70, reps: 5 }, date: "2026-12-15", beatsEarlier: false });
        const records = insights.computeRecords([workout("2026-12-15", [set(80, 5)]), workout("2026-12-01", [set(70, 5)])]);
        expect(insights.computeInsights({ ...base, records }).map((i) => i.type)).toEqual(["record"]);
    });

    it("says a lift is stuck after 3 weeks and 3 workouts, and offers PT only without a coach", () => {
        const records = insights.computeRecords([
            workout("2026-11-20", [set(80, 5)]),
            workout("2026-12-01", [set(75, 5)]), workout("2026-12-08", [set(80, 5)]), workout("2026-12-14", [set(77.5, 5)]),
        ]);
        expect(insights.computeInsights({ ...base, records })).toEqual([{ type: "stall", offerPt: true, exercise: bench, days: 27 }]);
        expect(insights.computeInsights({ ...base, records, hasPt: true })[0].offerPt).toBe(false);
        expect(insights.computeInsights({ ...base, records, today: "2027-01-20" })).toEqual([]);
    });

    it("spots flat weight, busy members without a plan, and week streaks", () => {
        const weights = [{ date: "2026-11-15", weightKg: 80 }, { date: "2026-12-01", weightKg: 80.3 }, { date: "2026-12-16", weightKg: 80.1 }];
        const types = insights.computeInsights({ ...base, weights, visitsLast30: 14, streakWeeks: 8 }).map((i) => i.type);
        expect(types).toEqual(["weight_flat", "no_plan", "streak"]);
    });

    it("keeps a week streak while the current week is still empty", () => {
        // 2026-12-17 is a Thursday: its week began Saturday the 12th.
        expect(insights.weekStreak(["2026-12-10", "2026-12-01", "2026-11-25"], "2026-12-17")).toBe(3);
        expect(insights.weekStreak(["2026-12-01"], "2026-12-17")).toBe(0);
        expect(insights.visitMilestone(52)).toEqual({ visits: 52, reached: 50, next: 100 });
    });
});

describe("own workouts", () => {
    const exerciseId = oid();
    const body = (over = {}) => selfWorkoutSchema.parse({
        date: "2026-12-17", exercises: [{ exerciseId: String(exerciseId), sets: [{ reps: 10, weightKg: 60 }] }], ...over,
    });

    beforeEach(() => {
        vi.spyOn(ReferenceExercise, "find").mockReturnValue(query([{ _id: exerciseId, name: bench, primaryMuscle: "chest", trackingType: "reps_weight" }]));
    });

    it("saves under the phone's id, only for the signed-in member, with the library's own names", async () => {
        const save = vi.spyOn(SelfWorkoutLog, "findOneAndUpdate").mockImplementation((filter, update) => query({ ...filter, ...update.$set }));
        const args = { memberId, tenant, clientId: "phone-id-1", body: body(), now: NOW };
        const out = await training.saveWorkout(args);
        await training.saveWorkout(args);
        expect(save.mock.calls[0][0]).toEqual({ memberId, clientId: "phone-id-1" });
        expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
        expect(save.mock.calls[0][2]).toMatchObject({ upsert: true });
        expect(out.workout.exercises[0]).toMatchObject({ name: bench, trackingType: "reps_weight", sets: [{ reps: 10, weightKg: 60 }] });
    });

    it("refuses empty sets, unknown exercises and dates out of range", async () => {
        const run = (over) => training.saveWorkout({ memberId, tenant, clientId: "phone-id-1", body: body(over), now: NOW });
        await expect(run({ exercises: [{ exerciseId: String(exerciseId), sets: [{ weightKg: 60 }] }] })).rejects.toMatchObject({ code: "SET_EMPTY" });
        await expect(run({ exercises: [{ exerciseId: String(oid()), sets: [{ reps: 5 }] }] })).rejects.toMatchObject({ code: "EXERCISE_NOT_FOUND" });
        await expect(run({ date: "2026-12-20" })).rejects.toMatchObject({ code: "LOG_DATE_IN_FUTURE" });
        await expect(run({ date: "2026-11-01" })).rejects.toMatchObject({ code: "LOG_DATE_TOO_OLD" });
    });

    it("counts sets ticked on a coach's plan, without warm-ups", () => {
        const [out] = training.planWorkouts([{ date: "2026-12-10", exercises: [{ exerciseId: "x", nameSnapshot: bench, trackingType: "reps_weight", sets: [
            { target: { type: "warmup", reps: 10, targetWeightKg: 200 }, done: true, actualReps: null, actualWeightKg: null },
            { target: { type: "working", reps: 8, targetWeightKg: 60 }, done: true, actualReps: null, actualWeightKg: 62.5 },
            { target: { type: "working", reps: 8, targetWeightKg: 60 }, done: false, actualReps: null, actualWeightKg: null },
        ] }] }]);
        expect(out.exercises[0].sets).toEqual([{ reps: 8, weightKg: 62.5, durationSec: null, distanceM: null }]);
    });

    it("shows only what the owner left on", async () => {
        const visits = Array.from({ length: 14 }, (_, i) => new Date(NOW.getTime() - i * 2 * 86400000));
        vi.spyOn(Member, "aggregate").mockReturnValue(query([{ visits }]));
        vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([]));
        vi.spyOn(WorkoutLog, "find").mockReturnValue(query([]));
        vi.spyOn(BodyMeasurement, "find").mockReturnValue(query([]));
        const on = await training.getOverview({ memberId, tenant, parts: allParts, now: NOW });
        expect(on).toMatchObject({ today: "2026-12-17", hasPt: false, milestone: { visits: 14, reached: 10, next: 25 } });
        expect(on.insights.map((i) => i.type)).toContain("no_plan");
        const noPreview = await training.getOverview({ memberId, tenant, parts: { ...allParts, ptPreview: false }, now: NOW });
        expect(noPreview.insights.some((i) => i.offerPt || i.type === "no_plan")).toBe(false);
        const off = await training.getOverview({ memberId, tenant, parts: { records: false, insights: false, ptPreview: false }, now: NOW });
        expect(off).toMatchObject({ streakWeeks: null, milestone: null, year: null, records: [], insights: [] });
    });

    it("adds up the year, and keeps showing it through January", () => {
        const input = {
            workouts: [
                workout("2027-01-05", [set(200, 5)]),
                workout("2026-12-15", [set(80, 5), set(null, 20)]),
                workout("2026-03-01", [set(60, 10)]),
                workout("2026-02-01", []), // a plan day with nothing ticked
                workout("2025-12-30", [set(50, 10)]),
            ],
            visits: ["2026-12-15", "2026-12-15", "2026-03-01", "2025-12-30"],
            ptLogs: [{ type: "pt-session", createdAt: new Date("2026-05-01T10:00:00Z") }, { type: "pt-session", createdAt: new Date("2025-12-31T23:30:00Z") }],
            timeZone: "Africa/Cairo",
        };
        // 31 December 23:30 UTC is already 1 January in Cairo.
        const year = { year: 2026, workouts: 2, kg: 1000, records: 1, visits: 2, ptSessions: 2 };
        expect(training.yearTotals({ ...input, today: "2026-12-31" })).toEqual(year);
        expect(training.yearTotals({ ...input, today: "2027-01-31" })).toEqual(year);
        expect(training.yearTotals({ ...input, today: "2027-02-01" })).toMatchObject({ year: 2027, workouts: 1, kg: 1000 });
    });

    it("follows a lift from its first weight to its best, only when it went up", () => {
        const up = [workout("2026-12-15", [set(65, 3)]), workout("2026-12-08", [set(55, 5)]), workout("2026-12-01", [set(50, 5), set(60, 5)]), workout("2026-11-01", [set(45, 10), set(50, 0)])];
        expect(insights.computeLifts(up)).toEqual([{ exerciseId: "a".repeat(24), name: bench, points: [
            { date: "2026-11-01", weightKg: 45 }, { date: "2026-12-01", weightKg: 60 }, { date: "2026-12-15", weightKg: 65 },
        ] }]);
        expect(insights.computeLifts(up.slice(0, 2))).toEqual([]); // two days only
        expect(insights.computeLifts(["01", "02", "03"].map((d) => workout(`2026-12-${d}`, [set(50, 5)])))).toEqual([]);
    });

    it("counts the last 30 days' sets per muscle, coach plans too, without cardio", async () => {
        const log = (date, primaryMuscle, sets) => ({ clientId: date, date, exercises: [{ exerciseId, nameSnapshot: bench, primaryMuscle, trackingType: "reps_weight", sets: Array(sets).fill({ reps: 5, weightKg: 50 }) }] });
        vi.spyOn(Member, "aggregate").mockReturnValue(query([{ visits: [] }]));
        vi.spyOn(BodyMeasurement, "find").mockReturnValue(query([]));
        vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([log("2026-12-10", "chest", 3), log("2026-12-09", "cardio", 1), log("2026-10-01", "quads", 9)]));
        vi.spyOn(WorkoutLog, "find").mockReturnValue(query([{ _id: "l1", planId: "p1", planVersion: 1, dayKey: "a", date: "2026-12-11", entries: [0, 1, 2, 3].map((setIdx) => ({ exerciseIdx: 0, setIdx, done: true })) }]));
        vi.spyOn(WorkoutPlan, "find").mockReturnValue(query([{ _id: "p1", version: 1, published: { days: [{ key: "a", exercises: [
            { exerciseId, nameSnapshot: bench, primaryMuscle: "lats", trackingType: "reps_weight", sets: Array(5).fill({ reps: 8, targetWeightKg: 40 }) },
        ] }] } }]));
        const out = await training.getOverview({ memberId, tenant, parts: allParts, now: NOW });
        expect(out.muscles).toEqual([{ muscle: "lats", sets: 4 }, { muscle: "chest", sets: 3 }]);
        expect((await training.getOverview({ memberId, tenant, parts: { ...allParts, records: false }, now: NOW }))).toMatchObject({ lifts: [], muscles: [] });
        expect((await training.getOverview({ memberId, tenant, parts: { ...allParts, pictures: false }, now: NOW }))).toMatchObject({ year: null, lifts: [], muscles: [] });
    });

    it("ranks the year's classes by visits, under their latest name", () => {
        const at = (sessionId, sessionName, day) => ({ sessionId, sessionName, createdAt: new Date(`${day}T10:00:00Z`) });
        const checkIns = [at("s", "Old Spin", "2025-06-01"), at("s", "Spin", "2026-01-02"), at("y", "Yoga", "2026-02-01"), at("s", "Spinning", "2026-03-01"), { createdAt: NOW }];
        const top = { year: 2026, classes: [{ name: "Spinning", visits: 2 }, { name: "Yoga", visits: 1 }] };
        expect(topClasses(checkIns, { today: "2026-12-17", timeZone: "Africa/Cairo" })).toEqual(top);
        expect(topClasses(checkIns, { today: "2027-01-20", timeZone: "Africa/Cairo" })).toEqual(top);
    });

    it("lists check-ins with the class's coach, and the year's classes on the first page only", async () => {
        const [slotId, guestSlot, locationId, omar] = [oid(), oid(), oid(), oid()];
        const spin = { _id: oid(), createdAt: NOW, sessionId: oid(), sessionName: "Spinning", text: "Session", locationId };
        const items = [{ ...spin, slotId }, { ...spin, slotId: guestSlot }, spin, { _id: oid(), createdAt: NOW, text: "Checked in" }];
        vi.spyOn(Member, "aggregate").mockImplementation(async (steps) => [{ items, total: 3, ...(steps[2].$project.classes ? { classes: [spin, spin] } : {}) }]);
        vi.spyOn(Location, "find").mockReturnValue(query([{ _id: locationId, name: "Nasr City" }]));
        vi.spyOn(SessionSlot, "find").mockReturnValue(query([{ _id: slotId, coachIds: [coachId, omar] }, { _id: guestSlot, coachIds: [], guestCoachName: "Nour" }]));
        vi.spyOn(User, "find").mockReturnValue(query([{ _id: coachId, name: "Salma" }, { _id: omar, name: "Omar" }]));
        const get = async (page, pictures = true) => {
            const res = { json: vi.fn(), status: vi.fn(() => res) };
            await getAttendance({ query: { page }, memberAuth: { memberId: String(memberId) }, tenant, memberAppConfig: { modules: { pictures } } }, res);
            return res.json.mock.calls[0][0];
        };
        const first = await get("1");
        expect(first.topClasses).toEqual({ year: 2026, classes: [{ name: "Spinning", visits: 2 }] });
        expect(first.items.map((i) => [i.kind, i.sessionName, i.coachName, i.branch])).toEqual([
            ["session", "Spinning", "Salma, Omar", "Nasr City"], ["session", "Spinning", "Nour", "Nasr City"], ["session", "Spinning", null, "Nasr City"], ["gym", null, null, null],
        ]);
        const second = await get("2");
        expect(second).not.toHaveProperty("topClasses");
        expect(second).toMatchObject({ page: 2, total: 3, items: first.items });
        const locked = await get("1", false);
        expect(locked).not.toHaveProperty("topClasses");
        expect(locked.items.map((i) => i.coachName)).toEqual([null, null, null, null]);
    });

    it("tells the app which records beat an earlier time", async () => {
        const log = (date, weightKg) => ({ clientId: date, date, exercises: [{ exerciseId, nameSnapshot: bench, trackingType: "reps_weight", sets: [{ reps: 5, weightKg }] }] });
        vi.spyOn(Member, "aggregate").mockReturnValue(query([{ visits: [] }]));
        vi.spyOn(WorkoutLog, "find").mockReturnValue(query([]));
        vi.spyOn(BodyMeasurement, "find").mockReturnValue(query([]));
        const logs = vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([log("2026-12-10", 60)]));
        expect((await training.getOverview({ memberId, tenant, parts: allParts, now: NOW })).records[0].beatsEarlier).toBe(false);
        logs.mockReturnValue(query([log("2026-12-15", 70), log("2026-12-10", 60)]));
        expect((await training.getOverview({ memberId, tenant, parts: allParts, now: NOW })).records[0]).toMatchObject({ date: "2026-12-15", beatsEarlier: true });
    });
});

describe("what staff may see", () => {
    const user = { id: String(coachId), role: "Coach", tenantId: String(tenant._id) };
    const member = (over = {}) => ({ _id: memberId, name: "Sara", current_couch: coachId, pt_subscriptions: [], subscriptions: [], ...over });

    beforeEach(() => { vi.spyOn(Tenant, "findById").mockReturnValue(query(tenant)); });

    it("hides a member's own workouts from every role until PT is active", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        const find = vi.spyOn(SelfWorkoutLog, "find");
        for (const role of ["Coach", "Head Coach", "Owner", "General Manager"]) {
            expect(await training.listForStaff({ ...user, role }, String(memberId))).toEqual({ activePt: false, workouts: [] });
        }
        expect(find).not.toHaveBeenCalled();
    });

    it("shows the coach the whole history while PT is active, and nobody else's coach", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query(member({ pt_subscriptions: [PT] })));
        const find = vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([
            { clientId: "c1", date: "2026-02-01", title: "Push", exercises: [{ exerciseId: oid(), nameSnapshot: bench, trackingType: "reps_weight", sets: [set(60, 10)] }] },
        ]));
        const out = await training.listForStaff(user, String(memberId));
        expect(find.mock.calls[0][0]).toEqual({ memberId });
        expect(out.workouts[0]).toMatchObject({ date: "2026-02-01", dayName: "Push", setsDone: 1, setsTotal: null });
        await expect(training.listForStaff({ ...user, id: String(oid()) }, String(memberId))).rejects.toMatchObject({ status: 403 });
    });

    it("keeps a weight logged without PT private, with no word to the coach", async () => {
        const create = vi.spyOn(BodyMeasurement, "create").mockImplementation(async (doc) => ({ _id: oid(), createdAt: NOW, ...doc }));
        vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        const notify = vi.spyOn(require("../services/coaching/coachingNotify"), "measurementRecorded").mockResolvedValue();
        await memberCoaching.recordMeasurement({ memberId, body: { weightKg: 80 }, privateWithoutPt: true, now: NOW });
        expect(create.mock.calls[0][0].selfLogged).toBe(true);
        await new Promise((r) => setTimeout(r, 0));
        expect(notify).not.toHaveBeenCalled();

        Member.findById.mockReturnValue(query(member({ pt_subscriptions: [PT] })));
        await memberCoaching.recordMeasurement({ memberId, body: { weightKg: 80 }, privateWithoutPt: true, now: NOW });
        expect(create.mock.calls[1][0].selfLogged).toBeUndefined();
    });

    it("leaves private measurements out of every staff read", async () => {
        const withPt = oid();
        expect(staffMeasurementFilter([member(), member({ _id: withPt, pt_subscriptions: [PT] })], NOW))
            .toEqual({ $or: [{ selfLogged: { $ne: true } }, { memberId: { $in: [withPt] } }] });
        vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        vi.spyOn(BodyMeasurement, "findById").mockResolvedValue({ _id: oid(), memberId, selfLogged: true });
        await expect(measurements.updateMeasurement({ ...user, role: "Head Coach" }, String(oid()), { coachComment: "hi" })).rejects.toMatchObject({ status: 404 });
    });
});

describe("I'm interested in PT", () => {
    const person = { _id: memberId, name: "Sara", assignedSales: oid(), pt_subscriptions: [], subscriptions: [] };
    const crmTenant = { ...tenant, tenantTypeId: { features: ["sales_crm"] } };

    beforeEach(() => {
        vi.spyOn(User, "find").mockReturnValue(query([{ _id: coachId, name: "Omar", role: "Head Coach" }]));
        vi.spyOn(Notification, "create").mockResolvedValue({});
        vi.spyOn(Lead, "create").mockResolvedValue({});
        vi.spyOn(push, "notifyMember").mockReturnValue(undefined);
    });

    it("makes one request, one lead for the sales rep, and tells the head coach", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query(person));
        vi.spyOn(MemberRequest, "findOne").mockReturnValueOnce(query(null)).mockReturnValue(query({ status: "pending" }));
        const create = vi.spyOn(MemberRequest, "create").mockResolvedValue({ _id: oid() });
        const out = await ptInterest.expressInterest({ tenant: crmTenant, memberId, now: NOW });
        expect(out.interest).toMatchObject({ status: "pending", canAsk: false });
        expect(Lead.create.mock.calls[0][0]).toMatchObject({ member: memberId, type: "pt_interest", owner: person.assignedSales, nextStepOn: "2026-12-18" });
        expect(Notification.create.mock.calls[0][0]).toMatchObject({ recipient: coachId, type: "pt_interest" });

        await ptInterest.expressInterest({ tenant: crmTenant, memberId, now: NOW });
        expect(create).toHaveBeenCalledOnce();
        expect(Lead.create).toHaveBeenCalledOnce();
    });

    it("makes no lead without the sales pipeline, and refuses members who have PT or are blocked", async () => {
        const find = vi.spyOn(Member, "findById").mockReturnValue(query(person));
        vi.spyOn(MemberRequest, "findOne").mockReturnValue(query(null));
        vi.spyOn(MemberRequest, "create").mockResolvedValue({ _id: oid() });
        await ptInterest.expressInterest({ tenant: { ...tenant, tenantTypeId: { features: [] } }, memberId, now: NOW });
        expect(Lead.create).not.toHaveBeenCalled();
        find.mockReturnValue(query({ ...person, pt_subscriptions: [PT] }));
        await expect(ptInterest.expressInterest({ tenant, memberId, now: NOW })).rejects.toMatchObject({ code: "PT_ALREADY_ACTIVE" });
        find.mockReturnValue(query({ ...person, isBlocked: true }));
        await expect(ptInterest.expressInterest({ tenant, memberId, now: NOW })).rejects.toMatchObject({ code: "MEMBER_BLOCKED" });
    });

    it("lets a PT client near the end ask to renew, noted as a renewal, but not earlier", async () => {
        const find = vi.spyOn(Member, "findById").mockReturnValue(query({ ...person, pt_subscriptions: [PT], PT_sessions: 8, used_PT_sessions: 6 }));
        vi.spyOn(MemberRequest, "findOne").mockReturnValue(query(null));
        const create = vi.spyOn(MemberRequest, "create").mockResolvedValue({ _id: oid() });
        await ptInterest.expressInterest({ tenant: crmTenant, memberId, renew: true, now: NOW });
        expect(create.mock.calls[0][0]).toMatchObject({ type: "pt_interest", note: "Wants to renew PT", renew: true });
        expect(Notification.create.mock.calls[0][0]).toMatchObject({ title: "Wants to renew PT" });
        expect(Lead.create).toHaveBeenCalledOnce();

        find.mockReturnValue(query({ ...person, pt_subscriptions: [PT], PT_sessions: 8, used_PT_sessions: 0 }));
        await expect(ptInterest.expressInterest({ tenant, memberId, renew: true, now: NOW })).rejects.toMatchObject({ code: "RENEW_NOT_DUE" });
    });

    it("assigns the coach once, and puts the request back when the member can't be saved", async () => {
        const doc = { ...person, userlog: [], save: vi.fn().mockResolvedValue() };
        vi.spyOn(Member, "findById").mockReturnValue(query(doc));
        vi.spyOn(Notification, "deleteMany").mockReturnValue(query({}));
        const claim = vi.spyOn(MemberRequest, "findOneAndUpdate").mockReturnValue(query({ _id: oid(), memberId }));
        const undo = vi.spyOn(MemberRequest, "updateOne").mockReturnValue(query({}));
        const manager = { id: String(oid()), role: "Head Coach" };
        const body = reviewInterestSchema.parse({ decision: "assign", coachId: String(coachId) });

        await ptInterest.reviewInterest(manager, String(oid()), body, NOW);
        expect(doc).toMatchObject({ current_couch: coachId, couch_subscription_status: "active" });
        expect(doc.userlog[0]).toMatchObject({ type: "assign", createdBy: manager.id });
        expect(push.notifyMember).toHaveBeenCalledWith(memberId, "pt_coach_assigned", { coach: "Omar" });
        expect(undo).not.toHaveBeenCalled();

        doc.save.mockRejectedValue(new Error("boom"));
        await expect(ptInterest.reviewInterest(manager, String(oid()), body, NOW)).rejects.toThrow("boom");
        expect(undo.mock.calls[0][1].$set.status).toBe("pending");

        claim.mockReturnValue(query(null));
        await expect(ptInterest.reviewInterest(manager, String(oid()), body, NOW)).rejects.toMatchObject({ code: "REQUEST_NOT_PENDING" });
        await expect(ptInterest.reviewInterest({ ...manager, role: "Coach" }, String(oid()), body, NOW)).rejects.toMatchObject({ status: 403 });
    });

    it("shows every coach, or only the member's own when the gym chose that", async () => {
        const other = oid();
        const profiles = [{ user: coachId, published: true, bio: "Own" }, { user: other, published: true, bio: "Other" }];
        const names = [{ _id: coachId, name: "Omar" }, { _id: other, name: "Salma" }];
        vi.spyOn(MemberRequest, "findOne").mockReturnValue(query(null));
        const findProfiles = vi.spyOn(CoachAppProfile, "find").mockImplementation((f) => query(profiles.filter((p) => !f.user || f.user === p.user)));
        vi.spyOn(User, "find").mockImplementation((f) => query(names.filter((u) => f._id.$in.includes(u._id))));
        const find = vi.spyOn(Member, "findById");
        const see = async (member, ownCoachOnly) => {
            find.mockReturnValue(query(member));
            const out = await ptInterest.getPreview({ memberId, ownCoachOnly, now: NOW });
            return [out.ownCoachOnly, out.coaches.map((c) => c.name)];
        };
        const linked = { current_couch: coachId };
        expect(await see(linked, false)).toEqual([false, ["Omar", "Salma"]]);
        expect(await see(linked, true)).toEqual([true, ["Omar"]]);
        expect(await see({ ...linked, pt_subscriptions: [PT] }, false)).toEqual([false, ["Omar", "Salma"]]);
        expect(await see({}, true)).toEqual([true, []]);

        // No published profile: the name only.
        findProfiles.mockReturnValue(query([]));
        expect(await see(linked, true)).toEqual([true, ["Omar"]]);
    });

    it("lets a coach edit only their own profile, and never saves a result the client did not agree to", async () => {
        await expect(ptInterest.saveProfile({ id: String(oid()), role: "Coach" }, String(coachId), {})).rejects.toMatchObject({ status: 403 });
        const profile = { published: true, bio: "", specialties: [], certificates: [], results: [{ text: "Lost 12 kg", clientAgreed: false }] };
        expect(coachProfileSchema.safeParse(profile).success).toBe(false);
        expect(coachProfileSchema.safeParse({ ...profile, results: [{ text: "Lost 12 kg", clientAgreed: true }] }).success).toBe(true);
    });
});

describe("coach notes on workouts", () => {
    const coach = { id: String(coachId), role: "Coach", tenantId: String(tenant._id) };
    const logId = String(oid());
    const member = (over = {}) => ({ _id: memberId, name: "Sara", current_couch: coachId, pt_subscriptions: [PT], subscriptions: [], ...over });
    let update;
    let notify;
    const save = (user, kind, text) => workoutFeedback.saveFeedback(user, { memberId: String(memberId), kind, logId, text, now: NOW });

    beforeEach(() => {
        vi.spyOn(Tenant, "findById").mockReturnValue(query(tenant));
        vi.spyOn(User, "findById").mockReturnValue(query({ name: "Omar" }));
        for (const Model of [WorkoutLog, SelfWorkoutLog]) vi.spyOn(Model, "findOne").mockReturnValue(query({ coachFeedback: null }));
        update = vi.spyOn(WorkoutLog, "updateOne").mockReturnValue(query({}));
        vi.spyOn(SelfWorkoutLog, "updateOne").mockReturnValue(query({}));
        notify = vi.spyOn(push, "notifyMember").mockResolvedValue();
    });

    it("saves the assigned coach's note, tells the member once, and clears it with empty text", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        const out = await save(coach, "plan", "Great depth on the squats");
        expect(out.feedback).toEqual({ text: "Great depth on the squats", coachName: "Omar", at: NOW });
        expect(update.mock.calls[0][1].$set.coachFeedback).toMatchObject({ text: "Great depth on the squats", by: coach.id });
        expect(notify).toHaveBeenCalledWith(memberId, "coach_feedback_plan", { coach: "Omar" });

        // The same text again is not news.
        WorkoutLog.findOne.mockReturnValue(query({ coachFeedback: { text: "Great depth on the squats" } }));
        await save(coach, "plan", "Great depth on the squats");
        expect(notify).toHaveBeenCalledOnce();

        expect(await save(coach, "plan", "")).toEqual({ feedback: null });
        expect(update.mock.calls[2][1].$set.coachFeedback).toBeNull();
    });

    it("an edited note keeps when and by whom it was first written (the response time)", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        const firstAt = new Date(NOW.getTime() - 3 * 24 * 3600 * 1000);
        const firstBy = String(oid());
        WorkoutLog.findOne.mockReturnValue(query({ coachFeedback: { text: "Old note", by: firstBy, at: firstAt } }));
        await save(coach, "plan", "New note");
        expect(update.mock.calls[0][1].$set.coachFeedback).toMatchObject({ text: "New note", by: firstBy, at: firstAt });
    });

    it("refuses other coaches, view-only roles, and notes on workouts logged alone without PT", async () => {
        const find = vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        await expect(save({ ...coach, id: String(oid()) }, "plan", "Hi")).rejects.toMatchObject({ status: 403 });
        await expect(save({ ...coach, role: "Owner" }, "plan", "Hi")).rejects.toMatchObject({ status: 403 });
        await expect(save(coach, "other", "Hi")).rejects.toMatchObject({ status: 400 });

        find.mockReturnValue(query(member({ pt_subscriptions: [] })));
        await expect(save(coach, "plan", "Hi")).rejects.toMatchObject({ status: 403 });
        await expect(save({ ...coach, role: "Head Coach" }, "self", "Hi")).rejects.toMatchObject({ code: "COACHING_NO_ACTIVE_PT" });
        // The head coach may still comment on plan workouts.
        await expect(save({ ...coach, role: "Head Coach" }, "plan", "Hi")).resolves.toMatchObject({ feedback: { text: "Hi" } });
    });

    it("answers 404 for a workout of another member", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query(member()));
        SelfWorkoutLog.findOne.mockReturnValue(query(null));
        await expect(save(coach, "self", "Hi")).rejects.toMatchObject({ status: 404 });
        expect(SelfWorkoutLog.findOne.mock.calls[0][0]).toEqual({ _id: logId, memberId });
    });

    it("keeps the note when the member saves the workout again", async () => {
        const upsert = vi.spyOn(SelfWorkoutLog, "findOneAndUpdate").mockReturnValue(query({ clientId: "abcdef01", date: "2026-12-17", exercises: [], coachFeedback: { text: "Nice", coachName: "Omar", at: NOW } }));
        vi.spyOn(ReferenceExercise, "find").mockReturnValue(query([]));
        const out = await training.saveWorkout({ memberId, tenant, clientId: "abcdef01", body: { date: "2026-12-17", title: "", notes: "", exercises: [] }, now: NOW });
        expect(Object.keys(upsert.mock.calls[0][1].$set)).not.toContain("coachFeedback");
        expect(out.workout.feedback).toEqual({ text: "Nice", coachName: "Omar", at: NOW });
    });
});

describe("review queue", () => {
    const coach = { id: String(coachId), role: "Coach", tenantId: String(tenant._id) };
    const withPt = { _id: memberId, name: "Sara", systemId: 12, current_couch: { _id: coachId, name: "Omar" }, pt_subscriptions: [PT], subscriptions: [] };
    const noPt = { _id: oid(), name: "Ali", current_couch: { _id: coachId, name: "Omar" }, pt_subscriptions: [], subscriptions: [] };

    it("lists only unnoted workouts of active-PT clients from the last 14 days, newest first", async () => {
        vi.spyOn(Tenant, "findById").mockReturnValue(query(tenant));
        const members = vi.spyOn(Member, "find").mockReturnValue(query([withPt, noPt]));
        const plan = vi.spyOn(WorkoutLog, "find").mockReturnValue(query([
            { _id: oid(), memberId, planId: "p1", date: "2026-12-15", entries: [{ done: true }, { done: true }], completedAt: null, coachFeedback: null },
            { _id: oid(), memberId, planId: "p1", date: "2026-12-16", entries: [], completedAt: null, coachFeedback: null },
            { _id: oid(), memberId, planId: "p1", date: "2026-12-14", entries: [{ done: true }], completedAt: NOW, coachFeedback: { text: "Done" } },
        ]));
        vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([
            { _id: oid(), memberId, date: "2026-12-17", title: "Run", exercises: [{ sets: [{}, {}, {}] }], coachFeedback: null },
        ]));
        vi.spyOn(WorkoutPlan, "find").mockReturnValue(query([{ _id: "p1", title: "Strength A" }]));
        vi.spyOn(FormClip, "find").mockReturnValue(query([{ _id: oid(), memberId, exercise: "Squat", createdAt: new Date("2026-12-16T09:00:00Z") }]));
        vi.spyOn(WeeklyCheckIn, "find").mockReturnValue(query([{ _id: oid(), memberId, weekKey: "2026-12-12", updatedAt: new Date("2026-12-14T09:00:00Z") }]));

        const out = await adherence.reviewQueue(coach, { now: NOW });
        expect(members.mock.calls[0][0]).toEqual({ current_couch: coach.id });
        expect(plan.mock.calls[0][0]).toEqual({ memberId: { $in: [String(memberId)] }, date: { $gte: "2026-12-04", $lte: "2026-12-17" } });
        expect(out.items.map((i) => [i.kind, i.date, i.title, i.sets])).toEqual([
            ["self", "2026-12-17", "Run", 3], ["clip", "2026-12-16", "Squat", 0], ["plan", "2026-12-15", "Strength A", 2], ["checkin", "2026-12-14", "", 0],
        ]);
        expect(out.items[0]).toMatchObject({ name: "Sara", systemId: 12, coach: "Omar" });
        // A workout with a note still counts as their last workout.
        expect(out.lastWorkout).toEqual({ [String(memberId)]: "2026-12-17" });
    });

    it("refuses roles outside coaching", async () => {
        vi.spyOn(Tenant, "findById").mockReturnValue(query(tenant));
        await expect(adherence.reviewQueue({ ...coach, role: "Receptionist" }, { now: NOW })).rejects.toMatchObject({ status: 403 });
    });
});

describe("coach section in the app", () => {
    it("shows the member's coach and the newest notes from both kinds of workout", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query({ current_couch: coachId }));
        const findUser = vi.spyOn(User, "findOne").mockReturnValue(query({ _id: coachId, name: "Omar" }));
        vi.spyOn(CoachAppProfile, "findOne").mockReturnValue(query({ bio: "Strength", specialties: ["Strength"] }));
        vi.spyOn(WorkoutLog, "find").mockReturnValue(query([
            { planId: "p1", date: "2026-12-10", coachFeedback: { text: "Older", coachName: "Omar", at: new Date("2026-12-11") } },
        ]));
        const self = vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([
            { clientId: "w1", date: "2026-12-15", title: "Run", coachFeedback: { text: "Newer", coachName: "Omar", at: new Date("2026-12-16") } },
        ]));
        vi.spyOn(WorkoutPlan, "find").mockReturnValue(query([{ _id: "p1", title: "Strength A" }]));

        const out = await coachNotes.getCoachSection({ memberId });
        expect(findUser.mock.calls[0][0]).toEqual({ _id: coachId, isBlocked: { $ne: true } });
        expect(self.mock.calls[0][0]).toMatchObject({ memberId });
        expect(out.coach).toMatchObject({ name: "Omar", bio: "Strength", specialties: ["Strength"] });
        expect(out.notes.map((n) => [n.kind, n.title, n.feedback.text])).toEqual([["self", "Run", "Newer"], ["plan", "Strength A", "Older"]]);
    });

    it("puts the coach in a client's picture only after the coach agreed, and counts only their own sessions", async () => {
        const pt = (id, sessionCount) => ({ type: "pt-session", coachId: id, sessionCount });
        vi.spyOn(Member, "findById").mockReturnValue(query({ current_couch: coachId, userlog: [pt(coachId, 2), pt(undefined, 1), pt(oid(), 5), pt(null, 1), { type: "check-in" }] }));
        vi.spyOn(User, "findOne").mockReturnValue(query({ _id: coachId, name: "Omar" }));
        const profile = vi.spyOn(CoachAppProfile, "findOne").mockReturnValue(query({ published: true }));
        vi.spyOn(WorkoutLog, "find").mockReturnValue(query([]));
        vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([]));
        expect((await coachNotes.getCoachSection({ memberId, pictures: true })).coach).toMatchObject({ inPictures: false, sessionsTogether: 0 });
        profile.mockReturnValue(query({ published: true, inMemberPictures: true }));
        expect((await coachNotes.getCoachSection({ memberId, pictures: true })).coach).toMatchObject({ inPictures: true, sessionsTogether: 3 });
        expect((await coachNotes.getCoachSection({ memberId, pictures: false })).coach).toMatchObject({ inPictures: false, sessionsTogether: 0 });
        const old = { published: true, bio: "", specialties: [], certificates: [], results: [] };
        expect(coachProfileSchema.parse(old)).not.toHaveProperty("inMemberPictures"); // an older dashboard leaves it alone
    });

    it("has no coach card before a coach is linked", async () => {
        vi.spyOn(Member, "findById").mockReturnValue(query({ current_couch: null }));
        vi.spyOn(WorkoutLog, "find").mockReturnValue(query([]));
        vi.spyOn(SelfWorkoutLog, "find").mockReturnValue(query([]));
        expect(await coachNotes.getCoachSection({ memberId })).toEqual({ coach: null, notes: [], renewal: null });
    });
});

