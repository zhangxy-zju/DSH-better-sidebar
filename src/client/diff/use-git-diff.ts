/**
 * The ONE loader behind every git diff surface: the changes tab's inline
 * preview pane (`changes/DiffPane.tsx`) and the dedicated diff tab
 * (`DiffTab.tsx`) used to carry byte-identical copies of three behaviors —
 * the staged-side fallback (an empty requested side retries the other one),
 * the untracked full-addition fallback (`git diff` never lists an untracked
 * file, so its content is read through the media route), and the per-file
 * fold-content cache the on-demand hunk expansion shares between sibling
 * folds. They live here once so a fix in one surface cannot miss the other.
 *
 * The hook is inert (`loading:false`, no fetch) for a `null` ref, which is
 * how the preview pane hosts non-git (session-op) targets.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionScope } from '../shell/api.ts'
import { api, SidebarApiError } from '../shell/api.ts'
import { t } from '../locales/index.ts'
import type { SidebarDiffRef } from '../shell/state.ts'
import { invalidateGitStatus } from '../ui/git-status.ts'
import type { DiffHunkAction } from './DiffRows.tsx'
import { resolveSidebarPath } from '../explorer/paths.ts'
import { displayPath, foldRowsFromContents, type DiffFile, type DiffRow, type FoldSegment } from './rows.ts'

/** The loaded state of one git diff target. */
export interface GitDiffTarget {
  /** A fetch is in flight (true only while nothing has loaded yet, or after a refresh drops the data). */
  loading: boolean
  error: string | null
  /** The patch text; `''` = the file genuinely has no text change. */
  diffText: string | null
  /** Untracked-file content rendered as a full addition (undefined otherwise). */
  untracked: string | undefined
  /** Re-read the diff (and drop the fold cache) with the next tick. */
  refresh(): void
  /** The on-demand fold loader `DiffFiles` forwards to its rows (undefined without a ref). */
  resolveFold: ((file: DiffFile, segment: FoldSegment) => Promise<readonly DiffRow[]>) | undefined
  /** The displayed side after falling back from an empty staged or unstaged diff. */
  displayedStaged: boolean | undefined
  hunkAction: DiffHunkAction | undefined
  discardHunk?: (index: number, keyboard: boolean) => void
  hunkError: string | null
  hunkStatus: string | null
}

interface DiffLoadTarget {
  ref: SidebarDiffRef | null
  sessionId: string
  cwd: string | undefined
}

interface LoadedDiff {
  load: { target: DiffLoadTarget; tick: number }
  diff: string | null
  error?: string
  untracked?: string
  staged?: boolean
  hunkSnapshot?: string
}

/**
 * Load one git diff target (worktree change or commit patch) and expose its
 * on-demand fold expansion. `ref === null` keeps every value inert.
 */
