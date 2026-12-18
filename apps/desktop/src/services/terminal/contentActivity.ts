/** Compares parsed terminal text while ignoring cursor, styles, identical repaints, and agent interface text. Author: jaswtao · Date: 2026-10-15 */
import type { IBuffer, IMarker, Terminal } from '@xterm/xterm'

interface PromptRegion {
  marker: IMarker
  prefix: string
  text: string | null
  end: number | null
}

export class ContentActivity {
  private previous = ''
  private lastRead = ''
  private prompts: PromptRegion[] = []
  private pending: PromptRegion | null = null

  get unread(): boolean {
    // A TUI can clear the viewport between paints, leaving only already-read scrollback.
    if (!this.previous || this.previous === this.lastRead) return false
    return !(this.lastRead[this.previous.length] === '\n' && this.lastRead.startsWith(this.previous))
  }

  markRead(): void {
    this.lastRead = this.previous
  }

  /** 在解析 OSC 的位置记录区域，marker 随滚动与软换行重排移动。 */
  promptStart(term: Terminal): void {
    const buffer = term.buffer.active
    if (buffer.type !== 'normal') return
    let row = buffer.baseY + buffer.cursorY
    let prefix = buffer.getLine(row)?.translateToString(false, 0, buffer.cursorX) ?? ''
    while (row > 0 && buffer.getLine(row)?.isWrapped) {
      row--
      prefix = (buffer.getLine(row)?.translateToString(false) ?? '') + prefix
    }
    const marker = term.registerMarker(row - buffer.baseY - buffer.cursorY)
    if (!marker) return
    // PSReadLine 可能在原位置重新发送提示符。
    this.prompts = this.prompts.filter((prompt) => {
      if (prompt.marker.isDisposed) return false
      if (prompt.marker.line !== row) return true
      prompt.marker.dispose()
      return false
    })
    this.pending = { marker, prefix, text: null, end: null }
    this.prompts.push(this.pending)
  }

  promptEnd(term: Terminal): void {
    if (!this.pending) return
    this.pending.text = this.textToCursor(term, this.pending.marker.line).slice(this.pending.prefix.length).trimEnd()
    this.pending = null
  }

  /** 显式 OSC C 可结束同一行的输入区；无 C 的 PowerShell 以回显换行结束。 */
  commandStart(term: Terminal): void {
    const prompt = this.prompts.at(-1)
    if (prompt && !prompt.marker.isDisposed && term.buffer.active.type === 'normal') {
      prompt.end = this.textToCursor(term, prompt.marker.line).length
    }
  }

  /** xterm 会截短光标所在的长行，保留重排前后共同的提示符前缀。 */
  resized(buffer: IBuffer): void {
    if (buffer.type !== 'normal') return
    for (const prompt of this.prompts) {
      if (prompt.marker.isDisposed || prompt.text === null) continue
      let text = ''
      let row = prompt.marker.line
      do {
        const wrapped = buffer.getLine(row + 1)?.isWrapped === true
        text += buffer.getLine(row)?.translateToString(!wrapped) ?? ''
        if (!wrapped) break
        row++
      } while (row < buffer.length)
      if (!text.startsWith(prompt.prefix)) continue
      const current = text.slice(prompt.prefix.length)
      let length = 0
      while (length < prompt.text.length && prompt.text[length] === current[length]) length++
      if (length > 0) prompt.text = prompt.text.slice(0, length)
    }
  }

  reset(buffer?: Pick<IBuffer, 'length' | 'getLine' | 'type'>): void {
    for (const prompt of this.prompts) prompt.marker.dispose()
    this.prompts = []
    this.pending = null
    this.previous = ''
    if (buffer) this.changed(buffer)
    this.markRead()
  }

  private textToCursor(term: Terminal, start: number): string {
    const buffer = term.buffer.active
    const row = buffer.baseY + buffer.cursorY
    let text = ''
    for (let index = start; index <= row; index++) {
      text += buffer.getLine(index)?.translateToString(false, 0, index === row ? buffer.cursorX : undefined) ?? ''
    }
    return text
  }

  changed(buffer: Pick<IBuffer, 'length' | 'getLine' | 'type'>): boolean {
    const scan = this.scan(buffer)
    let result = scan.next()
    while (!result.done) result = scan.next()
    return result.value
  }

