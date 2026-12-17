import { extensionPageUrl, BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { access, readFile } from 'node:fs/promises'
import type { NativeBrowserClient, ExtensionConnectionStatus } from '../../native-host/client.mjs'
import { readTabHandle, resolveSessionHandle, resolveTabHandle, sessionWireId, tabWireId, type BrowserTabWireId } from '../browser/handles.ts'
import type { BrowserSessionId, CarrierPage } from '../browser/types.ts'
import type { ElectronBrowserViewHost, ElectronViewHandle } from './provider.ts'
import { CDP_PAGE_CAPTURE_SCREENSHOT } from './provider-types.ts'
import { dshHome } from '../host/paths.ts'
import { fitPng } from './png-scale.ts'

interface Lease { lease: string; tabId: number }

/**
 * The URL a `Page.navigate` command is about to load, when the parameters name one.
 *
 * Only http(s) URLs are returned: the phone tab is created with this URL, so anything the plugin
 * itself would refuse to navigate to must not reach `chrome.tabs.create` first.
 */
function navigationUrl(params: unknown): string | undefined {
  const url = (params as { url?: unknown } | undefined)?.url
  if (typeof url !== 'string') return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}
/** How long a tab created at a URL gets to actually arrive there before the plugin navigates it. */
const CREATED_DOCUMENT_WAIT_MS = 8_000
/** Poll interval while waiting for that arrival. */
const CREATED_DOCUMENT_POLL_MS = 50

interface View {
  readonly handle: ElectronViewHandle
  readonly scope: BrowserSessionId
  lease?: Lease
  pending?: Promise<Lease>
  invalid: boolean
  /** URL the phone tab was created at, while that load has not yet been acknowledged. */
  createdUrl?: string
}

class LazyNativeBrowserClient implements NativeBrowserClient {
  private client?: NativeBrowserClient
  private loading?: Promise<void>
  private disposed = false
  private detail = 'Optional browser extension is not connected; managed CDP fallback is available.'
  private readonly listeners = new Set<Parameters<NativeBrowserClient['onEvent']>[0]>()
  private readonly directory: string
  private readonly browser: 'edge' | 'chrome'
  constructor(directory: string, browser: 'edge' | 'chrome') {
    this.directory = directory
    this.browser = browser
  }

  status(): ExtensionConnectionStatus {
    return this.client?.status() ?? { state: 'extension-missing', connected: false, browser: this.browser, detail: this.detail }
  }

  private async load(): Promise<void> {
    try {
      await access(new URL('../../browser-extension/manifest.json', import.meta.url))
      const { NativeBrowserClient } = await import('../../native-host/client.mjs')
      if (this.disposed) throw new Error('extension carrier was released')
      this.client = new NativeBrowserClient(this.directory, this.browser)
      this.client.onEvent(event => { for (const listener of this.listeners) listener(event) })
    } catch (error) {
      this.detail = `Extension carrier unavailable: ${String(error)}. Managed CDP fallback is available.`
      throw new Error(this.detail, { cause: error })
    }
  }

  async connect(): Promise<void> {
    if (this.disposed) throw new Error('extension carrier was released')
    await (this.loading ??= this.load())
    await this.client!.connect()
  }

  async request(operation: Record<string, unknown>): Promise<unknown> {
    await this.connect()
    return this.client!.request(operation)
  }

  onEvent(listener: Parameters<NativeBrowserClient['onEvent']>[0]): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    this.client?.dispose()
  }
}

export function extensionDirectory(browser: 'edge' | 'chrome'): string {
  return join(dshHome(), BROWSER_PROFILE_DIR, 'extension', browser)
}

export function extensionInstallHelp(browser: 'edge' | 'chrome') {
  return {
    platform: process.platform,
    extensionDirectory: fileURLToPath(new URL('../../browser-extension/', import.meta.url)),
    installer: fileURLToPath(new URL('../../native-host/install.mjs', import.meta.url)),
    directory: extensionDirectory(browser),
    node: process.execPath,
    extensionsUrl: extensionPageUrl(browser),
  }
}

