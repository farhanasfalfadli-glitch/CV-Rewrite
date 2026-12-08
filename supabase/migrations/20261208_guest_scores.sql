-- Skor CV tanpa daftar: satu baris per HP (kode perangkat acak). Isi CV tidak disimpan.
create table if not exists public.guest_scores (
  dev text primary key check (char_length(dev) between 8 and 40),
  created_at timestamptz not null default now(),
  account_id uuid references public.accounts(id) on delete set null
);
create index if not exists guest_scores_created_at_idx on public.guest_scores (created_at);
alter table public.guest_scores enable row level security;
