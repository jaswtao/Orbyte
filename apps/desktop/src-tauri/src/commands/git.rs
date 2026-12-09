//! 项目 Git 查询与 Worktree 管理。Author: jaswtao · Date: 2026-10-14
use super::project::StorageState;
use crate::state::AppState;
use orbyte_core::{Project, ProjectInput};
use orbyte_git::{GitStatus, Worktree, WorktreeRemovalState};
use orbyte_storage::{Database, WorktreeRemoval};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::State;
use tokio::sync::{watch, Mutex};
type StatusResult = Result<GitStatus, String>;
#[derive(Default, Clone)]
pub struct GitQueries(Arc<Mutex<HashMap<String, watch::Receiver<Option<StatusResult>>>>>);

async fn project(storage: &StorageState, id: &str) -> Result<Project, String> {
    storage
        .database()?
        .list_projects()
        .await?
        .into_iter()
        .find(|p| p.id == id)
        .ok_or("项目已不存在".into())
}
#[tauri::command]
pub fn git_available() -> bool {
    orbyte_git::find_git().is_some()
}

#[tauri::command]
pub async fn git_status(
    storage: State<'_, StorageState>,
    queries: State<'_, GitQueries>,
    project_id: String,
) -> StatusResult {
    let root = PathBuf::from(project(&storage, &project_id).await?.path);
    let mut map = queries.0.lock().await;
    let mut receiver = if let Some(receiver) = map.get(&project_id) {
        receiver.clone()
    } else {
        let (sender, receiver) = watch::channel(None);
        map.insert(project_id.clone(), receiver.clone());
        let queries = queries.inner().clone();
        tauri::async_runtime::spawn(async move {
            let result = tauri::async_runtime::spawn_blocking(move || orbyte_git::status(&root))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r);
            sender.send_replace(Some(result));
            queries.0.lock().await.remove(&project_id);
        });
        receiver
    };
    drop(map);
    loop {
        if let Some(result) = receiver.borrow().clone() {
            return result;
        }
        receiver.changed().await.map_err(|e| e.to_string())?;
    }
}
fn normalize_path_key(path: &str) -> String {
    orbyte_git::normalize_path_key(Path::new(path))
}

