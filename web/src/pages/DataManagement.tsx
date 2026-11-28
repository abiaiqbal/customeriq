import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { api, ApiError, saveBlob, type CleaningOptions } from '../api/client'
import { useSession } from '../api/session'
import { rows, type CleaningSummary, type ImportPreview, type ImportResult } from '../api/types'
import { ErrorPanel, Loading, SessionGate } from '../components/Status'
import { BarList, DatasetGate, DataTable, Figures, PageHead, SceneHint, Section, TabPanel, Tabs, ThreeDOnly } from '../components/ui'
import { SERIES } from '../lib/palette'
import { toCsv } from '../lib/csv'
import { useDataset } from '../lib/dataset'
import { REJECTION_REASONS } from '../lib/domain'
import { fmtDate, fmtWhole } from '../lib/format'
import { useAsync } from '../lib/hooks'
import { useIsStandard } from '../lib/viewMode'
import { setDistrict, type DataStage } from '../scene/store'

const TABS = [
  { id: 'import', label: 'Import your data' },
  { id: 'current', label: 'What is loaded now' },
  { id: 'datasets', label: 'Your datasets' },
  { id: 'demo', label: 'Try the demo data' },
  { id: 'howto', label: 'How importing works' },
] as const
type TabId = (typeof TABS)[number]['id']

/** Same template as the Streamlit page (src/ui/pages/data_management.py). */
const TEMPLATE = {
  columns: ['InvoiceNo', 'CustomerID', 'InvoiceDate', 'StockCode', 'Description', 'Category', 'Quantity', 'UnitPrice', 'Country'],
  data: [
    ['100001', 'C-1001', '2024-01-05 10:15', 'SKU-1', 'Ceramic mug', 'Kitchen', 2, 8.5, 'United Kingdom'],
    ['100001', 'C-1001', '2024-01-05 10:15', 'SKU-2', 'Tea towel', 'Kitchen', 1, 6.0, 'United Kingdom'],
    ['100002', 'C-1002', '2024-01-06 14:02', 'SKU-1', 'Ceramic mug', 'Kitchen', 4, 8.5, 'France'],
    ['C100001', 'C-1001', '2024-01-09 09:30', 'SKU-2', 'Tea towel', 'Kitchen', -1, 6.0, 'United Kingdom'],
  ],
}

const STEPS = ['Upload', 'Map columns', 'Validate', 'Clean', 'Import'] as const
/** Plain-language description of each import step (shown read-only in the public demo). */
const STEP_HELP: Record<(typeof STEPS)[number], string> = {
  Upload: 'CSV or Excel, one row per item sold',
  'Map columns': 'confirm the suggested columns',
  Validate: 'valid, returns and rejected rows, with reasons',
  Clean: 'date format, zero prices, cancellations',
  Import: 'backup first, then replace',
}
const STEP_OF: Record<DataStage, number> = { empty: -1, loaded: 5, uploaded: 0, mapping: 1, validated: 3, importing: 4, imported: 5, failed: 4 }
/** Plain-language guidance for where the reader is in the import workflow. */
const STAGE_HELP: Record<DataStage, string> = {
  empty: 'No dataset loaded.',
  loaded: 'Upload a file to replace the current dataset.',
  uploaded: 'Reading the file…',
  mapping: 'Check the column for each field (* required).',
  validated: 'Validation reviewed. Confirm to import.',
  importing: 'Backing up, then importing…',
  imported: 'Import complete.',
  failed: 'Import failed. The current dataset is unchanged.',
}

const countsOf = (s?: CleaningSummary) =>
  s ? { valid: s.sales_rows, returns: s.return_rows, rejected: s.rejected_rows, total: s.input_rows } : { valid: 0, returns: 0, rejected: 0, total: 0 }

