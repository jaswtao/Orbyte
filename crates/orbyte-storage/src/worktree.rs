//! Pending project cleanup after Git removes a worktree.
//! Author: jaswtao · Date: 2026-12-07

use super::{db_error, Database, Result};
use std::collections::BTreeMap;

#[derive(sqlx::FromRow)]
pub struct WorktreeRemoval {
    pub path_key: String,
    pub main_path: String,
    pub target_path: String,
}

impl Database {
    pub async fn record_worktree_removal(
        &self,
        removal: &WorktreeRemoval,
        project_paths: &BTreeMap<&str, &str>,
    ) -> Result<()> {
        let projects = serde_json::to_string(project_paths).map_err(|e| e.to_string())?;
        sqlx::query(
            "INSERT INTO t_worktree_removal(path_key, main_path, target_path, project_paths)
             VALUES (?, ?, ?, ?) ON CONFLICT(path_key) DO UPDATE SET
             main_path = excluded.main_path, target_path = excluded.target_path,
             project_paths = excluded.project_paths",
        )
        .bind(&removal.path_key)
        .bind(&removal.main_path)
        .bind(&removal.target_path)
        .bind(projects)
        .execute(&self.pool)
        .await
        .map_err(db_error)?;
        Ok(())
    }

    pub async fn pending_worktree_removals(&self) -> Result<Vec<WorktreeRemoval>> {
        sqlx::query_as("SELECT path_key, main_path, target_path FROM t_worktree_removal")
            .fetch_all(&self.pool)
            .await
            .map_err(db_error)
    }

    pub async fn pending_worktree_removal_project_ids(&self, path_key: &str) -> Result<Vec<String>> {
        sqlx::query_scalar(
            "SELECT p.id FROM t_worktree_removal r, json_each(r.project_paths) saved
             JOIN t_project p ON p.id = saved.key AND p.path = saved.value
             WHERE r.path_key = ?",
        )
        .bind(path_key)
        .fetch_all(&self.pool)
        .await
        .map_err(db_error)
    }

    pub async fn cancel_worktree_removal(&self, path_key: &str) -> Result<()> {
        sqlx::query("DELETE FROM t_worktree_removal WHERE path_key = ?")
            .bind(path_key)
            .execute(&self.pool)
            .await
            .map_err(db_error)?;
        Ok(())
    }

    pub async fn finish_worktree_removals(&self, path_keys: &[String]) -> Result<()> {
        if path_keys.is_empty() {
            return Ok(());
        }
        let keys = serde_json::to_string(path_keys).map_err(|e| e.to_string())?;
        let mut tx = self.pool.begin().await.map_err(db_error)?;
        // Match both ID and path so recovery preserves projects moved after the Git operation.
        let deleted: Vec<String> = sqlx::query_scalar(
            "DELETE FROM t_project WHERE id IN (
                SELECT p.id FROM t_worktree_removal r, json_each(r.project_paths) saved
                JOIN t_project p ON p.id = saved.key AND p.path = saved.value
                WHERE r.path_key IN (SELECT value FROM json_each(?))
             ) RETURNING id",
        )
        .bind(&keys)
        .fetch_all(&mut *tx)
        .await
        .map_err(db_error)?;
        let deleted = serde_json::to_string(&deleted).map_err(|e| e.to_string())?;
        sqlx::query(
            "DELETE FROM t_app_setting WHERE key = 'active_project_id'
             AND json_extract(value_json, '$') IN (SELECT value FROM json_each(?))",
        )
        .bind(deleted)
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
        sqlx::query(
            "DELETE FROM t_worktree_removal WHERE path_key IN (SELECT value FROM json_each(?))",
        )
        .bind(keys)
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
        tx.commit().await.map_err(db_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use orbyte_core::ProjectInput;
    use serde_json::json;
    use std::path::Path;

    #[tokio::test]
    async fn worktree_cleanup_rolls_back_and_retries_as_a_batch() {
        let db = Database::open(Path::new(":memory:")).await.unwrap();
        let root = "C:/worktree";
        let nested = "C:/worktree/nested";
        let root_id = db
            .create_project(ProjectInput {
                name: "Root".into(),
                path: root.into(),
                group_id: None,
                favorite: false,
            })
            .await
            .unwrap();
        let nested_id = db
            .create_project(ProjectInput {
                name: "Nested".into(),
                path: nested.into(),
                group_id: None,
                favorite: false,
            })
            .await
            .unwrap();
        db.set_setting("active_project_id", json!(root_id))
            .await
            .unwrap();
        db.put_editor_draft(&crate::EditorDraft {
            project_id: root_id.clone(),
            path: "README.md".into(),
            project_path: root.into(),
            content: "unsaved".into(),
            baseline: "disk-version".into(),
            encoding: "utf-8".into(),
            bom: false,
            line_ending: "LF".into(),
            revision: "one".into(),
            updated_at: String::new(),
        })
        .await
        .unwrap();
        db.record_worktree_removal(
            &WorktreeRemoval {
                path_key: root.into(),
                main_path: "C:/main".into(),
                target_path: root.into(),
            },
            &BTreeMap::from([(root_id.as_str(), root), (nested_id.as_str(), nested)]),
        )
        .await
        .unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_cleanup BEFORE DELETE ON t_worktree_removal
             BEGIN SELECT RAISE(ABORT, 'simulated cleanup failure'); END",
        )
        .execute(&db.pool)
        .await
        .unwrap();

        let keys = [root.to_owned()];
        assert!(db.finish_worktree_removals(&keys).await.is_err());
        assert_eq!(db.list_projects().await.unwrap().len(), 2);
        assert_eq!(db.list_editor_drafts().await.unwrap().len(), 1);
        assert_eq!(db.pending_worktree_removals().await.unwrap().len(), 1);
        assert_eq!(
            db.get_settings().await.unwrap()["active_project_id"],
            json!(root_id)
        );

        sqlx::query("DROP TRIGGER fail_cleanup")
            .execute(&db.pool)
            .await
            .unwrap();
        db.finish_worktree_removals(&keys).await.unwrap();
        db.finish_worktree_removals(&keys).await.unwrap();
        assert!(db.list_projects().await.unwrap().is_empty());
        assert!(db.list_editor_drafts().await.unwrap().is_empty());
        assert!(db.pending_worktree_removals().await.unwrap().is_empty());
        assert!(db.get_settings().await.unwrap()["active_project_id"].is_null());
    }
}
