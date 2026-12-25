import { defineFunction } from '@andera-top/worker-core'
import { config } from '../config'
import { withContext } from '../helpers/playwrightPool'
import { isPrivateHost, watchPrivateDocuments } from '../helpers/privateNetwork'
import { log } from '@andera-top/worker-core/dist/utils/logger'
import { URL } from 'url'

const PRIVATE_ADDRESS_ERROR = '[SCREENSHOT] Private addresses are refused, set ALLOW_PRIVATE_ADDRESSES=true to allow them'

// Validate that the provided URL is well-formed and uses http or https
function validateUrlBasic(urlString: string) {
  let url
  try {
    url = new URL(urlString)
  } catch {
    throw new Error('[SCREENSHOT] Invalid URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('[SCREENSHOT] Only http and https are allowed')
  }
  if (!config.baseWorkerSpecificConfig.allowPrivateAddresses && isPrivateHost(url.hostname)) throw new Error(PRIVATE_ADDRESS_ERROR)
}

// Format the screenshot result according to the requested returnType
function formatScreenshotResult(image: Buffer, returnType: string) {
  if (returnType !== 'binary' && returnType !== 'base64') throw new Error('Unexpected returnType')
  return { screenshot: image.toString(returnType) }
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
    validateUrlBasic(url)

    // Determine the image type for Playwright ('png' or 'jpeg')
    let imageType: 'png' | 'jpeg' = imageMimeType === 'image/jpeg' ? 'jpeg' : 'png'

    log(
      '[SCREENSHOT]',
      `Taking screenshot: url=${url}, width=${width}, height=${height}, imageType=${imageType}, waitForSelector=${waitForSelector}, quality=${quality}, delay=${delay}`
    )

    const timeoutMs = screenshot.config?.timeout ?? 30000
    // Worker Core aborts the signal at the timeout. The slot stays taken until this handler ends, so it must stop at once.
    const aborted = new Promise<never>((_, reject) => {
      context?.signal.addEventListener('abort', () => reject(new Error('[SCREENSHOT] Screenshot timeout')), { once: true })
    })

    return withContext(browserContext => {
      const capture = async () => {
        // Optional delay before taking the screenshot
        if (delay && delay > 0) {
          await new Promise(resolve => setTimeout(resolve, delay))
        }

        const page = await browserContext.newPage()
        const reachedPrivateAddress = config.baseWorkerSpecificConfig.allowPrivateAddresses ? undefined : watchPrivateDocuments(page)

        // Set the viewport size
        await page.setViewportSize({ width: Number(width), height: Number(height) })

        // Navigate to the target URL
        await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs })

        // Optionally wait for a selector to appear
        if (waitForSelector) {
          await page.waitForSelector(waitForSelector, { timeout: timeoutMs })
        }

        // Quality is only used for JPEG
        const image = await page.screenshot({ type: imageType, quality: imageType === 'jpeg' ? quality : undefined, timeout: timeoutMs })
        if (await reachedPrivateAddress?.()) throw new Error(PRIVATE_ADDRESS_ERROR)
        return formatScreenshotResult(image, returnType)
      }
      return Promise.race([capture(), aborted])
    })
  },
})
