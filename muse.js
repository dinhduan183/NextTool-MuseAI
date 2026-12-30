// Điều khiển muse.ai qua trình duyệt ngầm (Playwright).
// Muse gửi chat qua WebSocket mã hoá nên không gọi API trực tiếp được —
// tool gõ prompt vào ô chat, chờ video mới xuất hiện rồi tải blob mp4 về.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { readReply, readBusy, readOthers } = require('./reply');
const { proxyOpt, gotoVia } = require('./proxy');

const MUSE_URL = 'https://muse.ai/';
const INPUT_SEL = 'textarea[placeholder]';
const FILE_SEL = 'input[type=file]';
// Màn hình đăng nhập của Muse: thấy đúng màn hình này mới kết luận mất đăng nhập.
const LOGIN_TEXT = /Dùng email hoặc số di động|Tiếp tục bằng (Facebook|Instagram)|Continue with (Facebook|Instagram)|Use (your )?(email|mobile)/i;
const CHAT_WAIT = 30000; // chờ ô chat hiện
const RESET_WAIT = 3 * 60000; // chờ Muse dựng lại xong sau khi đặt lại
// User-agent khớp hệ điều hành đang chạy (Windows / macOS / Linux).
const USER_AGENT = `Mozilla/5.0 (${
  process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64'
}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36`;

let browser = null;
let browserHeadless = null;

async function getBrowser(headless) {
  if (browser && browserHeadless === headless && browser.isConnected()) return browser;
  if (browser) await browser.close().catch(() => {});
  browser = await chromium.launch({
    headless,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  browserHeadless = headless;
  return browser;
}

// Nhận cookie dạng JSON (Cookie-Editor / EditThisCookie export) hoặc chuỗi "a=b; c=d".
function parseCookies(raw) {
  raw = String(raw || '').trim();
  if (!raw) throw new Error('Cookie trống');
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let arr = JSON.parse(raw);
    if (!Array.isArray(arr)) arr = arr.cookies || [arr];
    return arr
      .filter((c) => c.name && c.value !== undefined)
      .map((c) => {
        const out = {
          name: c.name,
          value: String(c.value),
          domain: c.domain || 'muse.ai',
          path: c.path || '/',
          httpOnly: !!c.httpOnly,
          secure: c.secure !== false,
        };
        const exp = c.expirationDate || c.expires;
        if (exp && exp > 0) out.expires = Math.floor(exp);
        const ss = String(c.sameSite || '').toLowerCase();
        out.sameSite = ss === 'strict' ? 'Strict' : ss === 'lax' ? 'Lax' : 'None';
        if (out.sameSite === 'None') out.secure = true;
        return out;
      });
  }
  const s = raw.replace(/^cookie:\s*/i, '');
  return s
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=');
      return {
        name: p.slice(0, i).trim(),
        value: p.slice(i + 1).trim(),
        url: MUSE_URL,
        secure: true,
        sameSite: 'Lax',
      };
    })
    .filter((c) => c.name);
}

// Cookie muse.ai lấy từ trình duyệt → JSON để lưu vào tài khoản.
const packCookies = (list) => JSON.stringify(list.filter((c) => /(^|\.)muse\.ai$/.test(c.domain)).map((c) => ({ ...c, expirationDate: c.expires > 0 ? c.expires : undefined })));
// Cookie đăng nhập (hatch_*) đã khác bản đang lưu: đổi giá trị, hoặc được gia hạn thêm từ 1 ngày.
function loginChanged(raw, list) {
  const old = new Map(parseCookies(raw).map((c) => [c.name, c]));
  return list.some((c) => {
    if (!/hatch_/.test(c.name)) return false;
    const o = old.get(c.name);
    return !o || o.value !== c.value || (c.expires > 0 && o.expires > 0 && c.expires - o.expires > 86400);
  });
}

// Tách số liệu từ đoạn text "Mức sử dụng".
// VD: "Mức sử dụng\nGói miễn phí\nGiới hạn hàng tuần sẽ đặt lại vào 17 tháng 11\nĐã dùng 17%\nToken bổ sung\n…Đã dùng 0% (còn 31 tỷ token)\nNâng cấp"
function parseUsage(text) {
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  let i = lines.findIndex((l) => /^(Mức sử dụng|Usage)$/.test(l));
  const end = lines.findIndex((l, k) => k > i && /^(Nâng cấp|Upgrade)/.test(l));
  const sec = lines.slice(i + 1, end > 0 ? end : undefined);
  const pctIdx = sec.map((l, k) => (/\d+\s*%/.test(l) ? k : -1)).filter((k) => k >= 0);
  const pct = (l) => parseInt(l.match(/(\d+)\s*%/)[1], 10);
  const u = { plan: sec[0] || '', checkedAt: Date.now() };
  if (pctIdx[0] !== undefined) {
    u.planUsed = pct(sec[pctIdx[0]]);
    u.reset = sec.slice(1, pctIdx[0]).join(' · ');
  }
  if (pctIdx[1] !== undefined) {
    const l = sec[pctIdx[1]];
    u.extraName = sec[pctIdx[0] + 1] || 'Token bổ sung';
    u.extraUsed = pct(l);
    const m = l.match(/\(([^)]+)\)/);
    u.extraLeft = m ? m[1] : '';
  }
  u.exhausted = u.planUsed >= 100 && (u.extraUsed === undefined || u.extraUsed >= 100);
  return u;
}

