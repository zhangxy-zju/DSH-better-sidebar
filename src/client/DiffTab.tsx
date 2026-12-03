/**
 * The diff tab: one change opened from the changes tab, like VSCode's diff
 * editor. A worktree ref loads the file's unified diff (`git diff`, staged or
 * not; untracked files — which git diff never covers — render as a full-file
 * addition from their content), a commit ref loads the commit's full patch
 * (`git.show`-style). The header carries a refresh button because the tab
 * stays mounted while the changes tab's staging/discard operations change the
 * very content it shows. Loading IS the shared `useGitDiffTarget` hook (the
 * changes tab's inline preview runs the same one, so the staged-side and
 * untracked fallbacks and the per-file fold cache cannot drift apart);
 * rendering goes through the shared {@link DiffFiles} renderer.
 */
import { useRef } from 'react'
import { IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionScope } from './api.ts'
import type { SidebarDiffRef } from './state.ts'
import { DiffFiles } from './diff/DiffFiles.tsx'
import { useGitDiffTarget } from './diff/use-git-diff.ts'
import { useHunkDiscardConfirmation } from './diff/use-hunk-discard.tsx'
import { t } from './locales.ts'
import { baseName, resolveSidebarPath } from './paths.ts'
import css from './sidebar.module.css'

export function DiffTab(props: { scope: SessionScope; diff: SidebarDiffRef }) {
  const { scope, diff } = props
  const header = useRef<HTMLDivElement>(null)
  const confirmation = useHunkDiscardConfirmation(diff)
  const { loading, error, diffText, untracked, refresh, resolveFold, hunkAction, discardHunk, hunkError, hunkStatus } =
    useGitDiffTarget(diff, scope, () => { header.current?.focus() }, confirmation.confirm)
  const root = diff.worktree ?? diff.repoRoot
  const shortRoot = root === undefined ? '' : baseName(root)
  const title = diff.kind === 'worktree' ? diff.path : `${diff.hash} ${diff.subject}`
  const label = diff.kind === 'worktree' && shortRoot !== '' ? `${shortRoot} · ${diff.path}` : title
  const hint = diff.kind === 'worktree' ? resolveSidebarPath(root ?? scope.cwd, diff.path) : title

  return (
    <div className={css.gitDiffTab}>
      <div className={css.gitDiffTabHeader} ref={header} tabIndex={-1} role="group" aria-label={label}>
        <span className={css.gitDiffTabTitle} title={hint}>{label}</span>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('refresh')}
          title={t('refresh')}
          onClick={refresh}
        >
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>
      {hunkError !== null && <div className={css.gitError} role="alert">{hunkError}</div>}
      {hunkStatus !== null && <div className={css.gitPlaceholder} role="status">{hunkStatus}</div>}
      {loading && <div className={css.gitPlaceholder}>{t('loading')}</div>}
      {!loading && error !== null && <div className={css.gitError}>{t('diffLoadError')}: {error}</div>}
      {!loading && error === null && diffText !== null && (
        <>
          {untracked !== undefined
            ? <DiffFiles diff="" untrackedPath={diff.kind === 'worktree' ? diff.path : ''} untrackedContent={untracked} />
            : <DiffFiles diff={diffText} resolveFold={resolveFold} hunkAction={hunkAction} discardHunk={discardHunk} />}
          {diffText === '' && untracked === undefined && (
            <div className={css.gitEmpty}>{t('diffEmpty')}</div>
          )}
        </>
      )}
      {confirmation.dialog}
    </div>
  )
}
