import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../api/client'
import { useSession } from '../api/session'
import type { ApiMeta, DatasetInfo, Filters, RfmRules, RiskRules, Workspace } from '../api/types'
import { CURRENCIES, setCurrencySymbol } from './format'
import { clearScene } from '../scene/store'

/** Period presets, the same windows as the Streamlit sidebar (src/ui/state.py `_preset_range`). */
export const PRESETS = ['All data', 'Last 12 months', 'Last 6 months', 'Last 3 months', 'Year to date'] as const
export type Preset = (typeof PRESETS)[number] | 'Custom'

export { CURRENCIES } from './format'

const DAY = 86_400_000
const iso = (d: Date) => d.toISOString().slice(0, 10)
const parse = (s: string) => new Date(`${s}T00:00:00Z`)

export function presetRange(preset: Preset, lo: string, hi: string): [string, string] {
  const end = parse(hi)
  let start: Date
  if (preset === 'Last 12 months') start = new Date(end.getTime() - 364 * DAY)
  else if (preset === 'Last 6 months') start = new Date(end.getTime() - 182 * DAY)
  else if (preset === 'Last 3 months') start = new Date(end.getTime() - 90 * DAY)
  else if (preset === 'Year to date') start = new Date(Date.UTC(end.getUTCFullYear(), 0, 1))
  else start = parse(lo)
  const s = iso(start) < lo ? lo : iso(start)
  return [s, hi]
}

const MOTION_KEY = 'ciq.motion'
function readMotion(): boolean {
  try {
    return window.localStorage.getItem(MOTION_KEY) !== 'off'
  } catch {
    return true
  }
}

interface DatasetValue {
  dataset: DatasetInfo | null
  meta: ApiMeta | null
  /** Accounts mode: the user's datasets and which one every view reads. null elsewhere. */
  workspace: Workspace | null
  error: unknown
  /** Re-read dataset + meta (after an import, demo load or clear, or "Refresh data"). */
  refresh: () => void
  /** True while dataset + meta are being re-read; the shown dataset may be the previous one. */
  refreshing: boolean
  preset: Preset
  setPreset: (p: Preset) => void
  /** Custom window (ISO dates) — setting it switches the preset to "Custom", as in Streamlit. */
  setRange: (start: string, end: string) => void
  segments: string[]
  setSegments: (s: string[]) => void
  currency: string
  setCurrency: (c: string) => void
  /** null = the API defaults (src/config.py RFMConfig / RiskConfig). */
  rfm: RfmRules | null
  setRfm: (r: RfmRules | null) => void
  risk: RiskRules | null
  setRisk: (r: RiskRules | null) => void
  /** Effective rules (custom or the API defaults). */
  rules: { rfm: RfmRules | null; risk: RiskRules | null }
  /** "Show animations" (Streamlit sidebar toggle); combined with prefers-reduced-motion. */
  motion: boolean
  setMotion: (m: boolean) => void
  resetFilters: () => void
  resetAll: () => void
  /** API filters for the current selection; stable identity while unchanged. */
  filters: Filters
  /** The effective analysis window (the API's defaults when no period is set). */
  window: [string | null, string | null]
  /** Stable key for effects that depend on the filters or dataset version. */
  key: string
}

const Ctx = createContext<DatasetValue | null>(null)

