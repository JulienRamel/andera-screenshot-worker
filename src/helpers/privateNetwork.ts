import { BlockList, isIP } from 'net'
import type { Page } from 'playwright'

const privateRanges = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  privateRanges.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
] as const)
  privateRanges.addSubnet(network, prefix, 'ipv6')

// Chromium then connects to the proxy: which addresses can be reached is up to that proxy.
const usesProxy = ['http_proxy', 'https_proxy', 'all_proxy'].some(name => process.env[name] || process.env[name.toUpperCase()])

/** Tells whether a host is private without resolving it: names are checked once connected. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  if (!family) return host === 'localhost' || host.endsWith('.localhost')
  return privateRanges.check(host, family === 6 ? 'ipv6' : 'ipv4')
}

/**
 * Watches the address every document of a page really comes from, redirects included. This adds no request and no wait.
 * Chromium itself keeps public pages from loading private images, scripts, frames or data.
 */
export function watchPrivateDocuments(page: Page): () => Promise<boolean> {
  const checks: Promise<boolean>[] = []
  if (!usesProxy) {
    page.on('response', response => {
      if (!response.request().isNavigationRequest()) return
      checks.push(
        response.serverAddr().then(
          address => !!address && isPrivateHost(address.ipAddress),
          () => false
        )
      )
    })
  }
  return async () => (await Promise.all(checks)).includes(true)
}