fn path_within_dir(path: &str, dir: &str) -> bool {
    let candidate = normalize_path_key(path);
    let root = normalize_path_key(dir);
    if candidate == root {
        return true;
    }
    if root.ends_with('/') {
        candidate.starts_with(&root)
    } else {
        candidate
            .strip_prefix(&root)
            .is_some_and(|rest| rest.starts_with('/'))
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktree {
    #[serde(flatten)]
    pub worktree: Worktree,
    pub project_id: Option<String>,
    pub is_main: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeList {
    pub worktrees: Vec<ProjectWorktree>,
    pub pending_removal_paths: Vec<String>,
    pub repository_error: Option<String>,
}

#[tauri::command]
pub async fn git_worktree_list(
    storage: State<'_, StorageState>,
    project_id: String,
) -> Result<WorktreeList, String> {
    let db = storage.database()?;
    let projects = db.list_projects().await?;
    let root = projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目已不存在")?
        .path
        .clone();
    let pending = db.pending_worktree_removals().await?;
    let (trees, pending_removal_paths) = tauri::async_runtime::spawn_blocking(move || {
        let trees = orbyte_git::worktree_list(Path::new(&root));
        let main = trees.as_ref().ok().and_then(|trees| trees.first());
        let pending_paths = pending
            .into_iter()
            .filter(|removal| {
                main.is_some_and(|tree| {
                    normalize_path_key(&tree.path) == normalize_path_key(&removal.main_path)
                }) || path_within_dir(&root, &removal.target_path)
                    || normalize_path_key(&root) == normalize_path_key(&removal.main_path)
            })
            .map(|removal| removal.target_path)
            .collect::<Vec<_>>();
        (trees, pending_paths)
    })
    .await
    .map_err(|e| e.to_string())?;
    let (trees, repository_error) = match trees {
        Ok(trees) => (trees, None),
        Err(error) if pending_removal_paths.is_empty() => return Err(error),
        Err(error) => (Vec::new(), Some(error)),
    };
    let worktrees = trees
        .into_iter()
        .enumerate()
        .map(|(index, worktree)| {
            let key = normalize_path_key(&worktree.path);
            let project_id = projects
                .iter()
                .find(|p| normalize_path_key(&p.path) == key)
                .map(|p| p.id.clone());
            ProjectWorktree {
                worktree,
                project_id,
                is_main: index == 0,
            }
        })
        .collect();
    Ok(WorktreeList {
        worktrees,
        pending_removal_paths,
        repository_error,
    })
}
#[tauri::command]
pub async fn git_worktree_add(
    storage: State<'_, StorageState>,
    runtime: State<'_, AppState>,
    project_id: String,
    path: String,
    branch: String,
    create_branch: bool,
) -> Result<String, String> {
    let _writes = runtime.file_writes.read().await;
    let _guard = runtime.terminal_lifecycle.lock().await;
    if runtime
        .close_started
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Err("应用正在退出".into());
    }
    let source = project(&storage, &project_id).await?;
    let name = format!("{} · {}", source.name, branch);
    orbyte_core::validate_name(&name)?;
    if path.len() < 3
        || !path.as_bytes()[0].is_ascii_alphabetic()
        || path.as_bytes()[1] != b':'
        || !matches!(path.as_bytes()[2], b'/' | b'\\')
    {
        return Err("目标必须是本地盘符绝对路径".into());
    }
    let root = PathBuf::from(&source.path);
    let target = PathBuf::from(&path);
    let normalized = tauri::async_runtime::spawn_blocking(move || {
        orbyte_git::worktree_add(&root, &target, &branch, create_branch)?;
        orbyte_platform::path::normalize_project_path(&target.to_string_lossy())
    })
    .await
    .map_err(|e| e.to_string())??;
    storage
        .database()?
        .create_project(ProjectInput {
            name,
            path: normalized.clone(),
            group_id: source.group_id,
            favorite: false,
        })
        .await
        .map_err(|e| format!("Worktree 已创建于 {normalized}，添加项目失败：{e}"))
}

fn removal_state(removal: &WorktreeRemoval) -> Result<WorktreeRemovalState, String> {
    orbyte_git::worktree_removal_state(
        Path::new(&removal.main_path),
        Path::new(&removal.target_path),
    )
}

pub async fn recover_worktree_removals(db: &Database) -> Result<(), String> {
    let pending = db.pending_worktree_removals().await?;
    if pending.is_empty() {
        return Ok(());
    }
    let (completed, cancelled) = tauri::async_runtime::spawn_blocking(move || {
        let mut completed = Vec::new();
        let mut cancelled = Vec::new();
        for removal in pending {
            match removal_state(&removal) {
                Ok(WorktreeRemovalState::Removed) => completed.push(removal.path_key),
                Ok(WorktreeRemovalState::Registered) => cancelled.push(removal.path_key),
                Ok(WorktreeRemovalState::DirectoryRemaining) => {}
                Err(error) => {
                    log::warn!("worktree_removal_verification_failed error={error}");
                }
            }
        }
        (completed, cancelled)
    })
    .await
    .map_err(|e| e.to_string())?;
    for key in cancelled {
        db.cancel_worktree_removal(&key).await?;
    }
    db.finish_worktree_removals(&completed).await
}

#[derive(Debug, serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum WorktreeRemovalStatus {
    Complete,
    CleanupPending { error: String },
    TargetChanged,
}

async fn verify_worktree_removal(removal: WorktreeRemoval) -> Result<WorktreeRemovalState, String> {
    tauri::async_runtime::spawn_blocking(move || removal_state(&removal))
        .await
        .map_err(|e| e.to_string())?
}

async fn finish_worktree_removal(
    runtime: &AppState,
    db: &Database,
    path_key: String,
) -> WorktreeRemovalStatus {
    let affected = match db.pending_worktree_removal_project_ids(&path_key).await {
        Ok(ids) => ids,
        Err(error) => {
            return WorktreeRemovalStatus::CleanupPending {
                error: format!("Worktree 已删除，清理关联项目失败。可重试清理或重启应用：{error}"),
            };
        }
    };
    let affected_refs: Vec<_> = affected.iter().map(String::as_str).collect();
    if let Err(error) = super::project::remove_project_sessions(runtime, db, &affected_refs).await {
        return WorktreeRemovalStatus::CleanupPending {
            error: format!("Worktree 已删除，停止关联终端失败。可重试清理或重启应用：{error}"),
        };
    }
    for id in &affected_refs {
        runtime.files.remove(id);
    }
    match db.finish_worktree_removals(&[path_key]).await {
        Ok(()) => WorktreeRemovalStatus::Complete,
        Err(error) => WorktreeRemovalStatus::CleanupPending {
            error: format!("Worktree 已删除，清理关联项目失败。可重试清理或重启应用：{error}"),
        },
    }
}

async fn restore_watchers(
    runtime: &AppState,
    watches: Vec<orbyte_files::watcher::DetachedWatch>,
) {
    if watches.is_empty() {
        return;
    }
    let files = runtime.files.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        for watch in watches {
            files.restore(watch);
        }
    })
    .await;
}

