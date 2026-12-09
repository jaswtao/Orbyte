<!-- Author: jaswtao · Date: 2026-10-13 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, watch } from 'vue'
import { NButton, NModal } from 'naive-ui'
import type { Project, Settings } from '../../services/projectApi'
import { terminalApi } from '../../services/terminalApi'
import type { AppearanceMode } from '../../services/appearance'
import { TerminalRegistry } from '../../services/terminal/registry'
import DraftRecovery from '../editor/DraftRecovery.vue'
import WorkspaceView from './WorkspaceView.vue'
import { EditorRegistry } from '../../services/editor/registry'
import { type EditorDraft, type FileChange } from '../../services/fileApi'
import '@xterm/xterm/css/xterm.css'
import './workspace.css'
import { t } from '../../i18n'

const props = defineProps<{ tabsTarget: string; appearance: AppearanceMode; projects: Project[]; settings: Settings; activeId: string | null; shortcutsBlocked: boolean }>()
const emit = defineEmits<{ activate: [projectId: string]; recoveryVisibility: [show: boolean]; error: [message: string]; filesChanged: [projectId: string, change: FileChange]; activity: [projectId: string, state: import('../../services/workspace/activity').Activity] }>()
const visited = reactive(new Set<string>())
const registry = new TerminalRegistry(() => props.appearance, () => props.settings, () => props.shortcutsBlocked || !!discard.value)
const sessionTimer = setInterval(() => { void registry.syncSessions() }, 2000)
onBeforeUnmount(() => clearInterval(sessionTimer))
const editors = new EditorRegistry((message) => emit('error', message), () => props.settings, () => props.shortcutsBlocked || !!discard.value, (id) => props.projects.find((p) => p.id === id)?.path ?? '')
const views = shallowReactive(new Map<string, InstanceType<typeof WorkspaceView>>())
const mutationBusy = computed(() => !props.activeId || !views.has(props.activeId) || views.get(props.activeId)?.busy || Array.from(editors.entries.values()).some((entry) => entry.projectId === props.activeId && entry.busy))
const discard = ref<{ projectId: string; keepDrafts: boolean; allowSave: boolean; resolve: (proceed: boolean) => void } | null>(null)
const pendingDraft = ref<EditorDraft | null>(null)
const recovery = ref<InstanceType<typeof DraftRecovery>>()
function openDraft(draft: EditorDraft) { pendingDraft.value = draft; visited.add(draft.projectId); emit('activate', draft.projectId) }
watch(() => [props.activeId, views.get(pendingDraft.value?.projectId ?? '')?.ready], async () => {
  const draft = pendingDraft.value
  if (!draft || props.activeId !== draft.projectId || !views.get(draft.projectId)?.ready) return
  pendingDraft.value = null
  await views.get(draft.projectId)?.openFile(draft.path)
})
function focusTerminal() { if (props.activeId) views.get(props.activeId)?.focusTerminal() }
function renameActiveTab(): boolean { return !props.shortcutsBlocked && !discard.value && !!props.activeId && (views.get(props.activeId)?.renameActiveTab() ?? false) }
function openFile(path: string) { if (props.activeId) void views.get(props.activeId)?.openFile(path) }
function renamed(from: string, to: string) { if (props.activeId) void views.get(props.activeId)?.renamed(from, to) }
function confirmProjectChange(projectId: string, { keepDrafts = false, allowSave = true } = {}) {
  if (!Array.from(editors.entries.values()).some((e) => e.projectId === projectId && e.document.dirty)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => { discard.value = { projectId, keepDrafts, allowSave, resolve } })
}
const discardSaving = ref(false)
async function resolveDiscard(save: boolean, proceed: boolean) {
  const pending = discard.value
  if (!pending || discardSaving.value || (save && !pending.allowSave)) return
  if (save) {
    discardSaving.value = true
    try {
      for (const entry of editors.entries.values()) if (entry.projectId === pending.projectId && entry.document.dirty) {
        await editors.save(entry.id)
        if (entry.document.dirty) { emit('error', t('workspace.stillUnsaved')); return }
      }
    } finally { discardSaving.value = false }
  }
  if (!save && proceed) {
    discardSaving.value = true
    try {
      if (pending.keepDrafts) {
        // Finish pending writes before removal. The project transaction deletes the drafts after Git succeeds.
        const entries = Array.from(editors.entries.values()).filter((entry) => entry.projectId === pending.projectId)
        await Promise.allSettled(entries.map((entry) => entry.draftSync?.flush()))
      } else {
        await editors.discardAll(pending.projectId)
      }
    } catch (reason) { emit('error', String(reason)); return }
    finally { discardSaving.value = false }
  }
  discard.value = null; pending.resolve(proceed)
}
async function saveAllEditors(): Promise<boolean> {
  for (const entry of editors.entries.values()) {
    if (!entry.document.dirty) continue
    await editors.save(entry.id)
    if (entry.document.dirty) return false
  }
  // 保存期间仍可能有输入；只有全部文档保持干净才可退出。
  return !Array.from(editors.entries.values()).some((entry) => entry.document.dirty)
}
watch([
  () => props.settings.shortcuts,
  () => props.settings.font_family,
  () => props.settings.font_size,
  () => props.settings.scrollback,
  () => props.settings.theme,
  () => props.appearance,
], () => {
  editors.updateSettings(props.settings, props.appearance)
  registry.updateSettings(props.settings)
}, { flush: 'post' })
defineExpose({ openFile, renamed, confirmProjectChange, mutationBusy, saveAllEditors, focusTerminal, renameActiveTab, discardAllEditors: () => editors.discardAll() })
const retained = computed(() => props.projects.filter((project) => visited.has(project.id)))
watch(() => props.activeId, (id) => { if (id) visited.add(id) }, { immediate: true })
onMounted(async () => {
  try {
    // 重载时为已有运行时会话恢复订阅；无会话的非活动项目仍保持懒启动。
    const running = new Set(await terminalApi.listRunningWorkspaces())
    for (const project of props.projects) if (running.has(project.workspaceId)) visited.add(project.id)
  } catch (reason) { emit('error', String(reason)) }
})
</script>
<template>
  <div class="workspace-deck">
    <WorkspaceView v-for="project in retained" :key="`${project.id}:${project.path}`" :ref="(view) => { if (view) views.set(project.id, view as InstanceType<typeof WorkspaceView>); else views.delete(project.id) }" :tabs-target="tabsTarget" :project="project" :settings="settings" :active="activeId === project.id" :registry="registry" :editors="editors" :shortcuts-blocked="shortcutsBlocked || !!discard" @recover-drafts="recovery?.open()" @activity="(id, state) => emit('activity', id, state)" @error="emit('error', $event)" @files-changed="(id, change) => emit('filesChanged', id, change)" />
    <DraftRecovery ref="recovery" :projects="projects" :editors="editors" @visibility="emit('recoveryVisibility', $event)" @open="openDraft" @error="emit('error', $event)" />
    <NModal :show="!!discard" preset="card" :title="t('workspace.unsavedTitle')" class="form-modal" @update:show="(show) => { if (!show) resolveDiscard(false, false) }"><p>{{ t(discard?.allowSave === false ? 'workspace.unsavedDeleteBody' : 'workspace.unsavedBody') }}</p><div class="dialog-actions"><NButton :disabled="discardSaving" @click="resolveDiscard(false, false)">{{ t('common.cancel') }}</NButton><NButton v-if="discard?.allowSave !== false" :loading="discardSaving" @click="resolveDiscard(true, true)">{{ t('workspace.saveAllContinue') }}</NButton><NButton type="error" :disabled="discardSaving" @click="resolveDiscard(false, true)">{{ t('workspace.discardContinue') }}</NButton></div></NModal>
  </div>
</template>
