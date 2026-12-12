import api, { apiBaseURL } from './axios';
import { idempotencyConfig } from '../lib/idempotencyKey';

// ── Auth ──────────────────────────────────────────────────────────────────────
export const login = (username, password, extras = {}) => {
  const id = String(username || '').trim();
  const body = { username: id, password, ...extras };
  // The deployed API still requires a valid email. Include it when the
  // person typed an address so sign-in works before and after that deploy.
  if (id.includes('@')) body.email = id;
  return api.post('/users/login', body);
};
export const selectTenant = (selectionToken, tenantId) =>
  api.post('/users/select-tenant', { selectionToken, tenantId }, { skipGlobalError: true });
export const setupPassword = (token, password) =>
  api.post('/users/setup-password', { token, password }, { skipGlobalError: true });
export const forgotPassword = (email) =>
  api.post('/users/forgot-password', { email }, { skipGlobalError: true });

export const getSalesUsers   = (config = {}) => api.get('/users/sales', config);
export const getReceptionists = () => api.get('/users/receptionists');
export const getSalesTeam    = () => api.get('/users/team');
export const getSalesProfile = (id) => api.get(`/users/team/${id}`);
export const getAllTeams     = () => api.get('/users/allTeams');
export const updateMyProfile = (data) => api.patch('/users/me', data);
export const checkUsernameAvailable = (username) =>
  api.get('/users/username-available', {
    params: { username },
    skipGlobalError: true,
  });
export const resetUserPassword = (id, newPassword) => api.patch(`/users/${id}/reset-password`, { newPassword });
export const changeMyPassword = (currentPassword, newPassword) =>
  api.post('/users/me/password', { currentPassword, newPassword }, { skipGlobalError: true });
export const resendStaffInvite = (id) => api.post(`/users/${id}/resend-invite`);
export const lockStaffUser = (id, reason) =>
  api.patch(`/users/${id}/lock`, reason ? { reason } : {});
export const suspendStaffUser = (id, data) =>
  api.patch(`/users/${id}/suspend`, data);
export const unlockStaffUser = (id) =>
  api.patch(`/users/${id}/unlock`);
export const getSalesManagerRevenue = (params = {}) =>
  api.get('/users/sales-manager/revenue', { params });
export const getChurnAnalytics = (params = {}) => api.get('/analytics/churn', { params });
export const getRevenueForecast = () => api.get('/analytics/forecast');
export const getRetentionCohorts = (params = {}) => api.get('/analytics/cohorts', { params });
export const getAttendanceHeatmap = (params = {}) => api.get('/analytics/attendance', { params });
export const getConversionFunnel = (params = {}) => api.get('/analytics/funnel', { params });
export const getExecutiveSummary = () => api.get('/analytics/executive');
export const getBiDashboard = () => api.get('/bi/dashboard');
export const getBiCohorts = () => api.get('/bi/cohorts');
export const getBiHeatmap = () => api.get('/bi/heatmap');
export const getBiForecast = () => api.get('/bi/forecast');
export const getBiFunnel = (params = {}) => api.get('/bi/funnel', { params });
export const getBiInsights = () => api.get('/bi/insights');
export const dismissBiInsight = (id, reason) => api.post(`/bi/insights/${id}/dismiss`, { reason });
export const getBiObjectives = () => api.get('/bi/objectives');
export const suggestBiObjectives = () => api.post('/bi/objectives/suggest');
export const createBiObjective = (data) => api.post('/bi/objectives', data);
export const updateBiObjective = (id, data) => api.patch(`/bi/objectives/${id}`, data);
export const getSubscriptionsByDate = (params = {}) =>
  api.get('/users/sales-manager/subscriptions', { params });
export const getSalesMySubscriptions = (params = {}) =>
  api.get('/users/my-subscriptions', { params });

// ── Coach ─────────────────────────────────────────────────────────────────────
export const getCoachTeam    = (config = {}) => api.get('/users/coach-team', config);
export const getCoachProfile = (id) => api.get(`/users/coach-team/${id}`);
export const getMyCoachStats = () => api.get('/users/my-coach-stats');
export const updateCoachRepAbilities = (id, abilities) =>
  api.patch(`/users/${id}/coach-abilities`, { abilities });
export const getTodayCoachTransfers = () => api.get('/members/today-coach-transfers');
export const assignCoach     = (memberId, coachId) =>
  api.patch(`/members/${memberId}/assign-coach`, { coachId });
