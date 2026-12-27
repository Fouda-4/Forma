import { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Inbox, Plus, Trash2, UserRound } from 'lucide-react';
import Layout from '../../components/Layout';
import usePageTitle from '../../hooks/usePageTitle';
import { Alert, Avatar, Btn, Card, CardHeader, CardListSkeleton, EmptyState, Input, Modal, PageHeader, Select, Switch, Textarea } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { useTenant } from '../../context/TenantContext';
import { useI18n } from '../../i18n/useI18n';
import { useFormat } from '../../i18n/useFormat';
import { readyForUpload } from '../../lib/shrinkImage';
import { uploadHint } from '../../lib/validation';
import { getCoachAppProfiles, getPtAppRequests, reviewPtAppRequest, saveCoachAppProfile, uploadCoachAppPhoto } from '../../api/ptApp';

const MANAGERS = ['Head Coach', 'Owner', 'General Manager'];
const MAX_LIST = 10;
const lines = (text) => text.split('\n').map((s) => s.trim()).filter(Boolean);

function RequestRow({ request, coaches, onDone }) {
  const { t } = useI18n();
  const { fmtDate } = useFormat();
  const [coachId, setCoachId] = useState('');
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const review = async (body, message) => {
    setBusy(true);
    try {
      await reviewPtAppRequest(request.id, body);
      toast.success(message);
      onDone();
    } catch (err) {
      toast.error(err?.response?.data?.message || t('Could not save your answer'));
      // Someone else may have answered it already.
      if (err?.response?.status === 409) onDone();
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '10px 0', borderTop: '1px solid var(--border)' }}>
      <div style={{ flex: 1, minWidth: 180 }}>
        <Link to={`/members/${request.member.id}`} style={{ fontWeight: 700, fontSize: 14, color: 'var(--t1)', textDecoration: 'none' }}>{request.member.name}</Link>
        {request.member.memberId != null && <span style={{ fontSize: 12, color: 'var(--t3)' }}> #{request.member.memberId}</span>}
        <div style={{ fontSize: 12, color: 'var(--t3)' }}>{t('Asked on {date}', { date: fmtDate(request.createdAt, { day: 'numeric', month: 'short' }) })}</div>
      </div>
      <Select aria-label={t('Coach')} value={coachId} onChange={(e) => setCoachId(e.target.value)} fieldStyle={{ width: 220, marginBottom: 0 }}>
        <option value="">{t('Choose a coach')}</option>
        {coaches.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select>
      <Btn size="sm" disabled={busy || !coachId} onClick={() => review({ decision: 'assign', coachId }, t('Coach assigned'))}>{t('Assign coach')}</Btn>
      <Btn size="sm" variant="outline" disabled={busy} onClick={() => setDeclining(true)}>{t('Decline')}</Btn>
      <Modal
        open={declining}
        onClose={() => setDeclining(false)}
        title={t('Decline this request?')}
        footer={(
          <>
            <Btn variant="outline" onClick={() => setDeclining(false)}>{t('Cancel')}</Btn>
            <Btn variant="danger" disabled={busy} onClick={() => review({ decision: 'decline', note }, t('Request declined'))}>{t('Decline')}</Btn>
          </>
        )}
      >
        <Textarea label={t('Message to the member (optional)')} hint={t('They get it as an app notification.')} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </Modal>
    </div>
  );
}

function Requests() {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => getPtAppRequests()
    .then((res) => { setData(res.data); setError(''); })
    .catch((err) => setError(err?.response?.data?.message || t('Could not load PT requests'))), [t]);
  useEffect(() => { load(); }, [load]);

  return (
    <Card>
      <CardHeader title={t('Members who asked about PT')} sub={t('They tapped "I\'m interested in PT" in the app. Pick a coach to talk to them.')} />
      {error && <Alert type="error">{error}</Alert>}
      {!data && !error && <CardListSkeleton rows={2} />}
      {data && !data.requests.length && <EmptyState icon={Inbox} message={t('No one is waiting')} />}
      {data?.requests.map((r) => <RequestRow key={r.id} request={r} coaches={data.coaches} onDone={load} />)}
    </Card>
  );
}

