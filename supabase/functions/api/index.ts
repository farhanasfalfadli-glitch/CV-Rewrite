import { createClient } from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const AKEY = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
const PKEY = Deno.env.get('PECUT_API_KEY') ?? '';
const PBASE = (Deno.env.get('PECUT_BASE_URL') ?? 'https://api.pecutmarket.my.id/v1').replace(/\/+$/, '');
// Daftar model dicoba berurutan; bila satu gagal (404, 5xx, timeout, 429, hasil tidak terbaca) otomatis pindah ke berikutnya.
// Ganti urutan tanpa deploy ulang lewat secret PECUT_MODELS / PECUT_VISION_MODELS (dipisah koma).
// PECUT_MODEL / PECUT_VISION_MODEL lama tetap dipakai, tetapi sebagai cadangan terakhir.
const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
const uniq = (a: string[]) => [...new Set(a)];
const DEF_TEXT = ['kimi-k2.8', 'mimo-v2.6-pro', 'glm-5.3', 'deepseek-v4-pro'];
const DEF_VISION = ['kimi-k2.8', 'mimo-v2.6-pro', 'glm-5.3-flash', 'deepseek-v4.1-flash'];
const TEXT_MODELS = uniq([...(list(Deno.env.get('PECUT_MODELS') ?? '').length ? list(Deno.env.get('PECUT_MODELS')!) : DEF_TEXT), ...list(Deno.env.get('PECUT_MODEL') ?? '')]);
const VISION_MODELS = uniq([...(list(Deno.env.get('PECUT_VISION_MODELS') ?? '').length ? list(Deno.env.get('PECUT_VISION_MODELS')!) : DEF_VISION), ...list(Deno.env.get('PECUT_VISION_MODEL') ?? '')]);
const ERR_AI = 'CV kamu aman. Coba lagi sebentar, atau kirim CV lewat WhatsApp dan kami bantu langsung.';
const dead = new Map<string, number>(); // model yang baru saja 404: dilewati sementara agar tidak membuang waktu
const MODEL = Deno.env.get('ANTHROPIC_MODEL') ?? 'claude-sonnet-4-5';
const ORIGINS = (Deno.env.get('ALLOWED_ORIGIN') ?? 'https://cvrewrite.my.id,https://www.cvrewrite.my.id,https://login.cvrewrite.my.id,https://broad-pine-25b9.farhanasfalfadli.workers.dev').split(',').map((x) => x.trim()).filter(Boolean);
const MAX_USES = 30;      // batas panggilan AI (rewrite + regenerate) per kredit
const MAX_FREE_CALLS = 12; // batas analisis target + baca template untuk akun gratis
const GUEST_PER_HOUR = Number(Deno.env.get('GUEST_PER_HOUR') ?? '60'); // batas skor tanpa daftar per jam (semua pengunjung), pengaman biaya AI

const corsFor = (req: Request) => {
  const o = req.headers.get('origin') ?? '';
  return { 'access-control-allow-origin': ORIGINS.includes(o) ? o : ORIGINS[0], 'vary': 'Origin', 'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info', 'access-control-allow-methods': 'POST, OPTIONS' };
};
class E extends Error { constructor(public status: number, public code: string, m: string) { super(m); } }
const normWa = (v: unknown) => { let d = String(v ?? '').replace(/\D/g, ''); if (d.startsWith('0')) d = '62' + d.slice(1); else if (d.startsWith('8')) d = '62' + d; return d; };
const str = (v: unknown, max: number) => String(v ?? '').slice(0, max);
const jsonIn = (v: unknown, max = 70000) => { const s = JSON.stringify(v ?? {}); if (s.length > max) throw new E(413, 'too_large', 'Data CV terlalu besar.'); return s; };

Deno.serve(async (req) => {
  const cors = corsFor(req); // per permintaan, tanpa state global
  const J = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  try {
    const b = await req.json();
    if (b.action === 'register') return J(await register(b));
    // skor dulu, daftar belakangan: 1x per HP tanpa akun
    if (b.action === 'guest_analyze') return J({ result: await guestAnalyze(b) });
    const acc: any = await authed(req);
    // kode perangkat (sama dengan kode pengunjung di laporan traffic): jatah gratis berlaku per HP, bukan per nomor
    acc._dev = devOf(b);
    if (acc._dev && !acc.device && !acc.is_admin) { acc.device = acc._dev; await db.from('accounts').update({ device: acc._dev }).eq('id', acc.id); }
    // skor tamu di HP ini dihitung sebagai jatah analisis gratis akun yang masuk
    if (acc._dev && !acc.free_used && !acc.is_admin && await claimGuest(acc.id, acc._dev)) acc.free_used = true;
    switch (b.action) {
      case 'me': return J(await me(acc));
      case 'claim': return J(await claim(acc, str(b.ref_id, 120).trim()));
      case 'activate': return J(acc.is_admin ? await me(acc) : await activate(acc, b.product === 'linkedin' ? 'linkedin' : 'cv'));
      case 'change_password': return J(await changePassword(acc, str(b.pin, 72)));
      case 'admin_reset': return J(await adminReset(acc, b));
      case 'admin_users': return J(await adminUsers(acc));
      case 'admin_fu': return J(await adminFu(acc, b));
      case 'admin_fu_reply': return J(await adminFuReply(acc, b));
      case 'downloaded': if (!acc.is_admin) await db.from('credits').update({ status: 'downloaded', downloaded_at: new Date().toISOString(), ...dlPick(b) }).eq('account_id', acc.id).eq('product', b.product === 'linkedin' ? 'linkedin' : 'cv').eq('status', 'active'); return J(await me(acc));
      case 'ai': return J({ result: await ai(acc, b) });
      case 'trial_unlock': return J(await trialUnlock(acc));
      // E2: catat klik tombol bayar per akun, untuk antrean follow-up "klik bayar, belum lunas"
      case 'pay_click': if (!acc.is_admin) await db.from('accounts').update({ pay_click_at: new Date().toISOString() }).eq('id', acc.id); return J({ ok: true });
      default: throw new E(400, 'bad_action', 'Aksi tidak dikenal.');
    }
  } catch (e) {
    if (e instanceof E) return J({ code: e.code, error: e.message }, e.status);
    console.error(e); return J({ code: 'server', error: 'Terjadi kesalahan di server. Coba lagi.' }, 500);
  }
});

async function register(b: any) {
  const name = str(b.name, 80).trim(), wa = normWa(b.wa), pin = str(b.pin, 72);
  if (name.length < 2) throw new E(400, 'bad_name', 'Isi nama lengkap Anda.');
  if (wa.length < 10 || wa.length > 15) throw new E(400, 'bad_wa', 'Nomor WhatsApp tidak valid.');
  if (pin.length < 6) throw new E(400, 'bad_pin', 'Kata sandi minimal 6 karakter.');
  const { data: ex } = await db.from('accounts').select('id').eq('wa', wa).maybeSingle();
  if (ex) throw new E(409, 'exists', 'Nomor ini sudah terdaftar. Silakan masuk.');
  const { data, error } = await db.auth.admin.createUser({ email: `${wa}@cvrewrite.app`, password: pin, email_confirm: true });
  if (error || !data.user) throw new E(409, 'exists', 'Nomor ini sudah terdaftar. Silakan masuk.');
  const dev = devOf(b);
  const { error: e2 } = await db.from('accounts').insert({ id: data.user.id, name, wa, ...(dev ? { device: dev } : {}) });
  if (e2) { await db.auth.admin.deleteUser(data.user.id); throw new E(409, 'exists', 'Nomor ini sudah terdaftar. Silakan masuk.'); }
  if (dev) await claimGuest(data.user.id, dev);
  return { ok: true };
}

async function authed(req: Request) {
  const t = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data, error } = await db.auth.getUser(t);
  if (error || !data.user) throw new E(401, 'auth', 'Sesi berakhir. Silakan masuk lagi.');
  const { data: acc } = await db.from('accounts').select('*').eq('id', data.user.id).maybeSingle();
  if (!acc) throw new E(403, 'no_account', 'Akun tidak ditemukan.');
  return acc as { id: string; name: string; wa: string; free_used: boolean; gap_calls: number; is_admin?: boolean; li_free_used?: boolean; li_gap_calls?: number };
}

