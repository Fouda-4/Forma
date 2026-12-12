import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import { useSearchParams } from 'react-router-dom';
import { Card, CardHeader, Badge, Table, EmptyState, Btn, Modal, Input, Textarea, Select, Spinner, ConfirmDialog, Switch, Alert, toLocalDateString } from '../../../components/ui';
import { getPackages, getSessionCategories, getSalesUsers, getMemberPendingException, createPackageException, updatePackageExceptionStatus, assignPackage, updateMemberSubscription, createPackage, addPTSessions, refundMember, refundPTSessions, cancelMemberPackage, transferMemberPackage } from '../../../api/endpoints';
import CatalogPackageForm, { EMPTY_PACKAGE_FORM, validatePackageForm, packageFormToPayload } from '../../../components/PackageForm';
import PackagePromotionsEditor, {
  promotionsToForm,
  promotionsFormToPayload,
  promotionsDiffer,
} from '../../../components/PackagePromotionsEditor';
import PackageAcceptModal from '../../../components/accounting/PackageAcceptModal';
import PaymentPlanSettlementModal from '../../../components/PaymentPlanSettlementModal';
import DatePicker from '../../../components/DatePicker';
import ScrollStrip from '../../../components/ScrollStrip';
import { PAYMENT_METHODS, paymentMethodLabel } from '../../../lib/paymentMethods';
import { parseManualId } from '../../../lib/manualId';
import { useTenant } from '../../../context/TenantContext';
import { useSaleBranch } from '../../../hooks/useSaleBranch';
import { SaleBranchSelect } from '../../../components/SaleBranchSelect';
import { useTourReveal, useWalkthrough } from '../../../tutorials/walkthrough-context';
import useLocationEffect from '../../../hooks/useLocationEffect';
import { ArrowLeftRight, Ban, Banknote, Calendar, CircleOff, CornerDownLeft, FileSignature, Pencil } from 'lucide-react';
import ContractSignModal from '../../../components/contracts/ContractSignModal';
import { useI18n } from '../../../i18n/useI18n';
import { useFormat } from '../../../i18n/useFormat';
import { tr } from '../../../i18n/translate';
import { hasAccess } from '../../../lib/access';
import { useMemberDates } from '../useMemberDates';
import { rich } from '../richText';
import { memberLookupId } from '../../../lib/memberLookupId';
import useSubmitKey from '../../../hooks/useSubmitKey';
import {
  MAX_DURATION_MONTHS,
  durationToMonths,
  formatPackageDuration,
  isValidPackageDuration,
  packageDurationLabel,
} from '../../../lib/packageDuration';

// Raw values are sent to the API; only the displayed label is translated (`t(value)`).
const ACTIVITY_TYPES = ['gym', 'sessions'];
const PLAN_STATUS_LABEL = {
  active: tr('active'),
  overdue: tr('overdue'),
  settled: tr('settled'),
  partial: tr('partial'),
  waived: tr('waived'),
  paid: tr('paid'),
  pending: tr('pending'),
  cancelled: tr('cancelled'),
};

function monthsLabel(t, count) {
  return count === 1 ? t('1 month') : t('{count} months', { count });
}

function planStatusLabel(t, status) {
  if (!status) return '—';
  return PLAN_STATUS_LABEL[status] ? t(PLAN_STATUS_LABEL[status]) : status;
}

function emptySharePartnerSlot() {
  return { mode: 'existing', systemId: '', name: '', phone: '' };
}

const EMPTY_FORM = {
  basePackageId: '', name: '', activityType: 'gym', categoryId: '', duration: '1 month',
  accessType: 'unlimited', sessionLimit: '',
  price: '', freezeLimitDays: '0', invitationLimit: '0', renewalDiscountPercent: '0',
  description: '', pricePaid: '', discountPercent: '0', startDate: '', endDate: '', reason: '',
  paymentMode: 'full', settleBy: '', depositPaidAt: '', depositPercent: '', paymentMethod: 'cash',
  installmentDueMode: 'equal_splits', installmentDayOfMonth: '1', installmentCount: '2',
  installmentRows: [
    { agreedPercent: '50', agreedAmount: '' },
    { agreedPercent: '50', agreedAmount: '' },
  ],
  shareAsShared: false,
  sharePartners: [emptySharePartnerSlot()],
  promotions: [],
};

function resolveFormSharedMemberCount(catalogPkg, shareAsShared) {
  if (catalogPkg?.isShared) {
    return Math.min(10, Math.max(2, Number(catalogPkg.sharedMemberCount) || 2));
  }
  if (shareAsShared) return 2;
  return 2;
}

function sharedPackageHint(t, { catalogIsShared, accessType, sharedMemberCount }) {
  if (catalogIsShared) {
    return accessType === 'sessions'
      ? t('This catalog package is shared by default ({count} members). Sessions share one visit pool for the full period.', { count: sharedMemberCount })
      : t('This catalog package is shared by default ({count} members). Unlimited length is split equally across members.', { count: sharedMemberCount });
  }
  return accessType === 'sessions'
    ? t('All holders stay active and share one pool of sessions, freeze days, and invitations for the full period.')
    : t('Unlimited check-ins: membership length is split equally across {count} members (same start, shorter end).', { count: sharedMemberCount });
}

function ensureSharePartnerSlots(slots, partnerCount) {
  const needed = Math.max(1, partnerCount);
  const current = Array.isArray(slots) ? slots : [];
  if (current.length === needed) return current;
  if (current.length > needed) return current.slice(0, needed);
  return [
    ...current,
    ...Array.from({ length: needed - current.length }, () => emptySharePartnerSlot()),
  ];
}

function buildSharePartnersPayload(form) {
  return (form.sharePartners || []).map((slot) => {
    if (slot.mode === 'new') {
      return {
        mode: 'new',
        name: slot.name?.trim() || undefined,
        phone: slot.phone?.trim() || undefined,
      };
    }
    return {
      mode: 'existing',
      systemId: slot.systemId?.trim() || undefined,
    };
  });
}

function validateSharePartnersForm(form, t, sharedMemberCount) {
  const needed = Math.max(1, (Number(sharedMemberCount) || 2) - 1);
  const slots = form.sharePartners || [];
  if (slots.length !== needed) {
    return t('Enter all {count} share partners.', { count: needed });
  }
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    const label = t('Partner {n}', { n: i + 1 });
    if (slot.mode === 'new') {
      if (!slot.name?.trim() || !slot.phone?.trim()) {
        return t('{label}: enter name and phone.', { label });
      }
    } else if (!slot.systemId?.trim()) {
      return t('{label}: enter system ID.', { label });
    }
  }
  return null;
}

function SharePartnersFields({ form, setForm, t, sharedMemberCount, disabled = false }) {
  const partnerCount = Math.max(1, (Number(sharedMemberCount) || 2) - 1);
  const slots = ensureSharePartnerSlots(form.sharePartners, partnerCount);

  const updateSlot = (index, patch) => {
    const next = ensureSharePartnerSlots(form.sharePartners, partnerCount).map((slot, i) => (
      i === index ? { ...slot, ...patch } : slot
    ));
    setForm((f) => ({ ...f, sharePartners: next }));
  };

  return (
    <>
      <div style={{ fontSize: 12, color: 'var(--t3)' }}>
        {t('Enter all {count} share partners for this package.', { count: partnerCount })}
      </div>
      {slots.map((slot, index) => (
        <div
          key={`share-partner-${index}`}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            paddingTop: index ? 10 : 0,
            borderTop: index ? '1px solid var(--border)' : 'none',
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--t2)' }}>
            {t('Partner {n}', { n: index + 1 })}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Btn
              type="button"
              size="xs"
              variant={slot.mode === 'existing' ? 'primary' : 'outline'}
              disabled={disabled}
              onClick={() => updateSlot(index, { mode: 'existing' })}
            >
              {t('System ID')}
            </Btn>
            <Btn
              type="button"
              size="xs"
              variant={slot.mode === 'new' ? 'primary' : 'outline'}
              disabled={disabled}
              onClick={() => updateSlot(index, { mode: 'new' })}
            >
              {t('New person')}
            </Btn>
          </div>
          {slot.mode === 'existing' ? (
            <Input
              label={t('Share partner system ID')}
              value={slot.systemId}
              disabled={disabled}
              onChange={(e) => updateSlot(index, { systemId: e.target.value })}
              placeholder={t('S100')}
            />
          ) : (
            <div className="grid-2">
              <Input
                label={t('Share partner name')}
                value={slot.name}
                disabled={disabled}
                onChange={(e) => updateSlot(index, { name: e.target.value })}
              />
              <Input
                label={t('Share partner phone')}
                value={slot.phone}
                disabled={disabled}
                onChange={(e) => updateSlot(index, { phone: e.target.value })}
              />
            </div>
          )}
        </div>
      ))}
    </>
  );
}

function defaultInstallmentRows(count = 2) {
  const n = Math.max(2, Math.min(24, Math.floor(Number(count) || 2)));
  return Array.from({ length: n }, () => ({ agreedPercent: '', agreedAmount: '' }));
}

function buildPaymentPlanPayload(form) {
  const listPrice = Number(form.price) || 0;
  const paidNow = Number(form.pricePaid) || 0;
  // Paying the full package price is a full payment — never persist deposit metadata.
  if (form.paymentMode === 'deposit' && listPrice > 0 && paidNow + 0.001 >= listPrice) {
    return {
      mode: 'full',
      listPrice: listPrice || undefined,
      method: form.paymentMethod || undefined,
    };
  }
  if (form.paymentMode === 'deposit') {
    const payload = {
      mode: 'deposit',
      listPrice: listPrice || undefined,
      method: form.paymentMethod || undefined,
      deposit: {
        initialPaid: paidNow || undefined,
        initialPaidAt: form.depositPaidAt || undefined,
        settleByMode: 'date',
        settleBy: form.settleBy || undefined,
      },
    };
    if (form.depositPercent !== '' && form.depositPercent != null) {
      payload.deposit.initialPercent = Number(form.depositPercent);
    }
    return payload;
  }
  if (form.paymentMode === 'installments') {
    const rows = (form.installmentRows || []).map((row) => {
      const out = {};
      if (row.agreedAmount !== '' && row.agreedAmount != null) out.agreedAmount = Number(row.agreedAmount);
      if (row.agreedPercent !== '' && row.agreedPercent != null) out.agreedPercent = Number(row.agreedPercent);
      return out;
    });
    return {
      mode: 'installments',
      listPrice: Number(form.price) || undefined,
      method: form.paymentMethod || undefined,
      installmentScheduleMeta: {
        dueMode: form.installmentDueMode === 'fixed_day_of_month' ? 'fixed_day_of_month' : 'equal_splits',
        dayOfMonth: form.installmentDueMode === 'fixed_day_of_month'
          ? Number(form.installmentDayOfMonth) || 1
          : undefined,
        count: rows.length || Number(form.installmentCount) || 2,
      },
      installments: rows,
    };
  }
  // Full payment — still persist method on a settled paymentPlan ledger.
  return {
    mode: 'full',
    listPrice: Number(form.price) || undefined,
    method: form.paymentMethod || undefined,
  };
}

function validateInstallmentForm(form, t) {
  if (form.paymentMode !== 'installments') return null;
  const rows = form.installmentRows || [];
  if (rows.length < 2) return t('Installments require at least 2 payments.');
  if (form.installmentDueMode === 'fixed_day_of_month') {
    const day = Number(form.installmentDayOfMonth);
    if (!(day >= 1 && day <= 28)) return t('Day of month must be between 1 and 28.');
  }
  const listPrice = Number(form.price) || 0;
  let explicitSum = 0;
  let blank = 0;
  for (const row of rows) {
    const hasAmt = row.agreedAmount !== '' && row.agreedAmount != null && !Number.isNaN(Number(row.agreedAmount));
    const hasPct = row.agreedPercent !== '' && row.agreedPercent != null && !Number.isNaN(Number(row.agreedPercent));
    if (hasAmt) explicitSum += Number(row.agreedAmount);
    else if (hasPct && listPrice > 0) explicitSum += (listPrice * Number(row.agreedPercent)) / 100;
    else blank += 1;
  }
  if (blank === 0 && listPrice > 0 && Math.abs(explicitSum - listPrice) > 0.05) {
    return t('Installment amounts must add up to the package price ({price}).', { price: listPrice });
  }
  if (blank > 0 && explicitSum - listPrice > 0.05) {
    return t('Installment amounts exceed the package price.');
  }
  return null;
}

function isClosedSubscription(sub) {
  if (!sub) return true;
  if (Number(sub.refundAmount) > 0) return true;
  return Boolean(
    sub.refunded
    || sub.cancelled
    || sub.subscriptionStatus === 'cancelled'
    || sub.subscriptionStatus === 'completed'
  );
}

function isSessionPackage(pkgOrSub) {
  const pkg = pkgOrSub?.packageSnapshot || pkgOrSub?.package || pkgOrSub;
  return pkg?.accessType === 'sessions';
}

function sessionProgress(sub) {
  const pkg = sub?.packageSnapshot ?? sub?.package ?? {};
  if (pkg.accessType !== 'sessions') return null;
  const total = Math.max(0, Number(pkg.sessionLimit) || 0);
  const used = Math.max(0, Number(sub.sessionsUsed) || 0);
  const left = Math.max(0, total - used);
  return { total, used, left };
}

function subscriptionDisplayStatus(sub, now = new Date()) {
  if (!sub) return 'expired';
  if (sub.reviewStatus === 'denied' || Number(sub.refundAmount) > 0 || sub.refunded) {
    return sub.reviewStatus === 'denied' ? 'denied' : 'expired';
  }
  if (sub.cancelled || sub.subscriptionStatus === 'cancelled') return 'cancelled';
  if (sub.subscriptionStatus === 'completed') return 'completed';
  if (sub.subscriptionStatus === 'expired') return 'expired';
  if (sub.endDate && new Date(sub.endDate) <= now) return 'expired';
  if (isSessionPackage(sub)) {
    const progress = sessionProgress(sub);
    if (progress && progress.left <= 0) return 'completed';
  }
  if (sub.reviewStatus === 'under_review') return 'under_review';
  return sub.subscriptionStatus || 'active';
}

function isForfeitedCancellation(sub) {
  if (!sub || sub.refunded || Number(sub.refundAmount) > 0) return false;
  return Boolean(String(sub.cancelReason || '').trim());
}

function isTransferredAway(sub) {
  return Boolean(sub?.transferredTo);
}

function subscriptionActivityType(sub) {
  return sub?.packageSnapshot?.activityType || sub?.package?.activityType || 'gym';
}

function subscriptionCategoryId(sub) {
  const raw = sub?.packageSnapshot?.categoryId ?? sub?.package?.categoryId ?? null;
  if (raw == null || raw === '') return null;
  return String(raw._id || raw);
}

