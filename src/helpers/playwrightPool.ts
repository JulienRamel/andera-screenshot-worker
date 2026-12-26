import { replaceContext, takeSlot } from '../services/playwright'
import type { BrowserContext } from 'playwright'

type Options = {
  signal?: AbortSignal
  /** False when the task leaves something that only closing the context removes, such as HTTP credentials. */
  reusable?: boolean
}

/** Runs a task in a pooled context. Whatever its outcome, no page or stored data is left to the next task. */
export async function withContext<T>(run: (context: BrowserContext) => Promise<T>, { signal, reusable = true }: Options = {}): Promise<T> {
  const slot = await takeSlot(signal)
  try {
    // A request sent while the previous page was closing may have set a cookie after the cleanup.
    await slot.context.clearCookies()
    const result = await run(slot.context)
    if (reusable) await resetContext(slot.context).catch(() => replaceContext(slot))
    else await replaceContext(slot)
    return result
  } catch (err) {
    // A page may still be loading, or be frozen: only a new context is certain to be clean.
    await replaceContext(slot)
    throw err
  } finally {
    slot.busy = false
  }
}

/** Clears everything a site can store, except the HTTP cache. */
async function resetContext(context: BrowserContext) {
  const [page, ...popups] = context.pages()
  if (popups.length) throw new Error('Unexpected pages')
  // Leaving the site and stopping its service workers first prevents them from writing again after the cleanup.
  const [session] = await Promise.all([context.newCDPSession(page), page.goto('about:blank', { timeout: 1000 })])
  await session.send('ServiceWorker.enable')
  await session.send('ServiceWorker.stopAllWorkers')
  await session.send('Storage.clearDataForOrigin', { origin: '*', storageTypes: 'all' })
  await Promise.all([page.close(), context.clearPermissions()])
}