async function attach(acc: { id: string }, ref: string) {
  const { data: up } = await db.from('orders').update({ account_id: acc.id }).eq('ref_id', ref).is('account_id', null).eq('status', 'paid').select('ref_id,product');
  if (up?.length) await db.from('credits').upsert({ account_id: acc.id, order_ref: ref, product: up[0].product === 'linkedin' ? 'linkedin' : 'cv' }, { onConflict: 'order_ref', ignoreDuplicates: true });
}
async function sync(acc: { id: string; wa: string }) {
  const { data } = await db.from('orders').select('ref_id').is('account_id', null).eq('phone', acc.wa).eq('status', 'paid');
  for (const o of data ?? []) await attach(acc, o.ref_id);
}
// skor tanpa akun: dicatat per HP (kode perangkat acak dari browser), isi CV tidak disimpan
async function guestAnalyze(b: any) {
  const dev = devOf(b);
  if (!dev) throw new E(400, 'bad_dev', 'Muat ulang halaman lalu coba lagi.');
  const { data: used } = await db.from('accounts').select('id').eq('device', dev).eq('free_used', true).eq('is_admin', false).limit(1);
  if (used?.length) throw new E(402, 'device_used', 'Analisis gratis sudah dipakai di HP ini. Masuk dengan akunmu untuk melihat hasilnya lagi.');
  const since = new Date(Date.now() - 3600e3).toISOString();
  const { count } = await db.from('guest_scores').select('dev', { count: 'exact', head: true }).gte('created_at', since);
  if ((count ?? 0) >= GUEST_PER_HOUR) throw new E(429, 'guest_busy', 'Lagi ramai. Daftar gratis dulu (30 detik), lalu skor CV-mu langsung keluar.');
  const { error } = await db.from('guest_scores').insert({ dev });
  if (error) throw new E(402, 'guest_used', 'Skor gratis tanpa daftar sudah dipakai di HP ini. Daftar atau masuk untuk melanjutkan.');
  const images = imgs(b.images);
  try { return await claude(pAnalyze(str(b.raw, 60000), images.length > 0), images, 'analyze'); }
  catch (e) { await db.from('guest_scores').delete().eq('dev', dev).is('account_id', null); throw e; }
}
async function claimGuest(id: string, dev: string) {
  const { data } = await db.from('guest_scores').update({ account_id: id }).eq('dev', dev).is('account_id', null).select('dev');
  if (!data?.length) return false;
  await db.from('accounts').update({ free_used: true }).eq('id', id);
  return true;
}
const devOf = (b: any) => { const d = String(b?.dev ?? ''); return /^[A-Za-z0-9_-]{8,40}$/.test(d) ? d : ''; };
// apakah akun LAIN di perangkat yang sama sudah memakai jatah gratis (CV / LinkedIn)
async function deviceUsed(acc: any) {
  const ds = [...new Set([acc._dev, acc.device].filter(Boolean))];
  if (!ds.length || acc.is_admin) return { cv: false, li: false, trial: false };
  const { data } = await db.from('accounts').select('free_used,li_free_used,trial_used').in('device', ds).neq('id', acc.id).eq('is_admin', false).limit(20);
  return { cv: (data ?? []).some((x: any) => x.free_used), li: (data ?? []).some((x: any) => x.li_free_used), trial: (data ?? []).some((x: any) => x.trial_used) };
}
async function me(acc: any) {
  if (acc.is_admin) return { account: { name: acc.name, wa: acc.wa }, is_admin: true, free_used: false, li_free_used: false, credits: { available: 0, active: 1, downloaded: 0 }, li: { available: 0, active: 1, downloaded: 0 } };
  await sync(acc);
  const { data: fresh } = await db.from('accounts').select('*').eq('id', acc.id).single();
  const { data: cr } = await db.from('credits').select('status,product').eq('account_id', acc.id);
  // credits = kredit Rewrite CV (bentuk lama dipertahankan), li = kredit Rewrite LinkedIn
  const n = (p: string, s: string) => (cr ?? []).filter((c) => (c.product ?? 'cv') === p && c.status === s).length;
  const pack = (p: string) => ({ available: n(p, 'available'), active: n(p, 'active'), downloaded: n(p, 'downloaded') });
  const du = (!fresh.free_used || !fresh.li_free_used || !fresh.trial_used) ? await deviceUsed({ ...fresh, _dev: acc._dev }) : { cv: false, li: false, trial: false };
  return { account: { name: fresh.name, wa: fresh.wa }, free_used: fresh.free_used || du.cv, li_free_used: !!fresh.li_free_used || du.li, trial_used: !!fresh.trial_used || du.trial, dev_used: !fresh.free_used && du.cv, li_dev_used: !fresh.li_free_used && du.li, credits: pack('cv'), li: pack('linkedin') };
}
async function claim(acc: any, ref: string) {
  if (!ref) throw new E(400, 'bad_ref', 'Isi nomor pesanan dari Lynk.');
  const { data: o } = await db.from('orders').select('ref_id,account_id,status').eq('ref_id', ref).maybeSingle();
  if (!o) throw new E(404, 'no_order', 'Nomor pesanan belum ditemukan. Pembayaran biasanya terdeteksi dalam 1 menit. Coba lagi sebentar.');
  if (o.status !== 'paid') throw new E(409, 'refunded', 'Pesanan ini sudah dibatalkan atau dikembalikan.');
  if (o.account_id && o.account_id !== acc.id) throw new E(409, 'taken', 'Pesanan ini sudah dipakai akun lain.');
  await attach(acc, ref);
  return await me(acc);
}
async function activate(acc: any, product: 'cv' | 'linkedin' = 'cv') {
  const { data: act } = await db.from('credits').select('id').eq('account_id', acc.id).eq('product', product).eq('status', 'active').limit(1);
  if (act?.length) return await me(acc);
  await sync(acc);
  const { data: av } = await db.from('credits').select('id').eq('account_id', acc.id).eq('product', product).eq('status', 'available').order('created_at').limit(1);
  if (!av?.length) throw new E(402, 'payment_required', 'Belum ada pembayaran yang terdeteksi untuk akun ini.');
  const { data: up } = await db.from('credits').update({ status: 'active', activated_at: new Date().toISOString() }).eq('id', av[0].id).eq('status', 'available').select('id');
  if (!up?.length) throw new E(409, 'race', 'Coba lagi.');
  return await me(acc);
}