export const switchCoach     = (memberId, newCoachId, payload = {}) =>
  api.put(`/members/${memberId}/coach-rep`, { newCoachId, ...payload });
export const updateSalesRepTarget = (id, monthlyTarget) =>
  api.patch(`/users/${id}/target`, { monthlyTarget });
export const updateSalesRepAbilities = (id, abilities) =>
  api.patch(`/users/${id}/abilities`, { abilities });
export const updatePhonePrivacy = (id, canViewPhones) =>
  api.patch(`/users/${id}/phone-privacy`, { canViewPhones });
export const updateStaffMobile = (id, mobile_number) =>
  api.patch(`/users/${id}/mobile`, { mobile_number });
export const getReceptionistTeam = () => api.get('/users/receptionist-team');
export const getUserById = (id) => api.get(`/users/${id}`);
export const searchAccessUsers = (q) => api.get('/users/access/search', { params: { q } });
export const listAccessUsersByRole = (role) => api.get('/users/access/search', { params: { role } });
export const getUserAccess = (id) => api.get(`/users/${id}/access`);
export const updateUserAccess = (id, features, locationGrants = {}) =>
  api.put(`/users/${id}/access`, { features, ...locationGrants });
export const updateUserAreaAccess = (id, add, remove) => api.patch(`/users/${id}/access`, { add, remove });
export const updateRoleAccess = (role, areas, locationIds) =>
  api.put(`/tenant/access/${encodeURIComponent(role)}`, {
    areas,
    ...(Array.isArray(locationIds) ? { locationIds } : {}),
  });
export const createStaffUser = (data) =>
  api.post('/users/staff', data, { skipGlobalError: true });
export const createStaffIdentityRequest = (data) =>
  api.post('/staff-identity-requests', data, { skipGlobalError: true });
export const listMyStaffIdentityRequests = () =>
  api.get('/staff-identity-requests/mine');

// ── Notifications ─────────────────────────────────────────────────────────────
export const getNotifications    = (params) => api.get('/notifications', { params, skipGlobalError: true });
export const getUnreadCount      = () => api.get('/notifications/unread-count', { skipGlobalError: true });
export const markNotificationRead = (id) => api.patch(`/notifications/${id}/read`);
export const markAllNotificationsRead = () => api.patch('/notifications/read-all');

// ── What's New (platform announcements) ───────────────────────────────────────
export const getAnnouncements = (params = {}) =>
  api.get('/announcements', { params, skipGlobalError: true });
export const dismissAnnouncement = (id) =>
  api.post(`/announcements/${id}/dismiss`);
export const dismissAllAnnouncements = () =>
  api.post('/announcements/dismiss-all');

// ── Members ───────────────────────────────────────────────────────────────────
export const getAllMembers     = (params) => api.get('/members', { params });
/** Debounced typeahead for GlobalSearch — never prefetch the full member book. */
export const searchMembersQuick = (search, { signal, status } = {}) =>
  api.get('/members/all', {
    params: { search, limit: 8, sortBy: 'createdAt', sortDir: -1, ...(status ? { status } : {}) },
    signal,
    skipGlobalError: true,
  });
export const getAllNotes       = (params) => api.get('/members/all-notes', { params });
export const bulkImportMembers = (formData) => api.post('/members/bulk-import', formData, {
  headers: { 'Content-Type': 'multipart/form-data' },
  timeout: 120000,
});
export const getMemberImportJob = (jobId) => api.get(`/members/bulk-import/${jobId}`, { skipGlobalError: true });
export const analyzeMigrationSheet = (formData) => api.post('/migration/analyze', formData, {
  headers: { 'Content-Type': 'multipart/form-data' },
  timeout: 120000,
});
export const analyzeMultiMigration = (formData) => api.post('/migration/analyze-multi', formData, {
  headers: { 'Content-Type': 'multipart/form-data' },
  timeout: 120000,
});
export const downloadMigrationTemplate = (entityType) => api.get(`/migration/templates/${entityType}`, {
  responseType: 'blob',
});
export const getMigrationDraft = (draftId) => api.get(`/migration/drafts/${draftId}`);
export const patchMigrationDraft = (draftId, data) => api.patch(`/migration/drafts/${draftId}`, data);
export const confirmMigrationDraft = (draftId, data = {}) =>
  api.post(`/migration/drafts/${draftId}/confirm`, data);
