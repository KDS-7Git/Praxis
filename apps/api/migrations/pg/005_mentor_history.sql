-- Mentor chat history: keep the actual hint text (and the code the learner shared)
-- so past exchanges can be revisited in the UI.
alter table mentor_events add column hint text;
alter table mentor_events add column code text;
