export interface ExtensionConnectionStatus {
  state: 'extension-missing' | 'not-paired' | 'not-connected' | 'connected' | 'disabled'
  connected: boolean
  browser: 'edge' | 'chrome'
  profile?: string
  connectionId?: string
  epoch?: string
  detail: string
}
export class RemoteBrowserClient {
  constructor(browser?: 'edge' | 'chrome')
  browser: 'edge' | 'chrome'
  status(): ExtensionConnectionStatus
  onEvent(listener: (event: any) => void): () => void
  /** Probe the relay for the paired phone's state and adopt the answer. */
  probe(): Promise<boolean>
  connect(): Promise<void>
  request(operation: Record<string, unknown>): Promise<unknown>
  dispose(): void
}
