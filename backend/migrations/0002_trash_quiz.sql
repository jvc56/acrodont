-- Deleting a level (PLAN.md § Deleting a level): the trash_quiz operation,
-- recorded in sync_operations like every other. Additive, so a rolled-back
-- image runs on this schema (app.rs `migrator`); an older server rejects the
-- operation as `invalid`.
ALTER TYPE sync_op_type ADD VALUE IF NOT EXISTS 'trash_quiz';
