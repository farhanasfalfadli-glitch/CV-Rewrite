-- Langkah form daftar dicatat sebagai kejadian terpisah di visits (page = 'app').
alter table public.visits drop constraint visits_event_check;
alter table public.visits add constraint visits_event_check check (event = any (array['view','cta','reg_open','reg_type','reg_err','reg_ok']));
