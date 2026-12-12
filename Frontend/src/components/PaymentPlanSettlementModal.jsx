import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Modal, Btn, Input, Select, Textarea, Alert } from './ui';
import { useI18n } from '../i18n/useI18n';
import { useFormat } from '../i18n/useFormat';
import { tr } from '../i18n/translate';
import { useTenant } from '../context/TenantContext';
import {
  payMemberPaymentPlan,
  extendMemberPaymentPlan,
  adjustMemberInstallment,
  terminateMemberPaymentPlan,
} from '../api/endpoints';
import { PAYMENT_METHODS, paymentMethodLabel } from '../lib/paymentMethods';
import useSubmitKey from '../hooks/useSubmitKey';

/** API payment-plan / installment status → display label key. */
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

function planStatusLabel(t, status) {
  if (!status) return '—';
  return PLAN_STATUS_LABEL[status] ? t(PLAN_STATUS_LABEL[status]) : status;
}

function currentOrUpcomingInstallment(plan) {
  if (!plan?.installments?.length) return null;
  const overdue = plan.installments.find((r) => r.status === 'overdue');
  if (overdue) return overdue;
  const partial = plan.installments.find((r) => r.status === 'partial');
  if (partial) return partial;
  return plan.installments.find((r) => r.status === 'pending') || null;
}

/**
 * Settlement modal for deposit and installment payment plans.
 * Replaces prompt-based deposit actions with a single structured UI.
 */
