import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAuth } from '../../context/AuthContext';
import { useTenant } from '../../context/TenantContext';
import { featureAllowed } from '../../lib/canSeeRoute';
import { useLocationScope, ALL_LOCATIONS } from '../../context/LocationContext';
import usePageTitle from '../../hooks/usePageTitle';
import Layout from '../../components/Layout';
import { PageHeader, Tabs, Badge, Btn, Spinner, Skeleton } from '../../components/ui';
import { getMemberProfile, checkInMember } from '../../api/endpoints';
import MemberRestrictionControls, { canManageMemberRestrictions } from '../../components/MemberRestrictionControls';
import { memberStatusBadge, isMemberSuspended, checkInRestrictionMessage } from '../../lib/memberRestriction';
import ProfilePhotoUpload from '../../components/ProfilePhotoUpload';
import MemberQrButton from '../../components/MemberQrButton';
import MemberPortalAccessButton from '../../components/MemberPortalAccessButton';
import MemberAccessCardButton from '../../components/MemberAccessCardButton';
import CheckInTypeModal from '../../components/CheckInTypeModal';
import { isCheckInTypeRequired } from '../../lib/checkInType';
import { formatSystemId } from '../../lib/systemId';
import { useI18n } from '../../i18n/useI18n';
import { tr } from '../../i18n/translate';
import { useMemberDates } from './useMemberDates';
import PersonalTab    from './tabs/PersonalTab';
import PackagesTab    from './tabs/PackagesTab';
import CallCenterTab  from './tabs/CallCenterTab';
import FreezeTab      from './tabs/FreezeTab';
import InvitationsTab from './tabs/InvitationsTab';
import CheckInsTab    from './tabs/CheckInsTab';
import SessionActivityTab from './tabs/SessionActivityTab';
import OthersTab      from './tabs/OthersTab';
import FilesTab       from './tabs/FilesTab';
import AlertsTab      from './tabs/AlertsTab';
import DashboardTab   from './tabs/DashboardTab';
import PlansTab       from './tabs/PlansTab';
import ProgressTab    from './tabs/ProgressTab';
import { memberLookupId } from '../../lib/memberLookupId';
import useSubmitKey from '../../hooks/useSubmitKey';
import {
  AlertTriangle,
  Ban,
  BarChart3,
  Briefcase,
  Clock,
  Dumbbell,
  Hash,
  IdCard,
  Phone,
  User,
} from 'lucide-react';

function isClosedSubscription(sub) {
  if (!sub) return true;
  if (Number(sub.refundAmount) > 0) return true;
  return Boolean(sub.refunded || sub.cancelled || sub.subscriptionStatus === 'cancelled');
}

function coveringSubscription(subscriptions, now = new Date()) {
  const list = subscriptions || [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const sub = list[i];
    if (!sub?.startDate || !sub?.endDate || isClosedSubscription(sub)) continue;
    const start = new Date(sub.startDate);
    const end = new Date(sub.endDate);
    if (start <= now && end > now) return sub;
  }
  return null;
}

const TABS = [
  { id: 'dashboard',   label: tr('Dashboard') },
  { id: 'personal',    label: tr('Personal Info') },
  { id: 'packages',    label: tr('Packages'), feature: 'packages' },
  { id: 'files',       label: tr('Files') },
  { id: 'alerts',      label: tr('Alerts') },
  { id: 'callcenter',  label: tr('Call Center'), feature: 'sales_crm' },
  { id: 'freeze',      label: tr('Freeze') },
  { id: 'invitations', label: tr('Invitations') },
  { id: 'checkins',    label: tr('Check-In History'), feature: 'checkin' },
  { id: 'sessionActivity', label: tr('Sessions & Drop-ins'), feature: 'packages', sessionsOnly: true },
  // Coaching (docs/COACHING_PLANS_PLAN.md). Who may act on which member is checked again by the API.
  { id: 'plans',       label: tr('Plans'), feature: ['coaching_workouts', 'coaching_nutrition'], roles: ['Coach', 'Head Coach', 'Owner', 'General Manager'] },
  { id: 'progress',    label: tr('Progress'), feature: 'coaching_progress', roles: ['Coach', 'Head Coach', 'Owner', 'General Manager', 'Receptionist'] },
  { id: 'others',      label: tr('Others') },
];

