const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

Object.assign(process.env, { AUTH_KEY: 'worker', LB_AUTH_KEY: 'lb', GROUP: 'test', SLOTS: '1', LOG_LEVEL: 'info', ALLOW_PRIVATE_ADDRESSES: 'true' })
const { chromium } = require('playwright')
const launch = chromium.launch.bind(chromium)
let browser
chromium.launch = async options => (browser = await launch({ ...options, args: ['--host-resolver-rules=MAP public.test 127.0.0.1'] }))
const { executeFunction, FunctionInputError } = require('@andera-top/worker-core/dist/dynamic/functionRunner')
const { getLogs } = require('@andera-top/worker-core/dist/utils/logger')
const { config } = require('../dist/config')
const { screenshot } = require('../dist/functions/screenshot')
const { isPrivateHost } = require('../dist/helpers/privateNetwork')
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
  if (req.url === '/protected' && !req.headers.authorization) return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }).end()
  if (req.url === '/redirect') return res.writeHead(302, { Location: '/' }).end()
  if (req.url === '/cached.js') res.setHeader('Cache-Control', 'max-age=600')
  res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/html')
  const pages = {
    '/visits': VISITS,
    '/frozen': '<script>setTimeout(() => { for (;;); }, 700)</script>',
    '/popup': '<script>open("/")</script>',
    '/late': '<script>setTimeout(() => (document.body.style.background = "red"), 1500)</script><body>',
  }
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

test('the delay runs once the page is loaded', async () => {
  const [early, late] = [await capture({ url: base + '/late' }), await capture({ url: base + '/late', delay: 1500 })]
  assert.notEqual(early.screenshot, late.screenshot, 'What the page shows during the delay must be captured')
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

test('HTTP credentials of a URL are neither logged nor reused by the next capture', async () => {
  const url = base + '/protected'
  await capture({ url: url.replace('://', '://alice:s3cret@') })
  assert.equal(requests.filter(path => path === '/protected').length, 2)
  requests.splice(0)
  await capture({ url })
  assert.equal(requests.filter(path => path === '/protected').length, 1, 'The browser had no credentials to answer with')
  assert.ok(!getLogs().some(line => line.includes('s3cret')))
})

test('captures queued during a browser crash wait for its restart', async () => {
  const { processInfo } = await browser.newBrowserCDPSession().then(session => session.send('SystemInfo.getProcessInfo'))
  const { id } = processInfo.find(({ type }) => type === 'browser')
  const disconnected = new Promise(resolve => browser.once('disconnected', resolve))
  process.kill(id, 'SIGKILL')
  await disconnected
  const queued = capture({ url: base })
  await assert.rejects(service.status(), /disconnected/)
  await service.start()
  assert.ok((await queued).screenshot)
  assert.deepEqual(await slots(), { freeContexts: 1, busyContexts: 0 })
})

test('invalid options are refused before any request', async () => {
  for (const input of [
    { url: 'nowhere' },
    { url: 'file:///etc/hosts' },
    { url: base, width: 0 },
    { url: base, height: 10.5 },
    { url: base, quality: 101 },
    { url: base, returnType: 'blob' },
  ])
    await assert.rejects(capture(input), FunctionInputError, JSON.stringify(input))
  assert.deepEqual(requests, [])
})

test('private addresses are refused by default', async () => {
  const { port } = server.address()
  const refused = [FunctionInputError, /Private addresses are refused/]
  config.baseWorkerSpecificConfig.allowPrivateAddresses = false
  try {
    for (const host of ['localhost', 'localhost.', '127.0.0.1', '2130706433', '169.254.169.254', '10.1.2.3', '[::1]', '[::ffff:10.0.0.1]', '[fd00::1]'])
      for (const expected of refused) await assert.rejects(capture({ url: `http://${host}:${port}/` }), expected, host)
    assert.deepEqual(requests, [])

    // Names and redirects are only known once connected. A selector must not tell what the page contains.
    for (const path of ['/', '/redirect'])
      for (const waitForSelector of [undefined, 'text=Hello', 'text=Missing'])
        await assert.rejects(capture({ url: `http://public.test:${port}${path}`, waitForSelector }, 5000), refused[1], path)
  } finally {
    config.baseWorkerSpecificConfig.allowPrivateAddresses = true
  }
  for (const host of ['[64:ff9b::a9fe:a9fe]', '[2002:7f00:1::]', '[::7f00:1]', '198.18.0.1', '240.0.0.1']) assert.equal(isPrivateHost(host), true, host)
  for (const host of ['andera.top', '8.8.8.8', '172.32.0.1', '[2606:4700::1111]', '[64:ff9b::808:808]']) assert.equal(isPrivateHost(host), false, host)
})