async function changePassword(acc: any, pin: string) {
  if (pin.length < 6) throw new E(400, 'bad_pin', 'Kata sandi minimal 6 karakter.');
  const { error } = await db.auth.admin.updateUserById(acc.id, { password: pin });
  if (error) { console.error('change_password', error.message); throw new E(500, 'server', 'Kata sandi belum bisa diganti. Coba lagi.'); }
  return { ok: true };
}
const tempPass = () => { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; const r = crypto.getRandomValues(new Uint8Array(8)); return [...r].map((x) => a[x % a.length]).join(''); };
async function adminReset(acc: any, b: any) {
  if (!acc.is_admin) throw new E(403, 'forbidden', 'Fitur ini hanya untuk admin.');
  const wa = normWa(b.wa);
  if (wa.length < 10 || wa.length > 15) throw new E(400, 'bad_wa', 'Nomor WhatsApp tidak valid.');
  const { data: t } = await db.from('accounts').select('id,name,wa').eq('wa', wa).maybeSingle();
  if (!t) throw new E(404, 'no_user', 'Nomor ini belum terdaftar.');
  const pin = tempPass();
  const { error } = await db.auth.admin.updateUserById(t.id, { password: pin });
  if (error) { console.error('admin_reset', error.message); throw new E(500, 'server', 'Kata sandi belum bisa diatur ulang. Coba lagi.'); }
  console.log('admin_reset', acc.wa, '->', t.wa);
  return { ok: true, name: t.name, wa: t.wa, pin };
}
// pilihan tampilan CV saat diunduh (template, warna, foto, format) untuk melihat template mana yang paling dipakai
function dlPick(b: any) {
  const o: Record<string, unknown> = {};
  if (typeof b.tpl === 'string' && /^[a-z]{2,12}$/.test(b.tpl)) o.tpl = b.tpl;
  if (typeof b.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.accent)) o.accent = b.accent.toUpperCase();
  if (typeof b.photo === 'boolean') o.photo = b.photo;
  if (typeof b.fmt === 'string' && /^(pdf|png|jpg|html|docx|txt)$/.test(b.fmt)) o.fmt = b.fmt;
  return o;
}
// daftar pelanggan untuk admin: posisi tiap orang di alur aplikasi
async function adminUsers(acc: any) {
  if (!acc.is_admin) throw new E(403, 'forbidden', 'Fitur ini hanya untuk admin.');
  const { data: us, error } = await db.from('accounts').select('id,name,wa,free_used,gap_calls,trial_used,created_at,fu_count,fu_stage,fu_at,fu_replied_at,li_free_used,li_gap_calls,device,pay_click_at').eq('is_admin', false).order('created_at', { ascending: false }).limit(1000);
  if (error) { console.error('admin_users', error.message); throw new E(500, 'server', 'Data pelanggan belum bisa dimuat. Coba lagi.'); }
  const ids = (us ?? []).map((u: any) => u.id);
  // jangan kirim ratusan id lewat URL (terlalu panjang, hasilnya bisa kosong diam-diam); tabel kredit kecil, ambil semua lalu saring di sini
  const idset = new Set(ids);
  const { data: crAll, error: ce } = await db.from('credits').select('account_id,status,uses,activated_at,downloaded_at,product').not('account_id', 'is', null).limit(5000);
  if (ce) { console.error('admin_users credits', ce.message); throw new E(500, 'server', 'Data pembayaran belum bisa dimuat. Coba lagi.'); }
  const cr = (crAll ?? []).filter((c: any) => idset.has(c.account_id));
  const by = new Map<string, any[]>();
  for (const c of cr ?? []) { const l = by.get(c.account_id) ?? []; l.push(c); by.set(c.account_id, l); }
  // kemungkinan akun ganda: HP yang sama, atau nama sama yang daftar berselang <= 48 jam
  const nm = (x: any) => String(x.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const twin = (u: any) => (us ?? []).filter((o: any) => o.id !== u.id && ((u.device && o.device === u.device) || (nm(o).length >= 3 && nm(o) === nm(u) && Math.abs(Date.parse(o.created_at) - Date.parse(u.created_at)) <= 48 * 3600e3)))
    .map((o: any) => ({ wa: o.wa, created_at: o.created_at, same_device: !!(u.device && o.device === u.device) }));
  const users = (us ?? []).map((u: any) => {
    const all = by.get(u.id) ?? [], cs = all.filter((c) => (c.product ?? 'cv') === 'cv'), li = all.filter((c) => c.product === 'linkedin');
    const li_stage = li.some((c) => c.status === 'downloaded') ? 'li_selesai' : li.some((c) => c.status === 'active' || c.status === 'available') ? 'li_bayar' : (u.li_gap_calls ?? 0) > 0 ? 'li_posisi' : u.li_free_used ? 'li_skor' : null;
    const dl = cs.filter((c) => c.status === 'downloaded').sort((a, b) => String(b.downloaded_at).localeCompare(String(a.downloaded_at)))[0];
    const paid = cs.find((c) => c.status === 'active' || c.status === 'available');
    const stage = paid ? 'bayar' : dl ? 'unduh' : u.pay_click_at ? 'klik_bayar' : !u.free_used ? 'belum_skor' : (u.gap_calls ?? 0) === 0 ? 'skor' : u.trial_used ? 'coba' : 'posisi';
    const test = /test/i.test(u.name ?? '') || /^62(8{8,}|81{8,})$/.test(u.wa ?? '');
    return { name: u.name, wa: u.wa, created_at: u.created_at, stage, pay_click_at: u.pay_click_at ?? null, paid_count: cs.length, uses: (paid ?? dl)?.uses ?? 0, downloaded_at: dl?.downloaded_at ?? null, test, li_stage, fu: u.fu_stage === stage ? (u.fu_count ?? 0) : 0, fu_at: u.fu_stage === stage ? u.fu_at : null, replied_at: u.fu_stage === stage ? (u.fu_replied_at ?? null) : null, dup: twin(u) };
  });
  return { users };
}
// catat satu kali follow up; hitungan mulai lagi dari 1 bila pelanggan sudah pindah tahap
const STAGES = ['belum_skor', 'skor', 'posisi', 'coba', 'klik_bayar', 'bayar', 'unduh'];
async function adminFu(acc: any, b: any) {
  if (!acc.is_admin) throw new E(403, 'forbidden', 'Fitur ini hanya untuk admin.');
  const wa = normWa(b.wa), stage = String(b.stage);
  if (!STAGES.includes(stage)) throw new E(400, 'bad_stage', 'Tahap tidak dikenal.');
  const { data: t } = await db.from('accounts').select('id,fu_count,fu_stage').eq('wa', wa).maybeSingle();
  if (!t) throw new E(404, 'no_user', 'Nomor ini belum terdaftar.');
  const fu = Math.min(3, (t.fu_stage === stage ? (t.fu_count ?? 0) : 0) + 1), fu_at = new Date().toISOString();
  const { error } = await db.from('accounts').update({ fu_count: fu, fu_stage: stage, fu_at }).eq('id', t.id);
  if (error) { console.error('admin_fu', error.message); throw new E(500, 'server', 'Follow up belum tercatat. Coba lagi.'); }
  try { await db.from('fu_events').insert({ account_id: t.id, stage, step: fu, kind: 'fu', created_at: fu_at }); } catch (e) { console.error('fu_events', String(e)); }
  return { ok: true, fu, fu_at };
}
// tandai pelanggan sudah membalas pesan follow up (dicatat per kejadian, dipakai untuk menghitung konversi per tahap)
async function adminFuReply(acc: any, b: any) {
  if (!acc.is_admin) throw new E(403, 'forbidden', 'Fitur ini hanya untuk admin.');
  const wa = normWa(b.wa), stage = String(b.stage), undo = b.undo === true;
  if (!STAGES.includes(stage)) throw new E(400, 'bad_stage', 'Tahap tidak dikenal.');
  const { data: t } = await db.from('accounts').select('id,fu_stage').eq('wa', wa).maybeSingle();
  if (!t) throw new E(404, 'no_user', 'Nomor ini belum terdaftar.');
  const at = undo ? null : new Date().toISOString();
  const { error } = await db.from('accounts').update({ fu_replied_at: at }).eq('id', t.id);
  if (error) { console.error('admin_fu_reply', error.message); throw new E(500, 'server', 'Balasan belum tercatat. Coba lagi.'); }
  try { await db.from('fu_events').insert({ account_id: t.id, stage, step: null, kind: undo ? 'reply_undo' : 'reply', created_at: new Date().toISOString() }); } catch (e) { console.error('fu_events', String(e)); }
  return { ok: true, replied_at: at };
}
// kurangi lagi hitungan pemakaian bila panggilan AI gagal, supaya jatah pelanggan tidak hangus
async function refundUse(table: 'accounts' | 'credits', id: string, col: 'gap_calls' | 'uses' | 'li_gap_calls') {
  const { data } = await db.from(table).select(col).eq('id', id).maybeSingle();
  const cur = Number((data as any)?.[col] ?? 0);
  if (cur > 0) await db.from(table).update({ [col]: cur - 1 }).eq('id', id);
}

async function ai(acc: any, b: any) {
  const kind = String(b.kind), isLi = kind.startsWith('li_'), product = isLi ? 'linkedin' : 'cv';
  const { data: act } = await db.from('credits').select('id,uses').eq('account_id', acc.id).eq('product', product).eq('status', 'active').limit(1);
  const admin = acc.is_admin === true;
  const credit = admin ? { id: '', uses: 0 } : act?.[0];
  let refund: (() => Promise<void>) | null = null;
  let prompt = '', images: string[] = [];
  const pay = new E(402, 'payment_required', 'Fitur ini butuh pembayaran. Selesaikan pembayaran lalu coba lagi.');

  if (kind === 'analyze') {
    const devCv = !admin && !credit && !acc.free_used && (await deviceUsed(acc)).cv;
    if (!admin && !credit && (acc.free_used || devCv)) {
      // pelanggan yang sudah bayar tapi kreditnya belum diaktifkan tetap boleh menganalisis CV baru
      const { data: av } = await db.from('credits').select('id').eq('account_id', acc.id).eq('product', 'cv').eq('status', 'available').limit(1);
      if (!av?.length) throw devCv ? new E(402, 'device_used', 'Analisis gratis sudah dipakai di HP ini oleh akun lain. Masuk dengan akun sebelumnya, atau lanjut Premium untuk CV baru.') : new E(402, 'payment_required', 'Analisis gratis sudah dipakai. Lakukan pembayaran untuk CV baru.');
    }
    images = imgs(b.images);
    prompt = pAnalyze(str(b.raw, 60000), images.length > 0);
  } else if (kind === 'template') {
    if (!admin && !credit && acc.gap_calls >= MAX_FREE_CALLS) throw new E(429, 'limit', 'Batas penggunaan gratis tercapai.');
    images = imgs([b.image]); if (!images.length) throw new E(400, 'bad_image', 'Gambar template tidak terbaca.');
    prompt = pTemplate();
    if (!admin) { await db.from('accounts').update({ gap_calls: acc.gap_calls + 1 }).eq('id', acc.id); refund = () => refundUse('accounts', acc.id, 'gap_calls'); }
  } else if (kind === 'gap') {
    if (!admin && !acc.free_used && !credit) throw new E(403, 'need_analysis', 'Selesaikan analisis CV dulu.');
    if (!admin && !credit && acc.gap_calls >= MAX_FREE_CALLS) throw new E(429, 'limit', 'Batas penggunaan gratis tercapai.');
    prompt = pGap(jsonIn(b.orig), str(b.prof, 80), str(b.jd, 6000), Number(b.orig?.experience?.length ?? 0), b.lang === 'en' ? 'en' : 'id');
    if (!admin) { await db.from('accounts').update({ gap_calls: acc.gap_calls + 1 }).eq('id', acc.id); refund = () => refundUse('accounts', acc.id, 'gap_calls'); }
  } else if (kind === 'rewrite' || kind === 'regen') {
    if (!credit) throw pay;
    if (!admin && credit.uses >= MAX_USES) throw new E(429, 'limit', 'Batas penulisan ulang untuk pembayaran ini sudah tercapai.');
    if (!admin) { await db.from('credits').update({ uses: credit.uses + 1 }).eq('id', credit.id); refund = () => refundUse('credits', credit.id, 'uses'); }
    prompt = kind === 'rewrite'
      ? pRewrite(jsonIn(b.orig), str(b.prof, 80), str(b.jd, 6000), b.lang === 'en' ? 'en' : 'id', jsonIn({ saran_umum: b.sugg ?? [], per_bagian: b.issues ?? {} }, 20000))
      : pRegen(String(b.tab), Number(b.job) || 0, jsonIn(b.orig), jsonIn(b.cur, 20000), str(b.prof, 80), str(b.jd, 4000), b.lang === 'en' ? 'en' : 'id');
  } else if (kind === 'rewrite_trial') {
    // coba gratis 1x per akun & per HP: hasil lengkap dikirim terenkripsi, kuncinya baru diberikan setelah bayar
    if (admin || credit) throw new E(409, 'use_rewrite', 'Akun ini sudah bisa memakai Rewrite penuh.');
    if (!acc.free_used || !((acc.gap_calls ?? 0) > 0)) throw new E(403, 'need_analysis', 'Selesaikan analisis posisi dulu.');
    if (acc.trial_used || (await deviceUsed(acc)).trial) throw new E(402, 'trial_used', 'Coba gratis sudah dipakai. Buka semua bagian dengan Premium.');
    const { data: lk } = await db.from('accounts').update({ trial_used: true }).eq('id', acc.id).eq('trial_used', false).select('id');
    if (!lk?.length) throw new E(402, 'trial_used', 'Coba gratis sudah dipakai. Buka semua bagian dengan Premium.');
    refund = async () => { await db.from('accounts').update({ trial_used: false }).eq('id', acc.id); };
    prompt = pRewrite(jsonIn(b.orig), str(b.prof, 80), str(b.jd, 6000), b.lang === 'en' ? 'en' : 'id', jsonIn({ saran_umum: b.sugg ?? [], per_bagian: b.issues ?? {} }, 20000));
  } else if (kind === 'translate') {
    let tc = credit;
    if (!tc && !admin) {
      const { data: dd } = await db.from('credits').select('id,uses').eq('account_id', acc.id).eq('product', 'cv').eq('status', 'downloaded').order('downloaded_at', { ascending: false }).limit(1);
      tc = dd?.[0];
    }
    if (!tc) throw pay;
    if (!admin && tc.uses >= MAX_USES) throw new E(429, 'limit', 'Batas penggunaan untuk pembayaran ini sudah tercapai.');
    if (!admin) { const tid = tc.id; await db.from('credits').update({ uses: tc.uses + 1 }).eq('id', tid); refund = () => refundUse('credits', tid, 'uses'); }
    prompt = pTranslate(jsonIn(b.cv), b.to === 'en' ? 'en' : 'id');
  } else if (kind === 'li_analyze') {
    // skor profil LinkedIn gratis 1x per akun; setelah itu perlu pembayaran Rewrite LinkedIn
    const devLi = !admin && !credit && !acc.li_free_used && (await deviceUsed(acc)).li;
    if (!admin && !credit && (acc.li_free_used || devLi)) {
      const { data: av } = await db.from('credits').select('id').eq('account_id', acc.id).eq('product', 'linkedin').eq('status', 'available').limit(1);
      if (!av?.length) throw new E(402, 'payment_required', devLi ? 'Cek profil gratis sudah dipakai di HP ini oleh akun lain. Masuk dengan akun sebelumnya, atau lanjut Premium.' : 'Cek profil gratis sudah dipakai. Lakukan pembayaran Rewrite LinkedIn untuk profil baru.');
    }
    const src = b.src === 'cv' ? 'cv' : b.src === 'pdf' ? 'pdf' : 'text';
    prompt = pLiAnalyze(str(b.raw, 60000), src);
  } else if (kind === 'li_gap') {
    if (!admin && !acc.li_free_used && !credit) throw new E(403, 'need_analysis', 'Cek nilai profil dulu.');
    if (!admin && !credit && (acc.li_gap_calls ?? 0) >= MAX_FREE_CALLS) throw new E(429, 'limit', 'Batas penggunaan gratis tercapai.');
    prompt = pLiGap(jsonIn(b.profile), str(b.prof, 80), goalTxt(b.goal), Number(b.profile?.experience?.length ?? 0), b.lang === 'en' ? 'en' : 'id');
    if (!admin) { await db.from('accounts').update({ li_gap_calls: (acc.li_gap_calls ?? 0) + 1 }).eq('id', acc.id); refund = () => refundUse('accounts', acc.id, 'li_gap_calls'); }
  } else if (kind === 'li_rewrite' || kind === 'li_regen') {
    if (!credit) throw new E(402, 'payment_required', 'Rewrite LinkedIn butuh pembayaran. Selesaikan pembayaran lalu coba lagi.');
    if (!admin && credit.uses >= MAX_USES) throw new E(429, 'limit', 'Batas penulisan ulang untuk pembayaran ini sudah tercapai.');
    if (!admin) { await db.from('credits').update({ uses: credit.uses + 1 }).eq('id', credit.id); refund = () => refundUse('credits', credit.id, 'uses'); }
    prompt = kind === 'li_rewrite'
      ? pLiRewrite(jsonIn(b.profile), str(b.prof, 80), goalTxt(b.goal), jsonIn(b.issues ?? {}, 20000), Number(b.profile?.experience?.length ?? 0))
      : pLiRegen(String(b.part), Number(b.job) || 0, jsonIn(b.profile), jsonIn(b.cur ?? '', 20000), str(b.prof, 80), goalTxt(b.goal));
  } else throw new E(400, 'bad_kind', 'Jenis permintaan tidak dikenal.');

  let result;
  try { result = await claude(prompt, images, String(kind)); }
  catch (e) { if (refund) await refund().catch((x) => console.error('refund', x)); throw e; }
  if (kind === 'analyze' && !acc.free_used && !admin) await db.from('accounts').update({ free_used: true }).eq('id', acc.id);
  if (kind === 'li_analyze' && !acc.li_free_used && !admin) await db.from('accounts').update({ li_free_used: true }).eq('id', acc.id);
  if (kind === 'rewrite_trial') {
    try { return await trialSplit(acc, result); }
    catch (e) { if (refund) await refund().catch(() => {}); throw e; }
  }
  return result;
}

const b64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
// pratinjau gratis: ringkasan + pengalaman pertama terbuka, sisanya terenkripsi (isi CV tidak disimpan di server, hanya kuncinya)
async function trialSplit(acc: any, result: any) {
  const cv = result?.cv ?? {}, ex = Array.isArray(cv.experience) ? cv.experience : [];
  if (!String(cv.summary ?? '').trim() && !ex.length) throw new E(502, 'ai_error', ERR_AI);
  const key = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
  const k = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(JSON.stringify(result))));
  const { error } = await db.from('accounts').update({ trial_key: b64(key) }).eq('id', acc.id);
  if (error) { console.error('trial_key', error.message); throw new E(500, 'server', 'Hasil belum bisa disiapkan. Coba lagi.'); }
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  return {
    trial: true,
    preview: {
      summary: String(cv.summary ?? ''), summary_tags: Array.isArray(cv.summary_tags) ? cv.summary_tags : [], headline: String(cv.headline ?? ''),
      exp0: ex[0] ? { bullets: Array.isArray(ex[0].bullets) ? ex[0].bullets : [], tags: Array.isArray(ex[0].tags) ? ex[0].tags : [] } : null,
      locked: { exp: ex.slice(1).map((e: any) => n(e?.bullets)), skills: n(cv.skills) },
      scores: result?.scores ?? null, notes: Array.isArray(result?.notes) ? result.notes : [],
    },
    enc: { ct: b64(ct), iv: b64(iv) },
  };
}
// setelah bayar: berikan kunci untuk membuka hasil lengkap (dihitung 1 pemakaian)
async function trialUnlock(acc: any) {
  const { data: fresh } = await db.from('accounts').select('trial_key').eq('id', acc.id).single();
  if (!fresh?.trial_key) throw new E(404, 'no_trial', 'Hasil coba gratis tidak ditemukan. Silakan tulis ulang CV dari awal.');
  if (acc.is_admin) return { key: fresh.trial_key };
  const { data: act } = await db.from('credits').select('id,uses').eq('account_id', acc.id).eq('product', 'cv').eq('status', 'active').limit(1);
  const c = act?.[0];
  if (!c) throw new E(402, 'payment_required', 'Belum ada pembayaran yang aktif untuk akun ini.');
  if (c.uses >= MAX_USES) throw new E(429, 'limit', 'Batas penggunaan untuk pembayaran ini sudah tercapai.');
  await db.from('credits').update({ uses: c.uses + 1 }).eq('id', c.id);
  return { key: fresh.trial_key };
}