function sameCategoryId(a, b) {
  const left = a == null || a === '' ? null : String(a._id || a);
  const right = b == null || b === '' ? null : String(b._id || b);
  return left === right;
}

function packageActivityLabel(t, pkg) {
  if (!pkg) return '—';
  const type = pkg.activityType || 'gym';
  if (type !== 'sessions') return t(type);
  const catName = pkg.categoryId?.name || pkg.categoryName;
  return catName ? `${t('sessions')} · ${catName}` : t('sessions');
}

/** Next start defaults from the open package in the same activity line only. */
function defaultPackageStart(member, activityType = 'gym', categoryId = null) {
  const open = [...(member.subscriptions || [])].reverse().find((sub) => {
    if (isClosedSubscription(sub)) return false;
    if (subscriptionActivityType(sub) !== activityType) return false;
    if (activityType === 'sessions') {
      return sameCategoryId(subscriptionCategoryId(sub), categoryId);
    }
    return true;
  });
  if (!open?.endDate) return '';
  const currentEnd = new Date(open.endDate);
  return currentEnd > new Date() ? toLocalDateString(currentEnd) : '';
}

export default function PackagesTab({ member, user, onRefresh }) {
  const { t } = useI18n();
  const { isActive, currentStep } = useWalkthrough();
  const [tab, setTab] = useState('packages'); // 'packages' | 'pt-sessions'

  useEffect(() => {
    if (!isActive || !currentStep) return undefined;
    const showSessions = currentStep.target === 'pt-sessions-panel' || currentStep.reveal === 'pt-sessions';
    const showPackages = currentStep.memberTab === 'packages'
      && currentStep.target !== 'package-subtabs'
      && !showSessions;
    if (!showSessions && !showPackages) return undefined;
    const frame = requestAnimationFrame(() => setTab(showSessions ? 'pt-sessions' : 'packages'));
    return () => cancelAnimationFrame(frame);
  }, [isActive, currentStep]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Sub-tabs */}
      <ScrollStrip
        activeKey={tab}
        scrollStyle={{ borderBottom: '1px solid var(--border)' }}
        scrollProps={{ 'data-walkthrough': 'package-subtabs', role: 'tablist' }}
      >
        {[
          { id: 'packages', label: t('Packages') },
          { id: 'pt-sessions', label: t('Private Sessions') },
        ].map(st => (
          <button key={st.id} type="button" role="tab" aria-selected={tab === st.id} onClick={() => setTab(st.id)} style={{
            padding: '8px 18px', background: 'none', border: 'none',
            borderBottom: `2px solid ${tab === st.id ? 'var(--navy)' : 'transparent'}`,
            marginBottom: -1,
            color: tab === st.id ? 'var(--t1)' : 'var(--t3)',
            fontSize: 13, fontWeight: tab === st.id ? 700 : 400,
            cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap',
            transition: 'color 0.12s',
          }}
            onMouseEnter={e => { if (tab !== st.id) e.currentTarget.style.color = 'var(--t2)'; }}
            onMouseLeave={e => { if (tab !== st.id) e.currentTarget.style.color = 'var(--t3)'; }}
          >{st.label}</button>
        ))}
      </ScrollStrip>

      {tab === 'packages' && <PackagesContent member={member} user={user} onRefresh={onRefresh} />}
      {tab === 'pt-sessions' && <PTSessionsContent member={member} user={user} onRefresh={onRefresh} />}
    </div>
  );
}

// ── Private Sessions Sub-tab ──────────────────────────────────────────────────
function PTSessionsContent({ member, user, onRefresh }) {
  const { t } = useI18n();
  const { fmtNumber } = useFormat();
  const { fmtDate, fmtDateTime } = useMemberDates();
  const { currency = 'EGP' } = useTenant() || {};
  const money = (n) => `${currency} ${fmtNumber(n)}`;
  const [sessions, setSessions] = useState('');
  const [startDate, setStartDate] = useState(toLocalDateString());
  const [durationMonths, setDurationMonths] = useState('');
  const [pricePaid, setPricePaid] = useState('');
  const [loading, setLoading] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);

  // PT refund
  const [showPTRefundModal, setShowPTRefundModal] = useState(false);
  const [ptRefundAmount, setPTRefundAmount]       = useState('');
  const [ptRefundReason, setPTRefundReason]       = useState('');
  const [ptRefunding, setPTRefunding]             = useState(false);

  const canAdd = ['Owner', 'Accountant', 'Coach', 'Head Coach'].includes(user?.role);
  const canRefund = ['Owner', 'Accountant', 'General Manager'].includes(user?.role);

  const ptSubs = member.pt_subscriptions ?? [];
  const latestSub = [...ptSubs].reverse().find((sub) => !(sub.refunded === true || Number(sub.refundAmount) > 0)) || null;
  const totalSessions = member.PT_sessions ?? 0;
  const usedSessions  = member.used_PT_sessions ?? 0;
  const remaining     = totalSessions - usedSessions;
  const ptStart = member.PT_sessions_startDate;
  const ptEnd   = member.PT_sessions_expDate;

  const handleAdd = async () => {
    const num = Number(sessions);
    if (!num || num <= 0 || !Number.isInteger(num)) { toast.error(t('Enter a valid whole number of sessions')); return; }
    const months = Number(durationMonths);
    if (!months || months <= 0) { toast.error(t('Enter a valid duration in months')); return; }
    if (!startDate || isNaN(Date.parse(startDate))) { toast.error(t('Valid start date is required')); return; }
    const paid = Number(pricePaid);
    if (pricePaid !== '' && (isNaN(paid) || paid < 0)) { toast.error(t('Price paid must be a non-negative number')); return; }
    setLoading(true);
    try {
      await addPTSessions(memberLookupId(member), {
        numberOfSessions: num,
        startDate,
        durationMonths: months,
        pricePaid: Number(pricePaid) || 0,
      });
      toast.success(t('Added {count} private session(s)', { count: num }));
      setSessions('');
      setDurationMonths('');
      setPricePaid('');
      setShowAddModal(false);
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message || t('Failed to add sessions'));
    } finally { setLoading(false); }
  };

  const handlePTRefund = async () => {
    const amount = Number(ptRefundAmount);
    if (!amount || amount <= 0) { toast.error(t('Enter a valid refund amount')); return; }
    const lastPTSub = member.pt_subscriptions?.at(-1);
    const maxRefund = (lastPTSub?.pricePaid ?? 0) - (lastPTSub?.refundAmount ?? 0);
    if (amount > maxRefund) {
      toast.error(t('Refund amount cannot exceed maximum refundable ({amount})', { amount: money(maxRefund) }));
      return;
    }
    setPTRefunding(true);
    try {
      const res = await refundPTSessions(member._id, amount, ptRefundReason.trim() || undefined);
      toast.success(res.data.message ?? t('PT sessions refund issued successfully'));
      setShowPTRefundModal(false);
      setPTRefundAmount('');
      setPTRefundReason('');
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('PT refund failed.'));
    } finally { setPTRefunding(false); }
  };

  const activeDetails = totalSessions > 0 ? [
    { label: t('Total Sessions'), value: totalSessions },
    { label: t('Used'), value: usedSessions },
    { label: t('Remaining'), value: remaining },
    { label: t('Start'), value: ptStart ? fmtDate(ptStart) : '—' },
    { label: t('Expiry'), value: ptEnd ? fmtDate(ptEnd) : '—' },
    { label: t('Duration'), value: latestSub ? monthsLabel(t, latestSub.durationMonths) : '—' },
    { label: t('Price Paid'), value: latestSub?.pricePaid ? money(latestSub.pricePaid) : '—' },
    { label: t('Status'), value: <Badge status={remaining > 0 && ptEnd && new Date(ptEnd) > new Date() ? 'active' : 'expired'} /> },
    { label: t('Coach'), value: member.current_couch?.name ?? '—' },
  ] : [];

  return (
    <div data-walkthrough="pt-sessions-panel" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

      {/* Active Sessions Card */}
      <Card>
        <CardHeader title={t('Active Private Sessions')}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {canRefund && (member.pt_subscriptions?.length ?? 0) > 0 && (
              <Btn variant="outline" size="xs" onClick={() => setShowPTRefundModal(true)}><Banknote size={14} aria-hidden /> {t('Refund')}</Btn>
            )}
            {canAdd && (
              <Btn size="xs" onClick={() => setShowAddModal(true)}>{t('+ Add Sessions')}</Btn>
            )}
          </div>
        </CardHeader>

        {totalSessions === 0
          ? <EmptyState message={t('No active private sessions')} sub={canAdd ? t('Click + Add Sessions to assign PT sessions to this member.') : t('No private sessions assigned yet.')} />
          : <div style={{
              display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 1,
              background: 'var(--border)', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden',
            }}>
              {activeDetails.map(d => (
                <div key={d.label} style={{ background: 'var(--card)', padding: '10px 14px' }}>
                  <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', color: 'var(--t4)', marginBottom: 4 }}>{d.label}</div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--t1)' }}>{d.value ?? '—'}</div>
                </div>
              ))}
            </div>
        }
      </Card>

      {/* Session History Table */}
      <Card noPad>
        <CardHeader title={t('Session History ({count})', { count: ptSubs.length })} />
        {!ptSubs.length ? <EmptyState message={t('No session records yet')} /> :
          <Table headers={['#', t('Sessions'), t('Duration'), t('Start'), t('Expiry'), t('Price Paid'), t('Coach'), t('Date Added'), t('Refund')]}>
            {[...ptSubs].reverse().map((sub, i) => {
              const isPTRefunded = sub.refunded === true || (sub.refundAmount ?? 0) > 0;
              return (
              <tr key={sub._id ?? i} className="tbl-row" style={{ borderBottom: '1px solid var(--border)', background: isPTRefunded ? 'var(--red-bg)' : 'transparent' }}>
                <td style={{ padding: '10px 14px', fontSize: 11, color: 'var(--t4)', fontFamily: 'monospace' }}>{ptSubs.length - i}</td>
                <td style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600, color: 'var(--t1)' }}>{sub.sessions}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{monthsLabel(t, sub.durationMonths)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{fmtDate(sub.startDate)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{fmtDate(sub.endDate)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, fontWeight: 700 }}>
                  {isPTRefunded ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ textDecoration: 'line-through', color: 'var(--t4)', fontWeight: 400 }}>{sub.pricePaid ? money(sub.pricePaid) : '—'}</span>
                      <span style={{ color: 'var(--green)' }}>{money((sub.pricePaid ?? 0) - (sub.refundAmount ?? 0))}</span>
                    </div>
                  ) : (
                    <span style={{ color: 'var(--green)' }}>{sub.pricePaid ? money(sub.pricePaid) : '—'}</span>
                  )}
                </td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{member.current_couch?.name ?? '—'}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t3)' }}>{fmtDateTime(sub.createdAt)}</td>
                <td style={{ padding: '10px 14px' }}>
                  {isPTRefunded ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4,
                        fontSize: 11, fontWeight: 700,
                        background: 'var(--red-bg)', color: 'var(--red)',
                        border: '1px solid var(--red-bd)',
                        padding: '2px 8px', borderRadius: 4,
                      }}><CornerDownLeft size={12} aria-hidden /> {t('Refunded')}</span>
                      {sub.refundAmount > 0 && (
                        <span dir="ltr" style={{ fontSize: 11, color: 'var(--red)', fontWeight: 600, unicodeBidi: 'isolate' }}>−{money(sub.refundAmount)}</span>
                      )}
                    </div>
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--t4)' }}>—</span>
                  )}
                </td>
              </tr>
              );
            })}
          </Table>
        }
      </Card>

      {/* Add Sessions Modal */}
      <Modal open={showAddModal} onClose={() => !loading && setShowAddModal(false)} title={t('Add Private Sessions')} size="md"
        footer={<>
          <Btn variant="ghost" size="sm" onClick={() => setShowAddModal(false)} disabled={loading}>{t('Cancel')}</Btn>
          <Btn size="sm" onClick={handleAdd} disabled={loading}>
            {loading ? <Spinner size="sm" /> : t('Add Sessions')}
          </Btn>
        </>}
      >
        <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 16, lineHeight: 1.6 }}>
          {rich(t('Add PT sessions to {member}. Duration in months (e.g. 1, 2.5, 3). Half months = 15 days.'), { member: <strong><bdi>{member.name}</bdi></strong> })}
        </p>
        <div className="grid-2-form">
          <Input
            label={t('Number of Sessions *')}
            type="number" min="1"
            value={sessions}
            onChange={e => setSessions(e.target.value)}
            placeholder={t('e.g. 10')}
          />
          <Input
            label={t('Start Date *')}
            type="date"
            value={startDate}
            onChange={e => setStartDate(e.target.value)}
          />
          <Input
            label={t('Duration (months) *')}
            type="number" min="0.5" step="0.5"
            value={durationMonths}
            onChange={e => setDurationMonths(e.target.value)}
            placeholder={t('e.g. 2.5')}
          />
          <Input
            label={t('Price Paid ({currency})', { currency })}
            type="number" min="0"
            value={pricePaid}
            onChange={e => setPricePaid(e.target.value)}
            placeholder={t('e.g. 500')}
          />
        </div>
      </Modal>

      {/* PT Refund Modal */}
      <Modal open={showPTRefundModal} onClose={() => !ptRefunding && setShowPTRefundModal(false)} title={t('Refund Private Sessions')} size="sm"
        footer={<>
          <Btn variant="ghost" size="sm" onClick={() => setShowPTRefundModal(false)} disabled={ptRefunding}>{t('Cancel')}</Btn>
          <Btn variant="danger" size="sm" onClick={handlePTRefund} disabled={ptRefunding}>
            {ptRefunding ? <Spinner size="sm" /> : t('Confirm Refund')}
          </Btn>
        </>}
      >
        <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 14, lineHeight: 1.6 }}>
          {rich(t('Any amount cancels the last PT pack for {member}. Sessions from that pack are removed once. Another refund on the same sale only returns money still left.'), { member: <strong><bdi>{member.name}</bdi></strong> })}
        </p>
        {(() => {
          const lastPTSub = member.pt_subscriptions?.at(-1);
          const pricePaidVal = lastPTSub?.pricePaid ?? 0;
          const alreadyRefunded = lastPTSub?.refundAmount ?? 0;
          const maxRefund = pricePaidVal - alreadyRefunded;
          return (
            <div style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '10px 12px', marginBottom: 14, fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Price Paid')}</span>
                <span style={{ fontWeight: 700 }}>{fmtNumber(pricePaidVal)} {currency}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Sessions')}</span>
                <span style={{ fontWeight: 700 }}>{lastPTSub?.sessions ?? 0}</span>
              </div>
              {alreadyRefunded > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Already Refunded')}</span>
                  <span style={{ color: 'var(--red)', fontWeight: 700 }}>{fmtNumber(alreadyRefunded)} {currency}</span>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--border)', paddingTop: 4 }}>
                <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Max Refundable')}</span>
                <span style={{ color: 'var(--green)', fontWeight: 700 }}>{fmtNumber(maxRefund)} {currency}</span>
              </div>
            </div>
          );
        })()}
        <Input
          label={t('Refund Amount ({currency}) *', { currency })}
          type="number" min="1"
          value={ptRefundAmount}
          onChange={e => setPTRefundAmount(e.target.value)}
          placeholder={t('Enter amount to refund')}
        />
        <Input
          label={t('Reason (optional)')}
          value={ptRefundReason}
          onChange={e => setPTRefundReason(e.target.value)}
          placeholder={t('e.g. Member cancelled sessions')}
        />
      </Modal>
    </div>
  );
}

