/**
 * 单个终端的前端实例：xterm、Channel 帧处理、ack、输入队列和尺寸同步。
 * 项目切换时只隐藏容器，不销毁实例。
 *
 * Author: jaswtao
 * Date: 2026-10-09
 */
import { Channel } from '@tauri-apps/api/core'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type IDisposable, type ITerminalOptions } from '@xterm/xterm'

import { terminalApi, type TerminalSize, type TerminalStatus, type TerminalSessionInfo, type TerminalDiagnosticEvent } from '../terminalApi'
import { AckQueue, OutputRecovery, withTimeout } from './recovery'
import { decodeFrame, decodeJsonPayload, FrameKind, type TerminalFrameData } from './frame'
import { InputQueue } from './inputQueue'
import { SudoInput } from './sudoInput'
import { bindTerminalIme } from './ime'
import { bindTerminalSelection } from './selection'
import { bindTerminalLinks, confirmTerminalLink } from './links'
import { ShellIntegration, type ShellEvent } from './shellIntegration'
import { remoteDirectory, type RemotePromptEvent } from '../remote/directory'
import { ContentActivity } from './contentActivity'
import { OutputQueue, terminalOutputScheduler, OUTPUT_QUEUE_LIMIT, type OutputDropReason } from './outputScheduler'
import { t } from '../../i18n/translate'

const ACK_BYTES = 32 * 1024
const ACK_IDLE_MS = 16
const RESIZE_DEBOUNCE_MS = 100
const CONTENT_CHECK_MS = 1000
const CONTENT_QUIET_MS = 200
const DISPLAY_RETRY_INITIAL_MS = 1000
const DISPLAY_RETRY_MAX_MS = 10000
const DISPLAY_STABLE_MS = 30000
const SUDO_PASSWORD_TIMEOUT_MS = 15000
export const INITIAL_SIZE: TerminalSize = { cols: 120, rows: 30 }

export interface TerminalClientEvents {
  onOutput?: (unread: boolean) => void
  onShell?: (event: ShellEvent) => void
  onStatus?: (status: TerminalStatus) => void
  onError?: (message: string) => void
  onGap?: (droppedBytes: number) => void
  onConnection?: (state: 'connected' | 'reconnecting' | 'disconnected') => void
  onWarning?: (message: string) => void
  onDisplay?: (paused: boolean, droppedBytes: number) => void
  onSudoPrompt?: (available: boolean) => void
  /** Remote sessions parse directory reports separately from local shell integration. */
  shellIntegration?: boolean
  /** Remote prompt safety: directory reports and later keystrokes. */
  onRemotePrompt?: (event: RemotePromptEvent) => void
  /** WebView resubscribe uses this list. Remote ids are absent from the local PTY list. */
  listSessions?: () => Promise<import('../terminalApi').TerminalSessionInfo[]>
}

