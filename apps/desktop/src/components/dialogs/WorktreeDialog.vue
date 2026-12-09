<!-- Author: jaswtao · Date: 2026-10-14 -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NCheckbox, NForm, NFormItem, NInput, NModal, NSwitch } from 'naive-ui'
import { gitApi, type Worktree } from '../../services/gitApi'
import { projectApi, type Project } from '../../services/projectApi'
import { findProjectsInWorktree } from '../../services/worktree'
import { useProjects } from '../../stores/projects'
import { useGit } from '../../stores/git'
import { t } from '../../i18n'
const props = defineProps<{ project: Project | null; confirmProjectRemoval: (id: string, force: boolean) => Promise<boolean> }>()
const show = defineModel<boolean>('show', { required: true })
const store = useProjects()
const git = useGit()
const trees = ref<Worktree[]>([])
const pendingRemovalPaths = ref<string[]>([])
const repositoryReady = ref(false)
const branch = ref('')
const path = ref('')
const createBranch = ref(true)
const busy = ref(false)
const error = ref('')
const removing = ref<Pick<Worktree, 'path' | 'branch' | 'removalIdentity'> | null>(null)
const forceRemove = ref(false)
const removeError = ref('')
const removalStage = ref<'remove' | 'cleanup' | 'refresh'>('remove')
const closeDialogOnCancel = ref(false)
let pathEdited = false
const affectedProjects = computed(() => removing.value ? findProjectsInWorktree(store.projects, removing.value.path) : [])
function suggestedPath() { return `${props.project?.path ?? ''}-${branch.value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')}` }
watch(branch, () => { if (!pathEdited) path.value = suggestedPath() })
async function loadWorktrees(projectId: string) {
  try {
    const result = await gitApi.worktrees(projectId)
    if (show.value && props.project?.id === projectId) {
      trees.value = result.worktrees
      pendingRemovalPaths.value = result.pendingRemovalPaths
      repositoryReady.value = !result.repositoryError
      error.value = result.repositoryError ?? ''
    }
  } catch (reason) {
    if (show.value && props.project?.id === projectId) error.value = String(reason)
  }
}
watch(show, async (visible) => {
  if (!visible || !props.project) {
    resetRemoval()
    return
  }
  branch.value = ''; pathEdited = false; path.value = suggestedPath(); error.value = ''; trees.value = []
  pendingRemovalPaths.value = []; repositoryReady.value = false
  resetRemoval()
  await loadWorktrees(props.project.id)
})
async function browse() {
  try { const directory = await projectApi.chooseDirectory(); if (directory) { path.value = `${directory.replace(/[\\/]+$/, '')}\\${props.project?.path.split(/[\\/]/).pop()}-${branch.value.replace(/[<>:"/\\|?*]/g, '-')}`; pathEdited = true } }
  catch (reason) { error.value = String(reason) }
}
async function add(tree?: Worktree) {
  if (!props.project || busy.value) return
  busy.value = true; error.value = ''
  const project = props.project
  try {
    const succeeded = await store.run(async () => {
      const id = tree ? await projectApi.createProject({ name: `${project.name} · ${tree.branch ?? 'detached'}`, path: tree.path, groupId: project.groupId, favorite: false }) : await gitApi.addWorktree(project.id, path.value, branch.value, createBranch.value)
      await projectApi.setSetting('active_project_id', id)
    })
    if (succeeded) { git.schedule(project.id); show.value = false } else error.value = store.error
  } finally { busy.value = false }
}
function requestRemove(tree: Worktree) {
  if (busy.value || tree.isMain || tree.locked || !tree.removalIdentity) return
  resetRemoval()
  removing.value = tree
}
function requestCleanup(path: string) {
  if (busy.value) return
  resetRemoval()
  removing.value = { path, branch: null, removalIdentity: null }
  removalStage.value = 'cleanup'
}
function resetRemoval() {
  removing.value = null
  forceRemove.value = false
  removeError.value = ''
  removalStage.value = 'remove'
  closeDialogOnCancel.value = false
}
function cancelRemove() {
  if (busy.value) return
  const shouldClose = closeDialogOnCancel.value
  resetRemoval()
  if (shouldClose) show.value = false
}
async function confirmRemove() {
  const project = props.project
  const target = removing.value
  if (!project || !target || busy.value) return
  busy.value = true
  removeError.value = ''
  error.value = ''
  try {
    if (removalStage.value === 'remove') {
      for (const item of findProjectsInWorktree(store.projects, target.path)) {
        if (!await props.confirmProjectRemoval(item.id, forceRemove.value)) return
      }
    }
    let targetChanged = false
    const succeeded = await store.run(async () => {
      if (removalStage.value === 'refresh') return
      const cleanupOnly = removalStage.value === 'cleanup'
      const result = await gitApi.removeWorktree(project.id, target.path, !cleanupOnly && forceRemove.value, cleanupOnly, cleanupOnly ? null : target.removalIdentity)
      if (result.status === 'cleanupPending') {
        removalStage.value = 'cleanup'
        closeDialogOnCancel.value = true
        throw result.error
      }
      if (result.status === 'targetChanged') {
        targetChanged = true
        return
      }
      removalStage.value = 'refresh'
      closeDialogOnCancel.value = true
    })
    if (targetChanged) {
      resetRemoval()
      trees.value = []
      pendingRemovalPaths.value = []
      await loadWorktrees(project.id)
      if (!error.value) error.value = t('worktree.targetChanged')
      return
    }
    if (!succeeded) {
      removeError.value = removalStage.value === 'refresh' ? t('worktree.refreshFailed', { error: store.error }) : store.error
      return
    }
    resetRemoval()
    if (!store.projects.some((item) => item.id === project.id)) {
      show.value = false
      return
    }
    git.schedule(project.id)
    await loadWorktrees(project.id)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <NModal :show="show" preset="card" title="Git Worktree" class="form-modal" :mask-closable="!busy && !removing" :closable="!busy && !removing" :close-on-esc="!busy && !removing" @update:show="(value) => { if (!busy && !removing) show = value }">
    <div v-if="pendingRemovalPaths.length" class="worktree-list">
      <div v-for="pendingPath in pendingRemovalPaths" :key="pendingPath" class="worktree-item">
        <div class="worktree-meta">
          <div class="worktree-branch">{{ t('worktree.cleanupPending') }}</div>
          <div class="worktree-path" :title="pendingPath">{{ pendingPath }}</div>
        </div>
        <NButton size="small" :disabled="busy || store.busy" @click="requestCleanup(pendingPath)">{{ t('common.retry') }}</NButton>
      </div>
    </div>
    <div v-if="trees.length" class="worktree-list">
      <div v-for="tree in trees" :key="tree.path" class="worktree-item">
        <div class="worktree-meta">
          <div class="worktree-branch">
            <span>{{ tree.branch ?? 'detached' }}</span>
            <span v-if="tree.isMain" class="worktree-badge">{{ t('worktree.main') }}</span>
            <span v-if="tree.locked" class="worktree-badge" :title="t('worktree.unlockToRemove')">{{ t('worktree.locked') }}</span>
          </div>
          <div class="worktree-path" :title="tree.path">{{ tree.path }}</div>
        </div>
        <div class="worktree-actions">
          <NButton size="small" :disabled="busy || store.busy || !!tree.projectId" @click="add(tree)">{{ tree.projectId ? t('worktree.added') : t('worktree.add') }}</NButton>
          <NButton v-if="!tree.isMain" size="small" type="error" secondary :disabled="busy || store.busy || tree.locked || !tree.removalIdentity" @click="requestRemove(tree)">{{ t('worktree.remove') }}</NButton>
        </div>
      </div>
    </div>
    <NForm v-if="repositoryReady" @submit.prevent="add()">
      <NFormItem :label="t('worktree.branch')"><NInput v-model:value="branch" :disabled="busy" /></NFormItem>
      <NFormItem :label="t('worktree.newBranch')"><NSwitch v-model:value="createBranch" :disabled="busy" /></NFormItem>
      <NFormItem :label="t('worktree.directory')"><div class="path-picker"><NInput v-model:value="path" :disabled="busy" @update:value="pathEdited = true" /><NButton :disabled="busy" @click="browse">{{ t('worktree.browseParent') }}</NButton></div></NFormItem>
      <div class="dialog-actions"><NButton :disabled="busy" @click="show = false">{{ t('common.cancel') }}</NButton><NButton attr-type="submit" :loading="busy" :disabled="!branch.trim() || !path.trim() || store.busy">{{ t('worktree.create') }}</NButton></div>
    </NForm>
    <NAlert v-if="error" type="error">{{ error }}</NAlert>
  </NModal>
  <NModal :show="!!removing" preset="card" :title="t(removalStage === 'remove' ? 'worktree.removeTitle' : 'worktree.cleanupTitle')" class="form-modal" :mask-closable="!busy" :closable="!busy" :close-on-esc="!busy" @update:show="(value) => { if (!value) cancelRemove() }">
    <p v-if="removalStage === 'remove'">{{ t('worktree.removeQuestion', { branch: removing?.branch ?? 'detached' }) }}</p>
    <p v-else-if="removalStage === 'cleanup'">{{ t('worktree.cleanupBody') }}</p>
    <p class="worktree-remove-path">{{ removing?.path }}</p>
    <p v-if="removalStage === 'remove'">{{ t('worktree.removeBody') }}</p>
    <p v-if="removalStage === 'remove' && affectedProjects.length">{{ t('worktree.removeProjectNote', { count: affectedProjects.length }) }}</p>
    <div v-if="removalStage === 'remove'" class="worktree-force-option">
      <NCheckbox v-model:checked="forceRemove" :disabled="busy">{{ t('worktree.forceRemove') }}</NCheckbox>
    </div>
    <NAlert v-if="removeError" type="error">{{ removeError }}</NAlert>
    <div class="dialog-actions">
      <NButton :disabled="busy" @click="cancelRemove">{{ t('common.cancel') }}</NButton>
      <NButton :type="removalStage === 'remove' ? 'error' : 'primary'" :loading="busy" :disabled="store.busy" @click="confirmRemove">{{ t(removalStage === 'remove' ? 'common.delete' : 'common.retry') }}</NButton>
    </div>
  </NModal>
</template>