// Xếp cửa sổ thứ slot trong slots cửa sổ. Không thu hẹp dưới 1200px vì trang Muse hẹp sẽ đổi bố cục;
// màn hình không đủ chỗ thì xếp so le, vẫn thấy dải tên của từng cửa sổ.
async function placeWide(page, slot, slots) {
  const scr = await page.evaluate(() => ({ x: screen.availLeft || 0, y: screen.availTop || 0, w: screen.availWidth, h: screen.availHeight }));
  const w = Math.min(scr.w, slots > 1 ? Math.max(1200, Math.floor(scr.w / slots)) : 1440), tight = w * slots > scr.w;
  const left = slots > 1 ? Math.round((slot * (scr.w - w)) / (slots - 1)) : Math.round((scr.w - w) / 2), top = tight ? slot * 60 : 0;
  const cdp = await page.context().newCDPSession(page);
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: scr.x + left, top: scr.y + top, width: w, height: scr.h - (tight ? (slots - 1) * 60 : 0) } });
  await cdp.detach().catch(() => {});
}
const CONFIRM_WAIT = 5; // giây đếm ngược trước khi bấm xác nhận Đặt lại, để người dùng kịp huỷ
const cancelled = () => Object.assign(new Error('Đã huỷ đặt lại, chưa xoá gì'), { cancelled: true });

// Mỗi tài khoản giữ 1 context + 1 tab muse.ai.
// opts.show = { who, slot, slots }: mở bằng cửa sổ thật cho người dùng xem (Đặt lại Muse). Người dùng đóng cửa sổ thì
// this.gone = true, các lần mở sau chuyển sang chạy ngầm.
class MuseSession {
  constructor(account, opts) {
    this.account = account;
    this.opts = opts;
    this.context = null;
    this.page = null;
    this.win = null; // trình duyệt riêng khi opts.show
    this.gone = false;
  }

  // Lỗi vừa gặp có phải vì người dùng đóng cửa sổ không. Lỗi có thể tới trước tin báo đóng trang nên chờ một nhịp.
  async closedByUser() {
    if (this.opts.show && !this.gone) await new Promise((r) => setTimeout(r, 300));
    return this.gone;
  }
  // Ghi việc đang làm lên dải tên của cửa sổ.
  async say(text) {
    this.step = text;
    if (this.win && this.page && !this.page.isClosed()) await this.page.evaluate((t) => { const h = document.querySelector('tm-label'); if (h) h.dataset.step = t; }, text).catch(() => {});
  }
  // Để cửa sổ lại cho người dùng xem lỗi, phiên này không giữ nó nữa.
  async leaveWindow(text) {
    if (!this.win || this.gone) return;
    await this.keepCookies();
    await this.say(text);
    this.win = this.context = this.page = null;
  }

  // Trang chậm thì tự mở lại 1 lần. Mất đăng nhập (hiện màn hình đăng nhập) thì báo ngay.
  async open() {
    if (this.page && !this.page.isClosed()) return;
    for (let attempt = 1; ; attempt++) {
      const show = !this.gone && this.opts.show;
      const b = show ? await chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled'] }) : await getBrowser(this.opts.headless);
      if (show) this.win = b;
      const ctx = await b.newContext({ viewport: show ? null : { width: 1440, height: 900 }, locale: 'vi-VN', userAgent: USER_AGENT, ...proxyOpt(this.account.proxy) });
      this.context = ctx;
      try {
        this.used = this.account.cookie; // cookie phiên này đang dùng, xem keepCookies
        await ctx.addCookies(parseCookies(this.used));
        if (show) await labelWindow(ctx, show.who, 'view');
        const page = (this.page = await ctx.newPage());
        if (show) {
          page.once('close', () => { if (this.win === b) { this.gone = true; this.win = null; } b.close().catch(() => {}); }); // this.win !== b: tool tự đóng, hoặc đã để lại cho người dùng xem
          await placeWide(page, show.slot, show.slots).catch(() => {});
        }
        await gotoVia(page, MUSE_URL, this.account.proxy);
        if (show && this.step) await this.say(this.step);
        await this.waitChat(page);
        // Ô chat hiện trước khi Muse kết nối xong; gửi sớm sẽ bị nuốt mất.
        await page.getByText(/Đã kết nối|Connected/).first().waitFor({ state: 'visible', timeout: 40000 }).catch(() => {});
        await page.waitForTimeout(2000);
        await this.keepCookies();
        return;
      } catch (e) {
        const mine = this.context === ctx; // khác = nơi khác đã đóng phiên này (dừng, bỏ qua, tắt tool) → không mở lại
        if (show) {
          const byUser = await this.closedByUser();
          if (this.win === b) this.win = null;
          await b.close().catch(() => {});
          if (byUser) throw cancelled();
        }
        await ctx.close().catch(() => {});
        if (mine) { this.context = null; this.page = null; }
        if (!mine || attempt >= 2 || /cookie/i.test(e.message)) throw e;
      }
    }
  }

  // Muse tự đổi cookie đăng nhập trong lúc dùng → lưu bản mới. Chỉ lưu khi trang đang ở ô chat (còn đăng nhập)
  // và cookie của tài khoản chưa bị thay từ nơi khác (người dùng vừa dán / đăng nhập lại). Không bao giờ báo lỗi.
  async keepCookies() {
    const ctx = this.context, page = this.page;
    if (!ctx || !page || page.isClosed()) return;
    const slow = new Promise((r) => setTimeout(() => r(null), 3000)); // trang treo thì bỏ qua
    try {
      if (!(await Promise.race([page.locator(INPUT_SEL).first().isVisible(), slow]))) return;
      const all = await Promise.race([ctx.cookies(), slow]);
      if (!all || !all.some((c) => c.name === 'hatch_sess' && c.value) || this.context !== ctx) return;
      if (this.account.cookie !== this.used || !loginChanged(this.used, all)) return;
      this.account.cookie = this.used = packCookies(all);
      this.opts.onCookie?.();
    } catch {}
  }

