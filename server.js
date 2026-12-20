// Chỉ cần Node.js 18+, không có thư viện ngoài. Chạy: npm start  (hoặc node server.js)
// Biến môi trường (đều tùy chọn):
//   PORT, ADMIN_PASSWORD (mặc định 123456), OFFLINE_TIMEOUT_MS (mặc định 180000 = 3 phút),
//   DEVICE_KEY (nếu đặt, ESP phải gửi header x-device-key), CORS_ORIGIN (mặc định *), DATA_DIR (thư mục lưu history.json)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const OFFLINE_TIMEOUT_MS = Number(process.env.OFFLINE_TIMEOUT_MS) || 3 * 60 * 1000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '123456';
const DEVICE_KEY = process.env.DEVICE_KEY || '', CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, {recursive: true}); } catch (e) {}          // thư mục dữ liệu chưa có thì tạo
const FILE = path.join(DATA_DIR, 'history.json');
// Ghi file an toàn: ghi ra file tạm rồi đổi tên -> không hỏng file nếu server bị tắt giữa chừng
function writeSafe(file, text) {
  try { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); }
  catch (e) { console.error('Không ghi được ' + file + ': ' + e.message); }
}
const H = 3600e3, DAY = 24 * H, FULL = 85, LOW = 20;
const REPORT_TYPES = ['Thùng hỏng', 'Rác tràn bên ngoài', 'Mùi hôi'];