export const getMigrationJob = (jobId) => api.get(`/migration/jobs/${jobId}`, { skipGlobalError: true });
export const listUndoableImports = () => api.get('/migration/jobs/undoable');
export const undoImport = (jobId) => api.post(`/migration/jobs/${jobId}/undo`, {}, { skipGlobalError: true });
export const getMigrationAssignees = () => api.get('/migration/assignees');
export const getMemberProfile  = (id)       => api.get(`/members/${id}`);
export const getMemberSessionActivity = (id, params) =>
  api.get(`/members/${id}/session-activity`, { params });
export const createMember      = (data, config) => api.post('/members', data, config);
export const updateMember      = (id, data) => api.patch(`/members/${id}`, data);
export const assignSales       = (id, salesId) =>
  api.patch(`/members/${id}/assign-sales`, { salesId });
export const bulkTransferSalesReps = (data) =>
  api.post('/members/bulk-transfer-sales', data);
export const bulkTransferCoach = (data) =>
  api.post('/members/bulk-transfer-coach', data);
export const switchSalesRep = (id, newSalesRepId, payload = {}) =>
  api.put(`/members/${id}/sales-rep`, { newSalesRepId, ...payload });
export const freezeMember      = (id, data) =>
  api.patch(`/members/${id}/freeze`, data);
export const blockMember       = (id, reason) =>
  api.patch(`/members/${id}/block`, { reason });
export const suspendMember     = (id, data) =>
  api.patch(`/members/${id}/suspend`, data);
export const unblockMember     = (id) =>
  api.patch(`/members/${id}/unblock`);
// Saves that record money or sessions take { idempotencyKey } (lib/idempotencyKey.js):
// a resend after a timeout with the same key is not recorded twice.
export const checkInMember     = (id, data = {}, { idempotencyKey } = {}) =>
  api.post(`/members/${id}/checkin`, data, idempotencyConfig(idempotencyKey));
export const checkInByBarcode  = (identifier, data = {}, { idempotencyKey } = {}) =>
  api.post('/members/check-in', { identifier, ...data }, idempotencyConfig(idempotencyKey));