export class TerminalClient {
  readonly term: Terminal
  readonly integration = new ShellIntegration((event) => {
    if (event.type === 'promptStart') {
      this.flushContentActivity()
      this.contentActivity.promptStart(this.term)
    }
    if (event.type === 'promptEnd') this.contentActivity.promptEnd(this.term)
    this.events.onShell?.(event)
  })
  private readonly fit = new FitAddon()
  private readonly input = new InputQueue((error) => this.events.onError?.(t('terminal.inputFailed', { reason: String(error) })))
  private readonly sudo = new SudoInput((available) => this.events.onSudoPrompt?.(available))
  private terminalId: string | null = null
  private processedSeq: number | null = null
  private readonly ack = new AckQueue((seq) => this.terminalId
    ? withTimeout(terminalApi.ackTerminal(this.terminalId, seq)) : Promise.resolve())
  private readonly recovery = new OutputRecovery()
  private generation = 0
  private ackFailures = 0
  private disposed = false
  private operationPaused = false
  private awaitingStatus = false
  private inputEnabled = false
  private reconnecting = false
  private recoveryAttempt = 0
  private recoveredOutput: (() => void) | null = null
  private connection: 'connected' | 'reconnecting' | 'disconnected' = 'connected'
  private ackTimer: number | undefined
  private resizeTimer: number | undefined
  private contentTimer: number | undefined
  private contentBurstAt: number | undefined
  private readonly contentActivity = new ContentActivity()
  private visible = true
  private displayPaused = false
  private pauseRequest: Promise<void> | null = null
  private resumingDisplay = false
  private displayRetryTimer: number | undefined
  private displayRetryDelay = DISPLAY_RETRY_INITIAL_MS
  private displayRestoredAt: number | null = null
  private displayEpoch = 0
  private readonly onVisibilityChange = (): void => {
    if (this.disposed) return
    if (document.visibilityState === 'hidden') { this.cancelDisplayRetry(); return }
    if (this.visible) this.scheduleResize()
    if (this.displayPaused) void this.resumeDisplay()
  }
  private localDroppedBytes = 0
  private backendDroppedBytes = 0
  private readonly output = new OutputQueue(terminalOutputScheduler,
    (data, complete) => this.term.write(data, complete), () => this.visible && document.visibilityState !== 'hidden',
    (discarded, reason) => this.handleOutputDrop(discarded, reason))
  private displayRecoveries = 0
  private pendingRedraw = false
  private redrawRetries = 0
  private lastSize: TerminalSize | null = null
  private readonly observer: ResizeObserver
  private readonly ime: ReturnType<typeof bindTerminalIme>
  private readonly selection: IDisposable
  private readonly links: { dispose(): void }
  private pendingChannel: { frames: TerminalFrameData[]; bytes: number; dropped: number } | null = null
  private activeChannel: { frames: TerminalFrameData[]; bytes: number; dropped: number } | null = null
  status: TerminalStatus = { state: 'starting' }

  constructor(
    private readonly container: HTMLElement,
    options: ITerminalOptions,
    private readonly events: TerminalClientEvents = {},
  ) {
    this.term = new Terminal({ scrollback: 5000, cursorBlink: true, allowProposedApi: false, wordSeparator: ' ()[]{}\',"`\\/:>-', ...options })
    this.term.loadAddon(this.fit)
    this.term.open(container)
    const shellIntegration = events.shellIntegration !== false
    this.links = bindTerminalLinks(this.term, (target) => {
      if (this.disposed) return
      void terminalApi.openLink(target).catch(() => {
        if (!this.disposed) this.events.onError?.(t('terminal.openLinkFailed'))
      })
    }, () => {
      if (!this.disposed) this.events.onError?.(t('terminal.linkBlocked'))
    }, {
      allowLocal: shellIntegration,
      mismatch: () => {
        if (!this.disposed) this.events.onError?.(t('terminal.linkMismatch'))
      },
      confirm: confirmTerminalLink,
    })
    this.term.onResize(() => this.safe(() => this.contentActivity.resized(this.term.buffer.active)))
    this.term.onWriteParsed(() => {
      // Merge the repaint after a clear into one comparison once output goes quiet; sustained output triggers at most one settle per second.
      if (!this.displayPaused) this.scheduleContentCheck()
    })
    this.ime = bindTerminalIme(this.term, () => this.isVisible())
    this.selection = bindTerminalSelection(this.term)
    if (shellIntegration) {
      for (const code of [133, 9, 7]) this.term.parser.registerOscHandler(code, (data) => {
        this.safe(() => {
          if (code === 133 && data === 'C') this.contentActivity.commandStart(this.term)
          this.integration.osc(code, data)
        })
        return true
      })
    } else {
      for (const code of [9, 7]) this.term.parser.registerOscHandler(code, (data) => {
        this.safe(() => {
          const path = remoteDirectory(code, data)
          if (path !== null) {
            // OSC 7 only reports a directory; it need not come from a shell prompt.
            if (code === 9) this.events.onRemotePrompt?.('cwd')
            this.events.onShell?.({ type: 'cwd', path })
          }
        })
        return true
      })
    }
    this.term.onData((data) => this.safe(() => {
      if (this.term.options.disableStdin) return
      if (data) this.sudo.manualInput()
      if (shellIntegration) this.integration.input(data)
      else if (data) this.events.onRemotePrompt?.(data.includes('\r') || data.includes('\n') ? 'submit' : 'input')
      this.input.push(data)
    }))
    this.observer = new ResizeObserver(() => this.scheduleResize())
    this.observer.observe(container)
    // Hidden windows throttle timers, so retrying there would only resubscribe and discard output.
    document.addEventListener('visibilitychange', this.onVisibilityChange)
  }

