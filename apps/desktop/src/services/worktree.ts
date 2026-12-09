/** Worktree path matching helpers. Author: jaswtao · Date: 2026-12-07 */

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:(?:\/|$)/

export function normalizeWorktreePath(path: string, caseInsensitive?: boolean): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\/\/\?\//, '')
  let trimmed = normalized
  if (trimmed.length > 1) {
    const candidate = trimmed.replace(/\/+$/, '')
    if (candidate.length === 2 && candidate[1] === ':') trimmed = `${candidate}/`
    else if (!candidate) trimmed = '/'
    else trimmed = candidate
  }
  const foldCase = caseInsensitive ?? WINDOWS_DRIVE_RE.test(trimmed)
  return foldCase ? trimmed.toLowerCase() : trimmed
}

export function isPathWithinWorktree(path: string, worktreePath: string, caseInsensitive?: boolean): boolean {
  const candidate = normalizeWorktreePath(path, caseInsensitive)
  const root = normalizeWorktreePath(worktreePath, caseInsensitive)
  if (!candidate || !root) return false
  if (candidate === root) return true
  return root.endsWith('/') ? candidate.startsWith(root) : candidate.startsWith(`${root}/`)
}

export function findProjectsInWorktree<T extends { id: string; path: string }>(
  projects: readonly T[],
  worktreePath: string,
  caseInsensitive?: boolean,
): T[] {
  return projects.filter((project) => isPathWithinWorktree(project.path, worktreePath, caseInsensitive))
}