  async waitChat(page) {
    const chat = page.locator(INPUT_SEL).first(), login = page.getByText(LOGIN_TEXT).first();
    const end = Date.now() + CHAT_WAIT;
    let seen = 0; // màn hình đăng nhập phải đứng yên vài giây, không phải chỉ thoáng qua lúc tải
    while (Date.now() < end) {
      if (await chat.isVisible()) return;
      seen = (await login.isVisible()) ? seen + 1 : 0;
      if (seen >= 5) throw new Error('Mất đăng nhập Muse, cookie đã hết hạn');
      await page.waitForTimeout(1000);
    }
    throw new Error('Trang Muse mở quá chậm, chưa thấy ô chat');
  }

  // Muse đôi khi mở hộp thoại (thông báo, giới thiệu…) có lớp phủ che ô chat → bấm Esc để đóng.
  // Không đóng được thì báo lỗi kèm nội dung hộp thoại, không tự bấm nút nào trong đó.
  async dismissDialogs(log) {
    const overlay = this.page.locator('[data-slot="dialog-overlay"][data-state="open"], [role="dialog"][data-state="open"]');
    if (!(await overlay.count())) return;
    for (let i = 0; i < 3 && (await overlay.count()); i++) {
      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(1000);
    }
    if (await overlay.count()) {
      const text = await this.page.locator('[role="dialog"]').first().innerText({ timeout: 2000 }).catch(() => '');
      throw new Error(`Muse đang mở một hộp thoại che ô chat, bấm Esc không đóng được: ${text.replace(/\s+/g, ' ').trim().slice(0, 300) || '(không đọc được nội dung)'}`);
    }
    log?.('Đã đóng hộp thoại của Muse đang che ô chat');
  }

