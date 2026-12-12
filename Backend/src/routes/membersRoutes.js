const express   = require("express");
const router    = express.Router();
const { protect }   = require("../middleware/authMiddleware");
const { allowRoles, allowAnyFeature } = require("../middleware/accessMiddleware");
const { memberListDecision } = require("../utils/accessControl");
const uploadLimiter = require("../middleware/uploadLimiter");
const { uploadSingle, uploadSinglePhoto, uploadSpreadsheet } = require("../config/multer");
const validate  = require("../middleware/validate");
const { requireFeature } = require("../middleware/featureGating");
const { enforceMemberLimit, enforceSubscriptionStatus } = require("../middleware/tenantStatus");
const { cacheResponse } = require("../middleware/apiCache");
const { liveStream } = require("../utils/liveEvents");
const { autoInvalidate } = require("../utils/cacheInvalidator");
const { locationScopeOptional } = require("../middleware/locationScope");
const { idempotent } = require("../middleware/idempotency");
const { getContractSignature, signContract } = require("../controllers/contractSignatureController");
const { getPortalAccessStatus, issuePortalAccess, revokePortalAccess } = require("../controllers/memberPortalController");
const {
    listMemberCards,
    issueMemberCard,
    revokeMemberCard,
    cardCheckIn,
    resolveCardEntry,
    cancelCardEntry,
    listCardEntries,
} = require("../controllers/accessCardController");
const {
    createMemberSchema,
    updateMemberSchema,
    freezeMemberSchema,
    addNoteSchema,
    addAlertSchema,
    invitationSchema,
    assignPackageSchema,
    updateSubscriptionSchema,
    reviewSubscriptionSchema,
    recordPaymentPlanPaymentSchema,
    adjustInstallmentSchema,
    blockMemberSchema,
    suspendMemberSchema,
} = require("../validation/schemas");
const {
    createMember,
    updateMember,
    getMemberProfile,
    getMemberSessionActivity,
    getAllMembers,
    checkInMember,
    assignSalesman,
    freezeMember,
    getMembers,
    getMemberById,
    addNote,
    switchSalesRep,
    bulkTransferSalesReps,
    bulkTransferCoach,
    getTodayCoachTransfers,
    addInvitation,
    getAllNotes,
    sessionCheckIn_for_couch,
    assignCoach,
    addCouch_notes,
    switchCoach,
    assignPackage,
    updateSubscription,
    reviewSubscription,
    extendDepositSettleBy,
    settleMemberDeposit,
    adjustMemberInstallment,
    terminateDepositPackage,
    getTodayCheckIns,
    uploadNationalId,
    uploadProfilePhoto,
    deleteProfilePhoto,
    addAlert,
    deactivateAlert,
    blockMember,
    unblockMember,
    suspendMember,
    addPT_sessions,
    refund,
    cancelPackage,
    transferPackage,
    refundPT_Sessions,
    bulkImportMembers,
    getMemberImportJob,
} = require("../controllers/memberController");

router.use(protect);
router.use(enforceSubscriptionStatus);
router.use(requireFeature("members"));
router.use(locationScopeOptional);

// ── Routes ────────────────────────────────────────────────────────────────────

router.post("/", allowAnyFeature(["members", "sales_members"], "Receptionist", "Owner", "General Manager", "Sales Manager", "Sales"), enforceMemberLimit, validate(createMemberSchema), autoInvalidate(["members", "revenue", "contracts"]), createMember);
router.post("/bulk-import", allowRoles("import_members", "Owner", "General Manager", "Accountant"), requireFeature("excel_import"), enforceMemberLimit, uploadSpreadsheet, bulkImportMembers);
router.get("/bulk-import/:jobId", allowRoles("import_members", "Owner", "General Manager", "Accountant"), requireFeature("excel_import"), getMemberImportJob);

router.post("/bulk-transfer-sales", protect, allowRoles("transfer", "Sales Manager", "Owner", "Head Coach", "General Manager"), requireFeature("tasks"), autoInvalidate(["members", "revenue"]), bulkTransferSalesReps);
router.post("/bulk-transfer-coach", protect, allowRoles("coach_transfer", "Head Coach", "Owner", "Sales Manager", "General Manager"), requireFeature("tasks"), autoInvalidate(["members", "coach-transfers"]), bulkTransferCoach);

