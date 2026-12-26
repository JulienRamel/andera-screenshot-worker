import { defineFunction } from '@andera-top/worker-core'
import { config } from '../config'
import { withContext } from '../helpers/playwrightPool'
import { isPrivateHost, watchPrivateDocuments } from '../helpers/privateNetwork'
import { FunctionInputError } from '@andera-top/worker-core/dist/dynamic/functionRunner'
import { log, warn } from '@andera-top/worker-core/dist/utils/logger'
import { URL } from 'url'

const PRIVATE_ADDRESS_ERROR = '[SCREENSHOT] Private addresses are refused, set ALLOW_PRIVATE_ADDRESSES=true to allow them'

// Validate that the provided URL is well-formed and uses http or https
function parseUrl(urlString: string): URL {
  let url
  try {
    url = new URL(urlString)
  } catch {
    throw new FunctionInputError('[SCREENSHOT] Invalid URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new FunctionInputError('[SCREENSHOT] Only http and https are allowed')
  }
  if (!config.baseWorkerSpecificConfig.allowPrivateAddresses && isPrivateHost(url.hostname)) throw new FunctionInputError(PRIVATE_ADDRESS_ERROR)
  return url
}

// Refuse what Playwright would only reject once the page is captured. These rules are not in the params: the Load Balancer
// only uses Workers with identical params, so changing them would exclude Workers during an update.
function validateOptions(width: number, height: number, returnType: string, quality?: number) {
  if (![width, height].every(size => Number.isInteger(size) && size > 0))
    throw new FunctionInputError('[SCREENSHOT] width and height must be positive integers')
  if (!['base64', 'binary'].includes(returnType)) throw new FunctionInputError('[SCREENSHOT] returnType must be base64 or binary')
  if (quality !== undefined && !(Number.isInteger(quality) && quality >= 0 && quality <= 100))
    throw new FunctionInputError('[SCREENSHOT] quality must be an integer between 0 and 100')
}

export const screenshot = defineFunction({
  params: {
    url: { type: 'string', required: true },
    width: { type: 'number', required: false, default: 1280 },
    height: { type: 'number', required: false, default: 720 },
    returnType: { type: 'string', required: false, default: 'base64' },
    waitForSelector: { type: 'string', required: false },
    imageMimeType: { type: 'string', required: false, default: 'image/jpeg', enum: ['image/png', 'image/jpeg'] },
    quality: { type: 'number', required: false },
    delay: { type: 'number', required: false },
  },
  config: {
    timeout: 30000,
    logResult: false,
  },
  handler: async (params, context) => {
    // Extract and validate input parameters
    const { url, width, height, returnType = 'base64', waitForSelector, imageMimeType = 'image/jpeg', quality, delay } = params
    const loggedUrl = parseUrl(url)
    const hasCredentials = !!(loggedUrl.username || loggedUrl.password)
    loggedUrl.username = loggedUrl.password = ''

    // Determine the image type for Playwright ('png' or 'jpeg'). Quality is only used for JPEG
    const imageType: 'png' | 'jpeg' = imageMimeType === 'image/jpeg' ? 'jpeg' : 'png'
    validateOptions(width, height, returnType, imageType === 'jpeg' ? quality : undefined)

    log(
      '[SCREENSHOT]',
      `Taking screenshot: url=${loggedUrl}, width=${width}, height=${height}, imageType=${imageType}, waitForSelector=${waitForSelector}, quality=${quality}, delay=${delay}`
    )

    const timeoutMs = screenshot.config?.timeout ?? 30000
    let stop!: (reason: Error) => void
    const stopped = new Promise<never>((_, reject) => (stop = reject))
    // It may be rejected before anything waits for it: this must not crash the Worker
    stopped.catch(() => {})
    // Worker Core aborts the signal at the timeout. The slot stays taken until this handler ends, so it must stop at once.
    context?.signal.addEventListener(
      'abort',
      () => {
        warn('[SCREENSHOT]', `Timeout reached: url=${loggedUrl}`)
        stop(new Error('[SCREENSHOT] Screenshot timeout'))
      },
      { once: true }
    )

    return withContext(
      browserContext => {
        const capture = async () => {
          const page = await browserContext.newPage()
          // Stopping at the first private document also hides whether waitForSelector matched its content
          const addressesChecked = config.baseWorkerSpecificConfig.allowPrivateAddresses
            ? undefined
            : watchPrivateDocuments(page, () => stop(new FunctionInputError(PRIVATE_ADDRESS_ERROR)))

          // Set the viewport size
          await page.setViewportSize({ width, height })

          // Navigate to the target URL
          await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs })

          // Optionally wait for a selector to appear
          if (waitForSelector) {
            await page.waitForSelector(waitForSelector, { timeout: timeoutMs })
          }

          // Optional delay once the page is loaded, for example to let an animation end
          if (delay && delay > 0) {
            await new Promise(resolve => setTimeout(resolve, delay))
          }

          const image = await page.screenshot({ type: imageType, quality: imageType === 'jpeg' ? quality : undefined, timeout: timeoutMs })
          await addressesChecked?.()
          return { screenshot: image.toString(returnType) }
        }
        return Promise.race([capture(), stopped])
      },
      // Chromium remembers HTTP credentials until the context is closed
      { signal: context?.signal, reusable: !hasCredentials }
    )
  },
})
