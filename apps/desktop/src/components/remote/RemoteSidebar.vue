<!-- Author: jaswtao · Date: 2026-10-31 -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NButton, NInput, NModal } from 'naive-ui'
import ConnectionManager from './ConnectionManager.vue'
import ProjectContextMenu from '../sidebar/ProjectContextMenu.vue'
import UiIcon from '../UiIcon.vue'
import { useRemote } from '../../stores/remote'
import { remoteApi, type RemoteProject } from '../../services/remoteApi'
import { listScrollbarWidth, resolvePinnedEdge, type PinnedEdge } from '../../services/sidebar/pinnedActive'
import { copyName, t } from '../../i18n'
import './remote.css'

const emit = defineEmits<{ error: [message: string] }>()
const remote = useRemote()
const manager = ref(false)
const editing = ref<RemoteProject | null>(null)
const duplicating = ref<RemoteProject | null>(null)
const projectDialog = ref(false)
const name = ref('')
const deleting = ref<RemoteProject | null>(null)
const busy = ref(false)
const projectList = ref<HTMLElement>()
const projectListContent = ref<HTMLElement>()
const activeProject = computed(() => remote.projects.find((item) => item.id === remote.activeProjectId) ?? null)
const pinnedEdge = ref<PinnedEdge>(null)
const pinnedScrollbarWidth = ref(0)
const showPinnedProject = computed(() => !!activeProject.value && !!pinnedEdge.value)
const pinnedOverlayStyle = computed(() =>
  pinnedEdge.value && pinnedEdge.value !== 'detached' && pinnedScrollbarWidth.value > 0
    ? { right: `${pinnedScrollbarWidth.value}px` }
    : undefined,
)
let pinnedObserver: ResizeObserver | undefined
let pinnedFrame: number | undefined
const contextMenu = ref<{ id: string; x: number; y: number } | null>(null)
const menuOptions = computed(() => [
  { key: 'rename', label: t('remote.renameProject'), disabled: busy.value },
  { key: 'duplicate', label: t('common.duplicate'), disabled: busy.value },
  { key: 'delete', label: t('remote.deleteProject'), disabled: busy.value },
])
function openMenu(event: MouseEvent, project: RemoteProject) {
  if (busy.value) {
    contextMenu.value = null
    return
  }
  // Keyboard activation reports no pointer position.
  const keyboard = event.detail === 0 && event.clientX === 0 && event.clientY === 0
  const rect = keyboard ? (event.currentTarget as HTMLElement | null)?.getBoundingClientRect() : null
  contextMenu.value = { id: project.id, x: rect?.left ?? event.clientX, y: rect?.bottom ?? event.clientY }
}
function onMenuSelect(key: string) {
  const project = remote.projects.find((item) => item.id === contextMenu.value?.id)
  contextMenu.value = null
  if (!project || busy.value) return
  if (key === 'rename') edit(project)
  else if (key === 'duplicate') duplicate(project)
  else if (key === 'delete') deleting.value = project
}
function fail(reason: unknown) { emit('error', String(reason)) }
async function reload() { try { await remote.reload() } catch (reason) { fail(reason) } }
function edit(project?: RemoteProject) {
  duplicating.value = null
  editing.value = project ?? null
  name.value = project?.name ?? ''
  projectDialog.value = true
}
function duplicate(project: RemoteProject) {
  editing.value = null
  duplicating.value = project
  name.value = copyName(project.name)
  projectDialog.value = true
}
async function save() {
  if (busy.value || !name.value.trim()) return
  busy.value = true
  try {
    const id = duplicating.value ? await remoteApi.duplicateProject(duplicating.value.id, name.value.trim()) : await remoteApi.saveProject(editing.value?.id ?? null, name.value.trim())
    await remote.reload()
    remote.selectProject(id)
    projectDialog.value = false
  } catch (reason) { fail(reason) }
  finally { busy.value = false }
}
async function remove() {
  if (!deleting.value || busy.value) return
  busy.value = true
  try {
    await remoteApi.deleteProject(deleting.value.id)
    await remote.reload()
    deleting.value = null
  } catch (reason) { fail(reason) }
  finally { busy.value = false }
}
function updatePinnedEdge() {
  const list = projectList.value
  const active = activeProject.value
  if (!list || !active) {
    pinnedEdge.value = null
    pinnedScrollbarWidth.value = 0
    return
  }
  const listRect = list.getBoundingClientRect()
  const row = Array.from(list.querySelectorAll<HTMLElement>('.remote-project')).find((element) => element.dataset.projectId === active.id) ?? null
  const rowRect = row && row.getClientRects().length ? row.getBoundingClientRect() : null
  pinnedScrollbarWidth.value = listScrollbarWidth(list)
  pinnedEdge.value = resolvePinnedEdge(
    { top: listRect.top, clientTop: list.clientTop, clientHeight: list.clientHeight },
    rowRect,
    true,
  )
}
function schedulePinnedEdgeUpdate() {
  if (pinnedFrame !== undefined) return
  pinnedFrame = requestAnimationFrame(() => {
    pinnedFrame = undefined
    updatePinnedEdge()
  })
}
function stopPinnedObserver() {
  pinnedObserver?.disconnect()
  pinnedObserver = undefined
  if (pinnedFrame !== undefined) cancelAnimationFrame(pinnedFrame)
  pinnedFrame = undefined
}
function onPinnedWheel(event: WheelEvent) {
  const list = projectList.value
  if (!list || pinnedEdge.value === 'detached' || event.ctrlKey || event.metaKey) return
  if (!event.deltaY && !event.deltaX) return
  // Forward wheel events over the edge overlay so scrolling never stalls under the cursor.
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientHeight : 1
  const nextTop = list.scrollTop + event.deltaY * scale
  const nextLeft = (list.scrollLeft ?? 0) + event.deltaX * scale
  if (nextTop !== list.scrollTop || nextLeft !== (list.scrollLeft ?? 0)) {
    event.preventDefault()
    list.scrollTop = nextTop
    if (typeof list.scrollLeft === 'number') list.scrollLeft = nextLeft
    updatePinnedEdge()
  }
}
function selectRemoteProject(id: string) {
  remote.selectProject(id)
  void nextTick(() => {
    revealProject(id)
    updatePinnedEdge()
  })
}
function locateActiveProject() {
  if (!activeProject.value) return
  revealProject(activeProject.value.id)
  updatePinnedEdge()
}
watch([projectList, projectListContent], ([list, content]) => {
  stopPinnedObserver()
  if (!list) {
    pinnedEdge.value = null
    pinnedScrollbarWidth.value = 0
    return
  }
  const observer = new ResizeObserver(schedulePinnedEdgeUpdate)
  pinnedObserver = observer
  observer.observe(list)
  if (content) observer.observe(content, { box: 'border-box' })
  updatePinnedEdge()
}, { flush: 'post' })
watch(
  () => [remote.activeProjectId ?? '', remote.projects.map((project) => project.id).join(',')],
  () => { updatePinnedEdge() },
  { flush: 'post' },
)
onBeforeUnmount(stopPinnedObserver)
function revealProject(id: string) {
  const row = Array.from(projectList.value?.querySelectorAll<HTMLElement>('.remote-project') ?? []).find((element) => element.dataset.projectId === id)
  row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
defineExpose({ revealProject })
onMounted(reload)
</script>
<template>
  <div class="remote-sidebar">
    <div class="project-toolbar remote-sidebar-toolbar">
      <strong class="remote-title">{{ t('remote.projects') }}</strong>
      <button class="sidebar-action" type="button" :disabled="busy" :title="t('remote.addProject')" :aria-label="t('remote.addProject')" @click="edit()"><UiIcon name="plus" :size="16" /></button>
      <button class="sidebar-action" type="button" :title="t('remote.manageConnections')" :aria-label="t('remote.manageConnections')" @click="manager = true"><UiIcon name="link" :size="16" /></button>
    </div>
    <p v-if="!remote.projects.length" class="remote-empty">{{ t('remote.noProjects') }}</p>
    <div class="project-list-wrap">
      <div
        v-if="showPinnedProject && activeProject"
        class="pinned-project-dock remote-pinned-dock"
        :class="pinnedEdge === 'detached' ? 'is-detached' : pinnedEdge === 'top' ? 'is-top' : 'is-bottom'"
        :style="pinnedOverlayStyle"
        @wheel="onPinnedWheel"
      >
        <div :data-project-id="activeProject.id" class="remote-project active" @contextmenu.prevent.stop="openMenu($event, activeProject)">
          <button class="remote-project-select" type="button" :aria-pressed="true" :title="t('sidebar.locateActiveProject')" @click="locateActiveProject">
            <UiIcon name="terminal" :size="16" class="remote-project-icon" />
            <span class="remote-project-title">
              <span class="remote-project-name">{{ activeProject.name }}</span>
              <small class="remote-project-meta">{{ t('remote.terminalCount', { count: remote.terminalCounts.get(activeProject.id) ?? activeProject.terminalCount ?? 0 }) }}</small>
            </span>
          </button>
          <button class="remote-project-menu" type="button" :disabled="busy" :title="t('remote.projectActions')" :aria-label="t('remote.projectActions')" aria-haspopup="menu" @click.stop="openMenu($event, activeProject)"><UiIcon name="ellipsis" :size="15" /></button>
        </div>
      </div>
      <div ref="projectList" class="project-list" @scroll.passive="updatePinnedEdge">
        <div ref="projectListContent" class="project-list-content" role="list">
          <div v-for="project in remote.projects" :key="project.id" :data-project-id="project.id" class="remote-project" :class="{ active: project.id === remote.activeProjectId }" role="listitem" @contextmenu.prevent.stop="openMenu($event, project)">
            <button class="remote-project-select" :aria-pressed="project.id === remote.activeProjectId" @click="selectRemoteProject(project.id)">
              <UiIcon name="terminal" :size="16" class="remote-project-icon" />
              <span class="remote-project-title">
                <span class="remote-project-name">{{ project.name }}</span>
                <small class="remote-project-meta">{{ t('remote.terminalCount', { count: remote.terminalCounts.get(project.id) ?? project.terminalCount ?? 0 }) }}</small>
              </span>
            </button>
            <button class="remote-project-menu" type="button" :disabled="busy" :title="t('remote.projectActions')" :aria-label="t('remote.projectActions')" aria-haspopup="menu" @click.stop="openMenu($event, project)"><UiIcon name="ellipsis" :size="15" /></button>
          </div>
        </div>
      </div>
    </div>
    <ProjectContextMenu trigger="manual" placement="bottom-start" :show="!!contextMenu" :x="contextMenu?.x ?? 0" :y="contextMenu?.y ?? 0" :options="menuOptions" @select="onMenuSelect" @clickoutside="contextMenu = null" />
    <NModal v-model:show="manager" preset="card" :title="t('remote.manageConnections')" class="form-modal">
      <ConnectionManager @changed="reload" @error="emit('error', $event)" />
    </NModal>
    <NModal v-model:show="projectDialog" preset="card" :title="t(editing ? 'remote.renameProject' : duplicating ? 'common.duplicate' : 'remote.addProject')" class="form-modal" :mask-closable="!busy">
      <form @submit.prevent="save">
        <NInput v-model:value="name" :maxlength="100" :placeholder="t('remote.projectName')" :disabled="busy" />
        <div class="dialog-actions">
          <NButton :disabled="busy" @click="projectDialog = false">{{ t('common.cancel') }}</NButton>
          <NButton attr-type="submit" type="primary" :disabled="!name.trim() || busy" :loading="busy">{{ t('common.save') }}</NButton>
        </div>
      </form>
    </NModal>
    <NModal :show="!!deleting" preset="card" :title="t('remote.deleteProject')" class="form-modal" :mask-closable="!busy" @update:show="(show) => { if (!show && !busy) deleting = null }">
      <p>{{ t('remote.deleteProjectBody', { name: deleting?.name ?? '' }) }}</p>
      <div class="dialog-actions">
        <NButton :disabled="busy" @click="deleting = null">{{ t('common.cancel') }}</NButton>
        <NButton type="error" :loading="busy" @click="remove">{{ t('common.delete') }}</NButton>
      </div>
    </NModal>
  </div>
</template>