  // Gửi prompt, xác nhận ô nhập đã được xoá (tin đã đi); thử lại tối đa 3 lần.
  async sendPrompt(prompt, log) {
    const box = this.page.locator(INPUT_SEL).first();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await this.dismissDialogs(log);
      await box.click({ timeout: 10000 });
      await box.fill('');
      await this.page.keyboard.insertText(prompt);
      await this.page.waitForTimeout(500);
      await box.press('Enter');
      const sent = await this.page
        .waitForFunction((sel) => !document.querySelector(sel)?.value.trim(), INPUT_SEL, { timeout: 6000 })
        .then(() => true)
        .catch(() => false);
      if (sent) return;
      log(`Muse chưa nhận tin nhắn, thử gửi lại (${attempt}/3)`);
      await this.page.waitForTimeout(4000);
    }
    throw new Error('Muse không nhận tin nhắn (đã thử gửi 3 lần)');
  }

  // Chờ ô chat nhận đủ ảnh và nút Gửi bật lên, để không gửi prompt khi còn thiếu ảnh.
  async waitAttached(want) {
    const page = this.page;
    const end = Date.now() + 60000;
    let st = { got: 0, ready: false };
    while (Date.now() < end) {
      await page.waitForTimeout(500);
      st = await page.evaluate((sel) => {
        const box = document.querySelector(sel);
        let f = box && box.closest('form');
        for (let i = 0, e = box; !f && e && i < 4; i++) { e = e.parentElement; if (i === 3) f = e; }
        if (!f) return { got: 0, ready: false };
        const lab = (b) => b.getAttribute('aria-label') || '';
        const btns = [...f.querySelectorAll('button')];
        const send = btns.find((b) => /^(Gửi|Send)/i.test(lab(b)));
        const rm = btns.filter((b) => /^(Gỡ|Xoá|Xóa|Remove|Delete)\b.*(file|tệp|attachment|ảnh|image)/i.test(lab(b))).length;
        return { got: Math.max(rm, f.querySelectorAll('img').length), ready: !send || !(send.disabled || send.getAttribute('aria-disabled') === 'true') };
      }, INPUT_SEL);
      if (st.got >= want && st.ready) return page.waitForTimeout(1000);
    }
    throw new Error(`Muse chưa nhận đủ ảnh tham chiếu (${st.got}/${want}) sau 60 giây`);
  }

  // Đọc "Mức sử dụng" trong Cài đặt của Muse (số liệu này đi qua kênh mã hoá nên phải đọc từ giao diện).
  async readUsage() {
    await this.open();
    const page = this.page;
    await page.keyboard.press('Escape').catch(() => {});
    const raw = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const btn = document.querySelector('button[aria-haspopup="menu"][aria-label="Cài đặt"], button[aria-haspopup="menu"][aria-label="Settings"]');
      if (!btn) return { err: 'Không thấy nút Cài đặt' };
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      btn.click();
      await sleep(800);
      const item = [...document.querySelectorAll('[role=menuitem]')].find((m) => /Cài đặt|Settings/.test(m.innerText));
      if (!item) return { err: 'Không mở được menu Cài đặt' };
      item.click();
      for (let i = 0; i < 20; i++) {
        await sleep(400);
        const dlg = document.querySelector('[role=dialog]');
        const h = dlg && [...dlg.querySelectorAll('h1,h2,h3')].find((e) => /^(Mức sử dụng|Usage)$/.test(e.textContent.trim()));
        if (h) {
          let blk = h;
          for (let k = 0; k < 3 && blk.innerText.length < 60; k++) blk = blk.parentElement;
          if (/\d+\s*%/.test(blk.innerText)) return { text: blk.innerText };
        }
      }
      return { err: 'Không đọc được mục Mức sử dụng' };
    });
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(400);
    if (raw.err) throw new Error(raw.err);
    return parseUsage(raw.text);
  }

  // Mở hộp thoại "Đặt lại Muse", điền tên tác nhân và trả về nút xác nhận (CHƯA bấm).
  // Không đọc được tên hoặc nút không bật thì báo lỗi, không đoán.
  async openReset() {
    await this.open();
    const page = this.page, t = { timeout: 10000 };
    // Chờ trang ổn định: bấm sớm quá thì trang vẽ lại và menu tự đóng.
    await page.getByText(/^(Đã kết nối|Connected)$/).first().waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(2000);
    await this.dismissDialogs();
    const name = await page.evaluate(() => {
      const on = /^(Đã kết nối|Connected)$/;
      let el = [...document.querySelectorAll('body *')].find((e) => !e.children.length && on.test(e.textContent.trim()));
      for (let i = 0; i < 8 && el; i++) {
        el = el.parentElement;
        const l = ((el && el.innerText) || '').split('\n').map((x) => x.trim()).filter(Boolean);
        const n = l.findIndex((x) => on.test(x));
        if (n > 0) return l[n - 1];
      }
      return '';
    });
    if (!name) throw new Error('Không đọc được tên tác nhân (Muse chưa kết nối xong)');
    const gear = page.locator('button[aria-haspopup="menu"][aria-label="Cài đặt"], button[aria-haspopup="menu"][aria-label="Settings"]').first();
    const item = page.getByRole('menuitem', { name: /Cài đặt|Settings/ }).first();
    for (let i = 0; i < 3 && !(await item.isVisible()); i++) {
      await gear.click(t);
      await item.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    }
    await item.click(t);
    // Hộp Cài đặt có lúc tự vẽ lại và nhảy về mục "Chung" → bấm lại tới khi thấy đúng thứ cần.
    const tab = page.getByRole('dialog').first().getByText(/^(Kiểm soát dữ liệu|Data controls?)$/).first();
    const resetBtn = page.getByRole('button', { name: /^(Đặt lại Muse|Reset Muse)$/ });
    const dlg = page.getByRole('dialog').filter({ hasText: /Không thể hoàn tác|can(no|')t be undone|cannot be undone/i }).last();
    for (let i = 0; i < 5 && !(await dlg.isVisible()); i++) {
      if (!(await resetBtn.isVisible())) await tab.click({ timeout: 5000 }).catch(() => {});
      if (!(await resetBtn.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) continue;
      await resetBtn.click({ timeout: 3000 }).catch(() => {});
      await dlg.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    }
    await dlg.locator('input').fill(name, t);
    await page.waitForTimeout(500);
    const btn = dlg.locator('button').filter({ hasText: /Đặt lại|Reset/ });
    if ((await btn.count()) !== 1 || !(await btn.isEnabled(t))) throw new Error(`Muse không nhận tên tác nhân "${name}"`);
    return btn;
  }

  // Chữ trong lịch sử chat đang hiện (vài đoạn dài cuối cùng), để biết sau khi đặt lại nó còn hay mất.
  async chatText() {
    return this.page.evaluate(() => [...document.querySelectorAll('[role="log"]')].map((e) => e.innerText).join('\n').split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter((x) => x.length >= 25)).catch(() => []);
  }

  // Tải lại trang tới khi Muse kết nối thật và đứng yên 10 giây. Hết giờ thì trả về false.
  async waitReady(ms, alive) {
    const end = Date.now() + ms;
    while (Date.now() < end && alive()) {
      try {
        if (this.win && !this.gone) { // người dùng đang xem: tải lại ngay trong cửa sổ đó
          await this.keepCookies();
          await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
          await this.waitChat(this.page);
        } else {
          await this.close();
          await this.open();
        }
        const page = this.page, on = page.getByText(/^(Đã kết nối|Connected)$/).first(), box = page.locator(INPUT_SEL).first();
        for (let steady = 0, i = 0; i < 60 && Date.now() < end && alive(); i++) {
          steady = (await on.isVisible()) && (await box.isVisible()) && (await box.isEnabled({ timeout: 1000 })) ? steady + 1 : 0;
          if (steady >= 10) { await this.dismissDialogs(); return true; }
          if (i % 3 === 0) await this.say(this.step);
          await page.waitForTimeout(1000);
        }
      } catch (e) {
        if (/cookie/i.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    return false;
  }

  // Đặt lại Muse: xoá VĨNH VIỄN lịch sử chat, file, nhiệm vụ của tài khoản trên Muse. Cookie vẫn dùng được.
  // Lỗi có e.done = true: Muse đã nhận đặt lại nhưng chưa dùng được.
  // Đang cho xem: đóng cửa sổ trước khi bấm xác nhận là huỷ (e.cancelled); đóng sau đó thì tool kiểm tra tiếp ở chế độ ngầm.
  async reset(tell = () => {}, { alive = () => true, onDone = () => {} } = {}) {
    const log = (m) => { tell(m); return this.say(m); };
    const stopped = () => { if (this.gone) throw cancelled(); if (!alive()) throw new Error('Tool đang tắt, chưa đặt lại'); };
    log('Mở hộp thoại Đặt lại Muse…');
    // Chưa bấm xác nhận thì chưa có gì bị xoá nên mở lại từ đầu được; đã bấm rồi thì không bao giờ bấm lại lần hai.
    let btn;
    try { btn = await this.openReset(); } catch (e) {
      if (await this.closedByUser()) throw cancelled();
      if (/cookie/i.test(e.message) || !alive()) throw e;
      log('Muse phản hồi chậm, mở lại trang và thử lần nữa…');
      await this.close();
      try { btn = await this.openReset(); } catch (e2) { throw (await this.closedByUser()) ? cancelled() : e2; }
    }
    const before = (await this.chatText()).slice(-5);
    if (this.opts.show) {
      for (let i = CONFIRM_WAIT; i > 0; i--) {
        stopped();
        await log(`Bấm xác nhận sau ${i} giây. Đóng cửa sổ này để huỷ`);
        await new Promise((r) => setTimeout(r, 1000));
      }
      stopped();
      if (!(await btn.isEnabled({ timeout: 2000 }).catch(() => false))) { stopped(); throw new Error('Hộp xác nhận đã bị đóng, chưa xoá gì'); }
    }
    log('Đang đặt lại, chờ Muse xác nhận…');
    const swapped = this.page.waitForResponse((r) => /\/api\/hatch\/replace-vm/.test(r.url()), { timeout: 90000 }).catch(() => null);
    const clicked = await btn.click({ timeout: 10000 }).then(() => true, () => false);
    // Bấm báo lỗi vẫn có thể đã ăn: chờ thêm chút rồi kiểm tra lại, không bấm nữa.
    const r = await (clicked ? swapped : Promise.race([swapped, new Promise((ok) => setTimeout(() => ok(null), 10000))]));
    if (r && !r.ok()) throw new Error(`Muse từ chối đặt lại (mã ${r.status()})`);
    if (r) onDone();
    log(r ? 'Đã đặt lại, chờ Muse dựng lại xong…' : 'Chưa thấy Muse xác nhận, đang kiểm tra lại…');
    const ready = await this.waitReady(RESET_WAIT, alive);
    if (!r) {
      if (!ready) throw new Error('Đã bấm Đặt lại nhưng không thấy Muse xác nhận, và Muse chưa kết nối lại. Bấm Mở muse.ai để xem');
      if (!before.length) throw new Error('Không rõ đã đặt lại hay chưa: Muse không xác nhận và khung chat vốn đã trống. Bấm Mở muse.ai để xem');
      const still = async () => { const now = await this.chatText(); return before.some((x) => now.includes(x)); };
      let kept = await still();
      if (kept && alive()) { // Muse có thể còn đang xoá: chờ rồi tải lại xem lần nữa mới kết luận
        log('Lịch sử chat vẫn còn, chờ 15 giây rồi kiểm tra lại…');
        await new Promise((ok) => setTimeout(ok, 15000));
        kept = !(await this.waitReady(60000, alive)) || (await still());
      }
      if (kept) throw new Error('Chưa đặt lại được: đã bấm xác nhận nhưng lịch sử chat vẫn còn');
      onDone();
    }
    if (!ready) throw Object.assign(new Error(`Đã đặt lại nhưng sau ${Math.round(RESET_WAIT / 60000)} phút Muse vẫn chưa sẵn sàng`), { done: true });
  }

  async close() {
    await this.keepCookies();
    const ctx = this.context, win = this.win;
    this.context = null;
    this.page = null;
    this.win = null;
    if (ctx) await ctx.close().catch(() => {});
    if (win) await win.close().catch(() => {});
  }

  // Đánh dấu bong bóng tin nhắn chứa prompt vừa gửi (cái cuối cùng trong trang).
  async markSentMessage(prompt, marker) {
    return this.page.evaluate(
      ({ prompt, marker }) => {
        const norm = (s) => s.replace(/\s+/g, ' ').trim();
        const want = norm(prompt);
        const box = document.querySelector('textarea[placeholder]');
        const hits = [...document.querySelectorAll('body *')].filter(
          (el) =>
            el.children.length === 0 || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
        ).filter((el) => !el.contains(box) && el !== box && norm(el.textContent || '') === want);
        if (!hits.length) return false;
        document.querySelectorAll(`[data-tm-sent]`).forEach((e) => e.removeAttribute('data-tm-sent'));
        hits[hits.length - 1].setAttribute('data-tm-sent', marker);
        return true;
      },
      { prompt, marker }
    );
  }

  // Video trong khung chat, nằm SAU tin nhắn đã đánh dấu, đã tải được metadata.
  async videosAfterMarker(marker) {
    return this.page.evaluate((marker) => {
      const anchor = document.querySelector(`[data-tm-sent="${marker}"]`);
      if (!anchor) return { videos: [], images: [], reply: '' };
      const after = (n) => anchor.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING;
      const outside = (el) =>
        !el.closest('[data-hatch-avatar-host]') &&
        !el.closest('[data-testid^="hatch-status-panel"]') &&
        !el.closest('[role="complementary"]') &&
        !el.closest('[role="dialog"]') &&
        !el.closest('form') &&
        !el.closest('textarea');
      const videos = [...document.querySelectorAll('video')]
        .filter((v) => outside(v) && after(v) && (v.currentSrc || v.src) && v.readyState >= 1 && v.duration > 0)
        .map((v) => v.currentSrc || v.src);
      // Muse chỉ hiện ảnh xem trước, rê chuột vào mới gắn thẻ <video> → đánh dấu các ô video chưa có thẻ đó để rê chuột vào.
      document.querySelectorAll('[data-tm-hover]').forEach((e) => e.removeAttribute('data-tm-hover'));
      let pending = 0;
      document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-video"]').forEach((a) => {
        if (outside(a) && after(a) && !a.querySelector('video')) {
          a.setAttribute('data-tm-hover', '1');
          pending++;
        }
      });
      // Ảnh Muse tạo ra: nằm trong nút "Mở hình ảnh đã tạo …" (ảnh tham chiếu mình tải lên không có nhãn này).
      const images = [...document.querySelectorAll('img')]
        .filter((i) => {
          if (!outside(i) || !after(i) || !i.complete || !i.naturalWidth) return false;
          const b = i.closest('button,[role="button"]');
          return !!b && /hình ảnh đã tạo|generated image/i.test(b.getAttribute('aria-label') || '');
        })
        .map((i) => i.currentSrc || i.src);
      // Chữ Muse trả lời sau tin nhắn của mình (để hiện trong nhật ký).
      const parts = [];
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const t = n.textContent.trim();
        if (t && after(n) && n.parentElement && outside(n.parentElement) && n.parentElement.offsetParent !== null) parts.push(t);
      }
      return { videos, images, pending, reply: parts.join(' ').slice(-20000) };
    }, marker);
  }

  // Muse dừng và hỏi có muốn thử lại: bấm nút "Thử tạo lại…" mới nhất sau tin nhắn của mình; không có nút hoặc bấm không ăn thì nhắn tin.
  // changed() = khung chat đã có chữ mới sau khi bấm.
  async retryHere(marker, what, changed, log) {
    const page = this.page;
    await this.dismissDialogs(log);
    const has = await page.evaluate((marker) => {
      document.querySelectorAll('[data-tm-retry]').forEach((e) => e.removeAttribute('data-tm-retry'));
      const anchor = document.querySelector(`[data-tm-sent="${marker}"]`);
      const b = anchor && [...document.querySelectorAll('button')].filter((x) => anchor.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING
        && !x.disabled && /^(Thử (tạo )?lại|Try again|Retry)/i.test(x.innerText.trim())).pop();
      if (b) b.setAttribute('data-tm-retry', '1');
      return !!b;
    }, marker);
    if (has && (await page.locator('[data-tm-retry]').click({ timeout: 5000 }).then(() => true, () => false))) {
      for (let i = 0; i < 10; i++) {
        await page.waitForTimeout(1000);
        if (await changed()) return;
      }
    }
    log('Không bấm được nút thử lại, nhắn tin cho Muse');
    await this.sendPrompt(`Thử tạo lại ${what} ngay`, log);
  }

  async generate({ kind = 'video', prompt, images = [], outDir, fileBase, timeoutMs, log, onSent = () => {}, onResent = () => {}, waitUntil = () => 0, busyRetry = 0, onRetry = () => {} }) {
    const what = kind === 'image' ? 'ảnh' : 'video';
    await this.open();
    const page = this.page;
    const marker = fileBase;
    this.lastReply = '';

    if (images.length) {
      log(`Đính ${images.length} ảnh tham chiếu`);
      await page.setInputFiles(FILE_SEL, images);
      await this.waitAttached(images.length);
    }

    await this.sendPrompt(prompt, log);
    onSent(); // từ đây Muse có thể đang tạo: bỏ ngang thì video vẫn có thể tới trễ
    log(`Đã gửi prompt, đang chờ Muse tạo ${what}…`);

    let deadline = Date.now() + timeoutMs;
    const markDeadline = Date.now() + 30000;
    let marked = false;
    let found = null, many = false;
    let lastReply = '';
    let stable = 0; // số lần liên tiếp câu trả lời không đổi
    let resent = 0; // số lần Muse báo quá tải và đã tự gửi lại yêu cầu
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const clean = (raw) => {
      // Bỏ mọi chỗ lặp lại prompt của mình (Muse có thể hiện lại prompt sau tin nhắn), chỉ giữ chữ Muse trả lời.
      const r = norm(raw).split(norm(prompt)).join(' ');
      return norm(r).replace(/^[\s👍]+/u, '').replace(/\s*(Nhắn tin|Message)$/i, '').trim();
    };
    // Sau khi thử lại tại chỗ chỉ xét chữ Muse trả lời MỚI, không đọc lại câu báo quá tải cũ (bỏ mốc giờ vì nó tự đổi).
    let retried = 0, base = '';
    const noTime = (t) => norm(t.replace(/\b\d{1,2}:\d{2}\b/g, ' '));
    const fresh = (raw) => {
      const r = clean(raw);
      if (!base) return r;
      const t = noTime(r);
      let i = 0;
      while (i < base.length && t[i] === base[i]) i++;
      return t.slice(i).trim();
    };
    while (Date.now() < Math.max(deadline, waitUntil())) {
      await page.waitForTimeout(3000);
      if (!marked) {
        marked = await this.markSentMessage(prompt, marker);
        if (!marked && Date.now() > markDeadline) break;
        if (!marked) continue;
      }
      const { videos, images: imgs, pending, reply } = await this.videosAfterMarker(marker);
      const media = kind === 'image' ? imgs : videos;
      if (kind !== 'image' && !media.length && pending) {
        await page.locator('[data-tm-hover]').last().hover({ timeout: 5000 }).catch(() => {});
        continue; // lượt sau (3 giây nữa) thẻ <video> đã được gắn và tải xong
      }
      if (reply && noTime(reply) !== noTime(lastReply)) {
        lastReply = reply;
        this.lastReply = reply;
        stable = 0;
      } else if (reply) stable++;
      if (media.length) {
        found = media[media.length - 1];
        many = kind !== 'image' && media.length + pending > 1; // hiện ra cùng lúc nhiều video: không chắc cái nào của prompt này
        break;
      }
      // Muse đã trả lời xong (chữ đứng yên ~9 giây) mà là lời từ chối → báo lỗi ngay, không chờ hết giờ.
      const r = fresh(lastReply);
      const over = r ? readBusy(r) : null;
      const no = stable >= 3 && r ? readReply(r) : null;
      if (over && over.waiting && over.resent > resent) { resent = over.resent; onResent(); } // mỗi lần Muse báo gửi lại thì được chờ thêm
      if (over && !(no && ['limit', 'region', 'content'].includes(no.kind))) {
        if (over.waiting || !(no || (over.stopped && stable >= 3))) continue; // Muse chưa nói là dừng hẳn
        log(`Muse trả lời: ${r.slice(0, 1000)}`);
        if (retried < busyRetry) {
          retried++;
          log(`Muse quá tải và dừng → thử lại tại chỗ (${retried}/${busyRetry})`);
          onRetry();
          base = noTime(clean(lastReply));
          await this.retryHere(marker, what, async () => !!fresh((await this.videosAfterMarker(marker)).reply), log);
          deadline = Date.now() + timeoutMs;
          lastReply = '';
          stable = resent = 0;
          continue;
        }
        const e = new Error(`Muse đang quá tải nên chưa tạo được ${what}${retried ? `, đã thử lại tại chỗ ${retried} lần` : ''}`);
        e.busy = true;
        throw e;
      }
      if (no) {
        log(`Muse trả lời: ${r.slice(0, 1000)}`);
        const e = new Error(`Muse không tạo ${what}: ${no.text}`);
        throw e;
      }
    }
    if (!marked) throw new Error('Không thấy tin nhắn vừa gửi trong khung chat');
    if (lastReply) {
      const r = fresh(lastReply);
      if (r) log(`Muse trả lời: ${r.slice(0, 1000)}`);
    }
    if (!found) {
      const e = new Error(`Hết thời gian chờ (${Math.round(timeoutMs / 60000)} phút) mà chưa thấy ${what}`);
      e.timeout = true;
      e.busy = !!readBusy(fresh(lastReply)); // hết giờ vì Muse quá tải: không phải lỗi của tài khoản
      throw e;
    }

    if (retried) log('Thử lại tại chỗ thành công');

    // Chờ blob tải xong rồi lấy dữ liệu file.
    await page.waitForTimeout(1500);
    const { b64, type } = await page.evaluate(async (src) => {
      const blob = await (await fetch(src)).blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return { b64: btoa(bin), type: blob.type };
    }, found);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 10000) throw new Error(`File ${what} tải về quá nhỏ, có thể lỗi`);
    const ext = kind === 'image' ? ({ 'image/png': '.png', 'image/jpeg': '.jpg' }[type] || '.webp') : '.mp4';
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `${fileBase}${ext}`);
    fs.writeFileSync(file, buf);
    return { file, size: buf.length, mixed: kind !== 'image' && (many || readOthers(fresh(lastReply))) };
  }
}

// Dò mạng nhẹ ngay trên trang Muse đang mở: true / false, hoặc null nếu trang không dùng để dò được.
async function pagePing(session) {
  const page = session && session.page;
  if (!page || page.isClosed()) return null;
  const ask = page.evaluate(async () => {
    const c = new AbortController(), t = setTimeout(() => c.abort(), 10000);
    try { return (await fetch('/', { method: 'HEAD', cache: 'no-store', signal: c.signal })).status < 500; } catch { return false; } finally { clearTimeout(t); }
  }).catch(() => null);
  return Promise.race([ask, new Promise((r) => setTimeout(() => r(null), 12000))]);
}

// ---- Cửa sổ muse.ai đang mở cho người dùng (đăng nhập, xem khung chat) ----
const windows = new Map(); // key -> { key, id, no, name, kind: 'login' | 'view', page }
let winNo = 0;
const WIN_COLORS = ['#3a5bd9', '#1e8e4f', '#c26a12', '#9b4dca', '#cf3c3c', '#138a9e'];
// Gắn dải tên tài khoản lên đầu mọi trang và vào tiêu đề tab, để biết cửa sổ này của tài khoản nào. who = { id, no, name }.
// Dải nằm ngoài <body>, trong shadow root đóng nên không lẫn vào chữ mà tool đọc và không chặn chuột.
async function labelWindow(ctx, who, kind) {
  if (!who) return;
  const text = `${who.no ? '#' + who.no + ' · ' : ''}${who.name}`;
  await ctx.addInitScript(({ text, color }) => {
    if (window.top !== window) return;
    let bar = null, host = null;
    const put = () => {
      if (document.documentElement && !document.querySelector('tm-label')) {
        host = document.createElement('tm-label');
        bar = document.createElement('div');
        bar.style.cssText = `position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:5px 10px;background:${color};color:#fff;font:600 14px system-ui,sans-serif;text-align:center;pointer-events:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.94`;
        host.attachShadow({ mode: 'closed' }).append(bar);
        document.documentElement.append(host);
      }
      if (bar) { const t = text + (host.dataset.step ? ' · ' + host.dataset.step : ''); if (bar.textContent !== t) bar.textContent = t; }
      if (!document.title.startsWith(text)) document.title = text + (document.title ? ' - ' + document.title : '');
    };
    document.addEventListener('DOMContentLoaded', put);
    setInterval(put, 200);
  }, { text, color: WIN_COLORS[((who.no || 1) - 1) % WIN_COLORS.length] });
  const key = String(++winNo), b = ctx.browser();
  const w = { key, id: who.id || null, no: who.no || null, name: who.name, kind, page: null };
  windows.set(key, w);
  ctx.once('page', (p) => { w.page = p; });
  b.once('disconnected', () => windows.delete(key));
}
const listWindows = () => [...windows.values()].map(({ page, ...w }) => w);
// Đưa cửa sổ lên trước các cửa sổ khác.
async function showWindow(key) {
  const w = windows.get(key);
  if (!w || !w.page || w.page.isClosed()) return false;
  const cdp = await w.page.context().newCDPSession(w.page);
  try {
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  } finally { await cdp.detach().catch(() => {}); }
  await w.page.bringToFront();
  return true;
}

// Trình duyệt có vào được muse.ai không (dùng đúng đường mạng/proxy của Chromium). Trang lỗi 5xx = Muse đang trục trặc.
// proxy = dò qua proxy của tài khoản, để trống = mạng máy.
async function museReachable(headless = true, proxy = '') {
  let ctx = null;
  try {
    ctx = await (await getBrowser(headless)).newContext({ userAgent: USER_AGENT, ...proxyOpt(proxy) });
    const r = await (await ctx.newPage()).goto(MUSE_URL, { waitUntil: 'commit', timeout: 20000 });
    return !!r && r.status() < 500 && r.status() !== 407; // 407: proxy từ chối mật khẩu
  } catch {
    return false;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}

// Nước của IP đi ra (IP mà Muse nhìn thấy), dò qua đúng proxy đó. proxy để trống = mạng máy.
// Trang này của Cloudflare chỉ trả về IP và mã nước, tool không gửi gì kèm theo. Không dò được thì trả về null.
const GEO_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
async function lookupGeo(headless = true, proxy = '') {
  let ctx = null;
  try {
    ctx = await (await getBrowser(headless)).newContext({ userAgent: USER_AGENT, ...proxyOpt(proxy) });
    const r = await (await ctx.newPage()).goto(GEO_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const t = r && r.ok() ? await r.text() : '', get = (k) => (new RegExp(`^${k}=(.+)$`, 'm').exec(t) || [])[1];
    const cc = get('loc'), ip = get('ip');
    return cc && /^[A-Z]{2}$/.test(cc) && cc !== 'XX' ? { cc, ip: (ip || '').trim() } : null;
  } catch {
    return null;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}

async function shutdown() {
  if (browser) await browser.close().catch(() => {});
}


// Mở cửa sổ Chromium thật để người dùng tự đăng nhập muse.ai; đăng nhập xong thì trả về cookie (JSON).
// Mật khẩu gõ thẳng vào trang muse.ai, tool không đọc. Đóng cửa sổ = huỷ.
async function loginInteractive({ timeoutMs = 10 * 60000, who, proxy } = {}) {
  const b = await chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled'] });
  try {
    const ctx = await b.newContext({
      viewport: null,
      locale: 'vi-VN',
      userAgent:
        USER_AGENT,
      ...proxyOpt(proxy),
    });
    await labelWindow(ctx, who, 'login');
    const page = await ctx.newPage();
    await gotoVia(page, MUSE_URL, proxy);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!b.isConnected() || ctx.pages().length === 0) throw new Error('Đã đóng cửa sổ đăng nhập');
      const cookies = await ctx.cookies().catch(() => []);
      const p = ctx.pages()[0];
      const hasChat = p ? await p.locator(INPUT_SEL).first().isVisible().catch(() => false) : false;
      if (hasChat && cookies.some((c) => c.name === 'hatch_sess')) {
        await new Promise((r) => setTimeout(r, 2000)); // chờ cookie ghi xong
        const all = (await ctx.cookies()).filter((c) => /muse\.ai$/.test(c.domain.replace(/^\./, '')));
        return JSON.stringify(all.map((c) => ({ ...c, expirationDate: c.expires > 0 ? c.expires : undefined })));
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error('Hết 10 phút chờ đăng nhập');
  } finally {
    await b.close().catch(() => {});
  }
}

// Mở cửa sổ Chromium thật đã nạp sẵn cookie của tài khoản để người dùng tự dùng muse.ai.
// Trả về cookie mới nhất (JSON) khi người dùng đóng cửa sổ, hoặc null nếu không lấy được.
async function openAccountBrowser(cookieRaw, who, proxy) {
  const b = await chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled'] });
  let last = null;
  try {
    const ctx = await b.newContext({ viewport: null, locale: 'vi-VN', userAgent: USER_AGENT, ...proxyOpt(proxy) });
    await ctx.addCookies(parseCookies(cookieRaw));
    await labelWindow(ctx, who, 'view');
    const page = await ctx.newPage();
    await page.goto(MUSE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    // Cửa sổ đóng thì không đọc cookie được nữa → chụp lại định kỳ khi còn mở.
    while (b.isConnected() && ctx.pages().length > 0) {
      const all = await ctx.cookies().catch(() => null);
      if (all) {
        const mine = all.filter((c) => /muse\.ai$/.test(c.domain.replace(/^\./, '')));
        if (mine.some((c) => c.name === 'hatch_sess')) last = mine;
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  } finally {
    await b.close().catch(() => {});
  }
  return last && JSON.stringify(last.map((c) => ({ ...c, expirationDate: c.expires > 0 ? c.expires : undefined })));
}

module.exports = { MuseSession, museReachable, lookupGeo, pagePing, labelWindow, listWindows, showWindow, parseCookies, parseUsage, shutdown, loginInteractive, openAccountBrowser, MUSE_URL, INPUT_SEL, USER_AGENT };