export function DatasetProvider({ children }: { children: ReactNode }) {
  const { status, accounts, user } = useSession()
  const [dataset, setDataset] = useState<DatasetInfo | null>(null)
  const [meta, setMeta] = useState<ApiMeta | null>(null)
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [nonce, setNonce] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [preset, setPresetState] = useState<Preset>('All data')
  const [custom, setCustom] = useState<[string, string] | null>(null)
  const [segments, setSegments] = useState<string[]>([])
  const [currency, setCurrency] = useState('')
  const [rfm, setRfm] = useState<RfmRules | null>(null)
  const [risk, setRisk] = useState<RiskRules | null>(null)
  const [motion, setMotionState] = useState(readMotion)

  useEffect(() => {
    if (status !== 'ready') {
      // Signing out (or in as someone else) must never leave the previous account's data on screen.
      setDataset(null)
      setWorkspace(null)
      return
    }
    const c = new AbortController()
    setRefreshing(true)
    Promise.all([api.dataset(c.signal), api.meta(c.signal), accounts ? api.workspace(c.signal) : Promise.resolve(null)])
      .then(([d, m, w]) => {
        setDataset(d)
        setMeta(m)
        setWorkspace(w)
        setError(null)
      })
      .catch((e: unknown) => !c.signal.aborted && setError(e))
      .finally(() => !c.signal.aborted && setRefreshing(false))
    return () => c.abort()
  }, [status, nonce, accounts, user?.email])

  // A different account on the same browser starts from the defaults, not the previous user's filters.
  useEffect(() => {
    setSegments([])
    setRfm(null)
    setRisk(null)
  }, [user?.email])

  // The 3D store outlives pages: drop its figures on sign-out or account change so the scene
  // never shows another account's numbers (pages refill it when they load). Dataset changes clear in refresh.
  const who = status === 'ready' ? (user?.email ?? '') : null
  useEffect(clearScene, [who])

  // Data changed (import, clear, dataset switch): pages refetch and refill the scene.
  const refresh = useCallback(() => (clearScene(), setRefreshing(true), setNonce((n) => n + 1)), [])
  const [lo, hi] = dataset?.bounds ?? [null, null]

  // A new dataset (different bounds) drops a custom window, like Streamlit's `_bounds` reset.
  useEffect(() => {
    setCustom(null)
    setPresetState((p) => (p === 'Custom' ? 'All data' : p))
  }, [lo, hi])

  const setPreset = useCallback((p: Preset) => {
    setPresetState(p)
    if (p !== 'Custom') setCustom(null)
  }, [])
  const setRange = useCallback((start: string, end: string) => {
    setCustom([start, end])
    setPresetState('Custom')
  }, [])
  const setMotion = useCallback((m: boolean) => {
    setMotionState(m)
    try {
      window.localStorage.setItem(MOTION_KEY, m ? 'on' : 'off')
    } catch {
      /* storage unavailable: the choice lasts for this visit */
    }
  }, [])
  const resetFilters = useCallback(() => {
    setPreset('All data')
    setSegments([])
  }, [setPreset])
  const resetAll = useCallback(() => {
    resetFilters()
    setRfm(null)
    setRisk(null)
    setCurrency('')
    setMotion(true)
  }, [resetFilters, setMotion])

  // A dataset that names its currency (currency column or price symbols) shows it; the reader can still change it.
  const datasetCurrency = dataset?.meta?.currency ?? null
  useEffect(() => setCurrency(CURRENCIES.find((c) => c.code === datasetCurrency)?.value ?? ''), [datasetCurrency])

  // Formatting reads the symbol synchronously, so set it before children render.
  setCurrencySymbol(currency)

  const filters = useMemo<Filters>(() => {
    const f: Filters = {}
    if (lo && hi) {
      if (preset === 'Custom' && custom) [f.start_date, f.end_date] = custom
      else if (preset !== 'All data' && preset !== 'Custom') [f.start_date, f.end_date] = presetRange(preset, lo, hi)
    }
    if (segments.length) f.segments = segments
    if (rfm) f.rfm = rfm
    if (risk) f.risk = risk
    return f
  }, [lo, hi, preset, custom, segments, rfm, risk])

  const window_: [string | null, string | null] = [filters.start_date ?? lo, filters.end_date ?? hi]
  const rules = useMemo(() => ({ rfm: rfm ?? meta?.defaults.rfm ?? null, risk: risk ?? meta?.defaults.risk ?? null }), [rfm, risk, meta])
  const key = `${dataset?.version ?? '-'}|${nonce}|${JSON.stringify(filters)}`
  const value = useMemo<DatasetValue>(
    () => ({
      dataset, meta, workspace, error, refresh, refreshing, preset, setPreset, setRange, segments, setSegments, currency, setCurrency,
      rfm, setRfm, risk, setRisk, rules, motion, setMotion, resetFilters, resetAll, filters,
      window: window_, key,
    }),
    // window_ derives from filters + bounds, both covered by key
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataset, meta, workspace, error, refresh, refreshing, preset, setPreset, setRange, segments, currency, rfm, risk, rules, motion, setMotion,
      resetFilters, resetAll, filters, key, lo, hi],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useDataset(): DatasetValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useDataset must be used inside DatasetProvider')
  return v
}
