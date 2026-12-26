import { lookup } from 'dns/promises'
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
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  // Multicast and reserved
  ['224.0.0.0', 3],
] as const) {
  privateRanges.addSubnet(network, prefix, 'ipv4')
  // The same addresses written in IPv6, or reached through NAT64
  for (const translation of ['::', '::ffff:0:', '64:ff9b::']) privateRanges.addSubnet(translation + network, 96 + prefix, 'ipv6')
}
for (const [network, prefix] of [
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  privateRanges.addSubnet(network, prefix, 'ipv6')

const proxies = ['http_proxy', 'https_proxy', 'all_proxy'].flatMap(name => process.env[name] || process.env[name.toUpperCase()] || [])

const withoutBrackets = (host: string) => host.replace(/^\[|\]$/g, '')

/** Tells whether a host is private without resolving it: names are checked once connected. */
export function isPrivateHost(hostname: string): boolean {
  const host = withoutBrackets(hostname).replace(/\.$/, '')
  const family = isIP(host)
  if (!family) return host === 'localhost' || host.endsWith('.localhost')
  return privateRanges.check(host, family === 6 ? 'ipv6' : 'ipv4')
}

/** Behind a proxy, Chromium only knows the address of that proxy, which is often private: the proxy must do the rest. */
async function isProxy(ipAddress: string, port: number): Promise<boolean> {
  for (const proxy of proxies) {
    const url = new URL(proxy.includes('://') ? proxy : `http://${proxy}`)
    const proxyPort = Number(url.port || { 'http:': 80, 'https:': 443 }[url.protocol] || 1080)
    if (proxyPort !== port) continue
    const addresses = await lookup(withoutBrackets(url.hostname), { all: true })
    if (addresses.some(({ address }) => address === withoutBrackets(ipAddress))) return true
  }
  return false
}

/**
 * Watches the address every document of a page really comes from, redirects included. This adds no request and no wait.
 * Chromium itself keeps public pages from loading private images, scripts, frames or data.
 * Calls `onPrivate` as soon as one is private; the returned function waits for the checks still running.
 */
export function watchPrivateDocuments(page: Page, onPrivate: () => void): () => Promise<unknown> {
  const checks: Promise<void>[] = []
  page.on('response', response => {
    if (!response.request().isNavigationRequest()) return
    checks.push(
      response
        .serverAddr()
        .then(async address => {
          if (address && isPrivateHost(address.ipAddress) && !(await isProxy(address.ipAddress, address.port).catch(() => false))) onPrivate()
        })
        // The page closed in the meantime.
        .catch(() => {})
    )
  })
  return () => Promise.all(checks)
}
