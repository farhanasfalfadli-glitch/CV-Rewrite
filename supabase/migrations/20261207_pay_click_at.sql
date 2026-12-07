-- E2: waktu terakhir pelanggan menekan tombol bayar CV (Lynk). Dipakai tahap follow-up "klik_bayar".
-- Jalankan SEBELUM fungsi api versi baru ter-deploy.
alter table public.accounts add column if not exists pay_click_at timestamptz;