// ── Packages Sub-tab (original content) ───────────────────────────────────────
function PackagesContent({ member, user, onRefresh }) {
  const { t } = useI18n();
  const { fmtNumber } = useFormat();
  const { fmtDate, fmtDateTime } = useMemberDates();
  const { currency = 'EGP', tenant } = useTenant() || {};
  const money = (n) => `${currency} ${fmtNumber(n)}`;
  const defaultTransferFee = tenant?.settings?.packageTransferFee ?? 0;
  const [pending, setPending] = useState(null);
  const [loadingPending, setLoadingPending] = useState(true);
  const [showAddPackage, setShowAddPackage] = useState(false);
  const [packageMode, setPackageMode] = useState('add');
  // Opened from the App inbox: "Sell package" for an order a member placed in the app.
  const [searchParams, setSearchParams] = useSearchParams();
  const [appOrder, setAppOrder] = useState(null);
  useTourReveal('add-package', () => { setPackageMode('add'); setShowAddPackage(true); }, () => setShowAddPackage(false));
  useTourReveal('upgrade-package', () => { setPackageMode('upgrade'); setShowAddPackage(true); }, () => setShowAddPackage(false));
  useTourReveal('refund-package', () => setShowRefundModal(true), () => setShowRefundModal(false));
  const [showAcceptModal, setShowAcceptModal] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [settlementSub, setSettlementSub] = useState(null);

  // Refund package
  const [showRefundModal, setShowRefundModal] = useState(false);
  const [refundAmount, setRefundAmount]       = useState('');
  const [refundReason, setRefundReason]       = useState('');
  const [refunding, setRefunding]             = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [contractSub, setContractSub] = useState(null);
  const [editSub, setEditSub] = useState(null);
  const [cancelReason, setCancelReason]       = useState('');
  const [cancelling, setCancelling]           = useState(false);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [transferFee, setTransferFee] = useState('');
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [recipientMode, setRecipientMode] = useState('existing');
  const [recipientSystemId, setRecipientSystemId] = useState('');
  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newGender, setNewGender] = useState('');
  const [newBirthdate, setNewBirthdate] = useState('');
  const [transferring, setTransferring] = useState(false);
  useTourReveal('cancel-package', () => setShowCancelModal(true), () => setShowCancelModal(false));
  useTourReveal(
    'transfer-package',
    () => {
      setTransferFee(String(defaultTransferFee ?? 0));
      setSaveAsDefault(false);
      setRecipientMode('existing');
      setShowTransferModal(true);
    },
    () => setShowTransferModal(false),
  );
  useTourReveal(
    'settle-payment-plan',
    () => {
      const openPlanSub = (member.subscriptions || []).find((s) => (
        s
        && ['active', 'pending', 'frozen'].includes(s.status)
        && ['deposit', 'installments'].includes(s.paymentPlan?.mode)
        && !['settled', 'waived', 'cancelled'].includes(s.paymentPlan?.status)
      ));
      if (openPlanSub) setSettlementSub(openPlanSub);
    },
    () => setSettlementSub(null),
  );

  const isSalesManager = user?.role === 'Sales Manager';
  const isSales = user?.role === 'Sales';
  const isAccountant = user?.role === 'Accountant';
  const isOwner = user?.role === 'Owner';
  const isGM = user?.role === 'General Manager';
  const canBypassPackageApproval = hasAccess(user, 'bypass_package_approval');
  const canRequestPackage = hasAccess(user, 'request_package') || isSales || isSalesManager;
  const canReviewException = hasAccess(user, 'package_approvals')
    || isAccountant || isOwner || isGM;
  const canAssignPackageDirectly = isAccountant || isOwner || isGM || canBypassPackageApproval;
  const canCreateCatalogPackage = hasAccess(user, 'packages_create');
  const canAddPackage = canRequestPackage || isAccountant || isOwner || isGM || canBypassPackageApproval;

  useEffect(() => {
    const orderId = searchParams.get('appOrder');
    if (!orderId || !canAddPackage) return;
    setAppOrder({
      id: orderId,
      packageId: searchParams.get('package') || '',
      // InstaPay orders arrive already checked by staff: record them as a transfer.
      // Card orders were paid in the app but could not start by themselves: record them as Visa.
      paymentMethod: { instapay: 'instapay_bank_transfer', card: 'visa' }[searchParams.get('pay')] || null,
    });
    setPackageMode('add');
    setShowAddPackage(true);
    const next = new URLSearchParams(searchParams);
    next.delete('appOrder');
    next.delete('package');
    next.delete('pay');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, canAddPackage]);
  const requestOnly = canRequestPackage && !canAssignPackageDirectly;
  const canRefund = isOwner || isAccountant || isGM;
  const canTransfer = isOwner || isAccountant || isGM;
  const canEditSubscription = isOwner || isGM || isSalesManager;
  const canManageDeposit = isOwner || isGM || isSalesManager || isAccountant;
  const memberKey = memberLookupId(member);

  const fetchPending = useCallback(async () => {
    setLoadingPending(true);
    try {
      const res = await getMemberPendingException(memberKey);
      setPending(res.data?.request ?? null);
    } catch {
      setPending(null);
    } finally {
      setLoadingPending(false);
    }
  }, [memberKey]);

  useEffect(() => { fetchPending(); }, [fetchPending]);

  const handleRefundPackage = async () => {
    const amount = Number(refundAmount);
    if (!amount || amount <= 0) { toast.error(t('Enter a valid refund amount')); return; }
    const lastSub = member.subscriptions?.at(-1);
    const maxRefund = (lastSub?.pricePaid ?? 0) - (lastSub?.refundAmount ?? 0);
    if (amount > maxRefund) {
      toast.error(t('Refund amount cannot exceed maximum refundable ({amount})', { amount: money(maxRefund) }));
      return;
    }
    setRefunding(true);
    try {
      const res = await refundMember(member._id, amount, refundReason.trim() || undefined);
      toast.success(res.data.message ?? t('Refund issued successfully'));
      setShowRefundModal(false);
      setRefundAmount('');
      setRefundReason('');
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Refund failed.'));
    } finally { setRefunding(false); }
  };

  const openTransfer = () => {
    setTransferFee(String(defaultTransferFee ?? 0));
    setSaveAsDefault(false);
    setRecipientMode('existing');
    setRecipientSystemId('');
    setNewName('');
    setNewPhone('');
    setNewGender('');
    setNewBirthdate('');
    setShowTransferModal(true);
  };

  const handleTransferPackage = async () => {
    const fee = Number(transferFee);
    if (!Number.isFinite(fee) || fee < 0) { toast.error(t('Enter a valid transfer fee')); return; }
    const payload = { transferFee: fee, saveAsDefault };
    if (recipientMode === 'existing') {
      if (!recipientSystemId.trim()) { toast.error(t('Enter a system ID')); return; }
      payload.recipientSystemId = recipientSystemId.trim();
    } else {
      if (!newName.trim() || !newPhone.trim()) { toast.error(t('Name and phone are required')); return; }
      payload.name = newName.trim();
      payload.phones = newPhone.trim();
      if (newGender) payload.gender = newGender;
      if (newBirthdate) payload.birthdate = newBirthdate;
    }
    setTransferring(true);
    try {
      const res = await transferMemberPackage(member._id, payload);
      toast.success(res.data.message ?? t('Package transferred'));
      if (saveAsDefault && res.data.defaultFeeSaved === false) {
        toast.error(t('The package moved, but the gym default fee was not saved.'));
      }
      setShowTransferModal(false);
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Transfer failed.'));
    } finally { setTransferring(false); }
  };

  const handleCancelPackage = async () => {
    const reason = cancelReason.trim();
    if (!reason) { toast.error(t('A cancellation reason is required')); return; }
    setCancelling(true);
    try {
      const res = await cancelMemberPackage(member._id, reason);
      toast.success(res.data.message ?? t('Package cancelled'));
      setShowCancelModal(false);
      setCancelReason('');
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Cancellation failed.'));
    } finally { setCancelling(false); }
  };

  const handleReview = async () => {
    if (!confirm) return;
    setActionLoading(true);
    try {
      await updatePackageExceptionStatus(confirm.id, confirm.status, confirm.reviewNote);
      toast.success(confirm.status === 'accepted' ? t('Package confirmed.') : t('Package declined.'));
      setConfirm(null);
      fetchPending();
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Action failed.'));
    } finally {
      setActionLoading(false);
    }
  };

  const handleAccept = async () => {
    if (!pending) return;
    setActionLoading(true);
    try {
      await updatePackageExceptionStatus(pending._id, 'accepted');
      toast.success(t('Package confirmed.'));
      setShowAcceptModal(false);
      fetchPending();
      onRefresh?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Action failed.'));
    } finally {
      setActionLoading(false);
    }
  };

  const purchasedPkg = (sub) => sub?.packageSnapshot ?? sub?.package;

  const packageDetails = (sub) => {
    const pkg = purchasedPkg(sub);
    if (!pkg || !sub) return [];
    const progress = sessionProgress(sub);
    const rows = [
      { label: t('Package'),          value: pkg.name },
      { label: t('Activity'),         value: packageActivityLabel(t, pkg) },
      { label: t('Duration'),         value: packageDurationLabel(t, pkg.duration) },
      { label: t('Access Type'),      value: pkg.accessType === 'sessions' ? t('Session-based') : t('Unlimited check-ins') },
      { label: t('Created At'),       value: fmtDateTime(sub.createdAt) },
      { label: t('Start'),            value: fmtDate(sub.startDate) },
      { label: t('Expiry'),           value: fmtDate(sub.endDate) },
      { label: t('Price Paid'),       value: money(sub.pricePaid) },
      ...(sub.paymentPlan?.mode === 'full' ? [
        { label: t('Payment plan'), value: t('Full payment') },
        { label: t('Payment method'), value: paymentMethodLabel(sub.paymentPlan.payments?.[0]?.method, t) },
      ] : []),
      ...(sub.paymentPlan?.mode === 'deposit' && !['settled', 'waived', 'cancelled'].includes(sub.paymentPlan.status) ? [
        { label: t('Payment plan'), value: t('Deposit') },
        { label: t('Balance due'), value: money(sub.paymentPlan.balanceDue ?? 0) },
        {
          label: t('1st deposit date'),
          value: fmtDate(sub.paymentPlan.deposit?.initialPaidAt || sub.paymentPlan.payments?.find((p) => p.kind === 'deposit_initial')?.at),
        },
        { label: t('Expected 2nd deposit'), value: fmtDate(sub.paymentPlan.deposit?.settleBy) },
        {
          label: t('Deposit status'),
          value: sub.paymentPlan.status === 'overdue'
            ? t('Late on 2nd deposit')
            : planStatusLabel(t, sub.paymentPlan.status),
        },
        { label: t('Payment method'), value: paymentMethodLabel(sub.paymentPlan.payments?.[0]?.method, t) },
      ] : []),
      ...(sub.paymentPlan?.mode === 'deposit' && ['settled', 'waived'].includes(sub.paymentPlan.status) ? [
        { label: t('Payment plan'), value: t('Full payment') },
        { label: t('Payment method'), value: paymentMethodLabel(sub.paymentPlan.payments?.[0]?.method, t) },
      ] : []),
      ...(sub.paymentPlan?.mode === 'installments' ? [
        { label: t('Payment plan'), value: t('Installments') },
        { label: t('Balance due'), value: money(sub.paymentPlan.balanceDue ?? 0) },
        { label: t('Installments'), value: String(sub.paymentPlan.installments?.length || 0) },
        { label: t('Plan status'), value: planStatusLabel(t, sub.paymentPlan.status) },
        { label: t('Payment method'), value: paymentMethodLabel(sub.paymentPlan.payments?.[0]?.method, t) },
      ] : []),
      { label: t('Discount'),         value: sub.discountPercent ? `${sub.discountPercent}%` : t('None') },
      { label: t('Freeze Limit'),     value: t('{count} days', { count: pkg.freezeLimitDays ?? 0 }) },
      { label: t('Invitation Slots'), value: `${pkg.invitationLimit ?? 0}` },
      { label: t('Renewal Discount'), value: pkg.renewalDiscountPercent ? `${pkg.renewalDiscountPercent}%` : t('None') },
      { label: t('Exception'),        value: pkg.hasException ? t('Yes') : t('No') },
      { label: t('Shared'),           value: (pkg.isShared || sub.sharedGroupId)
        ? (pkg.accessType === 'sessions'
          ? t('Yes — {count} members, shared visit pool', {
            count: Math.min(10, Math.max(2, Number(pkg.sharedMemberCount) || 2)),
          })
          : t('Yes — {count} members, duration split', {
            count: Math.min(10, Math.max(2, Number(pkg.sharedMemberCount) || 2)),
          }))
        : t('No') },
      ...(sub.shareRole ? [{ label: t('Share role'), value: sub.shareRole === 'primary' ? t('Primary') : t('Secondary') }] : []),
      { label: t('Type'),             value: sub.transferredFrom ? t('Received by transfer from {name}', { name: sub.transferredFromName || t('another member') }) : sub.isUpgrade ? t('Upgrade') : sub.isRenewal ? t('Renewal') : t('New subscription') },
      { label: t('Sold By'),          value: sub.createdBy?.name },
      { label: t('Status'),           value: <Badge status={subscriptionDisplayStatus(sub)} /> },
    ];
    if (progress) {
      rows.splice(4, 0, {
        label: t('Sessions'),
        value: t('{left} out of {total} sessions', { left: progress.left, total: progress.total }),
      });
    }
    return rows;
  };

  const subs    = member.subscriptions ?? [];
  const now = new Date();
  const activeSubs = subs.filter((s) => {
    if (isClosedSubscription(s) || !s?.startDate || !s?.endDate) return false;
    return new Date(s.startDate) <= now && new Date(s.endDate) > now;
  });
  const activeSub = activeSubs.length ? activeSubs[activeSubs.length - 1] : null;
  const canUpgrade = canAddPackage && !loadingPending && !member.isBlocked && Boolean(activeSub);
  const pkg     = purchasedPkg(activeSub);

  const openPaymentPlans = subs.filter(
    (s) => !isClosedSubscription(s)
      && s.paymentPlan
      && ['deposit', 'installments'].includes(s.paymentPlan.mode)
      && !['settled', 'waived', 'cancelled'].includes(s.paymentPlan.status)
  );
  const hasPaymentPlanOverdue = openPaymentPlans.some(
    (s) => s.paymentPlan.status === 'overdue'
      || (s.paymentPlan.mode === 'deposit'
        && s.paymentPlan.deposit?.settleBy
        && new Date(s.paymentPlan.deposit.settleBy) <= now
        && Number(s.paymentPlan.balanceDue) > 0)
  );
  const hasOpenPaymentPlan = openPaymentPlans.some(
    (s) => Number(s.paymentPlan.balanceDue) > 0
  );
  const managePlanSub = openPaymentPlans[openPaymentPlans.length - 1]
    || (activeSub?.paymentPlan && ['deposit', 'installments'].includes(activeSub.paymentPlan.mode)
      ? activeSub
      : null);
  const canManagePaymentPlan = canManageDeposit
    && managePlanSub?.paymentPlan
    && ['deposit', 'installments'].includes(managePlanSub.paymentPlan.mode)
    && !['settled', 'waived', 'cancelled'].includes(managePlanSub.paymentPlan.status);

  // Find upcoming/scheduled package (start date is in the future)
  const upcomingSub = subs.find(s => !isClosedSubscription(s) && new Date(s.startDate) > now);
  const upcomingPkg = purchasedPkg(upcomingSub);
  const cancellableSub = activeSub || upcomingSub;
  const lastSale = subs.at(-1);
  const lastSaleForfeited = isForfeitedCancellation(lastSale);
  const lastSaleTransferred = isTransferredAway(lastSale);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {hasPaymentPlanOverdue && (
        <Alert type="danger">
          {t('Late on 2nd deposit. Package cannot be used until the remaining balance is settled.')}
        </Alert>
      )}
      {hasOpenPaymentPlan && !hasPaymentPlanOverdue && (
        <Alert type="warning">
          {t('Package is not usable until the 2nd deposit is paid. Start date will be the day the package is fully settled.')}
        </Alert>
      )}

      {!loadingPending && pending && (
        <Card style={{ borderColor: 'var(--amber-bd)' }}>
          <CardHeader title={t('Pending Package Assignment')}>
            <Badge status="pending" />
          </CardHeader>
          <Alert type="warning">
            {pending.notificationMessage ||
              (pending.hasException
                ? t('{user} added package {package} with exception to member {member}', { user: pending.proposedBy?.name, package: pending.name, member: member.name })
                : t('{user} requested package {package} for member {member}', { user: pending.proposedBy?.name, package: pending.name, member: member.name }))}
          </Alert>
          <div style={{ fontSize: 12, color: 'var(--t3)', marginBottom: 12 }}>
            {pending.hasException
              ? t("This request includes custom exception terms and is waiting for Owner, GM, or Accountant approval before it is added to this member's profile.")
              : t("This package request is waiting for Owner, GM, or Accountant approval before it is added to this member's profile.")}
          </div>
          <PackageFormFields form={requestToForm(pending)} readOnly makeException={!!pending.hasException} />
          <PackagePromotionsEditor
            value={promotionsToForm(pending.promotions)}
            readOnly
            hint={t('Promotional gifts included with this request.')}
          />
          {pending.reason && (
            <div style={{ marginTop: 12, fontSize: 12, color: 'var(--t2)', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 12px' }}>
              <span style={{ fontWeight: 700, color: 'var(--t4)', textTransform: 'uppercase', fontSize: 10, letterSpacing: '0.4px' }}>{t('Reason:')} </span>
              {pending.reason}
            </div>
          )}
          {canReviewException && (
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <Btn variant="success" size="sm" onClick={() => setShowAcceptModal(true)}>{t('Confirm')}</Btn>
              <Btn variant="danger" size="sm" onClick={() => setConfirm({ id: pending._id, status: 'rejected' })}>{t('Decline')}</Btn>
            </div>
          )}
        </Card>
      )}

      <Card>
        <CardHeader title={activeSubs.length > 1 ? t('Active Packages ({count})', { count: activeSubs.length }) : t('Active Package')}>
          <div data-walkthrough="package-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            {canRefund && (member.subscriptions?.length ?? 0) > 0 && !lastSaleForfeited && !lastSaleTransferred && (
              <span data-walkthrough="refund-package-btn">
                <Btn variant="outline" size="xs" onClick={() => setShowRefundModal(true)}><Banknote size={14} aria-hidden /> {t('Refund')}</Btn>
              </span>
            )}
            {canTransfer && activeSub && !activeSub.sharedGroupId && member.status !== 'frozen' && !member.isBlocked && (
              <span data-walkthrough="transfer-package-btn">
                <Btn variant="outline" size="xs" onClick={openTransfer}><ArrowLeftRight size={14} aria-hidden /> {t('Transfer')}</Btn>
              </span>
            )}
            {canRefund && cancellableSub && (
              <span data-walkthrough="cancel-package-btn">
                <Btn variant="outline" size="xs" onClick={() => setShowCancelModal(true)}><CircleOff size={14} aria-hidden /> {t('Cancel package')}</Btn>
              </span>
            )}
            {canUpgrade && (
              <span data-walkthrough="upgrade-package-btn">
                <Btn variant="outline" size="xs" onClick={() => { setPackageMode('upgrade'); setShowAddPackage(true); }}>{t('Upgrade')}</Btn>
              </span>
            )}
            {canManagePaymentPlan && managePlanSub && (
              <span data-walkthrough="settle-payment-plan-btn">
                <Btn
                  variant="outline"
                  size="xs"
                  disabled={actionLoading}
                  onClick={() => setSettlementSub(managePlanSub)}
                >
                  {managePlanSub.paymentPlan.mode === 'installments' ? t('Manage installments') : t('Settle 2nd deposit')}
                </Btn>
              </span>
            )}
            {canAddPackage && !loadingPending && !member.isBlocked && (
              <span data-walkthrough="add-package-btn">
                <Btn size="xs" onClick={() => { setPackageMode('add'); setShowAddPackage(true); }}>{requestOnly ? t('+ Request Package') : t('+ Add Package')}</Btn>
              </span>
            )}
          </div>
        </CardHeader>

        {/* Blocked overlay */}
        {member.isBlocked && pkg && (
          <div style={{
            padding: '10px 14px', borderRadius: 6, marginBottom: 12,
            background: 'var(--red-bg)', border: '1px solid var(--red-bd)',
            display: 'flex', alignItems: 'center', gap: 8,
          }}>
            <Ban size={18} color="var(--red)" aria-hidden />
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--red)' }}>
              {t('Package deactivated — member is blocked')}
            </span>
          </div>
        )}

        {!pkg || member.status === 'guest'
          ? <EmptyState message={t('No active package')} sub={requestOnly && !pending ? t('Submit a package request — Owner, GM, or Accountant must approve before it is assigned.') : canAssignPackageDirectly && !pending ? t('Click Add Package to assign a package to this member.') : t('No package assigned yet.')} />
          : <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {activeSubs.map((sub) => {
                const details = packageDetails(sub);
                const subPkg = purchasedPkg(sub);
                return (
                  <div key={sub._id || sub.subscriptionId || `${sub.startDate}-${subPkg?.activityType}`}>
                    {activeSubs.length > 1 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)', minWidth: 0 }}>
                          {subPkg ? packageActivityLabel(t, subPkg) : t('Package')}
                          {subPkg?.name ? ` · ${subPkg.name}` : ''}
                        </div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {member.status !== 'guest' && (
                            <Btn variant="outline" size="xs" onClick={() => setContractSub(sub)}><FileSignature size={14} aria-hidden /> {t('Contract')}</Btn>
                          )}
                          {canEditSubscription && !member.isBlocked && (
                            <Btn variant="outline" size="xs" onClick={() => setEditSub(sub)}>
                              <Pencil size={14} aria-hidden /> {t('Edit')}
                            </Btn>
                          )}
                        </div>
                      </div>
                    )}
                    {activeSubs.length === 1 && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginBottom: 8 }}>
                        {member.status !== 'guest' && (
                          <Btn variant="outline" size="xs" onClick={() => setContractSub(sub)}><FileSignature size={14} aria-hidden /> {t('Contract')}</Btn>
                        )}
                        {canEditSubscription && !member.isBlocked && (
                          <Btn variant="outline" size="xs" onClick={() => setEditSub(sub)}>
                            <Pencil size={14} aria-hidden /> {t('Edit')}
                          </Btn>
                        )}
                      </div>
                    )}
                    <div style={{
                      display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 1,
                      background: 'var(--border)', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden',
                      opacity: member.isBlocked ? 0.5 : 1,
                      pointerEvents: member.isBlocked ? 'none' : 'auto',
                    }}>
                      {details.map(d => (
                        <div key={d.label} style={{ background: 'var(--card)', padding: '10px 14px' }}>
                          <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', color: 'var(--t4)', marginBottom: 4 }}>{d.label}</div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--t1)' }}>{d.value ?? '—'}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
        }
      </Card>

      {/* Upcoming/Scheduled package */}
      {upcomingSub && upcomingPkg && (
        <Card style={{ borderInlineStart: '4px solid var(--amber)' }}>
          <CardHeader title={t('Next Package (Scheduled)')}>
            <Btn variant="outline" size="xs" onClick={() => setContractSub(upcomingSub)}><FileSignature size={14} aria-hidden /> {t('Contract')}</Btn>
          </CardHeader>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12,
            padding: '8px 12px', background: 'var(--amber-bg)', border: '1px solid var(--amber-bd)',
            borderRadius: 6,
          }}>
            <Calendar size={18} color="var(--amber)" aria-hidden />
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--amber)' }}>
              {t('Starts on {date}', { date: fmtDate(upcomingSub.startDate) })}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 1, background: 'var(--border)', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
            {[
              { label: t('Package'),  value: upcomingPkg.name },
              { label: t('Activity'), value: packageActivityLabel(t, upcomingPkg) },
              { label: t('Duration'), value: packageDurationLabel(t, upcomingPkg.duration) },
              { label: t('Starts'),   value: fmtDate(upcomingSub.startDate) },
              { label: t('Expires'),  value: fmtDate(upcomingSub.endDate) },
              { label: t('Price'),    value: money(upcomingSub.pricePaid) },
            ].map(d => (
              <div key={d.label} style={{ background: 'var(--card)', padding: '10px 14px' }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', color: 'var(--t4)', marginBottom: 4 }}>{d.label}</div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--t1)' }}>{d.value ?? '—'}</div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card noPad>
        <CardHeader title={t('Subscription History ({count})', { count: subs.length })} />
        {!subs.length ? <EmptyState message={t('No subscriptions on record')} /> :
          <Table headers={[t('Sub #'), t('Package'), t('Activity'), t('Duration'), t('Created At'), t('Start'), t('End'), t('Price'), t('Payment method'), t('Discount'), t('Exception'), t('Renewal'), t('Outcome')]}>
            {[...subs].reverse().map((s, i) => {
              const isRefunded = s.refundAmount > 0;
              const isTransferred = isTransferredAway(s);
              const isReceived = Boolean(s.transferredFrom);
              const isCancelled = isForfeitedCancellation(s);
              return (
              <tr key={s._id ?? i} className="tbl-row" style={{ borderBottom: '1px solid var(--border)', background: isRefunded || isCancelled || isTransferred ? 'var(--red-bg)' : 'transparent' }}>
                <td style={{ padding: '10px 14px', fontSize: 11, color: 'var(--t4)', fontFamily: 'monospace' }}>{s.subscriptionId ?? '—'}</td>
                <td style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600, color: 'var(--t1)' }}>{purchasedPkg(s)?.name ?? '—'}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t3)' }}>{packageActivityLabel(t, purchasedPkg(s))}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{packageDurationLabel(t, purchasedPkg(s)?.duration)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{fmtDateTime(s.createdAt)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{fmtDate(s.startDate)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t2)' }}>{fmtDate(s.endDate)}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, fontWeight: 700 }}>
                  {isRefunded ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ textDecoration: 'line-through', color: 'var(--t4)', fontWeight: 400 }}>{money(s.pricePaid)}</span>
                      <span style={{ color: 'var(--green)' }}>{money(s.pricePaid - s.refundAmount)}</span>
                    </div>
                  ) : isReceived ? (
                    <span style={{ color: 'var(--t3)' }}>{t('Received')}</span>
                  ) : (
                    <span style={{ color: 'var(--green)' }}>{money(s.pricePaid)}</span>
                  )}
                </td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t3)' }}>
                  {paymentMethodLabel(s.paymentPlan?.payments?.[0]?.method, t)}
                </td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t3)' }}>{s.discountPercent ? `${s.discountPercent}%` : '—'}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t3)' }}>{purchasedPkg(s)?.hasException ? t('Yes') : '—'}</td>
                <td style={{ padding: '10px 14px', fontSize: 12, color: 'var(--t3)' }}>{s.isUpgrade ? t('Upgrade') : s.isRenewal ? t('Yes') : '—'}</td>
                <td style={{ padding: '10px 14px' }}>
                  {isRefunded ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4,
                        fontSize: 11, fontWeight: 700,
                        background: 'var(--red-bg)', color: 'var(--red)',
                        border: '1px solid var(--red-bd)',
                        padding: '2px 8px', borderRadius: 4,
                      }}>
                        <CornerDownLeft size={12} aria-hidden /> {t('Refunded')}
                      </span>
                      <span dir="ltr" style={{ fontSize: 11, color: 'var(--red)', fontWeight: 600, unicodeBidi: 'isolate' }}>−{money(s.refundAmount)}</span>
                    </div>
                  ) : isTransferred ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: 220 }}>
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4,
                        fontSize: 11, fontWeight: 700,
                        background: 'var(--red-bg)', color: 'var(--red)',
                        border: '1px solid var(--red-bd)',
                        padding: '2px 8px', borderRadius: 4,
                        width: 'fit-content',
                      }}>
                        <ArrowLeftRight size={12} aria-hidden /> {t('Transferred')}
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--t2)', lineHeight: 1.4 }}>
                        {t('To {name} · fee {fee}', { name: s.transferredToName || t('another person'), fee: money(s.transferFee ?? 0) })}
                      </span>
                    </div>
                  ) : isReceived ? (
                    <span style={{ fontSize: 11, color: 'var(--t2)' }}>
                      {t('From {name}', { name: s.transferredFromName || t('another member') })}
                    </span>
                  ) : isCancelled ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: 220 }}>
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4,
                        fontSize: 11, fontWeight: 700,
                        background: 'var(--red-bg)', color: 'var(--red)',
                        border: '1px solid var(--red-bd)',
                        padding: '2px 8px', borderRadius: 4,
                        width: 'fit-content',
                      }}>
                        <CircleOff size={12} aria-hidden /> {t('Cancelled')}
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--red)', fontWeight: 600 }}>{t('No refund')}</span>
                      <span style={{ fontSize: 11, color: 'var(--t2)', lineHeight: 1.4 }}>{s.cancelReason}</span>
                    </div>
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--t4)' }}>—</span>
                  )}
                </td>
              </tr>
              );
            })}
          </Table>
        }
      </Card>

      <Modal open={showTransferModal} onClose={() => !transferring && setShowTransferModal(false)} title={t('Transfer package')} size="md"
        footer={<>
          <Btn variant="ghost" size="sm" onClick={() => setShowTransferModal(false)} disabled={transferring}>{t('Back')}</Btn>
          <Btn size="sm" onClick={handleTransferPackage} disabled={transferring}>
            {transferring ? <Spinner size="sm" /> : t('Transfer package')}
          </Btn>
        </>}
      >
        <div data-walkthrough="transfer-package-form">
        <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 14, lineHeight: 1.6 }}>
          {rich(t('Move the time left on {package} to someone who is not already a member. It keeps the same terms and ends on {date}. {member} loses the package and pays the transfer fee. The original sale is not refunded.'), {
            package: <strong><bdi>{pkg?.name || t('the current package')}</bdi></strong>,
            date: <strong>{fmtDate(activeSub?.endDate)}</strong>,
            member: <strong><bdi>{member.name}</bdi></strong>,
          })}
        </p>
        <Input
          label={t('Transfer fee ({currency})', { currency })}
          type="number"
          min="0"
          value={transferFee}
          onChange={e => setTransferFee(e.target.value)}
        />
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--t2)', margin: '8px 0 14px' }}>
          <input type="checkbox" checked={saveAsDefault} onChange={e => setSaveAsDefault(e.target.checked)} />
          {t('Save as gym default')}
        </label>
        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <Btn type="button" size="xs" variant={recipientMode === 'existing' ? 'primary' : 'outline'} onClick={() => setRecipientMode('existing')}>{t('System ID')}</Btn>
          <Btn type="button" size="xs" variant={recipientMode === 'new' ? 'primary' : 'outline'} onClick={() => setRecipientMode('new')}>{t('New person')}</Btn>
        </div>
        {recipientMode === 'existing' ? (
          <Input
            label={t('System ID *')}
            value={recipientSystemId}
            onChange={e => setRecipientSystemId(e.target.value)}
            placeholder={t('S100 or 100')}
          />
        ) : (
          <div className="grid-2-form">
            <Input label={t('Full name *')} value={newName} onChange={e => setNewName(e.target.value)} />
            <Input label={t('Phone *')} value={newPhone} onChange={e => setNewPhone(e.target.value)} />
            <Select label={t('Gender')} value={newGender} onChange={e => setNewGender(e.target.value)}>
              <option value="">{t('— Select —')}</option>
              <option value="male">{t('Male')}</option>
              <option value="female">{t('Female')}</option>
            </Select>
            <Input label={t('Birthdate')} type="date" value={newBirthdate} onChange={e => setNewBirthdate(e.target.value)} />
          </div>
        )}
        </div>
      </Modal>

      {/* Refund Package Modal */}
      <Modal open={showRefundModal} onClose={() => !refunding && setShowRefundModal(false)} title={t('Refund Package')} size="sm"
        footer={<>
          <Btn variant="ghost" size="sm" onClick={() => setShowRefundModal(false)} disabled={refunding}>{t('Cancel')}</Btn>
          <Btn variant="danger" size="sm" onClick={handleRefundPackage} disabled={refunding}>
            {refunding ? <Spinner size="sm" /> : t('Confirm Refund')}
          </Btn>
        </>}
      >
        <div data-walkthrough="refund-package-form">
        <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 14, lineHeight: 1.6 }}>
          {t('Any amount cancels the last package. If an earlier package still covers today, the member stays active. Otherwise they become expired, or guest when this was their only package. Another refund on the same sale only returns money still left.')}
        </p>
        {(() => {
          const lastSub = member.subscriptions?.at(-1);
          const pricePaid = lastSub?.pricePaid ?? 0;
          const alreadyRefunded = lastSub?.refundAmount ?? 0;
          const maxRefund = pricePaid - alreadyRefunded;
          return (
            <div style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '10px 12px', marginBottom: 14, fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Price Paid')}</span>
                <span style={{ fontWeight: 700 }}>{fmtNumber(pricePaid)} {currency}</span>
              </div>
              {alreadyRefunded > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Already Refunded')}</span>
                  <span style={{ color: 'var(--red)', fontWeight: 700 }}>{fmtNumber(alreadyRefunded)} {currency}</span>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--border)', paddingTop: 4 }}>
                <span style={{ color: 'var(--t4)', fontWeight: 600 }}>{t('Max Refundable')}</span>
                <span style={{ color: 'var(--green)', fontWeight: 700 }}>{fmtNumber(maxRefund)} {currency}</span>
              </div>
            </div>
          );
        })()}
        <Input label={t('Refund Amount ({currency}) *', { currency })} type="number" min="1"
          value={refundAmount} onChange={e => setRefundAmount(e.target.value)}
          placeholder={t('Enter amount to refund')} />
        <Input label={t('Reason (optional)')}
          value={refundReason} onChange={e => setRefundReason(e.target.value)}
          placeholder={t('e.g. Member cancelled')} />
        </div>
      </Modal>

      <Modal open={showCancelModal} onClose={() => !cancelling && setShowCancelModal(false)} title={t('Cancel package')} size="sm"
        footer={<>
          <Btn variant="ghost" size="sm" onClick={() => setShowCancelModal(false)} disabled={cancelling}>{t('Back')}</Btn>
          <Btn variant="danger" size="sm" onClick={handleCancelPackage} disabled={cancelling}>
            {cancelling ? <Spinner size="sm" /> : t('Cancel package')}
          </Btn>
        </>}
      >
        <div data-walkthrough="cancel-package-form">
        <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 14, lineHeight: 1.6 }}>
          {rich(t('Cancel {package} for {member}. Access ends immediately and the amount already paid stays on the sale. This member is not entitled to a refund.'), {
            package: <strong><bdi>{purchasedPkg(cancellableSub)?.name || t('the current package')}</bdi></strong>,
            member: <strong><bdi>{member.name}</bdi></strong>,
          })}
        </p>
        <Textarea label={t('Reason *')}
          value={cancelReason} onChange={e => setCancelReason(e.target.value)}
          maxLength={500}
          placeholder={t('e.g. Repeated misconduct at the gym')} />
        </div>
      </Modal>

      {showAddPackage && (
        <AddPackageModal
          open={showAddPackage}
          onClose={() => { setShowAddPackage(false); setAppOrder(null); }}
          appOrder={appOrder}
          member={member}
          pending={pending}
          canReview={canReviewException}
          canAssignDirectly={canAssignPackageDirectly}
          canCreateCatalogPackage={canCreateCatalogPackage}
          upgrade={packageMode === 'upgrade'}
          onSuccess={(request) => {
            setShowAddPackage(false);
            setAppOrder(null);
            if (request) {
              setPending(request);
            } else {
              fetchPending();
            }
            onRefresh?.();
          }}
          onReview={(id, status) => setConfirm({ id, status: status === 'declined' ? 'rejected' : status })}
        />
      )}

      <PackageAcceptModal
        request={pending}
        open={showAcceptModal && !!pending}
        onClose={() => setShowAcceptModal(false)}
        onConfirm={handleAccept}
        loading={actionLoading}
      />

      <ConfirmDialog open={!!confirm} onClose={() => setConfirm(null)} onConfirm={handleReview}
        title={t('Decline Package')}
        message={t('Decline this package assignment? The requester will be notified.')}
        confirmLabel={t('Decline')}
        danger loading={actionLoading} />

      <ContractSignModal
        open={!!contractSub}
        onClose={() => setContractSub(null)}
        memberId={memberLookupId(member)}
        subscriptionId={contractSub?._id}
        defaultSignerName={member.name}
      />

      {editSub && (
        <EditPackageModal
          open={!!editSub}
          onClose={() => setEditSub(null)}
          member={member}
          subscription={editSub}
          onSuccess={() => {
            setEditSub(null);
            onRefresh?.();
          }}
        />
      )}

      <PaymentPlanSettlementModal
        open={!!settlementSub}
        onClose={() => setSettlementSub(null)}
        memberId={memberKey}
        subscription={settlementSub}
        onSuccess={() => onRefresh?.()}
      />
    </div>
  );
}