export class ExtensionBrowserViewHost implements ElectronBrowserViewHost {
  get referenceOverlayOwner(): 'client' | undefined { return 'client' }
  private readonly views = new Map<string, View>()
  private readonly detaching = new Map<BrowserSessionId, Set<Promise<unknown>>>()
  private readonly unsubscribe: () => void
  private disposed = false
  readonly browser: 'edge' | 'chrome'
  private readonly client: NativeBrowserClient
  constructor(browser: 'edge' | 'chrome', client: NativeBrowserClient = new LazyNativeBrowserClient(extensionDirectory(browser), browser)) {
    this.browser = browser
    this.client = client
    this.unsubscribe = client.onEvent(event => {
      if (event.method === 'transport.disconnected') for (const view of this.views.values()) view.invalid = true
      if (event.method === 'target.detached' || event.method === 'target.closed') {
        for (const view of this.views.values()) if (view.lease?.lease === event.lease) view.invalid = true
      }
    })
  }

  connectionStatus(): ExtensionConnectionStatus { return this.client.status() }

  readonly carrierName = 'extension-browser'

  viewMaterialized(handle: ElectronViewHandle): boolean {
    const view = this.views.get(handle.id)
    return view !== undefined && view.lease !== undefined && !view.invalid
  }

  connectedView(id: string): boolean {
    const view = this.views.get(id)
    return !this.disposed && !!view?.lease && !view.invalid && this.client.status().connected
  }

  async refreshStatus(): Promise<void> {
    try { await this.prepare() } catch { /* Status retains the install/pair/disconnect diagnosis. */ }
  }

  async prepare(): Promise<void> {
    if (this.disposed) throw new Error('extension carrier was released')
    await this.client.connect()
  }

  createView(identity: BrowserTabWireId): ElectronViewHandle {
    const scope = sessionWireId(readTabHandle(identity))
    if (this.views.has(identity)) throw new Error('extension view already exists')
    const handle: ElectronViewHandle = { id: identity, supportsCdpJpeg: true, sendCommand: async (method, params, options) => {
      // `Page.captureScreenshot` hangs on mobile Edge instead of failing, so a region or full-page
      // capture — the two shapes `capture()` cannot serve, because the phone grabs only the visible
      // tab — would burn the whole 30s operation timeout and report a timeout as if the phone were
      // slow. Answer with what is actually wrong, immediately.
      if (method === CDP_PAGE_CAPTURE_SCREENSHOT) {
        throw new Error('remote carrier cannot capture a region or a full page; the phone captures the visible tab only')
      }
      // `initialize: false` means "probe only": use a page that is already there and never create
      // one. The provider probes document identity (`Page.getFrameTree`) BEFORE it navigates, so
      // creating a tab here opened an about:blank tab that the user then watched while the real
      // navigation was still in flight — and left behind as a blank tab whenever that navigation
      // failed. With no lease yet there is no document to describe, and every caller of this shape
      // treats a failure as "no answer" rather than as an error.
      if (options?.initialize === false && view.lease === undefined) {
        throw new Error('extension view has no attached tab yet; nothing to probe')
      }
      const wanted = method === 'Page.navigate' ? navigationUrl(params) : undefined
      const lease = await this.ensureLease(view, wanted)
      // The tab was just created AT this URL, so it is already loading exactly the document the
      // caller is about to ask for. Navigating it again would restart the load the user is
      // watching; instead wait for that load to commit and acknowledge it as the navigation's
      // result, which is what the provider checks.
      if (wanted !== undefined && view.createdUrl !== undefined && this.sameUrl(view.createdUrl, wanted)) {
        view.createdUrl = undefined
        const arrived = await this.awaitCreatedDocument(view, wanted).catch(() => undefined)
        if (arrived !== undefined) return arrived
      }
      try {
        return await this.client.request({ kind: 'cdp', scope, view: identity, lease: lease.lease, method, params,
          ...options?.sessionId !== undefined ? { sessionId: options.sessionId } : {},
        }) as Record<string, unknown>
      } catch (error) {
        // The phone-side service worker may have been restarted (mobile MV3 suspends idle workers),
        // losing its lease table; reacquire a lease for the remembered tabId and retry once.
        if (!/unknown lease/i.test(String(error)) || view.lease?.tabId == null) throw error
        const tabId = view.lease.tabId
        view.lease = undefined
        view.pending = undefined
        const reacquired = await this.acquire(view, { kind: 'attach', tabId })
        return await this.client.request({ kind: 'cdp', scope, view: identity, lease: reacquired.lease, method, params,
          ...options?.sessionId !== undefined ? { sessionId: options.sessionId } : {},
        }) as Record<string, unknown>
      }
    }, capture: async options => {
      // Mobile Edge hangs on CDP `Page.captureScreenshot`, so this carrier takes the phone's own
      // visible-tab capture instead: the extension activates the tab, grabs it with
      // `captureVisibleTab`, and uploads the PNG to the relay in chunks (a large WS payload is
      // silently dropped on mobile). The relay answers with the file it wrote; the plugin host
      // runs on that same machine, so it reads the bytes back and hands them to the provider.
      const lease = await this.ensureLease(view)
      const answer = await this.client.request({
        kind: 'shot',
        scope,
        view: identity,
        tabId: lease.tabId,
        lightReturn: false,
      }) as { readonly ok?: unknown; readonly path?: unknown }
      const path = typeof answer?.path === 'string' ? answer.path : ''
      if (answer?.ok !== true || path === '') throw new Error('remote carrier returned no screenshot file')
      const bytes = await readFile(path)
      if (bytes.byteLength === 0) throw new Error('remote carrier wrote an empty screenshot')
      // The phone captures the whole browser window (toolbars included), so the image is taller
      // than the tool's 960-pixel ceiling on a tall phone screen and the attachment service would
      // reject it. Scale it here — this carrier has no runtime that could do it — and report no
      // width/height: the provider compares a reported size against the page's layout viewport,
      // and a window capture never matches that shape, which would send it back to the CDP path
      // that hangs on mobile Edge.
      const fitted = fitPng(bytes, options?.maxWidth ?? 1280, options?.maxHeight ?? 960)
      return { base64: fitted.toString('base64'), mime: 'image/png' }
    } }
    const view: View = { handle, scope, invalid: false }
    this.views.set(identity, view)
    return handle
  }

