const PlatformUser = require("../models/PlatformUser");
const { writePlatformAudit } = require("../utils/audit");
const { hashPassword, normalizeEmail, validatePasswordStrength } = require("../utils/passwordUtils");
const { assertEmailAvailable, replyIfConflict } = require("../utils/identityUniqueness");
const { parsePagination, buildPagination } = require("../utils/pagination");
const { escapeRegex } = require("../utils/username");

const PLATFORM_ROLES = ["super_admin", "billing", "support", "analyst"];

/**
 * List all Platform Users with Server-Side Pagination, Filtering and Search
 * GET /api/platform/users
 */
async function getPlatformUsers(req, res) {
    try {
        const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
        const { role, status, search } = req.query || {};

        const filter = {};
        if (role) filter.role = role;
        if (status) filter.status = status;
        if (search && search.trim()) {
            const regex = new RegExp(escapeRegex(search.trim()), "i");
            filter.$or = [{ name: regex }, { email: regex }];
        }

        const [users, total] = await Promise.all([
            PlatformUser.find(filter)
                .select("-password")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit),
            PlatformUser.countDocuments(filter),
        ]);

        res.json({
            users,
            pagination: buildPagination(page, limit, total),
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Create a new Platform User
 * POST /api/platform/users
 */
async function createPlatformUser(req, res) {
    try {
        const { name, email, password, role } = req.body;
        if (!name || !email || !password || !role) {
            return res.status(400).json({ message: "Name, email, password, and role are required" });
        }

        if (!PLATFORM_ROLES.includes(role)) {
            return res.status(400).json({ message: "Invalid platform role specified" });
        }

        const strength = validatePasswordStrength(password);
        if (!strength.valid) {
            return res.status(400).json({ message: strength.message });
        }

        const normalized = normalizeEmail(email);
        await assertEmailAvailable(normalized);

        const passwordHash = await hashPassword(password);
        const user = await PlatformUser.create({
            name: name.trim(),
            email: normalized,
            password: passwordHash,
            role,
            status: "active",
        });

        await writePlatformAudit({
            action: "platform_user_created",
            actor: req.platformUser.id,
            targetType: "user",
            targetId: user._id.toString(),
            meta: {
                createdUserEmail: user.email,
                role: user.role,
                createdBy: req.platformUser.email,
                reason: req.body.reason || "Platform user created",
            },
            req,
        });

        res.status(201).json({
            message: "Platform user created successfully",
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                role: user.role,
                status: user.status,
            },
        });
    } catch (err) {
        if (replyIfConflict(res, err)) return;
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Update Platform User (Role / Status)
 * PATCH /api/platform/users/:id
 */
async function updatePlatformUser(req, res) {
    try {
        const { id } = req.params;
        const { role, status, reason } = req.body;

        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: "Mandatory 'reason' field is required for platform user modifications" });
        }

        if (role && !PLATFORM_ROLES.includes(role)) {
            return res.status(400).json({ message: "Invalid platform role specified" });
        }
        if (status && !["active", "disabled"].includes(status)) {
            return res.status(400).json({ message: "Invalid status specified" });
        }

        const user = await PlatformUser.findById(id);
        if (!user) return res.status(404).json({ message: "Platform user not found" });

        // Guard: Prevent demoting or disabling the last active super_admin
        if ((role && role !== "super_admin") || (status && status === "disabled")) {
            if (user.role === "super_admin" && user.status === "active") {
                const superAdminCount = await PlatformUser.countDocuments({
                    role: "super_admin",
                    status: "active",
                });
                if (superAdminCount <= 1) {
                    return res.status(400).json({
                        message: "Operation rejected: cannot demote or disable the last active super_admin",
                    });
                }
            }
        }

        const beforeState = { role: user.role, status: user.status };
        if (role) user.role = role;
        if (status) user.status = status;
        await user.save();

        await writePlatformAudit({
            action: "platform_user_updated",
            actor: req.platformUser.id,
            targetType: "user",
            targetId: user._id.toString(),
            meta: {
                modifiedUserId: user._id.toString(),
                beforeState,
                afterState: { role: user.role, status: user.status },
                reason,
            },
            req,
        });

        res.json({
            message: "Platform user updated successfully",
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                role: user.role,
                status: user.status,
            },
        });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Delete Platform User
 * DELETE /api/platform/users/:id
 */
async function deletePlatformUser(req, res) {
    try {
        const { id } = req.params;
        const { reason } = req.body || {};

        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: "Mandatory 'reason' field is required for user deletion" });
        }

        const user = await PlatformUser.findById(id);
        if (!user) return res.status(404).json({ message: "Platform user not found" });

        if (user.role === "super_admin" && user.status === "active") {
            const superAdminCount = await PlatformUser.countDocuments({
                role: "super_admin",
                status: "active",
            });
            if (superAdminCount <= 1) {
                return res.status(400).json({
                    message: "Operation rejected: cannot delete the last active super_admin",
                });
            }
        }

        await PlatformUser.findByIdAndDelete(id);

        await writePlatformAudit({
            action: "platform_user_deleted",
            actor: req.platformUser.id,
            targetType: "user",
            targetId: id,
            meta: {
                deletedUserEmail: user.email,
                deletedUserRole: user.role,
                reason,
            },
            req,
        });

        res.json({ message: "Platform user deleted successfully" });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

/**
 * Revoke All Active Sessions for a Platform User
 * POST /api/platform/users/:id/revoke-sessions
 */
async function revokeUserSessions(req, res) {
    try {
        const { id } = req.params;
        const user = await PlatformUser.findById(id);
        if (!user) return res.status(404).json({ message: "Platform user not found" });

        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();

        res.json({ message: `All active sessions revoked for ${user.email}` });
    } catch (err) {
        res.status(500).json({ message: "Server error", error: err.message });
    }
}

module.exports = {
    getPlatformUsers,
    createPlatformUser,
    updatePlatformUser,
    deletePlatformUser,
    revokeUserSessions,
};