export const getTodayCheckIns  = (params = {}) => api.get('/members/today-checkins', { params });
export const uploadMemberPhoto = (id, formData) =>
  api.patch(`/members/${id}/photo`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
export const deleteMemberPhoto = (id) =>
  api.delete(`/members/${id}/photo`);
export const uploadNationalId = (id, formData) =>
  api.patch(`/members/${id}/national-id`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
export const addNote           = (id, text) =>
  api.post(`/members/${id}/notes`, { text });
export const addAlert          = (id, text) =>
  api.post(`/members/${id}/alerts`, { text });
export const deactivateAlert   = (id, alertId) =>
  api.patch(`/members/${id}/alerts/${alertId}/deactivate`);
export const addInvitation     = (id, formData) =>
  api.post(`/members/${id}/invitations`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });

// ── Packages ──────────────────────────────────────────────────────────────────
export const getPackages   = (params) => api.get('/packages', { params });
export const createPackage = (data)     => api.post('/packages', data);
export const updatePackage = (id, data) => api.patch(`/packages/${id}`, data);
export const deletePackage = (id)       => api.delete(`/packages/${id}`);

// ── Sessions (gym types with sessions) ──────────────────────────────────────────────
export const getSessions   = (params) => api.get('/sessions', { params });
export const createSession  = (data)     => api.post('/sessions', data);
export const updateSession  = (id, data) => api.patch(`/sessions/${id}`, data);
export const deleteSession  = (id)       => api.delete(`/sessions/${id}`);

export const getSessionCategories = (params) => api.get('/session-categories', { params });
export const createSessionCategory = (data) => api.post('/session-categories', data);
export const updateSessionCategory = (id, data) => api.patch(`/session-categories/${id}`, data);
export const deleteSessionCategory = (id) => api.delete(`/session-categories/${id}`);

// ── Schedule / recurring slots ─────────────────────────────────────────────
export const getSchedule = (params) => api.get('/schedule', { params });
export const getSessionSeries = (params) => api.get('/schedule/series', { params });
export const createSessionSeries = (data) => api.post('/schedule/series', data);
export const updateSessionSeries = (id, data) => api.patch(`/schedule/series/${id}`, data);
export const deleteSessionSeries = (id) => api.delete(`/schedule/series/${id}`);
export const getSessionSlot = (id) => api.get(`/schedule/slots/${id}`);
export const createSessionSlot = (data) => api.post('/schedule/slots', data);
export const updateSessionSlot = (id, data) => api.patch(`/schedule/slots/${id}`, data);
export const cancelSessionSlot = (id) => api.delete(`/schedule/slots/${id}`);
// Per-class check-in (desk staff for any class, coaches for their own classes)
export const getMyClasses = (params) => api.get('/schedule/my-classes', { params });
export const getSlotRoster = (id) => api.get(`/schedule/slots/${id}/roster`);
export const lookupSlotMembers = (id, q) => api.get(`/schedule/slots/${id}/check-in/lookup`, { params: { q } });
export const checkInToSlot = (id, member) => api.post(`/schedule/slots/${id}/check-in`, { member });
// Class waitlist (desk): queue of a full class, manual add, hold a spot out of turn, remove.
export const getSlotWaitlist = (id) => api.get(`/schedule/slots/${id}/waitlist`);
export const addToSlotWaitlist = (id, memberId) => api.post(`/schedule/slots/${id}/waitlist`, { memberId });
export const removeFromSlotWaitlist = (id, entryId) => api.delete(`/schedule/slots/${id}/waitlist/${entryId}`);
export const promoteSlotWaitlistEntry = (id, entryId) => api.post(`/schedule/slots/${id}/waitlist/${entryId}/promote`);

// ── Drop-ins ──────────────────────────────────────────────────────────────────
export const getDropInPricing = () => api.get('/drop-ins/pricing');
export const updateDropInDefaults = (data) => api.patch('/drop-ins/defaults', data);
export const updateBranchOpenGymPrice = (locationId, data) =>
  api.patch(`/drop-ins/branches/${locationId}/open-gym-price`, data);
export const recordOpenGymDropIn = (data) => api.post('/drop-ins/open-gym', data);
export const recordSessionDropIn = (data) => api.post('/drop-ins/session', data);
export const listDropIns = (params) => api.get('/drop-ins', { params });

// ── WhatsApp Templates ────────────────────────────────────────────────────────
export const getWhatsAppTemplates    = (params) => api.get('/whatsapp-templates', { params });
export const createWhatsAppTemplate  = (data) => api.post('/whatsapp-templates', data);
export const updateWhatsAppTemplate  = (id, data) => api.patch(`/whatsapp-templates/${id}`, data);
export const deleteWhatsAppTemplate  = (id) => api.delete(`/whatsapp-templates/${id}`);
export const logWhatsAppTemplateSend = (data) => api.post('/whatsapp-templates/log-send', data);
export const getWhatsAppSession = (config) => api.get('/whatsapp/session', config);
export const startWhatsAppSession = () => api.post('/whatsapp/session/start');
export const logoutWhatsAppSession = () => api.post('/whatsapp/session/logout');

// ── Unified inbox ─────────────────────────────────────────────────────────────
// Polls stay quiet on timeout (Inbox has its own empty/loading UI). Elevated
// timeout avoids false REQUEST_TIMEOUT toasts when Baileys media work is busy.
export const getInboxConversations = (params) =>
  api.get('/inbox/conversations', { params, timeout: 30000, skipGlobalError: true });
export const getInboxMessages = (id, params) =>
  api.get(`/inbox/conversations/${id}/messages`, { params, timeout: 30000, skipGlobalError: true });
export const syncInboxConversationHistory = (id) =>
  api.post(`/inbox/conversations/${id}/sync-history`, null, { timeout: 70000, skipGlobalError: true });
export const sendInboxReply = (id, text) => api.post(`/inbox/conversations/${id}/messages`, { text }, { timeout: 70000 });
export const sendInboxImageReply = (id, formData) => api.post(
  `/inbox/conversations/${id}/messages/image`,
  formData,
  {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 115000,
  }
);
export const sendInboxDocumentReply = (id, formData) => api.post(
  `/inbox/conversations/${id}/messages/document`,
  formData,
  {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 115000,
  }
);
export const sendInboxAudioReply = (id, formData) => api.post(
  `/inbox/conversations/${id}/messages/audio`,
  formData,
  {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 115000,
  }
);
export const startInboxConversation = (data) =>
  api.post('/inbox/conversations', data, { timeout: 70000 });
export const updateInboxConversation = (id, data) => api.patch(`/inbox/conversations/${id}`, data);
export const getInboxChannels = () => api.get('/inbox/channels');
export const resyncInboxChats = () => api.post('/inbox/resync', null, { timeout: 70000 });
export const clearInboxChats = () => api.delete('/inbox/conversations');
export const disconnectInboxChannel = (id) => api.delete(`/inbox/channels/${id}`);
/** Absolute-ish URL for inbox SSE (dev uses Vite `/api` proxy). */
export const inboxEventsUrl = () => `${apiBaseURL}/inbox/events`;
export const sendWhatsAppMessage = (data) => api.post('/whatsapp/messages', data, { timeout: 110000 });

// Member portal login (staff side): status, send a new password on WhatsApp, turn off.
export const getMemberPortalAccess = (id) => api.get(`/members/${id}/portal-access`);
export const issueMemberPortalAccess = (id, data = {}) =>
  api.post(`/members/${id}/portal-access`, data, { timeout: 110000 });
export const revokeMemberPortalAccess = (id) => api.delete(`/members/${id}/portal-access`);
export const getWhatsAppSendAsUsers = () => api.get('/whatsapp/send-as-users');
export const sendWhatsAppImage = (formData) => api.post('/whatsapp/messages/image', formData, {
  headers: { 'Content-Type': 'multipart/form-data' },
  timeout: 115000,
});

export const assignPackage       = (id, data, { idempotencyKey } = {}) =>
  api.post(`/members/${id}/package`, data, idempotencyConfig(idempotencyKey));
export const updateMemberSubscription = (memberId, subscriptionId, data) =>
  api.patch(`/members/${memberId}/subscriptions/${subscriptionId}`, data);
export const reviewMemberSubscription = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/review`, data);
export const extendMemberDeposit = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/deposit/extend`, data);
export const settleMemberDeposit = (memberId, subscriptionId, data, { idempotencyKey } = {}) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/deposit/settle`, data, idempotencyConfig(idempotencyKey));
export const terminateMemberDeposit = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/deposit/terminate`, data);
/** Unified payment-plan endpoints (deposit + installments). */
export const payMemberPaymentPlan = (memberId, subscriptionId, data, { idempotencyKey } = {}) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/payment-plan/pay`, data, idempotencyConfig(idempotencyKey));
export const extendMemberPaymentPlan = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/payment-plan/extend`, data);
export const adjustMemberInstallment = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/payment-plan/adjust`, data);
export const terminateMemberPaymentPlan = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/payment-plan/terminate`, data);
export const addPTSessions       = (id, data) =>
  api.post(`/members/${id}/pt-sessions`, data);

