/** Terminal hyperlink detection and safe activation tests. Author: jaswtao · Date: 2026-12-11 */
import assert from 'node:assert/strict'
import test from 'node:test'
import xterm from '@xterm/xterm'
import { loadService } from './load-service.mjs'

const {
  classifyLink,
  findTextLinks,
  bufferLinks,
  acceptClick,
  decideLink,
  bindTerminalLinks,
  setTerminalLinkConfirmer,
  confirmTerminalLink,
} = await loadService('terminal/links')
const windows = true
const click = { button: 0, shiftKey: false, altKey: false, detail: 1 }

function write(term, text) {
  return new Promise((resolve) => term.write(text, resolve))
}

test('网页链接保留查询参数，危险协议和可执行文件不会打开', () => {
  const url = 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=abc&user_code=NALN-JMBR'
  assert.deepEqual(classifyLink(url, windows), { target: url })
  assert.equal(classifyLink('HTTPS://Example.com/a', windows).target, 'https://example.com/a')
  assert.equal(classifyLink('javascript:alert(1)', windows), null)
  assert.equal(classifyLink('https://example.com/a\\b', windows), null)
  assert.equal(classifyLink('file:///C:/Windows/System32/calc.exe', windows), 'blocked')
  assert.equal(classifyLink('file:///C:/Users/a.png%2Eexe', windows), 'blocked')
  assert.equal(classifyLink('file://evil/share/a.png', windows), null)
  assert.deepEqual(classifyLink('file:///C:/Users/a%20b.png', windows), { target: 'C:\\Users\\a b.png' })
  assert.deepEqual(
    classifyLink('C:\\Users\\demo\\AppData\\Local\\Temp\\feishu-1210\\auth-qr.png', windows),
    { target: 'C:\\Users\\demo\\AppData\\Local\\Temp\\feishu-1210\\auth-qr.png' },
  )
  assert.equal(classifyLink('\\\\server\\share\\a.png', windows), null)
  assert.equal(classifyLink('file:///C:/Users/.bat', windows), 'blocked')
  assert.equal(classifyLink('C:\\Users\\.exe', windows), 'blocked')
  assert.equal(classifyLink('file:///C:/Users/a.png?raw=1', windows), null)
  assert.equal(classifyLink('file:///C:/Users/a.png#frag', windows), null)
  assert.deepEqual(classifyLink('file:///tmp/a.png', false), { target: '/tmp/a.png' })
  assert.deepEqual(classifyLink('/tmp/a.png', false), { target: '/tmp/a.png' })
  assert.equal(classifyLink('/tmp/../etc/passwd', false), null)
  assert.equal(classifyLink('/tmp/.sh', false), 'blocked')
  assert.equal(classifyLink('file:///tmp/a.png?x=1', false), null)
  assert.equal(classifyLink('file:///tmp/a.png#frag', false), null)
  assert.equal(classifyLink('file:///C:/Users/a.png', windows, false), null)
  assert.equal(classifyLink('C:\\Users\\demo\\a.png', windows, false), null)
  assert.deepEqual(classifyLink('https://example.com/a', windows, false), { target: 'https://example.com/a' })
  for (const extension of ['chm', 'settingcontent-ms', 'application', 'shs', 'shb', 'mst', 'library-ms', 'searchconnector-ms', 'theme', 'themepack', 'appxbundle', 'msixbundle', 'search-ms', 'diagcab', 'website', 'ps2', 'ps2xml', 'mshxml', 'msh1xml', 'msh2xml', 'jnlp', 'iso', 'img', 'vhd', 'vhdx', 'tool', 'workflow', 'terminal', 'pkg']) {
    assert.equal(classifyLink(`file:///C:/Users/a.${extension}`, windows), 'blocked', extension)
  }
})

