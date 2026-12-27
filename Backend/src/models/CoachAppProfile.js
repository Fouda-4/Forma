const mongoose = require("mongoose");
const tenantPlugin = require("../plugins/tenantPlugin");

/**
 * What members see about a coach in the app's PT preview. Kept apart from User: a login can work at several gyms,
 * and nothing here is account data. Shown to members only while `published`.
 */
const coachAppProfileSchema = new mongoose.Schema(
    {
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        published: { type: Boolean, default: false },
        // The coach agreed that clients may post pictures with their name and photo ("Me and my coach").
        inMemberPictures: { type: Boolean, default: false },
        photoKey: { type: String, default: null },
        bio: { type: String, default: "", trim: true, maxlength: 600 },
        specialties: { type: [{ type: String, trim: true, maxlength: 60 }], default: [] },
        certificates: { type: [{ type: String, trim: true, maxlength: 120 }], default: [] },
        // Each result is saved only with the coach's word that the client agreed to share it.
        results: {
            type: [new mongoose.Schema({
                text: { type: String, required: true, trim: true, maxlength: 300 },
                clientAgreed: { type: Boolean, required: true, validate: [(v) => v === true, "The client must agree first"] },
            }, { _id: false })],
            default: [],
        },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },
    { timestamps: true }
);

coachAppProfileSchema.plugin(tenantPlugin);
coachAppProfileSchema.index({ tenantId: 1, user: 1 }, { unique: true });

module.exports = mongoose.models.CoachAppProfile || mongoose.model("CoachAppProfile", coachAppProfileSchema);
