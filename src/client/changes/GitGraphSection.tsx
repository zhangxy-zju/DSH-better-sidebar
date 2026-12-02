/**
 * The Git lens's commit-graph area: lazily paged branch history and read-only
 * previews of commits exclusive to either side of the configured upstream.
 * The lens supplies the checkout and status. A selected commit opens in the
 * tab's existing details and files panes. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  Button, IconBranchOutlineRegular, IconCheckOutlineRegular, IconGlobeOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { GitHistoryOptions } from '../../git-graph.ts'
import { api, SidebarApiError, type SessionScope } from '../api.ts'
import type { SidebarDiffRef } from '../state.ts'
import { relativeTime, t } from '../locales.ts'
import { Notice } from '../ui/index.ts'
import { AnchoredPopover } from '../AnchoredPopover.tsx'
import { edgePath, layoutGraph } from './graph-layout.ts'
import { createFrameBatcher } from '../frame-batcher.ts'
import { windowedRange } from './git-graph-windowing.ts'
import css from './graph.module.css'

type GraphPage = Awaited<ReturnType<typeof api.gitGraph>>
/** One commit row of the graph page. */
export type GraphEntry = GraphPage['entries'][number]
type Branch = GraphPage['branches'][number]
type Direction = NonNullable<GitHistoryOptions['direction']>
const DIRECTIONS = ['incoming', 'outgoing'] as const
const EMPTY_BRANCHES: Branch[] = []

interface GraphLoad {
  key: string
  page: GraphPage | null
  busy: boolean
  failure?: { code?: string; message: string; append: boolean }
}

/** The selected graph commit plus the render context only the lens owns: the
 *  remote ref names that tone the details card's ref pills, and the palette
 *  slot of the selected row's lane so the card's pills match the graph. */
export interface GraphDetailsSelection {
  readonly entry: GraphEntry
  readonly remotes: ReadonlySet<string>
  readonly slot: number
}

export interface GitGraphSectionProps {
  scope: SessionScope
  worktree?: string
  visible: boolean
  refreshTick?: number
  upstream?: { name: string; ahead: number; behind: number }
  /** Distinguishes pending status from a status that has no comparable upstream. */
  upstreamReady?: boolean
  /** Invalidate a directional page on checkout even when the counts match. */
  currentBranch?: string
  onPreview: (ref: SidebarDiffRef) => void
  selectedRef: SidebarDiffRef | null
  onClearPreview?: () => void
  /** The selected commit, reported upward for the changes tab's bottom pane
   *  (`details` tab). Fires on every selection change — a refresh that drops
   *  the entry included — and unmounting ends it at `null`. HIDING the lens
   *  deliberately does not clear it: the bottom pane is one region shared by
   *  all three lenses, independent of which lens is on top. */
  onDetailsChange?: (selection: GraphDetailsSelection | null) => void
  /** Row context menu: the Git lens's advanced commit actions (view / copy /
   *  revert / cherry-pick). Absent, the rows simply carry no menu. */
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>, entry: GraphEntry) => void
}

/** One-line rows: the GitLens-style picture is rail + ref pills + subject on
 *  a single 28px line; author, date and hash live in the details card (and
 *  the row's tooltip). */
const ROW_HEIGHT = 28
/** The lane palette is five theme slots. Every painter — lane paths, the node
 *  dot and the ref pills — resolves through this ONE mapping; the colors
 *  themselves live in `graph.module.css` (`[data-color]`). */
const PALETTE_SIZE = 5
const colorSlot = (colorIndex: number): number => colorIndex % PALETTE_SIZE
const laneX = (lane: number): number => 10 + lane * 12

/** The `origin/main`-style refs of the loaded page, told apart from local
 *  branches by the inventory's own full refs (a local branch may contain `/`). */
function remoteRefNames(branches: readonly Branch[]): ReadonlySet<string> {
  return new Set(branches.filter(item => item.ref.startsWith('refs/remotes/')).map(item => item.name))
}