  /**
   * Two URLs naming the same page for the purpose of "is this the document I asked for".
   *
   * Compared without the fragment, and with a trailing slash on the path ignored: a browser
   * normalises `https://example.com` to `https://example.com/`, so a strict string compare would
   * miss the document that is already loading and navigate a second time.
   */
  private sameUrl(a: string, b: string): boolean {
    const normalise = (value: string): string => {
      try {
        const parsed = new URL(value)
        parsed.hash = ''
        return parsed.href.replace(/\/$/, '')
      } catch {
        return value
      }
    }
    return normalise(a) === normalise(b)
  }

  /**
   * Wait for the document a freshly created tab was pointed at, and describe it as a navigation
   * acknowledgement (`{ frameId, loaderId }`), which is the shape `Page.navigate` returns.
   *
   * Returns undefined when the tab never arrived (or the wait ran out), in which case the caller
   * navigates normally instead: an unreachable host must still produce a real navigation error
   * rather than a silent success.
   */
  private async awaitCreatedDocument(view: View, url: string): Promise<Record<string, unknown> | undefined> {
    const deadline = Date.now() + CREATED_DOCUMENT_WAIT_MS
    while (Date.now() < deadline) {
      if (this.disposed || view.invalid) return undefined
      const lease = view.lease
      if (lease === undefined) return undefined
      try {
        const tree = await this.client.request({
          kind: 'cdp', scope: view.scope, view: view.handle.id, lease: lease.lease,
          method: 'Page.getFrameTree', params: {},
        }) as { frameTree?: { frame?: { id?: unknown; loaderId?: unknown; url?: unknown } } }
        const frame = tree?.frameTree?.frame
        if (typeof frame?.id === 'string' && frame.id !== ''
          && typeof frame.loaderId === 'string' && frame.loaderId !== ''
          && typeof frame.url === 'string' && this.sameUrl(frame.url, url)) {
          return { frameId: frame.id, loaderId: frame.loaderId }
        }
      } catch { /* the tab is still coming up; keep waiting */ }
      await new Promise(resolve => setTimeout(resolve, CREATED_DOCUMENT_POLL_MS))
    }
    return undefined
  }

  /**
   * Attach this view to a phone tab, creating one on first use.
   *
   * `url` is the page the caller is about to navigate to. Passing it means the new tab is created
   * AT that URL instead of at `about:blank` and then navigated: the user watched a blank tab sit
   * there while the real page loaded, and a failed navigation left the blank tab behind as a
   * visible artefact of a request that never worked.
   */
  private async ensureLease(view: View, url?: string): Promise<Lease> {
    if (this.disposed || view.invalid || this.views.get(view.handle.id) !== view) throw new Error('extension tab lease was released; explicitly reopen or reacquire the tab')
    if (view.lease) return view.lease
    view.pending ??= this.acquire(view, url === undefined ? { kind: 'create' } : { kind: 'create', url })
      .then(lease => {
        if (url !== undefined) view.createdUrl = url
        return lease
      })
    return view.pending
  }

