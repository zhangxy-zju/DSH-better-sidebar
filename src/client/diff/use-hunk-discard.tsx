import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '../locales/index.ts'
import { ConfirmDialog } from '../ui/index.ts'

/** One confirmation owned by the mounted diff target. Closing it or switching
 *  targets resolves false, so a queued click can never discard another file. */
export function useHunkDiscardConfirmation(target: unknown): {
  confirm: () => Promise<boolean>
  dialog: ReactNode
} {
  const [open, setOpen] = useState(false)
  const resolve = useRef<((allowed: boolean) => void) | null>(null)

  const answer = (allowed: boolean): void => {
    const current = resolve.current
    resolve.current = null
    setOpen(false)
    current?.(allowed)
  }

  useEffect(() => {
    setOpen(false)
    resolve.current?.(false)
    resolve.current = null
  }, [target])

  const confirm = useCallback(() => {
    if (resolve.current !== null) return Promise.resolve(false)
    setOpen(true)
    return new Promise<boolean>((done) => {
      resolve.current = done
    })
  }, [])

  const dialog = <ConfirmDialog
    open={open}
    title={t('discardHunkTitle')}
    description={t('discardHunkDesc')}
    confirmLabel={t('discardHunk')}
    cancelLabel={t('cancel')}
    danger
    onConfirm={() => { answer(true) }}
    onClose={() => { answer(false) }} />
  return { confirm, dialog }
}
