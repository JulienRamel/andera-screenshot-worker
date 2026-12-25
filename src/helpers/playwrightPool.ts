import { openContext, takeSlot, Slot } from '../services/playwright'
import { warn } from '@andera-top/worker-core/dist/utils/logger'
import type { BrowserContext } from 'playwright'

/** Runs a task in a pooled context. Whatever its outcome, no page or stored data is left to the next task. */
export async function withContext<T>(run: (context: BrowserContext) => Promise<T>): Promise<T> {
  const slot = takeSlot()
  if (!slot) throw new Error('[SCREENSHOT] No free Playwright context available')
  try {
    const result = await run(slot.context)
    await resetContext(slot.context).catch(() => replaceContext(slot))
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
  // Leaving the site first prevents it from writing again after the cleanup.
  const [session] = await Promise.all([context.newCDPSession(page), page.goto('about:blank', { timeout: 1000 })])
  await session.send('Storage.clearDataForOrigin', { origin: '*', storageTypes: 'all' })
  await Promise.all([page.close(), context.clearPermissions()])
}

async function replaceContext(slot: Slot) {
  try {
    await slot.context.close()
    slot.context = await openContext()
  } catch (err) {
    warn('[PLAYWRIGHT]', 'Failed to replace a context:', err)
  }
}
