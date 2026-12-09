//! Git worktree command integration tests with real repositories and SQLite.
//! Author: jaswtao · Date: 2026-12-07
#![cfg(windows)]
#[allow(dead_code)]
#[path = "../src/commands/mod.rs"]
mod commands;
#[allow(dead_code)]
#[path = "../src/state.rs"]
mod state;

use commands::{git::*, project::StorageState};
use std::{
    collections::BTreeMap,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{
    test::{mock_builder, mock_context, noop_assets},
    Manager,
};
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

struct TempDir(PathBuf);
impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run_git(dir: &Path, args: &[&str]) {
    let git = orbyte_git::find_git().expect("git executable required");
    let output = Command::new(git)
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
async fn git_worktree_remove_guards_files_and_recovers_project_cleanup() {
    if orbyte_git::find_git().is_none() {
        return;
    }
    let temp = TempDir::new("orbyte-command-git");
    let repo = temp.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    run_git(&repo, &["init", "-b", "main"]);
    std::fs::write(repo.join("README.md"), "hello").unwrap();
    std::fs::write(repo.join(".gitignore"), ".env\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "initial",
        ],
    );

    let db = orbyte_storage::Database::open(Path::new(":memory:"))
        .await
        .unwrap();
    let main_path = orbyte_platform::path::normalize_project_path(&repo.to_string_lossy()).unwrap();
    let main_id = db
        .create_project(orbyte_core::ProjectInput {
            name: "Main".into(),
            path: main_path.clone(),
            group_id: None,
            favorite: false,
        })
        .await
        .unwrap();

    let runtime = state::AppState::new();
    let integration_dir = temp.0.join("shell-integration");
    orbyte_platform::shell_integration::install(&integration_dir).unwrap();
    runtime.integration_dir.set(integration_dir).unwrap();
    let app = mock_builder()
        .manage(runtime)
        .manage(StorageState(Ok(db)))
        .build(mock_context(noop_assets()))
        .unwrap();

    // Create a linked worktree and register it as a project.
    let feature_dir = temp.0.join("repo-feature");
    let feature_id = git_worktree_add(
        app.state(),
        app.state(),
        main_id.clone(),
        feature_dir.to_string_lossy().into_owned(),
        "feature".into(),
        true,
    )
    .await
    .unwrap();

    let listed = git_worktree_list(app.state(), main_id.clone())
        .await
        .unwrap()
        .worktrees;
    assert_eq!(listed.len(), 2);
    assert!(listed[0].is_main);
    assert_eq!(listed[1].project_id.as_deref(), Some(feature_id.as_str()));
    let feature_identity = listed[1].worktree.removal_identity.clone();
    assert!(feature_identity.is_some());

    // Main worktree must never be removable.
    assert!(git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        main_path.clone(),
        true,
        false,
        feature_identity.clone(),
    )
    .await
    .is_err());

    // Dirty worktree is rejected when force is false and keeps its project entry intact.
    std::fs::write(feature_dir.join("dirty.txt"), "unsaved").unwrap();
    assert!(git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        feature_dir.to_string_lossy().into_owned(),
        false,
        false,
        feature_identity.clone(),
    )
    .await
    .is_err());
    assert!(feature_dir.exists());
    let storage = app.state::<StorageState>();
    let db = storage.0.as_ref().unwrap();
    assert!(db
        .list_projects()
        .await
        .unwrap()
        .iter()
        .any(|p| p.id == feature_id));

    // Ignored files also require force. A lock rejects even a forced removal.
    std::fs::remove_file(feature_dir.join("dirty.txt")).unwrap();
    let ignored = feature_dir.join(".env");
    std::fs::write(&ignored, "local-only").unwrap();
    let feature_path = feature_dir.to_string_lossy().into_owned();
    let rejected = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        feature_path.clone(),
        false,
        false,
        feature_identity.clone(),
    )
    .await
    .unwrap_err();
    assert!(rejected.contains("被忽略"));
    assert!(ignored.exists());
    let feature = db
        .list_projects()
        .await
        .unwrap()
        .into_iter()
        .find(|project| project.id == feature_id)
        .unwrap();
    let terminal = commands::terminal::create_terminal(
        app.state(),
        app.state(),
        feature_id.clone(),
        feature.workspace_id,
        "cmd".into(),
        None,
        None,
        120,
        30,
        tauri::ipc::Channel::new(|_| Ok(())),
    )
    .await
    .unwrap();
    run_git(&repo, &["worktree", "lock", &feature_path]);
    let worktree_locked = git_worktree_list(app.state(), main_id.clone())
        .await
        .unwrap();
    assert!(worktree_locked.worktrees[1].worktree.locked);
    let rejected = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        feature_path.clone(),
        true,
        false,
        feature_identity.clone(),
    )
    .await
    .unwrap_err();
    assert!(rejected.contains("已被锁定"));
    assert!(ignored.exists());
    assert!(app
        .state::<state::AppState>()
        .terminals
        .list()
        .iter()
        .any(|session| session.terminal_id == terminal.terminal_id));
    assert!(db.pending_worktree_removals().await.unwrap().is_empty());
    run_git(&repo, &["worktree", "unlock", &feature_path]);

    // Active file watchers on the worktree root and nested subdirectory projects must not block Windows removal.
    let nested_dir = feature_dir.join("packages").join("app");
    std::fs::create_dir_all(&nested_dir).unwrap();
    let nested_path =
        orbyte_platform::path::normalize_project_path(&nested_dir.to_string_lossy()).unwrap();
    let nested_id = db
        .create_project(orbyte_core::ProjectInput {
            name: "Nested".into(),
            path: nested_path,
            group_id: None,
            favorite: false,
        })
        .await
        .unwrap();
    app.state::<state::AppState>()
        .files
        .watch(&feature_id, &feature_dir, |_| {})
        .unwrap();
    app.state::<state::AppState>()
        .files
        .watch(&nested_id, &nested_dir, |_| {})
        .unwrap();
    db.set_setting(
        "active_project_id",
        serde_json::Value::String(feature_id.clone()),
    )
    .await
    .unwrap();
    git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        feature_dir.to_string_lossy().into_owned(),
        true,
        false,
        feature_identity,
    )
    .await
    .unwrap();
    assert!(!feature_dir.exists());
    assert!(app.state::<state::AppState>().terminals.list().is_empty());
    let projects = db.list_projects().await.unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].id, main_id);
    assert_eq!(
        db.get_settings()
            .await
            .unwrap()
            .get("active_project_id")
            .and_then(|v| v.as_str()),
        Some(main_id.as_str())
    );

    // Create another worktree and remove it using its own project_id as the caller.
    let self_dir = temp.0.join("repo-self");
    let self_id = git_worktree_add(
        app.state(),
        app.state(),
        main_id.clone(),
        self_dir.to_string_lossy().into_owned(),
        "self-branch".into(),
        true,
    )
    .await
    .unwrap();
    let self_identity = git_worktree_list(app.state(), self_id.clone())
        .await
        .unwrap()
        .worktrees
        .remove(1)
        .worktree
        .removal_identity;
    git_worktree_remove(
        app.state(),
        app.state(),
        self_id.clone(),
        self_dir.to_string_lossy().into_owned(),
        false,
        false,
        self_identity,
    )
    .await
    .unwrap();
    assert!(!self_dir.exists());
    assert_eq!(
        git_worktree_list(app.state(), main_id.clone())
            .await
            .unwrap()
            .worktrees
            .len(),
        1
    );
    assert_eq!(db.list_projects().await.unwrap().len(), 1);

    // Simulate an interruption after Git succeeded but before the project transaction.
    let retry_id = git_worktree_add(
        app.state(),
        app.state(),
        main_id.clone(),
        self_dir.to_string_lossy().into_owned(),
        "self-branch".into(),
        false,
    )
    .await
    .unwrap();
    let target = git_worktree_list(app.state(), retry_id.clone())
        .await
        .unwrap()
        .worktrees
        .remove(1);
    let retry_path = db
        .list_projects()
        .await
        .unwrap()
        .into_iter()
        .find(|project| project.id == retry_id)
        .unwrap()
        .path;
    let pending = orbyte_storage::WorktreeRemoval {
        path_key: target.worktree.path.to_ascii_lowercase(),
        main_path,
        target_path: target.worktree.path.clone(),
    };
    // Startup recovery clears stale pending records when the worktree is still registered.
    db.record_worktree_removal(
        &pending,
        &BTreeMap::from([(retry_id.as_str(), retry_path.as_str())]),
    )
    .await
    .unwrap();
    recover_worktree_removals(db).await.unwrap();
    assert_eq!(db.list_projects().await.unwrap().len(), 2);
    assert!(db.pending_worktree_removals().await.unwrap().is_empty());

    // Simulate an interruption after Git succeeded, with a terminal and watcher still active when cleanup retries.
    struct NullSink;
    impl orbyte_terminal::FrameSink for NullSink {
        fn send(&self, _: Vec<u8>) -> bool {
            true
        }
    }
    let retry_project = db
        .list_projects()
        .await
        .unwrap()
        .into_iter()
        .find(|project| project.id == retry_id)
        .unwrap();
    let pending_config = db
        .create_terminal_config_with_preset(
            &retry_id,
            &retry_project.workspace_id,
            "cmd",
            "cmd",
            "",
            None,
        )
        .await
        .unwrap();
    let cmd_program = app
        .state::<state::AppState>()
        .shells
        .get(orbyte_platform::shell::ShellType::Cmd)
        .unwrap()
        .program
        .clone()
        .unwrap();
    let pending_terminal_id = app
        .state::<state::AppState>()
        .terminals
        .spawn(
            &orbyte_terminal::SpawnRequest {
                program: cmd_program,
                args: Vec::new(),
                env: Vec::new(),
                cwd: temp.0.clone(),
                size: orbyte_terminal::TerminalSize {
                    cols: 120,
                    rows: 30,
                },
                config_id: Some(pending_config.id),
            },
            std::sync::Arc::new(NullSink),
        )
        .unwrap();
    app.state::<state::AppState>()
        .files
        .watch(&retry_id, &temp.0, |_| {})
        .unwrap();
    db.record_worktree_removal(
        &pending,
        &BTreeMap::from([(retry_id.as_str(), retry_path.as_str())]),
    )
    .await
    .unwrap();
    run_git(&repo, &["worktree", "remove", &retry_path]);
    let cleanup = git_worktree_remove(
        app.state(),
        app.state(),
        retry_id.clone(),
        target.worktree.path,
        false,
        true,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(cleanup, WorktreeRemovalStatus::Complete));
    assert!(!app
        .state::<state::AppState>()
        .terminals
        .list()
        .iter()
        .any(|session| session.terminal_id == pending_terminal_id));
    assert!(app.state::<state::AppState>().files.detach(&retry_id).is_none());
    assert!(db.pending_worktree_removals().await.unwrap().is_empty());
    assert_eq!(db.list_projects().await.unwrap().len(), 1);

    let replaced_id = git_worktree_add(
        app.state(),
        app.state(),
        main_id.clone(),
        retry_path.clone(),
        "self-branch".into(),
        false,
    )
    .await
    .unwrap();
    let replaced_identity = git_worktree_list(app.state(), replaced_id.clone())
        .await
        .unwrap()
        .worktrees
        .remove(1)
        .worktree
        .removal_identity;
    db.record_worktree_removal(
        &pending,
        &BTreeMap::from([(replaced_id.as_str(), retry_path.as_str())]),
    )
    .await
    .unwrap();
    run_git(&repo, &["worktree", "remove", &retry_path]);
    run_git(
        &repo,
        &["worktree", "add", "-b", "replacement", &retry_path],
    );
    let replacement_file = self_dir.join(".env");
    std::fs::write(&replacement_file, "replacement-only data").unwrap();

    // An old cleanup request cannot run Git removal even if the caller sends force.
    let cleanup = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        pending.target_path.clone(),
        true,
        true,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(cleanup, WorktreeRemovalStatus::TargetChanged));
    let retried = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        pending.target_path.clone(),
        true,
        true,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(retried, WorktreeRemovalStatus::Complete));
    let stale = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        pending.target_path,
        true,
        false,
        replaced_identity,
    )
    .await
    .unwrap();
    assert!(matches!(stale, WorktreeRemovalStatus::TargetChanged));
    assert_eq!(
        std::fs::read_to_string(replacement_file).unwrap(),
        "replacement-only data"
    );
    assert_eq!(db.list_projects().await.unwrap().len(), 2);
    let trees = git_worktree_list(app.state(), main_id.clone())
        .await
        .unwrap()
        .worktrees;
    assert_eq!(trees[1].worktree.branch.as_deref(), Some("replacement"));

    // Git can unregister a worktree while Windows preserves a locked file.
    let locked_file_path = self_dir.join("README.md");
    let locked_file = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&locked_file_path)
        .unwrap();
    let removal = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        retry_path.clone(),
        true,
        false,
        trees[1].worktree.removal_identity.clone(),
    )
    .await
    .unwrap();
    assert!(matches!(
        removal,
        WorktreeRemovalStatus::CleanupPending { .. }
    ));
    assert!(locked_file_path.exists());
    assert_eq!(db.pending_worktree_removals().await.unwrap().len(), 1);
    recover_worktree_removals(db).await.unwrap();
    assert_eq!(db.list_projects().await.unwrap().len(), 2);
    let reopened = git_worktree_list(app.state(), main_id.clone())
        .await
        .unwrap();
    assert_eq!(reopened.worktrees.len(), 1);
    assert!(orbyte_git::same_worktree_path(
        Path::new(&reopened.pending_removal_paths[0]),
        &self_dir
    ));
    let from_removed_project = git_worktree_list(app.state(), replaced_id).await.unwrap();
    assert!(from_removed_project.repository_error.is_some());
    assert_eq!(
        from_removed_project.pending_removal_paths,
        reopened.pending_removal_paths
    );
    let retry = git_worktree_remove(
        app.state(),
        app.state(),
        main_id.clone(),
        retry_path.clone(),
        false,
        true,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(
        retry,
        WorktreeRemovalStatus::CleanupPending { .. }
    ));
    drop(locked_file);
    std::fs::remove_file(&locked_file_path).unwrap();
    std::fs::remove_dir(&self_dir).unwrap();
    let retry = git_worktree_remove(
        app.state(),
        app.state(),
        main_id,
        retry_path,
        false,
        true,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(retry, WorktreeRemovalStatus::Complete));
    assert_eq!(db.list_projects().await.unwrap().len(), 1);
    assert!(db.pending_worktree_removals().await.unwrap().is_empty());
}
