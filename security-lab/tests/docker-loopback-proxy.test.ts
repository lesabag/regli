// Policy tests for security-lab/scripts/docker-loopback-proxy.py. No Docker needed: the
// real proxy runs against a fake upstream unix socket that records exactly what would
// have reached the Docker daemon. setup-lab.sh runs this before any lab container exists.
//   node --test --experimental-strip-types security-lab/tests/docker-loopback-proxy.test.ts

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

// Override only to prove the tests detect a weakened proxy.
const PROXY = process.env.REGLI_PROXY_UNDER_TEST ?? join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'docker-loopback-proxy.py')
const dir = mkdtempSync(join(tmpdir(), 'regli-proxy-test-'))
const upstreamSock = join(dir, 'upstream.sock')
const proxySock = join(dir, 'proxy.sock')
let upstream: Server
let proxy: ChildProcess
let received: string[] = []

before(async () => {
  upstream = createServer((c) => {
    let data = ''
    c.on('data', (d) => {
      data += d.toString('latin1')
      // Answer once a full head arrived; the proxy forwards one request per connection.
      if (data.includes('\r\n\r\n')) {
        const [head, body] = data.split('\r\n\r\n')
        const len = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0)
        if (body.length >= len) {
          received.push(data)
          c.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}')
        }
      }
    })
  })
  await new Promise<void>((r) => upstream.listen(upstreamSock, r))
  proxy = spawn('python3', ['-I', '-B', PROXY, proxySock, upstreamSock], { stdio: ['ignore', 'ignore', 'ignore'] })
  for (let i = 0; i < 50 && !existsSync(proxySock); i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(existsSync(proxySock), 'proxy did not start')
})

after(() => {
  proxy?.kill('SIGKILL')
  upstream?.close()
  rmSync(dir, { recursive: true, force: true })
})

function raw(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createConnection(proxySock)
    let out = ''
    s.on('data', (d) => (out += d.toString('latin1')))
    s.on('end', () => resolve(out))
    s.on('error', reject)
    s.setTimeout(5000, () => { s.destroy(); resolve(out) })
    s.write(request)
  })
}