/** The server's tag decoration prefix. A tag is the one ref kind that may share
 *  its name with a branch, so the kind rides the name itself (`tag: v1`) rather
 *  than a parallel map — and Git forbids spaces/colons in ref names, so the
 *  prefix cannot collide with a real branch. */
const TAG_PREFIX = 'tag: '

/** Whether a decoration is a tag (`tag: ` prefix) rather than a branch/HEAD. */
function isTagRef(ref: string): boolean {
  return ref.startsWith(TAG_PREFIX)
}

/** HEAD is the local-current marker; remote refs read muted, local ones brand,
 *  tags take their own neutral rung (never a lane colour). Exported for
 *  {@link CommitDetails}, which renders the same pills. */
export function refTone(ref: string, remotes: ReadonlySet<string>): 'head' | 'remote' | 'local' | 'tag' {
  if (ref === 'HEAD') return 'head'
  if (isTagRef(ref)) return 'tag'
  return remotes.has(ref) ? 'remote' : 'local'
}

/** One ref pill's paint model: the display name, the tone rung and whether it
 *  carries the "currently checked out" check. */
export interface RefPillModel {
  readonly name: string
  readonly tone: 'head' | 'remote' | 'local' | 'tag'
  readonly current: boolean
}

/** The pills one entry's refs render as, in the refs' own order. A literal
 *  `HEAD` never becomes a pill of its own — it folds into the current local
 *  branch's pill as a leading check, the convention every graph tool shares
 *  (GitLens, GitKraken, …); only a DETACHED head renders it standalone. The
 *  current branch's pill takes the emphasised `head` tone. Tags are skipped by
 *  that fold: they are decorations, not the checked-out branch (a tag may even
 *  share a branch's name). */
export function refPills(refs: readonly string[], remotes: ReadonlySet<string>): RefPillModel[] {
  const atHead = refs.includes('HEAD')
  const named = refs.filter(ref => ref !== 'HEAD')
  const current = atHead ? named.find(ref => !isTagRef(ref) && !remotes.has(ref)) : undefined
  const pills = named.map(name => ({
    name,
    tone: (name === current ? 'head' : refTone(name, remotes)) as RefPillModel['tone'],
    current: name === current,
  }))
  if (atHead && current === undefined) pills.unshift({ name: 'HEAD', tone: 'head', current: true })
  return pills
}

/** One pill: the ref-kind icon (branch / remote globe) plus the name, with a
 *  leading check when this is the branch the worktree stands on. `slot` paints
 *  the pill in the commit's LANE colour (the same palette mapping the edges
 *  and the node dot resolve through), so a branch head is recognisable by
 *  colour alone. A tag is not a lane painter: it paints the neutral label rung,
 *  carries no glyph, and the server's `tag: ` name prefix is its kind marker.
 *  Shared by the graph rows, the hover card and the details card so a ref reads
 *  the same everywhere. */
export function RefPill({ pill, slot }: { pill: RefPillModel; slot?: number }) {
  const tag = pill.tone === 'tag'
  return <span className={css.ref} data-tone={pill.tone} data-color={tag ? undefined : slot} data-current={pill.current || undefined}>
    {pill.current && <IconCheckOutlineRegular size={11} />}
    {!tag && (pill.tone === 'remote' ? <IconGlobeOutlineRegular size={11} /> : <IconBranchOutlineRegular size={11} />)}
    <span className={css.refName}>{pill.name}</span>
  </span>
}