function requestToForm(request) {
  const accessType = request.accessType === 'sessions' ? 'sessions' : 'unlimited';
  const plan = request.paymentPlan;
  const installmentRows = Array.isArray(plan?.installments) && plan.installments.length
    ? plan.installments.map((row) => ({
      agreedAmount: row.agreedAmount != null ? String(row.agreedAmount) : '',
      agreedPercent: row.agreedPercent != null ? String(row.agreedPercent) : '',
    }))
    : defaultInstallmentRows(plan?.installmentScheduleMeta?.count || 2);
  return {
    ...EMPTY_FORM,
    basePackageId: request.basePackage?._id ?? '',
    name: request.name ?? '',
    activityType: request.activityType === 'sessions' ? 'sessions' : 'gym',
    categoryId: request.activityType === 'sessions'
      ? String(request.categoryId?._id || request.categoryId || '')
      : '',
    duration: request.duration ?? '1 month',
    accessType,
    sessionLimit: accessType === 'sessions' ? String(request.sessionLimit ?? '') : '',
    price: String(request.price ?? ''),
    freezeLimitDays: String(request.freezeLimitDays ?? 0),
    invitationLimit: String(request.invitationLimit ?? 0),
    renewalDiscountPercent: String(request.renewalDiscountPercent ?? 0),
    description: request.description ?? '',
    pricePaid: String(request.pricePaid ?? ''),
    discountPercent: String(request.discountPercent ?? 0),
    startDate: request.startDate ? toLocalDateString(request.startDate) : '',
    endDate: request.endDate ? toLocalDateString(request.endDate) : '',
    reason: request.reason ?? '',
    paymentMode: plan?.mode === 'installments' || plan?.mode === 'deposit' ? plan.mode : 'full',
    settleBy: plan?.deposit?.settleBy ? toLocalDateString(plan.deposit.settleBy) : '',
    depositPaidAt: plan?.deposit?.initialPaidAt ? toLocalDateString(plan.deposit.initialPaidAt) : '',
    depositPercent: plan?.deposit?.initialPercent != null ? String(plan.deposit.initialPercent) : '',
    paymentMethod: plan?.method || 'cash',
    installmentDueMode: plan?.installmentScheduleMeta?.dueMode || 'equal_splits',
    installmentDayOfMonth: String(plan?.installmentScheduleMeta?.dayOfMonth || 1),
    installmentCount: String(installmentRows.length),
    installmentRows,
    promotions: promotionsToForm(request.promotions),
  };
}

