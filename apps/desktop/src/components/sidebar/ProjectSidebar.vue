<!-- Author: jaswtao · Date: 2026-10-14 -->
<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { NButton, NInput } from 'naive-ui'
import { projectApi, type Project, type ProjectGroup } from '../../services/projectApi'
import { useProjects } from '../../stores/projects'
import { buildMenuOptions } from '../../services/sidebar/menu'
import { filterProjects, firstVisibleProject } from '../../services/sidebar/filter'
import { listScrollbarWidth, resolvePinnedEdge, type PinnedEdge } from '../../services/sidebar/pinnedActive'
import { dragPayload, parseDragPayload, reorderGroupIds, reorderProjectEntries } from '../../services/sidebar/reorder'
import { useGit } from '../../stores/git'
import type { Activity } from '../../services/workspace/activity'
import ProjectContextMenu from './ProjectContextMenu.vue'
import UiIcon from '../UiIcon.vue'
import { t } from '../../i18n'
const store = useProjects()
const git = useGit()
defineProps<{ activities: Map<string, Activity> }>()
const emit = defineEmits<{ worktree: [project: Project]; editProject: [project?: Project, groupId?: string]; duplicateProject: [project: Project]; editGroup: [group?: ProjectGroup]; deleteItem: [item: { kind: 'project' | 'group'; id: string; name: string }] }>()
const search = ref('')
const searchInput = ref<{ focus: () => void } | null>(null)
const projectList = ref<HTMLElement | null>(null)
const projectListContent = ref<HTMLElement | null>(null)
const favoritesOnly = ref(false)
const showHidden = computed(() => store.settings?.show_hidden_projects ?? false)
const collapsed = reactive(new Set<string>())
const sections = computed(() => [
  ...store.groups,
  { id: '', name: t('sidebar.ungrouped'), sortOrder: 0 },
])
const filteredProjects = computed(() => filterProjects(store.projects, store.settings?.show_hidden_projects ?? false, favoritesOnly.value, search.value))
const visibleProjects = (id: string) => filteredProjects.value.filter((p) => (p.groupId ?? '') === id)

function gitSummary(id: string) {
  const status = git.statuses.get(id)
  if (!status?.isRepo) return ''
  return `${status.branch ?? 'detached'} · ${status.files.length}${status.truncated ? '+' : ''}${status.ahead ? ` ↑${status.ahead}` : ''}${status.behind ? ` ↓${status.behind}` : ''}`
}
function gitTitle(id: string) {
  const summary = gitSummary(id)
  return git.statuses.get(id)?.truncated ? `${summary} — ${t('sidebar.changesTruncated')}` : summary
}

function replacementProject(excludedId: string) {
  return firstVisibleProject(store.projects, sections.value.map((group) => group.id), excludedId, favoritesOnly.value, search.value)
}
async function toggleHidden(project: Project) {
  const replacement = !project.hidden && store.active?.id === project.id ? replacementProject(project.id) : undefined
  if (await store.run(() => projectApi.setProjectHidden(project.id, !project.hidden, replacement?.id ?? null))) {
    if (replacement) collapsed.delete(replacement.groupId ?? '')
  }
}
async function setShowHidden(show: boolean) {
  const active = store.active
  const switchProject = !show && !!active?.hidden
  const replacement = switchProject ? replacementProject(active.id) : undefined
  if (await store.run(() => projectApi.setSettings({
    show_hidden_projects: show,
    ...(switchProject ? { active_project_id: replacement?.id ?? null } : {}),
  }))) {
    if (replacement) collapsed.delete(replacement.groupId ?? '')
  }
}
const dragging = ref<{ kind: 'project' | 'group'; id: string } | null>(null)
const dropHint = ref<{ groupId: string; beforeId: string | null; after?: boolean } | null>(null)
let swallowClick = false
const contextMenu = ref<{ kind: 'group' | 'project'; id: string; x: number; y: number } | null>(null)
const menuOptions = computed(() => {
  const options = buildMenuOptions(contextMenu.value, store.projects, store.settings, store.busy || !store.ready)
  if (contextMenu.value?.kind === 'project' && git.available) options.push({ key: 'worktree', label: 'Worktree…', disabled: store.busy || !store.ready })
  return options
})
function openMenu(event: MouseEvent, kind: 'group' | 'project', id: string) {
  contextMenu.value = kind === 'group' && !id ? null : { kind, id, x: event.clientX, y: event.clientY }
}
function onMenuSelect(key: string) {
  const target = contextMenu.value
  contextMenu.value = null
  if (!target || store.busy || !store.ready) return
  if (target.kind === 'group') {
    const group = store.groups.find((g) => g.id === target.id)
    if (!group) return
    if (key === 'add-project') emit('editProject', undefined, group.id)
    else if (key === 'rename') emit('editGroup', group)
    else if (key === 'delete') emit('deleteItem', { kind: 'group', id: group.id, name: group.name })
  } else {
    const project = store.projects.find((p) => p.id === target.id)
    if (!project) return
    if (key === 'worktree') emit('worktree', project)
    else if (key === 'edit') emit('editProject', project)
    else if (key === 'duplicate') emit('duplicateProject', project)
    else if (key === 'favorite') void toggleFavorite(project)
    else if (key === 'hidden') void toggleHidden(project)
    else if (key === 'delete') emit('deleteItem', { kind: 'project', id: project.id, name: project.name })
    else if (key === 'toggle-header' && store.settings) {
      const show = !store.settings.show_workspace_header
      void store.run(() => projectApi.setSetting('show_workspace_header', show))
    }
  }
}

