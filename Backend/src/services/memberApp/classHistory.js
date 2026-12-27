/** What the member app's class pictures need beyond the check-ins themselves. */
const SessionSlot = require("../../models/SessionSlot");
const User = require("../../models/User");
const { localDateKey, addLocalDays } = require("../bi/time");

const TOP_CLASSES = 5;

/** The year the pictures are about. All of January still shows the year that just ended. */
const pictureYear = (today) => Number(addLocalDays(today, -31).slice(0, 4));

/** The member's most attended classes of the year. `checkIns` oldest first, so a renamed class shows its latest name. */
function topClasses(checkIns, { today, timeZone }) {
    const year = pictureYear(today);
    const classes = new Map();
    for (const entry of checkIns) {
        if (!entry.sessionId || !entry.sessionName || !entry.createdAt) continue;
        if (!localDateKey(new Date(entry.createdAt), timeZone).startsWith(String(year))) continue;
        const key = String(entry.sessionId);
        classes.set(key, { name: entry.sessionName, visits: (classes.get(key)?.visits || 0) + 1 });
    }
    return { year, classes: [...classes.values()].sort((a, b) => b.visits - a.visits).slice(0, TOP_CLASSES) };
}

/** Coach names per class time: Map(slotId -> "Salma" or "Salma, Omar"). */
async function slotCoachNames(slotIds) {
    if (!slotIds.length) return new Map();
    const slots = await SessionSlot.find({ _id: { $in: slotIds } }).select("coachIds guestCoachName").lean().exec();
    const coachIds = slots.flatMap((s) => s.coachIds || []);
    const users = coachIds.length ? await User.find({ _id: { $in: coachIds } }).select("name").lean().exec() : [];
    const names = new Map(users.map((u) => [String(u._id), u.name]));
    return new Map(slots.map((s) => [
        String(s._id),
        [...(s.coachIds || []).map((id) => names.get(String(id))), s.guestCoachName].filter(Boolean).join(", "),
    ]));
}

module.exports = { pictureYear, topClasses, slotCoachNames };
