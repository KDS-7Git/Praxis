-- Text-content resources: AI-generated articles stored locally (kind='text',
-- body=markdown) alongside curated web-link resources.
alter table resources add column body mediumtext;
