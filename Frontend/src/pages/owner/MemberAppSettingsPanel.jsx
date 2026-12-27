import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, CheckCircle2, ChevronDown, Lock } from 'lucide-react';
import { getMemberAppSettings, testMemberAppOnline, updateMemberAppSettings } from '../../api/endpoints';
import { Alert, Btn, Card, CardHeader, Input, Select, Spinner, Switch, Textarea } from '../../components/ui';
import { useI18n } from '../../i18n/useI18n';

const MODULE_ORDER = ['catalog', 'booking', 'purchases', 'requests', 'coaching', 'training', 'pictures'];
const TRAINING_PARTS = ['records', 'measurements', 'insights', 'ptPreview'];
// Format examples, not prose: the same in every language.
const IPA_EXAMPLE = 'yourgym@instapay';
const LINK_EXAMPLE = 'https://ipn.eg/S/...';
const SECRET_KEY_EXAMPLE = 'egy_sk_live_...';
const PUBLIC_KEY_EXAMPLE = 'egy_pk_live_...';
const INTEGRATION_EXAMPLE = '4567890';
const PROVIDER_NAMES = { paymob: 'Paymob', geidea: 'Geidea' };

function useLabels() {
  const { t } = useI18n();
  return {
    modules: {
      catalog: {
        label: t('Shop and schedule'),
        who: t('Members and guests'),
        hint: t('Adds the Shop tab with your packages, and the Schedule tab if you run classes. This is for looking only: booking and buying are the next two switches.'),
      },
      booking: {
        label: t('Class booking'),
        who: t('Members and guests'),
        hint: t('Adds a Book button to each class, the waitlist for full classes, and Bookings under My activity.'),
      },
      purchases: {
        label: t('Buying in the app'),
        who: t('Members and guests'),
        hint: t('Adds ordering to the Shop, paying for a single class, and Orders under My activity. You choose the ways to pay.'),
      },
      requests: {
        label: t('Freeze and PT requests'),
        who: t('Members only'),
        hint: t('Adds Requests under My activity: members ask for a freeze or a PT session, and staff approve it.'),
      },
      coaching: {
        label: t('Coaching plans'),
        who: t('Members with PT'),
        hint: t('Adds their workout and nutrition plans, InBody results and PT session booking.'),
      },
      training: {
        label: t('My training'),
        who: t('Members only'),
        hint: t('Every member logs their own workouts, with or without PT. Coaches see them only while the member has PT'),
      },
      pictures: {
        label: t('Share pictures'),
        who: t('Members only'),
        hint: t('Adds My pictures in Account and Share buttons on classes, badges and workouts. Members post them with your name and logo on them. Workout pictures also need My training or Coaching plans.'),
      },
    },
    training: {
      records: { label: t('Records and streaks'), hint: t('Best sets, weekly streak and visit milestones') },
      measurements: { label: t('Body measurements'), hint: t('Members log their weight and InBody results') },
      insights: { label: t('Automatic tips'), hint: t('For example: a lift that has not improved for 3 weeks') },
      ptPreview: { label: t('PT preview'), hint: t('Coach profiles, a sample plan and the "I\'m interested in PT" button') },
    },
    payments: {
      at_gym: t('Pay at the gym'),
      instapay: t('InstaPay / bank transfer'),
      online: t('Online card payment'),
    },
  };
}