const PACKAGE_TERM_KEYS = new Set([
  'name', 'activityType', 'categoryId', 'duration', 'accessType', 'sessionLimit', 'price',
  'freezeLimitDays', 'invitationLimit', 'renewalDiscountPercent',
]);

function PackageFormFields({ form, set, readOnly, makeException, allEditable, lockStartDate, showEndDate = false, endDateOptional = false, showReason = false }) {
  const { t } = useI18n();
  const { currency = 'EGP' } = useTenant() || {};
  const [categories, setCategories] = useState([]);
  const fieldDisabled = (key) => {
    if (readOnly) return true;
    if (allEditable) return false;
    if (PACKAGE_TERM_KEYS.has(key)) return !makeException;
    return false;
  };

  useEffect(() => {
    let cancelled = false;
    getSessionCategories({ limit: 200 })
      .then((res) => {
        if (!cancelled) setCategories(res.data?.categories || []);
      })
      .catch(() => {
        if (!cancelled) setCategories([]);
      });
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="grid-2">
      <Input label={t('Package Name')} value={form.name} onChange={e => set?.('name', e.target.value)} disabled={fieldDisabled('name')} readOnly={readOnly} />
      <Select
        label={t('Activity')}
        value={form.activityType}
        onChange={(e) => {
          const activityType = e.target.value === 'sessions' ? 'sessions' : 'gym';
          set?.('activityType', activityType);
          if (activityType !== 'sessions') set?.('categoryId', '');
        }}
        disabled={fieldDisabled('activityType')}
        readOnly={readOnly}
      >
        {ACTIVITY_TYPES.map(a => <option key={a} value={a}>{t(a)}</option>)}
      </Select>
      {form.activityType === 'sessions' && (
        <Select
          label={t('Category')}
          value={form.categoryId || ''}
          onChange={(e) => set?.('categoryId', e.target.value)}
          disabled={fieldDisabled('categoryId')}
          readOnly={readOnly}
        >
          <option value="">{t('Select category')}</option>
          {categories.filter((c) => c.isActive !== false).map((cat) => (
            <option key={cat._id} value={cat._id}>{cat.name}</option>
          ))}
        </Select>
      )}
      <Input
        label={t('Duration (months)')}
        type="number"
        min="1"
        max={String(MAX_DURATION_MONTHS)}
        step="1"
        value={durationToMonths(form.duration) ?? (form.duration === '' ? '' : form.duration)}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === '') {
            set?.('duration', '');
            return;
          }
          const months = Number(raw);
          set?.('duration', formatPackageDuration(months) || raw);
        }}
        disabled={fieldDisabled('duration')}
        readOnly={readOnly}
        hint={!readOnly ? t('Any whole number of months (e.g. 1, 2, 5, 12)') : undefined}
      />
      <Select
        label={t('Access Type')}
        value={form.accessType || 'unlimited'}
        onChange={(e) => {
          const accessType = e.target.value === 'sessions' ? 'sessions' : 'unlimited';
          set?.('accessType', accessType);
          if (accessType !== 'sessions') set?.('sessionLimit', '');
        }}
        disabled={fieldDisabled('accessType')}
        readOnly={readOnly}
      >
        <option value="unlimited">{t('Unlimited check-ins')}</option>
        <option value="sessions">{t('Session-based')}</option>
      </Select>
      {form.accessType === 'sessions' && (
        <Input
          label={t('Session Limit')}
          type="number"
          min="1"
          value={form.sessionLimit}
          onChange={(e) => set?.('sessionLimit', e.target.value)}
          disabled={fieldDisabled('sessionLimit')}
          readOnly={readOnly}
        />
      )}
      <Input label={t('Price ({currency})', { currency })} type="number" value={form.price} onChange={e => set?.('price', e.target.value)} disabled={fieldDisabled('price')} readOnly={readOnly} />
      <Input label={t('Price Paid ({currency})', { currency })} type="number" value={form.pricePaid} onChange={e => set?.('pricePaid', e.target.value)} disabled={fieldDisabled('pricePaid')} readOnly={readOnly} />
      {!readOnly && set && (
        <Select
          label={t('Payment mode')}
          value={form.paymentMode || 'full'}
          onChange={(e) => {
            const mode = e.target.value;
            set('paymentMode', mode);
            if (mode === 'installments' && !(form.installmentRows?.length >= 2)) {
              set('installmentRows', defaultInstallmentRows(2));
              set('installmentCount', '2');
            }
          }}
        >
          <option value="full">{t('Full payment')}</option>
          <option value="deposit">{t('Deposit (settle later)')}</option>
          <option value="installments">{t('Installments')}</option>
        </Select>
      )}
      {form.paymentMode === 'deposit' && !readOnly && set && (
        <>
          <DatePicker
            label={t('1st deposit date')}
            value={form.depositPaidAt || ''}
            onChange={(e) => set('depositPaidAt', e.target.value)}
            hint={t('Date the first deposit was collected. Defaults to today if left blank.')}
          />
          <DatePicker
            label={t('Expected 2nd deposit')}
            value={form.settleBy || ''}
            onChange={(e) => set('settleBy', e.target.value)}
            hint={t('If unpaid after this date the member is marked late. Package starts only when the 2nd deposit is paid.')}
          />
        </>
      )}
      {!readOnly && set && (
        <Select
          label={t('Payment method')}
          value={form.paymentMethod || 'cash'}
          onChange={(e) => set('paymentMethod', e.target.value)}
          hint={t('How the cash collected now was paid.')}
        >
          {PAYMENT_METHODS.map((m) => (
            <option key={m.value} value={m.value}>{t(m.label)}</option>
          ))}
        </Select>
      )}
      {readOnly && form.paymentMethod && (
        <div style={{ fontSize: 12, color: 'var(--t2)' }}>
          {t('Payment method')}: {paymentMethodLabel(form.paymentMethod, t)}
        </div>
      )}
      {form.paymentMode === 'installments' && !readOnly && set && (
        <div style={{ gridColumn: '1 / -1', display: 'grid', gap: 10 }}>
          <Select
            label={t('Due date mode')}
            value={form.installmentDueMode || 'equal_splits'}
            onChange={(e) => set('installmentDueMode', e.target.value)}
          >
            <option value="equal_splits">{t('Equal splits (~every 30 days)')}</option>
            <option value="fixed_day_of_month">{t('Fixed day of month')}</option>
          </Select>
          {form.installmentDueMode === 'fixed_day_of_month' && (
            <Input
              label={t('Day of month (1–28)')}
              type="number"
              min="1"
              max="28"
              value={form.installmentDayOfMonth || '1'}
              onChange={(e) => set('installmentDayOfMonth', e.target.value)}
            />
          )}
          <Input
            label={t('Number of installments')}
            type="number"
            min="2"
            max="24"
            value={form.installmentCount || String(form.installmentRows?.length || 2)}
            onChange={(e) => {
              const count = e.target.value;
              set('installmentCount', count);
              const n = Math.max(2, Math.min(24, Math.floor(Number(count) || 2)));
              const prev = form.installmentRows || [];
              const next = Array.from({ length: n }, (_, i) => prev[i] || { agreedPercent: '', agreedAmount: '' });
              set('installmentRows', next);
            }}
            hint={t('Price Paid is cash collected now toward the first installment(s). Must be greater than zero.')}
          />
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--t3)' }}>
                  <th style={{ padding: '4px 6px' }}>#</th>
                  <th style={{ padding: '4px 6px' }}>{t('%')}</th>
                  <th style={{ padding: '4px 6px' }}>{t('Amount in {currency}', { currency })}</th>
                </tr>
              </thead>
              <tbody>
                {(form.installmentRows || []).map((row, idx) => (
                  <tr key={idx} style={{ borderTop: '1px solid var(--border)' }}>
                    <td style={{ padding: '6px' }}>{idx + 1}</td>
                    <td style={{ padding: '6px' }}>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        step="0.01"
                        value={row.agreedPercent}
                        onChange={(e) => {
                          const next = [...(form.installmentRows || [])];
                          next[idx] = { ...next[idx], agreedPercent: e.target.value };
                          set('installmentRows', next);
                        }}
                        style={{ width: '100%', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border)' }}
                        placeholder={t('Auto')}
                      />
                    </td>
                    <td style={{ padding: '6px' }}>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={row.agreedAmount}
                        onChange={(e) => {
                          const next = [...(form.installmentRows || [])];
                          next[idx] = { ...next[idx], agreedAmount: e.target.value };
                          set('installmentRows', next);
                        }}
                        style={{ width: '100%', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border)' }}
                        placeholder={t('Auto')}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ fontSize: 11, color: 'var(--t3)', marginTop: 6 }}>
              {t('Leave blank to split leftover equally. Mixes like 50% then 5×10% are supported.')}
            </div>
          </div>
        </div>
      )}
      {form.paymentMode === 'installments' && readOnly && Array.isArray(form.installmentRows) && form.installmentRows.length > 0 && (
        <div style={{ gridColumn: '1 / -1', fontSize: 12, color: 'var(--t2)' }}>
          {t('Installments')}: {form.installmentRows.length} · {t('Due date mode')}: {form.installmentDueMode === 'fixed_day_of_month' ? t('Fixed day of month') : t('Equal splits (~every 30 days)')}
        </div>
      )}
      <Input label={t('Discount %')} type="number" min="0" max="100" value={form.discountPercent} onChange={e => set?.('discountPercent', e.target.value)} disabled={fieldDisabled('discountPercent')} readOnly={readOnly} />
      <Input label={t('Freeze Limit (days)')} type="number" value={form.freezeLimitDays} onChange={e => set?.('freezeLimitDays', e.target.value)} disabled={fieldDisabled('freezeLimitDays')} readOnly={readOnly} />
      <Input label={t('Invitation Slots')} type="number" value={form.invitationLimit} onChange={e => set?.('invitationLimit', e.target.value)} disabled={fieldDisabled('invitationLimit')} readOnly={readOnly} />
      <Input label={t('Renewal Discount %')} type="number" min="0" max="100" value={form.renewalDiscountPercent} onChange={e => set?.('renewalDiscountPercent', e.target.value)} disabled={fieldDisabled('renewalDiscountPercent')} readOnly={readOnly} />
      <Input
        label={t('Start Date')}
        type="date"
        value={form.startDate}
        onChange={e => set?.('startDate', e.target.value)}
        hint={
          form.paymentMode === 'deposit'
            ? t('Ignored for deposits — package starts on the actual 2nd deposit payment date.')
            : lockStartDate
              ? t('Upgrade starts today. The current package keeps its end date and price.')
              : allEditable && !showEndDate
                ? t('Defaults to current package end date if active, otherwise today')
                : undefined
        }
        disabled={lockStartDate || fieldDisabled('startDate') || form.paymentMode === 'deposit'}
        readOnly={readOnly || lockStartDate || form.paymentMode === 'deposit'}
      />
      {showEndDate && (
        <Input
          label={t('End Date')}
          type="date"
          value={form.endDate}
          onChange={e => set?.('endDate', e.target.value)}
          disabled={fieldDisabled('endDate')}
          readOnly={readOnly}
          hint={endDateOptional ? t('Optional override. Leave blank to use the package duration.') : undefined}
        />
      )}
      {!readOnly && (showReason || !allEditable) && (
        <div style={{ gridColumn: '1 / -1' }}>
          <Input label={t('Reason')} value={form.reason} onChange={e => set?.('reason', e.target.value)} placeholder={showReason ? t('Optional note for this edit') : t('Why is this exception needed?')} disabled={fieldDisabled('reason')} />
        </div>
      )}
    </div>
  );
}

