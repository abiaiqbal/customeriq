import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api/client'
import { useSession } from '../api/session'
import { Section } from '../components/ui'
import { useDataset } from '../lib/dataset'

const msg = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

/** Accounts mode: profile, password, sessions and account deletion. */
export default function Account() {
  const { user, setUser, signedOut } = useSession()
  const { workspace } = useDataset()
  const navigate = useNavigate()
  const [name, setName] = useState(user?.name ?? '')
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [deletePw, setDeletePw] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState<{ where: string; text: string; ok: boolean } | null>(null)

  const act = (where: string, fn: () => Promise<string>) => async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(where)
    setNote(null)
    try {
      setNote({ where, text: await fn(), ok: true })
    } catch (err) {
      setNote({ where, text: msg(err, 'That did not work.'), ok: false })
    } finally {
      setBusy('')
    }
  }
  const Note = ({ where }: { where: string }) =>
    note?.where === where ? <p className={`status-line ${note.ok ? 'is-ok' : 'is-bad'}`} role={note.ok ? 'status' : 'alert'}>{note.text}</p> : null

  if (!user) return null
  return (
    <div className="env env--account">
      <header className="page-head">
        <p className="eyebrow">Account</p>
        <h1 className="display">{user.name || user.email}</h1>
        <p className="lede">{user.email} · {workspace?.datasets.length ?? 0} of {workspace?.max_datasets ?? 10} datasets</p>
      </header>

      <Section title="Profile">
        <form className="account__row" onSubmit={act('name', async () => {
          setUser((await api.updateName(name.trim())).user)
          return 'Saved.'
        })}>
          <label className="field field--stack field--grow">
            <span className="field__label">Display name</span>
            <input className="input" value={name} maxLength={80} autoComplete="name" onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="btn" type="submit" disabled={busy === 'name' || name.trim() === user.name}>Save</button>
        </form>
        <Note where="name" />
      </Section>

      <Section title="Password" note="Changing it signs out your other devices.">
        <form className="account__grid" onSubmit={act('password', async () => {
          await api.changePassword(current, next)
          setCurrent('')
          setNext('')
          return 'Password changed. Other devices were signed out.'
        })}>
          <label className="field field--stack">
            <span className="field__label">Current password</span>
            <input className="input" type="password" required value={current} autoComplete="current-password" maxLength={128} onChange={(e) => setCurrent(e.target.value)} />
          </label>
          <label className="field field--stack">
            <span className="field__label">New password (10+ characters)</span>
            <input className="input" type="password" required minLength={10} maxLength={128} value={next} autoComplete="new-password" onChange={(e) => setNext(e.target.value)} />
          </label>
          <div className="actions">
            <button className="btn btn--solid" type="submit" disabled={busy === 'password'}>Change password</button>
          </div>
        </form>
        <Note where="password" />
      </Section>

      <Section title="Sessions">
        <div className="actions">
          <button className="btn" type="button" disabled={busy === 'others'} onClick={act('others', async () => {
            await api.logoutOthers()
            return 'Every other device is signed out.'
          })}>Sign out other devices</button>
          <button className="btn" type="button" onClick={() => void api.logout().finally(() => (signedOut(), navigate('/login')))}>
            Sign out
          </button>
        </div>
        <Note where="others" />
      </Section>

      <Section title="Delete account" note="Removes your account, every dataset and every backup. This cannot be undone.">
        <form className="account__grid" onSubmit={act('delete', async () => {
          const filesRemoved = await api.deleteAccount(deletePw)
          signedOut()
          // Shown on the next page: this one unmounts. Matches the server's retry (store.purge_deleted_users).
          navigate('/register', { state: { notice: filesRemoved
            ? 'Your account and all its data were deleted.'
            : 'Your account is deleted and can no longer be signed in to. Some of its stored files could not be removed yet; they are removed automatically when the server next restarts or another account is deleted.' } })
          return 'Deleted.'
        })}>
          <label className="field field--stack">
            <span className="field__label">Password</span>
            <input className="input" type="password" required value={deletePw} autoComplete="current-password" maxLength={128} onChange={(e) => setDeletePw(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={confirmDelete} onChange={(e) => setConfirmDelete(e.target.checked)} />
            Delete my account and all my data
          </label>
          <div className="actions">
            <button className="btn btn--danger" type="submit" disabled={!confirmDelete || !deletePw || busy === 'delete'}>Delete account</button>
          </div>
        </form>
        <Note where="delete" />
      </Section>
    </div>
  )
}