function consumeDragClick() {
  if (!swallowClick) return false
  swallowClick = false
  return true
}
function toggleCollapsed(id: string) {
  if (consumeDragClick()) return
  if (collapsed.has(id)) collapsed.delete(id)
  else collapsed.add(id)
}
async function activateProject(id: string) {
  if (consumeDragClick()) return
  if (await store.activate(id) && store.active?.id === id) {
    await nextTick()
    revealProject(id)
  }
}
function toggleFavorite(project: Project) {
  return store.run(() =>
    projectApi.updateProject(project.id, {
      ...project,
      favorite: !project.favorite,
    }),
  )
}
function startDrag(event: DragEvent, kind: 'project' | 'group', id: string) {
  if (store.busy || !id) {
    event.preventDefault()
    return
  }
  dragging.value = { kind, id }
  event.dataTransfer?.setData('text/plain', dragPayload(kind, id))
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}
function endDrag() {
  dropHint.value = null
  swallowClick = true
  window.setTimeout(() => { swallowClick = false }, 0)
  const source = dragging.value
  window.setTimeout(() => {
    if (dragging.value === source) dragging.value = null
  }, 0)
}
function dragSource(event: DragEvent) {
  return parseDragPayload(event.dataTransfer?.getData('text/plain') ?? '') ?? dragging.value
}
function allowDrop(event: DragEvent) {
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}
function leaveDropTarget(event: DragEvent) {
  const target = event.currentTarget as HTMLElement
  // 子元素之间移动仍属于同一落点，不清理提示。
  if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return
  dropHint.value = null
}
function overGroup(event: DragEvent, groupId: string) {
  allowDrop(event)
  const source = dragging.value
  if (!source) return
  if (source.kind === 'group') {
    dropHint.value = groupId && source.id !== groupId ? { groupId, beforeId: null } : null
    return
  }
  dropHint.value = { groupId, beforeId: null }
}
function overProject(event: DragEvent, groupId: string, projectId: string) {
  allowDrop(event)
  const source = dragging.value
  if (!source || source.kind !== 'project' || source.id === projectId) {
    dropHint.value = null
    return
  }
  dropHint.value = { groupId, beforeId: projectId, after: isAfterProject(event) }
}
function isAfterProject(event: DragEvent) {
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return event.clientY >= bounds.top + bounds.height / 2
}
async function drop(event: DragEvent, group: string, before?: string) {
  const source = dragSource(event)
  const after = !!before && isAfterProject(event)
  dragging.value = null
  endDrag()
  if (!source || store.busy) return
  if (source.kind === 'group') {
    if (!group || before || source.id === group) return
    const ids = reorderGroupIds(store.groups.map((g) => g.id), source.id, group)
    await store.run(() => projectApi.reorderGroups(ids))
  } else {
    if (before === source.id) return
    const ordered = reorderProjectEntries(store.projects, source.id, group || null, before, after)
    const current = store.projects.map((project) => [project.id, project.groupId])
    if (ordered.every(([id, groupId], index) => current[index]?.[0] === id && current[index]?.[1] === groupId)) return
    await store.run(() => projectApi.reorderProjects(ordered))
  }
}
const revealedProjectId = ref<string | null>(null)
const pinnedEdge = ref<PinnedEdge>(null)
const pinnedScrollbarWidth = ref(0)
const showPinnedProject = computed(() => !!store.active && !!pinnedEdge.value && (pinnedEdge.value === 'detached' || !dragging.value))
const pinnedOverlayStyle = computed(() =>
  pinnedEdge.value && pinnedEdge.value !== 'detached' && pinnedScrollbarWidth.value > 0
    ? { right: `${pinnedScrollbarWidth.value}px` }
    : undefined,
)
let revealObserver: ResizeObserver | undefined
let revealFrame: number | undefined
let revealScrollTop: number | undefined
let pinnedObserver: ResizeObserver | undefined
let pinnedFrame: number | undefined
function findProjectRow(id: string) {
  return Array.from(projectList.value?.querySelectorAll<HTMLElement>('.project-row') ?? []).find((element) => element.dataset.projectId === id) ?? null
}
function updatePinnedEdge() {
  const list = projectList.value
  const activeId = store.active?.id ?? null
  if (!list || !activeId) {
    pinnedEdge.value = null
    pinnedScrollbarWidth.value = 0
    return
  }
  const listRect = list.getBoundingClientRect()
  const row = findProjectRow(activeId)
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
    if (revealObserver && list.scrollTop !== revealScrollTop) stopRevealingProject()
    updatePinnedEdge()
  }
}
async function locateActiveProject() {
  const active = store.active
  if (!active || store.busy) return
  const wasDetached = pinnedEdge.value === 'detached'
  let changed = false
  const groupId = active.groupId ?? ''
  if (collapsed.has(groupId)) {
    collapsed.delete(groupId)
    changed = true
  }
  if (!filteredProjects.value.some((project) => project.id === active.id)) {
    if (search.value) {
      search.value = ''
      changed = true
    }
    if (favoritesOnly.value && !active.favorite) {
      favoritesOnly.value = false
      changed = true
    }
  }
  if (changed) {
    await nextTick()
    if (wasDetached && pinnedEdge.value !== 'detached') await nextTick()
  }
  if (store.active?.id !== active.id) return
  revealProject(active.id)
  updatePinnedEdge()
}
function stopRevealingProject() {
  revealObserver?.disconnect()
  revealObserver = undefined
  if (revealFrame !== undefined) cancelAnimationFrame(revealFrame)
  revealFrame = undefined
  revealScrollTop = undefined
  revealedProjectId.value = null
}
function onProjectListScroll() {
  if (revealObserver && projectList.value?.scrollTop !== revealScrollTop) stopRevealingProject()
  updatePinnedEdge()
}
function scrollProjectIntoView(list: HTMLElement, row: HTMLElement) {
  const listRect = list.getBoundingClientRect()
  const rowRect = row.getBoundingClientRect()
  const top = listRect.top + list.clientTop
  const bottom = top + list.clientHeight
  if (rowRect.top < top || rowRect.height > list.clientHeight) list.scrollTop += rowRect.top - top
  else if (rowRect.bottom > bottom) list.scrollTop += rowRect.bottom - bottom
  // Scroll events from our own adjustments must keep resize tracking active.
  revealScrollTop = list.scrollTop
  updatePinnedEdge()
}
function revealProject(id: string) {
  stopRevealingProject()
  const list = projectList.value
  const row = findProjectRow(id)
  if (!list || !row || !row.getClientRects().length || !list.clientHeight) return
  revealedProjectId.value = id
  scrollProjectIntoView(list, row)
  // Later layout changes, such as sidebar resizing, can move the row after the initial reveal.
  const observer = new ResizeObserver(() => {
    if (revealObserver !== observer || revealFrame !== undefined) return
    revealFrame = requestAnimationFrame(() => {
      revealFrame = undefined
      if (list.scrollTop !== revealScrollTop || store.active?.id !== id || !list.contains(row) || !row.getClientRects().length || !list.clientHeight) {
        stopRevealingProject()
        return
      }
      scrollProjectIntoView(list, row)
    })
  })
  revealObserver = observer
  observer.observe(list)
  observer.observe(row, { box: 'border-box' })
}
watch(() => {
  const id = revealedProjectId.value
  const project = filteredProjects.value.find((project) => project.id === id)
  return !!id && (store.active?.id !== id || !project || collapsed.has(project.groupId ?? ''))
}, (invalid) => { if (invalid) stopRevealingProject() }, { flush: 'post' })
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
  () => [
    store.active?.id ?? '',
    filteredProjects.value.map((project) => `${project.id}:${project.groupId ?? ''}`).join(','),
    sections.value.map((group) => group.id).join(','),
    [...collapsed].join(','),
  ],
  () => { updatePinnedEdge() },
  { flush: 'post' },
)
onActivated(() => { void nextTick(updatePinnedEdge) })
onBeforeUnmount(() => {
  stopRevealingProject()
  stopPinnedObserver()
})
defineExpose({
  revealProject,
  focusSearch: () => searchInput.value?.focus(),
  getNavigationProjects: () => sections.value.flatMap((group) => collapsed.has(group.id) ? [] : visibleProjects(group.id)),
})
</script>
<template>
          <div class="project-toolbar">
            <NInput
              ref="searchInput"
              v-model:value="search"
              :placeholder="t('sidebar.searchPlaceholder')"
              clearable
              :aria-label="t('sidebar.search')"
            ><template #prefix><UiIcon name="search" :size="15" /></template></NInput>
            <button
              class="sidebar-action"
              type="button"
              :disabled="!store.ready || store.busy"
              :title="t('sidebar.newGroup')"
              :aria-label="t('sidebar.newGroup')"
              @click="emit('editGroup')"
            >
              <UiIcon name="plus" :size="16" />
            </button>
            <button
              class="sidebar-action"
              type="button"
              :disabled="!store.ready || store.busy"
              :title="t('sidebar.addProject')"
              :aria-label="t('sidebar.addProject')"
              @click="emit('editProject')"
            >
              <UiIcon name="folder-plus" :size="16" />
            </button>
          </div>
          <div class="project-filters">
            <button
              class="filter-chip"
              type="button"
              :class="{ active: favoritesOnly }"
              :aria-pressed="favoritesOnly"
              @click="favoritesOnly = !favoritesOnly"
            >
              <UiIcon name="star" :size="12" class="chip-star" />{{ t('sidebar.favoritesOnly') }}
            </button>
            <button
              class="filter-chip"
              type="button"
              :class="{ active: showHidden }"
              :aria-pressed="showHidden"
              :disabled="!store.ready || store.busy"
              @click="setShowHidden(!showHidden)"
            >
              <UiIcon name="eye" :size="13" />{{ t('sidebar.showHiddenProjects') }}
            </button>
          </div>
          <div class="project-list-wrap">
            <div
              v-if="showPinnedProject && store.active"
              class="pinned-project-dock"
              :class="pinnedEdge === 'detached' ? 'is-detached' : pinnedEdge === 'top' ? 'is-top' : 'is-bottom'"
              :style="pinnedOverlayStyle"
              @wheel="onPinnedWheel"
            >
              <div
                class="project-row selected pinned-project-row"
                :data-project-id="store.active.id"
                @contextmenu.prevent.stop="openMenu($event, 'project', store.active.id)"
              >
                <UiIcon name="folder" :size="17" class="project-folder" />
                <button
                  class="project-select"
                  type="button"
                  :disabled="store.busy"
                  :title="`${t('sidebar.locateActiveProject')} · ${store.active.path}`"
                  :aria-label="`${store.active.name} — ${t('sidebar.locateActiveProject')}`"
                  @click="locateActiveProject"
                >
                  <span class="project-title"
                    ><span class="project-name">{{ store.active.name }} <small v-if="store.active.hidden" class="hidden-project-label">{{ t('sidebar.hiddenProject') }}</small> <i v-if="activities.get(store.active.id) && activities.get(store.active.id) !== 'unread'" class="activity-dot" :class="activities.get(store.active.id)" /></span
                    ><small v-if="git.statuses.get(store.active.id)?.isRepo" class="project-git" :title="gitTitle(store.active.id)">{{ gitSummary(store.active.id) }}</small
                  ></span
                  ><small class="project-path">{{ store.active.path }}</small>
                </button>
                <NButton
                  text
                  class="favorite-button" :class="{ 'is-favorite': store.active.favorite }"
                  :title="store.active.favorite ? t('sidebar.unfavorite') : t('sidebar.favorite')"
                  :disabled="store.busy"
                  :aria-label="store.active.favorite ? t('sidebar.unfavorite') : t('sidebar.favorite')"
                  @click="toggleFavorite(store.active)"
                  ><UiIcon name="star" :size="15" /></NButton
                >
              </div>
            </div>
            <div ref="projectList" class="project-list" @scroll.passive="onProjectListScroll">
              <div ref="projectListContent" class="project-list-content">
                <section
                  v-for="group in sections"
                  :key="group.id"
                  class="group"
                  :class="{ 'drop-target': dropHint?.groupId === group.id && !dropHint.beforeId }"
                  @dragenter.prevent
                  @dragover.prevent="overGroup($event, group.id)"
                  @dragleave.stop="leaveDropTarget"
                  @drop.prevent.stop="drop($event, group.id)"
                >
                  <div
                    class="group-heading"
                    @contextmenu.prevent.stop="openMenu($event, 'group', group.id)"
                    @dragenter.prevent.stop
                    @dragover.prevent.stop="overGroup($event, group.id)"
                    @dragleave.stop="leaveDropTarget"
                    @drop.prevent.stop="drop($event, group.id)"
                  >
                    <button
                      class="group-toggle"
                      :aria-expanded="!collapsed.has(group.id)"
                      :draggable="!!group.id && !store.busy"
                      @click="toggleCollapsed(group.id)"
                      @dragstart.stop="startDrag($event, 'group', group.id)"
                      @dragend="endDrag"
                    >
                      <UiIcon name="chevron" :size="12" /><span class="group-name">{{ group.name }}</span>
                      <small>{{ visibleProjects(group.id).length }}</small>
                    </button>
                  </div>
                  <div v-show="!collapsed.has(group.id)" class="group-projects">
                    <div
                      v-for="project in visibleProjects(group.id)"
                      :key="project.id"
                      class="project-row"
                      :data-project-id="project.id"
                      @contextmenu.prevent.stop="openMenu($event, 'project', project.id)"
                      :class="{
                        selected: store.active?.id === project.id,
                        dragging: dragging?.kind === 'project' && dragging.id === project.id,
                        'drop-before': dropHint?.beforeId === project.id && !dropHint.after,
                        'drop-after': dropHint?.beforeId === project.id && dropHint.after,
                      }"
                      @dragenter.prevent.stop
                      @dragover.prevent.stop="overProject($event, group.id, project.id)"
                      @dragleave.stop="leaveDropTarget"
                      @drop.prevent.stop="drop($event, group.id, project.id)"
                    >
                      <UiIcon name="folder" :size="17" class="project-folder" />
                      <button
                        class="project-select"
                        :disabled="store.busy"
                        :draggable="!store.busy"
                        :title="project.path"
                        @click="activateProject(project.id)"
                        @dragstart.stop="startDrag($event, 'project', project.id)"
                        @dragend="endDrag"
                      >
                        <span class="project-title"
                          ><span class="project-name">{{ project.name }} <small v-if="project.hidden" class="hidden-project-label">{{ t('sidebar.hiddenProject') }}</small> <i v-if="activities.get(project.id) && !(store.active?.id === project.id && activities.get(project.id) === 'unread')" class="activity-dot" :class="activities.get(project.id)" /></span
                          ><small v-if="git.statuses.get(project.id)?.isRepo" class="project-git" :title="gitTitle(project.id)">{{ gitSummary(project.id) }}</small
                        ></span
                        ><small class="project-path">{{ project.path }}</small>
                      </button>
                      <NButton
                        text
                        class="favorite-button" :class="{ 'is-favorite': project.favorite }"
                        :title="project.favorite ? t('sidebar.unfavorite') : t('sidebar.favorite')"
                        :disabled="store.busy"
                        :aria-label="project.favorite ? t('sidebar.unfavorite') : t('sidebar.favorite')"
                        @click="toggleFavorite(project)"
                        ><UiIcon name="star" :size="15" /></NButton
                      >
                    </div>
                    <p v-if="!visibleProjects(group.id).length" class="empty-group">
                      {{
                        search || favoritesOnly || store.projects.some((p) => (p.groupId ?? '') === group.id)
                          ? t('sidebar.noMatch')
                          : t('sidebar.empty')
                      }}
                    </p>
                  </div>
                </section>
              </div>
            </div>
          </div>
          <p v-if="store.active && git.errors.get(store.active.id)" class="sidebar-tip">{{ git.errors.get(store.active.id) }}</p>
          <details class="sidebar-help"><summary>{{ t('sidebar.help') }}</summary><p class="sidebar-tip">
            {{ t('sidebar.helpBody') }}
          </p></details>
      <ProjectContextMenu trigger="manual" placement="bottom-start" :show="!!contextMenu" :x="contextMenu?.x ?? 0" :y="contextMenu?.y ?? 0" :options="menuOptions" @select="onMenuSelect" @clickoutside="contextMenu = null" />
</template>