// Body-based check-in for barcode scanners: POST /members/check-in { identifier: "FF000105" }
// Front desk only. Body `type` is "gym" or "pt"; coaches check in PT sessions through POST /members/PTcheckin.
router.post("/check-in", allowAnyFeature(["check_in"], "Receptionist", "Owner", "Sales Manager", "Sales"), requireFeature("checkin"), idempotent(), autoInvalidate(["checkins", "members", "schedule", "users"]), (req, res, next) => {
    req.params.memberId = req.body.identifier;
    // Scanner check-ins read the member's QR / barcode: refused at access-card branches.
    req.checkInSource = "qr";
    checkInMember(req, res, next);
});

router.get("/", protect, cacheResponse({ ttlSeconds: 60, tags: ["members"] }), (req, res, next) => {
    const context = {
        roleAccess: req.tenant?.roleAccess || null,
        planFeatures: Array.isArray(req.planFeatures) ? req.planFeatures : null,
    };
    const decision = memberListDecision(req.user, context);
    if (decision === "deny") return res.status(403).json({ message: "You do not have access to this feature" });
    if (decision === "all") return getAllMembers(req, res, next);
    return getMembers(req, res, next);
});

// All members (for global search — all authenticated staff)
router.get("/all", protect, allowAnyFeature(["member_profile", "retail_pos"], "Receptionist", "Owner", "General Manager", "Sales", "Sales Manager", "Accountant", "Coach", "Head Coach", "Retail"), cacheResponse({ ttlSeconds: 60, tags: ["members"] }), getAllMembers);

router.get("/all-notes", protect, allowRoles("comments", "Sales", "Sales Manager", "Owner", "Head Coach"), cacheResponse({ ttlSeconds: 60, tags: ["members"] }), getAllNotes);
router.get("/live", allowRoles("check_in", "Receptionist", "Owner", "Sales", "Sales Manager"), liveStream);
// Physical access cards (branches in ACCESS_CARD check-in mode). Desk taps and
// staff answers; the member answers in the app (member-portal routes).
const cardDesk = [allowAnyFeature(["check_in"], "Receptionist", "Owner", "General Manager", "Sales Manager", "Sales"), requireFeature("checkin")];
router.post("/card-checkin", ...cardDesk, autoInvalidate(["checkins", "members", "schedule", "users"]), cardCheckIn);
router.get("/card-checkin/entries", ...cardDesk, listCardEntries);
router.post("/card-checkin/:entryId/resolve", ...cardDesk, autoInvalidate(["checkins", "members", "schedule", "users"]), resolveCardEntry);
router.post("/card-checkin/:entryId/cancel", ...cardDesk, cancelCardEntry);
const cardAdmin = [allowAnyFeature(["check_in"], "Receptionist", "Owner", "General Manager", "Sales Manager", "Sales"), requireFeature("checkin")];
router.get("/:memberId/access-cards", ...cardAdmin, listMemberCards);
router.post("/:memberId/access-cards", ...cardAdmin, issueMemberCard);
router.post("/:memberId/access-cards/:cardId/revoke", ...cardAdmin, revokeMemberCard);

router.get("/today-checkins", protect, allowAnyFeature(
    ["check_in", "coach_attendance", "reports", "member_detail_columns"],
    "Receptionist", "Owner", "Sales", "Sales Manager", "Head Coach", "General Manager", "Accountant",
), cacheResponse({ ttlSeconds: 5, tags: ["checkins"] }), getTodayCheckIns);
router.get("/today-coach-transfers", protect, allowRoles("my_transfers", "Coach", "Head Coach"), requireFeature("coaching"), cacheResponse({ ttlSeconds: 60, tags: ["coach-transfers"] }), getTodayCoachTransfers);

router.get("/:memberId", protect, allowRoles("member_profile", "Receptionist", "Owner", "General Manager", "Sales", "Sales Manager", "Coach", "Head Coach", "Accountant"), cacheResponse({ ttlSeconds: 120, tags: ["members"] }), getMemberProfile);
router.get(
    "/:memberId/session-activity",
    protect,
    allowAnyFeature(
        ["member_profile", "check_in", "packages"],
        "Receptionist",
        "Owner",
        "General Manager",
        "Sales",
        "Sales Manager",
        "Coach",
        "Head Coach",
        "Accountant"
    ),
    getMemberSessionActivity
);