export default function MemberProfile() {
  const { t } = useI18n();
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const { hasFeature, hasSessions } = useTenant();
  const { multiEnabled, selectedLocationId, locations } = useLocationScope();
  const navigate = useNavigate();
  const [data, setData]         = useState(null);
  const [loading, setLoading]   = useState(true);
  const [activeTab, setTab]     = useState(() => searchParams.get('tab') || 'dashboard');
  const [checkingIn, setChecking] = useState(false);
  // One key per check-in try: a resend after a timeout does not burn a second session.
  const checkInKey = useSubmitKey();
  const [typePrompt, setTypePrompt] = useState(null); // 409 payload when multiple check-in choices need a pick

  const [alertPopup, setAlertPopup] = useState(null); // array of alert texts or null
  const alertShownRef = useRef(false);
  usePageTitle(data?.member?.name ?? t('Profile'));

  useEffect(() => {
    const tab = searchParams.get('tab');
    if (tab && TABS.some(tb => tb.id === tab)) setTab(tab);
  }, [searchParams]);

  const fetchProfile = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getMemberProfile(memberLookupId(id));
      if (!res.data?.member) {
        toast.error(t('Member not found.'));
        navigate(-1);
        return;
      }
      setData(res.data);

      // Show active alerts as a big centered popup (5 sec auto-dismiss) — only on first load
      const activeAlerts = (res.data.member?.alert || []).filter(a => a?.active);
      if (activeAlerts.length > 0 && !alertShownRef.current) {
        alertShownRef.current = true;
        setAlertPopup(activeAlerts.map(a => a.text));
        setTimeout(() => setAlertPopup(null), 5000);
      }
    } catch (e) {
      const msg = e.response?.data?.message;
      toast.error(msg === 'Access denied' ? t('You do not have permission to view this profile.') : (msg ?? t('Member not found.')));
      navigate(-1);
    }
    finally { setLoading(false); }
  }, [id, navigate, t]);

  useEffect(() => { fetchProfile(); }, [fetchProfile]);

  // `type` is an activity (gym, crossfit, …) or 'pt' once the member has said what they are attending.
  const handleCheckIn = async (type) => {
    if (checkingIn) return;
    if (!canCheckIn) {
      const restriction = checkInRestrictionMessage(member, t);
      const reason = restriction || (isGuest
        ? t('Cannot check in — this member is a guest and does not have a package')
        : !currentPkg
        ? t('Cannot check in — this member does not have a package')
        : isExpired
        ? t('Cannot check in — this member has an expired package')
        : t('Cannot check in'));
      toast.error(reason);
      return;
    }
    setChecking(true);
    try {
      const payload = {};
      if (multiEnabled) {
        // The desk branch decides which packages are usable here. Members carry no
        // branch, so with "All branches" selected the server asks staff to pick one.
        const desk =
          (selectedLocationId && selectedLocationId !== ALL_LOCATIONS && selectedLocationId)
          || (locations.length === 1 && locations[0]._id)
          || '';
        if (desk) payload.locationId = String(desk);
      }
      if (typeof type === 'string') payload.type = type;
      const res = await checkInMember(memberLookupId(id), payload, {
        idempotencyKey: checkInKey.key(`member:${memberLookupId(id)}`),
      });
      checkInKey.settle();
      toast.success(res.data.duplicate ? t('Already checked in a moment ago. No second visit was recorded.') : res.data.message);
      fetchProfile();
    }
    catch (e) {
      checkInKey.settle(e);
      if (isCheckInTypeRequired(e)) {
        setTypePrompt(e.response.data);
        return;
      }
      toast.error(e.response?.data?.message ?? t('Check-in failed.'));
    }
    finally { setChecking(false); }
  };

  const chooseCheckInType = (type) => {
    setTypePrompt(null);
    handleCheckIn(type);
  };

  const member = data?.member;
  const stats  = data?.stats;
  const currentSub = coveringSubscription(member?.subscriptions);
  const currentPkg = currentSub?.packageSnapshot ?? currentSub?.package;
  const isGuest = member?.status === 'guest' || member?.isMember === false;
  const hasMemberId = member?.memberId != null && String(member.memberId).trim() !== '';
  const canSendQr = Boolean(member && !isGuest && hasMemberId);
  const isExpired = member?.status === 'expired' || (currentSub?.endDate && new Date(currentSub.endDate) < new Date());
  const gymEligible = Boolean(member && !member.isBlocked && !isGuest && currentPkg && (!isExpired || member.status === 'frozen'));
  const ptLeft = Math.max(0, (member?.PT_sessions || 0) - (member?.used_PT_sessions || 0));
  const ptExpired = Boolean(member?.PT_sessions_expDate && new Date(member.PT_sessions_expDate) < new Date(new Date().setHours(0, 0, 0, 0)));
  const ptEligible = Boolean(member && !member.isBlocked && member.couch_subscription_status === 'active' && ptLeft > 0 && !ptExpired);
  const canCheckIn = gymEligible || ptEligible;
  const tabAllowed = (tabId) => {
    const tab = TABS.find((tb) => tb.id === tabId);
    if (!tab) return false;
    if (tab.sessionsOnly && !hasSessions) return false;
    if (tab.roles && !tab.roles.includes(user?.role)) return false;
    return featureAllowed(hasFeature, tab.feature);
  };
  const visibleTabs = TABS.filter((tb) => tabAllowed(tb.id));
  const shownTab = tabAllowed(activeTab) ? activeTab : 'dashboard';
  const canUseCheckIn = featureAllowed(hasFeature, 'checkin');
  const canManageRestrictions = canManageMemberRestrictions(user);

  return (
    <Layout>
      <PageHeader
        walkthrough="member-header"
        title={loading ? t('Loading…') : (member?.name ?? t('Profile'))}
        backTo="/members"
        backLabel={t('Back')}
        onBack={() => navigate(-1)}
      >
        <div className="member-profile-actions" data-walkthrough="member-actions" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {canSendQr && <MemberQrButton member={member} onSent={fetchProfile} />}
          {/* Guests too: the button asks the server whether this person may get a login
              (members always; guests while the gym allows guests in Member App settings). */}
          {member && ['Receptionist', 'Owner', 'General Manager', 'Sales', 'Sales Manager'].includes(user?.role) && (
            <MemberPortalAccessButton member={member} />
          )}
          {/* Physical access card (RFID / NFC) for branches in access-card check-in mode. */}
          {member && canUseCheckIn && ['Receptionist', 'Owner', 'General Manager', 'Sales', 'Sales Manager'].includes(user?.role) && (
            <MemberAccessCardButton member={member} />
          )}
          {member && canUseCheckIn && ['Receptionist', 'Owner', 'Sales Manager'].includes(user?.role) && (
            <Btn variant={canCheckIn ? 'success' : 'outline'} size="sm"
              onClick={() => handleCheckIn()} disabled={checkingIn || !canCheckIn}
              title={
                !canCheckIn
                  ? member.isBlocked
                    ? (isMemberSuspended(member) ? t('Member is suspended') : t('Member is locked'))
                    : isGuest
                    ? t('This member is a guest and does not have a package')
                    : !currentPkg
                    ? t('This member does not have a package')
                    : isExpired
                    ? t('This member has an expired package')
                    : t('Cannot check in')
                  : t('Check In')
              }>
              {checkingIn ? <Spinner size="sm" /> : t('Check In')}
            </Btn>
          )}
          {member && canManageRestrictions && (
            <MemberRestrictionControls
              member={member}
              user={user}
              onUpdated={() => fetchProfile()}
            />
          )}
        </div>

      </PageHeader>

      <div className="page-wrap" data-walkthrough="member-body" style={{ paddingTop: 20, paddingBottom: 32 }}>
        {loading ? <ProfileSkeleton /> : !member ? null : (
          <>
            {/* Blocked banner */}
            {member.isBlocked && (
              <div style={{
                background: isMemberSuspended(member) ? 'var(--amber-bg)' : 'var(--red-bg)',
                border: isMemberSuspended(member) ? '1px solid var(--amber-bd)' : '1px solid var(--red-bd)',
                borderInlineStart: isMemberSuspended(member) ? '4px solid var(--amber)' : '4px solid var(--red)',
                borderRadius: 8,
                padding: '12px 16px', marginBottom: 14,
                display: 'flex', alignItems: 'center', gap: 12,
              }}>
                <Ban size={22} color={isMemberSuspended(member) ? 'var(--amber)' : 'var(--red)'} aria-hidden />
                <div style={{ flex: 1 }}>
                  <p style={{ fontSize: 14, fontWeight: 700, color: isMemberSuspended(member) ? 'var(--amber)' : 'var(--red)', marginBottom: 2 }}>
                    {isMemberSuspended(member) ? t('This member is suspended') : t('This member is locked')}
                  </p>
                  {isMemberSuspended(member) && member.suspendedUntil && (
                    <p style={{ fontSize: 12, color: 'var(--amber)', opacity: 0.9 }}>
                      {t('Until {date}', { date: new Date(member.suspendedUntil).toLocaleDateString() })}
                    </p>
                  )}
                  {member.blockedReason && (
                    <p style={{ fontSize: 12, color: isMemberSuspended(member) ? 'var(--amber)' : 'var(--red)', opacity: 0.8 }}>
                      {t('Reason: {reason}', { reason: member.blockedReason })}
                    </p>
                  )}
                </div>
              </div>
            )}
            <ProfileHeader member={member} stats={stats} user={user} onPhotoUploaded={fetchProfile} />
            <div data-walkthrough="member-tabs">
              <Tabs tabs={visibleTabs.map(({ id: tabId, label }) => ({ id: tabId, label: t(label) }))} active={shownTab} onChange={setTab} />
            </div>
            <div className="fade-up" data-walkthrough="member-panel">
              {shownTab === 'dashboard'   && <DashboardTab   member={member} user={user} data={data} onTabChange={setTab} tabAllowed={tabAllowed} />}
              {shownTab === 'personal'    && <PersonalTab    member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'packages'    && <PackagesTab    member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'files'       && <FilesTab       member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'alerts'      && <AlertsTab      member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'callcenter'  && <CallCenterTab  member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'freeze'      && <FreezeTab      member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'invitations' && <InvitationsTab member={member} user={user} onRefresh={fetchProfile} />}
              {shownTab === 'checkins'    && <CheckInsTab    checkIns={data?.checkIns ?? []} ptSessions={data?.ptSessions ?? []} stats={data?.stats} member={member} />}
              {shownTab === 'sessionActivity' && <SessionActivityTab memberId={member._id || id} memberName={member.name} isBlocked={Boolean(member.isBlocked)} />}
              {shownTab === 'plans'       && <PlansTab       member={member} user={user} hasFeature={hasFeature} />}
              {shownTab === 'progress'    && <ProgressTab    member={member} user={user} />}
              {shownTab === 'others'      && <OthersTab      profileViews={data?.profileViews ?? []} member={member} user={user} />}
            </div>
          </>
        )}
      </div>

      {/* ── Block Modal ─────────────────────────────────────────── */}
      <CheckInTypeModal
        prompt={typePrompt}
        onChoose={chooseCheckInType}
        onClose={() => setTypePrompt(null)}
      />

      {/* ── Alert Popup (big centered, auto-dismiss 5s) ──────────── */}
      {alertPopup && (
        <div
          onClick={() => setAlertPopup(null)}
          className="modal-backdrop-in"
          style={{
            position: 'fixed', inset: 0, zIndex: 9999,
            background: 'rgba(0,0,0,1.0)', backdropFilter: 'blur(4px)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 24, cursor: 'pointer',
          }}
        >
          <div className="modal-panel-in" style={{
            background: '#fffbeb', border: '2px solid #f59e0b',
            borderRadius: 16, padding: '32px 40px', maxWidth: 500, width: '100%',
            textAlign: 'center', boxShadow: '0 20px 60px rgba(245,158,11,0.3)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16, color: '#92400e' }}>
              <AlertTriangle size={48} strokeWidth={1.5} aria-hidden />
            </div>
            <h2 style={{ fontSize: 20, fontWeight: 800, color: '#92400e', marginBottom: 16 }}>
              {t('Member Alert')}
            </h2>
            {alertPopup.map((text, i) => (
              <p key={i} style={{ fontSize: 18, fontWeight: 600, color: '#78350f', lineHeight: 1.6, marginBottom: 8 }}>
                {text}
              </p>
            ))}
            <p style={{ fontSize: 12, color: '#b45309', marginTop: 16 }}>
              {t('Click anywhere to dismiss · Auto-closes in 5 seconds')}
            </p>
          </div>
        </div>
      )}
    </Layout>
  );
}

function ProfileHeader({ member, stats, user, onPhotoUploaded }) {
  const { t } = useI18n();
  const { fmtDateTime } = useMemberDates();
  const sub = member.subscriptions?.at(-1);
  const _pkg = sub?.packageSnapshot ?? sub?.package;
  const totalCheckIns = stats?.totalCheckIns ?? 0;

  const lastCheckIn = (member.userlog ?? [])
    .filter(l => l.type === 'check-in')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];

  const copy = (val) => { navigator.clipboard?.writeText(String(val)); toast.success(t('Copied!')); };

  // ── reusable chip ──────────────────────────────────────────
  const Chip = ({ icon: Icon, label, copyVal, accent }) => (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 5,
      fontSize: 13, color: accent ? accent : 'var(--t2)',
      background: 'var(--bg)', border: `1px solid ${accent ? accent + '33' : 'var(--border)'}`,
      borderRadius: 7, padding: '4px 10px', whiteSpace: 'nowrap',
    }}>
      {Icon && <Icon size={13} style={{ opacity: 0.8, flexShrink: 0 }} aria-hidden />}
      {label}
      {copyVal && (
        <button
          onClick={() => copy(copyVal)}
          style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--t4)', paddingInlineStart: 3, display: 'inline-flex', alignItems: 'center', transition: 'color 0.12s' }}
          onMouseEnter={e => e.currentTarget.style.color = 'var(--navy)'}
          onMouseLeave={e => e.currentTarget.style.color = 'var(--t4)'}
          title={t('Copy')}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        </button>
      )}
    </span>
  );

  // ── Phone chip with show/hide (role-based) ────────────────
  const PhoneChip = ({ phone }) => {
    const [visible, setVisible] = useState(false);
    if (!phone || phone === 'hidden') return null;
    return (
      <span style={{
        display: 'inline-flex', alignItems: 'center', gap: 6,
        fontSize: 13, color: 'var(--t2)',
        background: 'var(--bg)', border: '1px solid var(--border)',
        borderRadius: 7, padding: '4px 10px', whiteSpace: 'nowrap',
      }}>
        <Phone size={13} style={{ opacity: 0.8, flexShrink: 0 }} aria-hidden />
        {visible ? (
          <>
            <span dir="ltr" style={{ fontFamily: 'monospace', unicodeBidi: 'isolate' }}>{phone}</span>
            <button onClick={() => copy(phone)}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--t4)', paddingInlineStart: 2, display: 'inline-flex', alignItems: 'center', transition: 'color 0.12s' }}
              onMouseEnter={e => e.currentTarget.style.color = 'var(--navy)'}
              onMouseLeave={e => e.currentTarget.style.color = 'var(--t4)'}
              title={t('Copy')}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
            <button onClick={() => setVisible(false)}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--t4)', fontSize: 11, fontFamily: 'inherit', padding: 0, transition: 'color 0.12s' }}
              onMouseEnter={e => e.currentTarget.style.color = 'var(--t3)'}
              onMouseLeave={e => e.currentTarget.style.color = 'var(--t4)'}
            >{t('Hide')}</button>
          </>
        ) : (
          <button onClick={() => setVisible(true)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--navy)', fontWeight: 600, fontSize: 12, fontFamily: 'inherit', padding: 0 }}
            onMouseEnter={e => e.currentTarget.style.opacity = '0.75'}
            onMouseLeave={e => e.currentTarget.style.opacity = '1'}
          >{t('Show Number')}</button>
        )}
      </span>
    );
  };

  return (
    <div className="profile-header-card" style={{
      background: 'var(--card)',
      border: '1px solid var(--border)',
      borderRadius: 12,
      padding: 'clamp(14px, 3vw, 18px) clamp(14px, 3vw, 22px)',
      boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
    }}>

      {/* ── Photo ─────────────────────────────────────────── */}
      <div style={{ flexShrink: 0, alignSelf: 'center' }}>
        <ProfilePhotoUpload member={member} user={user} onUploaded={onPhotoUploaded} />
      </div>

      {/* ── Info block ────────────────────────────────────── */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>

        {/* Row 1: Name + status badge */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h2 style={{ fontSize: 20, fontWeight: 800, color: 'var(--t1)', margin: 0, letterSpacing: '-0.3px' }}>
            {member.name}
          </h2>
          <Badge status={memberStatusBadge(member)} />
        </div>

        {/* Row 2: IDs + gender + phone + last check-in */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          {member.memberId  && <Chip icon={IdCard} label={<>{t('Member ID:')} <bdi dir="ltr">{member.memberId}</bdi></>}    copyVal={String(member.memberId)} />}
          {member.systemId  && <Chip icon={Hash} label={<>{t('System ID:')} <bdi dir="ltr">{formatSystemId(member.systemId)}</bdi></>}  copyVal={formatSystemId(member.systemId)} />}
          {member.gender    && <Chip icon={User} label={t(member.gender.charAt(0).toUpperCase() + member.gender.slice(1))} />}
          {member.phones && <PhoneChip phone={member.phones} />}
          {lastCheckIn      && (
            <Chip icon={Clock} label={t('Last Check-In: {date}', { date: fmtDateTime(lastCheckIn.createdAt) })} />
          )}
        </div>

        {/* Row 3: Coach + Sales + Total Visits — separated by a divider dot */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <Chip icon={Dumbbell} label={t('Coach: {name}', { name: member.current_couch?.name || '—' })} accent="var(--sky)" />
          <Chip icon={Briefcase} label={t('Sales: {name}', { name: member.assignedSales?.name || '—' })} accent="var(--amber)" />
          <Chip icon={BarChart3} label={t('{count} Total Visits', { count: totalCheckIns })} />
        </div>
      </div>
    </div>
  );
}

function ProfileSkeleton() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 8, padding: '16px 20px', display: 'flex', gap: 14 }}>
        <Skeleton h="48px" w="48px" />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
          <Skeleton h="14px" w="160px" /><Skeleton h="11px" w="240px" /><Skeleton h="11px" w="180px" />
        </div>
      </div>
      <div style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 8, height: 200 }} />
    </div>
  );
}
