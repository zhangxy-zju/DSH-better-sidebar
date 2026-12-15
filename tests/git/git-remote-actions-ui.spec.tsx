/**
 * The More Actions menu's Push / Pull affordances (the AI commit-message
 * suggestion is pinned by `git-suggest.spec.tsx`).
 *
 * These pin the WIRING the host routes cannot see — which args each action
 * sends (scope, selected checkout) and that its failure lands on the footer's
 * ONE status line, the same channel commit / stage failures use
 * (`changes-tab.spec.tsx` pins that placement).
 *
 * The copy assertions go through `t()`, so they follow the active locale
 * rather than pinning one language's strings.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { GitLens } from '../../src/client/changes/GitLens.tsx'
import { api, SidebarApiError, type GitStatusResult, type GitWorktree } from '../../src/client/shell/api.ts'
import type { SidebarDiffRef } from '../../src/client/shell/state.ts'
import { t } from '../../src/client/locales/index.ts'

import { setupReactAct } from '../test-utils.ts'
setupReactAct()

const MAIN = 'C:/repo/main'

/** Install one inventory whose status carries `entries`. */
function mockGit(entries: Array<{ path: string; xy: string }>): void {
  vi.spyOn(api, 'gitWorktrees').mockResolvedValue([
    { path: MAIN, branch: 'main', current: true, changes: entries.length },
  ] as GitWorktree[])
  vi.spyOn(api, 'gitStatus').mockResolvedValue({ isRepo: true, branch: 'main', entries } as GitStatusResult)
  vi.spyOn(api, 'gitBranch').mockResolvedValue({ current: 'main', names: ['main'] })
  // The lens's history surface is the Graph section (#969): a quiet page.
  vi.spyOn(api, 'gitGraph').mockResolvedValue({
    isRepo: true, root: MAIN, entries: [], branches: [], hasMore: false, snapshot: 'one',
  })
}

function mountGit(root: Root, onClearPreview?: () => void, selectedRef: SidebarDiffRef | null = null): void {
  act(() => {
    root.render(createElement(GitLens, {
      scope: { sessionId: 'session', cwd: MAIN },
      onOpenFile: () => {},
      onPreview: () => {},
      selectedRef,
      visible: true,
      onClearPreview,
    }))
  })
}

async function flushEffects(): Promise<void> {
  // The refresh chain (inventory → branches/log → state) is several promise
  // hops deep, so a shallow flush asserts on rows still in flight.
  for (let round = 0; round < 5; round += 1) await act(async () => { await Promise.resolve() })
}

function makeRoot(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div')
  document.body.append(container)
  return { container, root: createRoot(container) }
}

/** Push/Pull live in the native, portaled More Actions menu. */
async function selectRemoteAction(container: HTMLElement, label: string): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('gitMoreActions')}"]`)
  if (trigger === null) throw new Error('More Actions button not found')
  act(() => { trigger.click() })
  const item = [...document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
    .find(candidate => candidate.textContent === label)
  if (item === undefined) throw new Error(`remote menu action not found: ${label}`)
  expect(container.contains(item)).toBe(false)
  await act(async () => { item.click() })
  await flushEffects()
}

/** One rendered error line of the footer. */
function errorLine(container: HTMLElement, text: string): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>('[role="alert"]')]
    .find(node => (node.textContent ?? '').includes(text))
    ?.closest<HTMLElement>('[data-kind="error"]') ?? undefined
}

