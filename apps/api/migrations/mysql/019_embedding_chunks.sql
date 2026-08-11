-- Chunked embeddings: one row per PASSAGE, not one per document (MySQL).
-- See the Postgres copy of this migration for the full rationale: the old index embedded only
-- `title || left(body, 1500)` per lesson, leaving 85.9% of the library's prose unsearchable.
--
-- MySQL has no `add column if not exists`, so these two statements are expected to fail with
-- ER_DUP_FIELDNAME (1060) on a database that already has the columns; migrate() treats that code
-- as idempotent and continues.
alter table embeddings add column doc_id    varchar(191) null;
alter table embeddings add column chunk_idx int not null default 0;

update embeddings set doc_id = source_id where doc_id is null;

create index idx_embeddings_doc on embeddings (source_type, doc_id);

delete from embeddings where source_type = 'lesson' and source_id not like '%#%';
