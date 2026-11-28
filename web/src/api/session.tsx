import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api, ApiError } from './client'
import type { AccountUser, SessionInfo } from './types'

export type SessionStatus = 'checking' | 'ready' | 'signed-out' | 'offline'

interface SessionValue {
  status: SessionStatus
  message: string
  /** Public read-only demo: no imports, loads or clears. */
  demo: boolean
  /** Multi-user app: sign-in with an account, a personal workspace of datasets. */
  accounts: boolean
  /** The signed-in account (accounts mode only). */
  user: AccountUser | null
  recheck: () => void
  signedOut: () => void
  /** After a successful login: adopt its session without another round trip. */
  signedIn: (info: SessionInfo) => void
  setUser: (u: AccountUser) => void
}

const SessionContext = createContext<SessionValue | null>(null)

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('checking')
  const [message, setMessage] = useState('')
  const [mode, setMode] = useState<SessionInfo['mode']>('local')
  const [user, setUser] = useState<AccountUser | null>(null)

  const adopt = useCallback((s: SessionInfo) => {
    setMode(s.mode)
    setUser(s.user ?? null)
    setStatus(s.authenticated ? 'ready' : 'signed-out')
  }, [])

  const recheck = useCallback(() => {
    setStatus('checking')
    api
      .session()
      .then(adopt)
      .catch((err: unknown) => {
        setMessage(err instanceof ApiError ? err.message : 'The CustomerIQ API could not be reached.')
        setStatus('offline')
      })
  }, [adopt])

  useEffect(recheck, [recheck])

  const value = useMemo<SessionValue>(
    () => ({
      status, message, demo: mode === 'demo', accounts: mode === 'accounts', user, recheck, signedIn: adopt, setUser,
      signedOut: () => (setUser(null), setStatus('signed-out')),
    }),
    [status, message, mode, user, recheck, adopt],
  )
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionValue {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used inside SessionProvider')
  return ctx
}
