/**
 * Member app coaching (C5–C6): today's workout and meals, ticks, plan overview, history, InBody self-logging.
 * Mobile app only, members only, behind the "coaching" app module (see routes/memberCoachingRoutes.js).
 * Runs in the member's tenant context (protectMember); the member is always req.memberAuth.memberId.
 */
const mongoose = require("mongoose");
const logger = require("../utils/logger");
const svc = require("../services/coaching/memberCoaching");
const coachNotes = require("../services/coaching/coachNotes");
const formClips = require("../services/coaching/formClips");
const ptBooking = require("../services/coaching/ptBooking");
const weeklyCheckIn = require("../services/coaching/weeklyCheckIn");
const monthlyReport = require("../services/coaching/monthlyReport");
const ptInterest = require("../services/memberApp/ptInterest");
const { formClipStartSchema, formClipFinishSchema, weeklyCheckInSchema } = require("../validation/memberTrainingSchemas");
const inbodyParser = require("../services/coaching/inbodyParser");
const { inbodyPrintoutUpload } = require("../middleware/inbodyPrintoutUpload");
const { getTenantContext } = require("../context/tenantContext");
const {
    todayQuerySchema,
    historyQuerySchema,
    workoutLogSchema,
    nutritionLogSchema,
    measurementSchema,
} = require("../validation/memberCoachingSchemas");