  private async acquire(view: View, operation: Record<string, unknown>): Promise<Lease> {
    await this.prepare()
    const value = await this.client.request({ ...operation, scope: view.scope, view: view.handle.id }) as Lease
    if (!value || typeof value.lease !== 'string' || !Number.isSafeInteger(value.tabId)) throw new Error('extension returned an invalid lease')
    if (this.disposed || view.invalid || this.views.get(view.handle.id) !== view) {
      await this.client.request({ kind: 'detach', scope: view.scope, view: view.handle.id, lease: value.lease }).catch(() => {})
      throw new Error('extension view was released while attaching; tab left open')
    }
    view.lease = value
    return value
  }

  destroyView(handle: ElectronViewHandle): void {
    const view = this.views.get(handle.id)
    if (!view) return
    this.views.delete(handle.id)
    view.invalid = true
    const pending = view.lease && this.client.status().connected
      ? this.client.request({ kind: 'detach', scope: view.scope, view: handle.id, lease: view.lease.lease })
      : view.pending?.catch(() => {})
    if (pending) {
      const tasks = this.detaching.get(view.scope) ?? new Set<Promise<unknown>>()
      this.detaching.set(view.scope, tasks)
      tasks.add(pending)
      void pending.catch(() => {})
    }
  }

  async retireSession(scope: BrowserSessionId): Promise<void> {
    for (const view of this.views.values()) if (view.scope === scope) this.destroyView(view.handle)
    const tasks = this.detaching.get(scope)
    try { if (tasks) await Promise.all(tasks) }
    finally { this.detaching.delete(scope) }
  }

  async listPages(scope: BrowserSessionId, options: { readonly requireRunning?: boolean } = {}): Promise<readonly CarrierPage[]> {
    const identity = resolveSessionHandle(scope)
    if (options.requireRunning && !this.client.status().connected) return []
    await this.prepare()
    const epoch = this.client.status().epoch
    const pages = await this.client.request({ kind: 'list', scope }) as Array<{ tabId: number; title: string; url: string }>
    if (!epoch || !Array.isArray(pages)) throw new Error('extension tab inventory is unavailable')
    return pages.map(page => ({ id: tabWireId({ ...identity, tab: `page:extension:${epoch}:${page.tabId}` }), url: page.url, title: page.title }))
  }

  private pageId(id: BrowserTabWireId, scope: BrowserSessionId): number {
    const { tab } = resolveTabHandle(resolveSessionHandle(scope), id)
    const prefix = `page:extension:${this.client.status().epoch}:`
    if (!this.client.status().connected || !tab.startsWith(prefix) || !/^\d+$/.test(tab.slice(prefix.length))) throw new Error('stale or foreign extension page; list tabs again')
    const tabId = Number(tab.slice(prefix.length))
    if (!Number.isSafeInteger(tabId)) throw new Error('invalid extension tab')
    return tabId
  }

  async adoptPage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))): Promise<ElectronViewHandle> {
    await this.prepare()
    const tabId = this.pageId(id, scope)
    const handle = this.createView(id), view = this.views.get(id)!
    view.pending = this.acquire(view, { kind: 'attach', tabId })
    try { await view.pending; return handle }
    catch (error) { this.destroyView(handle); throw error }
  }

  async closePage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))): Promise<void> {
    resolveTabHandle(resolveSessionHandle(scope), id)
    const view = this.views.get(id)
    if (view && !view.lease && !view.pending) { this.destroyView(view.handle); return }
    const tabId = view ? (await this.ensureLease(view)).tabId : this.pageId(id, scope)
    await this.client.request({ kind: 'close', scope, tabId })
    if (view) this.destroyView(view.handle)
  }

  showView(): void {}
  async presentView(): Promise<void> {}
  focus(): void {}

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const views = [...this.views.values()]
    this.views.clear()
    for (const view of views) view.invalid = true
    this.unsubscribe()
    void Promise.allSettled(views.map(async view => {
      await view.pending?.catch(() => {})
      if (view.lease && this.client.status().connected) await this.client.request({ kind: 'detach', scope: view.scope, view: view.handle.id, lease: view.lease.lease })
    })).finally(() => { this.client.dispose() })
  }
}

