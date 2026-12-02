# CV Rewrite

Situs https://login.cvrewrite.my.id (vanilla JS + Supabase), di-host di Cloudflare Pages.

- `index.html` aplikasi utama, `config.js` konfigurasi publik (anon key saja, JANGAN taruh service role key atau kunci AI).
- `lp/` landing page, `linkedin/` halaman Rewrite LinkedIn.
- Backend (edge function `api`, `track`) ada di Supabase, tidak di repo ini.