// ── Package Exceptions ────────────────────────────────────────────────────────
export const getPackageExceptions         = (params) => api.get('/package-exceptions', { params });
export const getMemberPendingException    = (memberId) =>
  api.get(`/package-exceptions/member/${memberId}`, { skipGlobalError: true });
export const createPackageException       = (data) => api.post('/package-exceptions', data);
export const updatePackageExceptionStatus = (id, status, reviewNote) =>
  api.put(`/package-exceptions/${id}/status`, { status, reviewNote });

// ── Accounting / Contracts ────────────────────────────────────────────────────
export const getContracts = (params) => api.get('/accounting/contracts', { params });

// ── Owner Excel exports ───────────────────────────────────────────────────────
export const listExportResources = () => api.get('/exports');
export const exportResource = (resource, params = {}) =>
  api.get(`/exports/${encodeURIComponent(resource)}`, {
    params,
    responseType: 'blob',
    timeout: 120000,
  });

// ── Sales Requests ────────────────────────────────────────────────────────────
export const getRequests         = (params, config = {}) =>
  api.get('/requests', { params, ...config });
export const createRequest       = (memberId)   =>
  api.post('/requests', { memberId: String(memberId) });
export const updateRequestStatus = (id, status) =>
  api.put(`/requests/${id}/status`, { status });

// ── Owner ─────────────────────────────────────────────────────────────────────
export const changeUserRole = (id, new_role) =>
  api.patch(`/users/changerole/${id}/${encodeURIComponent(new_role)}`);
export const getAllUsers = () => api.get('/users/receptionists');
export const refundMember = (id, refund_amount, reason) =>
  api.post(`/members/${id}/refund`, { memberID: id, refund_amount, reason });
export const cancelMemberPackage = (id, reason) =>
  api.post(`/members/${id}/cancel-package`, { memberID: id, reason });