test('屏幕上的链接必须和真实目标一致，看不到路径的文件要先确认', () => {
  const shown = 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=abc'
  assert.equal(decideLink(shown, shown, windows), 'open')
  assert.equal(decideLink(shown, 'https://evil.example/steal', windows), 'mismatch')
  assert.equal(decideLink('Authorize', 'https://example.com/a', windows), 'open')
  assert.equal(decideLink('see https://example.com/a.', 'https://example.com/a', windows), 'open')
  assert.equal(decideLink('https://example.com/a.', 'https://example.com/a', windows), 'open')
  assert.equal(decideLink('photo.png', 'C:\\Users\\a.png', windows), 'confirm')
  assert.equal(decideLink('C:\\Users\\a.png', 'C:\\Users\\a.png', windows), 'open')
  assert.equal(decideLink('open C:\\Users\\demo\\report.pdf.', 'C:\\Users\\demo\\report.pdf', windows), 'open')
  assert.equal(decideLink('open C:\\Users\\demo\\report.pdf.txt', 'C:\\Users\\demo\\report.pdf', windows), 'confirm')
  assert.equal(decideLink('see /tmp/safe-notes.txt', '/tmp/safe', false), 'confirm')
  assert.equal(decideLink('see /tmp/safe_2.png', '/tmp/safe', false), 'confirm')
  assert.equal(decideLink('C:\\Windows\\calc.exe', 'https://example.com/docs', windows), 'mismatch')
  assert.equal(decideLink('C:\\Users\\a.png', 'file:///C:/Windows/System32/calc.exe', windows), 'blocked')
})

test('普通文本里的链接去掉尾部标点，不把提示符路径当成链接', () => {
  assert.deepEqual(findTextLinks('PS C:\\Users\\demo> ', windows), [])
  const sentence = 'see https://example.com/a.'
  const sentenceLinks = findTextLinks(sentence, windows)
  assert.deepEqual(sentenceLinks, [{ start: 4, end: 25, target: 'https://example.com/a' }])
  assert.equal(sentence.slice(sentenceLinks[0].start, sentenceLinks[0].end), 'https://example.com/a')
  assert.deepEqual(findTextLinks('|https://example.com/a|', windows), [{ start: 1, end: 22, target: 'https://example.com/a' }])
  assert.deepEqual(findTextLinks('{https://example.com/a}', windows), [{ start: 1, end: 22, target: 'https://example.com/a' }])
  assert.deepEqual(findTextLinks('(https://example.com/a.)', windows), [{ start: 1, end: 22, target: 'https://example.com/a' }])
  assert.deepEqual(findTextLinks('https://example.com/a（说明）', windows), [{ start: 0, end: 21, target: 'https://example.com/a' }])
  const prose = '请用下面的链接完成授权。https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=abc&user_code=NALN-JMBR'
  const found = findTextLinks(prose, windows)
  assert.equal(found.length, 1)
  assert.equal(found[0].target.includes('user_code=NALN-JMBR'), true)
  assert.equal(prose.slice(found[0].start, found[0].end).startsWith('https://'), true)
})

test('宽字符和折行后的点击范围仍覆盖完整链接', async () => {
  const wide = new xterm.Terminal({ cols: 80, rows: 4 })
  await write(wide, '中文 https://example.com/a')
  const wideLinks = bufferLinks(wide.buffer.active, wide.cols, 1, windows)
  assert.equal(wideLinks.length, 1)
  assert.equal(wideLinks[0].target, 'https://example.com/a')
  assert.deepEqual(wideLinks[0].range.start, { x: 6, y: 1 })
  wide.dispose()

  const wrapped = new xterm.Terminal({ cols: 16, rows: 6 })
  const url = 'https://example.com/oauth/device'
  await write(wrapped, url)
  const first = bufferLinks(wrapped.buffer.active, wrapped.cols, 1, windows)
  const second = bufferLinks(wrapped.buffer.active, wrapped.cols, 2, windows)
  assert.equal(first.length, 1)
  assert.equal(first[0].target, url)
  assert.equal(first[0].range.start.y, 1)
  assert.ok(first[0].range.end.y > 1)
  assert.equal(second[0].target, url)
  wrapped.dispose()

  const narrow = new xterm.Terminal({ cols: 20, rows: 40 })
  const longUrl = `https://example.com/${'a'.repeat(700)}`
  await write(narrow, longUrl)
  const longLinks = bufferLinks(narrow.buffer.active, narrow.cols, 1, windows)
  assert.equal(longLinks.length, 1)
  assert.equal(longLinks[0].target, longUrl)
  narrow.dispose()

  const wideEnd = new xterm.Terminal({ cols: 80, rows: 4 })
  await write(wideEnd, 'https://example.com/中文')
  const wideEndLinks = bufferLinks(wideEnd.buffer.active, wideEnd.cols, 1, windows)
  assert.equal(wideEndLinks.length, 1)
  assert.deepEqual(wideEndLinks[0].range.start, { x: 1, y: 1 })
  assert.deepEqual(wideEndLinks[0].range.end, { x: 24, y: 1 })
  wideEnd.dispose()

  const tabbed = new xterm.Terminal({ cols: 80, rows: 4 })
  await write(tabbed, 'foo\thttps://example.com/a\tbar')
  const tabbedLinks = bufferLinks(tabbed.buffer.active, tabbed.cols, 1, windows)
  assert.equal(tabbedLinks.length, 1)
  assert.equal(tabbedLinks[0].target, 'https://example.com/a')
  assert.deepEqual(tabbedLinks[0].range.start, { x: 9, y: 1 })
  assert.deepEqual(tabbedLinks[0].range.end, { x: 29, y: 1 })
  tabbed.dispose()

  const huge = new xterm.Terminal({ cols: 80, rows: 30 })
  await write(huge, `https://example.com/${'b'.repeat(4200)}`)
  assert.deepEqual(bufferLinks(huge.buffer.active, huge.cols, 1, windows), [])
  huge.dispose()
})