function ProfileEditor({ profile, own, onSaved }) {
  const { t } = useI18n();
  const { hasFeature } = useTenant();
  const photoInput = useId();
  const [form, setForm] = useState({
    published: profile.published,
    inMemberPictures: Boolean(profile.inMemberPictures),
    bio: profile.bio,
    specialties: profile.specialties.join('\n'),
    certificates: profile.certificates.join('\n'),
    results: profile.results,
  });
  const [busy, setBusy] = useState(false);
  const set = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));
  const setResult = (i, patch) => set('results', form.results.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const unagreed = form.results.some((r) => r.text.trim() && !r.clientAgreed);

  const run = async (call, message) => {
    setBusy(true);
    try {
      const res = await call();
      onSaved(res.data.profile);
      toast.success(message);
    } catch (err) {
      toast.error(err?.response?.data?.message || t('Could not save the profile'));
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(() => saveCoachAppProfile(profile.id, {
    published: form.published,
    inMemberPictures: form.inMemberPictures,
    bio: form.bio.trim(),
    specialties: lines(form.specialties),
    certificates: lines(form.certificates),
    results: form.results.filter((r) => r.text.trim()).map((r) => ({ text: r.text.trim(), clientAgreed: r.clientAgreed })),
  }), t('Profile saved'));
  const pickPhoto = async (e) => {
    const picked = e.target.files?.[0];
    e.target.value = '';
    if (!picked) return;
    const { file, error } = await readyForUpload(picked, 'photo');
    if (error) return toast.error(error);
    run(() => uploadCoachAppPhoto(profile.id, file), t('Photo saved'));
  };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
        {profile.photoUrl
          ? <img src={profile.photoUrl} alt={profile.name} style={{ width: 72, height: 72, borderRadius: 14, objectFit: 'cover' }} />
          : <Avatar name={profile.name} />}
        <div>
          <div style={{ fontWeight: 700, color: 'var(--t1)' }}>{profile.name}</div>
          <input id={photoInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={pickPhoto} />
          <Btn size="sm" variant="outline" disabled={busy} onClick={() => document.getElementById(photoInput).click()}>
            {profile.photoUrl ? t('Change photo') : t('Add a photo')}
          </Btn>
          <div style={{ fontSize: 11.5, color: 'var(--t3)', marginTop: 4 }}>{uploadHint('photo')}</div>
        </div>
      </div>
      <Switch
        label={t('Show in the app')}
        hint={own ? t('Members see your name, photo and what you write here.') : t("Members see this coach's name, photo and what is written here.")}
        checked={form.published}
        onChange={(v) => set('published', v)}
      />
      {hasFeature('app_pictures') && (
        <Switch
          label={t('Allow pictures with clients')}
          hint={own
            ? t('Your PT clients can post a picture with your name, your photo and your number of sessions together.')
            : t('PT clients can post a picture with this coach\'s name and photo. Turn it on only if the coach agreed.')}
          checked={form.inMemberPictures}
          onChange={(v) => set('inMemberPictures', v)}
        />
      )}
      <Textarea label={t('About')} value={form.bio} maxLength={600} onChange={(e) => set('bio', e.target.value)} />
      <Textarea label={t('Specialties')} hint={t('One per line, up to {count}', { count: MAX_LIST })} value={form.specialties} onChange={(e) => set('specialties', e.target.value)} />
      <Textarea label={t('Certificates')} hint={t('One per line, up to {count}', { count: MAX_LIST })} value={form.certificates} onChange={(e) => set('certificates', e.target.value)} />
      <div style={{ display: 'grid', gap: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--t1)' }}>{t('Client results')}</div>
        {form.results.map((r, i) => (
          <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 10 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <Input aria-label={t('Result {number}', { number: i + 1 })} value={r.text} maxLength={300} fieldStyle={{ flex: 1, marginBottom: 6 }}
                placeholder={t('For example: lost 12 kg in 5 months')} onChange={(e) => setResult(i, { text: e.target.value })} />
              <Btn size="sm" variant="ghost" title={t('Remove result')} onClick={() => set('results', form.results.filter((_, n) => n !== i))}><Trash2 size={14} /></Btn>
            </div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, color: 'var(--t2)' }}>
              <input type="checkbox" checked={r.clientAgreed} onChange={(e) => setResult(i, { clientAgreed: e.target.checked })} />
              {t('The client agreed to share this')}
            </label>
          </div>
        ))}
        {form.results.length < MAX_LIST && (
          <div><Btn size="sm" variant="outline" onClick={() => set('results', [...form.results, { text: '', clientAgreed: false }])}><Plus size={14} /> {t('Add a result')}</Btn></div>
        )}
        {unagreed && <Alert type="warning">{t('Tick that the client agreed, or remove the result, before you save.')}</Alert>}
      </div>
      <div><Btn disabled={busy || unagreed} onClick={save}>{t('Save profile')}</Btn></div>
    </div>
  );
}

function Profiles({ manager, userId }) {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    getCoachAppProfiles()
      .then((res) => {
        const list = res.data.profiles;
        setProfiles(list);
        setSelected((list.find((p) => p.id === String(userId)) || list[0])?.id || '');
        setError('');
      })
      .catch((err) => setError(err?.response?.data?.message || t('Could not load coach profiles')));
  }, [userId, t]);

  const profile = profiles?.find((p) => p.id === selected);
  return (
    <Card>
      <CardHeader title={manager ? t('Coach profiles') : t('My profile in the app')} sub={t('What members see when they look at personal training in the app')} />
      {error && <Alert type="error">{error}</Alert>}
      {!profiles && !error && <CardListSkeleton rows={2} />}
      {profiles && !profiles.length && <EmptyState icon={UserRound} message={t('No coaches yet')} />}
      {manager && profiles?.length > 0 && (
        <Select label={t('Coach')} value={selected} onChange={(e) => setSelected(e.target.value)} fieldStyle={{ maxWidth: 320 }}>
          {profiles.map((p) => <option key={p.id} value={p.id}>{p.published ? t('{name} (shown)', { name: p.name }) : p.name}</option>)}
        </Select>
      )}
      {profile && (
        <ProfileEditor
          key={profile.id}
          profile={profile}
          own={profile.id === String(userId)}
          onSaved={(saved) => setProfiles((list) => list.map((p) => (p.id === saved.id ? saved : p)))}
        />
      )}
    </Card>
  );
}

/** PT in the member app: who asked about PT (head coach and managers), and what members see about each coach. */
export default function PtInApp() {
  const { t } = useI18n();
  const { user } = useAuth();
  usePageTitle(t('PT in the App'));
  const manager = MANAGERS.includes(user?.role);
  return (
    <Layout>
      <PageHeader title={t('PT in the App')} />
      <div style={{ display: 'grid', gap: 16 }}>
        {manager && <Requests />}
        <Profiles manager={manager} userId={user?._id || user?.id} />
      </div>
    </Layout>
  );
}
