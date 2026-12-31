// Tự đăng nhập muse.ai bằng email + mật khẩu và/hoặc link lấy mã OTP — tách riêng khỏi phần còn lại của tool.
//
// • Tạm tắt tính năng: đặt ENABLED = false (khởi động lại tool). Mục "Nhiều tài khoản" trong
//   cửa sổ Thêm tài khoản sẽ ẩn; nút Kiểm tra gặp tài khoản mất đăng nhập thì mở cửa sổ để đăng nhập bằng tay.
// • Bỏ hẳn hoặc đổi cơ chế khác: xoá / thay file này. server.js chỉ gọi install(app, deps) nếu file có mặt và ENABLED = true.
//
// Thông tin đăng nhập (email, mật khẩu, link OTP) lưu cùng cookie trong data/accounts.json trên máy này.

const ENABLED = true;

const crypto = require('crypto');
const { chromium } = require('playwright');
const { MUSE_URL, INPUT_SEL, USER_AGENT, labelWindow } = require('./muse');
const { isProxy, parseProxy, proxyOpt, proxyMsg, gotoVia } = require('./proxy');

// Đọc mã OTP mới nhất trên trang lấy mã (VD otp.haiproxy.top/read?...). Trang dựng bằng JS nên phải mở bằng trình duyệt.
// Trả về { code, stamp } — stamp là dòng "Use code … · giờ" để biết mã đã đổi chưa.
async function readOtp(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(1000);
    const r = await page.evaluate(() => {
      const t = document.body.innerText;
      const box = document.querySelector('#otpBox');
      const code = (box && (box.textContent.match(/\b\d{6}\b/) || [])[0]) || (t.match(/\b(\d{6})\b/) || [])[1] || null;
      const stamp = (t.match(/Use code[^\n]*/i) || [])[0] || code || '';
      return { code, stamp };
    });
    if (r.code) return r;
  }
  return { code: null, stamp: '' };
}

