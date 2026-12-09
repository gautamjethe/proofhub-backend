-- Phase 1 schema. Compatible with MySQL 8 and MariaDB 10.4+.
-- Hierarchy: Platform Owner (users.role='owner', company_id NULL) -> companies -> users.

CREATE TABLE IF NOT EXISTS companies (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  name          VARCHAR(160) NOT NULL,
  admin_email   VARCHAR(190) NOT NULL,
  status        ENUM('active','suspended','archived') NOT NULL DEFAULT 'active',
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id                   CHAR(36)     NOT NULL PRIMARY KEY,
  company_id           CHAR(36)     NULL,
  full_name            VARCHAR(160) NOT NULL,
  email                VARCHAR(190) NOT NULL,
  password_hash        VARCHAR(100) NOT NULL,
  role                 ENUM('owner','admin','user') NOT NULL DEFAULT 'user',
  title                VARCHAR(120) NULL,
  phone                VARCHAR(40)  NULL,
  avatar_color         VARCHAR(16)  NULL,
  timezone             VARCHAR(64)  NOT NULL DEFAULT 'Asia/Kolkata',
  date_format          VARCHAR(16)  NOT NULL DEFAULT 'DD/MM/YYYY',
  theme                ENUM('light','dark','system') NOT NULL DEFAULT 'system',
  is_active            TINYINT(1)   NOT NULL DEFAULT 1,
  must_change_password TINYINT(1)   NOT NULL DEFAULT 0,
  last_seen_at         DATETIME     NULL,
  created_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_email (email),
  KEY ix_users_company (company_id),
  CONSTRAINT fk_users_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS projects (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  company_id        CHAR(36)     NOT NULL,
  title             VARCHAR(200) NOT NULL,
  description       TEXT         NULL,
  category          VARCHAR(80)  NOT NULL DEFAULT 'General',
  start_date        DATE         NULL,
  end_date          DATE         NULL,
  status            ENUM('active','on_hold','under_review','closed') NOT NULL DEFAULT 'active',
  manager_id        CHAR(36)     NULL,
  estimated_minutes INT          NOT NULL DEFAULT 0,
  color             VARCHAR(16)  NULL,
  created_by        CHAR(36)     NULL,
  archived_at       DATETIME     NULL,
  created_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_projects_company (company_id),
  CONSTRAINT fk_projects_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  CONSTRAINT fk_projects_manager FOREIGN KEY (manager_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_projects_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_members (
  project_id CHAR(36) NOT NULL,
  user_id    CHAR(36) NOT NULL,
  added_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, user_id),
  KEY ix_pm_user (user_id),
  CONSTRAINT fk_pm_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  CONSTRAINT fk_pm_user    FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_stars (
  user_id    CHAR(36) NOT NULL,
  project_id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, project_id),
  CONSTRAINT fk_ps_user    FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE,
  CONSTRAINT fk_ps_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_views (
  user_id    CHAR(36) NOT NULL,
  project_id CHAR(36) NOT NULL,
  viewed_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, project_id),
  CONSTRAINT fk_pv_user    FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE,
  CONSTRAINT fk_pv_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Workflow stages are defined per project (admins can rename / add / reorder).
CREATE TABLE IF NOT EXISTS stages (
  id         CHAR(36)    NOT NULL PRIMARY KEY,
  project_id CHAR(36)    NOT NULL,
  name       VARCHAR(60) NOT NULL,
  color      VARCHAR(16) NOT NULL DEFAULT '#64748b',
  position   INT         NOT NULL DEFAULT 0,
  is_done    TINYINT(1)  NOT NULL DEFAULT 0,
  KEY ix_stages_project (project_id),
  CONSTRAINT fk_stages_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tasklists (
  id         CHAR(36)     NOT NULL PRIMARY KEY,
  project_id CHAR(36)     NOT NULL,
  name       VARCHAR(160) NOT NULL,
  position   INT          NOT NULL DEFAULT 0,
  created_by CHAR(36)     NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_tasklists_project (project_id),
  CONSTRAINT fk_tasklists_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Subtasks are tasks with parent_id set.
CREATE TABLE IF NOT EXISTS tasks (
  id           CHAR(36)     NOT NULL PRIMARY KEY,
  project_id   CHAR(36)     NOT NULL,
  tasklist_id  CHAR(36)     NOT NULL,
  parent_id    CHAR(36)     NULL,
  title        VARCHAR(300) NOT NULL,
  description  TEXT         NULL,
  stage_id     CHAR(36)     NULL,
  progress     TINYINT UNSIGNED NOT NULL DEFAULT 0,
  start_date   DATE         NULL,
  due_date     DATE         NULL,
  labels       TEXT         NULL,
  estimated_minutes INT     NOT NULL DEFAULT 0,
  position     INT          NOT NULL DEFAULT 0,
  completed_at DATETIME     NULL,
  created_by   CHAR(36)     NULL,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_tasks_project (project_id),
  KEY ix_tasks_list (tasklist_id),
  KEY ix_tasks_parent (parent_id),
  KEY ix_tasks_due (due_date),
  CONSTRAINT fk_tasks_project  FOREIGN KEY (project_id)  REFERENCES projects(id)  ON DELETE CASCADE,
  CONSTRAINT fk_tasks_list     FOREIGN KEY (tasklist_id) REFERENCES tasklists(id) ON DELETE CASCADE,
  CONSTRAINT fk_tasks_parent   FOREIGN KEY (parent_id)   REFERENCES tasks(id)     ON DELETE CASCADE,
  CONSTRAINT fk_tasks_stage    FOREIGN KEY (stage_id)    REFERENCES stages(id)    ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_assignees (
  task_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  PRIMARY KEY (task_id, user_id),
  KEY ix_ta_user (user_id),
  CONSTRAINT fk_ta_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  CONSTRAINT fk_ta_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_comments (
  id         CHAR(36) NOT NULL PRIMARY KEY,
  task_id    CHAR(36) NOT NULL,
  user_id    CHAR(36) NOT NULL,
  body       TEXT     NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_tc_task (task_id),
  CONSTRAINT fk_tc_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  CONSTRAINT fk_tc_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS time_logs (
  id               CHAR(36) NOT NULL PRIMARY KEY,
  company_id       CHAR(36) NOT NULL,
  project_id       CHAR(36) NOT NULL,
  task_id          CHAR(36) NULL,
  user_id          CHAR(36) NOT NULL,
  log_date         DATE     NOT NULL,
  duration_minutes INT      NOT NULL,
  description      TEXT     NULL,
  billing_status   ENUM('none','billable','non_billable','billed') NOT NULL DEFAULT 'none',
  synced_to_task   TINYINT(1) NOT NULL DEFAULT 0,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_tl_project_date (project_id, log_date),
  KEY ix_tl_user_date (user_id, log_date),
  KEY ix_tl_company_date (company_id, log_date),
  CONSTRAINT fk_tl_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  CONSTRAINT fk_tl_project FOREIGN KEY (project_id) REFERENCES projects(id)  ON DELETE CASCADE,
  CONSTRAINT fk_tl_task    FOREIGN KEY (task_id)    REFERENCES tasks(id)     ON DELETE SET NULL,
  CONSTRAINT fk_tl_user    FOREIGN KEY (user_id)    REFERENCES users(id)     ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS activity_logs (
  id          CHAR(36)     NOT NULL PRIMARY KEY,
  company_id  CHAR(36)     NULL,
  project_id  CHAR(36)     NULL,
  user_id     CHAR(36)     NULL,
  entity_type VARCHAR(40)  NOT NULL,
  entity_id   CHAR(36)     NULL,
  action      VARCHAR(60)  NOT NULL,
  summary     VARCHAR(300) NOT NULL,
  meta        TEXT         NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_al_project_created (project_id, created_at),
  KEY ix_al_user_created (user_id, created_at),
  KEY ix_al_company_created (company_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS announcements (
  id         CHAR(36)     NOT NULL PRIMARY KEY,
  company_id CHAR(36)     NOT NULL,
  user_id    CHAR(36)     NOT NULL,
  title      VARCHAR(200) NOT NULL,
  body       TEXT         NULL,
  pinned     TINYINT(1)   NOT NULL DEFAULT 0,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ann_company (company_id, created_at),
  CONSTRAINT fk_ann_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  CONSTRAINT fk_ann_user    FOREIGN KEY (user_id)    REFERENCES users(id)     ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stickies (
  id         CHAR(36)    NOT NULL PRIMARY KEY,
  user_id    CHAR(36)    NOT NULL,
  body       TEXT        NOT NULL,
  color      VARCHAR(16) NOT NULL DEFAULT 'yellow',
  created_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_st_user (user_id),
  CONSTRAINT fk_st_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
  id         CHAR(36)     NOT NULL PRIMARY KEY,
  user_id    CHAR(36)     NOT NULL,
  type       VARCHAR(40)  NOT NULL,
  title      VARCHAR(300) NOT NULL,
  link       VARCHAR(300) NULL,
  read_at    DATETIME     NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_nt_user (user_id, read_at, created_at),
  CONSTRAINT fk_nt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Chat: type 'saved' is the per-user Saved Messages thread.
CREATE TABLE IF NOT EXISTS chat_channels (
  id         CHAR(36)     NOT NULL PRIMARY KEY,
  company_id CHAR(36)     NULL,
  type       ENUM('direct','group','saved') NOT NULL,
  name       VARCHAR(120) NULL,
  direct_key VARCHAR(80)  NULL,
  created_by CHAR(36)     NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_message_at DATETIME NULL,
  UNIQUE KEY uq_cc_direct (direct_key),
  KEY ix_cc_company (company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_members (
  channel_id   CHAR(36) NOT NULL,
  user_id      CHAR(36) NOT NULL,
  last_read_at DATETIME NULL,
  PRIMARY KEY (channel_id, user_id),
  KEY ix_cm_user (user_id),
  CONSTRAINT fk_cm_channel FOREIGN KEY (channel_id) REFERENCES chat_channels(id) ON DELETE CASCADE,
  CONSTRAINT fk_cm_user    FOREIGN KEY (user_id)    REFERENCES users(id)         ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_messages (
  id          CHAR(36) NOT NULL PRIMARY KEY,
  channel_id  CHAR(36) NOT NULL,
  user_id     CHAR(36) NOT NULL,
  body        TEXT     NOT NULL,
  reply_to_id CHAR(36) NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  edited_at   DATETIME NULL,
  KEY ix_msg_channel (channel_id, created_at),
  CONSTRAINT fk_msg_channel FOREIGN KEY (channel_id) REFERENCES chat_channels(id) ON DELETE CASCADE,
  CONSTRAINT fk_msg_user    FOREIGN KEY (user_id)    REFERENCES users(id)         ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===================== Phase 1b: collaboration modules =====================

CREATE TABLE IF NOT EXISTS milestones (
  id           CHAR(36)     NOT NULL PRIMARY KEY,
  project_id   CHAR(36)     NOT NULL,
  title        VARCHAR(200) NOT NULL,
  description  TEXT         NULL,
  due_date     DATE         NOT NULL,
  completed_at DATETIME     NULL,
  created_by   CHAR(36)     NULL,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ms_project (project_id, due_date),
  CONSTRAINT fk_ms_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS events (
  id          CHAR(36)     NOT NULL PRIMARY KEY,
  project_id  CHAR(36)     NOT NULL,
  title       VARCHAR(200) NOT NULL,
  description TEXT         NULL,
  event_date  DATE         NOT NULL,
  start_time  TIME         NULL,
  end_time    TIME         NULL,
  created_by  CHAR(36)     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ev_project (project_id, event_date),
  CONSTRAINT fk_ev_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS discussions (
  id          CHAR(36)     NOT NULL PRIMARY KEY,
  project_id  CHAR(36)     NOT NULL,
  title       VARCHAR(200) NOT NULL,
  body        TEXT         NULL,
  pinned      TINYINT(1)   NOT NULL DEFAULT 0,
  created_by  CHAR(36)     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_reply_at DATETIME   NULL,
  KEY ix_disc_project (project_id),
  CONSTRAINT fk_disc_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS discussion_comments (
  id            CHAR(36) NOT NULL PRIMARY KEY,
  discussion_id CHAR(36) NOT NULL,
  user_id       CHAR(36) NOT NULL,
  body          TEXT     NOT NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_dc_disc (discussion_id, created_at),
  CONSTRAINT fk_dc_disc FOREIGN KEY (discussion_id) REFERENCES discussions(id) ON DELETE CASCADE,
  CONSTRAINT fk_dc_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notes (
  id         CHAR(36)     NOT NULL PRIMARY KEY,
  project_id CHAR(36)     NOT NULL,
  title      VARCHAR(200) NOT NULL,
  body       MEDIUMTEXT   NULL,
  created_by CHAR(36)     NULL,
  updated_by CHAR(36)     NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_notes_project (project_id),
  CONSTRAINT fk_notes_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Uploaded files. Either a project file (project_id) or a chat attachment (channel_id).
CREATE TABLE IF NOT EXISTS files (
  id            CHAR(36)     NOT NULL PRIMARY KEY,
  company_id    CHAR(36)     NULL,
  project_id    CHAR(36)     NULL,
  channel_id    CHAR(36)     NULL,
  message_id    CHAR(36)     NULL,
  folder        VARCHAR(120) NULL,
  original_name VARCHAR(255) NOT NULL,
  mime_type     VARCHAR(120) NOT NULL,
  size_bytes    BIGINT       NOT NULL,
  storage_key   VARCHAR(80)  NOT NULL,
  uploaded_by   CHAR(36)     NULL,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_files_project (project_id, created_at),
  KEY ix_files_message (message_id),
  CONSTRAINT fk_files_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  CONSTRAINT fk_files_channel FOREIGN KEY (channel_id) REFERENCES chat_channels(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_reactions (
  message_id CHAR(36)    NOT NULL,
  user_id    CHAR(36)    NOT NULL,
  emoji      VARCHAR(16) NOT NULL,
  created_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (message_id, user_id, emoji),
  CONSTRAINT fk_cr_msg  FOREIGN KEY (message_id) REFERENCES chat_messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_cr_user FOREIGN KEY (user_id)    REFERENCES users(id)         ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- People notified about a task without being assigned to it.
CREATE TABLE IF NOT EXISTS task_followers (
  task_id    CHAR(36) NOT NULL,
  user_id    CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (task_id, user_id),
  KEY ix_task_followers_user (user_id),
  CONSTRAINT fk_tf_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  CONSTRAINT fk_tf_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Personal reminders. Relative reminders (offset_days + remind_time, in the user's timezone)
-- follow the task's due date; remind_at is the computed UTC moment (NULL when the task has no due date).
CREATE TABLE IF NOT EXISTS task_reminders (
  id          CHAR(36)  NOT NULL PRIMARY KEY,
  task_id     CHAR(36)  NOT NULL,
  user_id     CHAR(36)  NOT NULL,
  offset_days SMALLINT  NULL,
  remind_time CHAR(5)   NULL,
  remind_at   DATETIME  NULL,
  sent_at     DATETIME  NULL,
  created_at  DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_reminders_due (sent_at, remind_at),
  KEY ix_reminders_task_user (task_id, user_id),
  CONSTRAINT fk_rem_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  CONSTRAINT fk_rem_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
