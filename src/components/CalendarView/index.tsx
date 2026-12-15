'use client'
import {
  Drawer,
  useConfig,
  useDocumentDrawer,
  useDrawerSlug,
  useModal,
  useTranslation,
} from '@payloadcms/ui'
import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { PluginT } from '../../translations/index.js'
import type {
  ExternalBusyInterval,
  ReservationCalendarConfig,
  ReservationCalendarViewMode,
} from '../../types.js'
import type { SlotInfo } from '../../utilities/computeSlotStates.js'
import type { CalendarReservation, ResourceOption } from '../shared/types.js'

import { safeLocale } from '../../utilities/adminLocale.js'
import {
  dayKeySequence,
  displayDateForDayKey,
  gridInstant,
  instantAtHour,
  monthGridStartDayKey,
  startOfWeekDayKey,
} from '../../utilities/calendarGrid.js'
import {
  CALENDAR_VIEW_MODES,
  initialCalendarView,
  resolveActiveView,
  visibleCalendarViews,
  weekdayLabels,
} from '../../utilities/calendarViews.js'
import { classMap } from '../../utilities/classMap.js'
import { computeSlotStates } from '../../utilities/computeSlotStates.js'
import { externalPillLabel } from '../../utilities/externalPillLabel.js'
import { reservationMatchesResource, sameId } from '../../utilities/reservationResourceFilter.js'
import {
  addDaysToDayKey,
  getDayKeyInTimezone,
  getHourInTimezone,
} from '../../utilities/timezoneUtils.js'
import { useTenantFilter } from '../../utilities/useTenantFilter.js'
import { useIsMobile } from '../hooks/useIsMobile.js'
import { useReservationMutations } from '../hooks/useReservationMutations.js'
import { useReservationStatusMachine } from '../hooks/useReservationStatusMachine.js'
import '../primitives/EventPill/EventPill.css'
import { EventPill } from '../primitives/EventPill/index.js'
import { ReservationDetailProvider } from '../ReservationDetail/context.js'
import { formatCustomerName } from '../ReservationDetail/formatters.js'
import { ReservationDetail } from '../ReservationDetail/index.js'
import './CalendarView.css'
import { LaneTimelineView } from './LaneTimelineView.js'
import { useResourceAvailability } from './useResourceAvailability.js'

const eventPillStyles = classMap('reserve-event-pill')

const styles = classMap('reserve-calendar')

type ViewMode = ReservationCalendarViewMode

// Safe ceiling for list fetches; when totalDocs exceeds this we surface a
// "showing N of M" notice rather than silently truncating (review D9).
const MAX_LIST_LIMIT = 2000

// Default visible-hour window for the week/day/lane grids; the actual window
// expands to include any booking outside it so nothing is hidden (review D8).
const DEFAULT_HOUR_START = 7
const DEFAULT_HOUR_END = 20

/**
 * Visible-hour window covering `reservations` (in `timeZone`), never narrower
 * than the default business window. Every booking's start hour gets a row, so a
 * booking outside 7–20 is shown rather than silently dropped, and all three
 * time views share one window.
 */
function computeHourWindow(
  reservations: CalendarReservation[],
  timeZone: string,
): { endHour: number; startHour: number } {
  let startHour = DEFAULT_HOUR_START
  let endHour = DEFAULT_HOUR_END
  for (const r of reservations) {
    if (!r.startTime) {continue}
    const sh = getHourInTimezone(new Date(r.startTime), timeZone)
    startHour = Math.min(startHour, sh)
    endHour = Math.max(endHour, sh + 1)
    if (r.endTime) {
      // round the ending hour up so a slot that ends mid-hour still has a row
      endHour = Math.max(endHour, getHourInTimezone(new Date(r.endTime), timeZone) + 1)
    }
  }
  return { endHour: Math.min(endHour, 24), startHour: Math.max(startHour, 0) }
}

export type CalendarViewProps = {
  /** True when `components.reservationDetail` is `false` — restores v3.1.1 behaviour. */
  detailDisabled?: boolean
  /**
   * A pre-rendered reservation-detail element, supplied by CalendarViewServer when
   * `components.reservationDetail` names a consumer component. When absent, the
   * plugin's own ReservationDetail renders instead; when
   * `components.reservationDetail` is `false`, CalendarViewServer passes
   * `detailDisabled` and clicks go straight to the document drawer.
   */
  detailSlot?: React.ReactNode
}