export const transferMemberPackage = (id, payload) =>
  api.post(`/members/${id}/transfer-package`, payload);
export const updatePackageTransferFee = (packageTransferFee) =>
  api.patch('/tenant/package-transfer-fee', { packageTransferFee });
export const refundPTSessions = (id, refund_amount, reason) =>
  api.post(`/members/${id}/refund_pt`, { memberID: id, refund_amount, reason });

// ── Multi-Tenant SaaS ─────────────────────────────────────────────────────────
export const getTenantMe = () => api.get('/tenant/me', {
  params: { _: Date.now() },
  // Boot/branding fetch — never open System Error beside a successful login toast.
  skipGlobalError: true,
});
export const updateTenantMe = (data) => api.patch('/tenant/me', data);
export const getMemberAppSettings = () => api.get('/tenant/me/member-app');
// App inbox: orders, bookings and requests members sent from the member app
export const getAppInboxSummary = (config) => api.get('/app-inbox/summary', config);
export const getAppOrders = (params) => api.get('/app-inbox/orders', { params });
export const cancelAppOrder = (id, note) => api.post(`/app-inbox/orders/${id}/cancel`, { note });
// InstaPay: the member's transfer screenshot (image blob), then approve / reject it.
export const getAppOrderProof = (id) => api.get(`/app-inbox/orders/${id}/proof`, { responseType: 'blob' });
export const verifyAppOrder = (id, data) => api.post(`/app-inbox/orders/${id}/verify`, data);
export const refundAppOrder = (id, reason) => api.post(`/app-inbox/orders/${id}/refund`, { reason });
export const getAppBookings = (params) => api.get('/app-inbox/bookings', { params });
export const cancelAppBooking = (id) => api.post(`/app-inbox/bookings/${id}/cancel`);
export const getAppRequests = (params) => api.get('/app-inbox/requests', { params });
export const reviewAppRequest = (id, data) => api.post(`/app-inbox/requests/${id}/review`, data);
// App notifications: staff-written push notifications to member app phones
export const getAppNotificationOverview = () => api.get('/app-notifications/overview');
export const getAppNotifications = (params) => api.get('/app-notifications', { params });
// Answers at once with the send in "sending"; poll getAppNotification for the numbers.
export const sendAppNotification = (data) => api.post('/app-notifications', data);
export const getAppNotification = (id) => api.get(`/app-notifications/${id}`, { skipGlobalError: true });
export const updateMemberAppSettings = (data) => api.patch('/tenant/me/member-app', data);
export const testMemberAppOnline = () => api.post('/tenant/me/member-app/online/test');
export const getTenantOnboarding = () => api.get('/tenant/onboarding');

// ── Contract signatures ───────────────────────────────────────────────────────
export const getContractSignature = (memberId, subscriptionId) =>
  api.get(`/members/${memberId}/subscriptions/${subscriptionId}/signature`);
export const signMemberContract = (memberId, subscriptionId, data) =>
  api.post(`/members/${memberId}/subscriptions/${subscriptionId}/signature`, data);
export const uploadTenantLogo = (formData) =>
  api.post('/tenant/me/logo', formData);

// ── Locations / branches ──────────────────────────────────────────────────────
export const listLocations = () => api.get('/locations', { skipGlobalError: true });
export const createLocation = (data) => api.post('/locations', data);
export const updateLocation = (id, data) => api.patch(`/locations/${id}`, data);
export const deleteLocation = (id) => api.delete(`/locations/${id}`);
// Check-in mode per branch: 'QR' or 'ACCESS_CARD' (Owner / General Manager).
/** checkInMode: 'QR' | 'ACCESS_CARD', or 'DEFAULT' to follow the gym default. */
export const updateLocationCheckInMode = (id, checkInMode) =>
  api.patch(`/locations/${id}/checkin-mode`, { checkInMode });
export const updateDefaultCheckInMode = (defaultCheckInMode) =>
  api.patch('/locations/checkin-mode/default', { defaultCheckInMode });
// Live headcount per branch + busy number / peak hours (patch: Owner / General Manager).
export const getLocationOccupancy = ({ fresh = false } = {}) =>
  api.get('/locations/occupancy', { params: fresh ? { fresh: 1 } : {}, skipGlobalError: true });
export const updateLocationOccupancy = (id, occupancy) => api.patch(`/locations/${id}/occupancy`, occupancy);

