/**
 * My training (member app): own workouts, records, insights, PT preview and "I'm interested in PT".
 * Mobile app only, members only, behind the "training" app module (see routes/memberTrainingRoutes.js).
 */
const training = require("../services/coaching/selfTraining");
const ptInterest = require("../services/memberApp/ptInterest");
const { parse, sendError } = require("./memberCoachingController");
const { clientIdSchema, selfWorkoutSchema, exerciseQuerySchema } = require("../validation/memberTrainingSchemas");

const memberIdOf = (req) => req.memberAuth.memberId;

/** `fn` returns the reply, or null when `parse` has already answered with a 400. */
const handle = (what, fn) => async (req, res) => {
    try {
        const body = await fn(req, res);
        if (body) res.json(body);
    } catch (error) {
        sendError(res, error, what);
    }
};

const getOverview = handle("training overview", (req) =>
    training.getOverview({
        memberId: memberIdOf(req),
        tenant: req.tenant,
        parts: { ...req.memberAppConfig.training, pictures: req.memberAppConfig.modules.pictures },
    }));

const getExercises = handle("training exercises", (req, res) => {
    const query = parse(exerciseQuerySchema, req.query, res);
    return query && training.findExercises(query);
});

const putWorkout = handle("training workout save", (req, res) => {
    const clientId = parse(clientIdSchema, req.params.clientId, res);
    const body = clientId && parse(selfWorkoutSchema, req.body, res);
    return body && training.saveWorkout({ memberId: memberIdOf(req), tenant: req.tenant, clientId, body });
});

const deleteWorkout = handle("training workout delete", (req, res) => {
    const clientId = parse(clientIdSchema, req.params.clientId, res);
    return clientId && training.deleteWorkout({ memberId: memberIdOf(req), clientId });
});

const getPtPreview = handle("PT preview", (req) =>
    ptInterest.getPreview({ memberId: memberIdOf(req), ownCoachOnly: req.memberAppConfig.training.ownCoachOnly }));

const postPtInterest = handle("PT interest", (req) =>
    ptInterest.expressInterest({ tenant: req.tenant, memberId: memberIdOf(req) }));

module.exports = { getOverview, getExercises, putWorkout, deleteWorkout, getPtPreview, postPtInterest };