beforeEach(() => {
  Object.defineProperty(globalThis.navigator, 'language', { value: 'zh-CN', configurable: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('GitLens More Actions menu: remote actions', () => {
  it('fetches, pushes and pulls the selected checkout, reporting failures on the same status line', async () => {
    mockGit([{ path: 'src/a.ts', xy: ' M' }])
    let completeFetch: () => void = () => { throw new Error('Fetch did not start') }
    const fetch = vi.spyOn(api, 'gitFetch').mockImplementation(() => new Promise(resolve => {
      completeFetch = () => { resolve({ ok: true }) }
    }))
    const push = vi.spyOn(api, 'gitPush').mockResolvedValue({ ok: true })
    const pull = vi.spyOn(api, 'gitPull').mockRejectedValue(new Error('Not possible to fast-forward'))

    const { container, root } = makeRoot()
    try {
      mountGit(root)
      await flushEffects()

      await selectRemoteAction(container, t('gitFetch'))
      expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'session' }), MAIN)
      const status = container.querySelector('[data-git-footer] [role="status"]')
      expect(status?.textContent).toBe(t('gitFetchPending'))
      await act(async () => { completeFetch() })
      await flushEffects()
      expect(container.querySelector('[data-git-footer] [role="status"]')?.textContent).toBe(t('gitFetchDone'))
      expect(pull).not.toHaveBeenCalled()
      expect(push).not.toHaveBeenCalled()

      await selectRemoteAction(container, t('push'))
      expect(push).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session' }), MAIN)

      await selectRemoteAction(container, t('pull'))
      expect(pull).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session' }), MAIN)
      const error = errorLine(container, `${t('pullError')}: Not possible to fast-forward`)
      expect(error).toBeDefined()
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1)
      expect(container.querySelector('[data-git-footer]')!.contains(error!)).toBe(true)

      const output = ['error: would be overwritten by merge:', ...Array.from({ length: 100 }, (_, n) => `\tpath/${n}.png`)].join('\n')
      pull.mockRejectedValueOnce(new SidebarApiError('git-pull-working-tree', output))
      await selectRemoteAction(container, t('pull'))
      const blocked = errorLine(container, t('gitPullWorkingTree'))!
      const details = blocked.querySelector<HTMLDetailsElement>('details')!
      expect(details.open).toBe(false)
      expect(details.querySelector('pre')?.textContent).toBe(output)
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1)
      const dismiss = blocked.querySelector<HTMLButtonElement>(`button[aria-label="${t('dismiss')}"]`)
      expect(dismiss).not.toBeNull()
      act(() => { dismiss!.click() })
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('confirms before discarding mixed directories and untracked files', async () => {
    mockGit([{ path: 'src/a.ts', xy: ' M' }, { path: 'src/new.txt', xy: '??' }, { path: 'new/file.txt', xy: '??' }])
    const tracked = vi.spyOn(api, 'gitDiscard').mockResolvedValue({ ok: true })
    const untracked = vi.spyOn(api, 'gitDiscardUntracked').mockResolvedValue({ ok: true })
    const clearPreview = vi.fn()
    const { container, root } = makeRoot()
    const actions = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>(`button[aria-label="${t('discard')}"]`)]
    const confirm = () => [...document.querySelectorAll('button')].find(button => button.textContent === t('discard'))!
    const cancel = () => [...document.querySelectorAll('button')].find(button => button.textContent === t('cancel'))!
    try {
      mountGit(root, clearPreview, { kind: 'worktree', path: 'new/file.txt', staged: false })
      await flushEffects()
      const group = container.querySelector('[data-group="unstaged"]')!
      const directory = group.querySelector('[data-row="src"]')!
      await act(async () => { actions(directory)[0]!.click() })
      await flushEffects()
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(t('discardUntrackedDesc', { path: 'src' }))
      await act(async () => { cancel().click() })
      await flushEffects()
      expect(tracked).not.toHaveBeenCalled()
      expect(untracked).not.toHaveBeenCalled()

      await act(async () => { actions(directory)[0]!.click() })
      await act(async () => { confirm().click() })
      await flushEffects()
      expect(tracked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'session' }), 'src/a.ts', MAIN)
      expect(untracked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'session' }), 'src/new.txt', MAIN)

      const file = group.querySelector('[data-row="new/file.txt"]')!
      await act(async () => { actions(file)[0]!.click() })
      await flushEffects()
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(t('discardUntrackedDesc', { path: 'new/file.txt' }))
      await act(async () => { confirm().click() })
      await flushEffects()
      expect(untracked).toHaveBeenNthCalledWith(2, expect.objectContaining({ sessionId: 'session' }), 'new/file.txt', MAIN)
      expect(clearPreview).toHaveBeenCalled()
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })
})
