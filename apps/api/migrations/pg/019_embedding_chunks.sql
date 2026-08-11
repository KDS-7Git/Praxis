-- Chunked embeddings: one row per PASSAGE, not one per document (Postgres).
--
-- The old index stored a single vector per lesson built from `title || left(body, 1500)`, which
-- meant 14.1% of the library's prose (840k of 5.95M characters) was searchable at all. A question
-- whose answer lived past that cut-off could not be retrieved no matter how it was phrased, and
-- Ask the Library correctly reported that its passages did not contain the answer — while the
-- lesson that answered it sat in the same database, unindexed past its first two paragraphs.
--
-- source_id becomes "<doc>#<chunk>" so several chunks of one document coexist under the existing
-- (source_type, source_id) primary key. doc_id and chunk_idx are stored explicitly so retrieval
-- can group chunks back into documents (best chunk wins) without parsing the key.
alter table embeddings add column if not exists doc_id    varchar(191);
alter table embeddings add column if not exists chunk_idx int not null default 0;

-- Backfill the new columns for any pre-chunking row, so the grouping logic sees a consistent
-- shape during the re-embed rather than a mix of null and populated doc_ids.
update embeddings set doc_id = source_id where doc_id is null;

create index if not exists idx_embeddings_doc on embeddings (source_type, doc_id);

-- Every pre-chunking lesson row is a truncated document that the chunker will replace. Deleting
-- them here means the backfill's "not exists" guard re-embeds the whole library instead of
-- treating the stale truncated vector as already-done work. Resources and labs are short enough
-- that their single-row form is already complete, so they are left alone and not re-embedded.
delete from embeddings where source_type = 'lesson' and source_id not like '%#%';
