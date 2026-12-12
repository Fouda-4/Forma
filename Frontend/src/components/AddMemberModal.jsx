import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import { Modal, Input, Select, Btn, Spinner } from './ui';
import {
  createMember,
  getSalesUsers,
  getCoachTeam,
  getPackages,
  assignPackage,
  createPackageException,
} from '../api/endpoints';
import { mapFieldErrors, focusFirstInvalidField, getFirstFieldErrorMessage } from '../lib/formErrors';
import { isValidPhone, isDateInFuture } from '../lib/validation';
import { useLocationScope, ALL_LOCATIONS } from '../context/LocationContext';
import { useAuth } from '../context/AuthContext';
import { useTenant } from '../context/TenantContext';
import { hasAccess } from '../lib/access';
import { useI18n } from '../i18n/useI18n';
import { tr } from '../i18n/translate';
import { PAYMENT_METHODS } from '../lib/paymentMethods';
import { parseManualId } from '../lib/manualId';
import { memberLookupId } from '../lib/memberLookupId';
import useSubmitKey from '../hooks/useSubmitKey';

// Values are sent to the API as-is; labels are translated at render time.
const SOURCES = [
  tr('Social media'), tr('Walk in'), tr('Word of mouth'), tr('referral'),
  tr('sales call'), tr('data entry'), tr('others'),
];

const EMPTY_PKG = {
  packageId: '',
  name: '',
  activityType: 'gym',
  categoryId: '',
  accessType: 'unlimited',
  sessionLimit: '',
  duration: '',
  price: '',
  pricePaid: '',
  discountPercent: '0',
  freezeLimitDays: '0',
  invitationLimit: '0',
  renewalDiscountPercent: '0',
  paymentMethod: 'cash',
};