/** One app feature: what it adds, who gets it, what it still needs, and its own settings folded under it. */
function FeatureRow({ id, label, who, hint, checked, disabled, warning, open, onToggleOpen, onChange, children }) {
  const { t } = useI18n();
  const panelId = `member-app-${id}-settings`;
  const hasSettings = checked && Boolean(children);
  return (
    <div style={{ padding: '14px 0', borderTop: '1px solid var(--border)' }}>
      <Switch
        label={label}
        hint={<><strong style={{ color: 'var(--t3)' }}>{who}</strong>{' · '}{hint}</>}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      {warning && (
        <div role="status" style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 6, fontSize: 12, fontWeight: 600, color: 'var(--warning, #B45309)' }}>
          <AlertTriangle size={14} aria-hidden style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{warning}</span>
        </div>
      )}
      {hasSettings && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`${label}: ${t('Settings')}`}
          onClick={onToggleOpen}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginTop: 4, padding: '6px 0', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--navy)' }}
        >
          {t('Settings')}
          <ChevronDown size={14} aria-hidden style={{ transform: open ? 'rotate(180deg)' : 'none' }} />
        </button>
      )}
      {hasSettings && open && (
        <div id={panelId} style={{ display: 'grid', gap: 14, marginTop: 8, marginInlineStart: 4, paddingInlineStart: 14, borderInlineStart: '2px solid var(--border)' }}>
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * Owner settings for the member app and web portal: one row per
 * feature with its own settings under it, then what is always in the app, then
 * what Forma did not grant (the server refuses those too).
 */
export default function MemberAppSettingsPanel({ isOwner }) {
  const { t } = useI18n();
  const labels = useLabels();
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  // Which features have their settings unfolded.
  const [open, setOpen] = useState({});
  // Secrets are write-only: typed here, sent once, never read back.
  const [secrets, setSecrets] = useState({ secretKey: '', hmacSecret: '', apiPassword: '' });

  const load = useCallback(async () => {
    try {
      const res = await getMemberAppSettings();
      setData(res.data);
      setForm(res.data.settings);
      setError('');
    } catch (err) {
      setError(err?.response?.data?.message || t('Could not load member app settings'));
    }
  }, [t]);

  useEffect(() => { load(); }, [load]);

  if (error) {
    return (
      <Card>
        <Alert type="error">{error}</Alert>
        <Btn variant="outline" onClick={load}>{t('Try again')}</Btn>
      </Card>
    );
  }
  if (!data || !form) {
    return <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}><Spinner /></div>;
  }

  const entitled = data.entitlements || {};
  const set = (section, key, value) => setForm((prev) => ({ ...prev, [section]: { ...prev[section], [key]: value } }));
  const setAtGym = (key, value) => setForm((prev) => ({
    ...prev,
    payments: { ...prev.payments, atGym: { ...prev.payments?.atGym, [key]: value } },
  }));
  const atGymAllowed = Boolean(entitled.paymentModes?.at_gym);
  const setInstapay = (key, value) => setForm((prev) => ({
    ...prev,
    payments: { ...prev.payments, instapay: { ...prev.payments?.instapay, [key]: value } },
  }));
  const instapayAllowed = Boolean(entitled.paymentModes?.instapay);
  const instapay = form.payments?.instapay || {};
  const instapayHasDestination = Boolean(
    String(instapay.ipa || '').trim() || String(instapay.mobile || '').trim() || String(instapay.paymentLink || '').trim()
  );
  const onlineAllowed = Boolean(entitled.paymentModes?.online);
  const online = form.payments?.online || {};
  const provider = online.provider === 'geidea' ? 'geidea' : 'paymob';
  const providerName = PROVIDER_NAMES[provider];
  const paymob = online.paymob || {};
  const geidea = online.geidea || {};
  const setOnline = (key, value) => setForm((prev) => ({
    ...prev,
    payments: { ...prev.payments, online: { ...prev.payments?.online, [key]: value } },
  }));
  const setPaymob = (key, value) => setOnline('paymob', { ...paymob, [key]: value });
  const setGeidea = (key, value) => setOnline('geidea', { ...geidea, [key]: value });
  const integrationText = Array.isArray(paymob.integrationIds) ? paymob.integrationIds.join(', ') : String(paymob.integrationIds || '');
  const onlineKeysComplete = provider === 'geidea'
    ? Boolean(String(geidea.publicKey || '').trim() && (geidea.apiPasswordSet || secrets.apiPassword.trim()))
    : Boolean(
      (paymob.secretKeySet || secrets.secretKey.trim())
      && String(paymob.publicKey || '').trim()
      && (paymob.hmacSecretSet || secrets.hmacSecret.trim())
      && integrationText.trim()
    );
  const savedOnline = data.settings?.payments?.online || {};
  // Test only what is saved, for the provider that is saved.
  const savedKeysComplete = savedOnline.provider === provider && (provider === 'geidea'
    ? Boolean(savedOnline.geidea?.publicKey && savedOnline.geidea?.apiPasswordSet)
    : Boolean(
      savedOnline.paymob?.secretKeySet && savedOnline.paymob?.publicKey && savedOnline.paymob?.hmacSecretSet
      && (savedOnline.paymob?.integrationIds || []).length
    ));

  const save = async () => {
    setSaving(true);
    try {
      const body = {
        modules: Object.fromEntries(MODULE_ORDER.map((m) => [m, Boolean(entitled.modules?.[m] && form.modules[m])])),
        training: Object.fromEntries([...TRAINING_PARTS, 'ownCoachOnly'].map((p) => [p, Boolean(form.training?.[p])])),
        guests: { enabled: Boolean(form.guests.enabled) },
        catalog: {
          showPrices: Boolean(form.catalog.showPrices),
          contactWhatsapp: String(form.catalog.contactWhatsapp || '').trim(),
        },
        schedule: { look: form.schedule?.look || 'pictures' },
        home: {
          showProgress: form.home?.showProgress !== false,
          showClassOffer: form.home?.showClassOffer !== false,
        },
        booking: {
          windowDays: Number(form.booking.windowDays),
          cancelCutoffHours: Number(form.booking.cancelCutoffHours),
          maxActiveBookings: Number(form.booking.maxActiveBookings),
          ptCancelCutoffHours: Number(form.booking.ptCancelCutoffHours ?? 12),
          ptPriorityDays: Number(form.booking.ptPriorityDays ?? 2),
        },
        payments: {
          atGym: {
            enabled: Boolean(entitled.paymentModes?.at_gym && form.payments?.atGym?.enabled),
            holdHours: Number(form.payments?.atGym?.holdHours) || 48,
          },
          instapay: {
            enabled: Boolean(instapayAllowed && instapay.enabled),
            ipa: String(instapay.ipa || '').trim(),
            mobile: String(instapay.mobile || '').trim(),
            accountName: String(instapay.accountName || '').trim(),
            paymentLink: String(instapay.paymentLink || '').trim(),
            instructions: String(instapay.instructions || '').trim(),
            proofWithinHours: Number(instapay.proofWithinHours) || 24,
          },
          online: {
            enabled: Boolean(onlineAllowed && online.enabled),
            provider,
            ...(provider === 'geidea'
              ? {
                geidea: {
                  publicKey: String(geidea.publicKey || '').trim(),
                  ...(secrets.apiPassword.trim() ? { apiPassword: secrets.apiPassword.trim() } : {}),
                },
              }
              : {
                paymob: {
                  publicKey: String(paymob.publicKey || '').trim(),
                  integrationIds: integrationText.split(/[\s,]+/).filter(Boolean),
                  ...(secrets.secretKey.trim() ? { secretKey: secrets.secretKey.trim() } : {}),
                  ...(secrets.hmacSecret.trim() ? { hmacSecret: secrets.hmacSecret.trim() } : {}),
                },
              }),
          },
        },
      };
      const res = await updateMemberAppSettings(body);
      setData(res.data);
      setForm(res.data.settings);
      setSecrets({ secretKey: '', hmacSecret: '', apiPassword: '' });
      toast.success(t('Member app settings saved'));
    } catch (err) {
      if (!err?.normalized) toast.error(err?.response?.data?.message || t('Could not save member app settings'));
    } finally {
      setSaving(false);
    }
  };

  const testOnline = async () => {
    setTesting(true);
    try {
      const res = await testMemberAppOnline();
      setData(res.data);
      setForm((prev) => ({ ...prev, payments: { ...prev.payments, online: { ...prev.payments?.online, verifiedAt: res.data.settings.payments.online.verifiedAt, verifiedMode: res.data.settings.payments.online.verifiedMode } } }));
      toast.success(res.data.mode === 'test'
        ? t('{provider} accepted your keys. They are test keys: no real money will be taken.', { provider: providerName })
        : t('{provider} accepted your keys.', { provider: providerName }));
    } catch (err) {
      if (!err?.normalized) toast.error(err?.response?.data?.message || t('{provider} did not accept your keys.', { provider: providerName }));
    } finally {
      setTesting(false);
    }
  };

  const lockedHint = t('Not in your plan. Ask Forma to add it.');
  const moduleOn = (m) => Boolean(entitled.modules?.[m] && form.modules[m]);
  const grantedModules = MODULE_ORDER.filter((m) => entitled.modules?.[m]);
  const lockedModules = MODULE_ORDER.filter((m) => !entitled.modules?.[m]);

  // Same rule as the server (services/memberApp/config): without a working way to pay, buying stays off.
  const atGymReady = atGymAllowed && Boolean(form.payments?.atGym?.enabled);
  const instapayReady = instapayAllowed && Boolean(instapay.enabled) && instapayHasDestination;
  const onlineReady = onlineAllowed && Boolean(online.enabled) && onlineKeysComplete;
  // Shop and Schedule are the only way into booking and buying.
  const needsCatalog = moduleOn('catalog')
    ? ''
    : t('Members cannot reach this yet. Also switch on "Shop and schedule".');
  const warnings = {
    booking: needsCatalog,
    purchases: needsCatalog || (atGymReady || instapayReady || onlineReady
      ? ''
      : t('Members cannot buy yet. Open the settings and finish at least one way to pay.')),
  };
  const toggleOpen = (m) => setOpen((prev) => ({ ...prev, [m]: !prev[m] }));

  const moduleSettings = {
    catalog: (
      <>
        <Switch
          label={t('Show prices')}
          hint={t('Turn off to show packages without prices')}
          checked={Boolean(form.catalog.showPrices)}
          disabled={!isOwner}
          onChange={(v) => set('catalog', 'showPrices', v)}
        />
        <Select
          label={t('Look for every class')}
          value={form.schedule?.look || 'pictures'}
          disabled={!isOwner}
          onChange={(e) => set('schedule', 'look', e.target.value)}
          hint={t('Each class can still have its own look on the Sessions page.')}
          options={[
            { value: 'pictures', label: t('Pictures: class photo (or icon) and coach photo') },
            { value: 'icons', label: t('Icons: a class icon, no photos') },
            { value: 'plain', label: t('Plain: text only') },
          ]}
        />
      </>
    ),
    booking: (
      <>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          <Input
            type="number" min={1} max={60}
            label={t('Book up to (days ahead)')}
            value={form.booking.windowDays}
            disabled={!isOwner}
            onChange={(e) => set('booking', 'windowDays', e.target.value)}
          />
          <Input
            type="number" min={0} max={72}
            label={t('Cancel up to (hours before)')}
            value={form.booking.cancelCutoffHours}
            disabled={!isOwner}
            onChange={(e) => set('booking', 'cancelCutoffHours', e.target.value)}
          />
          <Input
            type="number" min={1} max={50}
            label={t('Active bookings per member')}
            value={form.booking.maxActiveBookings}
            disabled={!isOwner}
            onChange={(e) => set('booking', 'maxActiveBookings', e.target.value)}
          />
          <Input
            type="number" min={0} max={14}
            label={t('PT clients book classes earlier (days)')}
            hint={t('Members with active PT can book classes this many days before others. 0 turns it off.')}
            value={form.booking.ptPriorityDays ?? 2}
            disabled={!isOwner}
            onChange={(e) => set('booking', 'ptPriorityDays', e.target.value)}
          />
        </div>
        <Switch
          label={t('Show the next class to book')}
          hint={t('For members with nothing booked, once class booking is on. When off, they see a plain "Book a class" row instead.')}
          checked={form.home?.showClassOffer !== false}
          disabled={!isOwner}
          onChange={(v) => set('home', 'showClassOffer', v)}
        />
        {!(moduleOn('purchases') && (atGymReady || onlineReady)) && (
          <p style={{ fontSize: 12, color: 'var(--t3)', margin: 0 }}>
            {t('Now only members whose package covers a class can book it. To let others pay for one class, switch on "Buying in the app" with pay at the gym or card. InstaPay is for packages only.')}
          </p>
        )}
      </>
    ),
    purchases: (
      <div role="group" aria-label={t('Payment modes')}>
        <div style={{ display: 'grid', gap: 12, marginTop: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <Switch
                label={labels.payments.at_gym}
                hint={atGymAllowed
                  ? t('Members order a package or book a class drop-in in the app, then pay at reception. Reception sees the order in the App inbox.')
                  : lockedHint}
                checked={atGymAllowed && Boolean(form.payments?.atGym?.enabled)}
                disabled={!isOwner || !atGymAllowed}
                onChange={(v) => setAtGym('enabled', v)}
              />
            </div>
            {!atGymAllowed && <Lock size={14} aria-label={lockedHint} style={{ color: 'var(--t4)' }} />}
          </div>
          {atGymAllowed && form.payments?.atGym?.enabled && (
            <div style={{ maxWidth: 260 }}>
              <Input
                type="number" min={1} max={336}
                label={t('Hold a package order for (hours)')}
                hint={t('Unpaid orders are cancelled after this. Class drop-ins are held until the class ends.')}
                value={form.payments?.atGym?.holdHours ?? 48}
                disabled={!isOwner}
                onChange={(e) => setAtGym('holdHours', e.target.value)}
              />
            </div>
          )}
        </div>
        <div style={{ display: 'grid', gap: 12, marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <Switch
                label={labels.payments.instapay}
                hint={instapayAllowed
                  ? t('Members transfer to you by InstaPay and upload a screenshot. Staff check it in the App inbox, then add the package.')
                  : lockedHint}
                checked={instapayAllowed && Boolean(instapay.enabled)}
                disabled={!isOwner || !instapayAllowed}
                onChange={(v) => setInstapay('enabled', v)}
              />
            </div>
            {!instapayAllowed && <Lock size={14} aria-label={lockedHint} style={{ color: 'var(--t4)' }} />}
          </div>
          {instapayAllowed && instapay.enabled && (
            <div style={{ display: 'grid', gap: 12 }}>
              {!instapayHasDestination && (
                <Alert type="warning">{t('Add at least one of: InstaPay address, mobile number or payment link.')}</Alert>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                <Input
                  label={t('InstaPay address')}
                  placeholder={IPA_EXAMPLE}
                  value={instapay.ipa || ''}
                  maxLength={80}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setInstapay('ipa', e.target.value)}
                />
                <Input
                  label={t('Mobile number or wallet')}
                  value={instapay.mobile || ''}
                  maxLength={20}
                  inputMode="tel"
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setInstapay('mobile', e.target.value)}
                />
                <Input
                  label={t('Account name')}
                  hint={t('The name members see in InstaPay before they confirm')}
                  value={instapay.accountName || ''}
                  maxLength={80}
                  disabled={!isOwner}
                  onChange={(e) => setInstapay('accountName', e.target.value)}
                />
                <Input
                  label={t('InstaPay payment link')}
                  hint={t("Optional. Opens InstaPay on the member's phone.")}
                  placeholder={LINK_EXAMPLE}
                  value={instapay.paymentLink || ''}
                  maxLength={300}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setInstapay('paymentLink', e.target.value)}
                />
              </div>
              <Textarea
                label={t('Instructions for members')}
                hint={t('Optional. Shown with the payment details.')}
                value={instapay.instructions || ''}
                maxLength={500}
                rows={3}
                disabled={!isOwner}
                onChange={(e) => setInstapay('instructions', e.target.value)}
              />
              <div style={{ maxWidth: 260 }}>
                <Input
                  type="number" min={1} max={168}
                  label={t('Time to upload the screenshot (hours)')}
                  hint={t('Orders without a screenshot by then are cancelled.')}
                  value={instapay.proofWithinHours ?? 24}
                  disabled={!isOwner}
                  onChange={(e) => setInstapay('proofWithinHours', e.target.value)}
                />
              </div>
            </div>
          )}
        </div>
        <div style={{ display: 'grid', gap: 12, marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <Switch
                label={labels.payments.online}
                hint={onlineAllowed
                  ? t('Members pay by card in the app, into your own {provider} account. The package starts by itself; a class booking is confirmed.', { provider: providerName })
                  : lockedHint}
                checked={onlineAllowed && Boolean(online.enabled)}
                disabled={!isOwner || !onlineAllowed}
                onChange={(v) => setOnline('enabled', v)}
              />
            </div>
            {!onlineAllowed && <Lock size={14} aria-label={lockedHint} style={{ color: 'var(--t4)' }} />}
          </div>
          {onlineAllowed && (online.enabled || savedKeysComplete) && (
            <div style={{ display: 'grid', gap: 12 }}>
              <div style={{ maxWidth: 260 }}>
                <Select
                  label={t('Payment provider')}
                  value={provider}
                  disabled={!isOwner}
                  onChange={(e) => setOnline('provider', e.target.value)}
                >
                  <option value="paymob">Paymob</option>
                  <option value="geidea">Geidea</option>
                </Select>
              </div>
              <p style={{ fontSize: 13, color: 'var(--t3)', margin: 0 }}>
                {provider === 'geidea'
                  ? t('Copy these from your Geidea merchant portal: Payment Gateway, then Gateway Settings.')
                  : t('Copy these from your Paymob dashboard: Settings for the keys and HMAC, Payment Integrations for the card integration ID.')}
              </p>
              {online.enabled && !onlineKeysComplete && (
                <Alert type="warning">
                  {provider === 'geidea'
                    ? t('Add your Geidea public key and API password before members can pay by card.')
                    : t('Add all four Paymob details before members can pay by card.')}
                </Alert>
              )}
              {provider === 'geidea' ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
                <Input
                  label={t('Merchant public key')}
                  value={geidea.publicKey || ''}
                  maxLength={200}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setGeidea('publicKey', e.target.value)}
                />
                <Input
                  type="password"
                  autoComplete="off"
                  label={t('API password')}
                  hint={geidea.apiPasswordSet
                    ? t('Saved ({hint}). Type a new one to replace it.', { hint: geidea.apiPasswordHint || '' })
                    : t('Also proves that payment messages really come from Geidea.')}
                  placeholder={geidea.apiPasswordSet ? '••••••••' : ''}
                  value={secrets.apiPassword}
                  maxLength={400}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setSecrets((prev) => ({ ...prev, apiPassword: e.target.value }))}
                />
              </div>
              ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
                <Input
                  type="password"
                  autoComplete="off"
                  label={t('Secret key')}
                  hint={paymob.secretKeySet ? t('Saved ({hint}). Type a new one to replace it.', { hint: paymob.secretKeyHint || '' }) : undefined}
                  placeholder={paymob.secretKeySet ? '••••••••' : SECRET_KEY_EXAMPLE}
                  value={secrets.secretKey}
                  maxLength={400}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setSecrets((prev) => ({ ...prev, secretKey: e.target.value }))}
                />
                <Input
                  label={t('Public key')}
                  placeholder={PUBLIC_KEY_EXAMPLE}
                  value={paymob.publicKey || ''}
                  maxLength={200}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setPaymob('publicKey', e.target.value)}
                />
                <Input
                  type="password"
                  autoComplete="off"
                  label={t('HMAC secret')}
                  hint={paymob.hmacSecretSet ? t('Saved. Type a new one to replace it.') : t('Proves that payment messages really come from Paymob.')}
                  placeholder={paymob.hmacSecretSet ? '••••••••' : ''}
                  value={secrets.hmacSecret}
                  maxLength={200}
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setSecrets((prev) => ({ ...prev, hmacSecret: e.target.value }))}
                />
                <Input
                  label={t('Card integration ID')}
                  hint={t('Several? Separate them with commas.')}
                  placeholder={INTEGRATION_EXAMPLE}
                  value={integrationText}
                  inputMode="numeric"
                  dir="ltr"
                  disabled={!isOwner}
                  onChange={(e) => setPaymob('integrationIds', e.target.value)}
                />
              </div>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                {isOwner && (
                  <Btn variant="outline" onClick={testOnline} disabled={testing || !savedKeysComplete}>
                    {testing ? t('Checking…') : t('Test connection')}
                  </Btn>
                )}
                {!savedKeysComplete && (
                  <span style={{ fontSize: 12, color: 'var(--t4)' }}>{t('Save your keys, then test them.')}</span>
                )}
                {savedKeysComplete && online.verifiedAt && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--success, #15803d)' }}>
                    <CheckCircle2 size={14} aria-hidden />
                    {online.verifiedMode === 'test'
                      ? t('Working, with test keys (no real money)')
                      : t('Working')}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    ),
    training: (
      <>
        {TRAINING_PARTS.map((p) => (
          <Switch
            key={p}
            label={labels.training[p].label}
            hint={labels.training[p].hint}
            checked={Boolean(form.training?.[p])}
            disabled={!isOwner}
            onChange={(v) => set('training', p, v)}
          />
        ))}
        {form.training?.ptPreview && (
          <Select
            label={t('Coaches members see')}
            hint={t('With the second choice, a member with no linked coach sees that the gym will choose one')}
            value={form.training?.ownCoachOnly ? 'own' : 'all'}
            disabled={!isOwner}
            onChange={(e) => set('training', 'ownCoachOnly', e.target.value === 'own')}
          >
            <option value="all">{t('All coaches')}</option>
            <option value="own">{t('Only the coach they are linked to')}</option>
          </Select>
        )}
      </>
    ),
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {!entitled.mobileApp && (
        <Alert type="info">
          {t('Your members use the web member portal. The Forma mobile app is not in your plan yet; the features below work only in the app.')}
        </Alert>
      )}

      <Card>
        <CardHeader title={t('What members can do')} sub={t('Each switch adds one feature to the app. Its settings open under it.')} />
        <div>
          {grantedModules.map((m) => (
            <FeatureRow
              key={m}
              id={m}
              {...labels.modules[m]}
              checked={moduleOn(m)}
              disabled={!isOwner}
              warning={moduleOn(m) ? warnings[m] : ''}
              open={Boolean(open[m])}
              onToggleOpen={() => toggleOpen(m)}
              onChange={(v) => {
                set('modules', m, v);
                setOpen((prev) => ({ ...prev, [m]: v }));
              }}
            >
              {moduleSettings[m]}
            </FeatureRow>
          ))}
          {grantedModules.length === 0 && (
            <p style={{ fontSize: 13, color: 'var(--t3)', margin: 0 }}>{lockedHint}</p>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader title={t('General settings')} sub={t('These work whichever features are on')} />
        <div style={{ display: 'grid', gap: 14 }}>
          <Switch
            label={t('Let guests sign in')}
            hint={t('Guests sign in with their system ID, like {example}. Send them a login from their profile.', { example: 'gym.g512' })}
            checked={Boolean(form.guests.enabled)}
            disabled={!isOwner}
            onChange={(v) => set('guests', 'enabled', v)}
          />
          <Switch
            label={t('Show "Your progress"')}
            hint={t("Each member's visit streak, visits this month and badges, on the app home screen.")}
            checked={form.home?.showProgress !== false}
            disabled={!isOwner}
            onChange={(v) => set('home', 'showProgress', v)}
          />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <Input
              label={t('WhatsApp number for members')}
              hint={t('Shown as a "Message the gym" button. Leave empty to hide it.')}
              value={form.catalog.contactWhatsapp || ''}
              maxLength={30}
              inputMode="tel"
              dir="ltr"
              disabled={!isOwner}
              onChange={(e) => set('catalog', 'contactWhatsapp', e.target.value)}
            />
            <Input
              type="number" min={0} max={72}
              label={t('PT sessions: cancel up to (hours before)')}
              hint={t('After this, the member asks their coach, who decides whether the session is used.')}
              value={form.booking.ptCancelCutoffHours ?? 12}
              disabled={!isOwner}
              onChange={(e) => set('booking', 'ptCancelCutoffHours', e.target.value)}
            />
          </div>
        </div>
      </Card>

      {lockedModules.length > 0 && (
        <Card>
          <CardHeader title={t('Not in your plan')} sub={t('Ask Forma to add any of these')} />
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 12 }}>
            {lockedModules.map((m) => (
              <li key={m} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <Lock size={14} aria-hidden style={{ color: 'var(--t4)', marginTop: 2, flexShrink: 0 }} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--t2)' }}>{labels.modules[m].label}</div>
                  <div style={{ fontSize: 12, color: 'var(--t4)', marginTop: 2 }}>{labels.modules[m].hint}</div>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {isOwner && (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Btn onClick={save} disabled={saving}>{saving ? t('Saving…') : t('Save member app settings')}</Btn>
        </div>
      )}
    </div>
  );
}
