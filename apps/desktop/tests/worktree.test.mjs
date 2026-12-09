/** Worktree helper unit tests. Author: jaswtao · Date: 2026-12-07 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { loadService } from './load-service.mjs'

const { normalizeWorktreePath, isPathWithinWorktree, findProjectsInWorktree } = await loadService('../services/worktree')
const dialog = await readFile(new URL('../src/components/dialogs/WorktreeDialog.vue', import.meta.url), 'utf8')

test('normalizeWorktreePath normalizes separators, prefixes, trailing slashes, and Windows case', () => {
  assert.equal(normalizeWorktreePath('C:\\Repo\\Feature\\'), 'c:/repo/feature')
  assert.equal(normalizeWorktreePath('\\\\?\\C:\\Repo\\Feature/'), 'c:/repo/feature')
  assert.equal(normalizeWorktreePath('C:\\'), 'c:/')
  assert.equal(normalizeWorktreePath('/tmp/worktree///'), '/tmp/worktree')
  assert.equal(normalizeWorktreePath('/'), '/')
})

test('isPathWithinWorktree matches exact path and nested subdirectories without sibling false positives', () => {
  assert.equal(isPathWithinWorktree('C:\\repo-wt', 'c:/repo-wt/'), true)
  assert.equal(isPathWithinWorktree('C:\\repo-wt\\packages\\app', 'C:/repo-wt'), true)
  assert.equal(isPathWithinWorktree('C:\\repo-wt-2', 'C:/repo-wt'), false)
  assert.equal(isPathWithinWorktree('/work/wt/sub', '/work/wt'), true)
  assert.equal(isPathWithinWorktree('/work/wt2', '/work/wt'), false)
})

test('findProjectsInWorktree returns all projects pointing to or nested under the removed worktree', () => {
  const projects = [
    { id: 'main', path: 'C:\\code\\app' },
    { id: 'wt', path: 'C:\\code\\app-feature' },
    { id: 'nested', path: 'C:\\code\\app-feature\\packages\\ui' },
    { id: 'sibling', path: 'C:\\code\\app-feature-2' },
  ]
  const matched = findProjectsInWorktree(projects, 'c:/code/app-feature/')
  assert.deepEqual(matched.map((p) => p.id), ['wt', 'nested'])
})

test('worktree confirmation keeps drafts when Git fails or a later project cancels', async () => {
  const deck = await readFile(new URL('../src/components/workspace/WorkspaceDeck.vue', import.meta.url), 'utf8')
  const source = [
    deck.slice(deck.indexOf('function confirmProjectChange('), deck.indexOf('async function saveAllEditors(')),
    dialog.slice(dialog.indexOf('async function confirmRemove('), dialog.indexOf('</script>')),
    'Object.assign(exports, { confirmProjectChange, resolveDiscard, confirmRemove })',
  ].join('\n')
  const ref = (value) => ({ value })
  const projects = [{ id: 'root', path: 'C:/wt' }, { id: 'nested', path: 'C:/wt/sub' }]
  let apiCalls = 0
  const removedDrafts = []
  const flushedDrafts = []
  let confirm
  const context = {
    exports: {},
    ref,
    discard: ref(null),
    editors: {
      entries: new Map(projects.map(({ id }) => [id, {
        projectId: id,
        document: { dirty: true },
        draftSync: { flush: async () => { flushedDrafts.push(id) } },
      }])),
      discardAll: async (id) => { removedDrafts.push(id) },
    },
    props: { project: { id: 'main' }, confirmProjectRemoval: (id, force) => confirm(id, { keepDrafts: true, allowSave: !force }) },
    removing: ref({ path: 'C:/wt' }),
    busy: ref(false),
    error: ref(''),
    removeError: ref(''),
    forceRemove: ref(false),
    removalStage: ref('remove'),
    closeDialogOnCancel: ref(false),
    findProjectsInWorktree,
    store: {
      projects,
      error: '',
      async run(action) {
        try { await action() } catch (reason) { this.error = reason.message; return false }
        return true
      },
    },
    gitApi: { removeWorktree: async () => { apiCalls++; throw new Error('Git rejected the removal') } },
  }
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
  vm.runInNewContext(outputText, context)
  const { confirmProjectChange, resolveDiscard, confirmRemove } = context.exports
  confirm = confirmProjectChange

  const cancelled = confirmRemove()
  await resolveDiscard(false, true)
  assert.equal(context.discard.value.projectId, 'nested')
  await resolveDiscard(false, false)
  await cancelled
  assert.equal(apiCalls, 0)
  assert.deepEqual(removedDrafts, [])
  assert.deepEqual(flushedDrafts, ['root'])

  const failed = confirmRemove()
  await resolveDiscard(false, true)
  await resolveDiscard(false, true)
  await failed
  assert.equal(apiCalls, 1)
  assert.equal(context.removeError.value, 'Git rejected the removal')
  assert.deepEqual(removedDrafts, [])
  assert.deepEqual(flushedDrafts, ['root', 'root', 'nested'])

  const ordinaryProjectChange = confirmProjectChange('root')
  await resolveDiscard(false, true)
  assert.equal(await ordinaryProjectChange, true)
  assert.deepEqual(removedDrafts, ['root'])

  // Forced worktree removal disables saving into the directory that is about to be deleted.
  context.forceRemove.value = true
  const forced = confirmRemove()
  assert.equal(context.discard.value.allowSave, false)
  await resolveDiscard(true, true)
  assert.equal(context.discard.value.projectId, 'root')
  await resolveDiscard(false, false)
  await forced
  assert.equal(apiCalls, 1)
})

function setupRemovalDialog({ project, removeWorktree, refresh, loadWorktrees }) {
  const ref = (value) => ({ value })
  const context = {
    exports: {},
    props: { project, confirmProjectRemoval: async () => true },
    removing: ref(null),
    busy: ref(false),
    error: ref(''),
    removeError: ref(''),
    forceRemove: ref(false),
    removalStage: ref('remove'),
    closeDialogOnCancel: ref(false),
    show: ref(true),
    trees: ref([]),
    pendingRemovalPaths: ref([]),
    git: { schedule() {} },
    t: (key, params) => params ? `${key}: ${params.error}` : key,
    findProjectsInWorktree,
    loadWorktrees,
    gitApi: { removeWorktree },
    store: {
      projects: [project],
      error: '',
      async run(action) {
        try { await action(); await refresh(this); return true }
        catch (reason) { this.error = String(reason); return false }
      },
    },
  }
  const source = dialog.slice(dialog.indexOf('function requestRemove('), dialog.indexOf('</script>'))
    + '\nObject.assign(exports, { requestRemove, requestCleanup, cancelRemove, confirmRemove })'
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
  vm.runInNewContext(outputText, context)
  return context
}

test('a failed refresh after deleting the active worktree retries only the project refresh', async () => {
  const project = { id: 'self', path: 'C:/wt' }
  let confirmations = 0
  let removalCalls = 0
  let refreshCalls = 0
  const context = setupRemovalDialog({
    project,
    removeWorktree: async () => { removalCalls++; return { status: 'complete' } },
    refresh: async (store) => {
      if (++refreshCalls === 1) throw new Error('temporary refresh failure')
      store.projects = []
    },
  })
  context.props.confirmProjectRemoval = async () => { confirmations++; return true }
  context.exports.requestRemove({ path: project.path, removalIdentity: 'self' })
  await context.exports.confirmRemove()
  assert.equal(context.removalStage.value, 'refresh')
  assert.match(context.removeError.value, /temporary refresh failure/)

  await context.exports.confirmRemove()
  assert.equal(removalCalls, 1)
  assert.equal(refreshCalls, 2)
  assert.equal(confirmations, 1)
  assert.equal(context.removing.value, null)
  assert.equal(context.show.value, false)
})

test('a cleanup retry clears the stale confirmation and reloads a replacement worktree', async () => {
  const project = { id: 'main', path: 'C:/repo' }
  const oldTree = { path: 'C:/wt', branch: 'old', removalIdentity: 'old-id' }
  const replacement = { ...oldTree, branch: 'replacement', removalIdentity: 'new-id' }
  const requests = []
  const context = setupRemovalDialog({
    project,
    removeWorktree: async (_project, path, force, cleanupOnly, identity) => {
      requests.push({ path, force, cleanupOnly, identity })
      return requests.length === 1
        ? { status: 'cleanupPending', error: 'temporary cleanup failure' }
        : { status: 'targetChanged' }
    },
    refresh: async () => {},
    loadWorktrees: async () => { context.trees.value = [replacement] },
  })
  context.exports.requestRemove(oldTree)
  context.forceRemove.value = true
  await context.exports.confirmRemove()
  assert.equal(context.removalStage.value, 'cleanup')
  assert.equal(context.removeError.value, 'temporary cleanup failure')

  await context.exports.confirmRemove()
  assert.deepEqual(requests, [
    { path: oldTree.path, force: true, cleanupOnly: false, identity: 'old-id' },
    { path: oldTree.path, force: false, cleanupOnly: true, identity: null },
  ])
  assert.equal(context.removing.value, null)
  assert.equal(context.forceRemove.value, false)
  assert.equal(context.error.value, 'worktree.targetChanged')
  assert.equal(context.trees.value[0], replacement)
})

test('a reopened pending removal retries cleanup without a new Git deletion', async () => {
  const project = { id: 'main', path: 'C:/repo' }
  const requests = []
  const context = setupRemovalDialog({
    project,
    removeWorktree: async (...args) => { requests.push(args); return { status: 'complete' } },
    refresh: async () => {},
    loadWorktrees: async () => { context.pendingRemovalPaths.value = [] },
  })
  context.pendingRemovalPaths.value = ['C:/wt']
  context.props.confirmProjectRemoval = async () => assert.fail('cleanup needs no deletion confirmation')
  context.exports.requestCleanup('C:/wt')
  context.exports.cancelRemove()
  assert.equal(context.removing.value, null)
  assert.equal(context.show.value, true)
  context.exports.requestCleanup('C:/wt')
  await context.exports.confirmRemove()
  assert.deepEqual(requests, [['main', 'C:/wt', false, true, null]])
  assert.equal(context.removing.value, null)
  assert.deepEqual(context.pendingRemovalPaths.value, [])
})
