/**
 * WebSocket client for the DSH remote carrier.
 *
 * Deliberately implements the same surface as NativeBrowserClient
 * (status / onEvent / connect / request / dispose) so ExtensionBrowserViewHost
 * can drive a paired phone Edge extension over the server relay without any
 * change to the provider or tool layer.
 *
 * Transport: the extension connects to the server relay first and authenticates
 * with a pairing code; this client speaks to the relay over loopback HTTP /rpc.
 */
import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'

const CONNECT_TIMEOUT_MS = 8_000
const REQUEST_TIMEOUT_MS = 60_000

/** Resolve the relay local RPC endpoint from environment or the standard config. */
function readEndpoint() {
  const fromEnv = process.env.DSH_REMOTE_RPC
  if (fromEnv) return fromEnv
  const home = process.env.DSH_HOME || `${process.env.HOME || ''}/.dsh`
  return `http://127.0.0.1:8901/rpc`
}

export class RemoteBrowserClient {
  #listeners = new Set()
  #disposed = false
  #connected = false
  #device = 'phone-edge'
  #rpcUrl

  constructor(browser = 'edge') {
    this.browser = browser
    this.#rpcUrl = readEndpoint()
  }

  status() {
    return {
      state: this.#connected ? 'connected' : 'not-connected',
      connected: this.#connected,
      browser: this.browser,
      profile: this.#device,
      connectionId: 'remote-pair',
      epoch: 'remote',
      detail: this.#connected
        ? `Connected to phone ${this.browser} via remote relay`
        : 'Phone Edge extension is not connected to the remote relay',
    }
  }

  onEvent(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async connect() {
    if (this.#disposed) throw Error('remote carrier was released')
    if (this.#connected) return
    const probe = await this.#rpc({ op: 'hello' }, CONNECT_TIMEOUT_MS)
    if (!probe || probe.ok !== true) throw Error(`remote relay unavailable: ${probe?.error || 'no answer'}`)
    this.#connected = true
    this.#device = probe.device || 'phone-edge'
  }

  #rpc(payload, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify(payload))
      let done = false
      const finish = (error, value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        error ? reject(error) : resolve(value)
      }
      const timer = setTimeout(() => finish(Error('remote relay request timed out')), timeoutMs)
      let url
      try { url = new URL(this.#rpcUrl) } catch (error) { return finish(error) }
      const req = httpRequest({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString()
            finish(null, text ? JSON.parse(text) : undefined)
          } catch (error) { finish(error) }
        })
      })
      req.on('error', error => finish(error))
      req.write(body)
      req.end()
    })
  }

  async request(operation) {
    await this.connect()
    const answer = await this.#rpc({ op: 'cdp', operation })
    if (!answer || answer.ok !== true) throw Error(answer?.error || 'remote operation failed')
    return answer.value
  }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#connected = false
    this.#listeners.clear()
  }
}