  get id(): string | null {
    return this.terminalId
  }

  /** Only a physical Enter may authorize sending the saved password. */
  handleSudoKey(event: KeyboardEvent): boolean {
    if (this.term.options.disableStdin || this.events.shellIntegration !== false || this.connection !== 'connected' || this.displayPaused) return true
    return this.sudo.key(event, (promptId, complete) => {
      const id = this.terminalId
      if (!id) { complete(); return }
      this.input.pushAction(async () => {
        try { await withTimeout(terminalApi.submitSudoSavedPassword(id, promptId), SUDO_PASSWORD_TIMEOUT_MS) }
        catch { if (!this.disposed && this.terminalId === id) this.events.onError?.(t('remote.sudoPasswordFailed')) }
        finally { complete() }
      })
    })
  }

  /** 创建绑定到本实例的 Channel，用于 create / start / subscribe 命令。 */
  createChannel(): Channel<TerminalFrameData> {
    const subscription = { frames: [] as TerminalFrameData[], bytes: 0, dropped: 0 }
    this.pendingChannel = subscription
    const channel = new Channel<TerminalFrameData>()
    channel.onmessage = (buffer) => {
      this.safe(() => {
        if (this.pendingChannel === subscription) {
          const length = Array.isArray(buffer) ? buffer.length : buffer.byteLength
          if (subscription.bytes + length <= OUTPUT_QUEUE_LIMIT && !subscription.dropped) {
            subscription.frames.push(buffer)
            subscription.bytes += length
          } else subscription.dropped += length
        }
        else if (this.activeChannel === subscription) this.handleFrame(buffer)
      })
    }
    return channel
  }

  /** 命令返回 terminal_id 后绑定，之前排队的输入和 ack 随之发出。 */
  attach(terminalId: string): void {
    const newSession = this.terminalId !== terminalId
    if (newSession) this.sudo.reset()
    else this.sudo.manualInput()
    if (newSession) {
      this.cancelDisplayRetry()
      this.displayEpoch++
      this.resumingDisplay = false
      this.pauseRequest = null
      this.displayRetryDelay = DISPLAY_RETRY_INITIAL_MS
      this.displayRestoredAt = null
      this.output.clear()
      this.displayPaused = false
      this.displayRecoveries = 0
      this.pendingRedraw = false
      this.redrawRetries = 0
      this.localDroppedBytes = 0
      this.backendDroppedBytes = 0
      this.notifyDisplay()
      this.recovery.reset()
      this.contentActivity.reset(this.term.buffer.active)
      this.status = { state: 'starting' }
      this.operationPaused = false
      this.awaitingStatus = false
    }
    this.generation++
    this.output.clear()
    this.ack.reset()
    this.ackFailures = 0
    this.integration.reset()
    window.clearTimeout(this.ackTimer)
    this.ackTimer = undefined
    this.processedSeq = null
    // Resubscribing output must not discard queued keys or overlap an active write.
    if (newSession) {
      this.input.pause()
      this.inputEnabled = false
    }
    this.terminalId = terminalId
    this.container.dataset.terminalSession = terminalId
    if (this.container.contains(document.activeElement)) this.container.dispatchEvent(new Event('terminal-session-attached', { bubbles: true }))
    this.lastSize = null
    const subscription = this.pendingChannel
    if (subscription) {
      this.activeChannel = subscription
      this.pendingChannel = null
      for (const frame of subscription.frames) this.safe(() => this.handleFrame(frame))
      subscription.frames = []
      subscription.bytes = 0
      if (subscription.dropped) this.handleOutputDrop(this.output.clear() + subscription.dropped, 'overflow')
    }
    this.syncInput()
    void this.flushAck()
    this.scheduleResize()
  }