// Link hộp thư kiểu Mailluna: https://mailluna.io.vn/<email>_read_mailbox_otp. Trang này lấy thư từ /public/messages (JSON),
// nên đọc thẳng ở đó, không cần mở trang. Hộp thư tempmail.plus (https://tempmail.plus/en/?<email>) cũng vậy, ở /api/mails.
// Trả về địa chỉ JSON, null nếu không phải loại link này.
function mailboxApi(url) {
  const t = /^https?:\/\/(?:www\.)?tempmail\.plus\/[^?#]*\?([^&#=]+(?:@|%40)[^&#=]+)/i.exec(url || '');
  if (t) {
    let email = t[1];
    try { email = decodeURIComponent(email); } catch {}
    return `https://tempmail.plus/api/mails?email=${encodeURIComponent(email)}&limit=20&epin=`;
  }
  const m = /^(https?:\/\/[^/]+)\/([^/?#]+)_read_mailbox_otp\/?(?:[?#].*)?$/i.exec(url || '');
  if (!m) return null;
  let email = m[2];
  try { email = decodeURIComponent(email); } catch {}
  return `${m[1]}/public/messages?email=${encodeURIComponent(email)}&limit=50`;
}
// Thư mới nhất có mã 6 số. Có thư của Meta / Muse thì chỉ xét các thư đó, để không lấy nhầm mã của dịch vụ khác.
function pickOtp(messages) {
  const all = (messages || []).map((m) => ({ ...m, code: (/(?<!\d)\d{6}(?!\d)/.exec(`${m.otp || ''} ${m.subject || ''}`) || [])[0] })).filter((m) => m.code);
  const ours = all.filter((m) => /\b(meta|muse|facebook|instagram)/i.test(`${m.sender || ''} ${m.subject || ''}`));
  const top = (ours.length ? ours : all).sort((a, b) => (b.received_at || 0) - (a.received_at || 0))[0];
  return top ? { code: top.code, stamp: `${top.id || ''}|${top.received_at || ''}|${top.code}` } : { code: null, stamp: '' };
}
async function readMailbox(request, api) {
  const r = await request.get(api, { headers: { Accept: 'application/json' }, timeout: 20000 });
  const d = await r.json().catch(() => null);
  // tempmail.plus: danh sách ở mail_list, tên trường khác Mailluna.
  if (r.ok() && d && d.result !== false && Array.isArray(d.mail_list)) {
    return pickOtp(d.mail_list.map((m) => ({ id: m.mail_id, sender: `${m.from_name || ''} ${m.from_mail || ''}`, subject: m.subject, received_at: m.timestamp })));
  }
  if (d && d.result === false) throw new Error('tempmail.plus không cho đọc hộp thư (có thể hộp thư đặt mã PIN hoặc sai địa chỉ)');
  if (!r.ok() || !d || !Array.isArray(d.messages)) throw new Error(`hộp thư trả lỗi ${(d && d.error) || r.status()}`);
  return pickOtp(d.messages);
}

// Đóng các popup Muse hay hiện sau khi đăng nhập (giới thiệu, "Kết nối với Muse"…): bấm Esc, rồi nút X/Đóng nếu còn.
async function closePopups(page) {
  const open = page.locator('[role="dialog"][data-state="open"], [data-slot="dialog-overlay"][data-state="open"]');
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(1500); // popup thường hiện trễ một chút
    if (!(await open.count().catch(() => 0))) return;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(800);
    if (!(await open.count().catch(() => 0))) continue;
    const x = page.locator('[role="dialog"] button[aria-label="Đóng"], [role="dialog"] button[aria-label="Close"]').first();
    await x.click({ timeout: 2000 }).catch(() => {});
  }
}

// Tự đăng nhập muse.ai bằng email + mật khẩu và/hoặc link lấy OTP, trong cửa sổ Chromium hiện lên màn hình.
// Bước nào tool không tự làm được thì cửa sổ vẫn mở để người dùng làm tiếp; vào được ô chat là xong.
// Trả về cookie (JSON). log(msg) báo tiến độ.
// Xếp cửa sổ thứ `slot` trong `slots` cửa sổ cạnh nhau theo chiều ngang, không đè lên nhau.
async function placeWindow(page, slot, slots) {
  const scr = await page.evaluate(() => ({ x: screen.availLeft || 0, y: screen.availTop || 0, w: screen.availWidth, h: screen.availHeight })).catch(() => null);
  if (!scr) return;
  const w = Math.floor(scr.w / slots);
  const cdp = await page.context().newCDPSession(page);
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: scr.x + slot * w, top: scr.y, width: w, height: scr.h } });
  await cdp.detach().catch(() => {});
}