function imgs(a: unknown): string[] {
  if (!Array.isArray(a)) return [];
  return a.slice(0, 3).map((x) => String(x ?? '')).filter((x) => x.length > 100 && x.length < 6_000_000 && /^[A-Za-z0-9+/=]+$/.test(x));
}
class Skip extends Error { constructor(public fatal: boolean, public busy: boolean, m: string) { super(m); } }

// perbaiki kesalahan JSON yang sering dibuat model: baris baru mentah di dalam string, koma berlebih, tanda kutip miring
function repairJson(t: string) {
  let o = '', inStr = false, esc = false;
  for (const ch of t) {
    if (inStr) {
      if (esc) { o += ch; esc = false; continue; }
      if (ch === '\\') { o += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; o += ch; continue; }
      if (ch === '\n') { o += '\\n'; continue; }
      if (ch === '\r') continue;
      if (ch === '\t') { o += '\\t'; continue; }
      if (ch < ' ') continue;
      o += ch;
    } else {
      if (ch === '"') inStr = true;
      o += ch === '“' || ch === '”' ? '"' : ch;
    }
  }
  return o.replace(/,(\s*[}\]])/g, '$1');
}
// tutup string/kurung yang tertinggal di akhir jawaban (model kadang lupa menulis "}" terakhir)
function closeJson(t: string) {
  const st: string[] = []; let inStr = false, esc = false;
  for (const ch of t) {
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true; else if (ch === '{') st.push('}'); else if (ch === '[') st.push(']'); else if (ch === '}' || ch === ']') st.pop();
  }
  let o = t + (inStr ? '"' : '');
  o = o.replace(/[,:\s]+$/, '');
  return o + st.reverse().join('');
}
function parseJson(t: string, close = false) {
  const s = String(t ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const cands = [s, (s.match(/```(?:json)?\s*([\s\S]*?)```/) ?? [])[1], s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)];
  for (const c of cands) { if (!c) continue; try { return JSON.parse(c); } catch { /* next */ } }
  for (const c of cands) { if (!c) continue; try { return JSON.parse(repairJson(c)); } catch { /* next */ } }
  if (close && s.includes('{')) { try { return JSON.parse(closeJson(repairJson(s.slice(s.indexOf('{'))))); } catch { /* gagal */ } }
  return null;
}
// ringkasan bentuk jawaban yang gagal dibaca, tanpa isi CV (untuk diagnosa di log)
const shape = (t: string) => { const s = String(t ?? ''); let b = 0; for (const ch of s) { if (ch === '{') b++; else if (ch === '}') b--; } return `len=${s.length} brace=${b} start=${JSON.stringify(s.slice(0, 1))}`; };

