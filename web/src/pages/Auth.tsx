import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import { useSession } from '../api/session'

/** Pages that work without a session (and that a signed-in reader may still open from an email). */
export const AUTH_PATHS = ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email']

/** Read `#token=…` from an email link once, then drop it from the address bar and history. */
function useLinkToken(): string {
  const [token] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '')
  useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname)
  }, [])
  return /^[A-Za-z0-9_-]{20,128}$/.test(token) ? token : ''
}

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

function Field(props: {
  label: string
  type?: string
  value: string
  onChange: (v: string) => void
  autoComplete: string
  hint?: string
  minLength?: number
  autoFocus?: boolean
  optional?: boolean
}) {
  const id = useId()
  return (
    <div className="field field--stack auth__field">
      <label className="field__label" htmlFor={id}>{props.label}</label>
      <input
        id={id}
        aria-describedby={props.hint ? `${id}-hint` : undefined}
        className="input"
        type={props.type ?? 'text'}
        value={props.value}
        required={!props.optional}
        minLength={props.minLength}
        maxLength={props.type === 'email' ? 254 : 128}
        autoComplete={props.autoComplete}
        autoFocus={props.autoFocus}
        spellCheck={false}
        onChange={(e) => props.onChange(e.target.value)}
      />
      {props.hint && <span className="auth__hint" id={`${id}-hint`}>{props.hint}</span>}
    </div>
  )
}

function Card({ title, lede, children, foot }: { title: string; lede?: string; children: ReactNode; foot?: ReactNode }) {
  const head = useRef<HTMLHeadingElement>(null)
  useEffect(() => head.current?.focus({ preventScroll: true }), [title])
  return (
    <section className="auth__card" aria-labelledby="auth-title">
      <h1 id="auth-title" className="auth__title" tabIndex={-1} ref={head}>{title}</h1>
      {lede && <p className="auth__lede">{lede}</p>}
      {children}
      {foot && <p className="auth__foot">{foot}</p>}
    </section>
  )
}

function useSubmit() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = (fn: () => Promise<void>, fallback: string) => async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(message(err, fallback))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, setError, run }
}

function Login() {
  const { signedIn } = useSession()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [unverified, setUnverified] = useState(false)
  const [resent, setResent] = useState(false)
  const { busy, error, run } = useSubmit()
  const submit = run(async () => {
    setUnverified(false)
    try {
      signedIn(await api.login(email, password))
      if (AUTH_PATHS.includes(pathname)) navigate('/', { replace: true })
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setUnverified(true)
      throw err
    }
  }, 'Sign-in failed.')
  return (
    <Card
      title="Sign in"
      lede="Your workspace, your datasets."
      foot={<>New here? <Link to="/register">Create an account</Link></>}
    >
      <form className="auth__form" onSubmit={submit}>
        <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="email" autoFocus />
        <Field label="Password" type="password" value={password} onChange={setPassword} autoComplete="current-password" />
        <div className="auth__row">
          <Link to="/forgot-password" className="small">Forgot password?</Link>
        </div>
        <button className="btn btn--solid auth__submit" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        {error && <p className="field-error" role="alert">{error}</p>}
        {unverified && (
          <button
            type="button"
            className="linkish small"
            disabled={resent}
            onClick={() => void api.resendVerification(email).then(() => setResent(true))}
          >
            {resent ? 'Sent. Check your inbox.' : 'Send the confirmation link again'}
          </button>
        )}
      </form>
    </Card>
  )
}

function Register() {
  const notice = (useLocation().state as { notice?: string } | null)?.notice  // set after account deletion
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [sent, setSent] = useState(false)
  const { busy, error, run } = useSubmit()
  const submit = run(async () => {
    await api.register(email, password, name)
    setSent(true)
  }, 'The account could not be created.')
  if (sent) {
    return (
      <Card title="Check your inbox" lede={`We sent a confirmation link to ${email}. It is valid for 24 hours.`}
        foot={<Link to="/login">Back to sign in</Link>}>
        <p className="auth__hint">No email after a few minutes? Check spam, or sign in to request another link.</p>
      </Card>
    )
  }
  return (
    <Card title="Create your workspace" lede="Upload your sales file and see your customers in minutes."
      foot={<>Have an account? <Link to="/login">Sign in</Link></>}>
      {notice && <p className="auth__hint" role="status">{notice}</p>}
      <form className="auth__form" onSubmit={submit}>
        <Field label="Name" value={name} onChange={setName} autoComplete="name" autoFocus optional />
        <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="email" />
        <Field label="Password" type="password" value={password} onChange={setPassword} autoComplete="new-password"
          minLength={10} hint="At least 10 characters." />
        <button className="btn btn--solid auth__submit" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create account'}</button>
        {error && <p className="field-error" role="alert">{error}</p>}
      </form>
    </Card>
  )
}