router.get("/:memberId/subscriptions/:subscriptionId/signature", allowRoles("member_profile", "Receptionist", "Owner", "Sales", "Sales Manager", "Accountant", "General Manager"), getContractSignature);
router.post("/:memberId/subscriptions/:subscriptionId/signature", allowRoles("member_profile", "Receptionist", "Owner", "Sales", "Sales Manager", "Accountant", "General Manager"), autoInvalidate(["members", "contracts"]), signContract);
router.post("/:memberId/notes", allowRoles("comments", "Owner", "Receptionist", "Sales", "Sales Manager", "Coach", "Head Coach"), validate(addNoteSchema), autoInvalidate(["members"]), addNote);
router.post("/:memberId/invitations", allowRoles("members", "Receptionist", "Owner", "Sales", "Sales Manager"), uploadLimiter, uploadSingle("idFile"), validate(invitationSchema), autoInvalidate(["members"]), addInvitation);
router.put("/:memberId/sales-rep", protect, allowRoles("transfer", "Sales Manager", "Owner", "Head Coach", "General Manager"), autoInvalidate(["members", "revenue"]), switchSalesRep);
router.post("/:memberId/alerts", protect, allowRoles("members", "Receptionist", "Sales", "Sales Manager", "Owner", "General Manager"), validate(addAlertSchema), autoInvalidate(["members"]), addAlert);
router.post("/:memberId/checkin", allowAnyFeature(["check_in"], "Receptionist", "Owner", "Sales Manager", "Sales"), requireFeature("checkin"), idempotent(), autoInvalidate(["checkins", "members", "schedule", "users"]), checkInMember);
router.patch("/:memberId/alerts/:alertId/deactivate", protect, allowRoles("members", "Receptionist", "Sales", "Sales Manager", "Owner"), autoInvalidate(["members"]), deactivateAlert);
router.patch("/:memberId/assign-sales", allowRoles("members", "Receptionist", "Owner", "General Manager", "Sales Manager", "Sales"), autoInvalidate(["members", "revenue"]), assignSalesman);
router.patch("/:memberId/freeze", allowRoles("members", "Receptionist", "Owner", "Sales", "Sales Manager"), validate(freezeMemberSchema), autoInvalidate(["members"]), freezeMember);
router.patch("/:memberId/block", protect, allowRoles("management", "Owner", "Sales Manager", "Head Coach", "General Manager"), validate(blockMemberSchema), autoInvalidate(["members"]), blockMember);
router.patch("/:memberId/suspend", protect, allowRoles("management", "Owner", "General Manager", "Sales Manager", "Head Coach"), validate(suspendMemberSchema), autoInvalidate(["members"]), suspendMember);
router.patch("/:memberId/unblock", protect, allowRoles("management", "Owner", "Sales Manager", "Head Coach", "General Manager"), autoInvalidate(["members"]), unblockMember);
// Member portal login (username "<gym slug>.<memberId>", password sent on WhatsApp).
router.get("/:memberId/portal-access", allowRoles("members", "Receptionist", "Owner", "General Manager", "Sales", "Sales Manager"), getPortalAccessStatus);
router.post("/:memberId/portal-access", allowRoles("members", "Receptionist", "Owner", "General Manager", "Sales", "Sales Manager"), issuePortalAccess);
router.delete("/:memberId/portal-access", allowRoles("management", "Owner", "General Manager", "Sales Manager"), revokePortalAccess);
router.post("/:memberId/package", protect, allowAnyFeature(["package_approvals", "bypass_package_approval"], "Accountant", "Owner", "General Manager"), requireFeature("packages"), validate(assignPackageSchema), idempotent(), autoInvalidate(["members", "revenue", "contracts"]), assignPackage);
router.patch(
    "/:memberId/subscriptions/:subscriptionId",
    protect,
    allowRoles("packages", "Owner", "General Manager", "Sales Manager"),
    requireFeature("packages"),
    validate(updateSubscriptionSchema),
    autoInvalidate(["members", "revenue", "contracts"]),
    updateSubscription
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/review",
    protect,
    allowAnyFeature(
        ["packages", "contracts", "package_approvals"],
        "Owner",
        "General Manager",
        "Sales Manager",
        "Accountant"
    ),
    requireFeature("packages"),
    validate(reviewSubscriptionSchema),
    autoInvalidate(["members", "revenue", "contracts"]),
    reviewSubscription
);
// Payment-plan settle/extend: package managers (packages) + accountants (refunds).
const paymentPlanAccess = allowAnyFeature(
    ["packages", "refunds"],
    "Owner",
    "General Manager",
    "Sales Manager",
    "Accountant"
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/deposit/extend",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    validate(recordPaymentPlanPaymentSchema),
    autoInvalidate(["members", "revenue"]),
    extendDepositSettleBy
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/deposit/settle",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    validate(recordPaymentPlanPaymentSchema),
    idempotent(),
    autoInvalidate(["members", "revenue", "contracts"]),
    settleMemberDeposit
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/deposit/terminate",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    autoInvalidate(["members", "revenue", "contracts"]),
    terminateDepositPackage
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/payment-plan/extend",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    validate(recordPaymentPlanPaymentSchema),
    autoInvalidate(["members", "revenue"]),
    extendDepositSettleBy
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/payment-plan/pay",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    validate(recordPaymentPlanPaymentSchema),
    idempotent(),
    autoInvalidate(["members", "revenue", "contracts"]),
    settleMemberDeposit
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/payment-plan/adjust",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    validate(adjustInstallmentSchema),
    autoInvalidate(["members", "revenue"]),
    adjustMemberInstallment
);
router.post(
    "/:memberId/subscriptions/:subscriptionId/payment-plan/terminate",
    protect,
    paymentPlanAccess,
    requireFeature("packages"),
    autoInvalidate(["members", "revenue", "contracts"]),
    terminateDepositPackage
);
router.patch("/:memberId/national-id", protect, allowRoles("accounting_dashboard", "Accountant", "Owner"), uploadLimiter, uploadSingle("nationalIdFile"), autoInvalidate(["members"]), uploadNationalId);
router.patch("/:memberId/photo", protect, allowRoles("members", "Accountant", "Owner", "Receptionist"), uploadLimiter, uploadSinglePhoto("photoFile"), autoInvalidate(["members"]), uploadProfilePhoto);
// Every staff role may fix a name or gender; updateMember limits fields by access key.
router.patch("/:memberId", allowAnyFeature(["members", "edit_member_name_gender"], "Receptionist", "Owner", "Sales Manager", "Sales", "Accountant", "General Manager", "Coach", "Head Coach"), validate(updateMemberSchema), autoInvalidate(["members"]), updateMember);
router.delete("/:memberId/photo", protect, allowRoles("members", "Accountant", "Owner", "Receptionist"), uploadLimiter, autoInvalidate(["members"]), deleteProfilePhoto);