// Satu panggilan ke satu model Pecut. Melempar Skip bila model ini gagal; pemanggil memutuskan lanjut ke model berikutnya.
async function pecut(model: string, prompt: string, images: string[], ms: number, stop?: AbortSignal): Promise<string> {
  const content: any[] = images.map((d) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${d}` } }));
  content.push({ type: 'text', text: prompt });
  let r: Response;
  try {
    r = await fetch(`${PBASE}/chat/completions`, {
      method: 'POST', headers: { 'authorization': `Bearer ${PKEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 8000, messages: [{ role: 'user', content }] }),
      signal: stop ? AbortSignal.any([AbortSignal.timeout(ms), stop]) : AbortSignal.timeout(ms),
    });
  } catch (e) {
    if (stop?.aborted) throw new Skip(false, false, 'cancelled'); // kalah balapan: model lain sudah menjawab
    console.error('pecut', model, 'network', (e as Error).name); throw new Skip(false, false, 'network');
  }
  if (r.status === 401 || r.status === 403) { console.error('pecut', model, r.status, (await r.text()).slice(0, 200)); throw new Skip(true, false, 'auth'); }
  if (r.status === 429) { console.error('pecut', model, 429); throw new Skip(false, true, 'busy'); }
  if (!r.ok) {
    console.error('pecut', model, r.status, (await r.text()).slice(0, 300));
    if (r.status === 404) dead.set(model, Date.now() + 10 * 60_000);
    throw new Skip(false, false, String(r.status));
  }
  const j = await r.json().catch(() => null);
  const cd = j?.choices?.[0];
  if (!cd) { console.error('pecut', model, 'empty', String(j?.error?.message ?? j?.error ?? '').slice(0, 120)); throw new Skip(false, false, 'empty'); }
  if (cd.finish_reason === 'length') { console.error('pecut', model, 'truncated'); throw new Skip(false, false, 'length'); }
  return String(cd.message?.content ?? '');
}

