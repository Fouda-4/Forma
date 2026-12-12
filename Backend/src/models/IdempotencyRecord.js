const mongoose = require("mongoose");
const tenantPlugin = require("../plugins/tenantPlugin");

/**
 * One staff save sent with an Idempotency-Key header (see middleware/idempotency.js).
 *
 * The dashboard sends the same key again when a save timed out before any answer
 * came back. The first request claims the key (in_progress); a 2xx answer is kept
 * here (done) so a repeat gets the same answer instead of a second sale, payment
 * or check-in. Other answers free the key. Records expire after about a day.
 */
const idempotencyRecordSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        key: { type: String, required: true, trim: true, maxlength: 80 },
        // "POST /api/retail/sales": a key is only reused on the same route.
        scope: { type: String, required: true, maxlength: 300 },
        // Hash of the request body: the same key with a different body is refused.
        bodyHash: { type: String, default: null },
        status: { type: String, enum: ["in_progress", "done"], default: "in_progress" },
        // Lease on an in_progress claim; a claim past it (crashed request) can be taken over.
        lockedUntil: { type: Date, default: null },
        responseStatus: { type: Number, default: null },
        responseBody: { type: mongoose.Schema.Types.Mixed, default: null },
        expiresAt: { type: Date, required: true },
    },
    { timestamps: true, minimize: false }
);

idempotencyRecordSchema.plugin(tenantPlugin);
idempotencyRecordSchema.index({ tenantId: 1, userId: 1, key: 1, scope: 1 }, { unique: true });
idempotencyRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.IdempotencyRecord
    || mongoose.model("IdempotencyRecord", idempotencyRecordSchema);