  /** Yield between rows so history comparison shares the terminal parsing budget. */
  *scan(buffer: Pick<IBuffer, 'length' | 'getLine' | 'type'>): Generator<void, boolean> {
    const lines: string[] = []
    let afterCodexHeading = false
    let noticeStart = -1
    let skipNoticeSeparator = false
    this.prompts = this.prompts.filter((prompt) => !prompt.marker.isDisposed)
    const prompts = new Map(this.prompts.map((prompt) => [prompt.marker.line, prompt]))
    for (let index = 0; index < buffer.length; index++) {
      const start = index
      let text = ''
      while (true) {
        const nextWrapped = buffer.getLine(index + 1)?.isWrapped === true
        // Use trimRight=true even on wrapped rows so shrunken alternate buffers do not pad old columns into the joined line.
        text += buffer.getLine(index)?.translateToString(true) ?? ''
        if (index % 32 === 31) yield
        if (!nextWrapped) break
        index++
      }
      const prompt = buffer.type === 'alternate' ? undefined : prompts.get(start)
      // xterm 调整尺寸时可能截短光标所在行，仍视为原提示符。
      const promptText = prompt && text.startsWith(prompt.prefix) ? text.slice(prompt.prefix.length) : null
      if (prompt && promptText !== null && (prompt.text === null || promptText.startsWith(prompt.text) || prompt.text.startsWith(promptText.trimEnd()))) {
        text = prompt.prefix + (prompt.end === null ? '' : text.slice(prompt.end))
        if (!text) continue
      }
      const isCodexDirectory = afterCodexHeading && CODEX_DIRECTORY_RE.test(text)
      afterCodexHeading = CODEX_HEADING_RE.test(text)
      if (afterCodexHeading || isCodexDirectory) continue
      if (skipNoticeSeparator) {
        skipNoticeSeparator = false
        if (!text.trim()) continue
      }
      if (/^\s*⚠/u.test(text)) noticeStart = lines.length
      lines.push(text)
      if (noticeStart < 0) continue
      // Keep hard-wrapped rows intact unless the complete notice matches.
      if (!text.trim()) noticeStart = -1
      else if (/breakdown\.\s*$/iu.test(text)) {
        const notice = lines.slice(noticeStart).join(' ').replace(/\s+/gu, ' ')
        if (CODEX_QUOTA_NOTICE_RE.test(notice)) {
          lines.length = noticeStart
          if (lines.at(-1) === '') lines.pop()
          else skipNoticeSeparator = true
        }
        noticeStart = -1
      }
    }
    const current = lines.slice(0, bodyEnd(lines)).join('\n')
    const changed = current !== this.previous
    this.previous = current
    return changed
  }
}

const CODEX_HEADING_RE = /^\s*>_\s+OpenAI Codex \(v[\w.+-]+\)\s*$/u
const CODEX_DIRECTORY_RE = /^\s+(?:~[\\/]|[A-Z]:[\\/]|\/|\\\\)\S/iu
const CODEX_EMPTY_COMPOSER_RE = /^›\s*Ask Codex to do anything$/u
const CODEX_QUOTA_NOTICE_RE = /^\s*⚠[\uFE0E\uFE0F]?\s*Heads up, you have less than \d+(?:\.\d+)?% of your (?:5h|weekly) limit left\. Run \/status for a breakdown\.\s*$/iu
const CODEX_QUOTA_BANNER_RE = /^⚠[\uFE0E\uFE0F]?\s*(?:5h|weekly) limit:\s*\d+(?:\.\d+)?% left\s*·\s*resets at \S.*?\s*·\s*\/status$/iu
const STATUS_WARNING_RE = /^\s*(?:⚠[\uFE0E\uFE0F]?\s*)?\d+ warnings?\s*·\s*f2 to view\s*$/iu
// The Codex footer can place the warning count to the right of any shortcut hint.
const INLINE_STATUS_WARNING_RE = /(?:\s{2,}(?:⚠[\uFE0E\uFE0F]?\s*)?|\s*⚠[\uFE0E\uFE0F]?\s*)\d+ warnings?\s*·\s*f2 to view\s*$/iu
const FOOTER_WARNING_RE = /^⚠[\uFE0E\uFE0F]?\s+.*\b(?:rate limit|usage limit|quota|(?:5h|weekly|context)\s+limit)\b/iu
const SHORTCUT_HINT_RE = /^(?:← for agents|\? for shortcuts|esc to interrupt)$/iu
const CONTEXT_USAGE_RE = /^context\s+\d+(?:\.\d+)?%\s+used$/iu
const QUOTA_LIMIT_RE = /^(?:5h|weekly)\s+\d+(?:\.\d+)?%\s+left$/iu
const QUOTA_RE = /^quota\s+\d+(?:\.\d+)?%$/iu
const QUOTA_RESET_RE = /^resets\s+\S/iu

function isQuotaField(field: string): boolean {
  return QUOTA_LIMIT_RE.test(field) || QUOTA_RE.test(field)
}

function isFooterStatus(line: string): boolean {
  if (STATUS_WARNING_RE.test(line) || CODEX_QUOTA_BANNER_RE.test(line)) return true
  const status = line.replace(INLINE_STATUS_WARNING_RE, '').trim()
  const fields = status.split(/\s*·\s*/u)
  if (fields.every((field) => SHORTCUT_HINT_RE.test(field))) return true
  const firstUsage = fields.findIndex((field) => CONTEXT_USAGE_RE.test(field) || isQuotaField(field))
  return firstUsage !== -1 && (fields.length > 1 || isQuotaField(fields[0])) &&
    fields.slice(firstUsage).every((field) => CONTEXT_USAGE_RE.test(field) || isQuotaField(field) || QUOTA_RESET_RE.test(field))
}

/** Walk back from the viewport padding so status-like text inside a reply remains visible to the comparison. */
function bodyEnd(lines: string[]): number {
  let end = lines.length
  while (end > 0) {
    const line = lines[end - 1].trim()
    if (!line || CODEX_EMPTY_COMPOSER_RE.test(line) || isFooterStatus(line)) {
      end--
      continue
    }
    const below = lines[end]?.trim() ?? ''
    // Some clients break the context and quota fields onto separate terminal rows.
    if (CONTEXT_USAGE_RE.test(line) && isQuotaField(below.split(/\s*·\s*/u).find(Boolean) ?? '')) {
      end--
      continue
    }
    const above = lines[end - 2]?.trim() ?? ''
    if (FOOTER_WARNING_RE.test(line) && (isFooterStatus(above) || isFooterStatus(below))) {
      end--
      continue
    }
    break
  }
  return end
}
