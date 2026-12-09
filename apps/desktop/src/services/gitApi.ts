/** Git IPC。Author: jaswtao · Date: 2026-10-14 */
import { invoke } from './diagnostics'
export type GitKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
export interface GitStatus { isRepo: boolean; branch: string | null; detached: boolean; upstream: string | null; ahead: number; behind: number; files: { path: string; kind: GitKind }[]; truncated: boolean }
export interface Worktree { path: string; branch: string | null; head: string; detached: boolean; locked: boolean; isMain: boolean; projectId: string | null; removalIdentity: string | null }
interface WorktreeList { worktrees: Worktree[]; pendingRemovalPaths: string[]; repositoryError: string | null }
type WorktreeRemoval = { status: 'complete' } | { status: 'cleanupPending'; error: string } | { status: 'targetChanged' }
export const gitApi = {
  available: () => invoke<boolean>('git_available'),
  status: (projectId: string) => invoke<GitStatus>('git_status', { projectId }),
  worktrees: (projectId: string) => invoke<WorktreeList>('git_worktree_list', { projectId }),
  addWorktree: (projectId: string, path: string, branch: string, createBranch: boolean) => invoke<string>('git_worktree_add', { projectId, path, branch, createBranch }),
  removeWorktree: (projectId: string, path: string, force: boolean, cleanupOnly: boolean, expectedIdentity: string | null) =>
    invoke<WorktreeRemoval>('git_worktree_remove', { projectId, path, force, cleanupOnly, expectedIdentity }),
}