function parse(schema, value, res) {
    const result = schema.safeParse(value || {});
    if (result.success) return result.data;
    res.status(400).json({
        code: "VALIDATION_ERROR",
        message: result.error.issues[0]?.message || "Invalid request",
        issues: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
    return null;
}

function sendError(res, error, what) {
    if (error instanceof svc.CoachingError || error instanceof ptBooking.PtBookingError) {
        return res.status(error.status).json({ code: error.code, message: error.message });
    }
    logger.error("member_app", `Member coaching ${what} failed`, { error: error.message });
    return res.status(500).json({ message: "Server error" });
}

const memberIdOf = (req) => req.memberAuth.memberId;

const getToday = async (req, res) => {
    const q = parse(todayQuerySchema, req.query, res);
    if (!q) return;
    try {
        res.json(await svc.getToday({ memberId: memberIdOf(req), tenant: req.tenant, date: q.date, dayKey: q.dayKey }));
    } catch (error) {
        sendError(res, error, "today");
    }
};

const getPlans = async (req, res) => {
    try {
        res.json(await svc.getPlans({ memberId: memberIdOf(req) }));
    } catch (error) {
        sendError(res, error, "plans");
    }
};

const getExerciseDetail = async (req, res) => {
    const { kind, id } = req.params;
    if (!["reference", "custom"].includes(kind) || !mongoose.isValidObjectId(id)) {
        return res.status(400).json({ code: "VALIDATION_ERROR", message: "Invalid exercise" });
    }
    try {
        res.json(await svc.getExerciseDetail({ memberId: memberIdOf(req), kind, id }));
    } catch (error) {
        sendError(res, error, "exercise detail");
    }
};

/** GET /coach — the member's coach and the coach's latest notes on their workouts. */
const getCoach = async (req, res) => {
    try {
        res.json(await coachNotes.getCoachSection({ memberId: memberIdOf(req), tenant: req.tenant, pictures: req.memberAppConfig?.modules?.pictures === true }));
    } catch (error) {
        sendError(res, error, "coach section");
    }
};

/** Form clips: start an upload (link to R2), finish it (server checks the file), list, delete. */
const clipHandler = (what, fn) => async (req, res) => {
    try {
        const body = await fn(req, res);
        if (body) res.json(body);
    } catch (error) {
        sendError(res, error, what);
    }
};
const startClip = clipHandler("form clip start", (req, res) => {
    const body = parse(formClipStartSchema, req.body, res);
    return body && formClips.startUpload({ memberId: memberIdOf(req), tenant: req.tenant, body });
});
const finishClip = clipHandler("form clip finish", (req, res) => {
    const body = parse(formClipFinishSchema, req.body || {}, res);
    return body && formClips.finishUpload({ memberId: memberIdOf(req), tenant: req.tenant, clipId: req.params.id, parts: body.parts });
});
const listClips = clipHandler("form clips", (req) => formClips.listForMember({ memberId: memberIdOf(req), tenant: req.tenant }));
const deleteClip = clipHandler("form clip delete", (req) => formClips.deleteForMember({ memberId: memberIdOf(req), tenant: req.tenant, clipId: req.params.id }));

/** PT 1:1 booking: own coach's open times and the member's bookings; book; cancel before the cut-off. */
const ptSessions = clipHandler("PT booking", (req) => ptBooking.memberView({ memberId: memberIdOf(req), config: req.memberAppConfig }));
const bookPt = clipHandler("PT book", (req) => ptBooking.memberBook({ memberId: memberIdOf(req), config: req.memberAppConfig, slotId: req.params.slotId }));
const cancelPt = clipHandler("PT cancel", (req) => ptBooking.memberCancel({ memberId: memberIdOf(req), config: req.memberAppConfig, bookingId: req.params.id }));

/** Weekly check-in: this week's and recent ones with the coach's notes; send or update this week's. */
const renewPt = clipHandler("PT renew", (req) => ptInterest.expressInterest({ tenant: req.tenant, memberId: memberIdOf(req), renew: true }));
const getReport = clipHandler("monthly report", (req) =>
    monthlyReport.forMember({ memberId: memberIdOf(req), tenant: req.tenant, month: typeof req.query.month === "string" ? req.query.month : undefined }));
const getCheckIn = clipHandler("check-in", (req) => weeklyCheckIn.forMember({ memberId: memberIdOf(req) }));
const saveCheckIn = clipHandler("check-in save", (req, res) => {
    const body = parse(weeklyCheckInSchema, req.body, res);
    return body && weeklyCheckIn.save({ memberId: memberIdOf(req), body });
});

const getHistory = async (req, res) => {
    const q = parse(historyQuerySchema, req.query, res);
    if (!q) return;
    try {
        res.json(await svc.getHistory({ memberId: memberIdOf(req), tenant: req.tenant, from: q.from, to: q.to }));
    } catch (error) {
        sendError(res, error, "history");
    }
};

const putWorkoutLog = async (req, res) => {
    const body = parse(workoutLogSchema, req.body, res);
    if (!body) return;
    try {
        res.json(await svc.saveWorkoutLog({ memberId: memberIdOf(req), tenant: req.tenant, body }));
    } catch (error) {
        sendError(res, error, "workout log");
    }
};

const putNutritionLog = async (req, res) => {
    const body = parse(nutritionLogSchema, req.body, res);
    if (!body) return;
    try {
        res.json(await svc.saveNutritionLog({ memberId: memberIdOf(req), tenant: req.tenant, body }));
    } catch (error) {
        sendError(res, error, "nutrition log");
    }
};

const listMeasurements = async (req, res) => {
    try {
        res.json(await svc.listMeasurements({ memberId: memberIdOf(req) }));
    } catch (error) {
        sendError(res, error, "list measurements");
    }
};

const createMeasurement = async (req, res) => {
    const body = parse(measurementSchema, req.body, res);
    if (!body) return;
    try {
        res.status(201).json(await svc.recordMeasurement({
            memberId: memberIdOf(req),
            body,
            privateWithoutPt: req.memberAppConfig?.modules?.training === true,
        }));
    } catch (error) {
        sendError(res, error, "record measurement");
    }
};

/** Multipart field "file": a photo or PDF of the InBody printout (shared with the staff scan). */
const uploadScanFile = inbodyPrintoutUpload("file");

function scanError(res, error, what) {
    if (error instanceof inbodyParser.InbodyParseError) {
        return res.status(error.status).json({ code: error.code, message: error.message });
    }
    return sendError(res, error, what);
}

/** POST /measurements/scan — reads the printout and returns a draft for the member to check. Saves nothing. */
const scanMeasurement = async (req, res) => {
    if (!req.file) return res.status(400).json({ code: "FILE_REQUIRED", message: "Add a photo or PDF of the printout." });
    try {
        res.json(await inbodyParser.parseInbodyScan({ buffer: req.file.scanBuffer || req.file.buffer }));
    } catch (error) {
        scanError(res, error, "scan measurement");
    }
};

/** POST /measurements/:id/scan — keeps the printout with the entry the member saved after checking the numbers. */
const attachMeasurementScan = async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(404).json({ code: "MEASUREMENT_NOT_FOUND", message: "Entry not found." });
    }
    if (!req.file) return res.status(400).json({ code: "FILE_REQUIRED", message: "Add a photo or PDF of the printout." });
    try {
        res.json(await svc.attachMeasurementScan({
            memberId: memberIdOf(req),
            id: req.params.id,
            file: req.file,
            tenantId: req.memberAuth.tenantId || getTenantContext()?.tenantId,
        }));
    } catch (error) {
        sendError(res, error, "attach measurement scan");
    }
};

const deleteMeasurement = async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(404).json({ code: "MEASUREMENT_NOT_FOUND", message: "Entry not found." });
    }
    try {
        res.json(await svc.deleteMeasurement({ memberId: memberIdOf(req), id: req.params.id }));
    } catch (error) {
        sendError(res, error, "delete measurement");
    }
};

module.exports = {
    parse,
    sendError,
    getToday,
    getPlans,
    getExerciseDetail,
    getHistory,
    getCoach,
    startClip,
    ptSessions,
    getCheckIn,
    getReport,
    renewPt,
    saveCheckIn,
    bookPt,
    cancelPt,
    finishClip,
    listClips,
    deleteClip,
    putWorkoutLog,
    putNutritionLog,
    listMeasurements,
    createMeasurement,
    deleteMeasurement,
    uploadScanFile,
    scanMeasurement,
    attachMeasurementScan,
};
