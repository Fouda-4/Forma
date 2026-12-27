const { z } = require("zod");
const { MUSCLE_GROUPS } = require("../utils/exerciseTaxonomy");

/** Request bodies and queries for My training (routes/memberTrainingRoutes.js) and its staff side (routes/ptAppRoutes.js). */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}, "Invalid date");
const amount = (max) => z.number().min(0).max(max).nullable().optional();

const clientIdSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/, "Invalid workout id");

const selfWorkoutSchema = z.object({
    date: dateKey,
    title: z.string().trim().max(80).default(""),
    notes: z.string().trim().max(500).default(""),
    exercises: z.array(z.object({
        exerciseId: objectId,
        sets: z.array(z.object({
            reps: amount(1000),
            weightKg: amount(1000),
            durationSec: amount(86400),
            distanceM: amount(1000000),
        })).min(1, "Add at least one set").max(30),
    })).min(1, "Add at least one exercise").max(30),
});

const exerciseQuerySchema = z.object({
    q: z.string().trim().max(80).optional(),
    muscleGroup: z.enum(MUSCLE_GROUPS).optional(),
    page: z.coerce.number().int().min(1).max(100).default(1),
});

const shortList = (max, items) => z.array(z.string().trim().min(1).max(max)).max(items);
const coachProfileSchema = z.object({
    published: z.boolean(),
    // Optional: a dashboard opened before this existed must still save, without changing it.
    inMemberPictures: z.boolean().optional(),
    bio: z.string().trim().max(600),
    specialties: shortList(60, 10),
    certificates: shortList(120, 10),
    results: z.array(z.object({
        text: z.string().trim().min(1).max(300),
        clientAgreed: z.literal(true, { message: "Confirm that the client agreed to share this result" }),
    }).strict()).max(10),
}).strict();

const reviewInterestSchema = z.discriminatedUnion("decision", [
    z.object({ decision: z.literal("assign"), coachId: objectId }).strict(),
    z.object({ decision: z.literal("decline"), note: z.string().trim().max(500).default("") }).strict(),
]);

/** POST /member-portal/coaching/clips: what the clip shows and its exact size (signed into the upload link). */
const formClipStartSchema = z.object({
    exercise: z.string().trim().max(80).default(""),
    note: z.string().trim().max(300).default(""),
    sizeBytes: z.number().int().positive(),
    // New app builds: upload in parts, and the clip length the phone measured (the server can't read it).
    multipart: z.boolean().default(false),
    durationSeconds: z.number().nonnegative().max(3600).optional(),
}).strict();

/** POST /member-portal/coaching/clips/:id/done: the ETag R2 returned for each part (empty for a single upload). */
const formClipFinishSchema = z.object({
    parts: z.array(z.object({
        partNumber: z.number().int().min(1).max(20),
        etag: z.string().trim().min(1).max(100),
    }).strict()).max(20).default([]),
}).strict();

/** POST /api/coaching/pt-booking/slots: one time, or the same weekday and time for up to 12 weeks. */
const ptSlotCreateSchema = z.object({
    coachId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    minutes: z.number().int().min(15).max(240),
    repeatWeeks: z.number().int().min(1).max(12).default(1),
    max: z.number().int().min(1).max(50).nullable().default(null),
    allowOverMax: z.boolean().default(false),
    locationId: z.string().regex(/^[a-f\d]{24}$/i).nullable().optional(),
}).strict();

const ptSlotUpdateSchema = z.object({
    status: z.enum(["open", "closed"]).optional(),
    max: z.number().int().min(1).max(50).nullable().optional(),
    allowOverMax: z.boolean().optional(),
}).strict();

const ptBookingAddSchema = z.object({ memberId: z.string().regex(/^[a-f\d]{24}$/i) }).strict();
const ptBookingResolveSchema = z.object({ useSession: z.boolean().default(false) }).strict();

/** PUT /member-portal/coaching/check-in: this week's check-in. */
const weeklyCheckInSchema = z.object({
    weightKg: z.number().min(20).max(400).nullable().optional(),
    energy: z.number().int().min(1).max(5),
    sleep: z.number().int().min(1).max(5),
    stress: z.number().int().min(1).max(5),
    comment: z.string().trim().max(300).default(""),
}).strict();

module.exports = {
    weeklyCheckInSchema,
    ptSlotCreateSchema,
    ptSlotUpdateSchema,
    ptBookingAddSchema,
    ptBookingResolveSchema,
    formClipStartSchema,
    formClipFinishSchema,
    clientIdSchema, selfWorkoutSchema, exerciseQuerySchema, coachProfileSchema, reviewInterestSchema };