export default function DataManagement() {
  const { demo } = useSession()
  return (
    <div className="env env--data">
      <PageHead
        slug="data"
        lede={demo ? 'The synthetic dataset behind this demo.' : 'Import, validate and replace your data, with a backup first.'}
      >
        The data behind every view
      </PageHead>
      <SessionGate>
        <DatasetGate allowEmpty>
          <DataBody readOnly={demo} />
        </DatasetGate>
      </SessionGate>
    </div>
  )
}

/** `readOnly` (public demo): only "What is loaded now", without the clear control; the API has no write routes. */
function DataBody({ readOnly = false }: { readOnly?: boolean }) {
  const { dataset, meta, refresh } = useDataset()
  const { accounts } = useSession()
  const hash = useLocation().hash
  const wantsImport = hash === '#import' // from the "Import your data" links
  const [tab, setTab] = useState<TabId>(
    hash === '#demo' && !readOnly ? 'demo'
      : wantsImport ? (readOnly ? 'howto' : 'import') : readOnly || dataset?.has_data ? 'current' : 'import')
  const [stage, setStage] = useState<DataStage>(dataset?.has_data ? 'loaded' : 'empty')
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [mapping, setMapping] = useState<Record<string, string | null>>({})
  const [result, setResult] = useState<ImportResult | null>(null)
  const fields = meta?.standard_fields ?? {}

  // Resting state follows the database whenever no import is in progress.
  useEffect(() => {
    if (!preview && (stage === 'loaded' || stage === 'empty')) setStage(dataset?.has_data ? 'loaded' : 'empty')
  }, [dataset, preview, stage])

  useEffect(() => {
    const summary =
      stage === 'imported' || stage === 'failed'
        ? result?.summary
        : preview && stage !== 'loaded' && stage !== 'empty'
          ? preview.validation.summary
          : dataset?.meta.cleaning_summary
    const counts = preview && (stage === 'uploaded' || stage === 'mapping') ? { valid: 0, returns: 0, rejected: 0, total: preview.rows } : countsOf(summary)
    setDistrict('data', {
      stage,
      counts,
      fields: Object.entries(fields).map(([key, f]) => ({
        key,
        required: f.required,
        mapped: preview ? !!mapping[key] : !!dataset?.meta.mapping?.[key],
      })),
    })
  }, [stage, preview, mapping, result, dataset, fields])

  const reset = () => {
    setPreview(null)
    setResult(null)
    setMapping({})
    setStage(dataset?.has_data ? 'loaded' : 'empty')
  }

  if (readOnly) {
    return (
      <>
        <p className="status-line" role="status" style={{ marginTop: 10 }}>
          This public demo is read-only.
        </p>
        <SceneHint>Cubes are your rows in proportion: ivory valid, wine returns, rose rejected.</SceneHint>
        <Tabs tabs={TABS.filter((t) => t.id === 'current' || t.id === 'howto')} value={tab === 'howto' ? 'howto' : 'current'} onChange={setTab} label="Data management" />
        {tab === 'howto' ? <HowToTab /> : <CurrentTab readOnly />}
      </>
    )
  }

  return (
    <>
      <ol className="stepper" aria-label="Import progress">
        {STEPS.map((s, i) => {
          const cur = STEP_OF[stage]
          const cls = stage === 'failed' && i === 4 ? 'is-failed' : i < cur ? 'is-done' : i === cur ? 'is-current' : ''
          return (
            <li key={s} className={cls} aria-current={i === cur ? 'step' : undefined} title={STEP_HELP[s]}>
              {s}
            </li>
          )
        })}
      </ol>
      <p className="muted small" role="status" style={{ marginTop: 10 }}>
        {accounts && stage === 'loaded' ? 'Upload a file to add a dataset or replace this one.' : STAGE_HELP[stage]}
      </p>
      <SceneHint>Cubes are your rows in proportion: ivory valid, wine returns, rose rejected.</SceneHint>
      <Tabs tabs={TABS.filter((t) => t.id !== 'howto' && (accounts || t.id !== 'datasets'))} value={tab} onChange={setTab} label="Data management" />
      {tab === 'import' && (
        <ImportTab
          preview={preview}
          setPreview={(p) => {
            setPreview(p)
            setResult(null)
            setMapping(p?.suggested_mapping ?? {})
            setStage(p ? 'mapping' : dataset?.has_data ? 'loaded' : 'empty')
          }}
          mapping={mapping}
          setMapping={setMapping}
          stage={stage}
          setStage={setStage}
          result={result}
          onResult={(r, ok) => {
            setResult(r)
            setStage(ok ? 'imported' : 'failed')
            if (ok) {
              setPreview(null)
              refresh()
            }
          }}
          onReset={reset}
        />
      )}
      {tab === 'current' && <CurrentTab readOnly={accounts} />}
      {tab === 'datasets' && <DatasetsTab onImport={() => (reset(), setTab('import'))} />}
      {tab === 'demo' && <DemoTab onLoaded={() => (reset(), refresh(), setTab('current'))} />}
    </>
  )
}

