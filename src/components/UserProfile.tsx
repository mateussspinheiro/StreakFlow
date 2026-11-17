import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Profile } from '../lib/types'
import { getIdToken } from '../lib/auth'
import { fetchUserProfile, PROFILE_ACCEPT, profileEndpoint, resizeImage, saveUserProfile, validateImageFile, validateProfileInput, type PhotoUpload, type ProfileInput, type UserProfile as RemoteProfile } from '../lib/profilePhoto'
import ProfilePhoto from './ProfilePhoto'
import ProfileForm from './ProfileForm'
import Field from './Field'

type Stats = { habits: number; checkIns: number; bestStreak: number }

function endpointOrNull() {
  try { return profileEndpoint(import.meta.env.VITE_PROFILE_API_URL) } catch { return null }
}

// Página Meu perfil: dados cadastrais e foto (PUT/GET /profile → Lambda → DynamoDB e S3)
// e, abaixo, os dados da conta de acesso no Cognito.
export default function UserProfile({ account, stats, onAccountSaved }: { account: Profile; stats: Stats; onAccountSaved: () => void }) {
  const endpoint = endpointOrNull()
  const [remote, setRemote] = useState<RemoteProfile | null>(null)
  const [photo, setPhoto] = useState<string | null>(null)
  const [pending, setPending] = useState<(PhotoUpload & { preview: string }) | null>(null)
  const [form, setForm] = useState<ProfileInput>({ name: account.name, phone: '', city: '', bio: '' })
  const [loading, setLoading] = useState(!!endpoint)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!endpoint) return
    let active = true
    void (async () => {
      try {
        const data = await fetchUserProfile({ endpoint, token: await getIdToken() })
        if (!active) return
        if (data) {
          setRemote(data.profile)
          setPhoto(data.photo)
          setForm({ name: data.profile.name, phone: data.profile.phone, city: data.profile.city, bio: data.profile.bio })
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'Não foi possível carregar o perfil.')
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => { active = false }
  }, [endpoint])

  async function choosePhoto(file: File | undefined) {
    if (!file) return
    const invalid = validateImageFile(file)
    if (invalid) { setError(invalid); return }
    try { setPending(await resizeImage(file)); setError(''); setMessage('') }
    catch { setError('Não foi possível ler essa imagem.') }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!endpoint) return
    const invalid = validateProfileInput(form)
    if (invalid) { setError(invalid); return }
    setSaving(true); setError(''); setMessage('')
    try {
      const upload = pending ? { fileName: pending.fileName, contentType: pending.contentType, data: pending.data } : null
      const saved = await saveUserProfile(form, upload, { endpoint, token: await getIdToken() })
      setRemote(saved)
      if (pending) { setPhoto(pending.preview); setPending(null) }
      setMessage('Perfil salvo.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar o perfil.')
    } finally {
      setSaving(false)
    }
  }

  const name = remote?.name || account.name
  const set = (key: keyof ProfileInput) => (event: { target: { value: string } }) => setForm(current => ({ ...current, [key]: event.target.value }))

  return <div className="profile-grid">
    <section className="panel profile-card">
      <ProfilePhoto name={name} src={pending?.preview ?? photo} loading={loading} />
      <h2>{name}</h2>
      <p className="muted break-all">{remote?.email || account.email}</p>
      {remote && (remote.phone || remote.city || remote.bio) && <dl className="profile-info">
        {remote.phone && <div><dt>Telefone</dt><dd>{remote.phone}</dd></div>}
        {remote.city && <div><dt>Cidade</dt><dd>{remote.city}</dd></div>}
        {remote.bio && <div><dt>Bio</dt><dd>{remote.bio}</dd></div>}
      </dl>}
      <span className="badge">Conta Cognito</span>
      <div className="profile-numbers"><div><strong>{stats.habits}</strong><span>hábitos</span></div><div><strong>{stats.checkIns}</strong><span>registros</span></div><div><strong>{stats.bestStreak}</strong><span>melhor streak</span></div></div>
    </section>

    <div className="profile-stack">
      {endpoint && <form className="panel space-y-5" onSubmit={event => void submit(event)} aria-describedby={error ? 'user-profile-error' : undefined}>
        <h2 className="text-xl font-bold">Dados cadastrais</h2>
        <fieldset disabled={saving || loading} className="space-y-5">
          <div className="profile-photo-field">
            <ProfilePhoto name={name} src={pending?.preview ?? photo} loading={loading} />
            <div>
              <input ref={input} type="file" accept={PROFILE_ACCEPT.join(',')} className="sr-only" onChange={event => { void choosePhoto(event.target.files?.[0]); event.target.value = '' }} />
              <button type="button" className="secondary" onClick={() => input.current?.click()}>{photo || pending ? 'Trocar foto' : 'Escolher foto'}</button>
              <p className="muted profile-photo-hint">{pending ? 'Nova foto selecionada. Clique em Salvar perfil.' : 'JPEG, PNG ou WebP. A foto é reduzida para 512 px.'}</p>
            </div>
          </div>
          <Field name="profile-name" label="Nome" value={form.name} onChange={set('name')} required minLength={2} maxLength={80} autoComplete="name" />
          <Field name="profile-phone" label="Telefone (opcional)" value={form.phone} onChange={set('phone')} maxLength={20} inputMode="tel" autoComplete="tel" placeholder="(84) 99999-9999" />
          <Field name="profile-city" label="Cidade (opcional)" value={form.city} onChange={set('city')} maxLength={60} autoComplete="address-level2" />
          <label className="block text-sm font-semibold text-slate-700">Bio (opcional)
            <textarea name="profile-bio" rows={3} maxLength={280} value={form.bio} onChange={set('bio')} className="mt-2" placeholder="Conte um pouco sobre seus objetivos." />
          </label>
          {message && <p role="status" className="notice">{message}</p>}
          {error && <p id="user-profile-error" role="alert" className="notice notice-error">{error}</p>}
          <button className="primary" type="submit">{saving ? 'Salvando…' : 'Salvar perfil'}</button>
        </fieldset>
      </form>}
      <ProfileForm profile={account} onSaved={onAccountSaved} />
    </div>
  </div>
}