export const CalendarView: React.FC<CalendarViewProps> = ({ detailDisabled, detailSlot }) => {
  const { config } = useConfig()
  const { i18n, t: _t } = useTranslation()
  const t = _t as PluginT
  // Every date/time string below formats with the ADMIN language, never the
  // runtime default: this component is server-rendered, and Node's locale is
  // not the browser's — an empty-locale `toLocale*` call produced a hydration
  // mismatch for any non-en-US browser. `i18n.language` is the same on both sides.
  const locale = safeLocale(i18n.language)

  const slugs = config.admin?.custom?.reservationSlugs
  const reservationSlug = slugs?.reservations ?? 'reservations'
  const apiUrl = `${config.serverURL ?? ''}${config.routes.api}/${reservationSlug}`
  const apiBase = `${config.serverURL ?? ''}${config.routes.api}`
  const resourceSlug = slugs?.resources ?? 'resources'
  const reservationTenantParams = useTenantFilter(reservationSlug)
  const resourceTenantParams = useTenantFilter(resourceSlug)
  const { cancel: cancelReservation, transition: transitionReservation } = useReservationMutations()

  // Day-boundary rendering uses the business timezone. In multiTenant mode that's
  // the SELECTED tenant's zone, resolved server-side from the tenant cookie (the
  // client can't map tenant→zone itself). Until that resolves — and for plain
  // installs — fall back to the static global zone baked into admin config.
  const staticReservationTimezone =
    ((config.admin?.custom as Record<string, unknown> | undefined)?.reservationTimezone as
      | string
      | undefined) ?? 'UTC'
  const [effectiveTimezone, setEffectiveTimezone] = useState<null | string>(null)
  const reservationTimezone = effectiveTimezone ?? staticReservationTimezone

  const tenantKey = JSON.stringify(reservationTenantParams)
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/reserve/effective-timezone`, {
          credentials: 'same-origin',
        })
        if (!res.ok) {
          return
        }
        const json = await res.json()
        if (!cancelled && typeof json?.timeZone === 'string') {
          setEffectiveTimezone(json.timeZone)
        }
      } catch {
        // keep the static fallback
      }
    })()
    return () => {
      cancelled = true
    }
     
  }, [apiBase, tenantKey])

  const statusMachine = config.admin?.custom?.reservationStatusMachine as
    | {
        blockingStatuses?: string[]
        defaultStatus?: string
        statuses?: string[]
        terminalStatuses?: string[]
        transitions?: Record<string, string[]>
      }
    | undefined

  // The initial/pending status (what "pending" view shows)
  const defaultStatus = statusMachine?.defaultStatus ?? 'pending'

  // `hiddenViews` hides the TAB only — it never touches a status. `defaultStatus`
  // above IS the pending status; don't conflate the two when editing this block.
  const calendarConfig = config.admin?.custom?.reservationCalendar as
    | ReservationCalendarConfig
    | undefined
  const hiddenViews = calendarConfig?.hiddenViews
  const visibleViews = visibleCalendarViews([...CALENDAR_VIEW_MODES], hiddenViews)
  const weekStartsOn = calendarConfig?.weekStartsOn ?? 0
  const { isMobile, viewportKnown } = useIsMobile()

  // Labels, colours, and confirm/cancel targets, all derived from the resolved
  // status machine — shared with every other status-aware admin component.
  const {
    cancelStatus,
    confirmStatus,
    labels: STATUS_LABELS,
    presentation: STATUS_PRESENTATION,
    statuses: allStatuses,
  } = useReservationStatusMachine()

  const [currentDate, setCurrentDate] = useState(() => new Date())
  // The viewport is unknown on the first render of a hard load (WindowInfoProvider
  // measures in an effect), so that render falls back to the desktop default — server
  // render and first hydration render both see `viewportKnown === false`, so hydration
  // still matches. On a client-side navigation the viewport is already known, so this
  // reads it immediately and skips the wasted initial desktop-view fetch. The effect
  // below applies `mobileDefaultView` exactly once as the hard-load fallback, and only
  // if the user hasn't already picked a tab in the meantime.
  const [viewModeRaw, setViewMode] = useState<ViewMode>(() =>
    initialCalendarView({
      defaultView: calendarConfig?.defaultView,
      isMobile: viewportKnown && isMobile,
      mobileDefaultView: calendarConfig?.mobileDefaultView,
      visible: visibleViews,
    }),
  )
  const userPickedView = useRef(false)
  const mobileDefaultApplied = useRef(false)
  useEffect(() => {
    if (!viewportKnown || mobileDefaultApplied.current) {
      return
    }
    mobileDefaultApplied.current = true
    if (isMobile && !userPickedView.current) {
      setViewMode(
        initialCalendarView({
          defaultView: calendarConfig?.defaultView,
          isMobile: true,
          mobileDefaultView: calendarConfig?.mobileDefaultView,
          visible: visibleViews,
        }),
      )
    }
  }, [
    calendarConfig?.defaultView,
    calendarConfig?.mobileDefaultView,
    isMobile,
    viewportKnown,
    visibleViews,
  ])
  const viewMode = resolveActiveView(viewModeRaw, visibleViews)

  const viewToggleRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!isMobile) {
      return
    }
    const active = viewToggleRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')
    // jsdom has no scrollIntoView; real browsers do.
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [isMobile, viewMode])
  const [reservations, setReservations] = useState<CalendarReservation[]>([])
  const [loading, setLoading] = useState(true)
  // { shown, total } when a fetch hit its cap, else null — drives a non-silent notice (D9)
  const [truncation, setTruncation] = useState<{ shown: number; total: number } | null>(null)
  // Monotonic request counters so a slow earlier fetch can't overwrite a newer one (D5)
  const reservationsSeq = useRef(0)
  const pendingSeq = useRef(0)
  const pendingCountSeq = useRef(0)
  const [drawerDocId, setDrawerDocId] = useState<null | string>(null)
  const [initialData, setInitialData] = useState<Record<string, unknown> | undefined>(undefined)
  const [detailId, setDetailId] = useState<null | string>(null)

  // Resource filter state
  const [resources, setResources] = useState<ResourceOption[]>([])
  const [selectedResourceId, setSelectedResourceId] = useState<string>('')

  // Pending tab state
  const [pendingReservations, setPendingReservations] = useState<CalendarReservation[]>([])
  const [pendingCount, setPendingCount] = useState(0)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [confirmingIds, setConfirmingIds] = useState<Set<string>>(() => new Set())
  const [actionFeedback, setActionFeedback] = useState<{
    message: string
    type: 'error' | 'success'
  } | null>(null)

  const [DocumentDrawer, , { openDrawer }] = useDocumentDrawer({
    id: drawerDocId ?? undefined,
    collectionSlug: reservationSlug,
  })

  // The drawer's modal slug embeds `drawerDocId`, so `openDrawer()` cannot run in
  // the click handler — it would target the previously-opened document. It has to
  // wait for the render that carries the new id. `openRequest` is what schedules
  // that render: bumping a counter always produces a new value, whereas setting
  // `drawerDocId`/`initialData` to what they already hold makes React bail out of
  // the re-render entirely, silently swallowing the click (reopening the document
  // you just closed, or "Create New" on a calendar where nothing has been opened).
  const [openRequest, setOpenRequest] = useState(0)

  const requestDrawer = useCallback((id: null | string, data?: Record<string, unknown>) => {
    setDrawerDocId(id)
    setInitialData(data)
    setOpenRequest((n) => n + 1)
  }, [])

  useEffect(() => {
    if (openRequest === 0) {
      return
    }
    openDrawer()
    // Deliberately keyed on `openRequest` alone. `openDrawer`'s identity also tracks
    // the modal context value, and re-firing on that would reopen a closed drawer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest])

  const detailDrawerSlug = useDrawerSlug('reservation-detail')
  const { closeModal, isModalOpen, openModal } = useModal()
  const detailModalOpen = isModalOpen(detailDrawerSlug)

  // The detailId/detailModalOpen/detailWasOpen mechanism below (through the
  // detailWasOpen effect and the sameId-based doc lookup further down) is
  // covered directly on this component in dev/components/CalendarView.spec.tsx
  // (open/close/reopen, the closeModal guard, and the doc-goes-null-while-open
  // case) — no separate harness to keep in sync.
  useEffect(() => {
    if (detailId) {
      openModal(detailDrawerSlug)
    } else if (detailModalOpen) {
      // Guarded on the modal actually being open: without this, closing (and
      // mount, where nothing is open yet) called closeModal() anyway, which
      // still builds a new modalState object and re-renders every useModal()
      // consumer in the admin panel for no reason.
      closeModal(detailDrawerSlug)
    }
    // Keyed on detailId and the slug alone, NOT on openModal/closeModal or
    // detailModalOpen. For @faceless-ui/modal@3.0.0, openModal/closeModal are
    // useCallback(..., []) and permanently stable, so they aren't the hazard —
    // the hazard is detailModalOpen: it flips to false the instant the user
    // closes the drawer via its own close affordance (see the detailWasOpen
    // effect below), and if this effect depended on it, that flip would
    // re-run it while detailId is still set and call openModal() again,
    // reopening the drawer the user just closed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailId, detailDrawerSlug])

  const detailWasOpen = useRef(false)

  useEffect(() => {
    if (detailModalOpen) {
      detailWasOpen.current = true
      return
    }
    // Only clear once the modal has actually been open. This effect is keyed on
    // `detailModalOpen` alone, so it only re-runs when that value actually changes —
    // it cannot fire on the render between `setDetailId(id)` and `openModal(...)`,
    // because `detailModalOpen` is still `false` there, same as before. The guard
    // is not defending against that; it's defending against a future where
    // `detailId` gets a non-null initializer (e.g. deep-linking a `?reservation=`
    // query param on mount) — without it, the mount render (modal still closed)
    // would immediately call `setDetailId(null)` and cancel the open before
    // `openModal()` ever ran.
    if (detailWasOpen.current) {
      detailWasOpen.current = false
      setDetailId(null)
    }
  }, [detailModalOpen])

  // Fetch active resources for filter dropdown
  useEffect(() => {
    const fetchResources = async () => {
      try {
        const params = new URLSearchParams({
          depth: '0',
          limit: '100',
          sort: 'name',
          'where[active][equals]': 'true',
          ...resourceTenantParams,
        })
        const url = `${config.serverURL ?? ''}${config.routes.api}/${resourceSlug}?${params}`
        const response = await fetch(url)
        const result = await response.json()
        const docs: Array<{ id: string; name?: string }> = result.docs ?? []
        setResources(docs.map((d) => ({ id: d.id, name: d.name ?? '' })))
        // Single-resource installs have no resource filter (it renders only for 2+),
        // so nothing could ever select the resource and the week/day availability
        // shading (off-shift / full / time-off / external) never loaded. Auto-select
        // the sole resource; with 2+ the user chooses via the filter as before.
        if (docs.length === 1) {
          setSelectedResourceId((prev) => prev || String(docs[0].id))
        }
      } catch {
        setResources([])
      }
    }
    void fetchResources()
  }, [config.routes.api, config.serverURL, resourceSlug, resourceTenantParams])

  // Split in two on purpose: the span is derived as strings first so that a
  // `currentDate` change INSIDE the current span (the mobile week's day chips
  // and month day cells set `currentDate` to select a day) yields the same
  // `startKey`/`dayCount` and therefore the same Date objects — no refetch.
  const { dayCount, startKey } = useMemo(() => {
    const currentKey = getDayKeyInTimezone(currentDate, reservationTimezone)
    if (viewMode === 'month') {
      // The grid always renders 42 cells (6 weeks); fetch the same span so
      // trailing weeks aren't silently empty (review D1).
      return { dayCount: 42, startKey: monthGridStartDayKey(currentKey, weekStartsOn) }
    }
    if (viewMode === 'week') {
      return { dayCount: 7, startKey: startOfWeekDayKey(currentKey, weekStartsOn) }
    }
    return { dayCount: 1, startKey: currentKey }
  }, [currentDate, reservationTimezone, viewMode, weekStartsOn])

  const { rangeEnd, rangeStart } = useMemo(
    () => ({
      rangeEnd: instantAtHour(addDaysToDayKey(startKey, dayCount), 0, reservationTimezone),
      rangeStart: instantAtHour(startKey, 0, reservationTimezone),
    }),
    [dayCount, reservationTimezone, startKey],
  )

  // Availability data for the selected resource (null when no resource selected — grid unshaded)
  const { data: availability } = useResourceAvailability(
    apiBase,
    selectedResourceId || undefined,
    rangeStart,
    rangeEnd,
  )

  const fetchReservations = useCallback(async () => {
    const seq = ++reservationsSeq.current
    setLoading(true)
    try {
      const params = new URLSearchParams({
        depth: '1',
        limit: String(MAX_LIST_LIMIT),
        sort: 'startTime',
        'where[startTime][greater_than_equal]': rangeStart.toISOString(),
        // rangeEnd is exclusive (midnight starting the day after the last
        // rendered day), so the bound must be too — a reservation starting
        // exactly at that midnight belongs to the next span, not this one.
        'where[startTime][less_than]': rangeEnd.toISOString(),
        ...reservationTenantParams,
      })
      const response = await fetch(`${apiUrl}?${params}`)
      const result = await response.json()
      if (seq !== reservationsSeq.current) {return} // a newer fetch superseded this one
      const docs = result.docs ?? []
      setReservations(docs)
      const total = result.totalDocs ?? docs.length
      setTruncation(total > docs.length ? { shown: docs.length, total } : null)
    } catch {
      if (seq !== reservationsSeq.current) {return}
      setReservations([])
    }
    if (seq === reservationsSeq.current) {setLoading(false)}
  }, [rangeStart, rangeEnd, apiUrl, reservationTenantParams])

  useEffect(() => {
    void fetchReservations()
  }, [fetchReservations])

  // Fetch pending count (always, for badge) — uses defaultStatus from config
  const fetchPendingCount = useCallback(async () => {
    try {
      // limit:1 + depth:0 returns totalDocs (the full count) without downloading
      // every pending doc — limit:0 in Payload means "no limit" (review D9).
      const params = new URLSearchParams({
        depth: '0',
        limit: '1',
        'where[status][equals]': defaultStatus,
        // Same rule as the resource filter on the pending list (top-level or any item),
        // so the badge is right before that list has loaded
        ...(selectedResourceId
          ? {
              'where[or][0][resource][equals]': selectedResourceId,
              'where[or][1][items.resource][equals]': selectedResourceId,
            }
          : {}),
        ...reservationTenantParams,
      })
      const seq = ++pendingCountSeq.current
      const response = await fetch(`${apiUrl}?${params}`)
      const result = await response.json()
      if (seq !== pendingCountSeq.current) {return} // a newer count (e.g. after the resource auto-select) superseded this one
      setPendingCount(result.totalDocs ?? 0)
    } catch {
      // silently ignore
    }
  }, [apiUrl, defaultStatus, reservationTenantParams, selectedResourceId])

  useEffect(() => {
    void fetchPendingCount()
  }, [fetchPendingCount])

  // Fetch pending reservations when tab is active — uses defaultStatus from config
  const fetchPendingReservations = useCallback(async () => {
    const seq = ++pendingSeq.current
    try {
      const params = new URLSearchParams({
        depth: '1',
        limit: String(MAX_LIST_LIMIT),
        sort: 'startTime',
        'where[status][equals]': defaultStatus,
        ...reservationTenantParams,
      })
      const response = await fetch(`${apiUrl}?${params}`)
      const result = await response.json()
      if (seq !== pendingSeq.current) {return}
      setPendingReservations(result.docs ?? [])
    } catch {
      if (seq !== pendingSeq.current) {return}
      setPendingReservations([])
    }
  }, [apiUrl, defaultStatus, reservationTenantParams])

  useEffect(() => {
    if (viewMode === 'pending') {
      void fetchPendingReservations()
    }
  }, [viewMode, fetchPendingReservations])

  // The drawer holds an id, not a document: the doc is resolved live from the
  // arrays the calendar already fetched, so a mutation + refetch updates the
  // drawer with no second cache to keep in sync.
  //
  // sameId, not ===, and deliberately not simplifiable back. Today the two are
  // indistinguishable: detailId is only ever set from the `id` of a reservation
  // in one of these very arrays, so both operands are the same value of the same
  // type and no test can tell the two comparisons apart. It stops being a
  // no-op the moment an id reaches this lookup from anywhere else — a
  // `?reservation=123` deep link hands you the STRING "123" while a Postgres
  // row's id is the NUMBER 123, at which point === matches nothing and the
  // drawer silently never opens. That is the failure this file's own
  // reservationResourceFilter comment records ("filtered out EVERY reservation
  // on Postgres installs"). sameId's number/string behaviour is covered in
  // dev/reservationResourceFilter.int.spec.ts.
  const detailDoc = useMemo(
    () =>
      detailId
        ? (reservations.find((r) => sameId(r.id, detailId)) ??
          pendingReservations.find((r) => sameId(r.id, detailId)) ??
          null)
        : null,
    [detailId, pendingReservations, reservations],
  )

  const closeDetail = useCallback(() => setDetailId(null), [])

  const refreshDetail = useCallback(() => {
    void fetchReservations()
    void fetchPendingReservations()
    void fetchPendingCount()
  }, [fetchPendingCount, fetchPendingReservations, fetchReservations])

  const detailContextValue = useMemo(
    () => ({ close: closeDetail, doc: detailDoc, refresh: refreshDetail }),
    [closeDetail, detailDoc, refreshDetail],
  )

  // Memoized so the Drawer's `Header` prop is referentially stable across
  // renders that don't touch its inputs — a fresh element every render would
  // defeat Payload's own memoization inside `Drawer`. Supplying `Header`
  // replaces Payload's whole header, visible close button included, so this
  // carries its own; it acts on the modal directly, exactly like Payload's
  // did — the detailWasOpen effect mirrors the close back into detailId.
  const detailDrawerHeader = useMemo(
    () => (
      <div className={styles.detailDrawerHeader}>
        <h2 className={styles.detailDrawerTitle}>{t('reservation:detailTitle')}</h2>
        <button
          // Payload core key, outside the plugin's typed `t` — read via the untyped hook result.
          aria-label={_t('general:close')}
          className={styles.detailDrawerClose}
          onClick={() => closeModal(detailDrawerSlug)}
          type="button"
        >
          <svg
            aria-hidden="true"
            fill="none"
            height={16}
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth={2}
            viewBox="0 0 24 24"
            width={16}
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
    ),
    [_t, closeModal, detailDrawerSlug, t],
  )

  // Client-side resource filtering. Delegated to a pure, unit-tested helper:
  // ids MUST be compared string-normalized — Postgres serves numeric ids over
  // REST while the filter/auto-select value is a string, and strict `===` on
  // the raw values filtered out EVERY reservation on Postgres installs.
  const matchesResourceFilter = useCallback(
    (r: CalendarReservation): boolean => reservationMatchesResource(r, selectedResourceId),
    [selectedResourceId],
  )

  const filteredReservations = useMemo(
    () => reservations.filter(matchesResourceFilter),
    [reservations, matchesResourceFilter],
  )

  const filteredPendingReservations = useMemo(
    () => pendingReservations.filter(matchesResourceFilter),
    [pendingReservations, matchesResourceFilter],
  )

  // Clear selection when leaving pending view or changing resource filter
  useEffect(() => {
    if (viewMode !== 'pending') {
      setSelectedIds(new Set())
      setActionFeedback(null)
    }
  }, [viewMode])

  useEffect(() => {
    setSelectedIds(new Set())
  }, [selectedResourceId])

  // Auto-clear feedback toast
  useEffect(() => {
    if (!actionFeedback) {return}
    const timer = setTimeout(() => setActionFeedback(null), 4000)
    return () => clearTimeout(timer)
  }, [actionFeedback])

  // Uses confirmStatus derived from config transitions
  const handleQuickConfirm = useCallback(
    async (id: string) => {
      setConfirmingIds((prev) => new Set(prev).add(id))
      const result = await transitionReservation(id, confirmStatus)
      setConfirmingIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      setActionFeedback({
        type: result.ok ? 'success' : 'error',
        // The server's own message on failure — a notice-period rejection used to
        // render as the generic pendingConfirmError string.
        message: result.ok ? t('reservation:pendingConfirmSuccess') : result.message,
      })
      if (result.ok) {
        setSelectedIds((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
        void fetchPendingReservations()
        void fetchPendingCount()
      }
    },
    [transitionReservation, fetchPendingReservations, fetchPendingCount, t, confirmStatus],
  )

  // Uses cancelStatus derived from config transitions
  const handleQuickCancel = useCallback(
    async (id: string) => {
      setConfirmingIds((prev) => new Set(prev).add(id))
      const result = await cancelReservation(id, cancelStatus)
      setConfirmingIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      setActionFeedback({
        type: result.ok ? 'success' : 'error',
        // The server's own message on failure — a notice-period rejection used to
        // render as the generic pendingCancelError string.
        message: result.ok ? t('reservation:pendingCancelSuccess') : result.message,
      })
      if (result.ok) {
        setSelectedIds((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
        void fetchPendingReservations()
        void fetchPendingCount()
      }
    },
    [cancelReservation, fetchPendingReservations, fetchPendingCount, t, cancelStatus],
  )

  const confirmSelected = useCallback(async () => {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) {return}

    setConfirmingIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) {next.add(id)}
      return next
    })

    const results = await Promise.allSettled(
      ids.map((id) => transitionReservation(id, confirmStatus).then((r) => r.ok)),
    )

    setConfirmingIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) {next.delete(id)}
      return next
    })

    const succeeded = results.filter(
      (r) => r.status === 'fulfilled' && r.value,
    ).length
    const failed = ids.length - succeeded

    if (failed === 0) {
      setActionFeedback({
        type: 'success',
        message: `${succeeded} ${t('reservation:pendingConfirmSuccess').toLowerCase()}`,
      })
    } else {
      setActionFeedback({
        type: failed === ids.length ? 'error' : 'success',
        message: t('reservation:pendingBulkConfirmSuccess')
          .replace('{{succeeded}}', String(succeeded))
          .replace('{{failed}}', String(failed)),
      })
    }

    setSelectedIds(new Set())
    void fetchPendingReservations()
    void fetchPendingCount()
  }, [
    selectedIds,
    transitionReservation,
    fetchPendingReservations,
    fetchPendingCount,
    t,
    confirmStatus,
  ])

  const openDetail = useCallback(
    (id: string) => {
      if (detailDisabled) {
        requestDrawer(id)
        return
      }
      setDetailId(id)
    },
    [detailDisabled, requestDrawer],
  )

  // Edit swaps: close the detail, then open the existing document drawer.
  const handleDetailEdit = useCallback(
    (id: string) => {
      setDetailId(null)
      requestDrawer(id)
    },
    [requestDrawer],
  )

  const handleCreateNew = useCallback(() => {
    requestDrawer(null)
  }, [requestDrawer])

  const handleDateClick = useCallback(
    (date: Date) => {
      requestDrawer(null, { startTime: date.toISOString() })
    },
    [requestDrawer],
  )

  // Click-to-book: open new-reservation drawer pre-filled with startTime + optional resource
  const handleSlotClick = useCallback(
    (startIso: string) => {
      requestDrawer(null, {
        ...(selectedResourceId ? { resource: selectedResourceId } : {}),
        startTime: startIso,
      })
    },
    [requestDrawer, selectedResourceId],
  )

  // Lane-specific book: pre-fills both the specific resource and startTime
  const handleLaneBook = useCallback(
    (resourceId: string, startIso: string) => {
      requestDrawer(null, { resource: resourceId, startTime: startIso })
    },
    [requestDrawer],
  )

  const navigate = useCallback(
    (direction: -1 | 1) => {
      setCurrentDate((prev) => {
        const next = new Date(prev)
        if (viewMode === 'month') {
          // Clamp the day-of-month first: a bare `setMonth` from the 31st rolls
          // over (Jan 31 → "Feb 31" → Mar 3) and skips a month. On mobile the
          // day-of-month is also the selected day, so the overshoot was visible.
          const day = next.getDate()
          next.setDate(1)
          next.setMonth(next.getMonth() + direction)
          const daysInTarget = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()
          next.setDate(Math.min(day, daysInTarget))
        } else if (viewMode === 'week') {
          next.setDate(next.getDate() + 7 * direction)
        } else {
          // day, lanes: step one day at a time
          next.setDate(next.getDate() + direction)
        }
        return next
      })
    },
    [viewMode],
  )

  const goToToday = useCallback(() => setCurrentDate(new Date()), [])

  const getResName = (field: { name?: string } | string | undefined): string => {
    if (!field) {return ''}
    if (typeof field === 'string') {return ''}
    return field.name ?? ''
  }

  // Guest bookings have no customer: fall back to the guest, like the detail drawer
  const getCustomerName = (r: CalendarReservation): string => formatCustomerName(r, '')

  const getEventLabel = (r: CalendarReservation, compact: boolean) => {
    const time = new Date(r.startTime).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: reservationTimezone,
    })
    const serviceName = getResName(r.service)
    if (compact) {
      return `${time} ${serviceName}`.trim()
    }
    const customerName = getCustomerName(r)
    const parts = [time, serviceName, customerName].filter(Boolean)
    return parts.join(' - ')
  }

  // Returns all resource names for a reservation — from items array if present, otherwise top-level resource
  const getResourceNames = (r: CalendarReservation): string[] => {
    if (r.items && r.items.length > 0) {
      const names = r.items
        .map((item) => getResName(item.resource))
        .filter((name) => name.length > 0)
      if (names.length > 0) {return names}
    }
    const single = getResName(r.resource)
    return single ? [single] : []
  }

  const getEventTooltip = (r: CalendarReservation): string => {
    const serviceName = getResName(r.service) || t('reservation:calendarUnknownService')
    const startStr = new Date(r.startTime).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: reservationTimezone,
    })
    const endStr = r.endTime
      ? new Date(r.endTime).toLocaleTimeString(locale, {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: reservationTimezone,
        })
      : '?'
    const customerName = getCustomerName(r) || t('reservation:calendarUnknownCustomer')
    const resourceNames = getResourceNames(r)
    const resourceStr =
      resourceNames.length > 0
        ? resourceNames.join(', ')
        : t('reservation:calendarUnknownResource')
    const status = STATUS_LABELS[r.status] ?? r.status
    return [
      serviceName,
      `${startStr} - ${endStr}`,
      `${t('reservation:tooltipCustomer')} ${customerName}`,
      `${t('reservation:tooltipResource')} ${resourceStr}`,
      `${t('reservation:tooltipStatus')} ${status}`,
    ].join('\n')
  }

  const renderEventItem = (r: CalendarReservation, compact: boolean) => {
    const hasItems = Array.isArray(r.items) && r.items.length > 0
    return (
      <EventPill
        compact={compact}
        key={r.id}
        label={getEventLabel(r, compact)}
        onSelect={openDetail}
        presentation={STATUS_PRESENTATION[r.status]}
        reservation={r}
        tooltip={getEventTooltip(r)}
      >
        {hasItems && (
          <div className={styles.itemBadges}>
            {r.items!.map((it, i) => {
              const name = typeof it.resource === 'object' ? it.resource?.name : it.resource
              return (
                <span className={styles.itemBadge} key={i}>
                  {String(name ?? '')}
                </span>
              )
            })}
          </div>
        )}
      </EventPill>
    )
  }

  // Dynamic legend: iterates all statuses from the status machine config
  const renderStatusLegend = () => {
    const statuses = allStatuses
    return (
      <div className={styles.statusLegend}>
        {statuses.map((key) => (
          <div className={styles.legendItem} key={key}>
            <span
              className={styles.legendDot}
              style={{ background: STATUS_PRESENTATION[key]?.background }}
            />
            {STATUS_LABELS[key] ?? key}
          </div>
        ))}
      </div>
    )
  }

  const renderCurrentTimeLine = (cellDayKey: string, cellHour: number) => {
    const now = new Date()
    if (
      getDayKeyInTimezone(now, reservationTimezone) !== cellDayKey ||
      getHourInTimezone(now, reservationTimezone) !== cellHour
    ) {
      return null
    }
    const topPercent = (now.getMinutes() / 60) * 100
    return <div className={styles.currentTimeLine} style={{ top: `${topPercent}%` }} />
  }

  // External busy intervals (calendar sync etc.) overlapping this day —
  // display-only pills; enforcement already lives in checkAvailability. End
  // is exclusive: subtract 1ms so an interval ending at midnight doesn't
  // claim the next day.
  const externalOverlapsDay = (ev: ExternalBusyInterval, dayKey: string): boolean => {
    const startKey = getDayKeyInTimezone(new Date(ev.start), reservationTimezone)
    const endKey = getDayKeyInTimezone(
      new Date(new Date(ev.end).getTime() - 1),
      reservationTimezone,
    )
    return startKey <= dayKey && dayKey <= endKey
  }

  // Mobile month: the selected day's bookings, listed under the grid. Rows
  // carry the same tooltip the desktop pills do, so tests/e2e find them the
  // same way. External busy intervals are display-only, as in the grid.
  const renderDayList = (dayKey: string) => {
    const rows = filteredReservations
      .filter((r) => getDayKeyInTimezone(new Date(r.startTime), reservationTimezone) === dayKey)
      .sort((a, b) => a.startTime.localeCompare(b.startTime))
    const external = (availability?.external ?? []).filter((ev) => externalOverlapsDay(ev, dayKey))
    const title = displayDateForDayKey(dayKey, reservationTimezone).toLocaleDateString(locale, {
      day: 'numeric',
      month: 'short',
      timeZone: reservationTimezone,
      weekday: 'short',
    })
    return (
      <section aria-label={title} className={styles.dayList}>
        <div className={styles.dayListHeader}>
          <span>{title}</span>
          <button
            aria-label={t('reservation:calendarCreateNew')}
            className={styles.dayListAdd}
            onClick={() => handleDateClick(instantAtHour(dayKey, 9, reservationTimezone))}
            type="button"
          >
            +
          </button>
        </div>
        {rows.length === 0 && external.length === 0 && (
          <p className={styles.dayListEmpty}>{t('reservation:calendarNoBookingsDay')}</p>
        )}
        {rows.map((r) => {
          const time = new Date(r.startTime).toLocaleTimeString(locale, {
            hour: '2-digit',
            minute: '2-digit',
            timeZone: reservationTimezone,
          })
          const label = [getResName(r.service), getCustomerName(r)]
            .filter(Boolean)
            .join(' - ')
          const hasItems = Array.isArray(r.items) && r.items.length > 0
          return (
            <div
              className={styles.dayListRow}
              key={r.id}
              onClick={() => openDetail(r.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  openDetail(r.id)
                }
              }}
              role="button"
              tabIndex={0}
              title={getEventTooltip(r)}
            >
              <span className={styles.dayListTime}>{time}</span>
              <span
                className={styles.dot}
                style={{ background: STATUS_PRESENTATION[r.status]?.background }}
              />
              <span className={styles.dayListLabel}>{label}</span>
              {hasItems && (
                <span className={styles.itemBadges}>
                  {r.items!.map((it, i) => {
                    const name = typeof it.resource === 'object' ? it.resource?.name : it.resource
                    return (
                      <span className={styles.itemBadge} key={i}>
                        {String(name ?? '')}
                      </span>
                    )
                  })}
                </span>
              )}
            </div>
          )
        })}
        {external.map((ev, j) => (
          <div
            className={`${styles.dayListRow} ${styles.dayListRowExternal}`}
            key={`ext-${ev.start}-${j}`}
            title={ev.label ?? t('reservation:slotExternal')}
          >
            <span className={`${styles.dot} ${styles.dotExternal}`} />
            <span className={styles.dayListLabel}>
              {externalPillLabel(
                ev,
                dayKey,
                reservationTimezone,
                t('reservation:slotExternal'),
                locale,
              )}
            </span>
          </div>
        ))}
      </section>
    )
  }

  // One dot per booking on `dayKey` (up to three, status-coloured, then "+N"),
  // plus a grey dot when an external busy interval overlaps the day. Shared by
  // the mobile month cell and the mobile week's day-strip chip so the two views
  // can't drift. Returns the count too, for the caller's accessible label.
  const renderDayDots = (dayKey: string) => {
    const dayReservations = filteredReservations.filter(
      (r) => getDayKeyInTimezone(new Date(r.startTime), reservationTimezone) === dayKey,
    )
    const hasExternal = (availability?.external ?? []).some((ev) =>
      externalOverlapsDay(ev, dayKey),
    )
    const dots = dayReservations.slice(0, 3)
    const overflow = dayReservations.length - dots.length
    return {
      count: dayReservations.length,
      node: (
        <span className={styles.dotRow}>
          {dots.map((r) => (
            <span
              className={styles.dot}
              key={r.id}
              style={{ background: STATUS_PRESENTATION[r.status]?.background }}
            />
          ))}
          {hasExternal && <span className={`${styles.dot} ${styles.dotExternal}`} />}
          {overflow > 0 && <span className={styles.dotOverflow}>+{overflow}</span>}
        </span>
      ),
    }
  }

  const renderMonthView = () => {
    const currentKey = getDayKeyInTimezone(currentDate, reservationTimezone)
    const dayKeys = dayKeySequence(monthGridStartDayKey(currentKey, weekStartsOn), 42)

    const today = new Date()
    const todayStr = getDayKeyInTimezone(today, reservationTimezone)

    if (isMobile) {
      const selectedKey = currentKey
      return (
        <>
          <div className={styles.monthGrid}>
            {weekdayLabels(t, weekStartsOn).map((d) => (
              <div className={styles.dayHeader} key={d}>
                {d}
              </div>
            ))}
            {dayKeys.map((dayKey) => {
              const isToday = dayKey === todayStr
              const isOtherMonth = dayKey.slice(0, 7) !== currentKey.slice(0, 7)
              const isSelected = dayKey === selectedKey
              const { count, node: dayDots } = renderDayDots(dayKey)
              const display = displayDateForDayKey(dayKey, reservationTimezone)
              const fullDate = display.toLocaleDateString(locale, {
                day: 'numeric',
                month: 'long',
                timeZone: reservationTimezone,
                weekday: 'long',
              })
              // Status is conveyed by dot colour alone; append the count so a
              // screen reader hears it too (locale-neutral — no new translation key).
              const cellLabel = count > 0 ? `${fullDate} (${count})` : fullDate
              // Selecting sets `currentDate` (the one state everything derives
              // from); the range memo is keyed on the derived span, so this
              // does not refetch unless the tap lands in another month.
              return (
                <button
                  aria-current={isToday ? 'date' : undefined}
                  aria-label={cellLabel}
                  aria-pressed={isSelected}
                  className={`${styles.dayCell} ${styles.dayCellMobile} ${isOtherMonth ? styles.dayCellOtherMonth : ''} ${isToday ? styles.dayCellToday : ''} ${isSelected ? styles.dayCellSelected : ''}`}
                  key={dayKey}
                  onClick={() => setCurrentDate(display)}
                  type="button"
                >
                  <span className={styles.dayNumber}>{Number(dayKey.slice(8, 10))}</span>
                  {dayDots}
                </button>
              )
            })}
          </div>
          {renderDayList(selectedKey)}
        </>
      )
    }

    return (
      <div className={styles.monthGrid}>
        {weekdayLabels(t, weekStartsOn).map((d) => (
          <div className={styles.dayHeader} key={d}>
            {d}
          </div>
        ))}
        {dayKeys.map((dayKey, i) => {
          const isToday = dayKey === todayStr
          const isOtherMonth = dayKey.slice(0, 7) !== currentKey.slice(0, 7)
          const dayReservations = filteredReservations.filter((r) => {
            const rKey = getDayKeyInTimezone(new Date(r.startTime), reservationTimezone)
            return rKey === dayKey
          })

          const dayExternal = (availability?.external ?? []).filter((ev) =>
            externalOverlapsDay(ev, dayKey),
          )

          const clickDate = instantAtHour(dayKey, 9, reservationTimezone)

          return (
            <div
              className={`${styles.dayCell} ${isOtherMonth ? styles.dayCellOtherMonth : ''} ${isToday ? styles.dayCellToday : ''}`}
              key={i}
              onClick={() => handleDateClick(clickDate)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  handleDateClick(clickDate)
                }
              }}
              role="button"
              tabIndex={0}
            >
              <div className={styles.dayNumber}>{Number(dayKey.slice(8, 10))}</div>
              {dayReservations.map((r) => renderEventItem(r, true))}
              {dayExternal.map((ev, j) => (
                <div
                  className={`${eventPillStyles.eventItem} ${styles.eventItemExternal}`}
                  key={`ext-${ev.start}-${j}`}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                  title={ev.label ?? t('reservation:slotExternal')}
                >
                  {externalPillLabel(
                    ev,
                    dayKey,
                    reservationTimezone,
                    t('reservation:slotExternal'),
                    locale,
                  )}
                </div>
              ))}
            </div>
          )
        })}
      </div>
    )
  }

  // Mobile week: seven tappable day chips; the single day column below them is
  // the ordinary day view for `currentDate`, so slot shading, capacity badges
  // and the current-time line come for free.
  const renderDayStrip = () => {
    const currentKey = getDayKeyInTimezone(currentDate, reservationTimezone)
    const todayKey = getDayKeyInTimezone(new Date(), reservationTimezone)
    const keys = dayKeySequence(startOfWeekDayKey(currentKey, weekStartsOn), 7)
    // Left/Right move the selection (and focus) to the neighbouring chip so the
    // strip is keyboard-operable as one widget, not seven unrelated buttons.
    const onChipKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') {
        return
      }
      e.preventDefault()
      const nextIndex = index + (e.key === 'ArrowRight' ? 1 : -1)
      if (nextIndex < 0 || nextIndex >= keys.length) {
        return
      }
      setCurrentDate(displayDateForDayKey(keys[nextIndex], reservationTimezone))
      const sibling = e.currentTarget.parentElement?.children[nextIndex]
      if (sibling instanceof HTMLElement) {
        sibling.focus()
      }
    }
    return (
      <div aria-label={dateLabel} className={styles.dayStrip} role="group">
        {keys.map((dayKey, index) => {
          const display = displayDateForDayKey(dayKey, reservationTimezone)
          const isSelected = dayKey === currentKey
          const isToday = dayKey === todayKey
          const { count, node: dayDots } = renderDayDots(dayKey)
          const fullDate = display.toLocaleDateString(locale, {
            day: 'numeric',
            month: 'long',
            timeZone: reservationTimezone,
            weekday: 'long',
          })
          return (
            <button
              aria-current={isToday ? 'date' : undefined}
              aria-label={count > 0 ? `${fullDate} (${count})` : fullDate}
              aria-pressed={isSelected}
              className={`${styles.dayStripChip} ${isSelected ? styles.dayStripChipSelected : ''} ${isToday ? styles.dayStripChipToday : ''}`}
              key={dayKey}
              onClick={() => setCurrentDate(display)}
              onKeyDown={(e) => onChipKeyDown(e, index)}
              type="button"
            >
              <span className={styles.dayStripWeekday}>
                {display.toLocaleDateString(locale, {
                  timeZone: reservationTimezone,
                  weekday: 'short',
                })}
              </span>
              <span className={styles.dayStripDay}>{Number(dayKey.slice(8, 10))}</span>
              {dayDots}
            </button>
          )
        })}
      </div>
    )
  }

  const renderWeekView = () => {
    if (isMobile) {
      return (
        <>
          {renderDayStrip()}
          {renderDayView()}
        </>
      )
    }

    const currentKey = getDayKeyInTimezone(currentDate, reservationTimezone)
    const weekDayKeys = dayKeySequence(startOfWeekDayKey(currentKey, weekStartsOn), 7)

    // Visible-hour window derived from the week's bookings (review D8)
    const weekReservations = filteredReservations.filter((r) => {
      const k = getDayKeyInTimezone(new Date(r.startTime), reservationTimezone)
      return weekDayKeys.includes(k)
    })
    const { endHour: gridEndHour, startHour: gridStartHour } = computeHourWindow(
      weekReservations,
      reservationTimezone,
    )
    const hours = Array.from({ length: gridEndHour - gridStartHour }, (_, i) => i + gridStartHour)
    const gridStep = 60

    // Build per-day slot-state maps when a resource is selected
    const daySlotMaps = availability
      ? new Map(
          weekDayKeys.map((isoDay) => {
            const dayAvail = availability.days.find((d) => d.date === isoDay)
            const dayStart = gridInstant(isoDay, gridStartHour, reservationTimezone)
            const dayEnd = gridInstant(isoDay, gridEndHour, reservationTimezone)
            const slots = dayAvail
              ? computeSlotStates({
                  busy: availability.busy,
                  capacityMode: availability.capacityMode,
                  dayEnd,
                  dayStart,
                  external: availability.external,
                  quantity: availability.quantity,
                  requiredPools: availability.requiredPools,
                  shiftWindows: dayAvail.shiftWindows,
                  step: gridStep,
                  timeOff: dayAvail.timeOff,
                })
              : []
            // Index by slot start ISO for fast lookup
            const slotByStart = new Map(slots.map((s) => [s.start.toISOString(), s]))
            return [isoDay, slotByStart] as const
          }),
        )
      : null

    return (
      <div className={styles.weekView}>
        <div className={styles.dayHeader} />
        {weekDayKeys.map((dayKey, i) => (
          <div className={styles.dayHeader} key={i}>
            {displayDateForDayKey(dayKey, reservationTimezone).toLocaleDateString(locale, {
              day: 'numeric',
              month: 'numeric',
              timeZone: reservationTimezone,
              weekday: 'short',
            })}
          </div>
        ))}
        {hours.map((hour) => (
          <Fragment key={`row-${hour}`}>
            <div className={styles.timeLabel}>
              {hour.toString().padStart(2, '0')}:00
            </div>
            {weekDayKeys.map((isoDay, di) => {
              const cellReservations = filteredReservations.filter((r) => {
                const rDate = new Date(r.startTime)
                return (
                  getDayKeyInTimezone(rDate, reservationTimezone) === isoDay &&
                  getHourInTimezone(rDate, reservationTimezone) === hour
                )
              })
              const clickDate = instantAtHour(isoDay, hour, reservationTimezone)

              // Slot state (only when a resource is selected)
              const slotMap = daySlotMaps?.get(isoDay)
              const slotInfo = slotMap?.get(clickDate.toISOString()) ?? null

              // Derive cell CSS class and interactivity based on slot state
              let slotClass = ''
              let isNonInteractive = false
              if (slotInfo) {
                if (slotInfo.state === 'off-shift') {
                  slotClass = styles.slotOffShift
                  isNonInteractive = true
                } else if (slotInfo.state === 'time-off') {
                  slotClass = styles.slotTimeOff
                  isNonInteractive = true
                } else if (slotInfo.state === 'external') {
                  slotClass = styles.slotExternal
                  isNonInteractive = true
                } else if (slotInfo.state === 'full') {
                  slotClass = styles.slotFull
                  isNonInteractive = true
                } else {
                  slotClass = styles.slotFree
                }
              }

              // Time-off label: show type/reason from dayAvail when in time-off state
              const dayAvail = availability?.days.find((d) => d.date === isoDay)
              const timeOffEntry =
                slotInfo?.state === 'time-off'
                  ? dayAvail?.timeOff.find(
                      (to) =>
                        new Date(to.start) <= clickDate && clickDate < new Date(to.end),
                    )
                  : undefined
              const timeOffLabel = timeOffEntry?.type ?? timeOffEntry?.reason ?? null

              const handleClick = isNonInteractive
                ? undefined
                : availability
                  ? () => handleSlotClick(clickDate.toISOString())
                  : () => handleDateClick(clickDate)
              const handleKeyDown = isNonInteractive
                ? undefined
                : (e: React.KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      if (availability) {
                        handleSlotClick(clickDate.toISOString())
                      } else {
                        handleDateClick(clickDate)
                      }
                    }
                  }

              return (
                <div
                  className={`${styles.weekCell} ${slotClass}`}
                  key={`cell-${hour}-${di}`}
                  onClick={handleClick}
                  onKeyDown={handleKeyDown}
                  role="button"
                  tabIndex={isNonInteractive ? -1 : 0}
                >
                  {renderCurrentTimeLine(isoDay, hour)}
                  {timeOffLabel && (
                    <span className={styles.timeOffLabel}>{timeOffLabel}</span>
                  )}
                  {slotInfo && availability && availability.quantity > 1 && (
                    <span className={styles.capacityBadge}>
                      {slotInfo.occupancy}/{availability.quantity}
                    </span>
                  )}
                  {cellReservations.map((r) => renderEventItem(r, false))}
                </div>
              )
            })}
          </Fragment>
        ))}
      </div>
    )
  }

  const renderDayView = () => {
    // Build slot-state map for the current day when a resource is selected
    const currentDayKey = getDayKeyInTimezone(currentDate, reservationTimezone)

    // Visible-hour window derived from this day's bookings (review D8)
    const dayReservations = filteredReservations.filter(
      (r) => getDayKeyInTimezone(new Date(r.startTime), reservationTimezone) === currentDayKey,
    )
    const { endHour: gridEndHour, startHour: gridStartHour } = computeHourWindow(
      dayReservations,
      reservationTimezone,
    )
    const hours = Array.from({ length: gridEndHour - gridStartHour }, (_, i) => i + gridStartHour)
    const gridStep = 60
    let daySlotMap: Map<string, SlotInfo> | null = null
    if (availability) {
      const isoDay = currentDayKey
      const dayAvail = availability.days.find((d) => d.date === isoDay)
      const dayStart = gridInstant(isoDay, gridStartHour, reservationTimezone)
      const dayEnd = gridInstant(isoDay, gridEndHour, reservationTimezone)
      const slots = dayAvail
        ? computeSlotStates({
            busy: availability.busy,
            capacityMode: availability.capacityMode,
            dayEnd,
            dayStart,
            external: availability.external,
            quantity: availability.quantity,
            requiredPools: availability.requiredPools,
            shiftWindows: dayAvail.shiftWindows,
            step: gridStep,
            timeOff: dayAvail.timeOff,
          })
        : []
      daySlotMap = new Map(slots.map((s) => [s.start.toISOString(), s]))
    }

    return (
      <div className={styles.dayView}>
        {hours.map((hour) => {
          const hourReservations = filteredReservations.filter((r) => {
            const rDate = new Date(r.startTime)
            return (
              getDayKeyInTimezone(rDate, reservationTimezone) === currentDayKey &&
              getHourInTimezone(rDate, reservationTimezone) === hour
            )
          })
          const clickDate = instantAtHour(currentDayKey, hour, reservationTimezone)

          // Slot state (only when a resource is selected)
          const slotInfo = daySlotMap?.get(clickDate.toISOString()) ?? null

          // Derive cell CSS class and interactivity based on slot state
          let slotClass = ''
          let isNonInteractive = false
          if (slotInfo) {
            if (slotInfo.state === 'off-shift') {
              slotClass = styles.slotOffShift
              isNonInteractive = true
            } else if (slotInfo.state === 'time-off') {
              slotClass = styles.slotTimeOff
              isNonInteractive = true
            } else if (slotInfo.state === 'external') {
              slotClass = styles.slotExternal
              isNonInteractive = true
            } else if (slotInfo.state === 'full') {
              slotClass = styles.slotFull
              isNonInteractive = true
            } else {
              slotClass = styles.slotFree
            }
          }

          // Time-off label
          const dayAvail = availability?.days.find((d) => d.date === currentDayKey)
          const timeOffEntry =
            slotInfo?.state === 'time-off'
              ? dayAvail?.timeOff.find(
                  (to) => new Date(to.start) <= clickDate && clickDate < new Date(to.end),
                )
              : undefined
          const timeOffLabel = timeOffEntry?.type ?? timeOffEntry?.reason ?? null

          const handleClick = isNonInteractive
            ? undefined
            : availability
              ? () => handleSlotClick(clickDate.toISOString())
              : () => handleDateClick(clickDate)
          const handleKeyDown = isNonInteractive
            ? undefined
            : (e: React.KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  if (availability) {
                    handleSlotClick(clickDate.toISOString())
                  } else {
                    handleDateClick(clickDate)
                  }
                }
              }

          return (
            <Fragment key={`row-${hour}`}>
              <div className={styles.timeLabel}>
                {hour.toString().padStart(2, '0')}:00
              </div>
              <div
                className={`${styles.dayViewCell} ${slotClass}`}
                onClick={handleClick}
                onKeyDown={handleKeyDown}
                role="button"
                tabIndex={isNonInteractive ? -1 : 0}
              >
                {renderCurrentTimeLine(currentDayKey, hour)}
                {timeOffLabel && (
                  <span className={styles.timeOffLabel}>{timeOffLabel}</span>
                )}
                {slotInfo && availability && availability.quantity > 1 && (
                  <span className={styles.capacityBadge}>
                    {slotInfo.occupancy}/{availability.quantity}
                  </span>
                )}
                {hourReservations.map((r) => renderEventItem(r, false))}
              </div>
            </Fragment>
          )
        })}
      </div>
    )
  }

  const renderPendingView = () => {
    if (filteredPendingReservations.length === 0) {
      return <div className={styles.pendingEmpty}>{t('reservation:pendingEmpty')}</div>
    }

    const allSelected =
      filteredPendingReservations.length > 0 &&
      filteredPendingReservations.every((r) => selectedIds.has(r.id))

    const toggleSelectAll = () => {
      if (allSelected) {
        setSelectedIds(new Set())
      } else {
        setSelectedIds(new Set(filteredPendingReservations.map((r) => r.id)))
      }
    }

    const toggleSelect = (id: string) => {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) {
          next.delete(id)
        } else {
          next.add(id)
        }
        return next
      })
    }

    const formatDateTime = (iso: string) => {
      const d = new Date(iso)
      return d.toLocaleString(locale, {
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        month: 'short',
        timeZone: reservationTimezone,
        year: 'numeric',
      })
    }

    return (
      <div className={styles.pendingView}>
        <div className={styles.pendingToolbar}>
          <label className={styles.selectAllLabel}>
            <input
              aria-label={t('reservation:pendingSelectAll')}
              checked={allSelected}
              onChange={toggleSelectAll}
              type="checkbox"
            />
            {t('reservation:pendingSelectAll')}
          </label>
          {selectedIds.size > 0 && (
            <button
              className={styles.bulkConfirmButton}
              disabled={confirmingIds.size > 0}
              onClick={() => void confirmSelected()}
              type="button"
            >
              {confirmingIds.size > 0
                ? t('reservation:pendingConfirming')
                : t('reservation:pendingConfirmSelected').replace(
                    '{{count}}',
                    String(selectedIds.size),
                  )}
            </button>
          )}
        </div>
        {actionFeedback && (
          <div
            className={`${styles.feedbackToast} ${actionFeedback.type === 'success' ? styles.feedbackSuccess : styles.feedbackError}`}
          >
            {actionFeedback.message}
          </div>
        )}
        {/* `display: block` on the mobile card layout drops the table role from
            the a11y tree, so every table/rowgroup/row/cell role is stated
            explicitly here — redundant on desktop, restores semantics on mobile.
            eslint-plugin-jsx-a11y flags these two ways with no CSS awareness:
            `no-redundant-roles` sees thead/tbody's stated role match their
            static implicit role, and `no-interactive-element-to-noninteractive-role`
            treats `td` as potentially interactive because aria-query's element→role
            map also lists `gridcell` for it — neither check knows the implicit
            role is actually stripped by `display: block` on a phone. */}
        {/* eslint-disable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role */}
        <table className={styles.pendingTable} role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th
                aria-label={t('reservation:pendingSelectAll')}
                className={styles.pendingTh}
                role="columnheader"
              />
              <th className={styles.pendingTh} role="columnheader">
                {t('reservation:fieldCustomer')}
              </th>
              <th className={styles.pendingTh} role="columnheader">
                {t('reservation:fieldService')}
              </th>
              <th className={styles.pendingTh} role="columnheader">
                {t('reservation:fieldResource')}
              </th>
              <th className={styles.pendingTh} role="columnheader">
                {t('reservation:pendingDateTime')}
              </th>
              <th className={styles.pendingTh} role="columnheader">
                {t('reservation:pendingActions')}
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {filteredPendingReservations.map((r) => {
              const isConfirming = confirmingIds.has(r.id)
              // Show all resources from items array if present, else top-level resource
              const resourceDisplay =
                getResourceNames(r).join(', ') || t('reservation:calendarUnknownResource')
              return (
                <tr className={styles.pendingRow} key={r.id} role="row">
                  <td className={styles.pendingTd} role="cell">
                    <input
                      aria-label={getCustomerName(r) || r.id}
                      checked={selectedIds.has(r.id)}
                      onChange={() => toggleSelect(r.id)}
                      type="checkbox"
                    />
                  </td>
                  <td
                    className={styles.pendingTd}
                    data-label={t('reservation:fieldCustomer')}
                    role="cell"
                  >
                    <span
                      className={styles.pendingCustomerLink}
                      onClick={() => openDetail(r.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          openDetail(r.id)
                        }
                      }}
                      role="button"
                      tabIndex={0}
                    >
                      {getCustomerName(r) || t('reservation:calendarUnknownCustomer')}
                    </span>
                  </td>
                  <td
                    className={styles.pendingTd}
                    data-label={t('reservation:fieldService')}
                    role="cell"
                  >
                    {getResName(r.service) || t('reservation:calendarUnknownService')}
                  </td>
                  <td
                    className={styles.pendingTd}
                    data-label={t('reservation:fieldResource')}
                    role="cell"
                  >
                    {resourceDisplay}
                  </td>
                  <td
                    className={styles.pendingTd}
                    data-label={t('reservation:pendingDateTime')}
                    role="cell"
                  >
                    {formatDateTime(r.startTime)}
                  </td>
                  <td className={styles.pendingTd} role="cell">
                    <button
                      className={styles.confirmButton}
                      disabled={isConfirming}
                      onClick={() => void handleQuickConfirm(r.id)}
                      title={t('reservation:pendingConfirm')}
                      type="button"
                    >
                      &#x2713;
                    </button>
                    <button
                      className={styles.cancelButton}
                      disabled={isConfirming}
                      onClick={() => void handleQuickCancel(r.id)}
                      title={t('reservation:pendingCancel')}
                      type="button"
                    >
                      &#x2717;
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {/* eslint-enable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role */}
      </div>
    )
  }

  // The header must name the same span the grid renders, so it resolves the
  // month/week in the BUSINESS zone exactly as renderMonthView/renderWeekView do.
  // Deriving it from viewer-zone Date math instead lets the label drift a day —
  // and, at a week boundary, a whole week — away from the cells below it.
  const dateLabel = useMemo(() => {
    if (viewMode === 'month') {
      return currentDate.toLocaleDateString(locale, {
        month: 'long',
        timeZone: reservationTimezone,
        year: 'numeric',
      })
    }
    if (viewMode === 'week') {
      const startKey = startOfWeekDayKey(
        getDayKeyInTimezone(currentDate, reservationTimezone),
        weekStartsOn,
      )
      const start = displayDateForDayKey(startKey, reservationTimezone).toLocaleDateString(locale, {
        day: 'numeric',
        month: 'short',
        timeZone: reservationTimezone,
      })
      const end = displayDateForDayKey(
        addDaysToDayKey(startKey, 6),
        reservationTimezone,
      ).toLocaleDateString(locale, {
        day: 'numeric',
        month: 'short',
        timeZone: reservationTimezone,
        year: 'numeric',
      })
      return `${start} - ${end}`
    }
    return currentDate.toLocaleDateString(locale, {
      day: 'numeric',
      month: 'long',
      timeZone: reservationTimezone,
      weekday: 'long',
      year: 'numeric',
    })
  }, [currentDate, locale, reservationTimezone, viewMode, weekStartsOn])

  const handleDrawerSave = useCallback(() => {
    void fetchReservations()
    void fetchPendingCount()
    if (viewMode === 'pending') {
      void fetchPendingReservations()
    }
  }, [fetchReservations, fetchPendingCount, fetchPendingReservations, viewMode])

  return (
    <div className={styles.wrapper} data-layout={isMobile ? 'mobile' : 'desktop'}>
      <div className={styles.header}>
        {viewMode !== 'pending' && (
          <div className={styles.navButtons}>
            <button className={styles.navButton} onClick={() => navigate(-1)} type="button">
              &larr;
            </button>
            <button className={styles.navButton} onClick={goToToday} type="button">
              {t('reservation:calendarToday')}
            </button>
            <button className={styles.navButton} onClick={() => navigate(1)} type="button">
              &rarr;
            </button>
            <span className={styles.currentDate}>{dateLabel}</span>
          </div>
        )}
        {viewMode === 'pending' && <div />}
        <div className={styles.viewToggle} ref={viewToggleRef}>
          {!isMobile && (
            <button className={styles.createButton} onClick={handleCreateNew} type="button">
              {t('reservation:calendarCreateNew')}
            </button>
          )}
          {([
            { key: 'month' as ViewMode, label: t('reservation:calendarMonth') },
            { key: 'week' as ViewMode, label: t('reservation:calendarWeek') },
            { key: 'day' as ViewMode, label: t('reservation:calendarDay') },
            { key: 'lanes' as ViewMode, label: t('reservation:calendarLanes') },
            { key: 'pending' as ViewMode, label: t('reservation:calendarPending') },
          ]
            .filter(({ key }) => visibleViews.includes(key))
          ).map(({ key, label }) => (
            <button
              aria-pressed={viewMode === key}
              className={`${styles.viewToggleButton} ${viewMode === key ? styles.viewToggleButtonActive : ''}`}
              key={key}
              onClick={() => {
                userPickedView.current = true
                setViewMode(key)
              }}
              type="button"
            >
              {label}
              {key === 'pending' && pendingCount > 0 && (
                <span className={styles.pendingBadge}>
                  {pendingCount}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>
      {viewMode !== 'pending' && renderStatusLegend()}
      {viewMode !== 'pending' && truncation && (
        <div className={styles.truncationNotice} role="status">
          {t('reservation:calendarShowingNofM', {
            shown: String(truncation.shown),
            total: String(truncation.total),
          })}
        </div>
      )}
      {resources.length > 1 && (
        <div className={styles.filterBar}>
          <select
            aria-label={t('reservation:filterByResource')}
            className={styles.resourceFilter}
            onChange={(e) => setSelectedResourceId(e.target.value)}
            value={selectedResourceId}
          >
            <option value="">{t('reservation:filterAllResources')}</option>
            {resources.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {loading && viewMode !== 'pending' && viewMode !== 'lanes' ? (
        <div className={styles.loading}>{t('reservation:calendarLoading')}</div>
      ) : (
        <>
          {viewMode === 'month' && renderMonthView()}
          {viewMode === 'week' && renderWeekView()}
          {viewMode === 'day' && renderDayView()}
          {viewMode === 'lanes' &&
            (() => {
              const laneDayKey = getDayKeyInTimezone(currentDate, reservationTimezone)
              const { endHour, startHour } = computeHourWindow(
                filteredReservations.filter(
                  (r) =>
                    getDayKeyInTimezone(new Date(r.startTime), reservationTimezone) === laneDayKey,
                ),
                reservationTimezone,
              )
              return (
                <LaneTimelineView
                  apiBase={apiBase}
                  day={currentDate}
                  endHour={endHour}
                  onBook={handleLaneBook}
                  resources={
                    selectedResourceId
                      ? resources.filter((r) => sameId(r.id, selectedResourceId))
                      : resources
                  }
                  startHour={startHour}
                  timeZone={reservationTimezone}
                />
              )
            })()}
        </>
      )}
      {viewMode === 'pending' && renderPendingView()}
      {/* Gated on `detailId`, not `detailDoc`: `doc` can legitimately go null while
          the modal is still open (e.g. confirming a pending row whose startTime
          falls outside the calendar's fetched range — refresh() no longer finds it
          in either list). Unmounting the Drawer itself in that case would leave the
          underlying modal open with no close affordance — an invisible, unclickable
          overlay. Keeping the Drawer mounted means its own close button survives;
          the body just shows whatever the null-doc case renders (ReservationDetail
          renders nothing for it; the context type documents `doc: null` for any
          detailSlot to do the same) until the next click or Escape. */}
      {detailId && (
        <Drawer
          className={styles.detailDrawer}
          Header={detailDrawerHeader}
          slug={detailDrawerSlug}
        >
          {/* Stable hook for e2e — the drawer's own markup comes from
              @faceless-ui/modal and is not a native <dialog>, so tests must not
              key off Payload's internal class names. */}
          <div className={styles.detailDrawerBody} data-reservation-detail="true">
            <ReservationDetailProvider value={detailContextValue}>
              {detailSlot ?? <ReservationDetail onEdit={handleDetailEdit} />}
            </ReservationDetailProvider>
          </div>
        </Drawer>
      )}
      {isMobile && (
        // Reachable without scrolling back to the toolbar. Sits below Payload's
        // modal z-index, so an open drawer's overlay covers it.
        <button
          aria-label={t('reservation:calendarCreateNew')}
          className={styles.fab}
          onClick={handleCreateNew}
          type="button"
        >
          +
        </button>
      )}
      <DocumentDrawer initialData={initialData} onSave={handleDrawerSave} />
    </div>
  )
}