test('左键打开 OSC 8 和文本链接，选择、修饰键和可执行文件不打开', async () => {
  const term = new xterm.Terminal({ cols: 80, rows: 4 })
  await write(term, 'open https://example.com/a now')
  const opened = []
  let selected = false
  let provider = null
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => selected,
    options,
    registerLinkProvider(value) {
      provider = value
      return { dispose() { provider = null } }
    },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    mismatch: () => opened.push('mismatch'),
    confirm: (target) => { opened.push(`confirm:${target}`); return false },
  })
  const range = { start: { x: 6, y: 1 }, end: { x: 26, y: 1 } }
  options.linkHandler.activate(click, 'https://example.com/a', range)
  assert.deepEqual(opened, ['https://example.com/a'])
  options.linkHandler.activate(click, 'https://example.com/from-osc', range)
  options.linkHandler.activate({ ...click, shiftKey: true }, 'https://example.com/a', range)
  options.linkHandler.activate({ ...click, detail: 2 }, 'https://example.com/a', range)
  options.linkHandler.activate(click, 'javascript:alert(1)', range)
  assert.deepEqual(opened, ['https://example.com/a', 'mismatch'])
  options.linkHandler.activate(click, 'file:///C:/Windows/System32/calc.exe', range)
  assert.deepEqual(opened, ['https://example.com/a', 'mismatch', 'blocked'])
  options.linkHandler.hover(click, 'https://example.com/a', range)
  options.linkHandler.leave(click, 'https://example.com/a', range)
  selected = true
  options.linkHandler.activate(click, 'https://example.com/blocked-by-selection', range)
  assert.equal(opened.at(-1), 'blocked')

  let fromText = null
  provider.provideLinks(1, (links) => { fromText = links })
  assert.equal(fromText[0].text, 'https://example.com/a')
  selected = false
  fromText[0].activate(click)
  assert.equal(opened.at(-1), 'blocked')
  await new Promise((resolve) => setTimeout(resolve, 420))
  fromText[0].activate(click)
  assert.equal(opened.at(-1), 'https://example.com/a')
  assert.equal(acceptClick({ ...click, altKey: true }, false), false)
  binding.dispose()
  assert.equal(options.linkHandler, null)
  assert.equal(provider, null)
  term.dispose()
})

test('屏幕上看不到完整路径时，确认后才打开文件', async () => {
  const term = new xterm.Terminal({ cols: 40, rows: 3 })
  await write(term, 'photo.png')
  const opened = []
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options,
    registerLinkProvider() { return { dispose() {} } },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    confirm: (target) => { opened.push(`confirm:${target}`); return true },
  })
  options.linkHandler.activate(click, 'C:\\Users\\a.png', { start: { x: 1, y: 1 }, end: { x: 9, y: 1 } })
  assert.deepEqual(opened, ['confirm:C:\\Users\\a.png', 'C:\\Users\\a.png'])
  binding.dispose()
  term.dispose()
})

