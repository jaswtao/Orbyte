-- Author: jaswtao · Date: 2026-12-07
CREATE TABLE t_worktree_removal (
    path_key TEXT PRIMARY KEY NOT NULL,
    main_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    project_paths TEXT NOT NULL
);