function subscriptionToEditForm(subscription) {
  const pkg = subscription?.packageSnapshot ?? subscription?.package ?? {};
  const salesId = subscription?.salesManager?._id ?? subscription?.salesManager ?? '';
  const accessType = pkg.accessType === 'sessions' ? 'sessions' : 'unlimited';
  return {
    ...EMPTY_FORM,
    name: pkg.name ?? '',
    activityType: pkg.activityType === 'sessions' ? 'sessions' : 'gym',
    categoryId: pkg.activityType === 'sessions'
      ? String(pkg.categoryId?._id || pkg.categoryId || '')
      : '',
    duration: pkg.duration ?? '1 month',
    accessType,
    sessionLimit: accessType === 'sessions' ? String(pkg.sessionLimit ?? '') : '',
    price: String(pkg.price ?? ''),
    freezeLimitDays: String(pkg.freezeLimitDays ?? 0),
    invitationLimit: String(pkg.invitationLimit ?? 0),
    renewalDiscountPercent: String(pkg.renewalDiscountPercent ?? 0),
    description: pkg.description ?? '',
    pricePaid: String(subscription?.pricePaid ?? ''),
    discountPercent: String(subscription?.discountPercent ?? 0),
    startDate: subscription?.startDate ? toLocalDateString(subscription.startDate) : '',
    endDate: subscription?.endDate ? toLocalDateString(subscription.endDate) : '',
    salesPersonId: salesId ? String(salesId) : '',
    reason: '',
  };
}

function EditPackageModal({ open, onClose, member, subscription, onSuccess }) {
  const { t } = useI18n();
  const [form, setForm] = useState(() => subscriptionToEditForm(subscription));
  const [loading, setLoading] = useState(false);
  const [salesUsers, setSalesUsers] = useState([]);

  useEffect(() => {
    if (open) setForm(subscriptionToEditForm(subscription));
  }, [open, subscription]);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    getSalesUsers()
      .then((res) => {
        if (!cancelled) setSalesUsers(res.data?.salesUsers ?? []);
      })
      .catch(() => {
        if (!cancelled) setSalesUsers([]);
      });
    return () => { cancelled = true; };
  }, [open]);

  const set = (k, v) => setForm((f) => {
    const updated = { ...f, [k]: v };
    if (k === 'price' || k === 'discountPercent') {
      const price = Number(k === 'price' ? v : updated.price) || 0;
      const discount = Math.min(100, Math.max(0, Number(k === 'discountPercent' ? v : updated.discountPercent) || 0));
      updated.pricePaid = String(Math.round(price * (1 - discount / 100)));
    }
    return updated;
  });

  const handleSave = async () => {
    if (!form.name?.trim()) { toast.error(t('Package name is required.')); return; }
    if (!isValidPackageDuration(form.duration)) { toast.error(t('Enter a valid duration in months')); return; }
    if (form.pricePaid === '' || form.pricePaid == null || isNaN(Number(form.pricePaid)) || Number(form.pricePaid) < 0) {
      toast.error(t('Price paid must be a non-negative number.'));
      return;
    }
    if (!form.startDate || !form.endDate) {
      toast.error(t('Start and end dates are required.'));
      return;
    }
    if (form.endDate <= form.startDate) {
      toast.error(t('End date must be after start date.'));
      return;
    }

    const subscriptionKey = subscription._id ?? subscription.subscriptionId;
    setLoading(true);
    try {
      const accessType = form.accessType === 'sessions' ? 'sessions' : 'unlimited';
      if (accessType === 'sessions') {
        const limit = Number(form.sessionLimit);
        if (!Number.isInteger(limit) || limit < 1) {
          toast.error(t('Session limit must be at least 1'));
          return;
        }
      }
      const activityType = form.activityType === 'sessions' ? 'sessions' : 'gym';
      if (activityType === 'sessions' && !form.categoryId) {
        toast.error(t('Category is required when activity type is sessions'));
        return;
      }
      await updateMemberSubscription(memberLookupId(member), subscriptionKey, {
        name: form.name.trim(),
        activityType,
        categoryId: activityType === 'sessions' ? form.categoryId : null,
        duration: formatPackageDuration(durationToMonths(form.duration)),
        accessType,
        sessionLimit: accessType === 'sessions' ? Number(form.sessionLimit) : 0,
        price: Number(form.price) || 0,
        freezeLimitDays: Number(form.freezeLimitDays) || 0,
        invitationLimit: Number(form.invitationLimit) || 0,
        renewalDiscountPercent: Number(form.renewalDiscountPercent) || 0,
        pricePaid: Number(form.pricePaid),
        discountPercent: Number(form.discountPercent) || 0,
        startDate: form.startDate,
        endDate: form.endDate,
        salesPersonId: form.salesPersonId || null,
        reason: form.reason?.trim() || undefined,
      });
      toast.success(t('Package updated.'));
      onSuccess?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Failed to update package.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !loading && onClose?.()}
      title={t('Edit Package')}
      size="lg"
      footer={<>
        <Btn variant="ghost" size="sm" onClick={onClose} disabled={loading}>{t('Cancel')}</Btn>
        <Btn size="sm" onClick={handleSave} disabled={loading}>
          {loading ? <Spinner size="sm" /> : t('Save changes')}
        </Btn>
      </>}
    >
      <Alert type="info">
        {t('Changes apply to this membership only. Signed contracts cannot be edited.')}
      </Alert>
      <div style={{ marginBottom: 14 }}>
        <Select
          label={t('Sales person')}
          value={form.salesPersonId}
          onChange={(e) => set('salesPersonId', e.target.value)}
          hint={t('Who should be credited for this contract')}
        >
          <option value="">{t('No sales person')}</option>
          {salesUsers.map((person) => (
            <option key={person._id} value={person._id}>
              {person.name}{person.role ? ` (${t(person.role)})` : ''}
            </option>
          ))}
        </Select>
      </div>
      <PackageFormFields form={form} set={set} allEditable showEndDate showReason />
    </Modal>
  );
}

