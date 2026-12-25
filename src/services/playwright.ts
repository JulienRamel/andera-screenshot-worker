import { defineService } from '@andera-top/worker-core'
import { chromium, Browser, BrowserContext } from 'playwright'
import { config } from '../config'
import { log, error } from '@andera-top/worker-core/dist/utils/logger'

export interface Slot {
  context: BrowserContext
  busy: boolean
}

// Playwright browser instance (shared)
let browser: Browser | null = null

// Context pool. Contexts are reused so that repeated captures of a site benefit from its HTTP cache.
let slots: Slot[] = []

export function takeSlot(): Slot | undefined {
  const slot = slots.find(({ busy }) => !busy)
  if (slot) slot.busy = true
  return slot
}

export async function openContext(): Promise<BrowserContext> {
  if (!browser) throw new Error('Browser not started')
  return browser.newContext({ ignoreHTTPSErrors: config.baseWorkerSpecificConfig.allowIgnoreSslErrors })
}

export default defineService({
  config: { restartOnFailure: true },
  start: async () => {
    try {
      // A failed start is retried without stop(): discard any partial state first.
      await closeBrowser()

      // Launch Chromium (Chrome for Testing)
      browser = await chromium.launch({ headless: true })

      // Create the context pool (slots)
      for (let i = 0; i < config.worker.slots; i++) slots.push({ context: await openContext(), busy: false })

      log(
        '[PLAYWRIGHT]',
        `${config.worker.slots} contexts opened and ready${config.baseWorkerSpecificConfig.allowIgnoreSslErrors ? ' (SSL errors ignored)' : ''}`
      )
    } catch (err: any) {
      error('[PLAYWRIGHT]', 'Failed to launch Playwright/Chromium:', err && err.stack ? err.stack : err)
      throw err
    }
  },
  stop: async () => {
    await closeBrowser()
    log('[PLAYWRIGHT]', 'Closed')
  },
  status: async () => {
    // Throwing marks the service down, so Worker Core stops and restarts it.
    if (!browser?.isConnected()) throw new Error('Browser disconnected')
    const busyContexts = slots.filter(({ busy }) => busy).length
    return { browser: true, freeContexts: slots.length - busyContexts, busyContexts }
  },
}) as any

async function closeBrowser() {
  if (browser) await browser.close().catch(() => {})
  browser = null
  // A new array: tasks still ending keep their own slot, never one of the next pool.
  slots = []
}
