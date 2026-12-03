import {
  ArrowLeft,
  CalendarDays,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Download,
  FileSpreadsheet,
  Images,
  Loader2,
  type LucideIcon,
  Plug,
  RefreshCw,
  Stethoscope,
  Ticket,
  TriangleAlert,
} from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { api, download, type DownloadResult } from '../api.ts'
import { IconInput } from '../components/IconInput.tsx'
import { IpPicker } from '../components/IpPicker.tsx'
import { PageHeader } from '../components/PageHeader.tsx'
import { ServerStatus } from '../components/ServerStatus.tsx'
import { useServerCheck } from '../hooks/useServerCheck.ts'
import type {
  ExportBranch,
  ExportBranchesResponse,
  ExportCourseNamesResponse,
  ExportCourseOption,
  OpdImagesPlanResponse,
  OpdImagesTicketResponse,
} from '../types.ts'

/** Calendar days in Thai time (UTC+7), as `yyyy-mm-dd`, whatever time zone this browser is set to. */
const THAI_OFFSET_MS = 7 * 3_600_000
const isoDay = (t: number) => new Date(t + THAI_OFFSET_MS).toISOString().slice(0, 10)

/** First day of this month .. today: the usual DF report. */
function defaultRange() {
  const today = isoDay(Date.now())
  return { from: `${today.slice(0, 8)}01`, to: today }
}

const formatNumber = (n: number) =>
  n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const FIELD =
  'w-full max-w-xl px-4 py-3 bg-gray-700 border border-gray-600 rounded-lg text-white focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent transition duration-200'

// `color-scheme: dark` keeps the browser's calendar icon visible on the dark field.
const DATE_FIELD = '[color-scheme:dark]'

type Outcome =
  | { kind: 'done'; filename: string; summary: string; notes: string[] }
  /** Nothing matched: a normal result, shown like "not found" on the other pages. */
  | { kind: 'empty'; message: string }
  | { kind: 'error'; message: string }

/** Hands a downloaded file to the browser's download manager. */
function saveFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Runs one export request and turns its answer into something to show. A successful answer is saved as a
 * file; `summarize` says what the page reports about it.
 */
async function runExport(
  request: () => Promise<DownloadResult>,
  summarize: (res: Extract<DownloadResult, { ok: true }>) => { summary: string; notes: string[] },
): Promise<Outcome> {
  try {
    const res = await request()
    if (!res.ok) return { kind: res.code === 'NO_DATA' ? 'empty' : 'error', message: res.message }
    saveFile(res.blob, res.filename)
    return { kind: 'done', filename: res.filename, ...summarize(res) }
  } catch (err) {
    console.error('Export error:', err)
    return { kind: 'error', message: 'เกิดข้อผิดพลาดในการส่งออก กรุณาลองใหม่' }
  }
}

