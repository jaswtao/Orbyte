/**
 * Make terminal hyperlinks clickable and open them outside the webview.
 * The page CSP blocks xterm's default window.open, and file links are ignored
 * unless a host handler accepts them.
 *
 * Author: jaswtao
 * Date: 2026-12-11
 */
import type { Terminal } from '@xterm/xterm'

const MAX_LENGTH = 4096
const BLOCKED_EXTENSIONS = new Set([
  'exe', 'com', 'bat', 'cmd', 'scr', 'pif', 'msi', 'msp', 'lnk', 'js', 'jse', 'vbs', 'vbe',
  'wsf', 'wsh', 'ps1', 'psm1', 'psd1', 'psc1', 'ps1xml', 'psc2', 'reg', 'inf', 'msc', 'dll',
  'hta', 'cpl', 'jar', 'app', 'command', 'sh', 'bash', 'zsh', 'ksh', 'csh', 'desktop', 'url',
  'scf', 'msix', 'appx', 'cab', 'gadget', 'msh', 'msh1', 'msh2', 'vb', 'ws', 'wsc', 'sct', 'appref-ms',
  'chm', 'settingcontent-ms', 'application', 'shs', 'shb', 'mst', 'library-ms', 'searchconnector-ms',
  'theme', 'themepack', 'appxbundle', 'msixbundle',
  'search-ms', 'diagcab', 'website', 'ps2', 'ps2xml', 'mshxml', 'msh1xml', 'msh2xml',
  'jnlp', 'iso', 'img', 'vhd', 'vhdx', 'tool', 'workflow', 'terminal', 'pkg',
])

let terminalLinkConfirmer: ((target: string) => Promise<boolean>) | null = null

export function setTerminalLinkConfirmer(handler: ((target: string) => Promise<boolean>) | null): void {
  terminalLinkConfirmer = handler
}

export function confirmTerminalLink(target: string): Promise<boolean> {
  return terminalLinkConfirmer ? terminalLinkConfirmer(target) : Promise.resolve(false)
}

export interface LinkRange {
  start: { x: number; y: number }
  end: { x: number; y: number }
}

export interface BufferLink {
  target: string
  range: LinkRange
}

interface LinkCell {
  getWidth(): number
  getChars(): string
}

interface LinkLine {
  isWrapped: boolean
  length: number
  getCell(x: number): LinkCell | undefined
}

interface LinkBuffer {
  length: number
  getLine(y: number): LinkLine | undefined
}

interface LinkClick {
  button: number
  shiftKey: boolean
  altKey: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  detail: number
}

export function hostIsWindows(): boolean {
  const platform = globalThis.navigator?.platform ?? ''
  if (platform) return /^Win/i.test(platform)
  return true
}