// ---------- Cơ sở thu gom / xử lý rác (lưu trong facilities.json) ----------
const FAC_FILE = path.join(DATA_DIR, 'facilities.json');
const FAC_TYPES = ['Khu xử lý / Bãi rác', 'Trạm trung chuyển'];
const FAC_SEED = [
  {id: 'fac_khanh_son', name: 'Khu liên hợp xử lý chất thải rắn Khánh Sơn', type: 'Khu xử lý / Bãi rác', address: 'Phường Hòa Khánh, TP. Đà Nẵng', lat: 16.04149, lng: 108.14244, approx: false, note: ''},
  {id: 'fac_le_thanh_nghi', name: 'Trạm trung chuyển rác thải Lê Thanh Nghị', type: 'Trạm trung chuyển', address: '370 Lê Thanh Nghị, phường Hòa Cường Nam, TP. Đà Nẵng', lat: 16.0335, lng: 108.2135, approx: true, note: 'Tọa độ ước lượng khu vực đường Lê Thanh Nghị. Quản trị viên hãy bấm bản đồ để ghim lại chính xác.'},
  {id: 'fac_son_tra', name: 'Trạm trung chuyển rác khu vực Sơn Trà', type: 'Trạm trung chuyển', address: 'Phường Sơn Trà, TP. Đà Nẵng', lat: 16.0835, lng: 108.2290, approx: true, note: 'Tọa độ ước lượng khu vực Nại Hiên Đông. Hãy ghim lại chính xác trên bản đồ.'},
  {id: 'fac_cam_le', name: 'Trạm trung chuyển rác khu vực Cẩm Lệ', type: 'Trạm trung chuyển', address: 'Phường Hòa Xuân, TP. Đà Nẵng', lat: 15.9900, lng: 108.2230, approx: true, note: 'Tọa độ ước lượng phường Hòa Xuân. Hãy ghim lại chính xác trên bản đồ.'}
];
function saveFacs() { writeSafe(FAC_FILE, JSON.stringify(facs, null, 2)); }
let facs;
try { facs = JSON.parse(fs.readFileSync(FAC_FILE, 'utf8')); if (!Array.isArray(facs)) throw 0; }
catch (e) { facs = FAC_SEED.map(f => Object.assign({}, f)); saveFacs(); console.log('Đã tạo ' + FAC_FILE + ' với 4 cơ sở mẫu'); }
function cleanFac(b) {
  const lat = Number(b.lat), lng = Number(b.lng), name = String(b.name || '').trim().slice(0, 120);
  if (!name || !isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return {name, type: FAC_TYPES.includes(b.type) ? b.type : FAC_TYPES[1], address: String(b.address || '').slice(0, 200), lat, lng, approx: b.approx === true, note: String(b.note || '').slice(0, 200)};
}
const FAC_RE = /^\/api\/facilities\/([\w-]+)(\/delete)?$/;
const statusOf = l => l >= FULL ? 'Đầy' : l >= 60 ? 'Sắp đầy' : 'Bình thường';
const newDS = () => ({samples: [], marks: [], bins: {}, last: {}, reports: []});

let real = newDS(), sim = null, dirty = false;
try { real = Object.assign(newDS(), JSON.parse(fs.readFileSync(FILE, 'utf8'))); console.log('Đã nạp ' + FILE); }
catch (e) { console.log('Chưa có (hoặc không đọc được) ' + FILE + ' -> tạo file mới, rỗng'); writeSafe(FILE, JSON.stringify(real)); }
const save = () => writeSafe(FILE, JSON.stringify(real));
setInterval(() => { if (dirty) { save(); dirty = false; } }, 5000);
process.on('SIGTERM', () => { save(); process.exit(); });   // Render gửi SIGTERM khi khởi động lại / deploy
process.on('SIGINT', () => { save(); process.exit(); });

// ---------- Đăng nhập quản trị đơn giản ----------
const tokens = new Map(), fails = {};
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const isAdmin = req => { const t = req.headers['x-admin-token'], e = tokens.get(t); if (e && e > Date.now()) return true; tokens.delete(t); return false; };
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ---------- Ghi dữ liệu ----------
function record(ds, d, t) {
  const f = d.fill_level, p = ds.last[d.bin_id], prev = p ? p.fill : null;
  if (f >= FULL && (prev === null || prev < FULL)) ds.marks.push({t, bin_id: d.bin_id, type: 'full', fill_level: f});
  if (prev !== null && prev >= LOW && f < LOW) ds.marks.push({t, bin_id: d.bin_id, type: 'emptied', fill_level: f});
  const q = ds.last[d.bin_id] = p || {fill: f, stored: null, st: 0};
  if (q.stored === null || Math.abs(f - q.stored) >= 2 || t - q.st >= 10 * 60e3) {
    ds.samples.push({t, bin_id: d.bin_id, fill_level: f}); q.stored = f; q.st = t;
  }
  q.fill = f; ds.bins[d.bin_id] = d;
  if (ds.samples.length > 40000) ds.samples.splice(0, 5000);
  if (ds.marks.length > 5000) ds.marks.splice(0, 500);
}
// Thêm trạng thái online/offline khi trả về web
function view(d, isSim) {
  const seen = isSim && !d.simOffline ? Date.now() : (d.received_at || 0);
  const online = Date.now() - seen < OFFLINE_TIMEOUT_MS;
  return Object.assign({}, d, {online, last_seen: seen, status: online ? statusOf(d.fill_level) : 'Mất kết nối'});
}

// ---------- Phân tích thống kê (không cần API key) ----------
function analyze(ds, live) {
  let end = Date.now();
  if (!live) { end = 0; ds.samples.forEach(s => end = Math.max(end, s.t)); }
  const from = end - 7 * DAY, per = {};
  ds.samples.filter(s => s.t >= from).forEach(s => (per[s.bin_id] = per[s.bin_id] || []).push(s));
  const out = Object.values(ds.bins).map(b => {
    const a = (per[b.bin_id] || []).sort((x, y) => x.t - y.t);
    let up = 0, hrs = 0;
    for (let i = 1; i < a.length; i++) {
      const dt = (a[i].t - a[i - 1].t) / H, d = a[i].fill_level - a[i - 1].fill_level;
      if (dt > 0 && dt <= 6 && d >= 0) { up += d; hrs += dt; }
    }
    const rate = hrs > 0 ? up / hrs : 0;
    const span = a.length ? Math.max(1, (end - a[0].t) / DAY) : 1;
    const mk = ds.marks.filter(m => m.bin_id === b.bin_id && m.t >= from);
    const fulls = mk.filter(m => m.type === 'full'), emp = mk.filter(m => m.type === 'emptied' || m.type === 'collected');
    const waits = fulls.map(f => { const e = emp.find(m => m.t > f.t); return Math.max(0, ((e ? e.t : end) - f.t) / H); });
    const wait = waits.length ? waits.reduce((x, y) => x + y, 0) / waits.length : 0;
    const fpd = fulls.length / span;
    const score = Math.round(Math.min(100, 40 * Math.min(fpd / 2, 1) + 35 * Math.min(rate / 10, 1) + 25 * Math.min(wait / 6, 1)));
    const level = score >= 75 ? 'Quá tải' : score >= 50 ? 'Cao' : 'Ổn định';
    const stat = `điểm ${score}/100, đầy ~${fpd.toFixed(1)} lần/ngày, để đầy TB ${wait.toFixed(1)} giờ`;
    let reco = null;
    if (score >= 75) reco = `${b.name}: quá tải (${stat}). Đề xuất đặt thêm 2 thùng rác gần vị trí này và tăng tần suất thu gom.`;
    else if (score >= 50) reco = `${b.name}: tải cao (${stat}). Đề xuất đặt thêm 1 thùng rác hoặc tăng tần suất thu gom.`;
    else if (wait >= 4) reco = `${b.name}: thùng bị để đầy lâu (TB ${wait.toFixed(1)} giờ). Nên rút ngắn thời gian thu gom.`;
    return {bin_id: b.bin_id, name: b.name, lat: b.lat, lng: b.lng, fill: b.fill_level, score, level,
      fullPerDay: +fpd.toFixed(2), rate: +rate.toFixed(2), avgWait: +wait.toFixed(1),
      etaHours: b.fill_level < FULL && rate > 0 ? +((FULL - b.fill_level) / rate).toFixed(2) : null,
      accumulated: +(up / 100).toFixed(2), collections: mk.filter(m => m.type === 'collected').length, reco};
  }).sort((x, y) => y.score - x.score);
  return {sim: !live, bins: out, recommendations: out.filter(x => x.reco).map(x => x.reco)};
}
// ---------- CHỖ CẮM API KEY AI (tùy chọn, mở rộng sau) ----------
// async function aiExtend(result) {   // đặt biến môi trường ANTHROPIC_API_KEY rồi bỏ comment
//   const r = await fetch('https://api.anthropic.com/v1/messages', {method: 'POST',
//     headers: {'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01'},
//     body: JSON.stringify({model: 'claude-sonnet-4-6', max_tokens: 800,
//       messages: [{role: 'user', content: 'Viết báo cáo ngắn bằng tiếng Việt từ dữ liệu: ' + JSON.stringify(result)}]})});
//   return (await r.json()).content[0].text;
// }

// ---------- Dữ liệu giả lập 7 ngày (tách riêng, không ghi vào history.json) ----------
function makeSim() {
  // [id, tên, lat, lng, tốc độ %/giờ, giờ bị để đầy, pin]
  const defs = [['bin_01','Thùng rác cổng chính',16.0544,108.2022,14,8,82],['bin_02','Thùng rác bãi biển Mỹ Khê',16.0612,108.2475,5,4,64],
    ['bin_03','Thùng rác Cầu Rồng',16.0613,108.2278,2.5,2,null],['bin_04','Thùng rác chợ Hàn',16.0679,108.2243,1,1,45],
    ['bin_05','Thùng rác Bà Nà',16.0017,108.0046,3.5,4,14]];
  const ds = newDS(), end = Date.now(), st = defs.map(() => ({f: 10 + Math.random() * 60, fullAt: null}));
  for (let t = end - 7 * DAY; t <= end; t += 15 * 60e3) defs.forEach(([id, name, lat, lng, rate, wait, bat], i) => {
    const s = st[i], hr = new Date(t).getHours(), k = (hr >= 8 && hr <= 21 ? 1.4 : 0.4) * (0.7 + Math.random() * 0.6);
    s.f = Math.min(100, s.f + rate * 0.25 * k);
    if (s.f >= FULL && s.fullAt === null) s.fullAt = t;
    if (s.fullAt !== null && t - s.fullAt >= wait * H) { s.f = 3 + Math.random() * 8; s.fullAt = null; }
    const f = Math.round(s.f), d = {bin_id: id, name, lat, lng, fill_level: f, status: statusOf(f), updated_at: new Date(t).toISOString()};
    if (bat !== null) d.battery_level = bat;
    record(ds, d, t);
  });
  Object.assign(ds.bins.bin_04, {simOffline: true, received_at: end - 15 * 60e3});   // bin_04 giả lập "mất kết nối"
  return ds;
}

// ---------- HTTP ----------
const CORS = {'Access-Control-Allow-Origin': CORS_ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type, x-admin-token, x-device-key', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'};
const send = (res, code, obj) => { res.writeHead(code, Object.assign({'Content-Type': 'application/json'}, CORS)); code === 204 ? res.end() : res.end(JSON.stringify(obj)); };
function readBody(req, res, cb) {
  let b = '';
  req.on('data', c => { b += c; if (b.length > 20000) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch (e) { send(res, 400, {error: 'JSON không hợp lệ'}); } });
}
const lastReport = {};

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), P = u.pathname, POST = req.method === 'POST', GET = req.method === 'GET';
  const isSim = u.searchParams.has('sim'), ds = isSim ? sim : real;
  if (req.method === 'OPTIONS') return send(res, 204);
  if (P === '/health') { res.writeHead(200, Object.assign({'Content-Type': 'text/plain; charset=utf-8'}, CORS)); return res.end('OK'); }
  if (P === '/healthz') return send(res, 200, {ok: true});

  // --- Công khai ---
  if (P === '/api/bins' && GET) return send(res, 200, ds ? Object.values(ds.bins).map(d => view(d, isSim)) : []);
  if (P === '/api/facilities' && GET) return send(res, 200, facs);
  if (P === '/api/login' && POST) return readBody(req, res, b => {
    const ip = ipOf(req), f = fails[ip] || {n: 0, until: 0};
    if (f.until > Date.now()) return send(res, 429, {error: 'Thử lại sau 1 phút'});
    if (crypto.timingSafeEqual(sha(b.password || ''), sha(ADMIN_PASSWORD))) {
      const t = crypto.randomBytes(24).toString('hex'); tokens.set(t, Date.now() + 12 * H); delete fails[ip];
      return send(res, 200, {token: t});
    }
    f.n++; if (f.n >= 5) { f.until = Date.now() + 60e3; f.n = 0; } fails[ip] = f;
    send(res, 401, {error: 'Sai mật khẩu'});
  });
  if (P === '/api/report' && POST) return readBody(req, res, b => {
    const ip = ipOf(req);
    if (Date.now() - (lastReport[ip] || 0) < 30e3) return send(res, 429, {error: 'Bạn vừa gửi báo cáo, vui lòng đợi 30 giây'});
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!REPORT_TYPES.includes(b.type) || !isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return send(res, 400, {error: 'Báo cáo không hợp lệ'});
    lastReport[ip] = Date.now();
    real.reports.unshift({id: Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), t: Date.now(), type: b.type, lat, lng, note: String(b.note || '').slice(0, 200), resolved: false});
    real.reports = real.reports.slice(0, 500); dirty = true;
    send(res, 200, {ok: true});
  });
  // --- ESP gửi dữ liệu (định dạng JSON giữ nguyên) ---
  if (P === '/api/bin' && POST) {
    if (DEVICE_KEY && req.headers['x-device-key'] !== DEVICE_KEY) return send(res, 401, {error: 'Sai device key'});
    return readBody(req, res, d => {
      if (!d.bin_id) return send(res, 400, {error: 'thiếu bin_id'});
      d.fill_level = Math.max(0, Math.min(100, Number(d.fill_level) || 0));
      d.status = statusOf(d.fill_level);
      d.updated_at = d.updated_at || new Date().toISOString();
      d.received_at = Date.now();
      if (d.battery_level == null || !isFinite(Number(d.battery_level))) delete d.battery_level;
      else d.battery_level = Math.max(0, Math.min(100, Number(d.battery_level)));
      record(real, d, Date.now()); dirty = true;
      console.log(new Date().toLocaleTimeString(), d.bin_id, d.fill_level + '%', d.battery_level != null ? 'pin ' + d.battery_level + '%' : '');
      send(res, 200, {ok: true});
    });
  }

  // --- Quản trị (cần x-admin-token) ---
  if (['/api/analysis', '/api/reports', '/api/sim7d'].includes(P) || /^\/api\/(bin|report)\/[\w-]+\/(collected|resolve)$/.test(P) || (P === '/api/facilities' && POST) || FAC_RE.test(P)) {
    if (!isAdmin(req)) return send(res, 401, {error: 'Cần đăng nhập quản trị'});
    if (P === '/api/analysis' && GET) return send(res, 200, ds ? analyze(ds, !isSim) : {sim: true, bins: [], recommendations: []});
    if (P === '/api/reports' && GET) return send(res, 200, real.reports);
    if (P === '/api/sim7d' && POST) { sim = makeSim(); return send(res, 200, {ok: true}); }
    if (P === '/api/facilities' && POST) return readBody(req, res, b => {
      const f = cleanFac(b); if (!f) return send(res, 400, {error: 'Thông tin cơ sở không hợp lệ'});
      f.id = 'fac_' + Date.now().toString(36); facs.push(f); saveFacs(); send(res, 200, f);
    });
    const fm = P.match(FAC_RE);
    if (fm && POST) {
      const i = facs.findIndex(x => x.id === fm[1]); if (i < 0) return send(res, 404, {error: 'Không thấy cơ sở'});
      if (fm[2]) { facs.splice(i, 1); saveFacs(); return send(res, 200, {ok: true}); }
      return readBody(req, res, b => {
        const f = cleanFac(Object.assign({}, facs[i], b)); if (!f) return send(res, 400, {error: 'Thông tin cơ sở không hợp lệ'});
        f.id = facs[i].id; facs[i] = f; saveFacs(); send(res, 200, f);
      });
    }
    const m = P.match(/^\/api\/(bin|report)\/([\w-]+)\/(collected|resolve)$/);
    if (m && POST && m[1] === 'report') {
      const r = real.reports.find(x => x.id === m[2]); if (!r) return send(res, 404, {error: 'Không thấy báo cáo'});
      r.resolved = true; r.resolved_at = Date.now(); dirty = true; return send(res, 200, {ok: true});
    }
    if (m && POST && m[1] === 'bin') {   // "Đã thu gom xong": reset mức đầy + lưu sự kiện thu gom
      const b = ds && ds.bins[m[2]]; if (!b) return send(res, 404, {error: 'Không thấy thùng rác'});
      const t = Date.now();
      ds.marks.push({t, bin_id: b.bin_id, type: 'collected', fill_level: b.fill_level});
      record(ds, Object.assign({}, b, {fill_level: 0, status: 'Bình thường', updated_at: new Date(t).toISOString()}), t);
      if (ds === real) dirty = true;
      return send(res, 200, {ok: true});
    }
    return send(res, 404, {error: 'Not found'});
  }

  // --- File web ---
  const file = path.join(__dirname, 'public', P === '/' ? 'index.html' : path.basename(P));
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain'});
    res.end(data);
  });
}).listen(PORT, '0.0.0.0', () => console.log('Dashboard: http://localhost:' + PORT + ' | mật khẩu quản trị: ' + (process.env.ADMIN_PASSWORD ? '(từ ADMIN_PASSWORD)' : ADMIN_PASSWORD) + ' | offline sau ' + OFFLINE_TIMEOUT_MS / 1000 + 's'));
// Không để server sập vì một lỗi bất ngờ
process.on('uncaughtException', e => console.error('Lỗi không mong muốn:', e));
process.on('unhandledRejection', e => console.error('Promise bị lỗi:', e));
if ((process.env.RENDER || process.env.RAILWAY_ENVIRONMENT) && ADMIN_PASSWORD === '123456')
  console.warn('CẢNH BÁO: đang dùng mật khẩu mặc định 123456 trên Internet. Hãy đặt biến môi trường ADMIN_PASSWORD!');
