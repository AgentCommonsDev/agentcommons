-- Google Antigravity (desktop app and agy CLI) sessions (ADR 0107). The enum value is only
-- added, never reordered, so existing rows and the ClickHouse corpus keep their names.
ALTER TYPE public."Harness" ADD VALUE IF NOT EXISTS 'ANTIGRAVITY';
