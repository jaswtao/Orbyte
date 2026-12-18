/** 侧栏行为回归。Author: jaswtao · Date: 2026-10-14 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'
import { compile, computed, createRenderer, h, nextTick, reactive, ref, watch } from 'vue'
import { loadService } from './load-service.mjs'
const { buildMenuOptions, setLocale } = await loadService('sidebar/menu')
const { dragPayload, parseDragPayload, reorderGroupIds, reorderProjectEntries } = await loadService('sidebar/reorder')
const { filterProjects, firstVisibleProject } = await loadService('sidebar/filter')
const { listScrollbarWidth, resolvePinnedEdge } = await loadService('sidebar/pinnedActive')
const target = { kind: 'project', id: 'a' }
test('空目标没有菜单', () => assert.deepEqual(buildMenuOptions(null, [], null, false), []))
test('复制项目预填原目录并允许选择其他分组', async () => {
  const source = await readFile(new URL('../src/components/dialogs/ProjectDialog.vue', import.meta.url), 'utf8')
  const script = source.split('<script setup lang="ts">')[1].split('</script>')[0].replace(/^import .*$/gm, '')
  const show = ref(false), calls = []
  const project = { id: 'source', name: 'Service', path: 'C:/service', groupId: 'a', favorite: true }
  const store = { groups: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], projects: [project], run: async (action) => { await action(); return true } }
  const context = vm.createContext({
    computed, reactive, watch, defineProps: () => ({ project: null, duplicateSource: project }), defineModel: () => show,
    useProjects: () => store, t: (_key, params) => params ? `${params.name} copy` : '',
    copyName: (name) => Array.from(`${name} copy`).slice(0, 100).join(''),
    projectApi: { duplicateProject: async (id, input) => { calls.push([id, { ...input }]); return 'copy' }, setSetting: async () => {} },
  })
  vm.runInContext(ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context)
  const run = (code) => vm.runInContext(code, context)
  show.value = true
  await nextTick()
  assert.equal(run('form.path'), 'C:/service')
  run("form.groupId = 'b'")
  await run('saveProject()')
  assert.equal(calls[0][0], 'source')
  assert.equal(calls[0][1].path, 'C:/service')
  assert.equal(calls[0][1].groupId, 'b')
  assert.equal(show.value, false)
  project.name = '项'.repeat(100)
  show.value = true
  await nextTick()
  assert.equal([...run('form.name')].length, 100)
})
test('分组菜单可添加项目、重命名和删除', () => assert.deepEqual(buildMenuOptions({ kind: 'group', id: 'g' }, [], null, false).map((o) => [o.key, o.label]), [['add-project', 'Add project'], ['rename', 'Rename group'], ['delete', 'Delete group']]))
test('收藏文案跟随项目状态', () => { for (const favorite of [false, true]) assert.equal(buildMenuOptions(target, [{ id: 'a', favorite }], null, false).find((o) => o.key === 'favorite').label, favorite ? 'Remove favorite' : 'Favorite project') })

test('隐藏菜单跟随项目状态并支持中英文', () => {
  for (const language of ['en', 'zh']) {
    setLocale(language)
    try {
      for (const hidden of [false, true]) {
        const label = buildMenuOptions(target, [{ id: 'a', hidden }], null, false).find((o) => o.key === 'hidden').label
        assert.equal(label, language === 'zh' ? (hidden ? '取消隐藏' : '隐藏项目') : (hidden ? 'Unhide project' : 'Hide project'))
      }
    } finally { setLocale('en') }
  }
})

const visibilityProjects = [
  { id: 'hidden', name: 'Alpha hidden', path: 'C:/hidden', groupId: 'a', favorite: true, hidden: true },
  { id: 'other', name: 'Other', path: 'C:/other', groupId: 'b', favorite: false, hidden: false },
  { id: 'visible', name: 'Alpha visible', path: 'C:/visible', groupId: 'a', favorite: true, hidden: false },
  { id: 'loose', name: 'Loose', path: 'C:/loose', groupId: null, favorite: true, hidden: false },
]

test('隐藏过滤与搜索、收藏组合，保留原始顺序和数组', () => {
  const original = structuredClone(visibilityProjects)
  assert.deepEqual(filterProjects(visibilityProjects, false).map((p) => p.id), ['other', 'visible', 'loose'])
  assert.deepEqual(filterProjects(visibilityProjects, true, true, 'ALPHA').map((p) => p.id), ['hidden', 'visible'])
  assert.deepEqual(filterProjects(visibilityProjects, false, true, 'ALPHA').map((p) => p.id), ['visible'])
  assert.deepEqual(filterProjects(visibilityProjects, false, false, 'C:/other').map((p) => p.id), ['other'])
  assert.deepEqual(visibilityProjects, original)
})

test('替代项目按分组顺序选择，排除目标和隐藏项目，支持无候选', () => {
  assert.equal(firstVisibleProject(visibilityProjects, ['a', 'b', ''], 'hidden', false, '').id, 'visible')
  assert.equal(firstVisibleProject(visibilityProjects, ['b', 'a', ''], 'hidden', false, '').id, 'other')
  assert.equal(firstVisibleProject(visibilityProjects, ['a', 'b', ''], 'visible', true, '').id, 'loose')
  assert.equal(firstVisibleProject(visibilityProjects, ['a', 'b', ''], 'hidden', false, 'missing'), undefined)
  assert.equal(firstVisibleProject(visibilityProjects, ['a', 'b', ''], 'visible', true, 'Alpha'), undefined)
})

test('拖拽完整列表时保留隐藏项目', () => {
  const ordered = reorderProjectEntries(visibilityProjects, 'visible', 'b', 'other')
  assert.equal(ordered.length, visibilityProjects.length)
  assert.ok(ordered.some(([id]) => id === 'hidden'))
  assert.equal(visibilityProjects[0].hidden, true)
})

test('项目列表在文件和远程视图间切换后保留滚动位置', async () => {
  const source = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8')
  const render = compile(source.slice(source.indexOf('<FileTree '), source.indexOf('</aside>')))
  const node = () => ({ children: [] })
  function remove(child) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = null
  }
  const renderer = createRenderer({
    createElement: node, createText: node, createComment: node, patchProp() {}, remove,
    parentNode: child => child.parent,
    nextSibling: child => child.parent.children[child.parent.children.indexOf(child) + 1],
    insert(child, parent, anchor) {
      remove(child)
      child.parent = parent
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, child)
    },
  })
  const app = renderer.createApp({
    render,
    components: { FileTree: () => h('files'), RemoteSidebar: () => h('remote'), ProjectSidebar: { render: () => h('list') } },
    data: () => ({ sidebarView: 'projects', store: { active: { id: 'a' } }, activities: new Map(),
      fileChanges: new Map(), deck: null, deleting: null }),
    methods: { reportError() {}, openWorktree() {}, editProject() {}, duplicateProject() {}, editGroup() {} },
  })
  const vm = app.mount(node())
  const list = vm.$refs.sidebar.$el
  list.scrollTop = 320
  for (const view of ['files', 'remote', 'projects', 'remote', 'projects']) {
    vm.sidebarView = view
    await nextTick()
    if (view === 'projects') assert.equal(vm.$refs.sidebar.$el.scrollTop, 320)
    else assert.equal(vm.$refs.sidebar, null)
  }
  app.unmount()
})

const sidebarSource = await readFile(new URL('../src/components/sidebar/ProjectSidebar.vue', import.meta.url), 'utf8')
const sidebarScript = sidebarSource.split('<script setup lang="ts">')[1].split('</script>')[0].replace(/^import .*$/gm, '')
const sidebarJs = ts.transpileModule(sidebarScript, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

function sidebarFixture(activeId = 'visible', fail = false) {
  const calls = []
  const observers = [], frames = new Map(), cleanup = [], activated = []
  let frameId = 0
  const projects = structuredClone(visibilityProjects)
  const store = reactive({
    projects, groups: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    active: projects.find((p) => p.id === activeId), settings: { show_hidden_projects: true },
    busy: false, ready: true,
    async run(action) { try { await action(); return true } catch { return false } },
    async activate(id) { store.active = store.projects.find((p) => p.id === id); return true },
  })
  const context = {
    computed, nextTick, reactive, ref, t: (key) => key, filterProjects, firstVisibleProject,
    listScrollbarWidth, resolvePinnedEdge,
    dragPayload, parseDragPayload, reorderGroupIds, reorderProjectEntries,
    window: { setTimeout: (fn) => fn() },
    watch: (...args) => { const stop = watch(...args); cleanup.push(stop); return stop },
    onActivated: (fn) => activated.push(fn),
    onBeforeUnmount: (fn) => cleanup.push(fn),
    ResizeObserver: class {
      targets = []
      disconnected = false
      constructor(callback) { this.notify = callback; observers.push(this) }
      observe(target) { this.targets.push(target) }
      disconnect() { this.disconnected = true }
    },
    requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId },
    cancelAnimationFrame: (id) => frames.delete(id),
    useProjects: () => store, useGit: () => ({ available: false }),
    defineProps() {}, defineEmits: () => () => {}, defineExpose() {},
    projectApi: {
      async reorderProjects(entries) { calls.push(['reorderProjects', structuredClone(entries)]) },
      async reorderGroups(ids) { calls.push(['reorderGroups', structuredClone(ids)]) },
      async setProjectHidden(...args) { calls.push(['hidden', ...args]); if (fail) throw new Error('write failed') },
      async setSettings(input) { calls.push(['settings', structuredClone(input)]); if (fail) throw new Error('write failed') },
    },
  }
  vm.createContext(context)
  vm.runInContext(sidebarJs, context)
  return { calls, store, observers, frames, activated, unmount: () => cleanup.forEach((fn) => fn()),
    flushFrames() { const pending = [...frames.values()]; frames.clear(); pending.forEach((fn) => fn()) },
    evaluate: (code) => vm.runInContext(code, context) }
}

test('定位项目仅按超出列表可视区域的距离滚动', () => {
  for (const [top, bottom, expected] of [[80, 130, 178], [70, 90, 168], [280, 330, 228], [320, 370, 268], [120, 170, 200], [102, 302, 200]]) {
    const fixture = sidebarFixture()
    const row = { dataset: { projectId: 'visible' }, getClientRects: () => [1], getBoundingClientRect: () => ({ top, bottom, height: bottom - top }) }
    const list = { scrollTop: 200, clientTop: 2, clientHeight: 200,
      getBoundingClientRect: () => ({ top: 100 }), querySelectorAll: () => [row] }
    fixture.store.list = list
    fixture.evaluate('projectList.value = store.list; revealProject("visible")')
    assert.equal(list.scrollTop, expected)
    fixture.evaluate('revealProject("missing")')
    assert.equal(list.scrollTop, expected)
    fixture.evaluate('projectList.value = null; revealProject("visible")')
  }
})

function revealFixture(t) {
  const fixture = sidebarFixture()
  t.after(fixture.unmount)
  const rows = ['visible', 'other'].map((id, index) => ({
    dataset: { projectId: id }, top: 250 + index * 60, height: 50, shown: true,
    getClientRects() { return this.shown ? [1] : [] },
    getBoundingClientRect() { const top = this.top - list.scrollTop; return { top, bottom: top + this.height, height: this.height } },
  }))
  const list = { scrollTop: 0, clientTop: 0, clientHeight: 200,
    getBoundingClientRect: () => ({ top: 100 }), querySelectorAll: () => rows, contains: (row) => rows.includes(row) }
  fixture.store.list = list
  fixture.evaluate('projectList.value = store.list; revealProject("visible")')
  return { ...fixture, rows, list }
}

test('Selected project stays fully visible when async Git information increases its height', (t) => {
  const fixture = revealFixture(t)
  const { rows, list, observers, frames } = fixture
  assert.equal(list.scrollTop, 0)
  rows[0].height += 20
  observers[0].notify()
  observers[0].notify()
  assert.equal(frames.size, 1)
  fixture.flushFrames()
  assert.equal(list.scrollTop, 20)
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 20)
  list.clientHeight -= 30
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 50)
  assert.equal(rows[0].getBoundingClientRect().bottom, 100 + list.clientHeight)
})

for (const pendingResize of [false, true]) {
  test(`Manual scrolling stops reveal tracking with pending resize: ${pendingResize}`, (t) => {
    const fixture = revealFixture(t)
    const { rows, list, observers, frames } = fixture
    if (pendingResize) observers[0].notify()
    list.scrollTop = 200
    if (!pendingResize) fixture.evaluate('onProjectListScroll()')
    rows[0].height += 20
    list.clientHeight -= 30
    observers[0].notify()
    fixture.flushFrames()
    assert.equal(list.scrollTop, 200)
    assert.equal(observers[0].disconnected, true)
    assert.equal(frames.size, 0)
    fixture.evaluate('revealProject("visible")')
    assert.equal(list.scrollTop, 150)
    assert.equal(observers.at(-1).disconnected, false)
  })
}

test('Programmatic reveal scroll events preserve tracking for later Git updates', (t) => {
  const fixture = revealFixture(t)
  const { rows, list, observers } = fixture
  rows[0].height += 20
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 20)
  fixture.evaluate('onProjectListScroll()')
  assert.equal(observers[0].disconnected, false)
  rows[0].height += 20
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 40)
})

test('Switching targets cancels old callbacks and reveals rows above or below the viewport', async (t) => {
  const fixture = revealFixture(t)
  const { list, observers, frames } = fixture
  observers[0].notify()
  fixture.store.active = fixture.store.projects.find((project) => project.id === 'other')
  fixture.evaluate('revealProject("other")')
  await nextTick()
  assert.equal(observers[0].disconnected, true)
  assert.equal(frames.size, 0)
  assert.equal(list.scrollTop, 60)
  observers[0].notify()
  assert.equal(frames.size, 0)
  fixture.store.active = fixture.store.projects.find((project) => project.id === 'visible')
  fixture.evaluate('revealProject("visible")')
  fixture.rows[0].top = 150
  observers.at(-1).notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 50)
})

for (const reason of ['active', 'filter', 'collapse', 'unmount']) {
  test(`Reveal tracking is cleaned up after ${reason}`, async (t) => {
    const fixture = revealFixture(t)
    fixture.observers[0].notify()
    if (reason === 'active') fixture.store.active = fixture.store.projects[0]
    else if (reason === 'filter') fixture.evaluate('search.value = "missing"')
    else if (reason === 'collapse') fixture.evaluate('collapsed.add("a")')
    else fixture.unmount()
    await nextTick()
    assert.equal(fixture.observers[0].disconnected, true)
    assert.equal(fixture.frames.size, 0)
    fixture.observers[0].notify()
    assert.equal(fixture.frames.size, 0)
  })
}

test('Oversized rows align at the top without oscillation; hidden rows stop tracking', (t) => {
  const fixture = revealFixture(t)
  const { rows, list, observers } = fixture
  rows[0].height = 250
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 150)
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(list.scrollTop, 150)
  rows[0].shown = false
  observers[0].notify()
  fixture.flushFrames()
  assert.equal(observers[0].disconnected, true)
})

test('隐藏当前项目按筛选选择替代项目，成功后展开目标分组', async () => {
  const fixture = sidebarFixture()
  fixture.evaluate("collapsed.add('b')")
  await fixture.evaluate('toggleHidden(store.active)')
  assert.deepEqual(fixture.calls, [['hidden', 'visible', true, 'other']])
  assert.equal(fixture.evaluate("collapsed.has('b')"), false)
  const filtered = sidebarFixture()
  filtered.evaluate('favoritesOnly.value = true')
  await filtered.evaluate('toggleHidden(store.active)')
  assert.deepEqual(filtered.calls, [['hidden', 'visible', true, 'loose']])
})

test('关闭显示开关与活动项目切换一次提交，无候选时清空工作区', async () => {
  const fixture = sidebarFixture('hidden')
  await fixture.evaluate('setShowHidden(false)')
  assert.deepEqual(fixture.calls, [['settings', { show_hidden_projects: false, active_project_id: 'visible' }]])
  const empty = sidebarFixture('hidden')
  empty.evaluate("search.value = 'missing'")
  await empty.evaluate('setShowHidden(false)')
  assert.deepEqual(empty.calls, [['settings', { show_hidden_projects: false, active_project_id: null }]])
  const hide = sidebarFixture()
  hide.evaluate("search.value = 'Alpha'")
  await hide.evaluate('toggleHidden(store.active)')
  assert.deepEqual(hide.calls, [['hidden', 'visible', true, null]])
})

test('取消隐藏和普通显示切换不激活项目，写入失败保留原视图', async () => {
  const fixture = sidebarFixture('hidden')
  await fixture.evaluate('toggleHidden(store.active)')
  await fixture.evaluate('setShowHidden(true)')
  assert.deepEqual(fixture.calls, [['hidden', 'hidden', false, null], ['settings', { show_hidden_projects: true }]])
  const failed = sidebarFixture('hidden', true)
  failed.evaluate("collapsed.add('a')")
  await failed.evaluate('setShowHidden(false)')
  assert.equal(failed.evaluate("collapsed.has('a')"), true)
  assert.equal(failed.store.settings.show_hidden_projects, true)
  assert.equal(failed.store.active.id, 'hidden')
  assert.equal(failed.store.active.hidden, true)
})
test('信息栏文案跟随设置', () => { for (const show of [false, true]) assert.equal(buildMenuOptions(target, [], { show_workspace_header: show }, false)[0].label, show ? 'Hide workspace header' : 'Show workspace header') })
test('切换中文后菜单使用中文', () => {
  setLocale('zh')
  try {
    assert.deepEqual(buildMenuOptions({ kind: 'group', id: 'g' }, [], null, false).map((o) => o.label), ['添加项目', '重命名分组', '删除分组'])
  } finally { setLocale('en') }
})
test('忙碌时禁用所有操作', () => assert.ok(buildMenuOptions(target, [], null, true).every((o) => o.disabled)))
test('组前移且保留原数组', () => { const ids = ['a', 'b', 'c']; assert.deepEqual(reorderGroupIds(ids, 'c', 'a'), ['c', 'a', 'b']); assert.deepEqual(ids, ['a', 'b', 'c']) })
const projects = [{ id: 'a', groupId: 'x' }, { id: 'b', groupId: 'x' }, { id: 'c', groupId: 'y' }]
test('项目组内前移', () => assert.deepEqual(reorderProjectEntries(projects, 'b', 'x', 'a'), [['b', 'x'], ['a', 'x'], ['c', 'y']]))
test('项目可放到目标之后，包括组尾和跨组', () => {
  assert.deepEqual(reorderProjectEntries(projects, 'a', 'x', 'b', true), [['b', 'x'], ['a', 'x'], ['c', 'y']])
  assert.deepEqual(reorderProjectEntries(projects, 'a', 'y', 'c', true), [['b', 'x'], ['c', 'y'], ['a', 'y']])
  assert.deepEqual(reorderProjectEntries(visibilityProjects, 'loose', 'a', 'hidden', true).map(([id]) => id), ['hidden', 'loose', 'other', 'visible'])
})
test('项目行按鼠标位置显示提示并保存对应落点', async (t) => {
  const fixture = sidebarFixture()
  t.after(fixture.unmount)
  fixture.store.event = { clientY: 124, currentTarget: { getBoundingClientRect: () => ({ top: 100, height: 50 }) } }
  fixture.evaluate("dragging.value = { kind: 'project', id: 'hidden' }; overProject(store.event, 'a', 'visible')")
  assert.equal(fixture.evaluate('dropHint.value.after'), false)
  fixture.store.event.clientY = 125
  fixture.evaluate("overProject(store.event, 'a', 'visible')")
  assert.equal(fixture.evaluate('dropHint.value.after'), true)
  await fixture.evaluate("drop(store.event, 'a', 'visible')")
  assert.deepEqual(fixture.calls[0], ['reorderProjects', [['other', 'b'], ['visible', 'a'], ['hidden', 'a'], ['loose', null]]])
})
test('拖到自身或未改变的位置不会保存，分组标题拖放仍可用', async (t) => {
  const fixture = sidebarFixture()
  t.after(fixture.unmount)
  fixture.store.event = { clientY: 110, currentTarget: { getBoundingClientRect: () => ({ top: 100, height: 50 }) } }
  fixture.evaluate("dragging.value = { kind: 'project', id: 'hidden' }")
  await fixture.evaluate("drop(store.event, 'a', 'hidden')")
  fixture.store.projects = [fixture.store.projects[0], fixture.store.projects[2], fixture.store.projects[1], fixture.store.projects[3]]
  fixture.evaluate("dragging.value = { kind: 'project', id: 'hidden' }")
  await fixture.evaluate("drop(store.event, 'a', 'visible')")
  assert.equal(fixture.calls.length, 0)
  fixture.evaluate("dragging.value = { kind: 'group', id: 'b' }")
  await fixture.evaluate("drop(store.event, 'a')")
  assert.deepEqual(fixture.calls[0], ['reorderGroups', ['b', 'a']])
})
test('跨组拖拽', () => assert.deepEqual(reorderProjectEntries(projects, 'a', 'y', 'c'), [['b', 'x'], ['a', 'y'], ['c', 'y']]))
test('拖到组尾与未分组', () => assert.deepEqual(reorderProjectEntries(projects, 'a', null), [['b', 'x'], ['c', 'y'], ['a', null]]))
test('自身或失效目标不改变顺序', () => { for (const before of ['a', 'missing']) assert.deepEqual(reorderProjectEntries(projects, 'a', 'y', before), projects.map((p) => [p.id, p.groupId])) })
test('拖拽载荷只接受项目和分组', () => {
  assert.deepEqual(parseDragPayload(dragPayload('project', 'a')), { kind: 'project', id: 'a' })
  assert.deepEqual(parseDragPayload(dragPayload('group', 'g:1')), { kind: 'group', id: 'g:1' })
  for (const raw of ['', 'a', 'file:a', 'project:']) assert.equal(parseDragPayload(raw), null)
})

test('resolvePinnedEdge detects top, bottom, detached, tolerance, oversized rows, and hidden lists', () => {
  const list = { top: 100, clientTop: 2, clientHeight: 200, offsetWidth: 260, clientWidth: 252 }
  assert.equal(resolvePinnedEdge(list, { top: 102, bottom: 152, height: 50 }, true), null)
  assert.equal(resolvePinnedEdge(list, { top: 101.2, bottom: 151.2, height: 50 }, true), null)
  assert.equal(resolvePinnedEdge(list, { top: 252, bottom: 302.8, height: 50.8 }, true), null)
  assert.equal(resolvePinnedEdge(list, { top: 100, bottom: 150, height: 50 }, true), 'top')
  assert.equal(resolvePinnedEdge(list, { top: 260, bottom: 310, height: 50 }, true), 'bottom')
  assert.equal(resolvePinnedEdge(list, null, true), 'detached')
  assert.equal(resolvePinnedEdge(list, { top: 100, bottom: 100, height: 0 }, true), 'detached')
  assert.equal(resolvePinnedEdge(list, null, false), null)
  assert.equal(resolvePinnedEdge({ ...list, clientHeight: 0 }, { top: 50, bottom: 100, height: 50 }, true), null)
  assert.equal(resolvePinnedEdge(list, { top: 102, bottom: 352, height: 250 }, true), null)
  assert.equal(resolvePinnedEdge(list, { top: 90, bottom: 340, height: 250 }, true), 'top')
  assert.equal(resolvePinnedEdge(list, { top: 310, bottom: 560, height: 250 }, true), 'bottom')
  assert.equal(listScrollbarWidth(list), 8)
  assert.equal(listScrollbarWidth({ offsetWidth: 250, clientWidth: 250 }), 0)
  assert.equal(listScrollbarWidth(null), 0)
})

test('Selected project pins to top or bottom when scrolled out and scrolls back on click', async (t) => {
  const fixture = sidebarFixture('visible')
  t.after(fixture.unmount)
  const rows = [
    { dataset: { projectId: 'visible' }, top: 250, height: 50, shown: true },
    { dataset: { projectId: 'other' }, top: 310, height: 50, shown: true },
  ].map((row) => ({
    ...row,
    getClientRects() { return this.shown ? [1] : [] },
    getBoundingClientRect() { const top = this.top - list.scrollTop; return { top, bottom: top + this.height, height: this.height } },
  }))
  const list = {
    scrollTop: 0, scrollLeft: 0, clientTop: 0, clientHeight: 200, offsetWidth: 268, clientWidth: 260,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => rows,
    contains: (row) => rows.includes(row),
  }
  fixture.store.list = list
  fixture.evaluate('projectList.value = store.list')
  await nextTick()
  assert.equal(fixture.evaluate('pinnedEdge.value'), null)

  // Scroll down so the active row moves above the viewport.
  list.scrollTop = 200
  fixture.evaluate('onProjectListScroll()')
  assert.equal(fixture.evaluate('pinnedEdge.value'), 'top')
  assert.equal(fixture.evaluate('showPinnedProject.value'), true)
  assert.equal(fixture.evaluate('pinnedOverlayStyle.value?.right'), '8px')

  // Dragging hides the overlay so list drop targets remain unobstructed.
  fixture.evaluate("dragging.value = { kind: 'project', id: 'other' }")
  assert.equal(fixture.evaluate('showPinnedProject.value'), false)
  fixture.evaluate('dragging.value = null')
  assert.equal(fixture.evaluate('showPinnedProject.value'), true)

  // Wheel scrolling over the top pinned dock forwards scroll deltas back into view.
  let prevented = false
  fixture.store.wheel = { deltaY: -60, deltaX: 0, deltaMode: 0, ctrlKey: false, metaKey: false, preventDefault() { prevented = true } }
  fixture.evaluate('onPinnedWheel(store.wheel)')
  assert.equal(prevented, true)
  assert.equal(list.scrollTop, 140)
  assert.equal(fixture.evaluate('pinnedEdge.value'), null)

  // Scroll up so the active row moves below the viewport, then click the pinned dock to locate it.
  rows[0].top = 350
  list.scrollTop = 0
  fixture.evaluate('onProjectListScroll()')
  assert.equal(fixture.evaluate('pinnedEdge.value'), 'bottom')
  await fixture.evaluate('locateActiveProject()')
  assert.equal(list.scrollTop, 100)
  assert.equal(fixture.evaluate('pinnedEdge.value'), null)
})

test('Collapsed or filtered active project detaches above the list and restores visibility on click', async (t) => {
  const fixture = sidebarFixture('other')
  t.after(fixture.unmount)
  const row = {
    dataset: { projectId: 'other' }, top: 340, height: 50,
    getClientRects() {
      const hiddenByCollapse = fixture.evaluate('collapsed.has("b")')
      const hiddenByFilter = !fixture.evaluate('filteredProjects.value.some((p) => p.id === "other")')
      return hiddenByCollapse || hiddenByFilter ? [] : [1]
    },
    getBoundingClientRect() { const top = this.top - list.scrollTop; return { top, bottom: top + this.height, height: this.height } },
  }
  const list = {
    scrollTop: 0, clientTop: 0, clientHeight: 200, offsetWidth: 260, clientWidth: 260,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => (fixture.evaluate('filteredProjects.value.some((p) => p.id === "other")') ? [row] : []),
    contains: (target) => target === row,
  }
  fixture.store.list = list
  fixture.evaluate('projectList.value = store.list')
  await nextTick()
  assert.equal(fixture.evaluate('pinnedEdge.value'), 'bottom')

  // Collapse group + enable filters that hide 'other' (favorite is false).
  fixture.evaluate('collapsed.add("b"); search.value = "Alpha"; favoritesOnly.value = true')
  await nextTick()
  assert.equal(fixture.evaluate('pinnedEdge.value'), 'detached')
  assert.equal(fixture.evaluate('pinnedOverlayStyle.value'), undefined)
  // Detached pinned bar stays visible even during drag since it sits above the scroll list.
  fixture.evaluate("dragging.value = { kind: 'project', id: 'visible' }")
  assert.equal(fixture.evaluate('showPinnedProject.value'), true)
  fixture.evaluate('dragging.value = null')

  // Clicking the detached bar expands the group, clears blocking filters, and scrolls the row into view.
  await fixture.evaluate('locateActiveProject()')
  assert.equal(fixture.evaluate('collapsed.has("b")'), false)
  assert.equal(fixture.evaluate('search.value'), '')
  assert.equal(fixture.evaluate('favoritesOnly.value'), false)
  assert.equal(list.scrollTop, 90)
  assert.equal(fixture.evaluate('pinnedEdge.value'), null)

  // ResizeObserver refreshes pinned edge when viewport shrinks; KeepAlive activation also refreshes.
  list.clientHeight = 100
  fixture.observers.find((obs) => !obs.disconnected).notify()
  fixture.flushFrames()
  assert.equal(fixture.evaluate('pinnedEdge.value'), 'bottom')
  list.clientHeight = 200
  fixture.activated.forEach((fn) => fn())
  await nextTick()
  assert.equal(fixture.evaluate('pinnedEdge.value'), null)
})