export function GitGraphSection({
  scope, worktree, visible, refreshTick = 0, upstream, upstreamReady = upstream !== undefined, currentBranch,
  onPreview, selectedRef, onClearPreview, onDetailsChange, onContextMenu,
}: GitGraphSectionProps) {
  const { sessionId, cwd, repoRoot } = scope
  const target = JSON.stringify([sessionId, cwd, repoRoot, worktree])
  const [direction, setDirection] = useState<Direction>()
  const [filter, setFilter] = useState({ target, branch: '' })
  if (filter.target !== target) setFilter({ target, branch: '' })
  const branch = direction === undefined && filter.target === target ? filter.branch : ''
  const [inventory, setInventory] = useState<{ target: string; branches: Branch[]; fallback: boolean }>()
  const branches = inventory?.target === target ? inventory.branches : EMPTY_BRANCHES
  const linearFallback = direction === undefined && inventory?.target === target && inventory.fallback
  const waitingForStatus = direction !== undefined && !upstreamReady
  const statusMissingUpstream = direction !== undefined && upstreamReady && upstream === undefined
  const canLoad = !waitingForStatus && !statusMissingUpstream
  const [retry, setRetry] = useState(0)
  // Scope rows and cursors to the exact view before effects run. The status
  // fields matter only for directional history and have stable scalar values.
  const upstreamStatus = direction === undefined ? null : [upstreamReady, currentBranch, upstream?.name, upstream?.ahead, upstream?.behind]
  const key = JSON.stringify([target, branch, direction, upstreamStatus, refreshTick, retry])
  const [load, setLoad] = useState<GraphLoad>()
  const current = load?.key === key ? load : undefined
  const page = current?.page ?? null
  const failure = current?.failure
  const stale = failure?.code === 'graph-stale'
  const noUpstream = statusMissingUpstream || failure?.code === 'graph-no-upstream'
  const loading = visible && (waitingForStatus || (canLoad && (current?.busy ?? true)))
  const selectionRef = useRef(selectedRef)
  selectionRef.current = selectedRef
  const clearPreviewRef = useRef(onClearPreview)
  clearPreviewRef.current = onClearPreview
  const active = useRef<AbortController | null>(null)
  // An observer may deliver again before React commits the appended rows.
  const latestPage = useRef<GraphPage | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  /**
   * The scroll container's measured viewport, and the per-frame coalescer that
   * keeps it in step with a scroll stream (a trackpad fires several scroll
   * events per display frame; one commit per frame is enough to move the
   * window, and each commit reads layout once).
   */
  const [view, setView] = useState({ scrollTop: 0, height: 0 })
  const scrollBatcher = useRef(createFrameBatcher()).current
  const syncWindow = useCallback((): void => {
    const node = scrollRef.current
    if (node === null) return
    const scrollTop = node.scrollTop
    const height = node.clientHeight
    setView(current => (current.scrollTop === scrollTop && current.height === height
      ? current
      : { scrollTop, height }))
  }, [])
  // A page append/shrink changes the content under the scroll position; the
  // browser clamps a stale scrollTop only after the DOM commit, so re-read it
  // in the layout phase. The pure range function clamps anyway.
  useLayoutEffect(() => { syncWindow() }, [syncWindow, page?.entries.length])
  // A panel resize (the details pane opening, a window resize, the sidebar
  // width drag) changes how many rows fit: re-measure so the mounted window
  // still covers the viewport instead of leaving a blank band. A HIDDEN
  // section holds no observer (AGENTS steady-state rule) — the effect depends
  // on `visible`, re-measures on the way back, and drops any frame it had
  // queued.
  useEffect(() => {
    if (!visible) return
    const node = scrollRef.current
    if (node === null) return
    syncWindow()
    if (typeof ResizeObserver === 'undefined') return () => { scrollBatcher.dispose() }
    const observer = new ResizeObserver(() => { syncWindow() })
    observer.observe(node)
    return () => {
      scrollBatcher.dispose()
      observer.disconnect()
    }
  }, [scrollBatcher, syncWindow, visible])
  useEffect(() => () => { scrollBatcher.dispose() }, [scrollBatcher])
  /** Row hover preview: the middle information rung between the one-line row
   *  (pills + subject) and the details card (everything). It opens only after
   *  a short dwell so scrolling past rows never flashes cards; the pointer
   *  leaving the row closes it (Escape / off-screen are AnchoredPopover's). */
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [hover, setHover] = useState<{ entry: GraphEntry; anchor: HTMLElement; slot: number } | null>(null)
  const cancelHover = useCallback((): void => {
    if (hoverTimer.current !== null) { clearTimeout(hoverTimer.current); hoverTimer.current = null }
    setHover(null)
  }, [])
  useEffect(() => cancelHover, [cancelHover])
  useLayoutEffect(() => {
    cancelHover()
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0
    syncWindow()
  }, [cancelHover, key, syncWindow, visible])

  const clearMissingPreview = useCallback((entries: readonly GraphEntry[], root = repoRoot): void => {
    const selection = selectionRef.current
    if (selection?.kind !== 'commit' || selection.worktree !== worktree) return
    if (root !== undefined && (selection.repoRoot ?? '') !== root) return
    if (!entries.some(entry => entry.hashFull === selection.hashFull)) clearPreviewRef.current?.()
  }, [repoRoot, worktree])
  useLayoutEffect(() => {
    if (visible && statusMissingUpstream) clearMissingPreview([])
  }, [clearMissingPreview, statusMissingUpstream, visible])

  const request = useCallback(async (previous: GraphPage | null = null, fallback = false): Promise<void> => {
    // A first page and an append both reserve the only request slot.
    if (!visible || !canLoad || active.current !== null) return
    if (previous !== null && previous !== latestPage.current) return
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    const requestScope = { sessionId, cwd, repoRoot }
    const cursor = previous?.nextCursor
    setLoad({ key, page: previous, busy: true })
    try {
      let result: GraphPage
      if (direction !== undefined || fallback) {
        const history = await api.gitHistory(requestScope, { direction, count: 50, cursor }, worktree, signal)
        result = { ...history, branches: [] }
      } else {
        try {
          result = await api.gitGraph(requestScope, { branch: branch || undefined, count: 50, cursor }, worktree, signal)
        } catch (reason) {
          if (signal.aborted || previous !== null || !(reason instanceof SidebarApiError) || reason.code !== 'graph-limit') throw reason
          const history = await api.gitHistory(requestScope, { count: 50 }, worktree, signal)
          result = { ...history, branches: [] }
          fallback = true
        }
      }
      if (signal.aborted) return
      if (direction === undefined) setInventory({ target, branches: result.branches, fallback })
      if (previous !== null) {
        const seen = new Set(previous.entries.map(entry => entry.hashFull))
        result = { ...result, entries: [...previous.entries, ...result.entries.filter(entry => !seen.has(entry.hashFull))] }
      } else {
        clearMissingPreview(result.entries, repoRoot ?? result.root)
      }
      latestPage.current = result
      setLoad({ key, page: result, busy: false })
    } catch (reason) {
      if (signal.aborted) return
      const code = reason instanceof SidebarApiError ? reason.code : undefined
      const discard = code === 'graph-stale' || code === 'graph-no-upstream'
      if (discard && direction !== undefined) clearMissingPreview([], repoRoot ?? previous?.root)
      const retained = discard ? null : previous
      latestPage.current = retained
      setLoad({ key, page: retained, busy: false, failure: {
        code, message: reason instanceof Error ? reason.message : String(reason), append: previous !== null,
      } })
    } finally {
      if (active.current === controller) active.current = null
    }
  }, [branch, canLoad, clearMissingPreview, cwd, direction, key, repoRoot, sessionId, target, visible, worktree])
  useLayoutEffect(() => {
    void request()
    return () => {
      active.current?.abort()
      active.current = null
      latestPage.current = null
    }
  }, [request])

  const loadMore = useCallback((): void => {
    if (page?.nextCursor) void request(page, linearFallback)
  }, [linearFallback, page, request])
  /** Re-arm after each page; a disconnected observer can still deliver a callback. */
  useLayoutEffect(() => {
    const node = sentinelRef.current
    if (node === null || !visible || !page?.hasMore || loading || failure !== undefined) return
    if (typeof IntersectionObserver !== 'function') return
    let connected = true
    const observer = new IntersectionObserver((entries) => {
      if (connected && entries.some(entry => entry.isIntersecting)) loadMore()
    }, { root: scrollRef.current ?? undefined, rootMargin: '200px' })
    observer.observe(node)
    return () => { connected = false; observer.disconnect() }
  }, [failure, loading, loadMore, page?.hasMore, visible])

  const rows = useMemo(() => layoutGraph(page?.entries ?? []), [page?.entries])
  const width = Math.max(28, ...rows.map(row => laneX(row.laneCount) + 2))
  const range = windowedRange({
    count: page?.entries.length ?? 0,
    rowHeight: ROW_HEIGHT,
    scrollTop: view.scrollTop,
    viewportHeight: view.height,
  })
  const remotes = useMemo(() => remoteRefNames(branches), [branches])
  const selectedIndex = selectedRef?.kind === 'commit'
    && selectedRef.worktree === worktree
    && (selectedRef.repoRoot ?? '') === (scope.repoRoot ?? page?.root ?? '')
    ? page?.entries.findIndex(entry => entry.hashFull === selectedRef.hashFull) ?? -1 : -1
  const selected = selectedIndex >= 0 ? page?.entries[selectedIndex] : undefined
  /** The selected row's palette slot: the details card's pills wear the same
   *  lane colour as the graph row the commit sits on. */
  const selectedSlot = selectedIndex >= 0 ? colorSlot(rows[selectedIndex]!.colorIndex) : 0
  /** Report the selection upward for the changes tab's bottom pane. The
   *  callback rides a ref so a fresh parent closure cannot re-fire the effect;
   *  its deps are the selection itself. A HIDDEN lens keeps its report — the
   *  pane below is shared by all lenses and stays put when the view above
   *  switches; unmounting (tab close, scope change) is what clears it. */
  const detailsRef = useRef(onDetailsChange)
  detailsRef.current = onDetailsChange
  useEffect(() => {
    if (!visible) return
    detailsRef.current?.(selected === undefined ? null : { entry: selected, remotes, slot: selectedSlot })
  }, [visible, selected, remotes, selectedSlot])
  useEffect(() => () => { detailsRef.current?.(null) }, [])
  const select = (entry: GraphEntry): void => onPreview({
    kind: 'commit', hash: entry.hash, hashFull: entry.hashFull, subject: entry.subject,
    worktree, repoRoot: scope.repoRoot ?? page?.root,
  })
  const chooseBranch = (value: string): void => {
    if (value === branch) return
    active.current?.abort()
    onClearPreview?.()
    setFilter({ target, branch: value })
  }
  const chooseDirection = (value?: Direction): void => {
    if (value === direction) return
    active.current?.abort()
    clearMissingPreview([], repoRoot ?? page?.root)
    setDirection(value)
  }
  const emptyLabel = direction === 'incoming' ? 'graphIncomingEmpty' : direction === 'outgoing' ? 'graphOutgoingEmpty' : 'graphEmpty'

  return <section className={css.root} aria-label={t('gitGraph')} data-git-graph
    data-graph-count={page?.entries.length ?? 0}>
    <div className={css.toolbar}>
      <div className={css.modes} role="group" aria-label={t('history')}>
        <Button size="sm" variant={direction === undefined ? 'primary' : 'outline'} aria-pressed={direction === undefined}
          onClick={() => { chooseDirection() }}>{t('history')}</Button>
        {DIRECTIONS.map(mode => <Button key={mode} size="sm" variant={direction === mode ? 'primary' : 'outline'}
          aria-pressed={direction === mode} onClick={() => { chooseDirection(mode) }}>
          {t(mode === 'incoming' ? 'graphIncoming' : 'graphOutgoing')}
          {upstreamReady && upstream !== undefined && !noUpstream && ` (${mode === 'incoming' ? upstream.behind : upstream.ahead})`}
        </Button>)}
      </div>
      {linearFallback && <div role="status">{t('graphLinearFallback')}</div>}
      {direction === undefined && !linearFallback && <select className={css.select} aria-label={t('graphBranchFilter')}
        value={branch} onChange={event => { chooseBranch(event.target.value) }}>
        <option value="">{t('graphAllBranches')}</option>
        {branches.map(item => <option key={item.ref} value={item.ref}>{item.name}</option>)}
        {branch && !branches.some(item => item.ref === branch) && <option value={branch}>{branch}</option>}
      </select>}
      {direction !== undefined && upstreamReady && upstream !== undefined && !noUpstream &&
        <span className={css.upstream} title={upstream.name}>{upstream.name}</span>}
    </div>
    <div className={css.scroll} aria-busy={loading} ref={scrollRef} data-graph-scroll
      onScroll={() => {
        // The window may unmount the row the hover card is anchored to.
        if (hover !== null || hoverTimer.current !== null) cancelHover()
        scrollBatcher.schedule(syncWindow)
      }}>
      {failure !== undefined && !noUpstream && <div className={css.notice} role="alert">
        <Notice kind="warn">{stale ? t('graphStale') : t('graphLoadError')}{!stale && `: ${failure.message}`}</Notice>
        <Button onClick={() => { if (stale || !failure.append) setRetry(value => value + 1); else loadMore() }}>{t('retry')}</Button>
      </div>}
      {loading && <div className={css.notice} role="status">{t('loading')}</div>}
      {noUpstream && <div className={css.notice} role="status">{t('gitNoUpstream')}</div>}
      {!loading && failure === undefined && page !== null && page.entries.length === 0 && <div className={css.notice}>{t(page.isRepo ? emptyLabel : 'notRepo')}</div>}
      {range.top > 0 && <div aria-hidden="true" data-graph-spacer="top" style={{ height: range.top }} />}
      {page?.entries.slice(range.start, range.end).map((entry, offset) => {
        const index = range.start + offset
        const row = rows[index]!
        const slot = colorSlot(row.colorIndex)
        return <button key={entry.hashFull} type="button" className={css.row}
          data-graph-commit={entry.hashFull} aria-pressed={selected?.hashFull === entry.hashFull}
          onMouseEnter={(event) => {
            const anchor = event.currentTarget
            if (hoverTimer.current !== null) clearTimeout(hoverTimer.current)
            hoverTimer.current = setTimeout(() => { hoverTimer.current = null; setHover({ entry, anchor, slot }) }, 350)
          }}
          onMouseLeave={cancelHover}
          onClick={() => { cancelHover(); select(entry) }}
          onContextMenu={direction === undefined && onContextMenu !== undefined ? (event) => { onContextMenu(event, entry) } : undefined}>
          {!linearFallback && <svg width={width} height={ROW_HEIGHT} viewBox={`0 0 ${width} ${ROW_HEIGHT}`} preserveAspectRatio="none" className={css.graph} aria-hidden="true">
            {row.segments.map((edge, i) => <path key={i} data-color={colorSlot(edge.colorIndex)}
              d={edgePath(edge, laneX, ROW_HEIGHT)} />)}
            <circle cx={laneX(row.lane)} cy={ROW_HEIGHT / 2} r={3} data-color={slot} />
          </svg>}
          {entry.refs.length > 0 && <span className={css.refs}>
            {refPills(entry.refs, remotes).map(pill => <RefPill key={pill.name} pill={pill} slot={slot} />)}
          </span>}
          <span className={css.subject}>{entry.subject}</span>
        </button>
      })}
      {range.bottom > 0 && <div aria-hidden="true" data-graph-spacer="bottom" style={{ height: range.bottom }} />}
      {page?.hasMore && failure === undefined && <div className={css.notice} ref={sentinelRef} data-graph-sentinel>
        <Button disabled={loading} onClick={loadMore}>{t('graphLoadMore')}</Button>
      </div>}
    </div>
    {/* The middle information rung: more than the one-line row (author, both
     *  times, short hash), less than the details card (full hash, parents,
     *  the message). Replaces the native tooltip entirely. */}
    <AnchoredPopover anchor={hover?.anchor ?? null} onClose={cancelHover} width={280}>
      {hover !== null && <div className={css.card}>
        <div className={css.hoverSubject}>{hover.entry.subject}</div>
        {hover.entry.refs.length > 0 && <div className={css.detailRefs}>
          {refPills(hover.entry.refs, remotes).map(pill => <RefPill key={pill.name} pill={pill} slot={hover.slot} />)}
        </div>}
        <div className={css.hoverMeta}>{hover.entry.author} · {relativeTime(hover.entry.date)}</div>
        <div className={css.hoverMeta}><code className={css.hashChip}>{hover.entry.hash}</code> {hover.entry.date}</div>
      </div>}
    </AnchoredPopover>
  </section>
}