test('同行多链接按点击范围校验，防止同行藏目标绕过且不误杀合法 OSC 8 链接', async () => {
  const term = new xterm.Terminal({ cols: 80, rows: 4 })
  await write(term, 'Visit https://a.example or Docs https://evil.example https://good.example')
  const opened = []
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options,
    registerLinkProvider() { return { dispose() {} } },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    mismatch: () => opened.push('mismatch'),
  })
  // Click "Docs" (1-based columns 28..31) pointing to another HTTPS URL on a line that also contains https://a.example.
  options.linkHandler.activate(click, 'https://b.example/docs', { start: { x: 28, y: 1 }, end: { x: 31, y: 1 } })
  // Click "https://good.example" (columns 54..73) disguised to open https://evil.example also present on the same line.
  options.linkHandler.activate(click, 'https://evil.example', { start: { x: 54, y: 1 }, end: { x: 73, y: 1 } })
  assert.deepEqual(opened, ['https://b.example/docs', 'mismatch'])
  binding.dispose()
  term.dispose()
})

test('跨软折行的 OSC 8 链接在点击任意一段时仍可校验通过', async () => {
  const term = new xterm.Terminal({ cols: 16, rows: 4 })
  const url = 'https://example.com/oauth/device'
  await write(term, url)
  const opened = []
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options,
    registerLinkProvider() { return { dispose() {} } },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    mismatch: () => opened.push('mismatch'),
  })
  options.linkHandler.activate(click, url, { start: { x: 1, y: 1 }, end: { x: 16, y: 1 } })
  await new Promise((resolve) => setTimeout(resolve, 420))
  options.linkHandler.activate(click, url, { start: { x: 1, y: 2 }, end: { x: 16, y: 2 } })
  assert.deepEqual(opened, [url, url])
  binding.dispose()
  term.dispose()
})

test('远程终端模式只允许网页链接，不打开本地文件且不识别 file:// 链接', async () => {
  const term = new xterm.Terminal({ cols: 80, rows: 4 })
  await write(term, 'file:///C:/Users/a.png https://example.com/a')
  const opened = []
  let provider = null
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options,
    registerLinkProvider(value) {
      provider = value
      return { dispose() { provider = null } }
    },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    allowLocal: false,
    confirm: () => true,
  })
  assert.equal(options.linkHandler.allowNonHttpProtocols, false)
  let found = null
  provider.provideLinks(1, (links) => { found = links })
  assert.equal(found.length, 1)
  assert.equal(found[0].text, 'https://example.com/a')
  options.linkHandler.activate(click, 'file:///C:/Users/a.png', { start: { x: 1, y: 1 }, end: { x: 22, y: 1 } })
  options.linkHandler.activate(click, 'https://example.com/a', { start: { x: 24, y: 1 }, end: { x: 44, y: 1 } })
  assert.deepEqual(opened, ['https://example.com/a'])
  binding.dispose()
  term.dispose()
})

test('悬停提示在靠近右边界和底边界时自动约束并向上翻转', async () => {
  const term = new xterm.Terminal({ cols: 40, rows: 3 })
  await write(term, 'https://example.com/a')
  const appended = []
  const root = {
    ownerDocument: {
      createElement() {
        return {
          className: '',
          textContent: '',
          offsetWidth: 200,
          offsetHeight: 30,
          style: {},
          setAttribute() {},
          remove() {},
        }
      },
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 300, height: 100 }
    },
    appendChild(node) { appended.push(node) },
  }
  const options = {}
  const host = {
    element: root,
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options,
    registerLinkProvider() { return { dispose() {} } },
  }
  const binding = bindTerminalLinks(host, () => {}, () => {})
  options.linkHandler.hover({ clientX: 280, clientY: 90 }, 'https://example.com/a')
  assert.equal(appended.length, 1)
  assert.equal(appended[0].style.left, '100px')
  assert.equal(appended[0].style.top, '52px')
  assert.equal(appended[0].style.display, 'block')
  // Unsupported protocols must not render into the hover tooltip.
  options.linkHandler.hover({ clientX: 20, clientY: 20 }, 'javascript:alert(1)')
  assert.equal(appended[0].style.display, 'none')
  options.linkHandler.hover({ clientX: 20, clientY: 20 }, 'https://example.com/a')
  assert.equal(appended[0].style.display, 'block')
  options.linkHandler.activate(click, 'https://example.com/a', { start: { x: 1, y: 1 }, end: { x: 21, y: 1 } })
  assert.equal(appended[0].style.display, 'none')
  binding.dispose()
  term.dispose()
})