// jeda sebelum model cadangan ikut dijalankan (ms). Langkah dengan jawaban pendek diberi jeda lebih singkat.
const HEDGE: Record<string, number> = { analyze: 25_000, gap: 20_000, template: 20_000, li_analyze: 25_000, li_gap: 20_000 };
const hedgeFor = (k: string) => HEDGE[k] ?? 40_000;
// jawaban kecil yang aman ditutup otomatis bila model lupa menulis kurung penutup
const CLOSE_OK = new Set(['gap', 'li_gap', 'template']);
// hasil pertama yang tidak null dari beberapa percobaan; null bila semuanya gagal
const firstOk = <T>(ps: Promise<T | null>[]) => new Promise<T | null>((res) => {
  let n = ps.length;
  for (const p of ps) p.then((v) => { if (v) res(v); else if (--n === 0) res(null); }, () => { if (--n === 0) res(null); });
});
async function claude(prompt: string, images: string[], kind = '?') {
  const t0 = Date.now(), BUDGET = 110_000; // batas total, di bawah batas waktu Edge Function
  const PER_MODEL = 45_000; // batas tunggu model cadangan; model utama diberi 60 dtk karena ~1 dari 5 jawaban suksesnya butuh 47-55 dtk
  let bad = false, busy = false;
  if (PKEY) {
    const all = images.length ? VISION_MODELS : TEXT_MODELS;
    const now = Date.now();
    const live = all.filter((m) => (dead.get(m) ?? 0) < now);
    const order = live.length ? live : all;
    // Model utama dulu. Bila belum menjawab setelah HEDGE detik, model cadangan ikut dijalankan berbarengan;
    // jawaban valid pertama dipakai dan yang lain dibatalkan. Bila keduanya gagal, model berikutnya dicoba satu per satu.
    const stop = new AbortController();
    let fatal = false;
    const tryModel = async (m: string, i: number): Promise<{ out: any; m: string; i: number; len: number } | null> => {
      const left = BUDGET - (Date.now() - t0);
      if (left < 8_000 || fatal || stop.signal.aborted) return null;
      try {
        const raw = await pecut(m, prompt, images, Math.min(i === 0 ? 60_000 : PER_MODEL, left), stop.signal);
        const out = parseJson(raw, CLOSE_OK.has(kind));
        if (out) return { out, m, i, len: raw.length };
        console.error('pecut', kind, m, 'unparseable', shape(raw)); bad = true;
      } catch (e) {
        if (!(e instanceof Skip)) { console.error('pecut', kind, m, 'error', String(e).slice(0, 120)); return null; }
        if (e.busy) busy = true;
        if (e.fatal) fatal = true; // kunci API salah: model lain pasti gagal juga
      }
      return null;
    };
    const done = (r: { out: any; m: string; i: number; len: number }, how: string) => {
      stop.abort();
      console.log('ai ok', kind, r.m + how, Date.now() - t0, 'ms', 'len=' + r.len);
      return r.out;
    };
    if (order.length) {
      const first = tryModel(order[0], 0);
      const hedge = hedgeFor(kind);
      const early = await Promise.race([first, new Promise<'wait'>((ok) => setTimeout(() => ok('wait'), hedge))]);
      let next = 1;
      if (early === 'wait' && order.length > 1 && !fatal) {
        // model utama masih berjalan: model cadangan ikut balapan
        const second = tryModel(order[1], 1);
        const win = await firstOk([first, second]);
        if (win) return done(win, win.i === 0 ? '' : '+hedge');
        next = 2;
      } else {
        const r = early === 'wait' ? await first : early;
        if (r) return done(r, '');
      }
      for (let k = next; k < order.length && !fatal; k++) {
        const r = await tryModel(order[k], k);
        if (r) return done(r, '+fallback');
      }
    }
  }
  if (AKEY) {
    const left = BUDGET - (Date.now() - t0);
    if (left >= 8_000) {
      try {
        const content: any[] = images.map((d) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: d } }));
        content.push({ text: prompt, type: 'text' });
        const r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST', headers: { 'x-api-key': AKEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify({ model: MODEL, max_tokens: 8000, messages: [{ role: 'user', content }] }),
          signal: AbortSignal.timeout(Math.min(PER_MODEL, left)),
        });
        if (r.ok) {
          const j = await r.json();
          if (j.stop_reason !== 'max_tokens') {
            const out = parseJson((j.content ?? []).map((c: any) => c.text ?? '').join(''));
            if (out) return out;
            bad = true;
          }
        } else console.error('anthropic', r.status, (await r.text()).slice(0, 300));
      } catch (e) { console.error('anthropic', (e as Error).name); }
    }
  }
  if (!PKEY && !AKEY) { console.error('config: tidak ada kunci AI'); throw new E(500, 'config', ERR_AI); }
  console.error('ai fail', kind, Date.now() - t0, 'ms', busy ? 'busy' : bad ? 'invalid_json' : 'ai_error');
  throw new E(busy ? 429 : 502, busy ? 'busy' : bad ? 'invalid_json' : 'ai_error', ERR_AI);
}

const LN = (l: string) => (l === 'en' ? 'English' : 'Bahasa Indonesia');
const SCHEMA = '{"name":"","headline":"","contact":{"email":"","phone":"","location":"","links":[""]},"summary":"","experience":[{"role":"","company":"","period":"","location":"","bullets":[""],"tags":[""]}],"education":[{"school":"","degree":"","period":"","notes":""}],"skills":[""],"extras":[{"title":"","items":[""]}],"summary_tags":[""]}';

const pTemplate = () => `Gambar terlampir adalah contoh tata letak CV. Amati tata letaknya lalu jawab dengan SATU objek JSON saja:
{"layout":"band"|"plain"|"sidebar","accent":"#RRGGBB","serif":true|false,"name":"nama singkat 2-3 kata untuk template ini"}
- "band": blok judul berwarna di atas, satu kolom.
- "plain": polos tanpa blok warna, satu kolom.
- "sidebar": kolom samping berwarna di kiri.
- "accent": warna dominan template (hex). Jika tidak ada warna, pakai #1D4ED8.
- "serif": true bila huruf bergaya serif.`;

const pAnalyze = (raw: string, hasImg: boolean) => `Kamu adalah analis CV dan rekruter berpengalaman. Baca CV berikut (${hasImg ? 'gambar terlampir dan/atau ' : ''}teks hasil ekstraksi) lalu jawab dengan SATU objek JSON saja.

TEKS CV:
"""
${raw}
"""

Tugas:
0. "lang": bahasa utama CV, "id" bila Bahasa Indonesia atau "en" bila Bahasa Inggris (pilih yang paling dominan; bila bahasa lain atau tidak jelas, pakai "id").
1. "cv": susun isi CV menjadi data terstruktur. Salin fakta apa adanya (nama, perusahaan, jabatan, periode, kontak, pendidikan, keahlian). Jangan menambah atau mengarang apa pun. Pertahankan bahasa dan kalimat asli, hanya rapikan (buang nomor halaman, header atau footer berulang). Poin pengalaman dipisah per poin. Bagian lain seperti sertifikat, bahasa, proyek, organisasi masuk ke "extras". Field yang tidak ada diisi "" atau []. Kosongkan "tags" dan "summary_tags".
2. "scores": nilai 0-100 untuk lima aspek, ketat dan realistis: "format" (struktur, urutan, keterbacaan), "kelengkapan" (kontak, ringkasan, pengalaman, pendidikan, keahlian), "kata_kunci" (istilah bidang yang dicari rekruter dan sistem ATS), "dampak" (hasil terukur, angka, kata kerja aksi), "ats" (mudah dibaca mesin: teks polos, tanggal konsisten, bagian berjudul jelas).
3. "suggestions": 3 sampai 5 saran perbaikan paling berpengaruh, ditulis dalam bahasa yang sama dengan CV (sesuai nilai "lang"), kalimat perintah singkat (maks 12 kata), urut dari yang terpenting.

Bentuk jawaban:
{"lang":"id", "cv": ${SCHEMA}, "scores": {"format":0,"kelengkapan":0,"kata_kunci":0,"dampak":0,"ats":0}, "suggestions":[""]}`;

