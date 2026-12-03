-- Migration 0016: how a template version was sealed.
--
-- reviewed: certified and approved by the owner (TP-3). fast: sealed by Fast Mode, which runs the blocking lint
-- without screenshots or a separate approval. A fast version serves Fast Mode brands only. The value is written
-- with the insert: a sealed row is immutable (trigger template_versions_sealed_immutable in 0001).

ALTER TABLE template_versions ADD COLUMN seal_mode TEXT NOT NULL DEFAULT 'reviewed'
  CHECK (seal_mode IN ('reviewed', 'fast'));
