// Kho proxy (data/proxies.json): dán sẵn proxy, thêm tài khoản thì tool tự chia, mỗi proxy tối đa getMax() tài khoản.
// Tài khoản vẫn giữ chuỗi proxy của riêng nó (acc.proxy). Kho nối với tài khoản bằng ip:port + user (keyOf).
// Mục trong kho: { id, proxy, geo?, alive: true | false | null (chưa biết), at }.
const crypto = require('crypto');
const { parseProxy, proxyName } = require('./proxy');

const keys = new Map(); // chuỗi proxy -> khoá, tính 1 lần
function keyOf(raw) {
  if (!raw) return '';
  if (!keys.has(raw)) {
    let k = '';
    try { const p = parseProxy(raw); k = `${p.server.replace(/^\w+:\/\//, '').toLowerCase()}|${p.username || ''}`; } catch {}
    keys.set(raw, k);
  }
  return keys.get(raw);
}
const TRY_TTL = 10 * 60 * 1000;
const CHECK_PARALLEL = 4;

// deps: { items, save, getAccounts, getMax, setProxy, saveAcc, tick, reach, isOnline, findGeo, stopping }
function createPool(deps) {
  const list = deps.items, A = deps.getAccounts;
  const accKey = (a) => keyOf(a.nextProxy || a.proxy); // đang chờ đổi thì tính cho proxy mới
  const find = (raw) => { const k = keyOf(raw); return k ? list.find((p) => keyOf(p.proxy) === k) : undefined; };
  const usersOf = (p) => A().filter((a) => accKey(a) === keyOf(p.proxy));
  function loads() {
    const m = new Map();
    for (const a of A()) { const k = accKey(a); if (k) m.set(k, (m.get(k) || 0) + 1); }
    return m;
  }

  // ---- Dò sống / chết và quốc gia, vài proxy một lúc ----
  const waiting = [], running = new Set();
  const checking = (p) => running.has(p) || waiting.includes(p);
  function check(ps) {
    for (const p of ps) if (!checking(p)) waiting.push(p);
    pump();
  }
  function pump() {
    while (waiting.length && running.size < CHECK_PARALLEL && !deps.stopping()) {
      const p = waiting.shift(), raw = p.proxy;
      if (!list.includes(p)) continue;
      running.add(p);
      (async () => {
        const ok = await deps.reach(raw);
        if (!ok && !(await deps.isOnline())) return; // máy mất mạng: chưa kết luận proxy chết
        if (p.proxy !== raw) return;
        p.alive = ok;
        if (ok) await deps.findGeo(p);
      })().catch(() => {}).finally(() => { p.at = Date.now(); running.delete(p); deps.save(); pump(); });
    }
  }
  function mark(raw, alive) {
    const p = find(raw);
    if (p && p.proxy === raw && p.alive !== alive) { p.alive = alive; deps.save(); }
  }

  function add(raw) {
    const p = { id: crypto.randomUUID(), proxy: raw, alive: null, at: 0 };
    list.push(p);
    return p;
  }
  // Proxy đang gắn trên tài khoản mà chưa có trong kho thì đưa vào.
  function sync() {
    const have = new Set(list.map((p) => keyOf(p.proxy))), fresh = [];
    for (const a of A()) {
      const k = accKey(a);
      if (k && !have.has(k)) { have.add(k); fresh.push(add(a.nextProxy || a.proxy)); }
    }
    if (fresh.length) { deps.save(); check(fresh); }
  }

  // Chia n chỗ: proxy ít tài khoản nhất trước, bỏ qua proxy chết và proxy đã đầy. Hết chỗ thì trả về null cho các suất còn lại.
  // more = proxy sắp được gắn thêm ngoài phần chia này; skip = khoá không được dùng.
  function assign(n, more = [], skip = '') {
    const load = loads(), max = deps.getMax(), out = [];
    for (const raw of more) load.set(keyOf(raw), (load.get(keyOf(raw)) || 0) + 1);
    const use = list.filter((p) => p.alive !== false && keyOf(p.proxy) !== skip).map((p) => ({ p, n: load.get(keyOf(p.proxy)) || 0 }));
    for (let i = 0; i < n; i++) {
      const best = use.reduce((b, x) => (x.n < max && (!b || x.n < b.n) ? x : b), null);
      if (best) best.n++;
      out.push(best ? best.p.proxy : null);
    }
    return { out, free: use.reduce((s, x) => s + Math.max(0, max - x.n), 0), over: [...new Set(more)].filter((raw) => load.get(keyOf(raw)) > max).map(proxyName) };
  }
  // Giao diện gửi 'pool:auto' (tự lấy), 'pool:<id>' (chọn trong kho) hoặc chuỗi proxy. Trả về chuỗi proxy, sai thì báo lỗi.
  function resolve(v, acc) {
    const s = String(v || '').trim();
    if (s === 'pool:auto') {
      const [raw] = assign(1, [], acc ? accKey(acc) : '').out;
      if (!raw) throw new Error('Kho proxy không còn chỗ trống');
      return raw;
    }
    if (s.startsWith('pool:')) {
      const p = list.find((x) => x.id === s.slice(5));
      if (!p) throw new Error('Proxy này không còn trong kho');
      return p.proxy;
    }
    parseProxy(s);
    return s;
  }

  // Tài khoản đang chạy dở lúc đổi proxy: rảnh thì mới chuyển (gọi từ tick).
  function applyNext() {
    let n = 0;
    for (const a of A()) {
      if (!a.nextProxy) continue;
      try { if (deps.setProxy(a, a.nextProxy, a.status !== 'login')) n++; } catch { delete a.nextProxy; }
    }
    if (n) deps.saveAcc();
  }
  // Thay proxy của một mục trong kho, mọi tài khoản đang dùng nó đổi theo.
  function replace(p, raw, geo) {
    const users = usersOf(p), wait = [];
    p.proxy = raw; p.alive = true; p.at = Date.now(); p.geo = geo || undefined;
    for (const a of users) if (!deps.setProxy(a, raw, a.status !== 'login')) { a.nextProxy = raw; wait.push(a.name); }
    deps.save();
    deps.saveAcc();
    deps.tick();
    return { count: users.length, wait };
  }

  const tried = new Map(); // chuỗi proxy -> { at, geo }: vừa dò là vào được
  async function tryProxy(raw) {
    const t = tried.get(raw);
    if (t && Date.now() - t.at < TRY_TTL) return t;
    if (!(await deps.reach(raw))) throw new Error((await deps.isOnline()) ? `Không vào được muse.ai qua ${proxyName(raw)}. Proxy chết hoặc sai user, mật khẩu` : 'Máy đang mất mạng, chưa dò được proxy');
    const x = { proxy: raw };
    await deps.findGeo(x);
    const r = { at: Date.now(), geo: x.geo };
    tried.set(raw, r);
    return r;
  }
  const DUP = 'Proxy này đã có trong kho';

  const view = () => {
    const load = loads(), names = new Map();
    for (const p of list) names.set(proxyName(p.proxy), (names.get(proxyName(p.proxy)) || 0) + 1);
    return list.map((p) => {
      const name = proxyName(p.proxy), user = keyOf(p.proxy).split('|')[1] || '';
      return { id: p.id, name: names.get(name) > 1 && user ? `${name} (…${user.slice(-4)})` : name, hasUser: !!user, cc: p.geo?.cc || null, ip: p.geo?.ip || null, alive: p.alive, checking: checking(p), used: load.get(keyOf(p.proxy)) || 0 };
    });
  };

  function install(app) {
    const wrap = (fn) => async (req, res) => { try { res.json(await fn(req.body || {}, req)); } catch (e) { res.status(e.code || 400).json({ error: e.message }); } };
    const get = (id) => { const p = list.find((x) => x.id === id); if (!p) throw Object.assign(new Error('Proxy này không còn trong kho'), { code: 404 }); return p; };
    // Dán nhiều proxy. Dòng sai trả lại để người dùng sửa, dòng trùng thì bỏ qua.
    app.post('/api/proxies', wrap(({ text = '' }) => {
      const fresh = [], bad = [];
      let dup = 0;
      for (const l of String(text).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        try { parseProxy(l); } catch (e) { bad.push({ line: l, error: e.message }); continue; }
        if (find(l)) dup++; else fresh.push(add(l));
      }
      if (fresh.length) { deps.save(); check(fresh); }
      return { added: fresh.length, dup, bad };
    }));
    // stale = chỉ dò proxy chưa rõ, đang chết hoặc đã lâu chưa dò.
    app.post('/api/proxies/check', wrap(({ stale }) => {
      const ps = list.filter((p) => !stale || Date.now() - (p.at || 0) > (p.alive ? 30 : 1) * 60000);
      check(ps);
      return { count: ps.length };
    }));
    app.post('/api/proxies/try', wrap(async ({ proxy }) => {
      const raw = String(proxy || '').trim();
      if (!parseProxy(raw)) throw new Error('Chưa nhập proxy');
      if (find(raw)) throw new Error(DUP);
      const t = await tryProxy(raw);
      return { name: proxyName(raw), cc: t.geo?.cc || null, ip: t.geo?.ip || null };
    }));
    // Đổi A thành B: B phải là proxy mới, chưa có trong kho.
    app.post('/api/proxies/:id/swap', wrap(async ({ proxy }, req) => {
      const raw = String(proxy || '').trim();
      get(req.params.id);
      if (!parseProxy(raw)) throw new Error('Chưa nhập proxy');
      if (find(raw)) throw new Error(DUP);
      const t = await tryProxy(raw);
      if (find(raw)) throw new Error(DUP); // vừa được thêm trong lúc dò
      return replace(get(req.params.id), raw, t.geo);
    }));
    app.post('/api/proxies/:id/password', wrap(async ({ password }, req) => {
      const p = get(req.params.id), old = p.proxy, o = parseProxy(old), pass = String(password || '').trim();
      if (!o.username) throw new Error('Proxy này không có user, mật khẩu');
      if (!pass) throw new Error('Chưa nhập mật khẩu');
      const raw = `${o.server.replace(/^http:\/\//, '')}:${o.username}:${pass}`;
      parseProxy(raw);
      const t = await tryProxy(raw);
      if (get(req.params.id).proxy !== old) throw new Error('Proxy vừa bị đổi, thử lại');
      return replace(p, raw, t.geo);
    }));
    app.post('/api/proxies/:id/delete', wrap((b, req) => {
      const p = get(req.params.id), users = usersOf(p);
      if (users.length) throw new Error(`Đang có ${users.length} tài khoản dùng proxy này: ${users.slice(0, 5).map((a) => a.name).join(', ')}${users.length > 5 ? '…' : ''}`);
      list.splice(list.indexOf(p), 1);
      deps.save();
      return { ok: true };
    }));
    app.get('/api/proxies/:id/secret', (req, res) => {
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return res.status(403).json({ error: 'Không được phép' });
      const p = list.find((x) => x.id === req.params.id);
      if (!p) return res.status(404).json({ error: 'Không tìm thấy' });
      res.set('Cache-Control', 'no-store').json({ value: p.proxy });
    });
  }
  return { sync, check, mark, assign, resolve, applyNext, view, install, find, keyOf, idOf: (a) => find(a.nextProxy || a.proxy)?.id || null, checkingCount: () => waiting.length + running.size, isDead: (raw) => find(raw)?.alive === false };
}
module.exports = { createPool, keyOf };