const pGap = (orig: string, prof: string, jd: string, nExp: number, lang: string) => `Kamu rekruter senior untuk peran "${prof}". Nilai kecocokan CV berikut KHUSUS terhadap peran itu, lalu jawab dengan SATU objek JSON saja.

CV (JSON):
${orig}
${jd.trim() ? `\nLowongan target:\n"""\n${jd.trim()}\n"""\n` : ''}
Tugas:
1. "scores": nilai ketat 0-100 untuk format, kelengkapan, kata_kunci, dampak, ats, dinilai terhadap peran "${prof}".
2. "issues": hal konkret yang masih perlu diperbaiki per bagian, ditulis dalam ${LN(lang)}, tiap butir maks 14 kata dan spesifik (sebut apa yang kurang atau harus diubah). "experience" adalah array dengan panjang ${nExp} dan urutan yang sama dengan pengalaman di CV; tiap elemen berisi 0-3 butir untuk pengalaman itu. "summary", "skills", "profile" masing-masing 0-3 butir. "profile" mencakup nama, judul profesional, kontak, tautan, pendidikan, dan data yang hilang.

Bentuk jawaban:
{"scores":{"format":0,"kelengkapan":0,"kata_kunci":0,"dampak":0,"ats":0},"issues":{"summary":[""],"experience":[[""]],"skills":[""],"profile":[""]}}`;

const pRewrite = (orig: string, prof: string, jd: string, lang: string, findings: string) => `Kamu adalah penulis CV profesional dan rekruter senior. Tulis ulang CV di bawah agar kuat untuk melamar peran "${prof}" dan lolos sistem ATS.

CV saat ini (JSON):
${orig}

${jd.trim() ? `Lowongan target:\n"""\n${jd.trim()}\n"""\n\n` : ''}Temuan analisis yang WAJIB ditangani di bagian terkait (JSON): ${findings}

Bahasa hasil: ${lang === 'en' ? 'English (profesional)' : 'Bahasa Indonesia (profesional)'}. Terjemahkan seluruh isi teks CV bila bahasa aslinya berbeda, kecuali nama orang, perusahaan, institusi, dan gelar resmi.

Aturan wajib:
1. Semua fakta tetap: nama, kontak, perusahaan, jabatan, periode, sekolah, gelar. Jangan mengarang pengalaman, pencapaian, sertifikat, atau angka.
2. SEMUA poin di SEMUA pengalaman wajib ditulis ulang (tidak boleh sama persis dengan aslinya), termasuk pengalaman di bidang lain: tonjolkan keterampilan yang bisa dialihkan ke peran target. Setiap poin: mulai dengan kata kerja aksi, satu kalimat padat (maks 25 kata), fokus pada hasil, sisipkan kata kunci peran target secara wajar.
3. Bila sebuah poin akan jauh lebih kuat dengan angka yang TIDAK ada di CV asli, tulis penanda dalam kurung siku seperti "[jumlah karyawan]" atau "[X%]" agar pemilik CV mengisinya sendiri. Jangan menebak angka. Angka yang sudah ada di CV asli boleh dipakai. Bila data penting lain tidak ada (misalnya nama perusahaan atau tautan), tulis penanda seperti "[nama perusahaan]" di field terkait.
4. "summary": 2-3 kalimat (maks 60 kata) yang menyesuaikan dengan peran target, tanpa kata ganti orang pertama. "headline": judul profesional singkat yang sejalan dengan peran target tanpa melebih-lebihkan jabatan sebenarnya.
5. "skills": pertahankan semua keahlian asli, urutkan dari yang paling relevan, boleh menambah maksimal 4 keahlian yang jelas tersirat dari pengalaman. Tulis keahlian yang baru itu juga di "skills_tags_added".
6. Jumlah dan urutan "experience" dan "education" harus sama dengan CV asli. Bagian "extras" dipertahankan.
7. "tags" tiap pengalaman dan "summary_tags": label singkat (maks 3 kata, bahasa Indonesia) tentang apa yang ditambahkan, pilih dari: "angka", "kata kunci ${prof}", "kata kerja aksi", "hasil terukur". Tulis "angka" hanya jika ada angka asli atau penanda [..].
8. "scores": nilai ketat 0-100 untuk CV hasil tulis ulang pada lima aspek: format, kelengkapan, kata_kunci, dampak, ats. Penanda [..] yang belum diisi membuat aspek dampak belum maksimal.
9. "notes": 2-3 kalimat singkat dalam ${LN(lang)} tentang perubahan terpenting.

Jawab dengan SATU objek JSON saja:
{"cv": ${SCHEMA}, "skills_tags_added":[""], "scores":{"format":0,"kelengkapan":0,"kata_kunci":0,"dampak":0,"ats":0}, "notes":[""]}`;

function pRegen(tab: string, job: number, orig: string, cur: string, prof: string, jd: string, lang: string) {
  const L = lang === 'en' ? 'English' : 'Bahasa Indonesia';
  const rules = `Aturan: fakta tetap (jangan mengarang pengalaman atau angka). Mulai poin dengan kata kerja aksi, padat, fokus hasil, sisipkan kata kunci peran "${prof}" secara wajar. Bila angka akan memperkuat tetapi tidak ada di CV asli, tulis penanda seperti "[jumlah]" atau "[X%]", jangan menebak angka. Bahasa hasil: ${L}. "tags": label singkat bahasa Indonesia (maks 3 kata) tentang apa yang ditambahkan, contoh "angka", "kata kunci ${prof}", "kata kerja aksi".${jd.trim() ? `\nLowongan target:\n"""\n${jd.trim()}\n"""` : ''}`;
  if (tab === 'summary') return `Tulis ulang RINGKASAN CV untuk peran "${prof}" dengan versi yang BERBEDA dari versi saat ini. 2-3 kalimat, maks 60 kata, tanpa kata ganti orang pertama.\nCV asli (JSON): ${orig}\nVersi saat ini: ${cur}\n${rules}\nJawab hanya JSON: {"summary":"","tags":[""]}`;
  if (tab === 'exp') return `Tulis ulang poin pengalaman kerja ke-${job + 1} ini untuk peran "${prof}" dengan versi yang BERBEDA dari versi saat ini. Jumlah poin boleh 2-5.\nCV asli (JSON): ${orig}\nVersi saat ini:\n${cur}\n${rules}\nJawab hanya JSON: {"bullets":[""],"tags":[""]}`;
  return `Susun ulang daftar KEAHLIAN CV untuk peran "${prof}". Pertahankan semua keahlian asli, urutkan dari yang paling relevan, boleh menambah maksimal 4 keahlian yang jelas tersirat dari pengalaman.\nCV asli (JSON): ${orig}\nDaftar saat ini: ${cur}\n${rules}\nJawab hanya JSON: {"skills":[""],"added":[""]}`;
}

const pTranslate = (cv: string, to: string) => `Terjemahkan CV berikut ke ${LN(to)} secara profesional, alami, dan akurat, lalu jawab dengan SATU objek JSON saja.

CV (JSON):
${cv}

Aturan wajib:
1. Terjemahkan semua teks yang berupa kalimat atau istilah: headline, summary, role, bullets, degree, notes, skills, judul dan butir "extras", serta periode (misalnya "sekarang" menjadi "Present" dan sebaliknya).
2. JANGAN mengubah nama orang, nama perusahaan, nama sekolah atau universitas, email, nomor telepon, lokasi, dan tautan.
3. Jangan menambah, mengurangi, atau mengarang fakta, angka, atau pencapaian. Jangan mengubah isi angka.
4. Penanda dalam kurung siku seperti "[jumlah karyawan]" tetap dipertahankan sebagai penanda; terjemahkan hanya teks di dalam kurungnya (contoh: "[number of employees]"), tetap dalam kurung siku.
5. Jumlah dan urutan "experience", "education", "skills", dan "extras" HARUS sama persis dengan CV asli.
6. Kosongkan "tags" dan "summary_tags".

Bentuk jawaban:
{"cv": ${SCHEMA}}`;

// ---------- Rewrite LinkedIn ----------
const goalTxt = (g: unknown) => g === 'naik' ? 'naik jabatan atau pindah ke posisi yang lebih tinggi' : g === 'klien' ? 'mendapatkan klien atau proyek (freelance/bisnis)' : 'mencari kerja';
const LI_PROFILE = '{"name":"","headline":"","about":"","location":"","experience":[{"role":"","company":"","period":"","description":""}],"education":[{"school":"","degree":"","period":""}],"skills":[""]}';
const LI_SC = '{"headline":0,"tentang":0,"pengalaman":0,"keahlian":0}';

