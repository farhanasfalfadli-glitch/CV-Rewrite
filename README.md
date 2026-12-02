# CV Rewrite

Situs https://login.cvrewrite.my.id (vanilla JS + Supabase), di-host di Cloudflare Pages.

- `index.html` aplikasi utama, `config.js` konfigurasi publik (anon key saja, JANGAN taruh service role key atau kunci AI).
- `lp/` landing page, `linkedin/` halaman Rewrite LinkedIn.
- Backend edge function ada di folder `supabase/functions`.

## Backend (Supabase Edge Functions)
- `supabase/functions/api` dan `supabase/functions/track` ter-deploy otomatis lewat `.github/workflows/deploy-supabase.yml` saat file di foldernya berubah (butuh secret `SUPABASE_ACCESS_TOKEN`). verify JWT selalu mati.
- `lynk-webhook` (pembayaran) belum dipindah ke repo; masih diubah lewat dashboard Supabase.