export default function AddMemberModal({ open, onClose, onSuccess, defaultSalesRep = null, initialPhone = '' }) {
  const { t } = useI18n();
  const { user } = useAuth();
  const { hasFeature } = useTenant();
  const { multiEnabled, locations, selectedLocationId } = useLocationScope();
  const coachingEnabled = hasFeature('coaching');
  // In "All branches" with several branches the seller picks the sale branch (no default).
  const defaultLoc =
    selectedLocationId && selectedLocationId !== ALL_LOCATIONS
      ? selectedLocationId
      : (locations.length === 1 ? locations[0]._id : '');
  const mustPickSaleBranch = multiEnabled && locations.length > 1;
  const init = {
    name: '', phones: initialPhone, gender: '', birthdate: '', source: '',
    assignedSales: '', coachId: '', locationId: defaultLoc, systemId: '',
  };
  const [form, setForm] = useState(init);
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(false);
  // One key per package sale: a resend after a timeout does not sell it twice.
  const saleKey = useSubmitKey();
  const [sales, setSales] = useState([]);
  const [coaches, setCoaches] = useState([]);
  const [step, setStep] = useState('details'); // details | package
  const [memberRef, setMemberRef] = useState(null); // { systemId, name }
  const [packages, setPackages] = useState([]);
  const [pkgForm, setPkgForm] = useState(EMPTY_PKG);
  const [pkgErrors, setPkgErrors] = useState({});
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const setPkg = (k, v) => setPkgForm((f) => {
    const updated = { ...f, [k]: v };
    if (k === 'price' || k === 'discountPercent') {
      const price = Number(k === 'price' ? v : updated.price) || 0;
      const discount = Math.min(100, Math.max(0, Number(k === 'discountPercent' ? v : updated.discountPercent) || 0));
      updated.pricePaid = String(Math.round(price * (1 - discount / 100)));
    }
    return updated;
  });

  const canAssignDirectly = user?.role === 'Accountant'
    || user?.role === 'Owner'
    || user?.role === 'General Manager'
    || hasAccess(user, 'bypass_package_approval');
  const canRequestPackage = hasAccess(user, 'request_package')
    || user?.role === 'Sales'
    || user?.role === 'Sales Manager';
  const canOfferPackage = canAssignDirectly || canRequestPackage;

  const resetAll = useCallback((loc = defaultLoc) => {
    setForm({
      name: '', phones: '', gender: '', birthdate: '', source: '',
      assignedSales: '', coachId: '', locationId: loc, systemId: '',
    });
    setErrors({});
    setStep('details');
    setMemberRef(null);
    setPkgForm(EMPTY_PKG);
  }, [defaultLoc]);

  // Reset form and pre-fill phone when modal opens
  useEffect(() => {
    if (!open) return;
    const loc =
      selectedLocationId && selectedLocationId !== ALL_LOCATIONS
        ? selectedLocationId
        : (locations.length === 1 ? locations[0]._id : '');
    setForm({ ...init, phones: initialPhone, locationId: loc });
    setErrors({});
    setStep('details');
    setMemberRef(null);
    setPkgForm(EMPTY_PKG);
    saleKey.reset();
  }, [open, selectedLocationId, locations]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load sales users and coaches when modal opens
  useEffect(() => {
    if (!open) return;
    const salesPromise = getSalesUsers({ skipGlobalError: true }).then((sRes) => {
      setSales(sRes.data.salesUsers ?? []);
    });
    const coachPromise = coachingEnabled
      ? getCoachTeam({ skipGlobalError: true }).then((cRes) => {
          setCoaches(cRes.data.coaches ?? cRes.data.team ?? []);
        })
      : Promise.resolve(setCoaches([]));
    Promise.all([salesPromise, coachPromise]).catch(() => {});
  }, [open, coachingEnabled]);

  useEffect(() => {
    if (!open || step !== 'package' || !canOfferPackage) return;
    getPackages({ limit: 100 })
      .then((res) => setPackages(res.data?.packages ?? []))
      .catch(() => toast.error(t('Failed to load packages.')));
  }, [open, step, canOfferPackage, t]);

  const finishSuccess = (systemId) => {
    window.dispatchEvent(new CustomEvent('members-changed'));
    resetAll(defaultLoc);
    onSuccess?.(systemId);
  };

  const goToPackageStep = (member) => {
    const systemId = member?.systemId ?? member?._id;
    setMemberRef({ systemId, name: member?.name || form.name.trim(), memberId: member?.memberId ?? null });
    setPkgForm(EMPTY_PKG);
    setPkgErrors({});
    if (canOfferPackage) {
      setStep('package');
    } else {
      toast.success(t('Member added!'));
      finishSuccess(systemId);
    }
  };

  const validate = () => {
    const e = {};
    const nameTrim = form.name.trim();
    const phoneTrim = form.phones.trim();

    if (!nameTrim) {
      e.name = t('Name is required');
    } else if (nameTrim.length > 120) {
      e.name = t('Name must not exceed 120 characters');
    }

    if (!phoneTrim) {
      e.phones = t('Phone is required');
    } else if (!isValidPhone(phoneTrim)) {
      e.phones = t('Phone must be 5–40 characters and contain valid phone digits');
    }

    if (form.birthdate && isDateInFuture(form.birthdate)) {
      e.birthdate = t('Birthdate cannot be in the future');
    }

    if (!parseManualId(form.systemId, 'S').valid) {
      e.systemId = t('System ID must be a whole number');
    }

    setErrors(e);
    return !Object.keys(e).length;
  };

  const handleSubmit = async () => {
    if (!validate()) return;
    // Blank = next automatic id (S500+); a typed id may be any free number.
    const manualSystemId = parseManualId(form.systemId, 'S').value;
    setLoading(true);
    try {
      const res = await createMember({
        name: form.name.trim(),
        phones: form.phones.trim(),
        gender: form.gender || null,
        birthdate: form.birthdate || null,
        source: form.source || null,
        assignedSales: form.assignedSales || defaultSalesRep || null,
        coachId: form.coachId || null,
        ...(manualSystemId != null ? { systemId: manualSystemId } : {}),
      }, { skipGlobalError: true });
      goToPackageStep(res.data?.member);
    } catch (e) {
      const code = e.normalized?.code || e.response?.data?.code;
      const data = e.response?.data || {};
      if (code === 'SYSTEM_ID_TAKEN') {
        setErrors({ systemId: t('System ID S{id} is already in use', { id: manualSystemId }) });
      } else if (code === 'MEMBER_EXISTS_HERE' && (data.member || data.existing)) {
        // Members are gym-wide: the same person is used at every branch.
        const member = data.member || data.existing;
        toast.error(t('This person is already registered at this gym.'));
        finishSuccess(member.systemId);
        onClose?.();
      } else if (e.normalized?.code === 'VALIDATION_FAILED' && e.normalized.fieldErrors) {
        setErrors(mapFieldErrors(e.normalized.fieldErrors));
        focusFirstInvalidField(e.normalized.fieldErrors);
      } else if (e.normalized?.status !== 429) {
        toast.error(e.normalized?.message || data.message || t('Failed to add member.'));
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePackageSelect = (id) => {
    const pkg = packages.find((p) => p._id === id);
    if (!pkg) {
      setPkg('packageId', id);
      return;
    }
    const discount = Math.min(100, Math.max(0, Number(pkgForm.discountPercent) || 0));
    const activityType = pkg.activityType === 'sessions' ? 'sessions' : 'gym';
    const categoryId = activityType === 'sessions'
      ? String(pkg.categoryId?._id || pkg.categoryId || '')
      : '';
    const accessType = pkg.accessType === 'sessions' ? 'sessions' : 'unlimited';
    setPkgForm({
      packageId: id,
      name: pkg.name,
      activityType,
      categoryId,
      accessType,
      sessionLimit: accessType === 'sessions' ? String(pkg.sessionLimit ?? '') : '',
      duration: pkg.duration,
      price: String(pkg.price),
      pricePaid: String(Math.round(pkg.price * (1 - discount / 100))),
      discountPercent: String(discount),
      freezeLimitDays: String(pkg.freezeLimitDays ?? 0),
      invitationLimit: String(pkg.invitationLimit ?? 0),
      renewalDiscountPercent: String(pkg.renewalDiscountPercent ?? 0),
      paymentMethod: pkgForm.paymentMethod || 'cash',
    });
  };

  const handleAssignPackage = async () => {
    if (loading || !memberRef?.systemId) return;
    if (!pkgForm.packageId) {
      toast.error(t('Select a package.'));
      return;
    }
    if (mustPickSaleBranch && !form.locationId) {
      setErrors((prev) => ({ ...prev, locationId: t('Select the branch this sale is for.') }));
      toast.error(t('Select the branch this sale is for.'));
      return;
    }
    if (!pkgForm.name?.trim()) {
      toast.error(t('Package name is required.'));
      return;
    }
    if (Number(pkgForm.pricePaid) <= 0) {
      toast.error(t('Price paid must be greater than zero.'));
      return;
    }
    if (!pkgForm.paymentMethod) {
      toast.error(t('Select a payment method.'));
      return;
    }

    const activityType = pkgForm.activityType === 'sessions' ? 'sessions' : 'gym';
    const categoryId = activityType === 'sessions' ? (pkgForm.categoryId || null) : null;
    if (activityType === 'sessions' && !categoryId) {
      toast.error(t('Category is required when activity type is sessions'));
      return;
    }
    const accessType = pkgForm.accessType === 'sessions' ? 'sessions' : 'unlimited';
    if (accessType === 'sessions') {
      const limit = Number(pkgForm.sessionLimit);
      if (!Number.isInteger(limit) || limit < 1) {
        toast.error(t('Session limit must be at least 1'));
        return;
      }
    }
    const manualMemberIdParsed = parseManualId(pkgForm.manualMemberId, 'M');
    if (!manualMemberIdParsed.valid) {
      setPkgErrors({ manualMemberId: t('Member ID must be a whole number') });
      return;
    }
    const manualMemberId = manualMemberIdParsed.value;
    setPkgErrors({});

    setLoading(true);
    try {
      const paymentPlan = {
        mode: 'full',
        listPrice: Number(pkgForm.price) || undefined,
        method: pkgForm.paymentMethod,
      };
      const payload = {
        packageId: pkgForm.packageId,
        name: pkgForm.name.trim(),
        activityType,
        categoryId,
        accessType,
        sessionLimit: accessType === 'sessions' ? Number(pkgForm.sessionLimit) : 0,
        duration: pkgForm.duration,
        price: Number(pkgForm.price) || 0,
        freezeLimitDays: Number(pkgForm.freezeLimitDays) || 0,
        invitationLimit: Number(pkgForm.invitationLimit) || 0,
        renewalDiscountPercent: Number(pkgForm.renewalDiscountPercent) || 0,
        pricePaid: Number(pkgForm.pricePaid),
        discountPercent: Number(pkgForm.discountPercent) || 0,
        locationId: form.locationId || undefined,
        paymentPlan,
        ...(manualMemberId != null ? { manualMemberId } : {}),
      };

      if (canAssignDirectly) {
        await assignPackage(memberLookupId(memberRef), payload, { idempotencyKey: saleKey.key() });
        saleKey.settle();
        toast.success(t('Package assigned.'));
      } else {
        await createPackageException({
          memberId: String(memberRef.systemId),
          basePackageId: pkgForm.packageId,
          hasException: false,
          name: payload.name,
          activityType: payload.activityType,
          categoryId: payload.categoryId,
          accessType: payload.accessType,
          sessionLimit: payload.sessionLimit,
          duration: payload.duration,
          price: payload.price,
          freezeLimitDays: payload.freezeLimitDays,
          invitationLimit: payload.invitationLimit,
          renewalDiscountPercent: payload.renewalDiscountPercent,
          pricePaid: payload.pricePaid,
          discountPercent: payload.discountPercent,
          reason: null,
          paymentPlan,
          locationId: form.locationId || undefined,
          ...(manualMemberId != null ? { manualMemberId } : {}),
        });
        toast.success(t('Package request sent for Owner, GM, or Accountant approval.'));
      }
      finishSuccess(memberRef.systemId);
      onClose?.();
    } catch (e) {
      saleKey.settle(e);
      const pkgCode = e.normalized?.code || e.response?.data?.code;
      if (pkgCode === 'MEMBER_ID_TAKEN' || pkgCode === 'MEMBER_ID_ALREADY_SET') {
        setPkgErrors({ manualMemberId: e.response?.data?.message || t('Member ID is already in use') });
        return;
      }
      const fieldMsg = getFirstFieldErrorMessage(e.normalized?.fieldErrors);
      toast.error(fieldMsg || e.normalized?.message || e.response?.data?.message || t('Failed.'));
    } finally {
      setLoading(false);
    }
  };

  const handleSkipPackage = () => {
    const systemId = memberRef?.systemId;
    toast.success(t('Member added!'));
    finishSuccess(systemId);
    onClose?.();
  };

  const handleClose = () => {
    if (loading) return;
    if (step === 'package' && memberRef?.systemId) {
      finishSuccess(memberRef.systemId);
    }
    resetAll(defaultLoc);
    onClose?.();
  };

  return (
    <>
      <Modal
        open={open}
        onClose={handleClose}
        title={step === 'package' ? t('Assign Package') : t('Add Person')}
        footer={
          step === 'package' ? (
            <>
              <Btn variant="ghost" size="sm" onClick={handleSkipPackage} disabled={loading}>{t('Skip')}</Btn>
              <Btn size="sm" onClick={handleAssignPackage} disabled={loading}>
                {loading ? <Spinner size="sm" /> : (canAssignDirectly ? t('Assign Package') : t('Request Package'))}
              </Btn>
            </>
          ) : (
            <>
              <Btn variant="ghost" size="sm" onClick={handleClose}>{t('Cancel')}</Btn>
              <Btn size="sm" onClick={handleSubmit} disabled={loading}>
                {loading ? <Spinner size="sm" /> : t('Add')}
              </Btn>
            </>
          )
        }
      >
        {step === 'package' ? (
          <div>
            <p style={{ fontSize: 13, color: 'var(--t2)', marginBottom: 12 }}>
              {t('Assign a package for {name}, or skip for now.', {
                name: memberRef?.name || t('this member'),
              })}
            </p>
            {mustPickSaleBranch && (
              <div style={{ marginBottom: 12 }}>
                <Select
                  label={t('Sold at branch')}
                  value={form.locationId}
                  onChange={(e) => {
                    set('locationId', e.target.value);
                    setErrors((prev) => ({ ...prev, locationId: undefined }));
                  }}
                  error={errors.locationId}
                  hint={t('For sales reports only. Where the package can be used is set on the package.')}
                >
                  <option value="">{t('Select branch')}</option>
                  {locations.map((loc) => (
                    <option key={loc._id} value={loc._id}>{loc.name}</option>
                  ))}
                </Select>
              </div>
            )}
            <Select
              label={t('Package')}
              value={pkgForm.packageId}
              onChange={(e) => handlePackageSelect(e.target.value)}
            >
              <option value="">{t('— Select —')}</option>
              {packages.map((pkg) => (
                <option key={pkg._id} value={pkg._id}>
                  {pkg.name}
                </option>
              ))}
            </Select>
            <div className="grid-2-form" style={{ marginTop: 12 }}>
              <Input
                label={t('Price paid')}
                type="number"
                value={pkgForm.pricePaid}
                onChange={(e) => setPkg('pricePaid', e.target.value)}
              />
              <Input
                label={t('Discount %')}
                type="number"
                value={pkgForm.discountPercent}
                onChange={(e) => setPkg('discountPercent', e.target.value)}
              />
              <Select
                label={t('Payment method')}
                value={pkgForm.paymentMethod || 'cash'}
                onChange={(e) => setPkg('paymentMethod', e.target.value)}
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m.value} value={m.value}>{t(m.label)}</option>
                ))}
              </Select>
              {memberRef?.memberId == null && (
                <Input
                  label={t('Member ID (optional)')}
                  name="manualMemberId"
                  inputMode="numeric"
                  placeholder={t('Automatic')}
                  value={pkgForm.manualMemberId || ''}
                  onChange={(e) => setPkg('manualMemberId', e.target.value)}
                  error={pkgErrors.manualMemberId}
                  hint={t('Leave blank to assign the next Member ID automatically (from 500)')}
                />
              )}
            </div>
          </div>
        ) : (
          <>
            <div data-walkthrough="add-guest-form" className="grid-2-form">
              <Input label={t('Full Name *')} value={form.name} onChange={e => set('name', e.target.value)} error={errors.name} />
              <Input label={t('Phone *')} value={form.phones} onChange={e => set('phones', e.target.value)} error={errors.phones} />
              <Select label={t('Gender')} value={form.gender} onChange={e => set('gender', e.target.value)}>
                <option value="">{t('— Select —')}</option>
                <option value="male">{t('Male')}</option>
                <option value="female">{t('Female')}</option>
              </Select>
              <Input label={t('Birthdate')} type="date" value={form.birthdate} onChange={e => set('birthdate', e.target.value)} error={errors.birthdate} />
              <Select label={t('Source')} value={form.source} onChange={e => set('source', e.target.value)}>
                <option value="">{t('— Select —')}</option>
                {SOURCES.map(s =>
                  <option key={s} value={s}>{t(s)}</option>
                )}
              </Select>
              <Input
                label={t('System ID (optional)')}
                name="systemId"
                inputMode="numeric"
                placeholder={t('Automatic')}
                value={form.systemId}
                onChange={e => set('systemId', e.target.value)}
                error={errors.systemId}
                hint={t('Leave blank to assign the next ID automatically (from S500)')}
              />
            </div>
            <div className="grid-2-form" style={{ marginTop: 12 }}>
              <Select label={t('Assign Sales Rep')} value={form.assignedSales} onChange={e => set('assignedSales', e.target.value)}>
                <option value="">{t('— None —')}</option>
                {sales.map(s => <option key={s._id} value={s._id}>{`${s.name} (${t(s.role)})`}</option>)}
              </Select>
              <Select label={t('Assign Coach')} value={form.coachId} onChange={e => set('coachId', e.target.value)}>
                <option value="">{t('— None —')}</option>
                {coaches.filter(c => ['Coach', 'Head Coach'].includes(c.role)).map(c =>
                  <option key={c._id} value={c._id}>{c.name}</option>
                )}
              </Select>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