/** A string the host may open, or a file link whose type is refused. */
export function classifyLink(raw: string, windows = hostIsWindows(), allowLocal = true): { target: string } | 'blocked' | null {
  const text = raw.trim()
  if (!text || text.length > MAX_LENGTH || /[\u0000-\u001f]/.test(text)) return null
  if (/^https?:\/\//i.test(text)) return httpTarget(text)
  if (!allowLocal) return null
  if (/^file:\/\//i.test(text)) return fileTarget(text, windows)
  if (windows && /^[A-Za-z]:[\\/]/.test(text)) return pathResult(windowsPath(text.replace(/\//g, '\\')))
  if (!windows && text.startsWith('/') && !text.startsWith('//')) return pathResult(posixPath(text))
  return null
}

export function findTextLinks(text: string, windows = hostIsWindows(), allowLocal = true): Array<{ start: number; end: number; target: string }> {
  const links: Array<{ start: number; end: number; target: string }> = []
  for (const match of text.matchAll(/(?:https?:\/\/|file:\/\/)[^\s<>"'`\\{}^|（【「『《]+/gi)) {
    const start = match.index ?? 0
    if (start > 0 && /[A-Za-z0-9]/.test(text[start - 1]!)) continue
    const raw = trimTrail(match[0])
    const classified = classifyLink(raw, windows, allowLocal)
    if (!classified || classified === 'blocked') continue
    links.push({ start, end: start + raw.length, target: classified.target })
  }
  return links
}

export function bufferLinks(buffer: LinkBuffer, cols: number, lineNumber: number, windows = hostIsWindows(), allowLocal = true): BufferLink[] {
  if (cols < 1 || lineNumber < 1) return []
  const pieces = logicalLine(buffer, cols, lineNumber)
  if (!pieces?.length) return []
  const text = pieces.map((piece) => piece.text).join('')
  const links: BufferLink[] = []
  for (const link of findTextLinks(text, windows, allowLocal)) {
    const range = rangeOf(pieces, link.start, link.end)
    if (!range || range.start.y > lineNumber || range.end.y < lineNumber) continue
    links.push({ target: link.target, range })
  }
  return links
}

export function acceptClick(event: LinkClick, selecting: boolean, mouseTracking = false): boolean {
  if (event.button !== 0 || event.shiftKey || event.altKey || event.detail >= 2 || selecting) return false
  return !mouseTracking || Boolean(event.ctrlKey || event.metaKey)
}

export type LinkDecision = 'open' | 'blocked' | 'mismatch' | 'confirm'

/** OSC 8 may display different text than the URI. Agree, or ask before opening a file path. */
export function decideLink(display: string, target: string, windows = hostIsWindows(), allowLocal = true): LinkDecision {
  const resolved = classifyLink(target, windows, allowLocal)
  if (resolved === 'blocked') return 'blocked'
  if (!resolved) return 'mismatch'
  const wanted = resolved.target
  const trimmedDisplay = display.trim()
  const direct = classifyLink(trimmedDisplay, windows, allowLocal)
  if (direct === 'blocked') return 'mismatch'
  if (direct) {
    if (sameTarget(direct.target, wanted)) return 'open'
    const trimmedUrl = trimTrail(trimmedDisplay)
    if (trimmedUrl !== trimmedDisplay) {
      const cleaned = classifyLink(trimmedUrl, windows, allowLocal)
      if (cleaned && cleaned !== 'blocked' && sameTarget(cleaned.target, wanted)) return 'open'
    }
    return 'mismatch'
  }
  const found = findTextLinks(display, windows, allowLocal)
  if (found.some((link) => sameTarget(link.target, wanted))) return 'open'
  if (found.length > 0) return 'mismatch'
  if (containsTarget(display, wanted)) return 'open'
  if (!/^https?:\/\//i.test(wanted)) return 'confirm'
  return 'open'
}

export function bindTerminalLinks(
  term: Terminal,
  open: (target: string) => void,
  deny: () => void,
  extra: { confirm?: (target: string) => boolean | Promise<boolean>, mismatch?: () => void, allowLocal?: boolean } = {},
): { dispose(): void } {
  let recent = ''
  let recentAt = 0
  let disposed = false
  let confirming = false
  const tooltip = linkTooltip(term)
  const mismatch = extra.mismatch ?? deny
  const confirm = extra.confirm ?? (() => false)
  const allowLocal = extra.allowLocal !== false
  const begin = (target: string) => {
    const now = Date.now()
    if (target === recent && now - recentAt < 400) return false
    recent = target
    recentAt = now
    return true
  }
  const activate = (event: LinkClick, text: string, range?: LinkRange, expandWrapped = true) => {
    const mouseTracking = Boolean(term.modes?.mouseTrackingMode && term.modes.mouseTrackingMode !== 'none')
    if (!acceptClick(event, term.hasSelection(), mouseTracking)) return
    const classified = classifyLink(text, undefined, allowLocal)
    if (classified === 'blocked') { tooltip.hide(); deny(); return }
    if (!classified || !range) return
    const display = rangeText(term.buffer.active, term.cols, range, expandWrapped)
    if (display === null) { tooltip.hide(); mismatch(); return }
    const decision = decideLink(display, classified.target, undefined, allowLocal)
    if (decision === 'blocked') { tooltip.hide(); deny(); return }
    if (decision === 'mismatch') { tooltip.hide(); mismatch(); return }
    tooltip.hide()
    if (decision === 'confirm') {
      if (confirming) return
      const result = confirm(classified.target)
      if (typeof result === 'boolean') {
        if (!result || !begin(classified.target)) return
        open(classified.target)
        return
      }
      confirming = true
      void Promise.resolve(result).then((approved) => {
        confirming = false
        if (disposed || !approved || !begin(classified.target)) return
        open(classified.target)
      }, () => {
        confirming = false
      })
      return
    }
    if (!begin(classified.target)) return
    open(classified.target)
  }
  const provider = term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      try {
        const links = bufferLinks(term.buffer.active, term.cols, lineNumber, undefined, allowLocal).map((link) => ({
          range: link.range,
          text: link.target,
          activate(event: MouseEvent) { activate(event, link.target, link.range, false) },
          hover(event: MouseEvent) { tooltip.show(link.target, event) },
          leave() { tooltip.hide() },
        }))
        callback(links.length ? links : undefined)
      } catch {
        callback(undefined)
      }
    },
  })
  term.options.linkHandler = {
    allowNonHttpProtocols: allowLocal,
    activate(event, text, range) { activate(event, text, range, true) },
    hover(event, text) {
      const classified = classifyLink(text, undefined, allowLocal)
      if (!classified) { tooltip.hide(); return }
      tooltip.show(classified === 'blocked' ? text.trim() : classified.target, event)
    },
    leave() { tooltip.hide() },
  }
  return {
    dispose() {
      disposed = true
      tooltip.dispose()
      provider.dispose()
      term.options.linkHandler = null
    },
  }
}

function httpTarget(text: string): { target: string } | null {
  if (/[\s\\"<>`^{}|]/.test(text)) return null
  let url: URL
  try { url = new URL(text) } catch { return null }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !/[A-Za-z0-9]/.test(url.hostname)) return null
  if (url.href.length > MAX_LENGTH) return null
  return { target: url.href }
}

function fileTarget(text: string, windows: boolean): { target: string } | 'blocked' | null {
  let url: URL
  try { url = new URL(text) } catch { return null }
  if (url.protocol !== 'file:' || url.username || url.password || url.search || url.hash || url.hostname) return null
  let path: string
  try { path = decodeURIComponent(url.pathname) } catch { return null }
  if (windows) {
    const drive = /^\/([A-Za-z]:\/.*)$/.exec(path)
    if (!drive?.[1]) return null
    return pathResult(windowsPath(drive[1].replace(/\//g, '\\')))
  }
  return pathResult(posixPath(path))
}

function pathResult(path: string | 'blocked' | null): { target: string } | 'blocked' | null {
  if (path === 'blocked' || path === null) return path
  return { target: path }
}

function windowsPath(text: string): string | 'blocked' | null {
  if (!/^[A-Za-z]:\\/.test(text) || text.slice(2).includes(':')) return null
  if (/[<>"|?*\u0000-\u001f]/.test(text) || text.split('\\').includes('..')) return null
  return blockedExtension(text) ? 'blocked' : text
}

function posixPath(text: string): string | 'blocked' | null {
  if (!text.startsWith('/') || text.startsWith('//') || text.split('/').includes('..')) return null
  if (/[\u0000-\u001f]/.test(text)) return null
  return blockedExtension(text) ? 'blocked' : text
}

function blockedExtension(path: string): boolean {
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const trimmed = name.replace(/[. ]+$/g, '')
  const dot = trimmed.lastIndexOf('.')
  if (dot < 0) return false
  return BLOCKED_EXTENSIONS.has(trimmed.slice(dot + 1).toLowerCase())
}

function trimTrail(value: string): string {
  let end = value.length
  while (end > 0) {
    const previous = end
    while (end > 0 && '.,;:!?。，、；：！？"\'“”‘’》」』'.includes(value[end - 1]!)) end--
    while (end > 0 && ')]】）'.includes(value[end - 1]!)) {
      const closer = value[end - 1]!
      const opener = closer === ')' ? '(' : closer === ']' ? '[' : closer === '】' ? '【' : '（'
      const body = value.slice(0, end - 1)
      const opens = body.split(opener).length - 1
      const closes = body.split(closer).length - 1
      if (opens > closes) break
      end--
    }
    if (end === previous) break
  }
  return value.slice(0, end)
}

interface Piece { row: number; text: string; starts: number[]; ends: number[] }

function logicalLine(buffer: LinkBuffer, cols: number, lineNumber: number): Piece[] | null {
  let start = lineNumber - 1
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--
  const pieces: Piece[] = []
  let chars = 0
  for (let row = start; row < buffer.length; row++) {
    const line = buffer.getLine(row)
    if (!line) break
    const cells = readCells(line, cols)
    if (chars + cells.text.length > MAX_LENGTH) return null
    chars += cells.text.length
    pieces.push({ row: row + 1, text: cells.text, starts: cells.starts, ends: cells.ends })
    if (!buffer.getLine(row + 1)?.isWrapped) return pieces
  }
  return pieces.length ? pieces : null
}

/** Extract only the visible text covered by the clicked range, joining wrapped continuations at soft-wrap edges. */
function rangeText(buffer: LinkBuffer, cols: number, range: LinkRange, expandWrapped = true): string | null {
  if (cols < 1 || range.start.y < 1 || range.end.y < range.start.y || range.end.y > buffer.length) return null
  if (range.start.x < 1 || range.end.x < 1 || (range.start.y === range.end.y && range.start.x > range.end.x)) return null
  let text = ''
  for (let y = range.start.y; y <= range.end.y; y++) {
    const line = buffer.getLine(y - 1)
    if (!line) return null
    const fromCol = y === range.start.y ? range.start.x : 1
    const toCol = y === range.end.y ? range.end.x : cols
    const slice = readCellsRange(line, cols, fromCol, toCol)
    if (text.length + slice.length > MAX_LENGTH) return null
    text += slice
  }
  if (!expandWrapped) return text
  if (text && range.start.x === 1 && buffer.getLine(range.start.y - 1)?.isWrapped && !/\s/.test(text[0]!)) {
    let prefix = ''
    for (let row = range.start.y - 2; row >= 0; row--) {
      const line = buffer.getLine(row)
      if (!line) break
      const lineText = readCells(line, cols).text
      const match = /\S+$/.exec(lineText)
      if (!match) break
      if (prefix.length + match[0].length + text.length > MAX_LENGTH) return null
      prefix = match[0] + prefix
      if (match[0].length < lineText.length || !line.isWrapped) break
    }
    text = prefix + text
  }
  const endLine = buffer.getLine(range.end.y - 1)
  const endLimit = endLine ? lastContentColumn(endLine, cols) : 0
  if (text && endLimit > 0 && range.end.x >= endLimit && buffer.getLine(range.end.y)?.isWrapped && !/\s/.test(text[text.length - 1]!)) {
    for (let row = range.end.y; row < buffer.length; row++) {
      const line = buffer.getLine(row)
      if (!line?.isWrapped) break
      const lineText = readCells(line, cols).text
      const match = /^\S+/.exec(lineText)
      if (!match) break
      if (text.length + match[0].length > MAX_LENGTH) return null
      text += match[0]
      if (match[0].length < lineText.length) break
    }
  }
  return text
}

function sameTarget(left: string, right: string): boolean {
  if (left === right) return true
  if (/^[A-Za-z]:\\/.test(left) && /^[A-Za-z]:\\/.test(right)) return left.toLowerCase() === right.toLowerCase()
  return false
}

function containsTarget(display: string, wanted: string): boolean {
  const windowsPath = /^[A-Za-z]:\\/.test(wanted)
  const haystack = windowsPath ? display.toLowerCase() : display
  const needle = windowsPath ? wanted.toLowerCase() : wanted
  let from = 0
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) return false
    const before = index === 0 ? '' : haystack[index - 1]!
    const after = index + needle.length >= haystack.length ? '' : haystack[index + needle.length]!
    const next = index + needle.length + 1 >= haystack.length ? '' : haystack[index + needle.length + 1]!
    if (isBeforeBoundary(before) && isAfterBoundary(after, next)) return true
    from = index + 1
  }
  return false
}

function isBeforeBoundary(char: string): boolean {
  return char === '' || !/[\p{L}\p{N}\\/._~-]/u.test(char)
}

function isAfterBoundary(char: string, next: string): boolean {
  if (char === '') return true
  if (char === '.') return next === '' || !/[\p{L}\p{N}_~.-]/u.test(next)
  return !/[\p{L}\p{N}\\/_~-]/u.test(char)
}

function linkTooltip(term: Terminal): { show(text: string, event: { clientX: number, clientY: number }): void, hide(): void, dispose(): void } {
  let tip: HTMLElement | null = null
  return {
    show(text, event) {
      const root = term.element
      if (!root) return
      if (!tip) {
        tip = root.ownerDocument.createElement('div')
        tip.className = 'xterm-hover terminal-link-target'
        tip.setAttribute('role', 'tooltip')
        root.appendChild(tip)
      }
      tip.textContent = text
      tip.style.display = 'block'
      const bounds = root.getBoundingClientRect()
      const tipWidth = tip.offsetWidth || 0
      const tipHeight = tip.offsetHeight || 0
      const rawLeft = event.clientX - bounds.left + 12
      const left = bounds.width > 0
        ? Math.min(Math.max(0, rawLeft), Math.max(0, bounds.width - tipWidth))
        : Math.max(0, rawLeft)
      const belowTop = event.clientY - bounds.top + 18
      const top = bounds.height > 0 && tipHeight > 0 && belowTop + tipHeight > bounds.height
        ? Math.max(0, event.clientY - bounds.top - tipHeight - 8)
        : Math.max(0, belowTop)
      tip.style.left = `${left}px`
      tip.style.top = `${top}px`
    },
    hide() { if (tip) tip.style.display = 'none' },
    dispose() { tip?.remove(); tip = null },
  }
}

function lastContentIndex(line: LinkLine, from: number, to: number): number {
  for (let x = to - 1; x >= from; x--) {
    const cell = line.getCell(x)
    if (cell && cell.getWidth() > 0 && cell.getChars()) return x
  }
  return -1
}

function lastContentColumn(line: LinkLine, cols: number): number {
  const limit = Math.min(line.length, cols)
  const last = lastContentIndex(line, 0, limit)
  if (last < 0) return 0
  const cell = line.getCell(last)
  return last + Math.max(1, cell?.getWidth() ?? 1)
}

function readCellsRange(line: LinkLine, cols: number, fromCol: number, toCol: number): string {
  const start = Math.max(0, fromCol - 1)
  const end = Math.min(line.length, cols, toCol)
  const last = lastContentIndex(line, start, end)
  if (last < start) return ''
  let text = ''
  for (let x = start; x <= last; x++) {
    const cell = line.getCell(x)
    if (!cell || cell.getWidth() === 0) continue
    text += cell.getChars() || ' '
  }
  return text
}

function readCells(line: LinkLine, cols: number): { text: string; starts: number[]; ends: number[] } {
  const limit = Math.min(line.length, cols)
  const last = lastContentIndex(line, 0, limit)
  if (last < 0) return { text: '', starts: [], ends: [] }
  let text = ''
  const starts: number[] = []
  const ends: number[] = []
  for (let x = 0; x <= last; x++) {
    const cell = line.getCell(x)
    if (!cell || cell.getWidth() === 0) continue
    const chars = cell.getChars() || ' '
    const startCol = x + 1
    const endCol = x + Math.max(1, cell.getWidth())
    for (let index = 0; index < chars.length; index++) {
      starts.push(startCol)
      ends.push(endCol)
    }
    text += chars
  }
  return { text, starts, ends }
}

function rangeOf(pieces: Piece[], start: number, end: number): LinkRange | null {
  const first = locate(pieces, start, false)
  const last = locate(pieces, end - 1, true)
  if (!first || !last) return null
  return { start: first, end: last }
}

function locate(pieces: Piece[], index: number, useEnd: boolean): { x: number; y: number } | null {
  let offset = 0
  for (const piece of pieces) {
    if (index < offset + piece.text.length) {
      const column = (useEnd ? piece.ends : piece.starts)[index - offset]
      return column === undefined ? null : { x: column, y: piece.row }
    }
    offset += piece.text.length
  }
  return null
}