export default function PaymentPlanSettlementModal({
  open,
  onClose,
  memberId,
  subscription,
  onSuccess,
}) {
  const { t } = useI18n();
  const { fmtNumber, fmtDate } = useFormat();
  const { currency = 'EGP' } = useTenant() || {};
  // useFormat never exported `money`; keep a local helper so render never calls undefined.
  const money = (n) => `${currency} ${typeof fmtNumber === 'function' ? fmtNumber(n) : Number(n || 0)}`;
  const plan = subscription?.paymentPlan;
  const mode = plan?.mode;
  const isInstallments = mode === 'installments';
  const current = useMemo(() => currentOrUpcomingInstallment(plan), [plan]);

  const remaining = Number(plan?.balanceDue) || 0;
  const currentOwed = current
    ? Math.max(0, (Number(current.agreedAmount) || 0) - (Number(current.paidAmount) || 0))
    : remaining;

  const [tab, setTab] = useState('pay');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('cash');
  const [note, setNote] = useState('');
  const [paidAt, setPaidAt] = useState('');
  const [waiveRemainder, setWaiveRemainder] = useState(false);
  const [extendDate, setExtendDate] = useState('');
  const [agreedAmount, setAgreedAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [terminateReason, setTerminateReason] = useState('');
  const [loading, setLoading] = useState(false);

  const isLateOnSecondDeposit = !isInstallments
    && plan
    && Number(plan.balanceDue) > 0
    && (
      plan.status === 'overdue'
      || (plan.deposit?.settleBy && new Date(plan.deposit.settleBy) <= new Date())
    );

  // One key per payment: a resend after a timeout is not recorded twice.
  const payKey = useSubmitKey();

  useEffect(() => {
    if (!open) return;
    payKey.reset();
    setTab('pay');
    setAmount(String(isInstallments ? (currentOwed || '') : (remaining || '')));
    setMethod('cash');
    setNote('');
    setPaidAt(new Date().toISOString().slice(0, 10));
    setWaiveRemainder(false);
    setExtendDate('');
    setAgreedAmount(current ? String(current.agreedAmount ?? '') : '');
    setAdjustReason('');
    setTerminateReason('');
  }, [open, remaining, currentOwed, isInstallments, current, payKey]);

  if (!plan || !['deposit', 'installments'].includes(mode)) return null;

  const subId = subscription._id || subscription.subscriptionId;

  const handlePay = async () => {
    if (loading) return;
    const cash = Number(amount);
    if (!(cash > 0) && !waiveRemainder) {
      toast.error(t('Enter a payment amount greater than zero, or waive the remainder.'));
      return;
    }
    if (cash > 0 && !method) {
      toast.error(t('Select a payment method.'));
      return;
    }
    setLoading(true);
    try {
      await payMemberPaymentPlan(memberId, subId, {
        amountPaid: cash > 0 ? cash : 0,
        waiveRemainder: Boolean(waiveRemainder),
        method: cash > 0 ? method : undefined,
        note: note.trim() || undefined,
        installmentIndex: current?.index,
        paidAt: paidAt || undefined,
      }, { idempotencyKey: payKey.key() });
      payKey.settle();
      toast.success(isInstallments
        ? t('Payment recorded.')
        : (cash >= remaining || waiveRemainder
          ? t('2nd deposit settled. Package started.')
          : t('Deposit payment recorded.')));
      onSuccess?.();
      onClose?.();
    } catch (e) {
      payKey.settle(e);
      toast.error(e.response?.data?.message ?? t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  const handleExtend = async () => {
    if (!extendDate) {
      toast.error(t('Choose a new due date.'));
      return;
    }
    setLoading(true);
    try {
      await extendMemberPaymentPlan(memberId, subId, {
        settleBy: extendDate,
        dueAt: extendDate,
        installmentIndex: current?.index,
      });
      toast.success(isInstallments ? t('Installment due date extended.') : t('Settle-by extended.'));
      onSuccess?.();
      onClose?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  const handleAdjust = async () => {
    if (!current?.index) {
      toast.error(t('No installment available to edit.'));
      return;
    }
    if (agreedAmount === '' || Number(agreedAmount) < 0 || Number.isNaN(Number(agreedAmount))) {
      toast.error(t('Enter a valid agreed amount.'));
      return;
    }
    setLoading(true);
    try {
      await adjustMemberInstallment(memberId, subId, {
        installmentIndex: current.index,
        agreedAmount: Number(agreedAmount),
        reason: adjustReason.trim() || undefined,
      });
      toast.success(t('Installment amount updated.'));
      onSuccess?.();
      onClose?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  const handleTerminate = async () => {
    setLoading(true);
    try {
      await terminateMemberPaymentPlan(memberId, subId, {
        reason: terminateReason.trim() || undefined,
      });
      toast.success(t('Payment plan package terminated.'));
      onSuccess?.();
      onClose?.();
    } catch (e) {
      toast.error(e.response?.data?.message ?? t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  const tabs = [
    { id: 'pay', label: t('Record payment') },
    { id: 'extend', label: t('Extend due date') },
    ...(isInstallments ? [{ id: 'adjust', label: t('Edit agreed amount') }] : []),
    { id: 'terminate', label: t('Terminate') },
  ];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isInstallments ? t('Installment settlement') : t('2nd deposit settlement')}
      size="lg"
      footer={(
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Btn variant="ghost" size="sm" onClick={onClose} disabled={loading}>{t('Cancel')}</Btn>
          {tab === 'pay' && (
            <Btn size="sm" onClick={handlePay} disabled={loading}>
              {waiveRemainder && !(Number(amount) > 0) ? t('Waive remainder') : t('Record payment')}
            </Btn>
          )}
          {tab === 'extend' && (
            <Btn size="sm" onClick={handleExtend} disabled={loading}>{t('Extend')}</Btn>
          )}
          {tab === 'adjust' && (
            <Btn size="sm" onClick={handleAdjust} disabled={loading}>{t('Save amount')}</Btn>
          )}
          {tab === 'terminate' && (
            <Btn variant="danger" size="sm" onClick={handleTerminate} disabled={loading}>{t('Terminate package')}</Btn>
          )}
        </div>
      )}
    >
      <div data-walkthrough="settle-payment-plan-form">
      {isLateOnSecondDeposit && (
        <Alert type="danger">
          {t('Late on 2nd deposit. Package cannot be used until the remaining balance is settled.')}
        </Alert>
      )}
      {!isInstallments && !isLateOnSecondDeposit && remaining > 0 && (
        <Alert type="warning">
          {t('Package is not usable until the 2nd deposit is paid. Start date will be the payment date below.')}
        </Alert>
      )}

      <div style={{ display: 'grid', gap: 8, marginBottom: 14, fontSize: 13 }}>
        <div><strong>{t('List price')}:</strong> {money(plan.listPrice ?? 0)}</div>
        <div><strong>{t('Cash collected')}:</strong> {money(plan.amountPaidTotal ?? 0)}</div>
        <div><strong>{t('Balance due')}:</strong> {money(remaining)}</div>
        <div>
          <strong>{t('Status')}:</strong>{' '}
          {isLateOnSecondDeposit ? t('Late on 2nd deposit') : planStatusLabel(t, plan.status)}
        </div>
        {!isInstallments && (plan.deposit?.initialPaidAt || plan.payments?.find((p) => p.kind === 'deposit_initial')?.at) && (
          <div>
            <strong>{t('1st deposit date')}:</strong>{' '}
            {fmtDate(plan.deposit?.initialPaidAt || plan.payments.find((p) => p.kind === 'deposit_initial')?.at)}
          </div>
        )}
        {!isInstallments && plan.deposit?.settleBy && (
          <div><strong>{t('Expected 2nd deposit')}:</strong> {fmtDate(plan.deposit.settleBy)}</div>
        )}
        {isInstallments && current && (
          <div style={{
            marginTop: 4, padding: '10px 12px', borderRadius: 8,
            border: '1px solid var(--border)', background: 'var(--bg)',
          }}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>
              {t('Current installment')} #{current.index}
            </div>
            <div>{t('Due date')}: {fmtDate(current.dueAt)} · {t('Status')}: {planStatusLabel(t, current.status)}</div>
            <div>
              {t('Agreed')}: {money(current.agreedAmount)} · {t('Paid so far')}: {money(current.paidAmount || 0)} · {t('Owed')}: {money(currentOwed)}
            </div>
          </div>
        )}
      </div>

      {isInstallments && Array.isArray(plan.installments) && plan.installments.length > 0 && (
        <div style={{ marginBottom: 14, overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--t3)' }}>
                <th style={{ padding: '4px 6px' }}>#</th>
                <th style={{ padding: '4px 6px' }}>{t('Due date')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Agreed')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Paid so far')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Status')}</th>
              </tr>
            </thead>
            <tbody>
              {plan.installments.map((row) => (
                <tr
                  key={row.index}
                  style={{
                    borderTop: '1px solid var(--border)',
                    background: current?.index === row.index ? 'var(--amber-bg, rgba(245,158,11,0.08))' : undefined,
                  }}
                >
                  <td style={{ padding: '6px' }}>{row.index}</td>
                  <td style={{ padding: '6px' }}>{fmtDate(row.dueAt)}</td>
                  <td style={{ padding: '6px' }}>{money(row.agreedAmount)}</td>
                  <td style={{ padding: '6px' }}>{money(row.paidAmount || 0)}</td>
                  <td style={{ padding: '6px' }}>{planStatusLabel(t, row.status)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {Array.isArray(plan.payments) && plan.payments.length > 0 && (
        <div style={{ marginBottom: 14, overflowX: 'auto' }}>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>{t('Payment history')}</div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--t3)' }}>
                <th style={{ padding: '4px 6px' }}>{t('Date')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Amount')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Payment method')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Note')}</th>
              </tr>
            </thead>
            <tbody>
              {[...plan.payments].slice().reverse().map((entry, idx) => (
                <tr key={`${entry.at}-${idx}`} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '6px' }}>{fmtDate(entry.at)}</td>
                  <td style={{ padding: '6px' }}>{money(entry.amount || 0)}</td>
                  <td style={{ padding: '6px' }}>{paymentMethodLabel(entry.method, t)}</td>
                  <td style={{ padding: '6px', color: 'var(--t3)' }}>{entry.note || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
        {tabs.map((item) => (
          <Btn
            key={item.id}
            size="xs"
            variant={tab === item.id ? 'primary' : 'outline'}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </Btn>
        ))}
      </div>

      {tab === 'pay' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <Input
            label={t('Amount collected ({currency})', { currency })}
            type="number"
            min="0"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            hint={isInstallments
              ? t('May be more or less than the agreed installment — surplus rolls forward.')
              : t('Cash collected for the 2nd deposit. When balance hits zero the package starts on the payment date.')}
          />
          <Input
            label={isInstallments ? t('Payment date') : t('2nd deposit payment date')}
            type="date"
            value={paidAt}
            onChange={(e) => setPaidAt(e.target.value)}
            hint={!isInstallments
              ? t('Becomes the package start date when the deposit is fully settled.')
              : undefined}
          />
          <Select
            label={t('Payment method')}
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            hint={t('Required when recording a payment amount.')}
          >
            {PAYMENT_METHODS.map((m) => (
              <option key={m.value} value={m.value}>{t(m.label)}</option>
            ))}
          </Select>
          <Textarea
            label={t('Note')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
          />
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={waiveRemainder}
              onChange={(e) => setWaiveRemainder(e.target.checked)}
            />
            {t('Waive remaining balance after this payment')}
          </label>
        </div>
      )}

      {tab === 'extend' && (
        <Input
          label={isInstallments ? t('New installment due date') : t('New expected 2nd deposit date')}
          type="date"
          value={extendDate}
          onChange={(e) => setExtendDate(e.target.value)}
          hint={t('Moves the expected 2nd deposit date. Clears the late flag if previously overdue.')}
        />
      )}

      {tab === 'adjust' && isInstallments && (
        <div style={{ display: 'grid', gap: 12 }}>
          <Input
            label={t('Agreed amount ({currency})', { currency })}
            type="number"
            min="0"
            step="0.01"
            value={agreedAmount}
            onChange={(e) => setAgreedAmount(e.target.value)}
            hint={t('Edits the current/upcoming installment only. Logged in the adjustments ledger.')}
          />
          <Input
            label={t('Reason')}
            value={adjustReason}
            onChange={(e) => setAdjustReason(e.target.value)}
            placeholder={t('Optional')}
          />
        </div>
      )}

      {tab === 'terminate' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <Alert type="warning">
            {t('Terminating ends this package and clears the payment block. This cannot be undone from here.')}
          </Alert>
          <Input
            label={t('Termination reason')}
            value={terminateReason}
            onChange={(e) => setTerminateReason(e.target.value)}
            placeholder={t('Optional')}
          />
        </div>
      )}
      </div>
    </Modal>
  );
}