export function useGitDiffTarget(
  ref: SidebarDiffRef | null,
  scope: SessionScope,
  focusAction?: () => void,
  confirmDiscard?: () => Promise<boolean>,
): GitDiffTarget {
  const [tick, setTick] = useState(0)
  const [result, setResult] = useState<LoadedDiff | null>(null)
  const [hunkBusy, setHunkBusy] = useState(false)
  const [hunkFeedback, setHunkFeedback] = useState<{ target: DiffLoadTarget; kind: 'status' | 'error'; message: string } | null>(null)
  const hunkLock = useRef(false)

  const { sessionId, cwd } = scope
  const repoRoot = ref?.repoRoot
  const gitScope = useMemo<SessionScope>(
    () => ({ sessionId, cwd, ...(repoRoot !== undefined ? { repoRoot } : {}) }),
    [sessionId, cwd, repoRoot],
  )
  const target = useMemo<DiffLoadTarget>(() => ({ ref, sessionId, cwd }), [ref, sessionId, cwd])
  const load = useMemo(() => ({ target, tick }), [target, tick])
  const loaded = result?.load === load ? result : null
  const latestTarget = useRef<DiffLoadTarget | null>(null)
  useLayoutEffect(() => {
    latestTarget.current = target
    return () => { latestTarget.current = null }
  }, [target])

  useEffect(() => {
    if (ref === null) return
    let cancelled = false
    const read = async (): Promise<Omit<LoadedDiff, 'load'>> => {
      if (ref.kind === 'commit') return api.gitCommitDiff(gitScope, ref.hashFull, ref.worktree)

      let staged = ref.staged
      let patch = await api.gitDiff(gitScope, ref.path, staged, ref.worktree)
      if (patch.diff === '') {
        const other = await api.gitDiff(gitScope, ref.path, !staged, ref.worktree)
        if (other.diff !== '') {
          patch = other
          staged = !staged
        }
      }
      if (patch.diff !== '') return { ...patch, staged }

      if (ref.untracked === true && !ref.staged) {
        const text = await api.fsRead(gitScope, resolveSidebarPath(ref.repoRoot ?? ref.worktree ?? cwd, ref.path))
        if (text.kind === 'text') return { diff: '', untracked: text.content }
      }
      return { diff: '' }
    }
    void read().then(
      content => { if (!cancelled) setResult({ load, ...content }) },
      reason => {
        if (!cancelled) setResult({ load, diff: null, error: reason instanceof Error ? reason.message : String(reason) })
      },
    )
    return () => { cancelled = true }
  }, [ref, gitScope, cwd, load])

  // Fold expansion and staging both follow the side that is actually on screen.
  const effectiveStaged = loaded?.staged

  // ── On-demand git fold expansion: a fold's hidden rows come from both
  //    sides' full contents (git.show / fsRead), fetched ONCE per file so
  //    sibling folds share the request, then sliced by each fold's line
  //    ranges. The cache dies with the target or a refresh tick. ────────────
  const foldContents = useRef(new Map<string, Promise<{ old: string; new: string }>>())
  useEffect(() => { foldContents.current = new Map() }, [ref, tick])
  const resolveFold = useMemo(() => {
    if (ref === null) return undefined
    const sidesOf = (file: DiffFile): Promise<{ old: string; new: string }> => {
      // Both sides empty cannot cover a non-empty fold — treat it as a failed
      // fetch so the fold degrades to the unavailable marker instead of
      // silently expanding to nothing (the symptom of a bad rev or path
      // reading null on both sides).
      const ofSides = (oldContent: string | null, newContent: string | null): { old: string; new: string } => {
        if ((oldContent ?? '') === '' && (newContent ?? '') === '') throw new Error('no content on either side')
        return { old: oldContent ?? '', new: newContent ?? '' }
      }
      const fetchSides = async (): Promise<{ old: string; new: string }> => {
        if (ref.kind === 'commit') {
          // The patch's -m --first-parent shape: old side from the parent,
          // new side from the commit (a root commit's parent read fails → '').
          const [oldSide, newSide] = await Promise.all([
            file.oldPath === '/dev/null'
              ? Promise.resolve({ content: null })
              : api.gitShow(gitScope, `${ref.hashFull}^`, displayPath(file.oldPath), ref.worktree),
            file.newPath === '/dev/null'
              ? Promise.resolve({ content: null })
              : api.gitShow(gitScope, ref.hashFull, displayPath(file.newPath), ref.worktree),
          ])
          return ofSides(oldSide.content, newSide.content)
        }
        // Worktree change: staged is HEAD vs index, unstaged is index vs
        // worktree (the worktree side reads the live file).
        const staged = effectiveStaged ?? ref.staged
        if (staged) {
          const [oldSide, newSide] = await Promise.all([
            file.oldPath === '/dev/null'
              ? Promise.resolve({ content: null })
              : api.gitShow(gitScope, 'HEAD', displayPath(file.oldPath), ref.worktree),
            file.newPath === '/dev/null'
              ? Promise.resolve({ content: null })
              : api.gitShow(gitScope, ':0', displayPath(file.newPath), ref.worktree),
          ])
          return ofSides(oldSide.content, newSide.content)
        }
        const [oldSide, worktree] = await Promise.all([
          file.oldPath === '/dev/null'
            ? Promise.resolve({ content: null })
            : api.gitShow(gitScope, ':0', displayPath(file.oldPath), ref.worktree),
          api.fsRead(gitScope, resolveSidebarPath(ref.repoRoot ?? ref.worktree ?? cwd, displayPath(file.newPath))).catch(() => null),
        ])
        return ofSides(oldSide.content, worktree !== null && worktree.kind === 'text' ? worktree.content : null)
      }
      const path = displayPath(file.newPath === '/dev/null' ? file.oldPath : file.newPath)
      let promise = foldContents.current.get(path)
      if (promise === undefined) {
        promise = fetchSides()
        foldContents.current.set(path, promise)
      }
      return promise
    }
    return (file: DiffFile, segment: FoldSegment): Promise<readonly DiffRow[]> =>
      sidesOf(file).then(sides => foldRowsFromContents(segment, sides.old, sides.new))
  }, [ref, gitScope, effectiveStaged, cwd])

  const refresh = useCallback((): void => {
    setHunkFeedback(null)
    setTick(value => value + 1)
  }, [])

  const mutateHunk = async (
    args: { ref: SidebarDiffRef & { kind: 'worktree' }; snapshot: string; staged: boolean; index: number; discard: boolean },
    keyboard: boolean,
  ): Promise<void> => {
    if (hunkLock.current || latestTarget.current !== target) return
    hunkLock.current = true
    if (keyboard) focusAction?.()
    setHunkBusy(true)
    setHunkFeedback({ target, kind: 'status', message: t('loading') })
    try {
      if (args.discard) await api.gitDiscardHunk(gitScope, args.ref.path, args.snapshot, args.index, args.ref.worktree)
      else await api.gitApplyHunk(gitScope, args.ref.path, args.staged, args.snapshot, args.index, args.ref.worktree)
      invalidateGitStatus(sessionId)
      if (latestTarget.current === target) {
        setHunkFeedback({ target, kind: 'status', message: t(args.discard ? 'gitHunkDiscarded' : args.staged ? 'gitHunkUnstaged' : 'gitHunkStaged') })
        setTick(value => value + 1)
      }
    } catch (reason) {
      if (latestTarget.current !== target) return
      const stale = reason instanceof SidebarApiError && reason.code === 'git-hunk-stale'
      const message = stale ? t('gitHunkStale')
        : `${t(args.discard ? 'gitHunkDiscardFailed' : 'gitHunkFailed')}. ${reason instanceof Error ? reason.message : String(reason)}`
      setHunkFeedback({ target, kind: 'error', message })
      if (stale) {
        invalidateGitStatus(sessionId)
        setTick(value => value + 1)
      }
    } finally {
      hunkLock.current = false
      if (latestTarget.current !== null) setHunkBusy(false)
    }
  }

  const discardHunk = async (index: number, keyboard: boolean): Promise<void> => {
    if (ref?.kind !== 'worktree' || effectiveStaged !== false || loaded?.hunkSnapshot === undefined
      || hunkLock.current || latestTarget.current !== target) return
    // Cancel must stop here. Otherwise the finally block could release the
    // operation lock while a confirmed destructive action is still running.
    if (confirmDiscard !== undefined && !await confirmDiscard()) return
    await mutateHunk({ ref, snapshot: loaded.hunkSnapshot, staged: false, index, discard: true }, keyboard)
  }

  const applyHunk = async (index: number, keyboard: boolean): Promise<void> => {
    if (ref?.kind !== 'worktree' || effectiveStaged === undefined || hunkLock.current
      || loaded?.hunkSnapshot === undefined || loaded.staged !== effectiveStaged
      || latestTarget.current !== target) return
    await mutateHunk({ ref, snapshot: loaded.hunkSnapshot, staged: loaded.staged, index, discard: false }, keyboard)
  }
  const hunkAction: DiffHunkAction | undefined = ref?.kind === 'worktree' && loaded?.hunkSnapshot !== undefined && effectiveStaged !== undefined
    ? { label: t(effectiveStaged ? 'unstageHunk' : 'stageHunk'), busy: hunkBusy, apply: (index, keyboard) => { void applyHunk(index, keyboard) } }
    : undefined
  const feedback = hunkFeedback?.target === target ? hunkFeedback : null

  return {
    loading: ref !== null && loaded === null,
    error: loaded?.error ?? null,
    diffText: loaded?.diff ?? null,
    untracked: loaded?.untracked,
    refresh,
    resolveFold,
    displayedStaged: effectiveStaged,
    hunkAction,
    ...(ref?.kind === 'worktree' && effectiveStaged === false && loaded?.hunkSnapshot !== undefined
      ? { discardHunk: (index: number, keyboard: boolean) => { void discardHunk(index, keyboard) } }
      : {}),
    hunkError: feedback?.kind === 'error' ? feedback.message : null,
    hunkStatus: feedback?.kind === 'status' ? feedback.message : null,
  }
}
