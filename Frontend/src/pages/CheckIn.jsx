import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { format, isSameDay, startOfDay } from 'date-fns';
import usePageTitle from '../hooks/usePageTitle';
import Layout from '../components/Layout';
import { Badge, Avatar, Spinner, Pagination, CardListSkeleton, MenuSelect, Btn } from '../components/ui';
import DateRangePicker from '../components/DateRangePicker';
import { formatSystemId } from '../lib/systemId';
import { packageDurationLabel } from '../lib/packageDuration';
import { checkInByBarcode, checkInMember, getMemberProfile, getTodayCheckIns, searchMembersQuick, getAppInboxSummary, cardCheckIn } from '../api/endpoints';
import useSubmitKey from '../hooks/useSubmitKey';
import CardTapsPanel from '../components/CardTapsPanel';
import CheckInModeSwitch from '../components/CheckInModeSwitch';
import { canEditCheckInMode } from '../lib/checkInMode';
import { subscribeLiveEvents } from '../api/live';
import QrCheckInCamera from '../components/QrCheckInCamera';
import CheckInTypeModal from '../components/CheckInTypeModal';
import SessionPickerModal from '../components/SessionPickerModal';
import MemberDetailColumnsModal from '../components/MemberDetailColumnsModal';
import MemberVisitsTable from '../components/MemberVisitsTable';
import { isCheckInTypeRequired } from '../lib/checkInType';
import CheckInScanner from '../components/CheckInScanner';
import MemberRestrictionControls from '../components/MemberRestrictionControls';
import { parseScannedIdentifier, isPhoneLikeInput } from '../lib/scannerParser';
import useHardwareScanner from '../hooks/useHardwareScanner';
import useLocationEffect from '../hooks/useLocationEffect';
import { useLocationScope, ALL_LOCATIONS } from '../context/LocationContext';
import { useAuth } from '../context/AuthContext';
import { useTenant } from '../context/TenantContext';
import { hasAccess } from '../lib/access';
import {
  MEMBER_DETAIL_COLUMNS_ACCESS,
  loadOptionalVisitColumns,
  saveOptionalVisitColumns,
} from '../lib/memberDetailColumns';
import { playCheckInSound } from '../lib/audioFeedback';
import { useI18n } from '../i18n/useI18n';
import { memberStatusBadge, isMemberSuspended, checkInRestrictionMessage } from '../lib/memberRestriction';
import { useFormat } from '../i18n/useFormat';
import { tr } from '../i18n/translate';
import { memberLookupId } from '../lib/memberLookupId';

const DATE_KEY = 'yyyy-MM-dd';

function defaultCheckInRange() {
  const today = startOfDay(new Date());
  return { from: today, to: today };
}
import {
  AlertTriangle,
  Ban,
  Bell,
  Camera,
  Check,
  CheckCircle2,
  Dumbbell,
  MapPin,
  Package,
  Phone,
  Columns3,
  RefreshCw,
  Search,
  Snowflake,
  Smartphone,
  Ticket,
  User,
  XCircle,
} from 'lucide-react';

const CHECKIN_DESK_KEY = 'ff_checkin_location_id';

const MEMBER_STATUS_LABELS = {
  active: tr('Active'),
  frozen: tr('Frozen'),
  expired: tr('Expired'),
  guest: tr('Guest'),
  blocked: tr('Blocked'),
};

/** Translates a raw member status for display; unknown values pass through. */
function statusText(t, status) {
  const label = MEMBER_STATUS_LABELS[String(status || '').toLowerCase()];
  return label ? t(label) : status;
}