fn directory_remaining(path: &str) -> WorktreeRemovalStatus {
    WorktreeRemovalStatus::CleanupPending {
        error: format!(
            "Git 已注销 Worktree，但目录仍有残留。请先检查并移走或删除该目录，再重试清理：{path}"
        ),
    }
}

#[tauri::command]
pub async fn git_worktree_remove(
    storage: State<'_, StorageState>,
    runtime: State<'_, AppState>,
    project_id: String,
    path: String,
    force: bool,
    cleanup_only: bool,
    expected_identity: Option<String>,
) -> Result<WorktreeRemovalStatus, String> {
    let _writes = runtime.file_writes.write().await;
    let _guard = runtime.terminal_lifecycle.lock().await;
    if runtime
        .close_started
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Err("应用正在退出".into());
    }
    let db = storage.database()?;
    let path_key = normalize_path_key(&path);
    if let Some(pending) = db
        .pending_worktree_removals()
        .await?
        .into_iter()
        .find(|removal| removal.path_key == path_key)
    {
        let target_path = pending.target_path.clone();
        return Ok(match verify_worktree_removal(pending).await {
            Ok(WorktreeRemovalState::Removed) => {
                finish_worktree_removal(&runtime, db, path_key).await
            }
            Ok(WorktreeRemovalState::DirectoryRemaining) => directory_remaining(&target_path),
            Ok(WorktreeRemovalState::Registered) => {
                // Require a fresh selection before Git can touch the path again.
                db.cancel_worktree_removal(&path_key).await?;
                WorktreeRemovalStatus::TargetChanged
            }
            Err(error) => WorktreeRemovalStatus::CleanupPending {
                error: format!("无法确认 Worktree 删除结果，可重试清理：{error}"),
            },
        });
    }
    if cleanup_only {
        return Ok(WorktreeRemovalStatus::Complete);
    }
    let expected_identity = expected_identity.ok_or("请刷新并重新选择需要删除的 Worktree")?;

    let projects = db.list_projects().await?;
    let source = projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目已不存在")?;
    let root = PathBuf::from(&source.path);
    let target = PathBuf::from(&path);
    let Some(resolved) = tauri::async_runtime::spawn_blocking(move || {
        orbyte_git::check_worktree_remove(&root, &target, force, Some(&expected_identity))
    })
    .await
    .map_err(|e| e.to_string())??
    else {
        return Ok(WorktreeRemovalStatus::TargetChanged);
    };

    let target_path = resolved.target_path.to_string_lossy().into_owned();
    let removal = WorktreeRemoval {
        path_key: normalize_path_key(&target_path),
        main_path: resolved.main_path.to_string_lossy().into_owned(),
        target_path,
    };
    let affected: BTreeMap<_, _> = projects
        .iter()
        .filter(|p| path_within_dir(&p.path, &removal.target_path))
        .map(|p| (p.id.as_str(), p.path.as_str()))
        .collect();
    let affected_ids: Vec<_> = affected.keys().copied().collect();
    // Record the confirmed targets before invoking Git so cleanup can resume after a failed commit.
    db.record_worktree_removal(&removal, &affected).await?;
    if let Err(error) = super::project::remove_project_sessions(&runtime, db, &affected_ids).await {
        db.cancel_worktree_removal(&removal.path_key).await?;
        return Err(error);
    }

    // Detach watchers before invoking Git so watched subdirectories do not hold directory handles on Windows.
    let detached_watches: Vec<_> = affected_ids
        .iter()
        .filter_map(|id| runtime.files.detach(id))
        .collect();

    let path_key = removal.path_key.clone();
    let target_path = removal.target_path.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || orbyte_git::worktree_remove(&resolved, force))
            .await
            .unwrap_or_else(|e| Err(e.to_string()));
    let state = match result {
        Ok(true) => WorktreeRemovalState::Removed,
        Ok(false) => {
            restore_watchers(&runtime, detached_watches).await;
            db.cancel_worktree_removal(&path_key).await?;
            return Ok(WorktreeRemovalStatus::TargetChanged);
        }
        Err(error) => match verify_worktree_removal(removal).await {
            Ok(WorktreeRemovalState::Registered) => {
                restore_watchers(&runtime, detached_watches).await;
                db.cancel_worktree_removal(&path_key).await?;
                return Err(error);
            }
            Ok(state) => state,
            Err(verification) => {
                return Ok(WorktreeRemovalStatus::CleanupPending {
                    error: format!(
                        "{error}；无法确认 Worktree 删除结果，可重试清理：{verification}"
                    ),
                })
            }
        },
    };
    if matches!(state, WorktreeRemovalState::DirectoryRemaining) {
        return Ok(directory_remaining(&target_path));
    }
    Ok(finish_worktree_removal(&runtime, db, path_key).await)
}
