/**
 * The sidebar's ONE polling loop: every timed client fetch — subagent live
 * previews, side-chat transcript deltas, git status, session ops — funnels
 * here so the cancellation-safety rules are written once instead of four
 * times. The contract every poller gets:
 *
 * - While `enabled`, the task can run on the chosen cadence. Scope changes
 *   restart the loop. For self-scheduling callers, a `repeat` change requests
 *   a fresh read within the same scope and preserves any in-flight request.
 * - Each enabled run owns ONE AbortSignal for its whole lifetime; teardown
 *   (unmount, `enabled` flip, identity change) aborts it AND stops all
 *   scheduling. A task whose fetch settles late must check the signal
 *   before writing state: an aborted fetch is NOT guaranteed to reject
 *   (the transport may deliver the response anyway), so the signal is the
 *   only reliable staleness guard.
 * - A failed read keeps the previous result. Active loops retry on schedule.
 *   The returned callback refreshes an enabled self-scheduling scope.
 */
import { useCallback, useEffect, useRef } from 'react'

/** One poll tick. See the module doc for the signal contract. */
export type PollingTask = (signal: AbortSignal) => Promise<void>

export interface UsePollingOptions {
  /** Tick cadence in milliseconds. */
  intervalMs: number
  /**
   * Scheduling mode. `'fixed-interval'` (default) fires ticks on a plain
   * `setInterval` cadence — an in-flight task never delays the next tick,
   * overlapping tasks guard their own writes (abort controllers or
   * generation counters inside the task). `'self-scheduling'` arms the next
   * tick only after the previous task settles: at most ONE request in
   * flight, ever, so a slow host never sees request storms.
   */
  mode?: 'fixed-interval' | 'self-scheduling'
  /** Run one task immediately when the poller (re)starts, before the first
   * scheduled tick. */
  immediate?: boolean
  /** Repeat self-scheduled reads. Changing this also requests an immediate read. */
  repeat?: boolean
}

export function usePolling(
  enabled: boolean,
  task: PollingTask,
  { intervalMs, mode = 'fixed-interval', immediate = false, repeat = true }: UsePollingOptions,
): () => void {
  const repeating = useRef(repeat)
  const requestRefresh = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    if (repeating.current === repeat) return
    repeating.current = repeat
    requestRefresh.current?.()
  }, [repeat])

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    if (mode === 'self-scheduling') {
      let timer: number | undefined
      let inFlight = false
      let refreshPending = false
      function schedule(): void {
        timer = window.setTimeout(() => {
          timer = undefined
          void tick()
        }, intervalMs)
      }
      async function tick(): Promise<void> {
        inFlight = true
        try {
          await task(controller.signal)
        } catch {
          // Keep the last view. Active polling retries on its next tick.
        }
        inFlight = false
        if (controller.signal.aborted) return
        if (refreshPending) {
          refreshPending = false
          void tick()
        } else if (repeating.current) {
          schedule()
        }
      }
      requestRefresh.current = () => {
        if (timer !== undefined) {
          window.clearTimeout(timer)
          timer = undefined
        }
        if (inFlight) refreshPending = true
        else void tick()
      }
      if (immediate) void tick()
      else if (repeating.current) schedule()
      return () => {
        requestRefresh.current = undefined
        if (timer !== undefined) window.clearTimeout(timer)
        controller.abort()
      }
    }
    const run = (): void => {
      // A failed tick keeps the last view; the next tick retries.
      task(controller.signal).catch(() => {})
    }
    if (immediate) run()
    const timer = window.setInterval(run, intervalMs)
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
    // Option primitives only: a churned options object must not restart the loop.
  }, [enabled, task, intervalMs, mode, immediate])

  return useCallback(() => { requestRefresh.current?.() }, [])
}