  /** 当前容器可见时的行列数；不可见返回 null。 */
  measure(): TerminalSize | null {
    if (!this.isVisible()) return null
    const dims = this.fit.proposeDimensions()
    if (!dims || !dims.cols || !dims.rows) return null
    return { cols: dims.cols, rows: dims.rows }
  }

  /** 容器重新显示后调用，重新计算一次行列数。 */
  refreshSize(): void {
    this.scheduleResize()
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return
    this.flushContentActivity()
    this.visible = visible
    if (visible) {
      this.scheduleResize()
      if (this.displayPaused) void this.resumeDisplay()
    }
  }

  focus(): void {
    this.term.focus()
  }

  diagnostics() {
    const { buffer, modes, options, cols, rows } = this.term
    return {
      windowsBuild: options.windowsPty?.buildNumber,
      cols, rows, buffer: buffer.active.type, scrollback: options.scrollback,
      baseY: buffer.active.baseY, viewportY: buffer.active.viewportY,
      normalBaseY: buffer.normal.baseY, mouseTracking: modes.mouseTrackingMode,
      connection: this.connection, displayPaused: this.displayPaused,
      displayRecoveries: this.displayRecoveries,
      droppedBytes: this.localDroppedBytes + this.backendDroppedBytes,
    }
  }

  reset(): void {
    this.term.reset()
    this.ime.reset()
  }

  /** 可见性切换前结算内容变化，避免已看过的输出延迟触发未读。 */
  flushContentActivity(): void {
    this.cancelContentCheck()
    if (this.displayPaused) return
    const wasVisible = this.visible && document.visibilityState !== 'hidden'
    const buffer = this.term.buffer.active
    if (buffer.length <= 32) {
      this.contentActivity.changed(buffer)
      this.events.onOutput?.(this.contentActivity.unread)
      return
    }
    const scan = this.contentActivity.scan(buffer)
    this.output.scheduleMaintenance(() => {
      const deadline = performance.now() + 2
      let result = scan.next()
      while (!result.done && performance.now() < deadline) result = scan.next()
      if (result.done) {
        if (wasVisible) this.contentActivity.markRead()
        this.events.onOutput?.(this.contentActivity.unread)
      }
      return !!result.done
    })
  }

  markContentRead(): void {
    this.contentActivity.markRead()
  }

  private cancelContentCheck(): void {
    window.clearTimeout(this.contentTimer)
    this.contentTimer = undefined
    this.contentBurstAt = undefined
  }

  /** Only compare the frame after writes go quiet; while output keeps streaming, settle once per second so a clear frame is not unread on its own. */
  private scheduleContentCheck(): void {
    if (this.displayPaused || this.disposed) return
    const now = performance.now()
    if (this.contentBurstAt === undefined) this.contentBurstAt = now
    window.clearTimeout(this.contentTimer)
    const elapsed = now - this.contentBurstAt
    const delay = elapsed >= CONTENT_CHECK_MS ? 0 : Math.min(CONTENT_QUIET_MS, CONTENT_CHECK_MS - elapsed)
    this.contentTimer = window.setTimeout(() => {
      this.contentTimer = undefined
      this.contentBurstAt = undefined
      this.safe(() => this.flushContentActivity())
    }, delay)
  }