const pLiAnalyze = (raw: string, src: string) => `Kamu adalah rekruter senior yang setiap hari mencari kandidat lewat LinkedIn. ${src === 'cv'
  ? 'Teks berikut adalah CV (pemiliknya ingin menyusun profil LinkedIn dari CV ini). Ambil isinya sebagai profil; headline dan bagian Tentang boleh dibiarkan kosong bila tidak ada di CV.'
  : 'Teks berikut adalah profil LinkedIn (hasil ekstraksi PDF "Simpan ke PDF" dari LinkedIn, atau teks yang ditempel). Bagian "Summary"/"Ringkasan" adalah bagian Tentang. Abaikan nomor halaman ("Page 1 of 2") dan kolom kontak.'} Jawab dengan SATU objek JSON saja.

TEKS:
"""
${raw}
"""

Tugas:
0. "lang": bahasa utama teks, "id" atau "en" (lainnya pakai "id").
1. "profile": susun isi menjadi data terstruktur. Salin fakta apa adanya (nama, jabatan, perusahaan, periode, sekolah, keahlian). Jangan menambah atau mengarang. "description" tiap pengalaman = isi deskripsinya apa adanya (poin digabung dengan baris baru). Field yang tidak ada diisi "" atau [].
2. "scores": nilai ketat 0-100 dari sudut pandang rekruter LinkedIn:
   - "headline": jelas menyebut peran dan kata kunci yang dicari, bukan sekadar jabatan atau "mencari kerja", maksimal 220 karakter. Kosong = 0-10.
   - "tentang": ada, ringkas, menyebut keahlian, hasil, dan arah karier dengan kata kunci. Kosong = 0-10.
   - "pengalaman": tiap posisi punya deskripsi, kata kerja aksi, dan hasil terukur.
   - "keahlian": minimal 5 keahlian yang relevan dan spesifik.
3. "findings": 3 sampai 5 temuan terpenting, kalimat perintah singkat (maks 12 kata), dalam bahasa sesuai "lang", urut dari yang terpenting.

Bentuk jawaban:
{"lang":"id","profile":${LI_PROFILE},"scores":${LI_SC},"findings":[""]}`;

const pLiGap = (profile: string, prof: string, goal: string, nExp: number, lang: string) => `Kamu rekruter senior. Nilai profil LinkedIn berikut KHUSUS untuk peran "${prof}" dengan tujuan pemilik profil: ${goal}. Jawab dengan SATU objek JSON saja.

PROFIL (JSON):
${profile}

Tugas:
1. "scores": nilai ketat 0-100 untuk headline, tentang, pengalaman, keahlian, dinilai terhadap peran "${prof}".
2. "issues": hal konkret yang masih perlu diperbaiki, ditulis dalam ${LN(lang)}, tiap butir maks 14 kata dan spesifik. "experience" adalah array dengan panjang ${nExp} dan urutan yang sama dengan pengalaman di profil; tiap elemen berisi 0-3 butir. "headline", "about", "skills" masing-masing 0-3 butir.

Bentuk jawaban:
{"scores":${LI_SC},"issues":{"headline":[""],"about":[""],"experience":[[""]],"skills":[""]}}`;

const LI_OUT = '{"headlines":["","",""],"about":"","experience":[{"role":"","company":"","description":""}],"skills":["","","","","","","","","",""]}';
const pLiRewrite = (profile: string, prof: string, goal: string, issues: string, nExp: number) => `Kamu adalah penulis profil LinkedIn profesional dan rekruter senior. Tulis ulang profil LinkedIn berikut agar mudah ditemukan rekruter untuk peran "${prof}". Tujuan pemilik profil: ${goal}.

PROFIL SAAT INI (JSON):
${profile}

Temuan analisis yang WAJIB ditangani (JSON): ${issues}

Aturan wajib:
1. Fakta tetap: nama, jabatan, perusahaan, periode, sekolah. Jangan mengarang pengalaman, pencapaian, sertifikat, atau angka.
2. Bila sebuah kalimat jauh lebih kuat dengan angka yang TIDAK ada di profil, tulis penanda dalam kurung siku seperti "[jumlah klien]" atau "[X%]" agar pemiliknya mengisi sendiri. Angka yang sudah ada boleh dipakai.
3. "headlines": tepat 3 pilihan berbeda, masing-masing MAKSIMAL 220 karakter, memuat kata kunci peran "${prof}": (a) berfokus kata kunci dan keahlian, (b) berfokus nilai yang dibawa, (c) berfokus arah karier sesuai tujuan. Boleh memakai pemisah " | ".
4. "about": 120-220 kata, kata ganti orang pertama, paragraf pendek dipisah baris kosong: siapa dan keahlian utama, hasil atau pengalaman yang relevan, keahlian kunci, lalu satu kalimat ajakan yang cocok dengan tujuan.
5. "experience": jumlah dan urutan SAMA dengan profil (${nExp} item). "role" dan "company" tetap (role boleh diterjemahkan pada versi English, nama perusahaan tidak). "description" = 2-4 poin, tiap poin diawali "• " dan dipisah baris baru, mulai dengan kata kerja aksi, fokus hasil, sisipkan kata kunci peran secara wajar.
6. "skills": tepat 10 keahlian, urut dari yang paling relevan untuk peran itu; pertahankan keahlian asli yang relevan, boleh menambah maksimal 4 yang jelas tersirat dari pengalaman.
7. "id" = versi Bahasa Indonesia profesional; "en" = versi English profesional dengan isi yang sama (bukan terjemahan kata per kata). Penanda [..] diterjemahkan isinya tetapi tetap dalam kurung siku.
8. "scores": nilai ketat 0-100 untuk profil hasil tulis ulang (versi Indonesia) pada headline, tentang, pengalaman, keahlian. Penanda [..] yang belum diisi membuat nilai pengalaman belum maksimal.
9. "notes": 2-3 kalimat singkat Bahasa Indonesia tentang perubahan terpenting.

Jawab dengan SATU objek JSON saja:
{"id":${LI_OUT},"en":${LI_OUT},"scores":${LI_SC},"notes":[""]}`;

function pLiRegen(part: string, job: number, profile: string, cur: string, prof: string, goal: string) {
  const rules = `Aturan: fakta tetap, jangan mengarang pengalaman atau angka; angka yang tidak ada ditulis sebagai penanda seperti "[jumlah]" atau "[X%]". Sisipkan kata kunci peran "${prof}" secara wajar. Tujuan pemilik profil: ${goal}. "id" = Bahasa Indonesia profesional, "en" = English profesional dengan isi yang sama.`;
  const base = `Profil LinkedIn asli (JSON): ${profile}\nVersi saat ini (JSON): ${cur}\n${rules}`;
  if (part === 'headline') return `Buat 3 pilihan HEADLINE LinkedIn baru untuk peran "${prof}" yang BERBEDA dari versi saat ini, masing-masing maksimal 220 karakter.\n${base}\nJawab hanya JSON: {"id":["","",""],"en":["","",""]}`;
  if (part === 'about') return `Tulis ulang bagian TENTANG (About) LinkedIn untuk peran "${prof}" dengan versi yang BERBEDA dari versi saat ini: 120-220 kata, kata ganti orang pertama, paragraf pendek, diakhiri satu kalimat ajakan.\n${base}\nJawab hanya JSON: {"id":"","en":""}`;
  if (part === 'skills') return `Susun ulang 10 KEAHLIAN LinkedIn untuk peran "${prof}", urut dari yang paling relevan, berbeda susunan dari versi saat ini bila bisa; pertahankan yang asli dan relevan, tambah maksimal 4 yang tersirat dari pengalaman.\n${base}\nJawab hanya JSON: {"id":[""],"en":[""]}`;
  return `Tulis ulang DESKRIPSI pengalaman ke-${job + 1} untuk peran "${prof}" dengan versi yang BERBEDA dari versi saat ini: 2-4 poin, tiap poin diawali "• " dan dipisah baris baru, mulai dengan kata kerja aksi, fokus hasil.\n${base}\nJawab hanya JSON: {"id":"","en":""}`;
}
