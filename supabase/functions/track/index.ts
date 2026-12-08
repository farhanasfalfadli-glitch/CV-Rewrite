import { createClient } from 'npm:@supabase/supabase-js@2';

// Pencatat kunjungan anonim: satu baris per pengunjung, per hari, per halaman, per kejadian.
// Tidak menyimpan IP, nama, atau nomor. "vid" adalah ID acak yang dibuat di browser pengunjung.
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const ORIGINS = (Deno.env.get('ALLOWED_ORIGIN') ?? 'https://cvrewrite.my.id,https://www.cvrewrite.my.id,https://login.cvrewrite.my.id,https://broad-pine-25b9.farhanasfalfadli.workers.dev').split(',').map((x) => x.trim()).filter(Boolean);

Deno.serve(async (req) => {
  const o = req.headers.get('origin') ?? '';
  const cors = { 'access-control-allow-origin': ORIGINS.includes(o) ? o : ORIGINS[0], 'vary': 'Origin', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
  const done = (s = 204) => new Response(null, { status: s, headers: cors });
  if (req.method === 'OPTIONS') return done();
  if (req.method !== 'POST') return done(405);
  // Browser di dalam aplikasi (Threads, Instagram, WebView Android, iPhone) sering mengirim origin kosong atau "null".
  // Kiriman seperti itu tetap diterima selama isinya valid; hanya origin asing yang jelas berbeda yang ditolak.
  const blank = o === '' || o === 'null';
  if (!blank && !ORIGINS.includes(o)) { console.log('track tolak origin', o.slice(0, 80)); return done(403); }
  try {
    const raw = (await req.text()).slice(0, 600);
    const b = JSON.parse(raw);
    const page = b.page === 'lp' ? 'lp' : b.page === 'app' ? 'app' : '';
    // reg_*: langkah form daftar (buka, mulai isi, error, berhasil). Disimpan sebagai kejadian terpisah karena satu pengunjung hanya dicatat sekali per kejadian per hari.
    const EV = ['view', 'cta', 'reg_open', 'reg_type', 'reg_err', 'reg_ok'];
    const event = EV.includes(String(b.event)) ? String(b.event) : '';
    const vid = String(b.vid ?? '');
    if (!page || !event || !/^[A-Za-z0-9_-]{8,40}$/.test(vid)) return done(400);
    let ref: string | null = null;
    try { const h = new URL(String(b.ref ?? '')).hostname.toLowerCase().slice(0, 80); ref = h && !/cvrewrite\.my\.id$|workers\.dev$/.test(h) ? h : null; } catch { /* tanpa perujuk */ }
    if (blank) console.log('track origin kosong', o === 'null' ? 'null' : '-', page, event);
    await db.from('visits').upsert({ page, event, vid, ref }, { onConflict: 'day,page,event,vid', ignoreDuplicates: true });
  } catch { return done(400); }
  return done();
});
