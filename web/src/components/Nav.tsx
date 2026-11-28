import { useEffect, useState } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { api } from '../api/client'
import { useSession } from '../api/session'
import { useDataset } from '../lib/dataset'
import { setViewMode, useViewMode } from '../lib/viewMode'
import { ROUTES } from '../routes'
import { Info } from './charts'

/** Whether the analysis server answers. This is separate from demo vs local mode (see Nav's mode line). */
const STATUS_LABEL = { checking: 'Connecting…', ready: 'API connected', 'signed-out': 'Not signed in', offline: 'API offline' }
const STATUS_HELP = {
  checking: 'Contacting the analysis server.',
  ready: 'This page is connected to its analysis server; figures are calculated live.',
  'signed-out': 'Server is up; this browser is not signed in.',
  offline: 'Analysis server not answering; figures cannot be calculated.',
}

/** Standard Analytics ↔ 3D Exploration. */
export function ModeSwitch() {
  const mode = useViewMode()
  return (
    <div className="mode-switch" role="group" aria-label="View mode">
      <button type="button" aria-pressed={mode === 'standard'} onClick={() => setViewMode('standard')} title="Full analysis workspace: every chart, table, filter and export.">
        Standard
      </button>
      <button type="button" aria-pressed={mode === '3d'} onClick={() => setViewMode('3d')} title="A guided tour: one business question per stop, answered in an interactive 3D scene. Loads the 3D engine on first use.">
        3D Exploration
      </button>
    </div>
  )
}

/** Accounts mode: which of the user's datasets every view reads. Switching is one click, server-side. */
function DatasetSwitch() {
  const { workspace, refresh, refreshing } = useDataset()
  const [error, setError] = useState('')
  if (!workspace?.datasets.length) return null
  const choose = (id: string) => {
    setError('')
    api.selectDataset(id).then(refresh, (e: unknown) => setError(e instanceof Error ? e.message : 'Could not switch.'))
  }
  return (
    <label className="rail__dataset">
      <span className="rail__group">Dataset</span>
      <select value={workspace.active_id ?? ''} disabled={refreshing} onChange={(e) => choose(e.target.value)} aria-label="Active dataset">
        {workspace.datasets.map((d) => (
          <option key={d.id} value={d.id}>{d.name}</option>
        ))}
      </select>
      {error && <span className="field-error small" role="alert">{error}</span>}
    </label>
  )
}

export function Nav() {
  const [open, setOpen] = useState(false)
  const { pathname } = useLocation()
  const { status, demo, accounts, user } = useSession()
  const { motion, setMotion, workspace } = useDataset()

  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    document.documentElement.dataset.motion = motion ? 'on' : 'off'
  }, [motion])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  let group = ''
  return (
    <>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="CustomerIQ home">
          Customer<span>IQ</span>
        </Link>
        <button
          type="button"
          className="menu-btn"
          aria-expanded={open}
          aria-controls="primary-nav"
          onClick={() => setOpen((o) => !o)}
        >
          <span className="menu-btn__bars" aria-hidden="true" />
          {open ? 'Close' : 'Menu'}
        </button>
      </header>

      <nav id="primary-nav" className={`rail${open ? ' is-open' : ''}`} aria-label="Primary">
        <Link to="/" className="brand rail__brand" aria-label="CustomerIQ home">
          Customer<span>IQ</span>
        </Link>
        <p className="rail__tag">Customer intelligence</p>
        <ModeSwitch />
        {accounts && <DatasetSwitch />}
        {!demo && (
          <NavLink to="/data#import" className="rail__import">
            {accounts && !workspace?.datasets.length ? 'Upload your first dataset' : 'Import data'}
          </NavLink>
        )}
        <ol className="rail__list">
          {ROUTES.map((r, i) => {
            const heading = r.group !== group ? (group = r.group) : null
            return (
              <li key={r.path}>
                {heading && <p className="rail__group">{heading}</p>}
                <NavLink to={r.path} end={r.path === '/'} className="rail__link">
                  <span className="rail__idx">{String(i + 1).padStart(2, '0')}</span>
                  <span className="rail__title">{r.title}</span>
                </NavLink>
              </li>
            )
          })}
        </ol>
        <div className="rail__foot">
          <button
            type="button"
            className="rail__motion"
            aria-pressed={motion}
            onClick={() => setMotion(!motion)}
            title="Moving charts and the animated 3D scene. Turn off for a calmer page or a slow computer. Your data is not affected."
          >
            Animations {motion ? 'on' : 'off'}
          </button>
          <p className={`rail__status is-${status}`} role="status">
            <span className="dot" aria-hidden="true" />
            {STATUS_LABEL[status]}
            <Info text={STATUS_HELP[status]} />
          </p>
          {status === 'ready' && accounts && user && (
            <NavLink to="/account" className="rail__account" title="Profile, password, sessions">
              <span className="rail__avatar" aria-hidden="true">{(user.name || user.email).slice(0, 1).toUpperCase()}</span>
              <span className="rail__who">{user.name || user.email}</span>
            </NavLink>
          )}
          {status === 'ready' && !accounts && (
            <p className="rail__mode" title={demo
              ? 'Generated sample data. Importing and clearing are off; run CustomerIQ locally to use your own data.'
              : 'Running on your own computer: you can import, replace and clear your data. A backup is taken before every change.'}>
              {demo ? 'Public demo · read-only' : 'Your workspace · import on'}
            </p>
          )}
        </div>
      </nav>
    </>
  )
}