function AddPackageModal({ open, onClose, member, pending, canReview = false, canAssignDirectly = false, canCreateCatalogPackage = false, onSuccess, onReview, upgrade = false, appOrder = null }) {
  const { t } = useI18n();
  const { fmtNumber } = useFormat();
  const tenantCtx = useTenant() || {};
  const { currency = 'EGP', hasFeature } = tenantCtx;
  const canSharePackages = Boolean(hasFeature?.('shared_packages'));
  // Sale branch: the navbar branch, the user's only branch, or picked in the form.
  const saleBranch = useSaleBranch();
  const deskLocationId = saleBranch.locationId;
  const [saleBranchError, setSaleBranchError] = useState('');
  useEffect(() => {
    if (saleBranch.chosen) setSaleBranchError('');
  }, [saleBranch.chosen]);
  const [packages, setPackages] = useState([]);
  const [loading, setLoading] = useState(false);
  // One key per sale: a resend after a timeout does not sell the package twice.
  const saleKey = useSubmitKey();
  useEffect(() => { if (open) saleKey.reset(); }, [open, saleKey]);
  const [makeException, setMakeException] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [showCreatePackage, setShowCreatePackage] = useState(false);
  const [createForm, setCreateForm] = useState(EMPTY_PACKAGE_FORM);
  const [createErrors, setCreateErrors] = useState({});
  const [creatingPackage, setCreatingPackage] = useState(false);
  const [memberIdError, setMemberIdError] = useState('');
  // Only a member's first subscription gets a Member ID, so the field shows only until one exists.
  const needsMemberId = member?.memberId == null;
  const selectedCatalogPkg = packages.find((p) => p._id === form.basePackageId);
  const effectiveShared = Boolean(
    canSharePackages
    && (selectedCatalogPkg?.isShared || form.shareAsShared)
  );
  const sharedMemberCount = resolveFormSharedMemberCount(
    selectedCatalogPkg,
    form.shareAsShared
  );

  const loadPackages = useCallback(() => {
    return getPackages({ limit: 100 })
      .then(res => setPackages(res.data?.packages ?? []))
      .catch(() => toast.error(t('Failed to load packages.')));
  }, [t]);

  useLocationEffect(() => {
    if (!open) return;
    setMakeException(false);
    const defaultStart = upgrade ? toLocalDateString(new Date()) : defaultPackageStart(member, 'gym');
    setForm({ ...EMPTY_FORM, startDate: defaultStart });
    setMemberIdError('');
    setShowCreatePackage(false);
    setCreateForm(EMPTY_PACKAGE_FORM);
    setCreateErrors({});
    loadPackages();
  }, [open, loadPackages, member, upgrade]);

  const set = (k, v) => setForm(f => {
    const updated = { ...f, [k]: v };
    // Auto-calculate pricePaid whenever price or discountPercent changes
    if (k === 'price' || k === 'discountPercent') {
      const price = Number(k === 'price' ? v : updated.price) || 0;
      const discount = Math.min(100, Math.max(0, Number(k === 'discountPercent' ? v : updated.discountPercent) || 0));
      updated.pricePaid = String(Math.round(price * (1 - discount / 100)));
    }
    if (!upgrade && (k === 'activityType' || k === 'categoryId')) {
      const activityType = k === 'activityType'
        ? (v === 'sessions' ? 'sessions' : 'gym')
        : (updated.activityType === 'sessions' ? 'sessions' : 'gym');
      const categoryId = activityType === 'sessions'
        ? (k === 'categoryId' ? v : updated.categoryId)
        : null;
      if (k === 'activityType' && activityType !== 'sessions') updated.categoryId = '';
      updated.startDate = defaultPackageStart(member, activityType, categoryId) || '';
    }
    return updated;
  });

  const handlePackageChange = (id) => {
    const pkg = packages.find(p => p._id === id);
    if (!pkg) { set('basePackageId', id); return; }
    const discount = Math.min(100, Math.max(0, Number(form.discountPercent) || 0));
    const computedPricePaid = String(Math.round(pkg.price * (1 - discount / 100)));
    const activityType = pkg.activityType === 'sessions' ? 'sessions' : 'gym';
    const categoryId = activityType === 'sessions'
      ? String(pkg.categoryId?._id || pkg.categoryId || '')
      : '';
    const categoryStart = upgrade
      ? null
      : defaultPackageStart(member, activityType, categoryId || null);
    const accessType = pkg.accessType === 'sessions' ? 'sessions' : 'unlimited';
    setForm(f => ({
      ...f,
      basePackageId: id,
      name: pkg.name,
      activityType,
      categoryId,
      duration: pkg.duration,
      accessType,
      sessionLimit: accessType === 'sessions' ? String(pkg.sessionLimit ?? '') : '',
      price: String(pkg.price),
      freezeLimitDays: String(pkg.freezeLimitDays ?? 0),
      invitationLimit: String(pkg.invitationLimit ?? 0),
      renewalDiscountPercent: String(pkg.renewalDiscountPercent ?? 0),
      description: pkg.description ?? '',
      pricePaid: computedPricePaid,
      endDate: '',
      shareAsShared: Boolean(pkg.isShared),
      sharePartners: ensureSharePartnerSlots(
        f.sharePartners,
        Math.max(1, resolveFormSharedMemberCount(pkg, Boolean(pkg.isShared)) - 1)
      ),
      promotions: promotionsToForm(pkg.promotions),
      ...(upgrade ? {} : { startDate: categoryStart || '' }),
    }));
  };

  // Pre-select the package the member asked for in the app, once the catalog loads.
  const [appOrderApplied, setAppOrderApplied] = useState(false);
  useEffect(() => { setAppOrderApplied(false); }, [appOrder?.id, open]);
  useEffect(() => {
    if (!open || !appOrder?.packageId || appOrderApplied) return;
    if (!packages.some((p) => p._id === appOrder.packageId)) return;
    handlePackageChange(appOrder.packageId);
    if (appOrder.paymentMethod) set('paymentMethod', appOrder.paymentMethod);
    setAppOrderApplied(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, appOrder, packages, appOrderApplied]);

  const handleCreateCatalogPackage = async () => {
    const errs = validatePackageForm(createForm);
    if (Object.keys(errs).length) { setCreateErrors(errs); return; }

    setCreatingPackage(true);
    try {
      const res = await createPackage(packageFormToPayload(createForm));
      const pkg = res.data?.package;
      toast.success(t('Package added to catalog.'));
      setShowCreatePackage(false);
      setCreateForm(EMPTY_PACKAGE_FORM);
      setCreateErrors({});
      await loadPackages();
      if (pkg?._id) {
        const activityType = pkg.activityType === 'sessions' ? 'sessions' : 'gym';
        const categoryId = activityType === 'sessions'
          ? String(pkg.categoryId?._id || pkg.categoryId || '')
          : '';
        const categoryStart = upgrade
          ? null
          : defaultPackageStart(member, activityType, categoryId || null);
        const accessType = pkg.accessType === 'sessions' ? 'sessions' : 'unlimited';
        setForm(f => ({
          ...f,
          basePackageId: pkg._id,
          name: pkg.name,
          activityType,
          categoryId,
          duration: pkg.duration,
          accessType,
          sessionLimit: accessType === 'sessions' ? String(pkg.sessionLimit ?? '') : '',
          price: String(pkg.price),
          freezeLimitDays: String(pkg.freezeLimitDays ?? 0),
          invitationLimit: String(pkg.invitationLimit ?? 0),
          renewalDiscountPercent: String(pkg.renewalDiscountPercent ?? 0),
          description: pkg.description ?? '',
          pricePaid: String(pkg.price),
          endDate: '',
          shareAsShared: Boolean(pkg.isShared),
          sharePartners: ensureSharePartnerSlots(
            f.sharePartners,
            Math.max(1, resolveFormSharedMemberCount(pkg, Boolean(pkg.isShared)) - 1)
          ),
          promotions: promotionsToForm(pkg.promotions),
          ...(upgrade ? {} : { startDate: categoryStart || '' }),
        }));
      }
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Failed to create package.'));
    } finally {
      setCreatingPackage(false);
    }
  };

  const catalogPromotions = promotionsToForm(selectedCatalogPkg?.promotions);
  const promoIsException = promotionsDiffer(form.promotions, catalogPromotions);
  const effectiveMakeException = makeException || promoIsException;

  // Blank = automatic Member ID (from 500); a typed id may be any free number.
  const readManualMemberId = () => {
    if (!needsMemberId || upgrade) return { ok: true, value: null };
    const parsed = parseManualId(form.manualMemberId, 'M');
    if (!parsed.valid) {
      setMemberIdError(t('Member ID must be a whole number'));
      return { ok: false };
    }
    setMemberIdError('');
    return { ok: true, value: parsed.value };
  };

  const showMemberIdError = (e) => {
    const code = e.normalized?.code || e.response?.data?.code;
    if (code !== 'MEMBER_ID_TAKEN' && code !== 'MEMBER_ID_ALREADY_SET') return false;
    setMemberIdError(e.response?.data?.message || t('Member ID is already in use'));
    return true;
  };

  const handleSalesManagerSubmit = async () => {
    if (!form.basePackageId) { toast.error(t('Select a package.')); return; }
    if (!form.name?.trim()) { toast.error(t('Package name is required.')); return; }
    if (form.pricePaid === '' || form.pricePaid == null || isNaN(Number(form.pricePaid)) || Number(form.pricePaid) < 0) {
      toast.error(t('Price paid must be a non-negative number.'));
      return;
    }
    if ((form.paymentMode === 'deposit' || form.paymentMode === 'installments') && !(Number(form.pricePaid) > 0)) {
      toast.error(t('First payment must be greater than zero.'));
      return;
    }
    if (!form.paymentMethod) {
      toast.error(t('Select a payment method.'));
      return;
    }
    const coversFullPrice = Number(form.price) > 0 && Number(form.pricePaid) + 0.001 >= Number(form.price);
    if (form.paymentMode === 'deposit' && !coversFullPrice && !form.settleBy) {
      toast.error(t('Deposit requires an expected 2nd deposit date.'));
      return;
    }
    if (form.paymentMode === 'deposit' && form.depositPaidAt && isNaN(Date.parse(form.depositPaidAt))) {
      toast.error(t('Invalid first deposit date.'));
      return;
    }
    const installmentError = validateInstallmentForm(form, t);
    if (installmentError) { toast.error(installmentError); return; }
    if (form.discountPercent !== '' && (Number(form.discountPercent) < 0 || Number(form.discountPercent) > 100)) {
      toast.error(t('Discount percent must be between 0 and 100.'));
      return;
    }
    if (form.startDate && isNaN(Date.parse(form.startDate))) {
      toast.error(t('Invalid start date.'));
      return;
    }
    if (effectiveMakeException && !form.reason?.trim()) {
      toast.error(t('Please enter a reason for the exception.'));
      return;
    }
    const accessType = form.accessType === 'sessions' ? 'sessions' : 'unlimited';
    if (accessType === 'sessions') {
      const limit = Number(form.sessionLimit);
      if (!Number.isInteger(limit) || limit < 1) {
        toast.error(t('Session limit must be at least 1'));
        return;
      }
    }
    const activityType = form.activityType === 'sessions' ? 'sessions' : 'gym';
    if (activityType === 'sessions' && !form.categoryId) {
      toast.error(t('Category is required when activity type is sessions'));
      return;
    }
    if (form.endDate) {
      if (isNaN(Date.parse(form.endDate))) {
        toast.error(t('Invalid end date.'));
        return;
      }
      if (form.startDate && form.endDate <= form.startDate) {
        toast.error(t('End date must be after start date.'));
        return;
      }
    }
    const wantsShared = Boolean(
      canSharePackages && (selectedCatalogPkg?.isShared || form.shareAsShared)
    );
    if (wantsShared) {
      const shareErr = validateSharePartnersForm(form, t, sharedMemberCount);
      if (shareErr) { toast.error(shareErr); return; }
    }
    const manualMemberId = readManualMemberId();
    if (!manualMemberId.ok) return;
    if (saleBranch.missing) {
      setSaleBranchError(t('Select the branch this sale is for.'));
      toast.error(t('Select the branch this sale is for.'));
      return;
    }

    setLoading(true);
    try {
      const res = await createPackageException({
        memberId: memberLookupId(member),
        basePackageId: form.basePackageId,
        hasException: effectiveMakeException,
        name: form.name.trim(),
        activityType,
        categoryId: activityType === 'sessions' ? form.categoryId : null,
        duration: formatPackageDuration(durationToMonths(form.duration)),
        accessType,
        sessionLimit: accessType === 'sessions' ? Number(form.sessionLimit) : 0,
        price: Number(form.price),
        freezeLimitDays: Number(form.freezeLimitDays) || 0,
        invitationLimit: Number(form.invitationLimit) || 0,
        renewalDiscountPercent: Number(form.renewalDiscountPercent) || 0,
        description: form.description || null,
        promotions: promotionsFormToPayload(form.promotions),
        pricePaid: Number(form.pricePaid),
        discountPercent: Number(form.discountPercent) || 0,
        startDate: upgrade ? toLocalDateString(new Date()) : (form.startDate || undefined),
        endDate: form.endDate || undefined,
        reason: form.reason?.trim() || null,
        upgrade,
        locationId: deskLocationId,
        paymentPlan: buildPaymentPlanPayload(form),
        ...(appOrder?.id ? { appOrderId: appOrder.id } : {}),
        ...(manualMemberId.value != null ? { manualMemberId: manualMemberId.value } : {}),
        ...(wantsShared
          ? {
              shareAsShared: true,
              sharePartners: buildSharePartnersPayload(form),
            }
          : {}),
      });
      toast.success(upgrade ? t('Upgrade request sent for Owner, GM, or Accountant approval.') : t('Package request sent for Owner, GM, or Accountant approval.'));
      onSuccess(res.data?.request ?? null);
    } catch (e) {
      if (showMemberIdError(e)) return;
      toast.error(e.response?.data?.message ?? t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  const handleAccountantSubmit = async () => {
    if (loading) return;
    if (!form.basePackageId) { toast.error(t('Select a package.')); return; }
    if (!form.name?.trim()) { toast.error(t('Package name is required.')); return; }
    if (!isValidPackageDuration(form.duration)) { toast.error(t('Enter a valid duration in months')); return; }
    if (form.pricePaid === '' || form.pricePaid == null || isNaN(Number(form.pricePaid)) || Number(form.pricePaid) <= 0) {
      toast.error(t('Price paid must be greater than zero.'));
      return;
    }
    const coversFullPrice = Number(form.price) > 0 && Number(form.pricePaid) + 0.001 >= Number(form.price);
    if (form.paymentMode === 'deposit' && !coversFullPrice && !form.settleBy) {
      toast.error(t('Deposit requires an expected 2nd deposit date.'));
      return;
    }
    if (form.paymentMode === 'deposit' && form.depositPaidAt && isNaN(Date.parse(form.depositPaidAt))) {
      toast.error(t('Invalid first deposit date.'));
      return;
    }
    if (form.paymentMode === 'installments' && !(Number(form.pricePaid) > 0)) {
      toast.error(t('First payment must be greater than zero.'));
      return;
    }
    if (!form.paymentMethod) {
      toast.error(t('Select a payment method.'));
      return;
    }
    const installmentError = validateInstallmentForm(form, t);
    if (installmentError) { toast.error(installmentError); return; }
    if (form.discountPercent !== '' && (Number(form.discountPercent) < 0 || Number(form.discountPercent) > 100)) {
      toast.error(t('Discount percent must be between 0 and 100.'));
      return;
    }
    if (form.startDate && isNaN(Date.parse(form.startDate))) {
      toast.error(t('Invalid start date.'));
      return;
    }
    const accessType = form.accessType === 'sessions' ? 'sessions' : 'unlimited';
    if (accessType === 'sessions') {
      const limit = Number(form.sessionLimit);
      if (!Number.isInteger(limit) || limit < 1) {
        toast.error(t('Session limit must be at least 1'));
        return;
      }
    }
    const activityType = form.activityType === 'sessions' ? 'sessions' : 'gym';
    if (activityType === 'sessions' && !form.categoryId) {
      toast.error(t('Category is required when activity type is sessions'));
      return;
    }
    if (form.endDate) {
      if (isNaN(Date.parse(form.endDate))) {
        toast.error(t('Invalid end date.'));
        return;
      }
      if (form.startDate && form.endDate <= form.startDate) {
        toast.error(t('End date must be after start date.'));
        return;
      }
    }
    const wantsShared = Boolean(
      canSharePackages && (selectedCatalogPkg?.isShared || form.shareAsShared)
    );
    if (wantsShared) {
      const shareErr = validateSharePartnersForm(form, t, sharedMemberCount);
      if (shareErr) { toast.error(shareErr); return; }
    }
    const manualMemberId = readManualMemberId();
    if (!manualMemberId.ok) return;
    if (saleBranch.missing) {
      setSaleBranchError(t('Select the branch this sale is for.'));
      toast.error(t('Select the branch this sale is for.'));
      return;
    }

    setLoading(true);
    try {
      await assignPackage(memberLookupId(member), {
        packageId: form.basePackageId,
        name: form.name.trim(),
        activityType,
        categoryId: activityType === 'sessions' ? form.categoryId : null,
        duration: formatPackageDuration(durationToMonths(form.duration)),
        accessType,
        sessionLimit: accessType === 'sessions' ? Number(form.sessionLimit) : 0,
        price: Number(form.price),
        freezeLimitDays: Number(form.freezeLimitDays) || 0,
        invitationLimit: Number(form.invitationLimit) || 0,
        renewalDiscountPercent: Number(form.renewalDiscountPercent) || 0,
        promotions: promotionsFormToPayload(form.promotions),
        pricePaid: Number(form.pricePaid),
        discountPercent: Number(form.discountPercent) || 0,
        startDate: upgrade ? toLocalDateString(new Date()) : (form.startDate || undefined),
        endDate: form.endDate || undefined,
        upgrade,
        locationId: deskLocationId,
        paymentPlan: buildPaymentPlanPayload(form),
        ...(appOrder?.id ? { appOrderId: appOrder.id } : {}),
        ...(manualMemberId.value != null ? { manualMemberId: manualMemberId.value } : {}),
        ...(wantsShared
          ? {
              shareAsShared: true,
              sharePartners: buildSharePartnersPayload(form),
            }
          : {}),
      }, { idempotencyKey: saleKey.key() });
      saleKey.settle();
      toast.success(upgrade ? t('Package upgraded.') : t('Package assigned.'));
      onSuccess();
    } catch (e) {
      saleKey.settle(e);
      if (showMemberIdError(e)) return;
      toast.error(e.response?.data?.message ?? t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  // Reviewers (Accountant / Owner / GM): review a pending request before adding another
  if (pending && canReview) {
    return (
      <Modal open={open} onClose={onClose} title={t('Add Package — Review Request')} size="lg"
        footer={<Btn variant="ghost" size="sm" onClick={onClose}>{t('Close')}</Btn>}>
        <Alert type="warning">
          {pending.notificationMessage ||
            (pending.hasException
              ? t('{user} added package {package} with exception to member {member}', { user: pending.proposedBy?.name, package: pending.name, member: member.name })
              : t('{user} requested package {package} for member {member}', { user: pending.proposedBy?.name, package: pending.name, member: member.name }))}
        </Alert>
        <div style={{ fontSize: 12, color: 'var(--t3)', marginBottom: 16 }}>
          {rich(t('Proposed by {user} · Based on {package}'), { user: <strong><bdi>{pending.proposedBy?.name}</bdi></strong>, package: <strong><bdi>{pending.basePackage?.name}</bdi></strong> })}
          {pending.hasException ? ` · ${t('Exception terms')}` : ` · ${t('Standard catalog request')}`}
        </div>
        <PackageFormFields form={requestToForm(pending)} readOnly makeException={!!pending.hasException} />
        <PackagePromotionsEditor
          value={promotionsToForm(pending.promotions)}
          readOnly
          hint={t('Promotional gifts included with this request.')}
        />
        {pending.reason && (
          <div style={{ marginTop: 12, fontSize: 12, color: 'var(--t2)' }}>
            <strong>{t('Reason:')}</strong> {pending.reason}
          </div>
        )}
        {pending.requestedMemberId != null && (
          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--t2)' }}>
            <strong>{t('Requested Member ID:')}</strong> {pending.requestedMemberId}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 20 }}>
          <Btn variant="success" size="sm" onClick={() => { onClose(); onReview(pending._id, 'accepted'); }}>{t('Confirm')}</Btn>
          <Btn variant="danger" size="sm" onClick={() => { onClose(); onReview(pending._id, 'declined'); }}>{t('Decline')}</Btn>
        </div>
      </Modal>
    );
  }

  // Accountant, Owner, or staff granted bypass: assign directly
  if (canAssignDirectly) {
    return (
      <Modal open={open} onClose={onClose} title={upgrade ? t('Upgrade Package') : t('Add Package')} size="lg"
        footer={
          <>
            <Btn variant="ghost" size="sm" onClick={onClose}>{t('Cancel')}</Btn>
            <Btn size="sm" onClick={handleAccountantSubmit} disabled={loading || !!pending || !form.basePackageId || !form.name?.trim() || !isValidPackageDuration(form.duration) || form.pricePaid === ''}>
              {loading ? <Spinner size="sm" /> : upgrade ? t('Upgrade Package') : t('Assign Package')}
            </Btn>
          </>
        }>
        <div data-walkthrough="add-package-form">
        {pending && (
          <Alert type="warning">{t('This member already has a pending package request awaiting Owner, GM, or Accountant approval.')}</Alert>
        )}
        <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 16, lineHeight: 1.6 }}>
          {upgrade
            ? rich(t('Upgrade {member} to a new package starting today. The current package keeps its end date and price.'), { member: <strong><bdi>{member.name}</bdi></strong> })
            : rich(t('Assign a package to {member}. Select a base package to pre-fill, then enter or adjust all terms before assigning.'), { member: <strong><bdi>{member.name}</bdi></strong> })}
        </p>
        <Select
          label={t('Base Package *')}
          value={form.basePackageId}
          onChange={e => handlePackageChange(e.target.value)}
          placeholder={t('Search packages…')}
          initialLimit={5}
        >
          {packages.map(p => <option key={p._id} value={p._id}>{p.name} — {currency} {fmtNumber(p.price)} ({packageDurationLabel(t, p.duration)})</option>)}
        </Select>
        {form.basePackageId && (
          <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
            {canSharePackages && (
              <div style={{ padding: '12px 14px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <Switch
                  label={t('Shared package')}
                  hint={sharedPackageHint(t, {
                    catalogIsShared: Boolean(selectedCatalogPkg?.isShared),
                    accessType: form.accessType === 'sessions' ? 'sessions' : 'unlimited',
                    sharedMemberCount,
                  })}
                  checked={effectiveShared}
                  onChange={(checked) => {
                    const next = Boolean(checked);
                    const count = resolveFormSharedMemberCount(selectedCatalogPkg, next);
                    setForm((f) => ({
                      ...f,
                      shareAsShared: next,
                      sharePartners: ensureSharePartnerSlots(f.sharePartners, Math.max(1, count - 1)),
                    }));
                  }}
                  disabled={Boolean(selectedCatalogPkg?.isShared)}
                />
                {effectiveShared && (
                  <SharePartnersFields
                    form={form}
                    setForm={setForm}
                    t={t}
                    sharedMemberCount={sharedMemberCount}
                  />
                )}
              </div>
            )}
            <PackageFormFields form={form} set={set} allEditable lockStartDate={upgrade} showEndDate endDateOptional />
            {needsMemberId && !upgrade && (
              <Input
                label={t('Member ID (optional)')}
                name="manualMemberId"
                inputMode="numeric"
                placeholder={t('Automatic')}
                value={form.manualMemberId || ''}
                onChange={e => set('manualMemberId', e.target.value)}
                error={memberIdError}
                hint={t('Leave blank to assign the next Member ID automatically (from 500)')}
                fieldStyle={{ maxWidth: 280 }}
              />
            )}
            <SaleBranchSelect
              branch={saleBranch}
              error={saleBranchError}
              fieldStyle={{ maxWidth: 280 }}
            />
            <PackagePromotionsEditor
              value={form.promotions || []}
              onChange={(promotions) => setForm((f) => ({ ...f, promotions }))}
              excludePackageId={form.basePackageId}
              locationId={deskLocationId}
              hint={t('Catalog gifts are included. Extra gifts create an exception package.')}
            />
            {promoIsException && (
              <Alert type="info">
                {t('Extra gifts beyond the package promotions will be recorded as an exception.')}
              </Alert>
            )}
          </div>
        )}
        </div>
      </Modal>
    );
  }

  // Sales / Sales Manager: request only — never assigns directly unless granted bypass above
  return (
    <>
    <Modal open={open} onClose={onClose} title={upgrade ? t('Request Upgrade') : t('Request Package')} size="lg"
      footer={
        <>
          <Btn variant="ghost" size="sm" onClick={onClose}>{t('Cancel')}</Btn>
          <Btn size="sm" onClick={handleSalesManagerSubmit} disabled={loading || !form.basePackageId || pending}>
            {loading ? <Spinner size="sm" /> : upgrade ? t('Submit Upgrade') : t('Submit for Approval')}
          </Btn>
        </>
      }>
      <div data-walkthrough="add-package-form">
      {pending && (
        <Alert type="warning">{t('This member already has a pending package request awaiting Owner, GM, or Accountant approval.')}</Alert>
      )}
      <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 16, lineHeight: 1.6 }}>
        {upgrade
          ? rich(t('Request an upgrade for {member} starting today. An Owner, GM, or Accountant must approve it. The current package keeps its end date and price.'), { member: <strong><bdi>{member.name}</bdi></strong> })
          : rich(t('Request a package for {member}. An Owner, GM, or Accountant must approve before it is assigned. Turn on {exception} to customize terms.'), { member: <strong><bdi>{member.name}</bdi></strong>, exception: <strong>{t('Make Exception')}</strong> })}
      </p>

      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, marginBottom: form.basePackageId ? 0 : 16 }}>
        <div style={{ flex: 1 }}>
          <Select
            label={t('Package *')}
            value={form.basePackageId}
            onChange={e => handlePackageChange(e.target.value)}
            disabled={!!pending}
            placeholder={t('Search packages…')}
            initialLimit={5}
          >
            {packages.map(p => <option key={p._id} value={p._id}>{p.name} — {currency} {fmtNumber(p.price)} ({packageDurationLabel(t, p.duration)})</option>)}
          </Select>
        </div>
        {canCreateCatalogPackage && !pending && (
          <Btn variant="outline" size="sm" onClick={() => setShowCreatePackage(true)} style={{ marginBottom: 1 }}>
            {t('+ New Package')}
          </Btn>
        )}
      </div>

      {form.basePackageId && (
        <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div data-walkthrough="package-make-exception" style={{ padding: '12px 14px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8 }}>
            <Switch
              label={t('Make Exception')}
              hint={
                promoIsException
                  ? t('Extra promotional gifts beyond the catalog package are flagged as an exception.')
                  : (makeException
                    ? t('Fields are editable. Custom terms will be flagged as an exception.')
                    : t('Standard package terms — still requires Owner, GM, or Accountant approval.'))
              }
              checked={effectiveMakeException}
              onChange={(checked) => {
                if (!checked && promoIsException) return;
                setMakeException(checked);
              }}
              disabled={!!pending || promoIsException}
            />
          </div>
          {canSharePackages && (
            <div style={{ padding: '12px 14px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Switch
                label={t('Shared package')}
                hint={sharedPackageHint(t, {
                  catalogIsShared: Boolean(selectedCatalogPkg?.isShared),
                  accessType: form.accessType === 'sessions' ? 'sessions' : 'unlimited',
                  sharedMemberCount,
                })}
                checked={effectiveShared}
                onChange={(checked) => {
                  const next = Boolean(checked);
                  const count = resolveFormSharedMemberCount(selectedCatalogPkg, next);
                  setForm((f) => ({
                    ...f,
                    shareAsShared: next,
                    sharePartners: ensureSharePartnerSlots(f.sharePartners, Math.max(1, count - 1)),
                  }));
                }}
                disabled={!!pending || Boolean(selectedCatalogPkg?.isShared)}
              />
              {effectiveShared && (
                <SharePartnersFields
                  form={form}
                  setForm={setForm}
                  t={t}
                  sharedMemberCount={sharedMemberCount}
                  disabled={!!pending}
                />
              )}
            </div>
          )}
          <PackageFormFields form={form} set={set} readOnly={false} makeException={effectiveMakeException} lockStartDate={upgrade} showEndDate endDateOptional />
          {needsMemberId && !upgrade && (
            <Input
              label={t('Member ID (optional)')}
              name="manualMemberId"
              inputMode="numeric"
              placeholder={t('Automatic')}
              value={form.manualMemberId || ''}
              onChange={e => set('manualMemberId', e.target.value)}
              error={memberIdError}
              hint={t('Leave blank to assign the next Member ID automatically (from 500)')}
              fieldStyle={{ maxWidth: 280 }}
            />
          )}
          <SaleBranchSelect
            branch={saleBranch}
            error={saleBranchError}
            fieldStyle={{ maxWidth: 280 }}
          />
          <PackagePromotionsEditor
            value={form.promotions || []}
            onChange={(promotions) => setForm((f) => ({ ...f, promotions }))}
            excludePackageId={form.basePackageId}
            locationId={deskLocationId}
            hint={t('Catalog gifts are included. Add more to request an exception.')}
          />
          {promoIsException && (
            <Alert type="warning">
              {t('Extra gifts beyond the package promotions require Owner, GM, or Accountant approval.')}
            </Alert>
          )}
        </div>
      )}
      </div>
    </Modal>
    {canCreateCatalogPackage && (
      <CreateCatalogPackageModal
        open={showCreatePackage}
        onClose={() => setShowCreatePackage(false)}
        form={createForm}
        onChange={setCreateForm}
        errors={createErrors}
        onSubmit={handleCreateCatalogPackage}
        loading={creatingPackage}
      />
    )}
    </>
  );
}

function CreateCatalogPackageModal({ open, onClose, form, onChange, errors, onSubmit, loading }) {
  const { t } = useI18n();
  return (
    <Modal open={open} onClose={onClose} title={t('New Package')} size="md"
      footer={
        <>
          <Btn variant="ghost" size="sm" onClick={onClose} disabled={loading}>{t('Cancel')}</Btn>
          <Btn size="sm" onClick={onSubmit} disabled={loading}>
            {loading ? <Spinner size="sm" /> : t('Save to Catalog')}
          </Btn>
        </>
      }>
      <p style={{ fontSize: 13, color: 'var(--t3)', marginBottom: 14 }}>
        {t('Create a new package in the catalog. It will be available for all members after saving.')}
      </p>
      <CatalogPackageForm form={form} onChange={onChange} errors={errors} />
    </Modal>
  );
}
