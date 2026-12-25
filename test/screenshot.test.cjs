const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

Object.assign(process.env, { AUTH_KEY: 'worker', LB_AUTH_KEY: 'lb', GROUP: 'test', SLOTS: '1', LOG_LEVEL: 'error', ALLOW_PRIVATE_ADDRESSES: 'true' })
const { chromium } = require('playwright')
const { executeFunction } = require('@andera-top/worker-core/dist/dynamic/functionRunner')
const { config } = require('../dist/config')
const { screenshot } = require('../dist/functions/screenshot')
const { isPrivateHost, watchPrivateDocuments } = require('../dist/helpers/privateNetwork')
const service = require('../dist/services/playwright').default

const requests = []
const VISITS = `<title></title><body><script src="/cached.js"></script><script>
  navigator.serviceWorker.register('/sw.js')
  const visits = Number(localStorage.visits || 0) + 1
  localStorage.visits = visits
  setInterval(() => (localStorage.visits = visits), 0)
  fetch('/visits?' + visits)
</script>`
const server = http.createServer((req, res) => {
  requests.push(req.url)
  if (req.url === '/hang') return
  if (req.url === '/redirect') return res.writeHead(302, { Location: '/' }).end()
  if (req.url === '/cached.js') res.setHeader('Cache-Control', 'max-age=600')
  res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/html')
  const pages = { '/visits': VISITS, '/frozen': '<script>setTimeout(() => { for (;;); }, 700)</script>', '/popup': '<script>open("/")</script>' }
  res.end(pages[req.url] ?? (req.url.endsWith('.js') ? '' : '<h1>Hello</h1>'))
})
let base

const capture = (input, timeout = 30000) => executeFunction({ ...screenshot, config: { ...screenshot.config, timeout } }, input)
const slots = async () => {
  const { freeContexts, busyContexts } = await service.status()
  return { freeContexts, busyContexts }
}

before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = 'http://localhost:' + server.address().port
  await service.start()
})
after(async () => {
  await service.stop()
  server.closeAllConnections()
  server.close()
})
beforeEach(() => requests.splice(0))

test('captures come back in the requested format', async () => {
  const jpeg = Buffer.from((await capture({ url: base, width: 300, height: 200 })).screenshot, 'base64')
  assert.equal(jpeg.subarray(0, 3).toString('hex'), 'ffd8ff')
  const png = Buffer.from(
    (await capture({ url: base, width: 300, height: 200, returnType: 'binary', imageMimeType: 'image/png', quality: 50 })).screenshot,
    'binary'
  )
  assert.equal(png.subarray(1, 4).toString(), 'PNG')
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [300, 200])
})

test('nothing a site stores reaches the next capture, except the HTTP cache', async () => {
  await capture({ url: base + '/visits' })
  await capture({ url: base + '/visits' })
  assert.deepEqual(
    requests.filter(url => url.startsWith('/visits?')),
    ['/visits?1', '/visits?1']
  )
  assert.equal(requests.filter(url => url === '/cached.js').length, 1)
})

test('a failed, frozen or timed out capture frees its slot at once', async () => {
  for (const input of [{ url: base + '/hang' }, { url: base, waitForSelector: '#missing' }, { url: base, delay: 4000 }]) {
    const failure = await capture(input, 1500).catch(err => err)
    assert.equal(failure.name, 'FunctionTimeoutError')
    await failure.completion
    assert.deepEqual(await slots(), { freeContexts: 1, busyContexts: 0 })
  }
  await capture({ url: base + '/frozen' }, 3000).catch(err => err.completion)
  await assert.rejects(capture({ url: base, waitForSelector: '][' }), /selector/i)
  await capture({ url: base + '/popup' })
  assert.ok((await capture({ url: base })).screenshot)
  assert.deepEqual(await slots(), { freeContexts: 1, busyContexts: 0 })
})

test('private addresses are refused by default', async () => {
  config.baseWorkerSpecificConfig.allowPrivateAddresses = false
  try {
    for (const host of ['localhost', '127.0.0.1', '2130706433', '169.254.169.254', '10.1.2.3', '[::1]', '[::ffff:10.0.0.1]', '[fd00::1]'])
      await assert.rejects(capture({ url: `http://${host}:${server.address().port}/` }), /Private addresses are refused/, host)
  } finally {
    config.baseWorkerSpecificConfig.allowPrivateAddresses = true
  }
  assert.deepEqual(requests, [])
  for (const host of ['andera.top', '8.8.8.8', '172.32.0.1', '[2606:4700::1111]']) assert.equal(isPrivateHost(host), false, host)
})

test('a public name that leads to a private address is detected, redirects and scripts included', async () => {
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP public.test 127.0.0.1'] })
  try {
    for (const path of ['/', '/redirect']) {
      const page = await browser.newPage()
      const reachedPrivateAddress = watchPrivateDocuments(page)
      assert.equal(await reachedPrivateAddress(), false)
      await page.goto(`http://public.test:${server.address().port}${path}`)
      assert.equal(await reachedPrivateAddress(), true)
      await page.close()
    }
  } finally {
    await browser.close()
  }
})