test('软折行处紧跟标点的普通文本链接点击不会误报不一致', async () => {
  const term = new xterm.Terminal({ cols: 20, rows: 4 })
  await write(term, 'https://example.com/。')
  const opened = []
  let provider = null
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options: {},
    registerLinkProvider(value) { provider = value; return { dispose() {} } },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    mismatch: () => opened.push('mismatch'),
  })
  let links = null
  provider.provideLinks(1, (value) => { links = value })
  assert.equal(links.length, 1)
  links[0].activate(click)
  assert.deepEqual(opened, ['https://example.com/'])
  binding.dispose()
  term.dispose()
})

test('鼠标跟踪模式下裸左键不打开链接，按 Ctrl 或 Meta 时可打开', async () => {
  const term = new xterm.Terminal({ cols: 40, rows: 3 })
  await write(term, 'https://example.com/a')
  const opened = []
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    modes: { mouseTrackingMode: 'vt200' },
    hasSelection: () => false,
    options,
    registerLinkProvider() { return { dispose() {} } },
  }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'))
  const range = { start: { x: 1, y: 1 }, end: { x: 21, y: 1 } }
  options.linkHandler.activate(click, 'https://example.com/a', range)
  assert.deepEqual(opened, [])
  options.linkHandler.activate({ ...click, ctrlKey: true }, 'https://example.com/a', range)
  assert.deepEqual(opened, ['https://example.com/a'])
  assert.equal(acceptClick(click, false, true), false)
  assert.equal(acceptClick({ ...click, metaKey: true }, false, true), true)
  binding.dispose()
  term.dispose()
})

test('异步确认支持取消后重试、等待期间防重入以及销毁后忽略结果', async () => {
  const term = new xterm.Terminal({ cols: 40, rows: 3 })
  await write(term, 'photo.png')
  const opened = []
  const pending = []
  const options = {}
  const host = {
    get cols() { return term.cols },
    buffer: term.buffer,
    hasSelection: () => false,
    options,
    registerLinkProvider() { return { dispose() {} } },
  }
  const range = { start: { x: 1, y: 1 }, end: { x: 9, y: 1 } }
  const binding = bindTerminalLinks(host, (target) => opened.push(target), () => opened.push('blocked'), {
    confirm: (target) => new Promise((resolve) => pending.push({ target, resolve })),
  })
  options.linkHandler.activate(click, 'C:\\Users\\a.png', range)
  // Duplicate click while awaiting confirmation is ignored.
  options.linkHandler.activate(click, 'C:\\Users\\a.png', range)
  assert.equal(pending.length, 1)
  pending.shift().resolve(false)
  await Promise.resolve()
  assert.deepEqual(opened, [])

  // Cancelling does not throttle an immediate retry.
  options.linkHandler.activate(click, 'C:\\Users\\a.png', range)
  assert.equal(pending.length, 1)
  pending.shift().resolve(true)
  await Promise.resolve()
  assert.deepEqual(opened, ['C:\\Users\\a.png'])

  await new Promise((resolve) => setTimeout(resolve, 420))
  options.linkHandler.activate(click, 'C:\\Users\\a.png', range)
  assert.equal(pending.length, 1)
  binding.dispose()
  pending.shift().resolve(true)
  await Promise.resolve()
  assert.deepEqual(opened, ['C:\\Users\\a.png'])
  term.dispose()

  assert.equal(await confirmTerminalLink('C:\\Users\\a.png'), false)
  setTerminalLinkConfirmer(async (target) => target === 'C:\\Users\\a.png')
  try {
    assert.equal(await confirmTerminalLink('C:\\Users\\a.png'), true)
  } finally {
    setTerminalLinkConfirmer(null)
  }
})