// ── small stat pill ───────────────────────────────────────────────────────────
function StatPill({ label, value, color = 'var(--t1)' }) {
  return (
    <div style={{ textAlign: 'center', flex: 1, minWidth: 0 }}>
      <div style={{ fontSize: 15, fontWeight: 800, color, lineHeight: 1 }}>{value}</div>
      <div style={{ fontSize: 9, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.4px', color: 'var(--t4)', marginTop: 3 }}>{label}</div>
    </div>
  );
}

function isHardwareScan(burst) {
  if (!burst || burst.count < 4) return false;
  const span = burst.last - burst.start;
  const gaps = burst.count - 1;
  const average = span / gaps;
  return average < 35 && span < 300 && (performance.now() - burst.last) < 250;
}

const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 20, 50];

export default function CheckIn() {
  const { t } = useI18n();
  const { user } = useAuth();
  const { hasSessions, hasFeature } = useTenant();
  const showAppInbox = Boolean(hasFeature?.('mobile_app'));
  const [appInboxCount, setAppInboxCount] = useState(0);
  const { fmtDate: formatDateIn, fmtTime: formatTimeIn } = useFormat();
  const fmtDate = (d) => (d ? formatDateIn(d, { timeZone: 'Africa/Cairo', day: '2-digit', month: 'short', year: 'numeric' }) : '—');
  const fmtTime = (d) => (d ? formatTimeIn(d, { timeZone: 'Africa/Cairo', hour: 'numeric', minute: '2-digit', hour12: true }, 'en-US') : '—');
  usePageTitle(t('Check In'));
  const navigate  = useNavigate();
  const [searchParams] = useSearchParams();
  const inputRef  = useRef(null);
  const checkInMode = searchParams.get('mode');
  const canCustomizeColumns = hasAccess(user, MEMBER_DETAIL_COLUMNS_ACCESS);
  const {
    multiEnabled,
    locations,
    canAccessAllLocations,
    selectedLocationId,
    refreshLocations,
  } = useLocationScope();

  const needsDeskPicker = multiEnabled && (canAccessAllLocations || locations.length > 1);

  const [query,      setQuery]      = useState('');
  const [member,     setMember]     = useState(null);
  const [phoneMatches, setPhoneMatches] = useState(null); // members found by phone, when more than one
  const [searching,  setSearching]  = useState(false);
  const [checking,   setChecking]   = useState(false);
  const [result,     setResult]     = useState(null); // {ok, msg}
  const [history,    setHistory]    = useState([]);
  const [histLoad,   setHistLoad]   = useState(true);
  const [alertPopup, setAlertPopup] = useState(null);
  const [live,       setLive]       = useState('connecting');
  const [freshIds,   setFreshIds]   = useState(() => new Set());
  const [cameraOpen, setCameraOpen] = useState(false);
  const [activeTab,  setActiveTab]  = useState(() => (
    checkInMode === 'lookup' || checkInMode === 'scanner' ? checkInMode : 'lookup'
  ));
  const [lastScannedResult, setLastScannedResult] = useState(null);
  // Set when a member has more than one active choice (packages / PT) and the desk must ask which.
  const [typePrompt, setTypePrompt] = useState(null);
  const [sessionPrompt, setSessionPrompt] = useState(null);
  const [deskLocationId, setDeskLocationId] = useState(() => {
    try {
      return localStorage.getItem(CHECKIN_DESK_KEY) || '';
    } catch {
      return '';
    }
  });

  // Pagination for activity board
  const [pageSize, setPageSize] = useState(() => {
    try {
      const saved = parseInt(localStorage.getItem('checkin_activity_page_size'), 10);
      return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_PAGE_SIZE;
    } catch {
      return DEFAULT_PAGE_SIZE;
    }
  });
  const [page, setPage] = useState(1);
  const [range, setRange] = useState(defaultCheckInRange);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [visibleColumnKeys, setVisibleColumnKeys] = useState(() => loadOptionalVisitColumns());

  const handleVisibleColumns = useCallback((keys) => {
    setVisibleColumnKeys(saveOptionalVisitColumns(keys));
  }, []);

  const historyRef = useRef([]);
  const queryRef   = useRef('');
  const burstRef   = useRef({ count: 0, start: 0, last: 0 });
  const memberRef  = useRef(null);
  const seenRef    = useRef(new Set());
  const readyRef   = useRef(false);
  const liveRef    = useRef('connecting');
  const rangeRef   = useRef(range);

  const fromKey = format(range.from, DATE_KEY);
  const toKey = format(range.to || range.from, DATE_KEY);
  const viewingToday = isSameDay(range.from, startOfDay(new Date()))
    && isSameDay(range.to || range.from, startOfDay(new Date()));

  useEffect(() => { rangeRef.current = range; }, [range]);
  useEffect(() => { setPage(1); }, [fromKey, toKey]);

  // Resolve / persist which desk branch stamps each check-in
  useEffect(() => {
    if (!multiEnabled || !locations.length) return;

    const allowed = new Set(locations.map((loc) => String(loc._id)));
    const navbarOne =
      selectedLocationId && selectedLocationId !== ALL_LOCATIONS
        ? String(selectedLocationId)
        : '';

    let next = deskLocationId && allowed.has(String(deskLocationId))
      ? String(deskLocationId)
      : '';
    if (!next && navbarOne && allowed.has(navbarOne)) next = navbarOne;
    if (!next) next = String(locations[0]._id);

    if (next !== deskLocationId) {
      setDeskLocationId(next);
      try { localStorage.setItem(CHECKIN_DESK_KEY, next); } catch { /* ignore */ }
    }
  }, [multiEnabled, locations, selectedLocationId, deskLocationId]);

  const setDeskBranch = useCallback((id) => {
    const next = String(id || '');
    setDeskLocationId(next);
    try { localStorage.setItem(CHECKIN_DESK_KEY, next); } catch { /* ignore */ }
  }, []);

  const checkInPayload = useCallback(() => {
    if (!multiEnabled) return {};
    const id = deskLocationId
      || (selectedLocationId !== ALL_LOCATIONS ? selectedLocationId : '')
      || (locations[0] && String(locations[0]._id))
      || '';
    return id ? { locationId: id } : {};
  }, [multiEnabled, deskLocationId, selectedLocationId, locations]);

  // The branch this desk checks in at decides QR vs access-card check-in.
  const modeBranch = useMemo(() => {
    const id = checkInPayload().locationId || (locations[0] && String(locations[0]._id)) || '';
    return locations.find((loc) => String(loc._id) === String(id)) || null;
  }, [checkInPayload, locations]);
  const cardMode = modeBranch?.checkInMode === 'ACCESS_CARD';
  const canSwitchMode = canEditCheckInMode(user) && Boolean(modeBranch);

  /** A card number from the reader (or typed): record the tap at this branch. */
  const handleCardTap = useCallback(async (code) => {
    if (!modeBranch?._id) return;
    try {
      const res = await cardCheckIn(code, modeBranch._id);
      const data = res.data || {};
      const name = data.entry?.member?.name || '';
      if (data.outcome === 'RECORDED') {
        toast.success(name ? t('{name} checked in', { name }) : t('Check-in recorded'));
        playCheckInSound('success');
      } else {
        toast(name
          ? t('{name} has more than one option. Waiting for their choice.', { name })
          : t('Waiting for the member to choose.'));
      }
    } catch (err) {
      const msg = err.response?.data?.message || t('Card check-in failed');
      toast.error(msg);
      playCheckInSound('error');
    }
  }, [modeBranch, t]);
  const cardTapRef = useRef(null);
  useEffect(() => { cardTapRef.current = cardMode ? handleCardTap : null; }, [cardMode, handleCardTap]);

  const deskLocationName = useMemo(() => {
    if (!deskLocationId) return '';
    return locations.find((loc) => String(loc._id) === String(deskLocationId))?.name || '';
  }, [locations, deskLocationId]);

  const totalPages = Math.max(1, Math.ceil(history.length / pageSize));
  const paginatedHistory = useMemo(() => {
    const start = (page - 1) * pageSize;
    return history.slice(start, start + pageSize);
  }, [history, page, pageSize]);

  useEffect(() => {
    if (page > totalPages) setPage(1);
  }, [totalPages, page]);

  useEffect(() => {
    if (checkInMode !== 'scanner' && checkInMode !== 'lookup') return undefined;
    const frame = requestAnimationFrame(() => setActiveTab(checkInMode));
    return () => cancelAnimationFrame(frame);
  }, [checkInMode]);

  const handlePageSizeChange = (newSize) => {
    const valid = Math.max(1, Math.min(500, parseInt(newSize, 10) || DEFAULT_PAGE_SIZE));
    setPageSize(valid);
    setPage(1);
    try {
      localStorage.setItem('checkin_activity_page_size', String(valid));
    } catch {
      // ignore
    }
  };

  const announce = useCallback((key, message, icon) => {
    if (!key || !message || seenRef.current.has(key)) return;
    seenRef.current.add(key);
    toast(message, { icon: icon ?? <Bell size={16} /> });
  }, []);

  const applyHistory = useCallback((next, { notify }) => {
    const prev = historyRef.current;
    if (notify && readyRef.current) {
      const prevByMember = new Map();
      prev.forEach((entry) => {
        const id = String(entry.member?.systemId ?? '');
        if (!prevByMember.has(id)) prevByMember.set(id, entry);
      });
      const known = new Set(prev.map((entry) => String(entry._id)));
      const arrived = [];
      next.forEach((entry) => {
        const id = String(entry._id);
        const systemId = String(entry.member?.systemId ?? '');
        if (!known.has(id)) {
          announce(`in:${id}`, t('{name} checked in', { name: entry.member?.name || t('A member') }), <CheckCircle2 size={16} />);
          arrived.push(id);
          return;
        }
        const before = prevByMember.get(systemId);
        if (!before) return;
        if (before.member?.status !== entry.member?.status) {
          announce(
            `status:${systemId}:${entry.member?.status}`,
            t('{name} is now {status}', { name: entry.member?.name || t('A member'), status: statusText(t, entry.member?.status) }),
            <RefreshCw size={16} />,
          );
        }
        const beforePkg = before.member?.package?.name || '';
        const nextPkg = entry.member?.package?.name || '';
        if (beforePkg !== nextPkg) {
          announce(
            `pkg:${systemId}:${nextPkg}`,
            t("{name}'s package is now {package}", { name: entry.member?.name || t('A member'), package: nextPkg || t('none') }),
            <Package size={16} />,
          );
        }
      });
      if (arrived.length) {
        setFreshIds(new Set(arrived));
        setTimeout(() => setFreshIds((cur) => (cur.size ? new Set() : cur)), 6000);
      }
    }
    // Live events and the fallback poll refetch the board often. Keep the old
    // array when nothing changed so the whole page does not re-render.
    if (prev !== next && JSON.stringify(prev) === JSON.stringify(next)) return;
    historyRef.current = next;
    setHistory(next);
  }, [announce, t]);

  const refreshBoard = useCallback(async ({ notify = false, memberId = null } = {}) => {
    let next = null;
    const prev = historyRef.current;
    const rangeKey = (current) => `${format(current.from, DATE_KEY)}|${format(current.to || current.from, DATE_KEY)}`;
    try {
      const current = rangeRef.current;
      const requested = rangeKey(current);
      const from = format(current.from, DATE_KEY);
      const to = format(current.to || current.from, DATE_KEY);
      const r = await getTodayCheckIns({ from, to });
      // This endpoint can take seconds: drop the answer if the range moved on.
      if (rangeKey(rangeRef.current) !== requested) return;
      next = r.data.checkIns ?? [];
      applyHistory(next, { notify });
    } catch { /* keep the list already on screen */ }

    const openId = memberRef.current?.systemId;
    const targeted = memberId && String(memberId) === String(openId);
    const rowChanged = next && openId && next.some((entry) => {
      if (String(entry.member?.systemId) !== String(openId)) return false;
      const before = prev.find((item) => String(item.member?.systemId) === String(openId));
      if (!before) return true;
      return before.member?.status !== entry.member?.status
        || (before.member?.package?.name || '') !== (entry.member?.package?.name || '');
    });
    if (!openId || (!targeted && !rowChanged)) return;
    try {
      const profile = await getMemberProfile(openId);
      if (String(memberRef.current?.systemId) === String(openId)) {
        setMember(profile.data.member);
      }
    } catch { /* the card stays as it was */ }
  }, [applyHistory]);

  const loadSeqRef = useRef(0);
  const loadHistory = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setHistLoad(true);
    try { await refreshBoard({ notify: false }); }
    finally {
      // Only the latest range load clears the spinner.
      if (seq === loadSeqRef.current) {
        readyRef.current = true;
        setHistLoad(false);
      }
    }
  }, [refreshBoard, fromKey, toKey]);

  useLocationEffect(() => { loadHistory(); }, [loadHistory]);
  useEffect(() => { memberRef.current = member; }, [member]);

  const refreshAppInbox = useCallback(() => {
    if (!showAppInbox) return;
    getAppInboxSummary({ skipGlobalError: true })
      .then((res) => {
        const d = res.data || {};
        setAppInboxCount((d.packageOrders || 0) + (d.dropInOrders || 0) + (d.requests || 0));
      })
      .catch(() => {});
  }, [showAppInbox]);

  useEffect(() => { refreshAppInbox(); }, [refreshAppInbox]);

  useEffect(() => {
    const stop = subscribeLiveEvents((event) => {
      if (!event || event.type === 'ready') return;
      if (event.type === 'waitlist-manual-no-package') {
        // A walk-in added to a class waitlist got a held spot but has no package: call them.
        announce(`waitlist:${event.entryId}`, t('{name} has a held spot but no active package. Contact them before the hold ends.', { name: event.memberName || t('A member') }), <AlertTriangle size={16} />);
        return;
      }
      if (event.type === 'waitlist-joined') return;
      if (typeof event.type === 'string' && event.type.startsWith('app-')) {
        // Something new from the member app: refresh the inbox badge only.
        refreshAppInbox();
        announce(`app:${event.id}`, event.message, <Smartphone size={16} />);
        return;
      }
      if (event.type === 'check-in' && event.checkInId) {
        announce(`in:${event.checkInId}`, event.message, <CheckCircle2 size={16} />);
      } else if (event.type === 'member') {
        announce(
          `status:${event.systemId}:${event.status}:${event.packageName || ''}`,
          event.message,
          <RefreshCw size={16} />,
        );
      } else if (event.type === 'package') {
        announce(`catalog:${event.packageId}:${event.packageName}`, event.message, <Package size={16} />);
      }
      refreshBoard({
        notify: false,
        memberId: event.systemId || null,
      });
    }, (status) => {
      const prev = liveRef.current;
      liveRef.current = status;
      setLive(status);
      if (status === 'live' && prev === 'reconnecting') {
        refreshBoard({ notify: false });
      }
    });
    const poll = setInterval(() => {
      if (liveRef.current === 'live' || document.hidden) return;
      refreshBoard({ notify: true });
    }, 4000);
    return () => { stop(); clearInterval(poll); };
  }, [announce, refreshBoard, t]);

  const showMemberAlerts = (profileMember) => {
    const alerts = (profileMember?.alert || []).filter(a => a?.active);
    if (alerts.length) { setAlertPopup(alerts.map(a => a.text)); setTimeout(() => setAlertPopup(null), 5000); }
  };

  const overrideScanRef = useRef(null);
  // One key per check-in try: a resend after a timeout (same member) does not burn a second session.
  const checkInKey = useSubmitKey();
  const scanInFlightRef = useRef(null);
  const submitScan = useCallback(async (identifier, type, extra = {}) => {
    // The same card scanned again while its check-in is still on the way: ignore the repeat.
    if (scanInFlightRef.current === identifier) return;
    scanInFlightRef.current = identifier;
    setSearching(true);
    setMember(null);
    setResult(null);
    queryRef.current = identifier;
    setQuery(identifier);
    try {
      if (needsDeskPicker && !checkInPayload().locationId) {
        toast.error(t('Select which branch this check-in is for'));
        setSearching(false);
        return;
      }
      const body = type
        ? { ...checkInPayload(), type, ...extra }
        : { ...checkInPayload(), ...extra };
      const r = await checkInByBarcode(identifier, body, { idempotencyKey: checkInKey.key(`scan:${identifier}`) });
      checkInKey.settle();
      const okMsg = r.data.duplicate
        ? t('Already checked in a moment ago. No second visit was recorded.')
        : (r.data.message || t('Check-in recorded'));
      setResult({ ok: true, msg: okMsg });
      toast.success(okMsg);
      playCheckInSound('success');

      let profileData = null;
      try {
        const profile = await getMemberProfile(identifier);
        profileData = profile.data.member;
        setMember(profileData);
        showMemberAlerts(profileData);
        refreshBoard({ notify: false, memberId: profileData?.systemId });
      } catch { /* the result message already says why */ }

      setLastScannedResult({
        ok: true,
        identifier,
        name: profileData?.name || r.data.memberName || identifier,
        status: profileData?.status || r.data.status,
        systemId: profileData?.systemId || r.data.systemId,
        memberId: profileData?.memberId || r.data.memberId,
        msg: okMsg,
        time: new Date(),
      });
    } catch (err) {
      checkInKey.settle(err);
      if (isCheckInTypeRequired(err)) {
        // Nothing was recorded yet. Ask the member what they are attending, then send the answer.
        setTypePrompt({ source: 'scan', identifier, data: err.response.data });
        return;
      }
      if (err.response?.data?.code === 'SESSION_ID_REQUIRED') {
        const sessionPackages = err.response.data?.sessionPackages || [];
        const allowedSessionIds = [...new Set(sessionPackages.flatMap((pkg) => pkg.opensSessionIds || []).map(String))];
        setSessionPrompt({ source: 'scan', identifier, allowedSessionIds, data: err.response.data });
        return;
      }
      if (err.response?.data?.code === 'CHECKIN_MODE_ACCESS_CARD' && !extra.override) {
        // Access-card branch: the member should tap their card; staff may still check them in.
        if (window.confirm(t('This branch uses access cards. Check this member in anyway?'))) {
          setTimeout(() => overrideScanRef.current?.(identifier, type, { ...extra, override: true }), 0);
          return;
        }
      }
      const msg = err.normalized?.message || err.response?.data?.message || t('Check-in failed.');
      setResult({ ok: false, msg });
      toast.error(msg);
      playCheckInSound('error');
      setLastScannedResult({
        ok: false,
        identifier,
        msg,
        time: new Date(),
      });
    }
    finally {
      scanInFlightRef.current = null;
      setSearching(false);
      queryRef.current = '';
      burstRef.current = { count: 0, start: 0, last: 0 };
      setQuery('');
      if (activeTab === 'lookup') {
        inputRef.current?.focus();
      }
    }
  }, [activeTab, refreshBoard, needsDeskPicker, checkInPayload, t, checkInKey]);
  useEffect(() => { overrideScanRef.current = submitScan; }, [submitScan]);

  const recordScan = useCallback(async (raw, sourceRaw, mode = 'auto') => {
    const identifier = parseScannedIdentifier(raw, mode);
    if (!identifier) return;
    await submitScan(identifier);
  }, [submitScan]);

  // Global hardware scanner listener: automatically detects scans from any USB / Bluetooth barcode & QR scanner
  useHardwareScanner({
    onScan: (scannedCode) => {
      // At an access-card branch the reader types the card number like a scanner.
      if (cardTapRef.current) {
        cardTapRef.current(String(scannedCode || '').trim());
        return;
      }
      recordScan(scannedCode, scannedCode, 'auto');
    },
    enabled: true,
  });

  const handleSearch = async (e) => {
    e.preventDefault();
    const raw = (queryRef.current || query).trim();
    if (!raw) return;
    const identifier = parseScannedIdentifier(raw, 'auto');
    if (isHardwareScan(burstRef.current) || /^(?:FF\d+|[SM]\d+)$/i.test(raw)) {
      await recordScan(identifier);
      return;
    }
    setSearching(true); setMember(null); setResult(null); setPhoneMatches(null);
    try {
      if (isPhoneLikeInput(raw)) {
        const r = await searchMembersQuick(raw);
        const found = r.data?.members || [];
        if (found.length === 0) {
          toast.error(t('No member found with this phone number.'));
          return;
        }
        if (found.length > 1) {
          setPhoneMatches(found);
          return;
        }
        await openMember(`S${found[0].systemId}`);
        return;
      }
      await openMember(identifier);
    } catch (err) {
      const msg = err.normalized?.message || err.response?.data?.message || t('Member not found.');
      toast.error(msg);
    }
    finally { setSearching(false); }
  };

  const openMember = async (identifier) => {
    const r = await getMemberProfile(identifier);
    setMember(r.data.member);
    showMemberAlerts(r.data.member);
  };

  const pickPhoneMatch = async (match) => {
    setPhoneMatches(null);
    setSearching(true);
    try {
      await openMember(`S${match.systemId}`);
    } catch (err) {
      toast.error(err.normalized?.message || err.response?.data?.message || t('Member not found.'));
    } finally {
      setSearching(false);
    }
  };

  const noteScanKey = (e) => {
    if (!e.key || e.key.length !== 1) return;
    const now = performance.now();
    const burst = burstRef.current;
    if (!burst.start || now - burst.last > 45) {
      burstRef.current = { count: 1, start: now, last: now };
    } else {
      burstRef.current = { count: burst.count + 1, start: burst.start, last: now };
    }
  };

  const nowForSub = new Date();
  const coveringSubs = (member?.subscriptions || []).filter((s) => {
    if (!s?.startDate || !s?.endDate) return false;
    if (Number(s.refundAmount) > 0 || s.refunded || s.cancelled) return false;
    if (s.subscriptionStatus === 'cancelled' || s.subscriptionStatus === 'completed') return false;
    const start = new Date(s.startDate);
    const end = new Date(s.endDate);
    if (!(start <= nowForSub && end > nowForSub)) return false;
    const terms = s.packageSnapshot ?? s.package;
    if (terms?.accessType === 'sessions') {
      const limit = Math.max(0, Number(terms.sessionLimit) || 0);
      const used = Math.max(0, Number(s.sessionsUsed) || 0);
      return used < limit;
    }
    return true;
  });
  const sub         = coveringSubs.at(-1) || member?.subscriptions?.at(-1);
  const pkg         = sub?.packageSnapshot ?? sub?.package;
  const sessionLimit = pkg?.accessType === 'sessions' ? Math.max(0, Number(pkg.sessionLimit) || 0) : 0;
  const sessionsUsed = pkg?.accessType === 'sessions' ? Math.max(0, Number(sub?.sessionsUsed) || 0) : 0;
  const sessionsLeft = pkg?.accessType === 'sessions' ? Math.max(0, sessionLimit - sessionsUsed) : null;
  const expiryDays  = sub?.endDate ? Math.ceil((new Date(sub.endDate) - new Date()) / 86400000) : null;
  const isGuest     = member?.status === 'guest' || member?.isMember === false;
  const hasExpired  = member?.status === 'expired'
    || (expiryDays !== null && expiryDays < 0)
    || (pkg?.accessType === 'sessions' && sessionsLeft === 0);
  const hasPackage  = Boolean(pkg);
  const openGymSubs = coveringSubs.filter((sub) => {
    const terms = sub?.packageSnapshot ?? sub?.package;
    return terms?.includesOpenGym !== false;
  });
  const sessionEligible = Boolean(
    member && !member.isBlocked && !isGuest
    && coveringSubs.some((sub) => {
      const terms = sub?.packageSnapshot ?? sub?.package;
      if (terms?.opensAllSessions) return true;
      const opens = terms?.opensSessionIds || [];
      const categories = terms?.opensCategoryIds || [];
      if (!opens.length && !categories.length) return false;
      const limit = Math.max(0, Number(terms.sessionCredits) || 0);
      if (!limit) return true;
      const used = Math.max(0, Number(sub.sessionCreditsUsed) || 0);
      return used < limit;
    }),
  );
  const gymEligible = Boolean(member && !member.isBlocked && !isGuest && hasPackage && openGymSubs.length > 0 && (!hasExpired || member.status === 'frozen'));
  const ptLeft      = Math.max(0, (member?.PT_sessions || 0) - (member?.used_PT_sessions || 0));
  const ptExpiry    = member?.PT_sessions_expDate ? new Date(member.PT_sessions_expDate) : null;
  const ptExpired   = Boolean(ptExpiry && ptExpiry < new Date(new Date().setHours(0, 0, 0, 0)));
  const ptEligible  = Boolean(member && !member.isBlocked && member.couch_subscription_status === 'active' && ptLeft > 0 && !ptExpired);
  // Open gym, session credits, PT — or a mix (desk is asked which).
  const canCheckIn  = gymEligible || ptEligible || sessionEligible;
  const todayLabel  = formatDateIn(new Date(), { timeZone: 'Africa/Cairo', weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });
  const rangeLabel  = viewingToday
    ? todayLabel
    : (fromKey === toKey
      ? formatDateIn(range.from, { timeZone: 'Africa/Cairo', weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' })
      : `${formatDateIn(range.from, { timeZone: 'Africa/Cairo', day: '2-digit', month: 'short', year: 'numeric' })} – ${formatDateIn(range.to || range.from, { timeZone: 'Africa/Cairo', day: '2-digit', month: 'short', year: 'numeric' })}`);
  const todayCount  = history.length;
  const activeToday = history.filter(e => String(e.member?.status).toLowerCase() === 'active' && !e.member?.isBlocked).length;

  // `type` is an activity (gym, crossfit, …), 'pt', or 'session' once chosen. Otherwise the server decides or asks.
  const handleCheckIn = async (type, extra = {}) => {
    if (checking || !member || !canCheckIn) return;
    if (needsDeskPicker && !checkInPayload().locationId) {
      toast.error(t('Select which branch this check-in is for'));
      return;
    }
    const chosen = typeof type === 'string' ? type : undefined;
    setChecking(true); setResult(null);
    try {
      const body = chosen
        ? { ...checkInPayload(), type: chosen, ...extra }
        : { ...checkInPayload(), ...extra };
      const r = await checkInMember(memberLookupId(member), body, {
        idempotencyKey: checkInKey.key(`member:${memberLookupId(member)}`),
      });
      checkInKey.settle();
      setResult({ ok: true, msg: r.data.duplicate ? t('Already checked in a moment ago. No second visit was recorded.') : r.data.message });
      const u = await getMemberProfile(memberLookupId(member));
      setMember(u.data.member);
      refreshBoard({ notify: false, memberId: member.systemId });
    } catch (err) {
      checkInKey.settle(err);
      if (isCheckInTypeRequired(err)) {
        setTypePrompt({ source: 'manual', data: err.response.data });
        return;
      }
      if (err.response?.data?.code === 'SESSION_ID_REQUIRED') {
        setSessionPrompt({ source: 'manual', data: err.response.data });
        return;
      }
      const msg = err.normalized?.message || err.response?.data?.message || t('Check-in failed.');
      setResult({ ok: false, msg });
    } finally { setChecking(false); }
  };

  const chooseCheckInType = (type) => {
    const prompt = typePrompt;
    setTypePrompt(null);
    if (!prompt) return;
    if (type === 'session') {
      const sessionPackages = prompt.data?.sessionPackages || prompt.data?.member?.sessionPackages || [];
      const allowedSessionIds = [...new Set(sessionPackages.flatMap((pkg) => pkg.opensSessionIds || []).map(String))];
      setSessionPrompt({ ...prompt, allowedSessionIds });
      return;
    }
    if (prompt.source === 'scan') submitScan(prompt.identifier, type);
    else handleCheckIn(type);
  };

  const chooseSession = (sessionId) => {
    const prompt = sessionPrompt;
    setSessionPrompt(null);
    if (!prompt) return;
    if (prompt.source === 'scan') submitScan(prompt.identifier, 'session', { sessionId });
    else handleCheckIn('session', { sessionId });
  };

  return (
    <Layout>
      <div style={{ minHeight: 'calc(100svh - 112px)', display: 'flex', flexDirection: 'column' }}>

        {/* ── Main content ─────────────────────────────────────── */}
        <div style={{ flex: 1, background: 'var(--bg)', padding: 'clamp(14px, 3vw, 24px) 0 40px' }}>
          <div style={{ maxWidth: 1600, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>

            {/* Title + controls | Scanner | Stats */}
            <div className="checkin-top">
              <div className="checkin-side" style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 4 }}>
                <div style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'stretch',
                  gap: 12,
                  width: '100%',
                  maxWidth: 280,
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div style={{
                      width: 36, height: 36, borderRadius: 10, flexShrink: 0,
                      background: 'color-mix(in srgb, var(--navy) 10%, transparent)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      <CheckCircle2 size={20} color="var(--navy)" aria-hidden />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <h1 style={{ fontSize: 18, fontWeight: 800, color: 'var(--t1)', margin: 0, letterSpacing: '-0.3px' }}>
                        {t('Check In')}
                      </h1>
                      <p style={{ fontSize: 12, color: 'var(--t4)', margin: '2px 0 0' }}>{todayLabel}</p>
                    </div>
                  </div>

                  {(canSwitchMode || cardMode) && modeBranch && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--t3)', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                        {t('Check-in mode')}
                      </span>
                      <CheckInModeSwitch
                        compact
                        location={modeBranch}
                        canEdit={canSwitchMode}
                        onChanged={() => refreshLocations?.()}
                      />
                    </div>
                  )}

                  {cardMode && modeBranch && (
                    <CardTapsPanel
                      locationId={modeBranch._id}
                      branchName={modeBranch.name}
                      onTap={handleCardTap}
                    />
                  )}

                  {(hasSessions || needsDeskPicker || showAppInbox) && (
                    <div
                      data-walkthrough="checkin-session-options"
                      style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                      padding: '12px 12px',
                      borderRadius: 12,
                      border: '1px solid var(--border)',
                      background: 'var(--card)',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
                    }}>
                      {needsDeskPicker && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <label style={{
                            display: 'flex', alignItems: 'center', gap: 6,
                            fontSize: 11, fontWeight: 700, color: 'var(--t3)',
                            textTransform: 'uppercase', letterSpacing: '0.4px',
                          }}>
                            <MapPin size={12} aria-hidden />
                            {t('Checking in at')}
                          </label>
                          <MenuSelect
                            aria-label={t('Check-in branch')}
                            value={deskLocationId}
                            onChange={(e) => setDeskBranch(e.target.value)}
                            style={{ width: '100%' }}
                            size="sm"
                          >
                            {locations.map((loc) => (
                              <option key={loc._id} value={loc._id}>{loc.name}</option>
                            ))}
                          </MenuSelect>
                          {deskLocationName && (
                            <span style={{ fontSize: 11, color: 'var(--t4)', lineHeight: 1.35 }}>
                              {t('Scans stamp')}{' '}
                              <strong style={{ color: 'var(--t2)' }}><bdi>{deskLocationName}</bdi></strong>
                            </span>
                          )}
                        </div>
                      )}

                      {hasSessions && needsDeskPicker && (
                        <div style={{ height: 1, background: 'var(--border)' }} />
                      )}

                      {hasSessions && (
                        <Btn
                          variant="outline"
                          size="sm"
                          fullWidth
                          onClick={() => navigate('/sales/drop-ins')}
                        >
                          <Ticket size={14} aria-hidden /> {t('Drop-ins')}
                        </Btn>
                      )}

                      {showAppInbox && (
                        <Btn
                          variant="outline"
                          size="sm"
                          fullWidth
                          onClick={() => navigate('/app-inbox')}
                        >
                          <Smartphone size={14} aria-hidden /> {t('App inbox')}
                          {appInboxCount > 0 && (
                            <span style={{
                              marginInlineStart: 6, minWidth: 18, padding: '0 6px', borderRadius: 999,
                              background: 'var(--navy)', color: '#fff', fontSize: 11, fontWeight: 700, lineHeight: '18px',
                            }}>{appInboxCount}</span>
                          )}
                        </Btn>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div style={{
                background: 'var(--card)', borderRadius: 16, overflow: 'hidden',
                boxShadow: '0 1px 3px rgba(0,0,0,0.06), 0 4px 16px rgba(0,0,0,0.06)',
                border: '1px solid var(--border)',
              }}>
                {/* ── Mode Tabs: Scanner vs Manual Search ───────────── */}
                <div data-walkthrough="checkin-modes" style={{
                  display: 'flex',
                  borderBottom: '1px solid var(--border)',
                  background: 'var(--bg)',
                }}>
                  <button
                    type="button"
                    onClick={() => setActiveTab('scanner')}
                    style={{
                      flex: 1,
                      padding: '13px 16px',
                      border: 'none',
                      borderBottom: activeTab === 'scanner' ? '2.5px solid var(--navy)' : '2.5px solid transparent',
                      background: activeTab === 'scanner' ? 'var(--card)' : 'transparent',
                      color: activeTab === 'scanner' ? 'var(--navy)' : 'var(--t3)',
                      fontWeight: activeTab === 'scanner' ? 800 : 600,
                      fontSize: 13,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      fontFamily: 'inherit',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <Camera size={16} aria-hidden />
                    <span>{t('Scanner')}</span>
                    <span style={{
                      fontSize: 9,
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.4px',
                      background: activeTab === 'scanner' ? 'color-mix(in srgb, var(--navy) 12%, transparent)' : 'rgba(0,0,0,0.05)',
                      color: activeTab === 'scanner' ? 'var(--navy)' : 'var(--t4)',
                      padding: '2px 6px',
                      borderRadius: 10,
                    }}>
                      {t('Camera')}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('lookup');
                      setTimeout(() => inputRef.current?.focus(), 80);
                    }}
                    style={{
                      flex: 1,
                      padding: '13px 16px',
                      border: 'none',
                      borderBottom: activeTab === 'lookup' ? '2.5px solid var(--navy)' : '2.5px solid transparent',
                      background: activeTab === 'lookup' ? 'var(--card)' : 'transparent',
                      color: activeTab === 'lookup' ? 'var(--navy)' : 'var(--t3)',
                      fontWeight: activeTab === 'lookup' ? 800 : 600,
                      fontSize: 13,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      fontFamily: 'inherit',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <Search size={16} aria-hidden />
                    <span>{t('Manual Search')}</span>
                  </button>
                </div>

                {/* ── Tab Content ──────────────────────────────────── */}
                {activeTab === 'scanner' ? (
                  <div data-walkthrough="checkin-scanner" style={{ padding: '18px 20px' }}>
                    <div style={{ marginBottom: 12 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)', marginBottom: 2 }}>
                        {t('Scanner')}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--t4)' }}>
                        {t('Opens camera to scan members and check them in (System ID or Member ID)')}
                      </div>
                    </div>
                    <CheckInScanner
                      onScan={recordScan}
                      lastScannedResult={lastScannedResult}
                      autoStart={false}
                    />
                  </div>
                ) : (
                  <div data-walkthrough="checkin-search">
                    <div style={{ padding: '16px 20px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg)' }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)', marginBottom: 2 }}>{t('Manual Lookup & USB Scanner')}</div>
                      <div style={{ fontSize: 11, color: 'var(--t4)' }}>{t('Type System ID (S100), Member ID (M100 or number), phone number, or scan with a USB scanner')}</div>
                    </div>
                    <div style={{ padding: '16px 20px' }}>
                      <form onSubmit={handleSearch}>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 160 }}>
                            <svg style={{ position: 'absolute', insetInlineStart: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--t4)', pointerEvents: 'none' }}
                              width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                              <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
                            </svg>
                            <input
                              ref={inputRef}
                              value={query}
                              onChange={e => { queryRef.current = e.target.value; setQuery(e.target.value); setMember(null); setResult(null); setPhoneMatches(null); }}
                              onKeyDown={noteScanKey}
                              placeholder={t('Scan QR/barcode or type ID or phone…')}
                              autoFocus
                              style={{
                                width: '100%', height: 44, paddingBlock: 0, paddingInlineStart: 36, paddingInlineEnd: 12, fontSize: 14,
                                border: '1.5px solid var(--border)', borderRadius: 10,
                                outline: 'none', color: 'var(--t1)', background: 'var(--bg)',
                                fontFamily: 'inherit', boxSizing: 'border-box',
                                transition: 'border-color 0.15s, box-shadow 0.15s',
                              }}
                              onFocus={e => { e.target.style.borderColor = 'var(--navy)'; e.target.style.boxShadow = '0 0 0 3px color-mix(in srgb, var(--navy) 10%, transparent)'; }}
                              onBlur={e  => { e.target.style.borderColor = 'var(--border)'; e.target.style.boxShadow = 'none'; }}
                            />
                          </div>
                          <button type="submit" disabled={searching || !query.trim()} style={{
                            padding: '0 18px', minHeight: 44, borderRadius: 10, border: 'none', fontFamily: 'inherit',
                            background: 'linear-gradient(135deg,var(--navy),var(--navy-2))', color: '#fff',
                            fontSize: 13, fontWeight: 700, cursor: searching || !query.trim() ? 'not-allowed' : 'pointer',
                            opacity: !query.trim() ? 0.6 : 1, display: 'flex', alignItems: 'center', gap: 6,
                            transition: 'opacity 0.15s',
                          }}>
                            {searching ? <Spinner size="sm" /> : <><Search size={15} aria-hidden /> {t('Search')}</>}
                          </button>
                          <button type="button" onClick={() => setActiveTab('scanner')} style={{
                            padding: '0 14px', minHeight: 44, borderRadius: 10, fontFamily: 'inherit',
                            background: 'var(--bg)', color: 'var(--t1)',
                            border: '1.5px solid var(--border)',
                            fontSize: 13, fontWeight: 700, cursor: 'pointer',
                            whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 6,
                          }}>
                            <Camera size={15} aria-hidden /> {t('Open Camera')}
                          </button>
                        </div>
                      </form>
                      {phoneMatches?.length > 1 && (
                        <div style={{ marginTop: 12, border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden' }}>
                          <div style={{ padding: '8px 12px', fontSize: 11, fontWeight: 700, color: 'var(--t3)', background: 'var(--bg)', borderBottom: '1px solid var(--border)' }}>
                            {t('{count} members match this phone number — choose one', { count: phoneMatches.length })}
                          </div>
                          {phoneMatches.map((m) => (
                            <button
                              key={m._id || m.systemId}
                              type="button"
                              onClick={() => pickPhoneMatch(m)}
                              style={{
                                width: '100%', display: 'flex', alignItems: 'center', gap: 10,
                                padding: '10px 12px', border: 'none', borderTop: '1px solid var(--border)',
                                background: 'var(--card)', cursor: 'pointer', textAlign: 'start', fontFamily: 'inherit',
                              }}
                            >
                              <Avatar name={m.name} size="sm" photo={m.photo} />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</div>
                                <div style={{ fontSize: 11, color: 'var(--t4)', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                  <span dir="ltr" style={{ unicodeBidi: 'isolate', fontFamily: 'monospace' }}>{formatSystemId(m.systemId)}</span>
                                  {m.phones && m.phones !== 'hidden' && (
                                    <span dir="ltr" style={{ unicodeBidi: 'isolate' }}>{m.phones}</span>
                                  )}
                                </div>
                              </div>
                              <Badge status={memberStatusBadge(m)} />
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="checkin-side" style={{ display: 'flex', justifyContent: 'flex-start', paddingTop: 4 }}>
                <div style={{
                  background: 'var(--card)', borderRadius: 12, overflow: 'hidden',
                  border: '1px solid var(--border)',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
                  display: 'flex', gap: 0, padding: '10px 6px',
                  width: '100%', maxWidth: 280,
                }}>
                  <StatPill label={viewingToday ? t('Today') : t('Period')} value={histLoad ? '…' : todayCount} />
                  <div style={{ width: 1, background: 'var(--border)', margin: '2px 0' }} />
                  <StatPill label={t('Active')} value={histLoad ? '…' : activeToday} color="var(--green)" />
                  <div style={{ width: 1, background: 'var(--border)', margin: '2px 0' }} />
                  <StatPill label={t('This Month')} value="—" color="var(--t4)" />
                </div>
              </div>
            </div>

            {/* Member card */}
              {member && (
                <div style={{
                  background: 'var(--card)', borderRadius: 16, overflow: 'hidden',
                  border: '1px solid var(--border)',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.06), 0 4px 16px rgba(0,0,0,0.06)',
                  width: '100%', maxWidth: 520, margin: '0 auto',
                }}>
                  {/* Gradient header */}
                  <div style={{
                    background: 'linear-gradient(135deg,var(--nav-bg),var(--navy))',
                    padding: '20px 22px', display: 'flex', alignItems: 'center', gap: 14,
                    position: 'relative', overflow: 'hidden',
                  }}>
                    <div style={{ position: 'absolute', width: 140, height: 140, borderRadius: '50%', background: 'rgba(255,255,255,0.05)', insetInlineEnd: -30, top: -40 }} />
                    <div style={{ position: 'relative' }}>
                      <Avatar name={member.name} size="xl" photo={member.photo}
                        style={{ border: '3px solid rgba(255,255,255,0.25)', boxShadow: '0 4px 16px rgba(0,0,0,0.30)' }} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
                      <h2 style={{ fontSize: 17, fontWeight: 800, color: '#fff', margin: '0 0 6px', lineHeight: 1.2 }}>{member.name}</h2>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <Badge status={memberStatusBadge(member)} />
                        <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.75)', fontFamily: 'monospace' }}>
                          <span dir="ltr" style={{ unicodeBidi: 'isolate' }}>{formatSystemId(member.systemId)}</span>{member.memberId ? ` · ${t('Member #{id}', { id: member.memberId })}` : ''}
                        </span>
                        {member.status === 'guest' && (
                          <span style={{ fontSize: 10, background: 'rgba(255,255,255,0.18)', color: '#fff', padding: '1px 7px', borderRadius: 10, fontWeight: 700 }}>
                            {t('Non-Member')}
                          </span>
                        )}
                      </div>
                      {member.phones && member.phones !== 'hidden' && (
                        <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.45)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <Phone size={12} aria-hidden /> <span dir="ltr" style={{ unicodeBidi: 'isolate' }}>{member.phones}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>

                    {/* Package strip */}
                    {pkg ? (
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                        <div style={{ background: 'var(--bg)', borderRadius: 10, padding: '12px 14px', border: '1px solid var(--border)' }}>
                          <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', color: 'var(--t4)', marginBottom: 4 }}>{t('Package')}</div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)', marginBottom: 2 }}>{pkg.name}</div>
                          <div style={{ fontSize: 11, color: 'var(--t3)' }}>{t(pkg.activityType)} · {packageDurationLabel(t, pkg.duration)}</div>
                          {sessionsLeft != null && (
                            <div style={{ fontSize: 11, fontWeight: 700, color: sessionsLeft <= 2 ? 'var(--amber)' : 'var(--navy)', marginTop: 4 }}>
                              {t('{left} out of {total} sessions', { left: sessionsLeft, total: sessionLimit })}
                            </div>
                          )}
                        </div>
                        <div style={{ background: 'var(--bg)', borderRadius: 10, padding: '12px 14px', border: '1px solid var(--border)' }}>
                          <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', color: 'var(--t4)', marginBottom: 4 }}>{t('Expires')}</div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)', marginBottom: 2 }}>{fmtDate(sub?.endDate)}</div>
                          {expiryDays !== null && (
                            <div style={{ fontSize: 11, fontWeight: 600, color: expiryDays < 0 ? 'var(--red)' : expiryDays <= 7 ? 'var(--amber)' : 'var(--green)' }}>
                              {expiryDays < 0 ? t('Expired') : expiryDays <= 7 ? (
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><AlertTriangle size={12} aria-hidden /> {t('{days}d left', { days: expiryDays })}</span>
                              ) : t('{days}d remaining', { days: expiryDays })}
                            </div>
                          )}
                        </div>
                      </div>
                    ) : member.status === 'guest' ? (
                      <div style={{ textAlign: 'center', padding: '12px 14px', fontSize: 13, background: 'var(--bg)', borderRadius: 10, border: '1px solid var(--border)' }}>
                        <div style={{ fontWeight: 700, color: 'var(--t1)', marginBottom: 2 }}>{t('Non-Member / Guest')}</div>
                        <div style={{ fontSize: 11, color: 'var(--red)', fontWeight: 600 }}>{t('This member is a guest and does not have a package')}</div>
                      </div>
                    ) : (
                      <div style={{ textAlign: 'center', padding: '12px 14px', fontSize: 13, color: 'var(--red)', background: 'var(--bg)', borderRadius: 10, border: '1px solid var(--border)', fontWeight: 600 }}>
                        {t('This member does not have a package')}
                      </div>
                    )}

                    {/* PT balance, shown when the member can be checked in for a PT session */}
                    {ptEligible && (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, background: 'var(--bg)', borderRadius: 10, padding: '10px 14px', border: '1px solid var(--border)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <Dumbbell size={16} color="var(--navy)" aria-hidden />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--t1)' }}>{t('PT sessions')}</div>
                            <div style={{ fontSize: 11, color: 'var(--t3)' }}>
                              {member.current_couch?.name ? t('Coach: {name}', { name: member.current_couch.name }) : t('Personal training pack')}
                              {ptExpiry ? ` · ${t('until {date}', { date: fmtDate(ptExpiry) })}` : ''}
                            </div>
                          </div>
                        </div>
                        <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--navy)', whiteSpace: 'nowrap' }}>{t('{count} left', { count: ptLeft })}</span>
                      </div>
                    )}

                    {/* Blocked banner */}
                    {member.isBlocked && (
                      <div style={{
                        padding: '10px 14px', borderRadius: 10,
                        background: isMemberSuspended(member) ? 'var(--amber-bg)' : 'var(--red-bg)',
                        border: isMemberSuspended(member) ? '1px solid var(--amber-bd)' : '1px solid var(--red-bd)',
                        borderInlineStart: isMemberSuspended(member) ? '4px solid var(--amber)' : '4px solid var(--red)',
                        display: 'flex', alignItems: 'center', gap: 10,
                      }}>
                        <Ban size={20} color={isMemberSuspended(member) ? 'var(--amber)' : 'var(--red)'} aria-hidden />
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: isMemberSuspended(member) ? 'var(--amber)' : 'var(--red)' }}>
                            {isMemberSuspended(member) ? t('Member is Suspended') : t('Member is Locked')}
                          </div>
                          {isMemberSuspended(member) && member.suspendedUntil && (
                            <div style={{ fontSize: 11, color: 'var(--amber)', opacity: 0.9, marginTop: 1 }}>
                              {t('Until {date}', { date: new Date(member.suspendedUntil).toLocaleDateString() })}
                            </div>
                          )}
                          {member.blockedReason && (
                            <div style={{ fontSize: 11, color: isMemberSuspended(member) ? 'var(--amber)' : 'var(--red)', opacity: 0.8, marginTop: 1 }}>
                              {t('Reason: {reason}', { reason: member.blockedReason })}
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    <MemberRestrictionControls
                      member={member}
                      user={user}
                      layout="stretch"
                      onUpdated={(updated) => {
                        setMember(updated);
                        window.dispatchEvent(new Event('members-changed'));
                      }}
                    />

                    {/* Result */}
                    {result && (
                      <div style={{
                        padding: '12px 16px', borderRadius: 10, fontSize: 14, fontWeight: 700, textAlign: 'center',
                        background: result.ok ? 'var(--green-bg)' : 'var(--red-bg)',
                        color: result.ok ? 'var(--green)' : 'var(--red)',
                        border: `1px solid ${result.ok ? 'var(--green-bd)' : 'var(--red-bd)'}`,
                      }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, justifyContent: 'center' }}>
                          {result.ok ? <Check size={16} aria-hidden /> : <XCircle size={16} aria-hidden />}
                          {result.msg}
                        </span>
                      </div>
                    )}

                    {/* Check-in button */}
                    <button
                      onClick={() => handleCheckIn()}
                      disabled={checking || !canCheckIn}
                      style={{
                        width: '100%', padding: '15px', fontSize: 16, fontWeight: 800,
                        borderRadius: 12, border: 'none', fontFamily: 'inherit',
                        cursor: canCheckIn && !checking ? 'pointer' : 'not-allowed',
                        background: canCheckIn
                          ? 'linear-gradient(135deg,#16a34a,#22c55e)'
                          : 'var(--bg)',
                        color: canCheckIn ? '#fff' : 'var(--t4)',
                        boxShadow: canCheckIn ? '0 4px 20px rgba(34,197,94,0.35)' : 'none',
                        transition: 'all 0.15s cubic-bezier(0.16,1,0.3,1)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                        letterSpacing: '0.3px',
                      }}
                      onMouseEnter={e => { if (canCheckIn && !checking) { e.currentTarget.style.transform = 'translateY(-1px)'; e.currentTarget.style.boxShadow = '0 6px 24px rgba(34,197,94,0.45)'; } }}
                      onMouseLeave={e => { e.currentTarget.style.transform = 'none'; e.currentTarget.style.boxShadow = canCheckIn ? '0 4px 20px rgba(34,197,94,0.35)' : 'none'; }}
                    >
                      {checking
                        ? <><Spinner size="sm" /> {t('Processing…')}</>
                        : <>
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><polyline points="20 6 9 17 4 12"/></svg>
                            {!canCheckIn
                              ? t('Cannot Check In (No Package)')
                              : gymEligible || !ptEligible
                              ? t('Check In Now')
                              : t('Check In PT Session')}
                          </>
                      }
                    </button>

                    {!canCheckIn && (
                      <p style={{ textAlign: 'center', fontSize: 12, color: 'var(--red)', margin: 0, fontWeight: 600 }}>
                        {t('Cannot check in — {reason}', {
                          reason: checkInRestrictionMessage(member, t)
                            || (isGuest
                            ? t('this member is a guest and does not have a package')
                            : !hasPackage
                            ? t('this member does not have a package')
                            : hasExpired
                            ? t('this member has an expired package')
                            : t('member is {status}', { status: statusText(t, member.status) })),
                        })}
                      </p>
                    )}

                    {/* Quick nav buttons */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 8 }}>
                      {[
                        { label: t('Profile'), Icon: User, to: `/members/${member.systemId}` },
                        { label: t('Freeze'), Icon: Snowflake, to: `/members/${member.systemId}?tab=freeze` },
                        { label: t('Invitations'), Icon: Ticket, to: `/members/${member.systemId}?tab=invitations` },
                      ].map(({ label, Icon, to }) => (
                        <button key={to} onClick={() => navigate(to)} style={{
                          padding: '9px 6px', borderRadius: 8, border: '1px solid var(--border)',
                          background: 'var(--bg)', color: 'var(--t2)', fontSize: 11, fontWeight: 600,
                          cursor: 'pointer', fontFamily: 'inherit', transition: 'all 0.12s', textAlign: 'center',
                          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
                        }}
                          onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--navy)'; e.currentTarget.style.color = 'var(--navy)'; e.currentTarget.style.background = 'color-mix(in srgb, var(--navy) 5%, transparent)'; }}
                          onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--t2)'; e.currentTarget.style.background = 'var(--bg)'; }}
                        ><Icon size={14} aria-hidden /><span>{label}</span></button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

            {/* Activity board spans the content width */}
            <div data-walkthrough="checkin-board" style={{
              background: 'var(--card)', borderRadius: 16,
              border: '1px solid var(--border)',
              boxShadow: '0 1px 3px rgba(0,0,0,0.06), 0 4px 16px rgba(0,0,0,0.06)',
              width: '100%',
            }}>
              {/* Header */}
              <div style={{ padding: '16px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', background: 'var(--bg)', borderRadius: '16px 16px 0 0' }}>
                <div>
                  <h3 style={{ fontSize: 14, fontWeight: 700, color: 'var(--t1)', margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                    {viewingToday ? t("Today's Activity") : t('Activity')}
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10, fontWeight: 700, letterSpacing: '0.4px', textTransform: 'uppercase', color: live === 'live' ? 'var(--green)' : 'var(--amber)' }}>
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: live === 'live' ? '#22c55e' : '#f59e0b', boxShadow: live === 'live' ? '0 0 0 3px rgba(34,197,94,0.18)' : 'none' }} />
                      {live === 'live' ? t('Live') : t('Reconnecting')}
                    </span>
                  </h3>
                  <p style={{ fontSize: 11, color: 'var(--t4)', marginTop: 2 }}>{rangeLabel}</p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <DateRangePicker value={range} onChange={setRange} loading={histLoad} />
                  {canCustomizeColumns && (
                    <Btn variant="outline" size="sm" onClick={() => setColumnsOpen(true)}>
                      <Columns3 size={14} aria-hidden /> {t('Columns')}
                    </Btn>
                  )}
                  <div style={{
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    height: 36, padding: '0 14px', boxSizing: 'border-box',
                    background: 'linear-gradient(135deg,var(--navy),var(--navy-2))',
                    color: '#fff', fontSize: 13, fontWeight: 800,
                    borderRadius: 20,
                    boxShadow: '0 2px 8px color-mix(in srgb, var(--navy) 30%, transparent)',
                  }}>
                    {histLoad ? '…' : (todayCount === 1 ? t('1 check-in') : t('{count} check-ins', { count: todayCount }))}
                  </div>
                </div>
              </div>

              {/* Visits table */}
              <div style={{ maxHeight: 560, overflowY: 'auto', borderRadius: '0 0 16px 16px' }}>
                {histLoad ? (
                  <div style={{ padding: 16 }}>
                    <CardListSkeleton rows={6} />
                  </div>
                ) : (
                  <MemberVisitsTable
                    entries={paginatedHistory}
                    emptyMessage={viewingToday ? t('No check-ins yet today') : t('No check-ins in this period')}
                    emptySub={viewingToday ? t('Search for a member above to check them in') : t('Try another day or range')}
                    onRowClick={(entry) => navigate(`/members/${entry.member.systemId}`)}
                    fmtTime={fmtTime}
                    canCustomize={canCustomizeColumns}
                    visibleKeys={visibleColumnKeys}
                    serialFromTotal={history.length - (page - 1) * pageSize}
                    freshIds={freshIds}
                  />
                )}
              </div>

              {!histLoad && history.length > 0 && (
                <Pagination
                  page={page}
                  totalPages={totalPages}
                  total={history.length}
                  pageSize={pageSize}
                  pageSizeOptions={PAGE_SIZE_OPTIONS}
                  onPageChange={setPage}
                  onPageSizeChange={handlePageSizeChange}
                />
              )}
            </div>

          </div>
        </div>
      </div>

      <QrCheckInCamera
        open={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onScan={recordScan}
        lastScannedResult={lastScannedResult}
      />

      <CheckInTypeModal
        prompt={typePrompt?.data}
        onChoose={chooseCheckInType}
        onClose={() => setTypePrompt(null)}
      />

      <SessionPickerModal
        open={Boolean(sessionPrompt)}
        allowedSessionIds={sessionPrompt?.allowedSessionIds}
        busy={checking || searching}
        onChoose={chooseSession}
        onClose={() => setSessionPrompt(null)}
      />

      {canCustomizeColumns && (
        <MemberDetailColumnsModal
          open={columnsOpen}
          visibleKeys={visibleColumnKeys}
          onChange={handleVisibleColumns}
          onClose={() => setColumnsOpen(false)}
        />
      )}

      {/* ── Alert popup ──────────────────────────────────────────── */}
      {alertPopup && (
        <div onClick={() => setAlertPopup(null)} className="modal-backdrop-in" style={{
          position: 'fixed', inset: 0, zIndex: 9999,
          background: 'rgba(0,0,0,0.60)', backdropFilter: 'blur(8px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: 24, cursor: 'pointer',
        }}>
          <div className="modal-panel-in" style={{
            background: '#fff', border: '2px solid var(--amber-bd)',
            borderRadius: 20, padding: '40px 48px', maxWidth: 480, width: '100%',
            textAlign: 'center', boxShadow: '0 32px 80px rgba(0,0,0,0.25)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16, color: '#92400e' }}>
              <AlertTriangle size={56} strokeWidth={1.5} aria-hidden />
            </div>
            <h2 style={{ fontSize: 22, fontWeight: 900, color: '#92400e', marginBottom: 16, letterSpacing: '-0.3px' }}>{t('Member Alert')}</h2>
            {alertPopup.map((text, i) => (
              <p key={i} style={{ fontSize: 16, fontWeight: 600, color: '#78350f', lineHeight: 1.6, marginBottom: 8 }}>{text}</p>
            ))}
            <p style={{ fontSize: 12, color: '#b45309', marginTop: 20, opacity: 0.7 }}>{t('Click anywhere to dismiss · Auto-closes in 5 seconds')}</p>
          </div>
        </div>
      )}
      {/* i18n-ignore: CSS, not user-facing text */}
      <style>{`
        @media (max-width: 960px) {
          .checkin-top { grid-template-columns: 1fr !important; }
          .checkin-side { justify-content: flex-start !important; }
        }
      `}</style>
    </Layout>
  );
}