function Forgot() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const { busy, error, run } = useSubmit()
  const submit = run(async () => {
    await api.forgotPassword(email)
    setSent(true)
  }, 'The request could not be sent.')
  return (
    <Card title="Reset your password" lede={sent ? `If ${email} has an account, a reset link is on its way. It is valid for 1 hour.` : 'We will email you a reset link.'}
      foot={<Link to="/login">Back to sign in</Link>}>
      {!sent && (
        <form className="auth__form" onSubmit={submit}>
          <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="email" autoFocus />
          <button className="btn btn--solid auth__submit" type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send reset link'}</button>
          {error && <p className="field-error" role="alert">{error}</p>}
        </form>
      )}
    </Card>
  )
}

function Reset() {
  const token = useLinkToken()
  const { status, signedOut } = useSession()
  const [password, setPassword] = useState('')
  const [done, setDone] = useState(false)
  const { busy, error, run } = useSubmit()
  const submit = run(async () => {
    await api.resetPassword(token, password)
    setDone(true)
    if (status === 'ready') signedOut() // every session ended on the server
  }, 'The password could not be reset.')
  if (!token && !done) {
    return <Card title="Link not valid" lede="Open the newest reset link from your email, or request a new one." foot={<Link to="/forgot-password">Request a new link</Link>} children={null} />
  }
  if (done) {
    return <Card title="Password changed" lede="Every device was signed out. Sign in with your new password." foot={<Link to="/login">Sign in</Link>} children={null} />
  }
  return (
    <Card title="Choose a new password">
      <form className="auth__form" onSubmit={submit}>
        <Field label="New password" type="password" value={password} onChange={setPassword} autoComplete="new-password"
          minLength={10} hint="At least 10 characters." autoFocus />
        <button className="btn btn--solid auth__submit" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save password'}</button>
        {error && <p className="field-error" role="alert">{error}</p>}
      </form>
    </Card>
  )
}

function Verify() {
  const token = useLinkToken()
  const [state, setState] = useState<'working' | 'done' | 'failed'>(token ? 'working' : 'failed')
  const [error, setError] = useState('')
  const sent = useRef(false)
  useEffect(() => {
    if (!token || sent.current) return
    sent.current = true // a single-use token: never post it twice (StrictMode runs effects twice)
    api.verifyEmail(token).then(() => setState('done'), (e) => (setError(message(e, '')), setState('failed')))
  }, [token])
  if (state === 'working') return <Card title="Confirming your email…" children={null} />
  if (state === 'done') {
    return <Card title="Email confirmed" lede="Your workspace is ready. Sign in to upload your first dataset." foot={<Link to="/login">Sign in</Link>} children={null} />
  }
  return <Card title="Link not valid" lede={error || 'This confirmation link is invalid, expired or already used.'} foot={<Link to="/login">Sign in to request a new one</Link>} children={null} />
}

const VIEWS: Record<string, () => ReactNode> = {
  '/register': Register,
  '/forgot-password': Forgot,
  '/reset-password': Reset,
  '/verify-email': Verify,
}

/** Accounts mode, signed out (or opening an email link): brand on the left, the form on the right. */
export function AuthScreen() {
  const { pathname } = useLocation()
  const View = VIEWS[pathname] ?? Login
  useEffect(() => {
    document.title = 'CustomerIQ · Sign in'
  }, [pathname])
  return (
    <main className="auth" id="main">
      <div className="auth__brand">
        <p className="brand auth__mark">Customer<span>IQ</span></p>
        <p className="auth__claim">See who buys, who returns, and who is <em>slipping away</em>.</p>
        <ul className="auth__points" aria-label="What you get">
          <li>Segments</li>
          <li>Retention</li>
          <li>Win-back</li>
        </ul>
      </div>
      <View />
    </main>
  )
}