router.post("/PTcheckin", protect, allowRoles("coach_checkin", "Coach", "Head Coach"), requireFeature("pt_tracking"), autoInvalidate(["members", "coach-transfers", "users"]), sessionCheckIn_for_couch);

// ── Coach routes ──────────────────────────────────────────────────────────────

router.patch("/:memberId/assign-coach", protect, allowRoles("coach_transfer", "Head Coach", "Owner"), requireFeature("coaching"), autoInvalidate(["members"]), assignCoach);
router.put("/:memberId/coach-rep", protect, allowRoles("coach_transfer", "Head Coach", "Owner", "Sales Manager", "General Manager"), requireFeature("coaching"), autoInvalidate(["members"]), switchCoach);
router.post("/:memberId/couch-notes", protect, allowRoles("coach_notes", "Coach", "Head Coach"), requireFeature("coaching"), autoInvalidate(["members"]), addCouch_notes);
router.get("/by/:memberId", allowRoles("member_profile", "Receptionist", "Owner", "Sales", "Sales Manager", "Coach", "Head Coach", "Accountant", "General Manager"), cacheResponse({ ttlSeconds: 120, tags: ["members"] }), getMemberById);


router.post("/:memberId/pt-sessions", protect, allowAnyFeature(["accounting_dashboard", "assign_pt"], "Owner", "Accountant", "Coach", "Head Coach"), requireFeature("pt_tracking"), autoInvalidate(["members", "revenue"]), addPT_sessions);
router.post("/:memberId/refund", protect, allowRoles("refunds", "Owner", "Accountant"), requireFeature("accounting"), autoInvalidate(["members", "revenue", "contracts"]), refund);
router.post("/:memberId/cancel-package", protect, allowRoles("refunds", "Owner", "Accountant"), requireFeature("accounting"), autoInvalidate(["members", "revenue", "contracts"]), cancelPackage);
router.post("/:memberId/transfer-package", protect, allowRoles("package_transfers", "Owner", "Accountant", "General Manager"), requireFeature("accounting"), autoInvalidate(["members", "revenue", "contracts"]), transferPackage);
router.post("/:memberId/refund_pt", protect, allowRoles("refunds", "Owner", "Accountant"), requireFeature("accounting"), autoInvalidate(["members", "revenue", "contracts"]), refundPT_Sessions);
module.exports = router;