  private notifyDisplay(): void {
    this.events.onDisplay?.(this.displayPaused, this.localDroppedBytes + this.backendDroppedBytes)
  }

  private cancelDisplayRetry(): void {
    window.clearTimeout(this.displayRetryTimer)
    this.displayRetryTimer = undefined
  }

  private scheduleDisplayRetry(): void {
    if (this.displayRetryTimer !== undefined || !this.displayPaused || this.disposed || this.operationPaused || this.status.state !== 'running') return
    // A hidden window throttles timers; retrying there reconnects without rendering anything.
    if (document.visibilityState === 'hidden') return
    this.displayRetryTimer = window.setTimeout(() => {
      this.displayRetryTimer = undefined
      if (this.resumingDisplay || this.reconnecting) { this.scheduleDisplayRetry(); return }
      this.displayRetryDelay = Math.min(this.displayRetryDelay * 2, DISPLAY_RETRY_MAX_MS)
      void this.resumeDisplay()
    }, this.displayRetryDelay)
  }

  private handleOutputDrop(discarded: number, reason: OutputDropReason): void {
    const event: TerminalDiagnosticEvent = reason === 'overflow' ? 'output_overflow'
      : reason === 'timeout' ? 'output_timeout' : 'output_error'
    this.diagnostic(event, discarded)
    this.pauseDisplay(discarded)
  }

  private pauseDisplay(discarded: number, request = true): void {
    this.localDroppedBytes += discarded
    if (this.displayPaused || this.disposed) return
    if (this.displayRestoredAt !== null && performance.now() - this.displayRestoredAt >= DISPLAY_STABLE_MS) this.displayRetryDelay = DISPLAY_RETRY_INITIAL_MS
    this.displayRestoredAt = null
    this.displayPaused = true
    this.recoveryAttempt++
    // Release a reconnect waiting for output that this pause has discarded.
    this.recoveredOutput?.()
    this.generation++
    this.ack.reset()
    window.clearTimeout(this.ackTimer)
    this.ackTimer = undefined
    this.cancelContentCheck()
    this.notifyDisplay()
    // Deliberately leave the process and its input queue running.
    if (request && this.terminalId) {
      const pending = terminalApi.pauseOutput(this.terminalId)
      // A timeout cannot cancel a native command. Resume must wait for its real
      // completion so a late pause cannot disable the replacement subscription.
      this.pauseRequest = pending.catch(() => {})
      void withTimeout(pending).catch(() => {
        if (!this.disposed) this.events.onError?.(t('terminal.pauseFailed'))
      })
    }
    this.scheduleDisplayRetry()
  }