function OutcomeView({ outcome }: { outcome: Outcome | null }) {
  return (
    <div aria-live="polite">
      {outcome?.kind === 'empty' && (
        <p className="mt-4 inline-flex items-center gap-2 text-gray-400">
          <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          {outcome.message}
        </p>
      )}
      {outcome?.kind === 'error' && (
        <p className="mt-4 inline-flex items-start gap-2 text-red-400">
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {outcome.message}
        </p>
      )}
      {outcome?.kind === 'done' && (
        <div className="mt-4 max-w-xl rounded-lg bg-gray-800 p-4">
          <p className="inline-flex items-center gap-2 font-medium text-green-400">
            <CircleCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
            ดาวน์โหลดแล้ว
          </p>
          <p className="mt-2 break-all text-sm text-gray-300">{outcome.filename}</p>
          <p className="mt-1 text-sm text-gray-400">{outcome.summary}</p>
          {outcome.notes.map((note) => (
            <p key={note} className="mt-3 inline-flex items-start gap-2 text-sm text-yellow-400">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {note}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}

function BackLink({ onBack }: { onBack: () => void }) {
  return (
    <button
      onClick={onBack}
      className="mb-4 inline-flex items-center gap-2 text-sm text-gray-400 hover:text-white transition duration-200"
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      กลับไปรายการส่งออก
    </button>
  )
}

function CheckButton({ onClick, checking }: { onClick: () => void; checking: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={checking}
      className="inline-flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 disabled:opacity-50"
    >
      {checking ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      ) : (
        <Plug className="h-4 w-4" aria-hidden="true" />
      )}
      Check
    </button>
  )
}

function DownloadButton({ onClick, busy }: { onClick: () => void; busy: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 disabled:opacity-50"
    >
      {busy ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      ) : (
        <Download className="h-4 w-4" aria-hidden="true" />
      )}
      {busy ? 'กำลังสร้างไฟล์...' : 'ดาวน์โหลด Excel'}
    </button>
  )
}

function DateField({
  id,
  label,
  value,
  onChange,
  min,
  max,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  min?: string
  max?: string
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-gray-300 text-sm font-medium mb-2">
        {label}
      </label>
      <IconInput
        id={id}
        icon={<CalendarDays className="h-5 w-5" />}
        wrapperClassName="w-56"
        className={DATE_FIELD}
        type="date"
        value={value}
        min={min || undefined}
        max={max || undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}

/** Export DF: doctor-fee lines of one branch between two days, as an Excel file. */
function ExportDf({ onBack }: { onBack: () => void }) {
  const [ip, setIp] = useState('')
  const server = useServerCheck(ip)
  const initial = defaultRange()
  const [from, setFrom] = useState(initial.from)
  const [to, setTo] = useState(initial.to)
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  const changeIp = (value: string) => {
    setIp(value)
    server.reset()
    setOutcome(null)
  }

  const rangeError = !from || !to ? 'กรุณาเลือกช่วงวันที่' : from > to ? 'วันที่เริ่มต้นต้องไม่หลังวันที่สิ้นสุด' : ''

  const run = async () => {
    if (busy) return
    if (rangeError) {
      setOutcome({ kind: 'error', message: rangeError })
      return
    }
    setBusy(true)
    setOutcome(null)
    try {
      setOutcome(
        await runExport(
          () => download('/export/df', { ip, from, to }, `DF_${ip}_${from}_${to}.xlsx`),
          (res) => ({
            summary: `${res.rows.toLocaleString('en-US')} รายการ · DF รวม ${formatNumber(res.total)}`,
            notes:
              res.unreadable > 0
                ? [
                    `${res.unreadable} รายการมีจำนวนเงินที่อ่านเป็นตัวเลขไม่ได้ในฐานข้อมูลสาขา (ช่อง DF ในไฟล์เว้นว่างไว้ และไม่ถูกรวมในยอดรวม)`,
                  ]
                : [],
          }),
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-4">
      <BackLink onBack={onBack} />
      <PageHeader
        icon={Stethoscope}
        title="Export DF"
        description="ดาวน์โหลดรายการ DF ของสาขาตามช่วงวันที่ที่เลือก เป็นไฟล์ Excel (.xlsx)"
      />
      <div className="mb-4">
        <IpPicker ip={ip} setIp={changeIp} />
      </div>
      <ServerStatus state={server.state} checking={server.checking} message={server.message} />

      {server.state === 1 ? (
        <>
          <div className="mb-2 flex flex-wrap gap-4">
            <DateField
              id="export-from"
              label="ตั้งแต่วันที่"
              value={from}
              max={to}
              onChange={(v) => {
                setFrom(v)
                setOutcome(null)
              }}
            />
            <DateField
              id="export-to"
              label="ถึงวันที่"
              value={to}
              min={from}
              onChange={(v) => {
                setTo(v)
                setOutcome(null)
              }}
            />
          </div>
          <p className="mb-4 text-xs text-gray-500">
            นับตามเวลาประเทศไทย (UTC+7) รวมทั้งวันแรกและวันสุดท้าย · รองรับสูงสุด 50,000 รายการต่อไฟล์
          </p>
          <DownloadButton onClick={run} busy={busy} />
        </>
      ) : (
        <CheckButton onClick={server.check} checking={server.checking} />
      )}

      <OutcomeView outcome={outcome} />
    </div>
  )
}

/** Which courses the export covers. Same values as the backend's `course_scope`. */
type CourseScope = 'active' | 'active_expired' | 'all'
const COURSE_SCOPES: { value: CourseScope; label: string }[] = [
  { value: 'active', label: 'ที่ยังใช้งานอยู่' },
  { value: 'active_expired', label: 'ที่ยังใช้งานอยู่ + หมดอายุแล้ว' },
  { value: 'all', label: 'ทั้งหมด (รวมหมดอายุและที่ไม่ใช้งาน/ยกเลิก)' },
]

type BranchState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; branches: ExportBranch[] }
  | { kind: 'failed'; message: string }

/** Most courses one export can ask for (the backend rejects more), and how many matches the picker draws at once. */
const MAX_PICKED_COURSES = 200
const COURSE_ROWS_SHOWN = 300

type CourseListState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; courses: ExportCourseOption[]; truncated: boolean }
  | { kind: 'failed'; message: string }

/**
 * Pick courses by name from a clinic's list (a clinic can have a couple of thousand, so there is a search box).
 * Nothing picked means every course. The names are sent exactly as the list gave them.
 */
function CoursePicker({
  state,
  selected,
  onChange,
  onRetry,
}: {
  state: CourseListState
  selected: string[]
  onChange: (names: string[]) => void
  onRetry: () => void
}) {
  const [query, setQuery] = useState('')
  const [onlyPicked, setOnlyPicked] = useState(false)

  const q = query.trim().toLowerCase()
  const picked = new Set(selected)
  const matches =
    state.kind === 'ready'
      ? state.courses.filter((c) => (q === '' || c.name.toLowerCase().includes(q)) && (!onlyPicked || picked.has(c.name)))
      : []
  const shown = matches.slice(0, COURSE_ROWS_SHOWN)
  const full = selected.length >= MAX_PICKED_COURSES

  const toggle = (name: string) => {
    if (picked.has(name)) onChange(selected.filter((n) => n !== name))
    else if (!full) onChange([...selected, name])
  }
  const addMatches = () => {
    const next = new Set(selected)
    for (const c of matches) {
      if (next.size >= MAX_PICKED_COURSES) break
      next.add(c.name)
    }
    onChange([...next])
  }

  return (
    <details className="group mb-4 max-w-xl">
      <summary className="inline-flex cursor-pointer list-none items-center gap-2 text-sm text-gray-400 hover:text-gray-200 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />
        เลือกรายการคอร์ส (ไม่บังคับ)
        {selected.length > 0 && <span className="rounded-full bg-blue-600 px-2 py-0.5 text-xs text-white">เลือกแล้ว {selected.length}</span>}
      </summary>
      <div className="mt-3">
        {state.kind === 'loading' || state.kind === 'idle' ? (
          <p className="inline-flex items-center gap-2 text-sm text-gray-400">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {state.kind === 'loading' ? 'กำลังโหลดรายการคอร์ส...' : 'กด Check เพื่อโหลดรายการคอร์ส'}
          </p>
        ) : state.kind === 'failed' ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-2 text-sm text-red-400">
              <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              {state.message}
            </span>
            <button onClick={onRetry} className="inline-flex items-center gap-1.5 text-sm text-blue-400 hover:text-blue-300">
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              ลองใหม่
            </button>
          </div>
        ) : (
          <>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`ค้นหาชื่อคอร์ส (${state.courses.length.toLocaleString('en-US')} รายการ)`}
              aria-label="ค้นหาชื่อคอร์ส"
              className={FIELD}
            />
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span className={full ? 'text-amber-400' : 'text-gray-400'}>
                เลือกแล้ว {selected.length}/{MAX_PICKED_COURSES}
              </span>
              <button
                onClick={addMatches}
                disabled={matches.length === 0 || full}
                className="text-blue-400 hover:text-blue-300 disabled:opacity-40 disabled:hover:text-blue-400"
              >
                เลือกทั้งหมดที่แสดง ({matches.length.toLocaleString('en-US')})
              </button>
              <button
                onClick={() => onChange([])}
                disabled={selected.length === 0}
                className="text-blue-400 hover:text-blue-300 disabled:opacity-40 disabled:hover:text-blue-400"
              >
                ล้างที่เลือก
              </button>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-gray-400">
                <input type="checkbox" checked={onlyPicked} onChange={(e) => setOnlyPicked(e.target.checked)} className="accent-blue-500" />
                เฉพาะที่เลือก
              </label>
            </div>
            <ul className="mt-2 max-h-64 max-w-xl overflow-y-auto rounded-lg border border-gray-600 bg-gray-800 py-1" aria-label="รายการคอร์ส">
              {shown.length === 0 ? (
                <li className="px-3 py-2 text-sm text-gray-500">ไม่พบคอร์สที่ตรงกับคำค้นหา</li>
              ) : (
                shown.map((c) => (
                  <li key={c.name}>
                    <label className="flex cursor-pointer items-start gap-2 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700">
                      <input
                        type="checkbox"
                        checked={picked.has(c.name)}
                        disabled={full && !picked.has(c.name)}
                        onChange={() => toggle(c.name)}
                        className="mt-1 accent-blue-500"
                      />
                      <span className="min-w-0 flex-1 break-words">{c.name}</span>
                      <span className="shrink-0 text-xs text-gray-500">{c.count.toLocaleString('en-US')}</span>
                    </label>
                  </li>
                ))
              )}
            </ul>
            <p className="mt-2 text-xs text-gray-500">
              เว้นว่าง = ทุกคอร์ส · ตัวเลขท้ายชื่อคือจำนวนครั้งที่ขาย (ตามสถานะคอร์สที่เลือก) · รายการนี้ไม่ได้กรองตามสาขา
              ถ้าเลือกคอร์สที่สาขานั้นไม่เคยขายจะไม่มีแถวในไฟล์
              {matches.length > shown.length && ` · แสดง ${COURSE_ROWS_SHOWN} รายการแรกจาก ${matches.length.toLocaleString('en-US')} พิมพ์ค้นหาเพื่อกรอง`}
              {state.truncated && ' · มีคอร์สมากเกินกว่าที่แสดงได้ จึงแสดงเฉพาะที่ขายมากที่สุด 5,000 รายการ'}
            </p>
          </>
        )}
      </div>
    </details>
  )
}

/** `code` and `name` are sent together as the select value: the same code can belong to different branches. */
const branchValue = (b: ExportBranch) => JSON.stringify([b.code, b.name])
const branchLabel = (b: ExportBranch) => `${b.name || '(ไม่มีชื่อ)'} (${b.code})`

/** Export คอร์สคงเหลือ: active purchased courses of one branch (or all), one row per treatment, as an Excel file. */
function ExportCourses({ onBack }: { onBack: () => void }) {
  const [ip, setIp] = useState('')
  const server = useServerCheck(ip)
  const [branches, setBranches] = useState<BranchState>({ kind: 'idle' })
  const [branch, setBranch] = useState('') // '' = all branches, else branchValue()
  const [dueFrom, setDueFrom] = useState('')
  const [dueTo, setDueTo] = useState('')
  const [hn, setHn] = useState('') // '' = every patient; else one or more HNs separated by space, comma or new line
  const [scope, setScope] = useState<CourseScope>('active')
  const [courseList, setCourseList] = useState<CourseListState>({ kind: 'idle' })
  const [courseNames, setCourseNames] = useState<string[]>([]) // [] = every course
  const courseListRequest = useRef(0) // a slow answer for an older status choice or clinic must not replace a newer one
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  const changeIp = (value: string) => {
    setIp(value)
    server.reset()
    setBranches({ kind: 'idle' })
    setBranch('')
    courseListRequest.current++
    setCourseList({ kind: 'idle' })
    setCourseNames([])
    setOutcome(null)
  }

  // The course list depends on the status choice (expired courses have their own names), so it is read for one choice.
  const loadCourseNames = async (forScope: CourseScope) => {
    const request = ++courseListRequest.current
    setCourseList({ kind: 'loading' })
    let next: CourseListState
    let present: Set<string> | null = null
    try {
      const res = await api<ExportCourseNamesResponse>('/export/course-names', { body: { ip, course_scope: forScope } })
      if (res.success && res.courses) {
        next = { kind: 'ready', courses: res.courses, truncated: res.truncated === true }
        present = new Set(res.courses.map((c) => c.name))
      } else {
        next = { kind: 'failed', message: res.message || 'โหลดรายการคอร์สไม่สำเร็จ' }
      }
    } catch {
      next = { kind: 'failed', message: 'โหลดรายการคอร์สไม่สำเร็จ' }
    }
    if (request !== courseListRequest.current) return
    setCourseList(next)
    // A picked course that this status choice does not have is dropped, so the file never asks for a name the list hides.
    if (present) setCourseNames((prev) => prev.filter((n) => present.has(n)))
  }

  const changeScope = (value: CourseScope) => {
    setScope(value)
    setOutcome(null)
    if (server.state === 1) void loadCourseNames(value)
  }

  const loadBranches = async () => {
    setBranches({ kind: 'loading' })
    try {
      const res = await api<ExportBranchesResponse>('/export/branches', { body: { ip } })
      if (res.success && res.branches) setBranches({ kind: 'ready', branches: res.branches })
      else setBranches({ kind: 'failed', message: res.message || 'โหลดรายชื่อสาขาไม่สำเร็จ' })
    } catch {
      setBranches({ kind: 'failed', message: 'โหลดรายชื่อสาขาไม่สำเร็จ' })
    }
  }

  // The branch list is read from the clinic right after a Check that says "ready" (an event, not an effect).
  const checkAndLoad = async () => {
    if (await server.check()) await Promise.all([loadBranches(), loadCourseNames(scope)])
  }

  const rangeError = dueFrom && dueTo && dueFrom > dueTo ? 'วันหมดอายุเริ่มต้นต้องไม่หลังวันที่สิ้นสุด' : ''

  const run = async () => {
    if (busy) return
    if (rangeError) {
      setOutcome({ kind: 'error', message: rangeError })
      return
    }
    // "ทุกสาขา" sends no branch at all; a branch is sent as {code, name} exactly as the list gave it.
    const picked = branch ? (JSON.parse(branch) as [string, string]) : null
    setBusy(true)
    setOutcome(null)
    try {
      setOutcome(
        await runExport(
          () =>
            download(
              '/export/courses',
              {
                ip,
                ...(picked ? { branch: { code: picked[0], name: picked[1] } } : {}),
                due_from: dueFrom,
                due_to: dueTo,
                hn,
                course_scope: scope,
                course_names: courseNames,
              },
              `Courses_${ip}.xlsx`,
            ),
          (res) => {
            const notes: string[] = []
            if (res.extra['no-bill']) {
              notes.push(
                `มีคอร์สที่ยังใช้งานอยู่ ${res.extra['no-bill']} ใบ ที่ไม่มีบิลต้นทางในฐานข้อมูล จึงไม่ทราบสาขาและไม่อยู่ในไฟล์`,
              )
            }
            if (res.unreadable > 0) {
              notes.push(`${res.unreadable} แถวมีราคาคอร์สที่อ่านเป็นตัวเลขไม่ได้ในฐานข้อมูลสาขา (เว้นว่างไว้ในไฟล์)`)
            }
            if (res.extra['no-treatment']) {
              notes.push(`${res.extra['no-treatment']} แถวหารายการรักษา (listheals) ไม่พบ (รหัสและชื่อรายการเว้นว่างไว้)`)
            }
            if (res.extra['phone-not-configured']) {
              notes.push('ยังไม่ได้ตั้งค่าการเชื่อมต่อฐานข้อมูลผู้ป่วย (MySQL) ของสาขา ช่องเบอร์โทรจึงเว้นว่างทั้งหมด')
            } else if (res.extra['phone-unavailable']) {
              notes.push('ดึงเบอร์โทรจากเครื่องสาขาไม่สำเร็จ (เชื่อมต่อ SSH หรือ MySQL ของสาขาไม่ได้) ช่องเบอร์โทรจึงเว้นว่างทั้งหมด')
            } else if (res.extra['no-phone']) {
              notes.push(
                `ผู้ป่วย ${res.extra['no-phone'].toLocaleString('en-US')} จาก ${(res.extra.patients ?? 0).toLocaleString('en-US')} คน ไม่มีเบอร์โทรในทะเบียนผู้ป่วย (เว้นว่างไว้ในไฟล์)`,
              )
            }
            if (res.extra['point-unavailable']) {
              notes.push('ดึง Point คงเหลือไม่สำเร็จ (เครื่องสาขาไม่ตอบทันเวลา) ช่อง Point คงเหลือจึงเว้นว่างทั้งหมด')
            } else if (res.extra['no-point']) {
              notes.push(
                `ผู้ป่วย ${res.extra['no-point'].toLocaleString('en-US')} จาก ${(res.extra.patients ?? 0).toLocaleString('en-US')} คน ไม่มีข้อมูล Point ในระบบ (เว้นว่างไว้ในไฟล์)`,
              )
            }
            return {
              summary: `${res.rows.toLocaleString('en-US')} แถว จาก ${(res.extra.courses ?? 0).toLocaleString('en-US')} คอร์ส`,
              notes,
            }
          },
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-4">
      <BackLink onBack={onBack} />
      <PageHeader
        icon={Ticket}
        title="Export คอร์สคงเหลือ"
        description="ดาวน์โหลดคอร์สของลูกค้าในสาขา (หนึ่งแถวต่อหนึ่งรายการรักษาในคอร์ส) เป็นไฟล์ Excel (.xlsx) เลือกได้ว่าเอาเฉพาะที่ยังใช้งานอยู่ หรือรวมที่หมดอายุแล้วด้วย"
      />
      <div className="mb-4">
        <IpPicker ip={ip} setIp={changeIp} />
      </div>
      <ServerStatus state={server.state} checking={server.checking} message={server.message} />

      {server.state === 1 ? (
        <>
          <div className="mb-4">
            <label htmlFor="export-branch" className="block text-gray-300 text-sm font-medium mb-2">
              สาขา
            </label>
            {branches.kind === 'failed' ? (
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-2 text-sm text-red-400">
                  <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {branches.message}
                </span>
                <button
                  onClick={() => void loadBranches()}
                  className="inline-flex items-center gap-1.5 text-sm text-blue-400 hover:text-blue-300"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  ลองใหม่
                </button>
                <span className="text-xs text-gray-500">หรือดาวน์โหลดแบบทุกสาขาได้เลย</span>
              </div>
            ) : (
              <select
                id="export-branch"
                value={branch}
                disabled={branches.kind !== 'ready'}
                onChange={(e) => {
                  setBranch(e.target.value)
                  setOutcome(null)
                }}
                className={`${FIELD} disabled:opacity-60`}
              >
                <option value="">{branches.kind === 'ready' ? 'ทุกสาขา' : 'กำลังโหลดรายชื่อสาขา...'}</option>
                {branches.kind === 'ready' &&
                  branches.branches.map((b) => (
                    <option key={branchValue(b)} value={branchValue(b)}>
                      {branchLabel(b)}
                    </option>
                  ))}
              </select>
            )}
          </div>

          <div className="mb-4">
            <label htmlFor="export-scope" className="block text-gray-300 text-sm font-medium mb-2">
              สถานะคอร์ส
            </label>
            <select
              id="export-scope"
              value={scope}
              onChange={(e) => changeScope(e.target.value as CourseScope)}
              className={FIELD}
            >
              {COURSE_SCOPES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            {scope !== 'active' && (
              <p className="mt-1 text-xs text-gray-500">
                ไฟล์จะมีคอลัมน์ &quot;สถานะคอร์ส&quot; ต่อท้ายตาราง
                {scope === 'all' && ' · "ไม่ใช้งาน (inactive)" ส่วนใหญ่คือคอร์สที่ถูกยกเลิก (บิลถูกลบหรือไม่มีบิล)'}
              </p>
            )}
          </div>

          <div className="mb-4">
            <label htmlFor="export-hn" className="block text-gray-300 text-sm font-medium mb-2">
              HN (ไม่บังคับ)
            </label>
            <textarea
              id="export-hn"
              value={hn}
              rows={2}
              maxLength={4000}
              placeholder="เว้นว่าง = ทุกคน · ใส่ได้หลาย HN คั่นด้วยเว้นวรรค จุลภาค หรือขึ้นบรรทัดใหม่"
              onChange={(e) => {
                setHn(e.target.value)
                setOutcome(null)
              }}
              className={`${FIELD} resize-y`}
            />
            <p className="mt-1 text-xs text-gray-500">ต้องพิมพ์ HN ให้ตรงกับในระบบทุกตัวอักษร (รวมเลข 0 นำหน้า) · ใส่ได้ไม่เกิน 100 HN</p>
          </div>

          <details className="group mb-4 max-w-xl">
            <summary className="inline-flex cursor-pointer list-none items-center gap-2 text-sm text-gray-400 hover:text-gray-200 [&::-webkit-details-marker]:hidden">
              <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />
              กำหนดช่วงวันหมดอายุของคอร์ส (ไม่บังคับ)
            </summary>
            <div className="mt-3 flex flex-wrap gap-4">
              <DateField
                id="export-due-from"
                label="หมดอายุตั้งแต่วันที่"
                value={dueFrom}
                max={dueTo}
                onChange={(v) => {
                  setDueFrom(v)
                  setOutcome(null)
                }}
              />
              <DateField
                id="export-due-to"
                label="ถึงวันที่"
                value={dueTo}
                min={dueFrom}
                onChange={(v) => {
                  setDueTo(v)
                  setOutcome(null)
                }}
              />
            </div>
            <p className="mt-2 text-xs text-gray-500">เว้นว่าง = ไม่จำกัด (ทุกคอร์สตามสถานะที่เลือก) รวมทั้งวันแรกและวันสุดท้าย</p>
          </details>

          <CoursePicker
            state={courseList}
            selected={courseNames}
            onChange={(names) => {
              setCourseNames(names)
              setOutcome(null)
            }}
            onRetry={() => void loadCourseNames(scope)}
          />

          <p className="mb-1 text-xs text-gray-500">รองรับสูงสุด 30,000 แถวต่อไฟล์ · ไฟล์มีชื่อ HN และเบอร์โทรของผู้ป่วย โปรดเก็บรักษาข้อมูลอย่างระมัดระวัง</p>
          <p className="mb-4 text-xs text-gray-500">
            คอลัมน์ Point คงเหลือ (total_point) และเบอร์โทร (จากทะเบียนผู้ป่วย patient.Tel) ผู้ป่วยที่ไม่มีข้อมูลจะเว้นว่าง
          </p>
          <DownloadButton onClick={run} busy={busy} />
        </>
      ) : (
        <CheckButton onClick={() => void checkAndLoad()} checking={server.checking} />
      )}

      <OutcomeView outcome={outcome} />
    </div>
  )
}

const GB = 1024 ** 3
const WARN_BYTES = 5 * GB
const CONFIRM_BYTES = 100 * GB

function humanSize(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

type OpdPlan =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; plan: OpdImagesPlanResponse; key: string }
  | { kind: 'error'; message: string }

/**
 * Export รูป OPD: a ZIP of the latest image of every page, as HN / document type / date_page.jpg.
 * The ZIP can be huge, so it is not fetched as a blob: a one-time ticket makes a plain link, and a hidden frame
 * opens it so the browser streams the file to disk. A frame that loads a page (instead of a download) is an error.
 */
function ExportOpdImages({ onBack }: { onBack: () => void }) {
  const [ip, setIp] = useState('')
  const server = useServerCheck(ip)
  const [hn, setHn] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [plan, setPlan] = useState<OpdPlan>({ kind: 'idle' })
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState(false)
  const [startedParts, setStartedParts] = useState<number[]>([]) // parts (1-based) whose download was started
  const [error, setError] = useState('')
  const planRequest = useRef(0)

  const requestKey = JSON.stringify([ip, hn.trim(), from, to])
  const body = () => ({ ip, hn, date_from: from || undefined, date_to: to || undefined })

  const reset = () => {
    setStartedParts([])
    planRequest.current++
    setPlan({ kind: 'idle' })
    setConfirmed(false)
    setStarted(false)
    setError('')
  }

  const changeIp = (value: string) => {
    setIp(value)
    server.reset()
    reset()
  }

  const rangeError = from && to && from > to ? 'วันที่เริ่มต้นต้องไม่หลังวันที่สิ้นสุด' : ''

  const check = async () => {
    if (rangeError) {
      setError(rangeError)
      return
    }
    const request = ++planRequest.current
    const key = requestKey
    setPlan({ kind: 'loading' })
    setConfirmed(false)
    setStarted(false)
    setError('')
    let next: OpdPlan
    try {
      const res = await api<OpdImagesPlanResponse>('/export/opd-images/plan', { body: body() })
      next = res.success ? { kind: 'ready', plan: res, key } : { kind: 'error', message: res.message || 'ตรวจสอบไม่สำเร็จ' }
    } catch {
      next = { kind: 'error', message: 'ตรวจสอบไม่สำเร็จ กรุณาลองใหม่' }
    }
    if (request === planRequest.current) setPlan(next)
  }

  /** `part` (1-based) = one ZIP file of an export that was cut into several; left out = the whole export. */
  const start = async (part?: number): Promise<boolean> => {
    if (busy || plan.kind !== 'ready') return false
    setBusy(true)
    setError('')
    setStarted(false)
    try {
      const cut = part === undefined ? {} : { split: plan.plan.split, part }
      const res = await api<OpdImagesTicketResponse>('/export/opd-images/ticket', { body: { ...body(), ...cut } })
      if (!res.success || !res.ticket) {
        setError(res.message || 'เริ่มดาวน์โหลดไม่สำเร็จ')
        return false
      }
      const frame = document.createElement('iframe')
      frame.hidden = true
      frame.setAttribute('aria-hidden', 'true')
      // A real download never fires `load`; a page that did load is the server's explanation of why it could not start.
      frame.onload = () => {
        const text = frame.contentDocument?.body?.innerText?.trim()
        if (text) {
          setError(text.slice(0, 300))
          setStarted(false)
          if (part !== undefined) setStartedParts((prev) => prev.filter((p) => p !== part))
        }
        frame.remove()
      }
      frame.src = `/api/export/opd-images/download/${encodeURIComponent(res.ticket)}`
      document.body.appendChild(frame)
      setTimeout(() => frame.remove(), 120_000)
      setStarted(true)
      if (part !== undefined) setStartedParts((prev) => (prev.includes(part) ? prev : [...prev, part]))
      return true
    } catch {
      setError('เริ่มดาวน์โหลดไม่สำเร็จ กรุณาลองใหม่')
      return false
    } finally {
      setBusy(false)
    }
  }

  /** Starts the next parts not started yet, up to what the server runs at once; stops at the first one it refuses. */
  const startNext = async (count: number) => {
    const total = plan.kind === 'ready' ? (plan.plan.parts ?? []).length : 0
    const todo = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !startedParts.includes(n)).slice(0, count)
    for (const n of todo) if (!(await start(n))) break
  }

  const ready = plan.kind === 'ready' && plan.key === requestKey ? plan.plan : null
  const bytes = ready?.estimatedBytes ?? 0
  const needsConfirm = bytes >= CONFIRM_BYTES
  const noPages = ready !== null && (ready.pages ?? 0) === 0
  const parts = ready?.parts ?? []

  return (
    <div className="p-4">
      <BackLink onBack={onBack} />
      <PageHeader
        icon={Images}
        title="Export รูป OPD"
        description="ดาวน์โหลดรูปเอกสาร OPD เป็นไฟล์ ZIP แยกโฟลเดอร์ตาม HN และตามประเภทเอกสาร (doctype)"
      />
      <div className="mb-4">
        <IpPicker ip={ip} setIp={changeIp} />
      </div>
      <ServerStatus state={server.state} checking={server.checking} message={server.message} />

      {server.state === 1 ? (
        <>
          <div className="mb-4">
            <label htmlFor="opd-hn" className="block text-gray-300 text-sm font-medium mb-2">
              HN (ไม่บังคับ)
            </label>
            <textarea
              id="opd-hn"
              value={hn}
              rows={2}
              maxLength={12000}
              placeholder="เว้นว่าง = ทุกคนในสาขา · ใส่ได้หลาย HN คั่นด้วยเว้นวรรค จุลภาค หรือขึ้นบรรทัดใหม่"
              onChange={(e) => {
                setHn(e.target.value)
                reset()
              }}
              className={`${FIELD} resize-y`}
            />
            <p className="mt-1 text-xs text-gray-500">ต้องพิมพ์ HN ให้ตรงกับในระบบทุกตัวอักษร · ใส่ได้ไม่เกิน 500 HN</p>
          </div>

          <div className="mb-2 flex flex-wrap gap-4">
            <DateField
              id="opd-from"
              label="วันที่เอกสาร ตั้งแต่ (ไม่บังคับ)"
              value={from}
              max={to}
              onChange={(v) => {
                setFrom(v)
                reset()
              }}
            />
            <DateField
              id="opd-to"
              label="ถึงวันที่"
              value={to}
              min={from}
              onChange={(v) => {
                setTo(v)
                reset()
              }}
            />
          </div>
          <p className="mb-4 max-w-xl text-xs text-gray-500">
            ใช้แบ่งสาขาที่มีรูปมากให้ดาวน์โหลดเป็นช่วง ๆ · ในไฟล์: HN / ประเภทเอกสาร / วันที่_หน้า.jpg · เอารูปฉบับล่าสุดของแต่ละหน้า
            ไม่รวมหน้าในถังขยะ · ประเภทที่ชื่อเป็นภาษาไทยใช้รหัส (PDCode) เป็นชื่อโฟลเดอร์
          </p>

          <button
            onClick={() => void check()}
            disabled={plan.kind === 'loading'}
            className="inline-flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 disabled:opacity-50"
          >
            {plan.kind === 'loading' ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Images className="h-4 w-4" aria-hidden="true" />
            )}
            {plan.kind === 'loading' ? 'กำลังตรวจสอบ...' : 'ตรวจสอบจำนวนรูป'}
          </button>

          {plan.kind === 'error' && (
            <p className="mt-4 inline-flex items-start gap-2 text-red-400">
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {plan.message}
            </p>
          )}

          {ready && noPages && (
            <p className="mt-4 inline-flex items-center gap-2 text-gray-400">
              <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              ไม่พบรูปตามเงื่อนไขที่เลือก
            </p>
          )}

          {ready && !noPages && (
            <div className="mt-4 max-w-xl rounded-lg bg-gray-800 p-4">
              <p className="font-medium text-white">
                {(ready.patients ?? 0).toLocaleString('en-US')} คน · {(ready.pages ?? 0).toLocaleString('en-US')} รูป
              </p>
              <p className="mt-1 text-sm text-gray-300">
                {ready.estimatedBytes == null
                  ? 'ประเมินขนาดไม่ได้'
                  : `ขนาดไฟล์ ${ready.exact ? '' : 'ประมาณ '}${humanSize(ready.estimatedBytes)}`}
                {ready.estimatedBytes != null && ready.estimatedBytes > 0 && (
                  <span className="text-gray-500"> · ความเร็วจริงราว 5-20 MB/s</span>
                )}
              </p>
              {ready.busy && (
                <p className="mt-3 inline-flex items-start gap-2 text-sm text-yellow-400">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  ตอนนี้มีคนกำลังสร้างไฟล์รูป OPD อยู่ ต้องรอให้เสร็จก่อนจึงเริ่มได้
                </p>
              )}
              {parts.length > 1 ? (
                <p className="mt-3 inline-flex items-start gap-2 text-sm text-yellow-400">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  ไฟล์ใหญ่เกิน 20 GB จึงแบ่งเป็น {parts.length} ไฟล์ ไฟล์ละประมาณ 5 GB (แบ่งตามผู้ป่วย ผู้ป่วยหนึ่งคนอยู่ในไฟล์เดียว
                  ขนาดแต่ละไฟล์จึงคลาดเคลื่อนได้) กดดาวน์โหลดแต่ละส่วนพร้อมกันได้ไม่เกิน 3 ส่วน (ส่วนที่ 4 ต้องรอให้ส่วนใดส่วนหนึ่งเสร็จก่อน) และเปิดหน้านี้ไว้ระหว่างดาวน์โหลด
                  อย่ากด &quot;ตรวจสอบจำนวนรูป&quot; ใหม่ระหว่างทาง เพราะขนาดประมาณการเปลี่ยนได้และจำนวนไฟล์/ขอบเขตของแต่ละไฟล์จะเปลี่ยนตาม
                </p>
              ) : (
                bytes >= WARN_BYTES && (
                  <p className="mt-3 inline-flex items-start gap-2 text-sm text-yellow-400">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ไฟล์ใหญ่ ใช้เวลานานและต้องเปิดหน้านี้ค้างไว้ ถ้าหลุดต้องเริ่มใหม่ทั้งหมด
                    แนะนำให้เช็คพื้นที่ว่างในเครื่องก่อน
                  </p>
                )
              )}
              {needsConfirm && (
                <label className="mt-3 flex items-start gap-2 text-sm text-gray-300">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                    className="mt-1"
                  />
                  ฉันเข้าใจว่าข้อมูลทั้งหมดใหญ่มาก ({humanSize(bytes)}) และต้องการดาวน์โหลดต่อ
                </label>
              )}
              {parts.length > 1 ? (
                <>
                <button
                  onClick={() => void startNext(3)}
                  disabled={busy || ready.busy === true || (needsConfirm && !confirmed) || startedParts.length >= parts.length}
                  className="mt-4 inline-flex items-center gap-2 bg-green-700 hover:bg-green-800 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 disabled:opacity-50"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  เริ่ม 3 ส่วนถัดไปพร้อมกัน
                </button>
                <ul className="mt-3 space-y-2">
                  {parts.map((p, i) => {
                    const n = i + 1
                    const done = startedParts.includes(n)
                    const share = ready.pages ? p.pages / ready.pages : 0
                    return (
                      <li key={n} className="flex flex-wrap items-center gap-3">
                        <button
                          onClick={() => void start(n)}
                          disabled={busy || ready.busy === true || (needsConfirm && !confirmed)}
                          className="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 disabled:opacity-50"
                        >
                          {busy ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <Download className="h-4 w-4" aria-hidden="true" />
                          )}
                          ส่วนที่ {n}/{parts.length}
                        </button>
                        <span className="text-sm text-gray-400">
                          {p.patients.toLocaleString('en-US')} คน · {p.pages.toLocaleString('en-US')} รูป
                          {ready.estimatedBytes != null && ` · ประมาณ ${humanSize(ready.estimatedBytes * share)}`}
                        </span>
                        {done && (
                          <span className="inline-flex items-center gap-1 text-sm text-green-400">
                            <CircleCheck className="h-4 w-4" aria-hidden="true" />
                            เริ่มแล้ว
                          </span>
                        )}
                      </li>
                    )
                  })}
                </ul>
                </>
              ) : (
                <button
                  onClick={() => void start()}
                  disabled={busy || ready.busy === true || (needsConfirm && !confirmed)}
                  className="mt-4 inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 disabled:opacity-50"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  ดาวน์โหลด ZIP
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <CheckButton onClick={server.check} checking={server.checking} />
      )}

      <div aria-live="polite">
        {error && (
          <p className="mt-4 inline-flex items-start gap-2 text-red-400">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
        {started && !error && (
          <div className="mt-4 max-w-xl rounded-lg bg-gray-800 p-4">
            <p className="inline-flex items-center gap-2 font-medium text-green-400">
              <CircleCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              เริ่มดาวน์โหลดแล้ว
            </p>
            <p className="mt-2 text-sm text-gray-400">
              ดูความคืบหน้าในตัวจัดการดาวน์โหลดของเบราว์เซอร์ และเปิดหน้านี้ไว้จนกว่าจะเสร็จ · สรุปผลและรายการไฟล์ที่หายจากเครื่องสาขาอยู่ในไฟล์
              _summary.txt ท้าย ZIP
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

type ExportKey = 'df' | 'courses' | 'opd'

const EXPORTS: { key: ExportKey; title: string; description: ReactNode; icon: LucideIcon }[] = [
  {
    key: 'df',
    title: 'Export DF',
    description: 'รายการ DF ของแพทย์ ตามช่วงวันที่ พร้อมรายการและสาขา',
    icon: Stethoscope,
  },
  {
    key: 'courses',
    title: 'Export คอร์สคงเหลือ',
    description: 'คอร์สที่ลูกค้ายังใช้งานอยู่ แยกตามสาขา พร้อมจำนวนครั้งที่เหลือ วันหมดอายุ และ Point คงเหลือ',
    icon: Ticket,
  },
  {
    key: 'opd',
    title: 'Export รูป OPD',
    description: 'รูปเอกสาร OPD เป็นไฟล์ ZIP แยกโฟลเดอร์ตาม HN และประเภทเอกสาร (ไม่ใช่ Excel)',
    icon: Images,
  },
]

/** Export data — the list of reports that can be downloaded as Excel; picking one opens its form. */
export function ExportData() {
  const [selected, setSelected] = useState<ExportKey | null>(null)

  if (selected === 'df') return <ExportDf onBack={() => setSelected(null)} />
  if (selected === 'courses') return <ExportCourses onBack={() => setSelected(null)} />
  if (selected === 'opd') return <ExportOpdImages onBack={() => setSelected(null)} />

  return (
    <div className="p-4">
      <PageHeader
        icon={FileSpreadsheet}
        title="Export data"
        description="เลือกรายงานหรือข้อมูลที่ต้องการดาวน์โหลด"
      />
      {/* Cards are at least 24rem wide, so Thai descriptions are not squeezed into short lines. */}
      <ul className="grid max-w-4xl gap-4 [grid-template-columns:repeat(auto-fill,minmax(24rem,1fr))]">
        {EXPORTS.map(({ key, title, description, icon: Icon }) => (
          <li key={key}>
            <button
              onClick={() => setSelected(key)}
              className="group flex h-full w-full items-start gap-4 rounded-xl border border-gray-700 bg-gray-800 p-4 text-left transition duration-200 hover:border-blue-500/60 hover:bg-gray-700/60"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-500/15 text-blue-400 ring-1 ring-inset ring-blue-400/20">
                <Icon className="h-6 w-6" aria-hidden="true" />
              </span>
              <span>
                <span className="block text-lg font-semibold text-white">{title}</span>
                <span className="mt-1 block text-sm text-gray-400">{description}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