// ── Physical access cards ─────────────────────────────────────────────────────
export const listAccessCards = (memberId) => api.get(`/members/${memberId}/access-cards`);
export const issueAccessCard = (memberId, data = {}) => api.post(`/members/${memberId}/access-cards`, data);
export const revokeAccessCard = (memberId, cardId, reason = '') =>
  api.post(`/members/${memberId}/access-cards/${cardId}/revoke`, { reason });
// A reader tap at a branch in ACCESS_CARD mode. 201 recorded, 202 waiting for a choice, 422 failed.
export const cardCheckIn = (code, locationId) =>
  api.post('/members/card-checkin', { code, locationId }, { skipGlobalError: true });
export const listCardEntries = (locationId, params = {}) =>
  api.get('/members/card-checkin/entries', { params: { locationId, ...params }, skipGlobalError: true });
export const resolveCardEntry = (entryId, key) =>
  api.post(`/members/card-checkin/${entryId}/resolve`, { key }, { skipGlobalError: true });
export const cancelCardEntry = (entryId) => api.post(`/members/card-checkin/${entryId}/cancel`);

// ── Facility maintenance ──────────────────────────────────────────────────────
export const getMaintenanceBoard = (params = {}) => api.get('/maintenance/board', { params });
export const getMaintenanceItems = (params = {}) => api.get('/maintenance/items', { params });
export const createMaintenanceItems = (data) => api.post('/maintenance/items', data);
export const updateMaintenanceItem = (id, data) => api.patch(`/maintenance/items/${id}`, data);
export const deleteMaintenanceItem = (id) => api.delete(`/maintenance/items/${id}`);
export const copyMaintenanceItem = (id, data) => api.post(`/maintenance/items/${id}/copy`, data);
export const completeMaintenanceItem = (id, data = {}) => api.post(`/maintenance/items/${id}/complete`, data);
export const getMaintenanceHistory = (id, params = {}) =>
  api.get(`/maintenance/items/${id}/history`, { params });

// ── Multi-Tenant Billing ──────────────────────────────────────────────────────
export const getBillingPrices = () => api.get('/tenant/billing/prices');

// ── Feature trial requests ────────────────────────────────────────────────────
export const getMyFeatureTrials = () => api.get('/feature-trials/mine');
export const createFeatureTrialRequest = (data) => api.post('/feature-trials', data);
export const cancelFeatureTrialRequest = (id) => api.post(`/feature-trials/${id}/cancel`);

// ── Tasks: Two Player Types (Assigning & Assigned) ──────────────────────────
// Player Type 1: Assigning (Sales Manager, Head Coach, Owner, General Manager)
export const getAssigningCreatedTasks = (params) => api.get('/tasks/assigning/created', { params });
export const getAssigningOverview     = (params) => api.get('/tasks/assigning/overview', { params });
export const getCreatedTasks          = (params) => api.get('/tasks/assigning/created', { params });

// Player Type 2: Assigned (Regular Sales, Coach)
export const getAssignedActiveTasks   = (params) => api.get('/tasks/assigned/active', { params });
export const getAssignedTasks         = (params) => api.get('/tasks/assigned/active', { params });
export const getAssignedTaskHistory   = (params) => api.get('/tasks/assigned/history', { params });
export const completeMemberTask       = (taskId, memberId, data) =>
  api.patch(`/tasks/assigned/${taskId}/members/${memberId}/complete`, data);

// Grant-based assigners → Owner/GM approval queue
export const getTaskAssignmentRequests = (params) =>
  api.get('/tasks/assignment-requests', { params });
export const acceptTaskAssignmentRequest = (id) =>
  api.post(`/tasks/assignment-requests/${id}/accept`);
export const rejectTaskAssignmentRequest = (id, data = {}) =>
  api.post(`/tasks/assignment-requests/${id}/reject`, data);