function ImportTab(props: {
  preview: ImportPreview | null
  setPreview: (p: ImportPreview | null) => void
  mapping: Record<string, string | null>
  setMapping: (m: Record<string, string | null>) => void
  stage: DataStage
  setStage: (s: DataStage) => void
  result: ImportResult | null
  onResult: (r: ImportResult, ok: boolean) => void
  onReset: () => void
}) {
  const { meta, workspace } = useDataset()
  const { accounts } = useSession()
  const { preview, mapping, setMapping, stage } = props
  const active = workspace?.datasets.find((d) => d.id === workspace.active_id)
  const full = !!workspace && workspace.datasets.length >= workspace.max_datasets
  const [target, setTarget] = useState<'new' | 'replace'>('new')
  const [dsName, setDsName] = useState('')
  const intoNew = accounts && (target === 'new' || !active)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [over, setOver] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [options, setOptions] = useState<CleaningOptions>({ return_invoice_prefix: 'C', dayfirst: false, drop_zero_price: true })
  const input = useRef<HTMLInputElement>(null)
  const fields = meta?.standard_fields ?? {}
  const maxMb = meta?.max_upload_mb ?? 0

  const [file, setFile] = useState<File | null>(null)
  // `sheet` / `currency` re-read the same file; a failed switch keeps the preview already shown.
  const upload = async (f: File | undefined | null, sheet?: string, currency?: string) => {
    if (!f) return
    const reread = !!(sheet || currency)
    setError('')
    setBusy(true)
    if (!reread) props.setStage('uploaded')
    try {
      props.setPreview(await api.importPreview(f, sheet, currency))
      setFile(f)
    } catch (e) {
      if (!reread) props.setPreview(null)
      setError(e instanceof Error ? e.message : 'The file could not be read.')
    } finally {
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    void upload(e.dataTransfer.files[0])
  }

  const missing = Object.entries(fields).filter(([k, f]) => f.required && !mapping[k]).map(([, f]) => f.label)
  if (preview && !mapping.unit_price && !mapping.revenue) missing.push('Unit price or Line total')
  // A bare "$" names no currency: the importer must pick the dollar (a mapped Currency column also settles it).
  const needsCurrency = !!preview?.currency_options?.length && !preview.currency && !mapping.currency
  if (needsCurrency) missing.push('Currency')
  const customised =
    !!preview &&
    (JSON.stringify(mapping) !== JSON.stringify(preview.suggested_mapping) ||
      options.return_invoice_prefix !== 'C' || options.dayfirst || !options.drop_zero_price)

  const runImport = async () => {
    if (!preview) return
    setBusy(true)
    setError('')
    props.setStage('importing')
    try {
      const where = !accounts ? undefined
        : intoNew ? { target: 'new', ...(dsName.trim() ? { name: dsName.trim() } : {}) }
          : { target: active!.id }
      const r = await api.importCommit(preview.upload_id, mapping, options, preview.currency, where)
      props.onResult(r, true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The import failed.')
      props.onResult({ backup_created: false, detail: e instanceof ApiError ? e.message : undefined }, false)
    } finally {
      setBusy(false)
      setConfirm(false)
    }
  }

  return (
    <TabPanel id="import">
      {!preview && (
        <>
          <p className="muted small" style={{ marginTop: 20 }}>CSV or Excel (.xlsx), one row per item sold, up to {maxMb} MB.</p>
          <label
            className={`drop${over ? ' is-over' : ''}`}
            onDragOver={(e) => (e.preventDefault(), setOver(true))}
            onDragLeave={() => setOver(false)}
            onDrop={onDrop}
          >
            <strong>{busy ? 'Reading the file…' : 'Drop a transaction file here'}</strong>
            <span className="small">or choose one from this computer</span>
            <input ref={input} type="file" accept=".csv,.txt,.xlsx,.xlsm" disabled={busy} onChange={(e) => void upload(e.target.files?.[0])} />
          </label>
          <div className="actions">
            <button type="button" className="btn" onClick={() => saveBlob(toCsv(TEMPLATE.columns, TEMPLATE.data), 'customeriq_template.csv')}>
              Download a CSV template
            </button>
          </div>
        </>
      )}
      {error && <p className="status-line is-bad" role="alert">{error}</p>}
      {stage === 'imported' && props.result && (
        <Section title="Import complete">
          <p className="status-line is-ok" role="status">
            Imported {fmtWhole(props.result.summary?.clean_rows)} transaction lines.
            {props.result.backup_created ? ' The previous dataset was backed up first.' : ''}
          </p>
          {props.result.summary && <SummaryFigures s={props.result.summary} />}
          <div className="actions">
            <Link className="btn btn--solid" to="/">See the overview</Link>
            <button type="button" className="btn" onClick={props.onReset}>Import another file</button>
          </div>
        </Section>
      )}

      {preview && (
        <>
          <Section title={`1 · ${preview.filename}`} aside={<button type="button" className="linkish" onClick={props.onReset}>Choose another file</button>}>
            <p className="muted small">
              {fmtWhole(preview.rows)} rows · {preview.columns.length} columns · columns suggested; correct any that are wrong.
            </p>
            {preview.sheets && preview.sheets.length > 1 && (
              <label className="field field--stack" style={{ maxWidth: 280 }}>
                <span className="field__label">Sheet</span>
                <select value={preview.sheet ?? ''} disabled={busy} onChange={(e) => void upload(file, e.target.value)}>
                  {preview.sheets.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
            )}
            {!!preview.currency_options?.length && (
              <label className="field field--stack" style={{ maxWidth: 280 }}>
                <span className="field__label">Currency *</span>
                <select
                  value={preview.currency ?? ''}
                  disabled={busy}
                  onChange={(e) => void upload(file, preview.sheet ?? undefined, e.target.value)}
                >
                  <option value="" disabled>Choose: prices use “$”</option>
                  {preview.currency_options.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </label>
            )}
            {preview.sample && preview.sample.data.length > 0 && (
              <div style={{ margin: '14px 0 18px' }}>
                <p className="field__label">Your first {preview.sample.data.length} rows, as read from the file</p>
                <DataTable<{ i: number; r: unknown[] }>
                  caption={`First rows of ${preview.filename}`}
                  rows={preview.sample.data.map((r, i) => ({ i, r }))}
                  rowKey={(x) => String(x.i)}
                  maxHeight={240}
                  columns={preview.sample.columns.map((c, j) => ({ key: `${j}`, label: String(c), render: (x) => String(x.r[j] ?? '') }))}
                />
              </div>
            )}
            <div className="form-grid">
              {Object.entries(fields).map(([key, f]) => (
                <label key={key} className="field field--stack">
                  <span className="field__label">
                    {f.label}
                    {f.required ? ' *' : ''}
                  </span>
                  <select
                    value={mapping[key] ?? ''}
                    onChange={(e) => (setMapping({ ...mapping, [key]: e.target.value || null }), props.setStage('mapping'))}
                  >
                    <option value="">(not mapped)</option>
                    {preview.columns.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            {missing.length > 0 && <p className="status-line is-bad">Map the required fields: {missing.join(', ')}.</p>}
          </Section>

          <Section title="2 · Cleaning options">
            <div className="form-grid">
              <label className="check">
                <input type="checkbox" checked={options.dayfirst} onChange={(e) => setOptions({ ...options, dayfirst: e.target.checked })} />
                Dates are day-first (DD/MM/YYYY)
              </label>
              <label className="check">
                <input type="checkbox" checked={options.drop_zero_price} onChange={(e) => setOptions({ ...options, drop_zero_price: e.target.checked })} />
                Exclude zero-price lines
              </label>
              <label className="field field--stack">
                <span className="field__label">Cancellation invoice prefix</span>
                <input
                  className="input"
                  maxLength={5}
                  value={options.return_invoice_prefix}
                  onChange={(e) => setOptions({ ...options, return_invoice_prefix: e.target.value.replace(/[^A-Za-z0-9-]/g, '') })}
                />
              </label>
            </div>
          </Section>

          <Section title="3 · Validation">
            {preview.validation.error ? (
              <p className="status-line is-bad">{preview.validation.error}</p>
            ) : preview.validation.summary ? (
              <>
                <SummaryFigures s={preview.validation.summary} />
                <Rejections counts={preview.validation.rejected_by_reason ?? {}} />
                {!!preview.validation.warnings?.length && (
                  <ul className="warnlist">{preview.validation.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
                )}
              </>
            ) : null}
            <p className="muted small">
              {customised
                ? 'Preview uses the suggested columns; the import re-validates with your choices.'
                : 'Validated with the suggested columns and default options.'}
            </p>
            <div className="actions">
              <button type="button" className="btn" onClick={() => props.setStage('validated')} disabled={stage === 'validated'}>
                <ThreeDOnlyText scene="Show the validation in the scene" std="Mark validation as reviewed" />
              </button>
            </div>
          </Section>

          <Section title="4 · Import">
            {accounts && (
              <div className="import-target" role="radiogroup" aria-label="Import into">
                <label className="check">
                  <input type="radio" name="target" checked={intoNew} disabled={full} onChange={() => setTarget('new')} />
                  New dataset
                </label>
                {intoNew && (
                  <label className="field field--stack import-target__name">
                    <span className="field__label">Name</span>
                    <input className="input" maxLength={80} placeholder={preview.filename.replace(/\.[^.]+$/, '')} value={dsName}
                      onChange={(e) => setDsName(e.target.value)} />
                  </label>
                )}
                {active && (
                  <label className="check">
                    <input type="radio" name="target" checked={!intoNew} onChange={() => setTarget('replace')} />
                    Replace “{active.name}” (verified backup first)
                  </label>
                )}
                {full && <p className="status-line is-bad">Your workspace is full ({workspace?.max_datasets} datasets). Replace one, or delete one under Your datasets.</p>}
              </div>
            )}
            <label className="check">
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
              {intoNew ? 'Import this file as a new dataset.' : 'Replace the current dataset with this file. A verified backup is taken first.'}
            </label>
            <div className="actions">
              <button type="button" className="btn btn--solid" disabled={!confirm || busy || missing.length > 0 || (intoNew && full)} onClick={runImport}>
                {busy ? 'Importing…' : intoNew ? 'Import as new dataset' : 'Import and replace current dataset'}
              </button>
            </div>
            {stage === 'failed' && props.result?.detail && <p className="status-line is-bad">{props.result.detail}</p>}
          </Section>
        </>
      )}
    </TabPanel>
  )
}

/** Public demo: explains the import workflow without any control that could change data. */
function HowToTab() {
  const { meta } = useDataset()
  const fields = Object.values(meta?.standard_fields ?? {})
  return (
    <TabPanel id="howto">
      <p className="status-line" style={{ marginTop: 20 }}>Importing is turned off here. Run CustomerIQ locally to import your data:</p>
      <ol className="howto">
        {STEPS.map((s) => (
          <li key={s}><strong>{s}</strong> · {STEP_HELP[s]}</li>
        ))}
      </ol>
      <Section title="What your file needs">
        <p className="muted small">* required · any column names{meta?.max_upload_mb ? ` · up to ${meta.max_upload_mb} MB` : ''}</p>
        <ul className="howto__fields">
          {fields.map((f) => <li key={f.label}>{f.label}{f.required ? ' *' : ''}</li>)}
        </ul>
        <div className="actions">
          <button type="button" className="btn" onClick={() => saveBlob(toCsv(TEMPLATE.columns, TEMPLATE.data), 'customeriq_template.csv')}>
            Download the CSV template
          </button>
        </div>
      </Section>
    </TabPanel>
  )
}

function SummaryFigures({ s }: { s: CleaningSummary }) {
  return (
    <Figures
      items={[
        { label: 'Rows read', value: fmtWhole(s.input_rows) },
        { label: 'Valid sales lines', value: fmtWhole(s.sales_rows) },
        { label: 'Return lines', value: fmtWhole(s.return_rows), note: 'kept and analysed as returns' },
        { label: 'Rejected rows', value: fmtWhole(s.rejected_rows) },
        { label: 'Customers', value: fmtWhole(s.customers) },
        { label: 'Date range', value: <span className="small">{fmtDate(s.date_min)} – {fmtDate(s.date_max)}</span> },
        ...(s.currency ? [{ label: 'Currency', value: s.currency }] : []),
      ]}
    />
  )
}

function Rejections({ counts }: { counts: Record<string, number> }) {
  const items = Object.entries(counts).filter(([, v]) => v > 0)
  if (!items.length) return <p className="status-line is-ok">No rows were rejected.</p>
  return (
    <div style={{ marginTop: 20 }}>
      <BarList
        caption="Rows excluded by rule"
        items={items.map(([k, v]) => ({ key: k, label: REJECTION_REASONS[k] ?? k, value: v, display: fmtWhole(v), color: SERIES[1] }))}
      />
    </div>
  )
}

function CurrentTab({ readOnly = false }: { readOnly?: boolean }) {
  const { dataset, refresh, refreshing } = useDataset()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [rejected, reload] = useAsync((signal) => (dataset?.has_data ? api.rejected(100, signal) : Promise.resolve(null)), [dataset?.version])
  const rejectedRows = useMemo(
    () => (rejected.state === 'done' ? rows<{ source_row: number; reason: string; raw: string }>(rejected.data) : []),
    [rejected],
  )
  if (!dataset) return null
  // Right after an import, demo load or clear the context still holds the previous dataset for a moment;
  // never show it (or offer to clear it) as if it were the one loaded now.
  if (refreshing) {
    return (
      <TabPanel id="current">
        <Loading label="Reading the updated dataset" />
      </TabPanel>
    )
  }
  if (!dataset.has_data) {
    return (
      <TabPanel id="current">
        {msg && <p className="status-line" role="status">{msg}</p>}
        <p className="lede">No dataset is loaded. Import a file or load the demo data.</p>
      </TabPanel>
    )
  }
  const { meta, overview: ov } = dataset
  const clear = async () => {
    setBusy(true)
    setMsg('')
    try {
      const r = await api.clearDataset()
      setMsg(r.backup_created ? 'Dataset cleared. A verified backup was taken first.' : 'Dataset cleared.')
      refresh()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'The dataset could not be cleared.')
    } finally {
      setBusy(false)
      setConfirm(false)
    }
  }
  return (
    <TabPanel id="current">
      {meta.is_synthetic && (
        <p className="status-line">
          {meta.data_label ?? 'Synthetic demo data'}
          {/not real/i.test(meta.data_label ?? '') ? '.' : ': generated for demonstration, not real customers.'}
        </p>
      )}
      <Figures
        items={[
          { label: 'Source', value: <span className="small">{meta.source_name ?? '—'}</span>, note: meta.loaded_at ? `Loaded ${fmtDate(meta.loaded_at)}` : undefined },
          { label: 'Transaction lines', value: fmtWhole(ov.total_rows) },
          { label: 'Customers', value: fmtWhole(ov.customers) },
          { label: 'Sales invoices', value: fmtWhole(ov.sales_invoices) },
          { label: 'Products', value: fmtWhole(ov.products) },
          { label: 'Date range', value: <span className="small">{fmtDate(ov.first_date)} – {fmtDate(ov.last_date)}</span> },
        ]}
      />
      {meta.cleaning_summary && (
        <Section title="Import validation summary">
          <SummaryFigures s={meta.cleaning_summary} />
          <Rejections counts={meta.cleaning_summary.rejection_counts ?? {}} />
          {meta.warnings?.length ? <ul className="warnlist">{meta.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : <p className="muted small">No warnings.</p>}
        </Section>
      )}
      <Section title="Rejected rows · first 100" note="Rows the importer could not use, with the rule that excluded them. They are kept for review but never analysed. Original values = the row exactly as it was in the file.">
        {rejected.state === 'loading' && <Loading label="Reading rejected rows" />}
        {rejected.state === 'error' && <ErrorPanel error={rejected.error} onRetry={reload} />}
        {rejected.state === 'done' &&
          (rejectedRows.length ? (
            <DataTable
              caption="Rejected source rows"
              rows={rejectedRows}
              rowKey={(r) => `${r.source_row}-${r.reason}`}
              maxHeight={300}
              columns={[
                { key: 'row', label: 'Row in file', render: (r) => r.source_row, numeric: true },
                { key: 'reason', label: 'Why rejected', render: (r) => REJECTION_REASONS[r.reason] ?? r.reason },
                { key: 'raw', label: 'Original values (as in file)', render: (r) => <code className="small">{String(r.raw).slice(0, 120)}</code> },
              ]}
            />
          ) : (
            <p className="muted small">None: every row was usable.</p>
          ))}
      </Section>
      {!readOnly && <Section title="Clear dataset">
        <label className="check">
          <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
          I understand this removes the loaded dataset from the local database.
        </label>
        <div className="actions">
          <button type="button" className="btn btn--danger" disabled={!confirm || busy} onClick={clear}>
            {busy ? 'Clearing…' : 'Clear dataset'}
          </button>
        </div>
        {msg && <p className="status-line" role="status">{msg}</p>}
      </Section>}
    </TabPanel>
  )
}

/** Accounts mode: every dataset in the workspace; open, rename or delete. */
function DatasetsTab({ onImport }: { onImport: () => void }) {
  const { workspace, refresh } = useDataset()
  const [editing, setEditing] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  if (!workspace) return null
  const run = (fn: () => Promise<unknown>, done = '') => async () => {
    setBusy(true)
    setMsg('')
    try {
      await fn()
      setMsg(done)
      setEditing(null)
      setDeleting(null)
      refresh()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'That did not work.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <TabPanel id="datasets">
      <p className="muted small" style={{ marginTop: 20 }}>
        {workspace.datasets.length} of {workspace.max_datasets} · every view reads the active one · only you can see them
      </p>
      {!workspace.datasets.length && (
        <div className="actions"><button type="button" className="btn btn--solid" onClick={onImport}>Upload your first dataset</button></div>
      )}
      <ul className="datasets">
        {workspace.datasets.map((d) => {
          const isActive = d.id === workspace.active_id
          return (
            <li key={d.id} className={`datasets__item${isActive ? ' is-active' : ''}`}>
              {editing === d.id ? (
                <form className="datasets__rename" onSubmit={(e) => (e.preventDefault(), void run(() => api.renameDataset(d.id, name.trim()))())}>
                  <input className="input" aria-label="Dataset name" value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} />
                  <button className="btn" type="submit" disabled={busy || !name.trim()}>Save</button>
                  <button className="linkish small" type="button" onClick={() => setEditing(null)}>Cancel</button>
                </form>
              ) : (
                <div className="datasets__main">
                  <strong className="datasets__name">{d.name}</strong>
                  <span className="muted small">{fmtWhole(d.rows)} lines · {d.source_name || '—'} · {fmtDate(new Date(d.updated_at * 1000).toISOString())}</span>
                </div>
              )}
              <div className="datasets__actions">
                {isActive ? <span className="chip">Active</span> : (
                  <button className="btn" type="button" disabled={busy} onClick={run(() => api.selectDataset(d.id))}>Open</button>
                )}
                {editing !== d.id && (
                  <button className="linkish small" type="button" onClick={() => (setEditing(d.id), setName(d.name))}>Rename</button>
                )}
                {deleting === d.id ? (
                  <>
                    <button className="btn btn--danger" type="button" disabled={busy} onClick={run(() => api.deleteDataset(d.id), `Deleted “${d.name}”.`)}>Delete permanently</button>
                    <button className="linkish small" type="button" onClick={() => setDeleting(null)}>Keep</button>
                  </>
                ) : (
                  <button className="linkish small" type="button" onClick={() => setDeleting(d.id)}>Delete</button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      {msg && <p className="status-line" role="status">{msg}</p>}
    </TabPanel>
  )
}

function DemoTab({ onLoaded }: { onLoaded: () => void }) {
  const { accounts } = useSession()
  const [seed, setSeed] = useState(20240101)
  const [customers, setCustomers] = useState(1600)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const valid = seed >= 1 && seed <= 99_999_999 && customers >= 200 && customers <= 6000
  const load = async () => {
    setBusy(true)
    setMsg('')
    try {
      await api.loadDemo(seed, customers)
      onLoaded()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'The demo dataset could not be loaded.')
    } finally {
      setBusy(false)
    }
  }
  const downloadRaw = async () => {
    setBusy(true)
    setMsg('')
    try {
      await api.demoRawCsv(seed, customers)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'The raw demo file could not be downloaded.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <TabPanel id="demo">
      <p className="muted small" style={{ marginTop: 20 }}>Synthetic homeware shop, labelled synthetic everywhere.</p>
      <div className="form-grid">
        <label className="field field--stack">
          <span className="field__label">Random seed (same seed, same data)</span>
          <input className="input" type="number" min={1} max={99999999} value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
        </label>
        <label className="field field--stack">
          <span className="field__label">Customers to simulate (200–6,000)</span>
          <input className="input" type="number" min={200} max={6000} step={100} value={customers} onChange={(e) => setCustomers(Number(e.target.value))} />
        </label>
      </div>
      <label className="check" style={{ marginTop: 16 }}>
        <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
        {accounts ? 'Add a synthetic sample dataset to my workspace.' : 'Replace the current dataset with synthetic demo data. A verified backup is taken first.'}
      </label>
      <div className="actions">
        <button type="button" className="btn btn--solid" disabled={!confirm || busy || !valid} onClick={load}>
          {busy ? 'Generating…' : accounts ? 'Add sample dataset' : 'Load synthetic demo dataset'}
        </button>
        <button type="button" className="btn" disabled={busy || !valid} onClick={downloadRaw}>
          Download raw synthetic CSV
        </button>
      </div>
      {msg && <p className="status-line is-bad" role="alert">{msg}</p>}
    </TabPanel>
  )
}

function ThreeDOnlyText(props: { scene: string; std: string }) {
  return (
    <>
      <ThreeDOnly>{props.scene}</ThreeDOnly>
      {useIsStandard() && props.std}
    </>
  )
}