function post(target: string, body: string, extraHeaders = ''): Promise<string> {
  return raw(`POST ${target} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\n${extraHeaders}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

const create = (hostConfig: unknown) => JSON.stringify({ Image: 'x', HostConfig: hostConfig })
const status = (res: string) => Number(res.split(' ')[1])

async function expectRejected(label: string, send: () => Promise<string>) {
  received = []
  const res = await send()
  assert.equal(status(res), 403, `${label}: ${res.split('\r\n')[0]}`)
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(received, [], `${label}: request reached Docker`)
}

test('socket is private (0600)', () => {
  assert.equal(statSync(proxySock).mode & 0o777, 0o600)
})

test('empty HostIp is pinned to 127.0.0.1 before Docker sees the create request', async () => {
  received = []
  const res = await post('/v1.47/containers/create?name=a', create({ PortBindings: { '5432/tcp': [{ HostIp: '', HostPort: '55322' }], '8000/tcp': [{ HostPort: '55321' }] } }))
  assert.equal(status(res), 200)
  assert.equal(received.length, 1)
  const body = JSON.parse(received[0].split('\r\n\r\n')[1])
  assert.deepEqual(body.HostConfig.PortBindings, { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55322' }], '8000/tcp': [{ HostIp: '127.0.0.1', HostPort: '55321' }] })
  assert.match(received[0], /\r\nConnection: close\r\n/i)
})

test('explicit 127.0.0.1 binding passes unchanged', async () => {
  received = []
  assert.equal(status(await post('/containers/create', create({ PortBindings: { '1/tcp': [{ HostIp: '127.0.0.1', HostPort: '1' }] } }))), 200)
  assert.equal(received.length, 1)
})

for (const ip of ['0.0.0.0', '::', '::1', '192.168.1.10', '127.0.0.1 ', '0']) {
  test(`binding to ${JSON.stringify(ip)} is rejected`, () =>
    expectRejected(ip, () => post('/containers/create', create({ PortBindings: { '1/tcp': [{ HostIp: ip, HostPort: '1' }] } }))))
}

test('PublishAllPorts, host networking, malformed bodies are rejected', async () => {
  await expectRejected('PublishAllPorts', () => post('/containers/create', create({ PublishAllPorts: true })))
  await expectRejected('host network', () => post('/containers/create', create({ NetworkMode: 'HOST' })))
  await expectRejected('not json', () => post('/containers/create', '{'))
  await expectRejected('array', () => post('/containers/create', '[]'))
  await expectRejected('bindings not list', () => post('/containers/create', create({ PortBindings: { '1/tcp': { HostIp: '0.0.0.0' } } })))
})

test('case-variant and duplicate JSON keys (Go decodes case-insensitively) are rejected', async () => {
  await expectRejected('hostconfig', () => post('/containers/create', JSON.stringify({ Image: 'x', hostconfig: { PortBindings: { '1/tcp': [{ HostIp: '0.0.0.0' }] } } })))
  await expectRejected('portbindings', () => post('/containers/create', create({ portbindings: { '1/tcp': [{ HostIp: '0.0.0.0' }] } })))
  await expectRejected('hostip', () => post('/containers/create', create({ PortBindings: { '1/tcp': [{ hostip: '0.0.0.0' }] } })))
  await expectRejected('publishallports', () => post('/containers/create', create({ publishAllPorts: true })))
  await expectRejected('networkmode', () => post('/containers/create', create({ networkmode: 'host' })))
  await expectRejected('duplicate HostConfig', () => post('/containers/create', '{"Image":"x","HostConfig":{},"HostConfig":{"PortBindings":{"1/tcp":[{"HostIp":"0.0.0.0"}]}}}'))
  await expectRejected('duplicate HostIp', () => post('/containers/create', create({}).replace('{}', '{"PortBindings":{"1/tcp":[{"HostIp":"127.0.0.1","HostIp":"0.0.0.0"}]}}')))
})

test('non-canonical request targets are rejected', async () => {
  const body = create({ PortBindings: { '1/tcp': [{ HostIp: '0.0.0.0' }] } })
  for (const target of ['http://docker/containers/create', '/containers/%63reate', '//containers/create', '/v1.47//containers/create', '/x/../containers/create', '/./containers/create', '/containers\\create']) {
    await expectRejected(target, () => post(target, body))
  }
  await expectRejected('lower-case method', () => raw(`post /containers/create HTTP/1.1\r\nHost: d\r\nContent-Length: ${body.length}\r\n\r\n${body}`))
})

test('start-time HostConfig and swarm endpoints are rejected', async () => {
  await expectRejected('start body', () => post('/containers/abc/start', JSON.stringify({ PortBindings: { '1/tcp': [{ HostIp: '0.0.0.0' }] } })))
  for (const p of ['/services/create', '/v1.47/swarm/init', '/plugins/pull', '/secrets/create']) await expectRejected(p, () => post(p, '{}'))
})

test('nothing can be pipelined behind an inspected request (Upgrade only on hijack endpoints)', async () => {
  received = []
  const smuggled = `POST /containers/create HTTP/1.1\r\nHost: d\r\nContent-Length: 2\r\n\r\n{}`
  await raw(`GET /v1.47/containers/json HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${smuggled}`)
  assert.equal(received.length, 1)
  assert.match(received[0], /\r\nConnection: close\r\n/i, 'non-hijack request must be forced to Connection: close')
  received = []
  await raw('POST /v1.47/containers/abc/attach?stream=1 HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n')
  assert.equal(received.length, 1)
  assert.doesNotMatch(received[0], /\r\nConnection: close\r\n/i, 'attach keeps its Upgrade')
})