// -- Retail, inventory and bar POS ---------------------------------------------
export const getRetailCatalog = (params = {}) => api.get('/retail/catalog', { params });
export const getRetailVendors = (params = {}) => api.get('/retail/vendors', { params });
export const createRetailVendor = (data) => api.post('/retail/vendors', data);
export const updateRetailVendor = (id, data) => api.patch(`/retail/vendors/${id}`, data);
export const deleteRetailVendor = (id) => api.delete(`/retail/vendors/${id}`);
export const getRetailCategories = (params = {}) => api.get('/retail/categories', { params });
export const createRetailCategory = (data) => api.post('/retail/categories', data);
export const updateRetailCategory = (id, data) => api.patch(`/retail/categories/${id}`, data);
export const getRetailProducts = (params = {}) => api.get('/retail/products', { params });
export const createRetailProduct = (data) => api.post('/retail/products', data);
export const updateRetailProduct = (id, data) => api.patch(`/retail/products/${id}`, data);
export const deleteRetailProduct = (id) => api.delete(`/retail/products/${id}`);
export const changeRetailStock = (id, data) => api.post(`/retail/products/${id}/stock`, data);
export const getRetailStockMovements = (id) => api.get(`/retail/products/${id}/movements`);
export const createRetailSale = (data, { idempotencyKey } = {}) =>
  api.post('/retail/sales', data, idempotencyConfig(idempotencyKey));
export const getRetailSales = (params = {}) => api.get('/retail/sales', { params });
export const refundRetailSale = (id, data = {}) => api.post(`/retail/sales/${id}/refund`, data);
export const getRetailSummary = (params = {}) => api.get('/retail/reports/summary', { params });
export const getRetailPayouts = (params = {}) => api.get('/retail/payouts', { params });
export const createRetailPayout = (data) => api.post('/retail/payouts', data);
export const settleRetailPayout = (id) => api.post(`/retail/payouts/${id}/settle`);
export const deleteRetailPayout = (id) => api.delete(`/retail/payouts/${id}`);

// ── Food database (coaching nutrition plans) ─────────────────────────────────
// The Food Database page shows its own errors (including the 409 "already exists" prompt), so these skip the
// global error modal.
const FOOD_REQ = { skipGlobalError: true };
export const searchFoods = (params, config = {}) => api.get('/foods/search', { params, ...FOOD_REQ, ...config });
export const getFood = (kind, id) => api.get(`/foods/${kind}/${id}`, FOOD_REQ);
export const getCustomFoods = (params) => api.get('/foods/custom', { params, ...FOOD_REQ });
export const createCustomFood = (data, { force = false } = {}) =>
  api.post('/foods/custom', data, { params: force ? { force: 'true' } : undefined, ...FOOD_REQ });
export const updateCustomFood = (id, data) => api.patch(`/foods/custom/${id}`, data, FOOD_REQ);
export const archiveCustomFood = (id) => api.delete(`/foods/custom/${id}`, FOOD_REQ);

// ── Exercise library (coaching workout plans) ───────────────────────────────
const EXERCISE_REQ = { skipGlobalError: true };
export const searchExercises = (params, config = {}) => api.get('/exercises/search', { params, ...EXERCISE_REQ, ...config });
export const getExercise = (kind, id) => api.get(`/exercises/${kind}/${id}`, EXERCISE_REQ);
export const getCustomExercises = (params) => api.get('/exercises/custom', { params, ...EXERCISE_REQ });
export const getExerciseDevices = () => api.get('/exercises/devices', EXERCISE_REQ);
export const createCustomExercise = (data, { force = false } = {}) =>
  api.post('/exercises/custom', data, { params: force ? { force: 'true' } : undefined, ...EXERCISE_REQ });
export const updateCustomExercise = (id, data) => api.patch(`/exercises/custom/${id}`, data, EXERCISE_REQ);
export const archiveCustomExercise = (id) => api.delete(`/exercises/custom/${id}`, EXERCISE_REQ);
export const setExerciseDevices = (kind, id, equipmentIds) => api.put(`/exercises/${kind}/${id}/devices`, { equipmentIds }, EXERCISE_REQ);
export const getExerciseEquipment = () => api.get('/exercises/equipment', EXERCISE_REQ);
export const uploadExerciseImage = (id, file, position = 'demo') => {
  const body = new FormData();
  body.append('image', file);
  body.append('position', position);
  return api.post(`/exercises/custom/${id}/images`, body, { ...EXERCISE_REQ, headers: { 'Content-Type': 'multipart/form-data' } });
};
export const deleteExerciseImage = (id, file) => api.delete(`/exercises/custom/${id}/images/${encodeURIComponent(file)}`, EXERCISE_REQ);
/** One of the gym's own exercise pictures, as a blob (it needs the signed-in session). `path` is the API path. */
export const fetchExerciseImageBlob = (path) => api.get(path.replace(/^\/api(?=\/)/, ''), { ...EXERCISE_REQ, responseType: 'blob' });