  async resumeDisplay(): Promise<void> {
    if (!this.displayPaused || this.resumingDisplay || this.disposed || this.operationPaused || this.reconnecting || this.status.state !== 'running') return
    // Resuming in a hidden window would only reconnect and discard output.
    if (document.visibilityState === 'hidden') return
    this.cancelDisplayRetry()
    this.resumingDisplay = true
    const terminalId = this.terminalId
    const epoch = this.displayEpoch
    try {
      await this.pauseRequest
      if (this.disposed || this.displayEpoch !== epoch || this.terminalId !== terminalId || this.operationPaused || this.status.state !== 'running') return
      // Detach stale frames before queuing the repaint boundary.
      this.activeChannel = null
      this.pendingChannel = null
      this.output.clear()
      // Cancel an unfinished escape sequence, restore G0/edit modes, attributes and
      // margins, then clear only the viewport. RIS would also discard scrollback and exit alt mode.
      try {
        this.term.write('\x18\x1b(B\x1b[0m\x1b[4l\x1b[?6l\x1b[?7h\x1b[r\x1b[H\x1b[2J')
      } catch {
        this.diagnostic('output_error')
        return
      }
      this.displayPaused = false
      this.displayRecoveries++
      this.pendingRedraw = true
      this.redrawRetries = 0
      this.cancelContentCheck()
      this.ime.recover()
      this.recovery.reset()
      await this.reconnect(true)
      if (this.disposed || this.displayEpoch !== epoch || this.terminalId !== terminalId || this.operationPaused || this.status.state !== 'running') return
      if (this.connection !== 'connected') this.pauseDisplay(this.output.clear())
      if (!this.displayPaused) this.displayRestoredAt = performance.now()
      this.notifyDisplay()
    } finally {
      if (this.displayEpoch === epoch) {
        this.resumingDisplay = false
        this.scheduleDisplayRetry()
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.output.clear()
    this.ack.reset()
    this.pauseInput()
    this.contentActivity.reset()
    delete this.container.dataset.terminalSession
    this.activeChannel = null
    this.pendingChannel = null
    this.observer.disconnect()
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    window.clearTimeout(this.ackTimer)
    window.clearTimeout(this.resizeTimer)
    this.cancelContentCheck()
    this.input.setSender(null)
    this.ime.dispose()
    this.selection.dispose()
    this.links.dispose()
    this.term.dispose()
  }

  private isVisible(): boolean {
    return this.visible && document.visibilityState !== 'hidden' && this.container.offsetWidth > 0 && this.container.offsetHeight > 0
  }

  pauseInput(): void {
    this.sudo.reset()
    this.cancelDisplayRetry()
    this.displayEpoch++
    this.resumingDisplay = false
    this.awaitingStatus = false
    this.recoveryAttempt++
    this.generation++
    this.output.clear()
    this.pendingChannel = null
    this.operationPaused = true
    this.syncInput()
  }

  resumeInput(): void {
    this.operationPaused = false
    this.syncInput()
    this.scheduleDisplayRetry()
  }

  waitForStatus(): void { this.awaitingStatus = true }

  updateStatus(status: TerminalStatus): void {
    if (!status || !['starting', 'running', 'exited', 'failed'].includes(status.state)) throw new Error('Invalid terminal status')
    if (this.disposed || (this.status.state === 'exited' && status.state === 'running')) return
    const changed = JSON.stringify(status) !== JSON.stringify(this.status)
    this.status = status
    if (status.state === 'exited' || status.state === 'failed') {
      this.sudo.reset()
      this.cancelDisplayRetry()
      this.displayEpoch++
      this.resumingDisplay = false
      this.pendingChannel = null
      // An independent status poll can finish before the last output. Still accept and acknowledge trailing frames.
      this.setConnection('connected')
    }
    this.syncInput()
    this.scheduleDisplayRetry()
    if (changed) this.safe(() => this.events.onStatus?.(status))
  }

  observeSession(session: TerminalSessionInfo): void {
    if (this.disposed || this.terminalId !== session.terminalId) return
    this.updateStatus(session.status)
    this.backendDroppedBytes = Math.max(this.backendDroppedBytes, session.output.droppedBytes ?? 0)
    if (session.output.paused && !this.displayPaused && !this.reconnecting) this.pauseDisplay(this.output.clear(), false)
    this.notifyDisplay()
    if (this.awaitingStatus) { this.awaitingStatus = false; this.resumeInput() }
    if (session.status.state === 'running' && !this.operationPaused && !this.reconnecting && !this.displayPaused) {
      const recover = this.recovery.observe(session.output, this.isVisible(), performance.now())
      if (this.recovery.unhealthy) { this.setConnection('disconnected'); this.syncInput() }
      if (recover) void this.reconnect()
    }
  }

  async reconnect(nudge = false): Promise<void> {
    const terminalId = this.terminalId
    if (!terminalId || this.disposed || this.reconnecting || this.operationPaused || this.displayPaused || this.status.state !== 'running') return
    this.reconnecting = true
    const attempt = ++this.recoveryAttempt
    const cancelled = () => this.disposed || this.operationPaused || this.terminalId !== terminalId || this.recoveryAttempt !== attempt
    this.activeChannel = null
    this.output.clear()
    this.ack.reset()
    this.setConnection('reconnecting')
    this.syncInput()
    this.diagnostic('reconnect_started')
    try {
      const sessions = await withTimeout((this.events.listSessions ?? (() => terminalApi.listTerminalSessions()))())
      if (cancelled()) return
      const session = sessions.find((item) => item.terminalId === terminalId)
      if (!session) throw new Error('Terminal session missing')
      this.updateStatus(session.status)
      if (session.status.state !== 'running') return
      const parsed = new Promise<void>((resolve) => { this.recoveredOutput = resolve })
      await withTimeout(terminalApi.subscribeTerminal(terminalId, this.createChannel()))
      if (cancelled() || this.status.state !== 'running') return
      this.attach(terminalId)
      const size = this.measure()
      if (size) {
        // Only a cleared display needs the program to repaint. A fault reconnect keeps
        // its content, and nudging a TUI would trigger an avoidable full redraw.
        this.fit.fit()
        await withTimeout(terminalApi.resizeTerminal(terminalId, size, nudge || this.pendingRedraw))
        if (cancelled() || this.status.state !== 'running') return
        this.pendingRedraw = false
        this.redrawRetries = 0
        this.lastSize = size
      }
      await withTimeout(parsed)
      if (cancelled() || this.status.state !== 'running') return
      this.ime.refresh()
      this.setConnection('connected')
      this.recovery.restored()
      this.diagnostic('reconnect_succeeded')
      this.safe(() => this.events.onWarning?.(t('terminal.reconnected')))
    } catch {
      if (!cancelled() && this.status.state === 'running') {
        this.pendingChannel = null
        this.setConnection('disconnected')
        this.diagnostic('reconnect_failed')
        this.safe(() => this.events.onWarning?.(t('terminal.reconnectFailed')))
      }
    } finally {
      this.recoveredOutput = null
      if (this.connection === 'reconnecting' && !this.disposed) {
        this.pendingChannel = null
        this.setConnection(this.status.state === 'running' ? 'disconnected' : 'connected')
      }
      this.reconnecting = false
      this.scheduleResize()
      this.syncInput()
      // A visibility change during the reconnect skips resumeDisplay; keep the retry chain alive.
      this.scheduleDisplayRetry()
    }
  }

  reportPollFailed(): void {
    this.diagnostic('poll_failed')
  }

  private syncInput(): void {
    // Output health does not determine whether the process can receive input.
    // In particular, Escape and Ctrl+C must still reach a stalled TUI.
    const enabled = !this.disposed && !this.operationPaused && this.status.state === 'running'
    this.term.options.disableStdin = !enabled
    if (enabled === this.inputEnabled) return
    this.inputEnabled = enabled
    if (enabled && this.terminalId) {
      const id = this.terminalId
      this.input.resume((data) => terminalApi.writeTerminal(id, data))
    } else this.input.pause()
  }

  private setConnection(state: 'connected' | 'reconnecting' | 'disconnected'): void {
    if (this.connection === state) return
    this.connection = state
    if (state !== 'connected') this.sudo.manualInput()
    try { this.events.onConnection?.(state) } catch { /* Connection notifications must not block recovery. */ }
  }

  private diagnostic(event: TerminalDiagnosticEvent, droppedBytes?: number): void {
    try {
      if (this.terminalId) void terminalApi.reportDiagnostic(this.terminalId, event, this.generation, this.processedSeq, droppedBytes).catch(() => {})
    } catch { /* Diagnostic failures must not block ordered message handling. */ }
  }

  private safe(action: () => void): void {
    if (this.disposed) return
    try { action() } catch {
      this.diagnostic('frame_error')
      if (this.status.state === 'exited' || this.status.state === 'failed') return
      this.setConnection('disconnected')
      this.syncInput()
      if (!this.displayPaused && this.recovery.fault(this.isVisible())) queueMicrotask(() => { void this.reconnect() })
    }
  }

  private handleFrame(buffer: TerminalFrameData): void {
    const frame = decodeFrame(buffer)
    switch (frame.kind) {
      case FrameKind.Output: {
        const length = frame.payload.byteLength
        if (this.displayPaused) { this.localDroppedBytes += length; return }
        const subscription = this.activeChannel
        this.output.enqueue(frame.payload, () => {
          this.safe(() => { if (this.activeChannel === subscription) this.onProcessed(frame.seq, length) })
        })
        break
      }
      case FrameKind.Status:
        this.updateStatus(decodeJsonPayload<TerminalStatus>(frame.payload))
        break
      case FrameKind.Error:
        this.events.onError?.(decodeJsonPayload<{ message: string }>(frame.payload).message)
        break
      case FrameKind.Gap:
        if (!this.displayPaused) this.events.onGap?.(decodeJsonPayload<{ droppedBytes: number }>(frame.payload).droppedBytes)
        break
      case FrameKind.SudoPrompt: {
        const { promptId } = decodeJsonPayload<{ promptId: string | null }>(frame.payload)
        if (promptId !== null && typeof promptId !== 'string') throw new Error('Invalid sudo prompt')
        if (this.events.shellIntegration === false && this.status.state === 'running') this.sudo.update(promptId)
        break
      }
    }
  }

  private onProcessed(seq: number, length: number): void {
    this.recoveredOutput?.()
    this.recoveredOutput = null
    this.processedSeq = seq
    this.ack.processed(seq, length)
    if (this.ack.bytes >= ACK_BYTES) {
      void this.flushAck()
    } else if (this.ackTimer === undefined) {
      this.ackTimer = window.setTimeout(() => { void this.flushAck() }, ACK_IDLE_MS)
    }
  }

  private async flushAck(): Promise<void> {
    window.clearTimeout(this.ackTimer)
    this.ackTimer = undefined
    if (!this.terminalId || !this.ack.bytes || this.disposed || this.ack.busy) return
    const generation = this.generation
    const success = await this.ack.flush()
    if (generation !== this.generation || this.disposed) return
    if (success) this.ackFailures = 0
    else {
      this.ackFailures++
      if (this.ackFailures === 1) this.diagnostic('ack_failed')
      if (this.ackFailures >= 3 && this.status.state === 'running' && !this.displayPaused) {
        this.setConnection('disconnected')
        this.syncInput()
        if (this.recovery.fault(this.isVisible())) void this.reconnect()
      }
    }
    if (this.ack.bytes && this.ackFailures < 3 && this.ackTimer === undefined) this.ackTimer = window.setTimeout(() => { void this.flushAck() }, success ? ACK_IDLE_MS : 500)
  }

  private scheduleResize(): void {
    window.clearTimeout(this.resizeTimer)
    this.resizeTimer = window.setTimeout(() => this.applyResize(), RESIZE_DEBOUNCE_MS)
  }

  private applyResize(): void {
    if (this.reconnecting || this.disposed) return
    const size = this.measure()
    if (!size) return
    this.fit.fit()
    if (this.terminalId === null) return
    const redraw = this.pendingRedraw
    if (!redraw && this.lastSize && this.lastSize.cols === size.cols && this.lastSize.rows === size.rows) return
    const terminalId = this.terminalId
    this.lastSize = size
    terminalApi.resizeTerminal(terminalId, size, redraw).then(() => {
      if (this.terminalId === terminalId && this.lastSize === size && redraw) {
        this.pendingRedraw = false
        this.redrawRetries = 0
      }
    }).catch(() => {
      if (this.terminalId === terminalId && this.lastSize === size) {
        this.lastSize = null
        if (redraw && this.pendingRedraw && !this.disposed && this.status.state === 'running' && this.redrawRetries < 3) {
          this.redrawRetries++
          this.scheduleResize()
        }
      }
    })
  }
}