// Meta bắt xác minh "Confirm you're human" (trang checkpoint) → tool không tự vượt qua, đóng và báo lỗi.
const CHECKPOINT_TEXT = /Confirm you.?re human|Xác nhận bạn là người|xác minh bạn là người/i;
async function isCheckpoint(page) {
  if (/\/checkpoints?\//i.test(page.url())) return true;
  return page.getByText(CHECKPOINT_TEXT).first().isVisible().catch(() => false);
}

async function autoLogin({ email, password, otpUrl, log = () => {}, timeoutMs = 5 * 60000, slot = 0, slots = 1, ctl = {}, who, proxy }) {
  const b = await chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled'] });
  ctl.browser = b; // để người dùng dừng / bỏ qua giữa chừng
  try {
    if (ctl.cancelled) throw new Error('Đã dừng đăng nhập');
    const ctx = await b.newContext({ viewport: null, locale: 'vi-VN', userAgent: USER_AGENT, ...proxyOpt(proxy) });
    await labelWindow(ctx, who, 'login');
    const page = await ctx.newPage();
    await placeWindow(page, slot, slots).catch(() => {});
    const closed = () => !b.isConnected() || page.isClosed();
    const box = mailboxApi(otpUrl), otpPage = otpUrl && !box ? await ctx.newPage() : null;
    const readCode = box ? () => readMailbox(ctx.request, box) : otpPage ? () => readOtp(otpPage, otpUrl) : null;
    let lastStamp = '';
    if (readCode) {
      lastStamp = (await readCode().catch(() => ({}))).stamp || ''; // mã cũ, để không dùng nhầm
      await page.bringToFront();
    }

    log('Mở muse.ai, nhập email');
    // Không chờ "networkidle": Muse luôn giữ kết nối mở nên sẽ phải chờ hết giờ. Ô email hiện là gõ ngay.
    await gotoVia(page, MUSE_URL, proxy).catch((e) => { if (e.proxy) throw e; });
    const emailBox = page.locator('input[autocomplete~="username"], input[placeholder*="email" i]').first();
    const codeBox = page.locator('input[autocomplete="one-time-code"]').first();
    const passBox = page.locator('input[type="password"]').first();
    const chat = page.locator(INPUT_SEL).first();
    const nextScreen = () => Promise.any([codeBox, passBox, chat].map((l) => l.waitFor({ state: 'visible', timeout: 8000 }))).then(() => true, () => false);
    await emailBox.waitFor({ state: 'visible', timeout: 30000 });
    // Trang vừa hiện có thể xoá ô / bỏ qua Enter khi chưa tải xong script → gõ, kiểm tra, chưa qua bước sau thì gõ lại.
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (closed()) throw new Error('Đã đóng cửa sổ đăng nhập');
      if (!(await emailBox.isVisible().catch(() => false))) break; // đã sang bước sau
      if ((await emailBox.inputValue().catch(() => '')) !== email) {
        await emailBox.click();
        await emailBox.fill('');
        await emailBox.pressSequentially(email, { delay: 30 });
        await page.waitForTimeout(800);
        if ((await emailBox.inputValue().catch(() => '')) !== email) continue;
      }
      await emailBox.press('Enter');
      if (await nextScreen()) break;
      log(`Muse chưa nhận email, thử lại (${attempt}/4)`);
    }
    let passTyped = false, switchTried = false;
    const usedCodes = new Set();
    const end = Date.now() + timeoutMs;

    while (Date.now() < end) {
      if (closed()) throw new Error('Đã đóng cửa sổ đăng nhập');
      const cookies = await ctx.cookies().catch(() => []);
      if ((await chat.isVisible().catch(() => false)) && cookies.some((c) => c.name === 'hatch_sess')) {
        log('Đã vào trang chat, đóng các popup');
        await closePopups(page);
        // Xác nhận: tải lại trang mà vẫn vào thẳng ô chat (không quay về màn hình đăng nhập) là đăng nhập thật.
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        const ok = await chat.waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false);
        if (!ok || (await emailBox.isVisible().catch(() => false))) throw new Error('Tải lại trang thì Muse đòi đăng nhập lại — chưa lưu được phiên đăng nhập');
        await closePopups(page);
        log('Đã xác nhận đăng nhập, lưu cookie và đóng trình duyệt');
        const all = (await ctx.cookies()).filter((c) => /muse\.ai$/.test(c.domain.replace(/^\./, '')));
        return JSON.stringify(all.map((c) => ({ ...c, expirationDate: c.expires > 0 ? c.expires : undefined })));
      }

      // Màn hình nhập mật khẩu
      if (password && !passTyped && (await passBox.isVisible().catch(() => false))) {
        log('Nhập mật khẩu');
        passTyped = true;
        await passBox.fill(password, { timeout: 5000 }).catch(() => {});
        await passBox.press('Enter', { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(4000);
        continue;
      }

      // Màn hình nhập mã
      if (await codeBox.isVisible().catch(() => false)) {
        // Có mật khẩu → thử chuyển sang đăng nhập bằng mật khẩu trước.
        if (password && !passTyped && !switchTried) {
          switchTried = true;
          // Kiểu mới: nút "Dùng mật khẩu" nằm ngay dưới ô nhập mã, bấm là ra ô mật khẩu.
          const usePass = page.getByRole('button', { name: /^(Dùng mật khẩu|Use( your)? password)$/i }).first();
          if (await usePass.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
            log('Chọn đăng nhập bằng mật khẩu');
            for (let i = 0; i < 3 && !(await passBox.isVisible().catch(() => false)); i++) {
              await usePass.click({ timeout: 5000 }).catch(() => {});
              await passBox.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            }
            continue;
          }
          const other = page.getByRole('button', { name: /Thử cách khác|Try another way/i }).first();
          if (await other.isVisible().catch(() => false)) {
            await other.click({ timeout: 5000 }).catch(() => {});
            await page.waitForTimeout(2000);
            const opt = page.getByText(/mật khẩu|password/i).first();
            if (await opt.isVisible().catch(() => false)) {
              log('Chọn đăng nhập bằng mật khẩu');
              await opt.click({ timeout: 5000 }).catch(() => {});
              await page.getByRole('button', { name: /^(Tiếp tục|Tiếp|Continue|Next)$/i }).first().click({ timeout: 5000 }).catch(() => {});
              await page.waitForTimeout(3000);
              continue;
            }
            log('Tài khoản này không có lựa chọn mật khẩu, dùng mã OTP');
            await page.getByRole('button', { name: /^(Tiếp tục|Continue)$/i }).first().click({ timeout: 5000 }).catch(() => {});
            await page.waitForTimeout(3000);
            continue;
          }
        }
        if (!readCode) {
          log('Muse cần mã OTP nhưng không có link lấy mã — nhập mã trong cửa sổ');
          await page.waitForTimeout(3000);
          continue;
        }
        log('Chờ mã OTP mới…');
        let got = null, why = '';
        for (let i = 0; i < 30 && !got && !closed(); i++) {
          const r = await readCode().then((x) => { why = ''; return x; }, (e) => { why = e.message.split('\n')[0]; return {}; });
          if (r.code && r.stamp !== lastStamp && !usedCodes.has(r.code)) got = r;
          else await page.waitForTimeout(4000);
        }
        if (!got) throw new Error('Chờ 2 phút không thấy mã OTP mới trên link lấy mã' + (why ? `: ${why}` : ''));
        lastStamp = got.stamp;
        usedCodes.add(got.code);
        await page.bringToFront();
        log('Nhập mã OTP');
        // Muse thường tự gửi ngay khi đủ 6 số → trang chuyển đi, nút "Tiếp" biến mất. Mọi thao tác sau đó đều chờ ngắn và bỏ qua nếu không còn.
        await codeBox.fill(got.code, { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(1500);
        if (await codeBox.isVisible().catch(() => false)) {
          const remember = page.getByRole('checkbox').first();
          if (await remember.isVisible().catch(() => false)) await remember.check({ timeout: 3000 }).catch(() => {});
          const next = page.getByRole('button', { name: /^(Tiếp|Tiếp tục|Continue|Next)$/i }).first();
          if (await next.isVisible().catch(() => false)) await next.click({ timeout: 3000 }).catch(() => {});
          else await codeBox.press('Enter', { timeout: 3000 }).catch(() => {});
        }
        await page.waitForTimeout(3000);
        continue;
      }
      if (await isCheckpoint(page)) throw Object.assign(new Error('Meta bắt xác minh tài khoản (checkpoint “Confirm you\'re human”) — tài khoản cần được xác minh thủ công'), { checkpoint: true });
      await page.waitForTimeout(1500);
    }
    throw new Error('Hết thời gian chờ đăng nhập (có thể Muse hỏi thêm bước khác — xem cửa sổ)');
  } finally {
    await b.close().catch(() => {});
  }
}

// Một dòng danh sách: email | mật khẩu | link OTP | proxy (phần nào không có thì bỏ trống/bỏ qua).
function parseAccLine(line) {
  const parts = line.split('|').map((x) => x.trim());
  const email = parts.shift();
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) return null;
  let password = '', otpUrl = '', proxy = '';
  for (const x of parts) {
    if (!x) continue;
    if (isProxy(x)) { try { parseProxy(x); } catch { return null; } proxy = x; }
    else if (/^https?:\/\//i.test(x)) otpUrl = x; else if (!password) password = x;
  }
  return { email, password, otpUrl, proxy };
}

// Gắn API vào server. deps: { getAccounts, saveAcc, busy, tick, dropSession, checkAccount, clearStrikes, getParallel }
// Trả về { loginState } — tiến độ đăng nhập để giao diện hiển thị.
function install(app, deps) {
  const { saveAcc, busy, tick, dropSession, checkAccount, clearStrikes, getParallel } = deps;
  const A = deps.getAccounts;

  // Đọc danh sách dán vào và chia proxy trong kho cho tài khoản mới chưa ghi proxy, theo thứ tự từ trên xuống.
  // Email đã có trong tool thì giữ proxy cũ, trừ khi dòng đó ghi proxy khác. short = tài khoản không còn proxy để chia.
  function planBulk(text) {
    const bad = [], items = [], seen = new Map();
    String(text).split(/\r?\n/).forEach((l, i) => {
      const line = l.trim();
      if (!line) return;
      const p = parseAccLine(line);
      if (!p) return bad.push({ i, text: line.slice(0, 60) });
      const key = p.email.toLowerCase(), was = seen.get(key);
      if (was) { // một email dán 2 lần: gộp lại, dòng sau bổ sung cho dòng trước
        was.lines.push(i);
        for (const k of ['password', 'otpUrl', 'proxy']) if (p[k]) was.p[k] = p[k];
        return;
      }
      const acc = A().find((a) => (a.email || '').toLowerCase() === key) || A().find((a) => !a.email && (a.name || '').trim().toLowerCase() === key);
      const it = { lines: [i], p, acc };
      seen.set(key, it);
      items.push(it);
    });
    const keyOf = deps.pool.keyOf, need = items.filter((x) => !x.acc && !x.p.proxy);
    const own = items.filter((x) => x.p.proxy && !(x.acc && keyOf(x.acc.nextProxy || x.acc.proxy) === keyOf(x.p.proxy)));
    const { out, free, over } = deps.pool.assign(need.length, own.map((x) => x.p.proxy));
    need.forEach((x, i) => { x.auto = out[i]; });
    return { items, bad, own: own.length, pool: out.filter(Boolean).length, short: need.filter((x) => !x.auto), free, over };
  }
  // Xem trước khi thêm. Không trả mật khẩu hay proxy về.
  app.post('/api/accounts/bulk-plan', (req, res) => {
    const r = planBulk((req.body || {}).text || '');
    res.json({ added: r.items.filter((x) => !x.acc).length, updated: r.items.filter((x) => x.acc).length, bad: r.bad.map((x) => x.i), own: r.own, pool: r.pool, free: r.free, over: r.over, checking: deps.pool.checkingCount(), short: r.short.map((x) => ({ email: x.p.email, lines: x.lines })) });
  });

  // Thêm nhiều tài khoản một lượt. Body: { text, group, direct }. Email đã có thì cập nhật mật khẩu/link.
  // direct = số tài khoản thiếu proxy mà người dùng đồng ý cho dùng mạng máy; thiếu nhiều hơn số đó thì không thêm gì.
  app.post('/api/accounts/bulk', (req, res) => {
    const { text = '', group = '', direct = 0 } = req.body || {};
    const plan = planBulk(text);
    if (plan.short.length > (+direct || 0)) return res.status(409).json({ error: `Thiếu proxy cho ${plan.short.length} tài khoản, chưa thêm gì` });
    const bad = plan.bad.map((x) => x.text), ids = [];
    let added = 0, updated = 0;
    for (const { p, acc: old, auto } of plan.items) {
      let acc = old;
      if (acc) {
        acc.email = p.email;
        if (p.password) acc.password = p.password;
        if (p.otpUrl) acc.otpUrl = p.otpUrl;
        if (p.proxy && !deps.setProxy(acc, p.proxy, false)) { bad.push(`${p.email}: đang bận, chưa đổi proxy`); }
        if (group.trim()) acc.group = group.trim();
        updated++;
      } else {
        acc = { id: crypto.randomUUID(), name: p.email, email: p.email, password: p.password, otpUrl: p.otpUrl, proxy: p.proxy || auto || '', group: group.trim(), cookie: '', enabled: true, status: 'invalid', lastError: 'Chưa đăng nhập', done: 0 };
        A().push(acc);
        added++;
      }
      ids.push(acc.id);
    }
    saveAcc();
    res.json({ added, updated, bad, ids });
  });

  // Đăng nhập hàng loạt: mỗi tài khoản một cửa sổ Chromium hiện lên, tool tự điền email/mật khẩu/mã OTP.
  // Một "đợt" gồm mọi tài khoản được thêm vào khi đợt đó chưa xong.
  const waiting = []; // { acc, prev } chờ tới lượt
  const running = new Map(); // accountId -> { ctl, slot }
  const usedSlots = new Set(); // vị trí cửa sổ trên màn hình
  let paused = false, total = 0, done = 0, stopped = 0, failed = [];
  const idle = () => !waiting.length && !running.size;
  // Trả tài khoản về trạng thái trước khi đăng nhập (người dùng dừng / bỏ qua).
  const restore = (acc, prev) => { acc.status = prev.status; acc.lastError = prev.lastError; acc.loginMsg = null; };

  function pumpLogin() {
    while (!paused && running.size < getParallel() && waiting.length) {
      const { acc, prev } = waiting.shift();
      if (!A().includes(acc)) { total--; continue; } // đã bị xoá khi đang chờ
      let slot = 0;
      while (usedSlots.has(slot)) slot++;
      usedSlots.add(slot);
      const ctl = { cancelled: false };
      running.set(acc.id, { ctl, slot });
      busy.add(acc.id);
      acc.status = 'login'; acc.lastError = null; acc.loginMsg = 'Đang mở trình duyệt…';
      autoLogin({ email: acc.email, password: acc.password, otpUrl: acc.otpUrl, log: (m) => { acc.loginMsg = m; }, slot, slots: Math.max(getParallel(), slot + 1), ctl, who: deps.who(acc), proxy: acc.proxy })
        .then(async (cookie) => {
          acc.cookie = cookie; acc.status = 'new'; acc.lastError = null; acc.usage = null; clearStrikes(acc); deps.leaveCheckpoint(acc);
          if (acc.block?.reason === 'error' && acc.block.cookie) delete acc.block;
          await dropSession(acc);
          done++;
          return true;
        })
        .catch(async (e) => {
          // Lỗi không rõ mà proxy đang chết thì nói thẳng là do proxy.
          if (!ctl.cancelled && !e.checkpoint && !e.proxy && acc.proxy && (await deps.netFault(acc)) === 'proxy') e = new Error(proxyMsg(acc.proxy));
          if (ctl.cancelled) { restore(acc, prev); stopped++; return false; }
          acc.status = 'invalid'; acc.lastError = 'Đăng nhập lỗi: ' + e.message;
          if (e.checkpoint) deps.setCheckpoint(acc);
          failed.push({ id: acc.id, error: e.message, checkpoint: !!e.checkpoint });
          return false;
        })
        .then((ok) => {
          acc.loginMsg = null;
          busy.delete(acc.id);
          usedSlots.delete(slot);
          running.delete(acc.id);
          saveAcc();
          if (ok) checkAccount(acc); else tick();
          if (idle()) paused = false;
          pumpLogin();
        });
    }
  }
  function cancelRunning(id) {
    const r = running.get(id);
    if (!r) return;
    r.ctl.cancelled = true;
    if (r.ctl.browser) r.ctl.browser.close().catch(() => {});
  }
  function dropWaiting(pred) {
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (!pred(waiting[i].acc)) continue;
      const [w] = waiting.splice(i, 1);
      restore(w.acc, w.prev);
      stopped++;
    }
  }

  // canLogin: tool được tự đăng nhập. Tài khoản ở tab Checkpoint thì chỉ khi người dùng bấm “Đã xác minh, dùng lại” (hasLogin).
  const canLogin = (a) => !a.checkpoint && hasLogin(a);
  const hasLogin = (a) => a.email && (a.password || a.otpUrl) && !busy.has(a.id) && a.status !== 'login';
  // Xếp các tài khoản (đã lọc bằng canLogin) vào đợt đăng nhập. Đăng nhập xong tool tự đọc hạn mức.
  function startLogin(list) {
    if (!list.length) return;
    if (idle()) { total = 0; done = 0; stopped = 0; failed = []; paused = false; }
    failed = failed.filter((f) => { const again = list.some((a) => a.id === f.id); if (again) total--; return !again; });
    list.forEach((acc) => {
      waiting.push({ acc, prev: { status: acc.status, lastError: acc.lastError } });
      acc.was = acc.status; // trong lúc đăng nhập, giao diện vẫn xếp tài khoản theo trạng thái cũ
      acc.status = 'login'; acc.loginMsg = 'Đang chờ tới lượt…';
    });
    total += list.length;
    pumpLogin();
    tick();
  }
  // Body: { ids? } — mặc định: mọi tài khoản có email mà chưa đăng nhập được (cookie lỗi / chưa đăng nhập).
  app.post('/api/accounts/login-all', (req, res) => {
    const { ids } = req.body || {};
    const want = ids && ids.length ? A().filter((a) => ids.includes(a.id)) : A().filter((a) => a.status === 'invalid' || (a.block && a.block.cookie));
    const list = want.filter(canLogin);
    if (!list.length) return res.status(400).json({ error: 'Không có tài khoản nào đăng nhập tự động được (cần email kèm mật khẩu hoặc link OTP, và không đang chạy)' });
    startLogin(list);
    res.json({ count: list.length, skipped: want.length - list.length });
  });
  // Điều khiển đợt đăng nhập. action: pause (cửa sổ đang mở làm cho xong), resume, stop, skip (kèm id), dismiss (ẩn kết quả).
  app.post('/api/accounts/login-ctl', (req, res) => {
    const { action, id } = req.body || {};
    if (action === 'pause') paused = !idle();
    else if (action === 'resume') paused = false;
    else if (action === 'stop') { dropWaiting(() => true); [...running.keys()].forEach(cancelRunning); paused = false; }
    else if (action === 'skip') { dropWaiting((a) => a.id === id); cancelRunning(id); }
    else if (action === 'dismiss') { if (idle()) { total = 0; failed = []; } }
    else return res.status(400).json({ error: 'Thao tác không hợp lệ' });
    if (idle()) paused = false;
    saveAcc();
    pumpLogin();
    tick();
    res.json({ ok: true });
  });

  const loginState = () => (total > 0 ? { active: !idle(), paused, total, done, stopped, failed, running: running.size, waiting: waiting.length } : null);
  return { loginState, pumpLogin, startLogin, canLogin, hasLogin };
}

module.exports = { ENABLED, install, autoLogin, readOtp, parseAccLine, closePopups, mailboxApi, pickOtp, readMailbox };
