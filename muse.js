// Điều khiển muse.ai qua trình duyệt ngầm (Playwright).
// Muse gửi chat qua WebSocket mã hoá nên không gọi API trực tiếp được —
// tool gõ prompt vào ô chat, chờ video mới xuất hiện rồi tải blob mp4 về.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { readReply, readBusy, readOthers } = require('./reply');
const { withCode, askText, cancelText, OWN, matchChat, STILL, LOST } = require('./match');
const { proxyOpt, gotoVia } = require('./proxy');

const MUSE_URL = 'https://muse.ai/';
const INPUT_SEL = 'textarea[placeholder]';
const FILE_SEL = 'input[type=file]';
// Màn hình đăng nhập của Muse: thấy đúng màn hình này mới kết luận mất đăng nhập.
const LOGIN_HEADING = /^(Đăng nhập vào Muse|Log in to Muse|Sign in to Muse)$/i;
const LOGIN_TEXT = /Dùng email hoặc số di động|Tiếp tục bằng (Facebook|Instagram)|Continue with (Facebook|Instagram)|Use (your )?(email|mobile)/i;
const CHAT_WAIT = 30000; // chờ ô chat hiện
const POLL = 3000; // nhịp đọc khung chat khi chờ kết quả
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
// Không bấm được ô chat: nói rõ cái gì đang che, để người dùng biết đường xử lý.
function clickFault(e) {
  if (!/Timeout/.test(e.message)) return e;
  const by = /(<[^\n]{1,200}?>)[^\n]*intercepts pointer events/.exec(e.message);
  return new Error(`Không bấm được ô chat của Muse${by ? `, đang bị che bởi ${by[1]}` : ' sau 10 giây'}`);
}
const CONFIRM_WAIT = 5; // giây đếm ngược trước khi bấm xác nhận Đặt lại, để người dùng kịp huỷ
const cancelled = () => Object.assign(new Error('Đã huỷ đặt lại, chưa xoá gì'), { cancelled: true });

// Chỉ nhận màn hình yêu cầu hỗ trợ, tránh nhầm tin nhắn hoặc mất mạng tạm thời.
async function checkDisconnected(page) {
  const blocked = await page.evaluate((input) => {
    const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    if ([...document.querySelectorAll(input)].some(visible)) return false;
    const support = [...document.querySelectorAll('button, a, [role="button"]')].some((el) =>
      visible(el) && /^(?:Gửi phiếu yêu cầu hỗ trợ|(?:Submit|Send|Open|Create) (?:a )?support ticket)$/i.test((el.innerText || el.textContent || "").trim().replace(/\s+/g, ' ')));
    if (!support) return false;
    const text = document.body.innerText.replace(/\s+/g, ' ');
    return /Đã ngắt kết nối Muse|Muse (?:has been |is )?disconnected|disconnected Muse/i.test(text)
      && /bảo vệ thông tin|protect your (?:information|info|data)|to reconnect/i.test(text);
  }, INPUT_SEL);
  if (blocked) throw Object.assign(new Error('Muse đã ngắt kết nối. Cần gửi phiếu yêu cầu hỗ trợ cho Meta.'), { code: 'MUSE_DISCONNECTED' });
}

// Kiểm tra các hộp MP4 cấp ngoài để loại ảnh xem trước, HTML và file bị cắt.
function validVideo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10000 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  let movie = false, media = false;
  for (let i = 0; i < buf.length;) {
    if (i + 8 > buf.length) return false;
    let size = buf.readUInt32BE(i);
    const type = buf.toString('ascii', i + 4, i + 8);
    if (size === 1) {
      if (i + 16 > buf.length) return false;
      size = Number(buf.readBigUInt64BE(i + 8));
      if (size < 16) return false;
    } else if (!size) size = buf.length - i;
    if (size < 8 || i + size > buf.length) return false;
    if (type === 'moov' && buf.subarray(i, i + size).includes('vide')) movie = true;
    if (type === 'mdat' && size > 8) media = true;
    i += size;
  }
  return movie && media;
}

// Chỉ ghi tín hiệu kỹ thuật khi hết giờ. Không lưu HTML, nội dung chat hay log thô.
async function usageDiagnostic(page, error, step, attempt) {
  const evidence = ['intercepts pointer events', 'not enabled', 'not visible', 'not stable',
    'detached', 'outside of the viewport', 'locator resolved', 'click action done']
    .filter(s => error.message.includes(s));
  const snapshot = await page.evaluate(() => {
    const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    const all = sel => [...document.querySelectorAll(sel)].filter(visible);
    const buttons = all('button[aria-haspopup="menu"]');
    const button = buttons.find(b => /^(Cài đặt|Settings)$/.test(b.getAttribute('aria-label')));
    const rect = button?.getBoundingClientRect();
    const hit = rect && document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2);
    const overlay = hit && !button.contains(hit) ? hit : null;
    const dialogs = all('[role=dialog],[role=alertdialog],dialog,[aria-modal=true]');
    const text = dialogs.map(d => d.innerText).join('\n');
    const style = overlay && getComputedStyle(overlay);
    const bounds = overlay?.getBoundingClientRect();
    const labels = document.body.innerText.split('\n').map(s => s.trim());
    return {
      ready: document.readyState, chat: !!all('textarea[placeholder]').length,
      connected: labels.some(s => /^(Đã kết nối|Connected)$/i.test(s)),
      menus: buttons.length, button: !button ? 'missing' : button.matches(':disabled,[aria-disabled=true]') ? 'disabled'
        : !hit ? 'offscreen' : overlay ? 'covered' : 'clear',
      blocker: overlay ? ['DIV','BUTTON','IFRAME','SPAN','SVG'].includes(overlay.tagName) ? overlay.tagName : 'other' : null,
      modal: !!overlay?.closest('[role=dialog],[role=alertdialog],dialog,[aria-modal=true]'),
      layer: overlay ? { position: style.position, opacity: style.opacity,
        full: bounds.width >= innerWidth * 0.95 && bounds.height >= innerHeight * 0.95 } : null,
      inert: !!button?.closest('[inert]'), pointerDisabled: !!button && getComputedStyle(button).pointerEvents === 'none',
      pagePointerDisabled: getComputedStyle(document.body).pointerEvents === 'none',
      loading: all('[aria-busy=true],[role=progressbar]').length,
      settingsHidden: !button && !!document.querySelector('button[aria-label="Cài đặt"], button[aria-label="Settings"]'),
      dialogs: dialogs.length, menuItems: all('[role=menuitem]').length,
      prompt: !dialogs.length ? null : /cookie/i.test(text) ? 'cookie' : /notification|thông báo/i.test(text) ? 'notification'
        : /verify|xác minh/i.test(text) ? 'verification' : /what.*call|gọi.*là gì/i.test(text) ? 'name'
        : /Mức sử dụng|Usage/i.test(text) ? 'settings' : 'other'
    };
  }).catch(() => ({ unavailable: true }));
  return { step, attempt: attempt+1, evidence, ...snapshot };
}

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
  async open(checkOnly = false) {
    if (this.page && !this.page.isClosed()) return checkDisconnected(this.page);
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
        // Kiểm tra chỉ đọc cài đặt. Gửi prompt vẫn phải đợi Muse kết nối.
        if (checkOnly) {
          await this.waitChat(page, attempt === 1 ? 15000 : CHAT_WAIT);
          // readUsagePage chờ giao diện thực sự dùng được trước khi mở menu.
          await checkDisconnected(page);
        } else await this.settle(page);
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
        if (!mine || attempt >= 2 || e.code === 'MUSE_DISCONNECTED' || e.code === 'LOGIN_REQUIRED' || /cookie/i.test(e.message)) throw e;
      }
    }
  }

  async settle(page) {
    await this.waitChat(page);
    // Ô chat hiện trước khi Muse kết nối xong; gửi sớm sẽ bị nuốt mất.
    await page.getByText(/Đã kết nối|Connected/).first().waitFor({ state: 'visible', timeout: 40000 }).catch(() => {});
    await page.waitForTimeout(2000);
    await checkDisconnected(page);
    await this.keepCookies();
  }
  // Tải lại trang trong cùng phiên.
  async refresh() {
    await this.keepCookies();
    await gotoVia(this.page, MUSE_URL, this.account.proxy);
    await this.settle(this.page);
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

  async waitChat(page, timeout = CHAT_WAIT, redirected = false) {
    const chat = page.locator(INPUT_SEL).first(), login = page.getByText(LOGIN_TEXT).first();
    const landing = page.getByRole('heading', { name: LOGIN_HEADING }).first();
    const other = page.getByRole('button', { name: /^(Dùng tài khoản khác|Use another account|Use a different account)$/i }).first();
    const end = Date.now() + timeout;
    let seen = 0; // màn hình đăng nhập phải đứng yên vài giây, không phải chỉ thoáng qua lúc tải
    while (Date.now() < end) {
      try {
        if (await chat.isVisible()) return;
        await checkDisconnected(page);
        const saved = await landing.isVisible() && await other.isVisible();
        seen = saved || await login.isVisible() ? seen + 1 : 0;
        if (seen >= 5) {
          if (saved || redirected) throw Object.assign(new Error('Muse yêu cầu đăng nhập lại'), { code: 'LOGIN_REQUIRED' });
          throw new Error('Mất đăng nhập Muse, cookie đã hết hạn');
        }
      } catch (e) {
        if (!/Execution context was destroyed|because of a navigation/i.test(e.message)) throw e;
        seen = 0;
        redirected = true;
      }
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
  // onEnter: gọi ngay trước khi bấm gửi, từ lúc đó Muse có thể đã nhận.
  async sendPrompt(prompt, log, onEnter = () => {}) {
    const box = this.page.locator(INPUT_SEL).first();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await this.dismissDialogs(log);
      await box.click({ timeout: 10000 }).catch((e) => { throw clickFault(e); });
      await box.fill('');
      await this.page.keyboard.insertText(prompt);
      await this.page.waitForTimeout(500);
      onEnter();
      await box.press('Enter');
      const sent = await this.page
        .waitForFunction((sel) => !document.querySelector(sel)?.value.trim(), INPUT_SEL, { timeout: 6000 })
        .then(() => true)
        .catch(() => false);
      if (sent) return;
      log(`Muse chưa nhận tin nhắn, thử gửi lại (${attempt}/3)`);
      await this.page.waitForTimeout(4000);
    }
    throw Object.assign(new Error('Muse không nhận tin nhắn (đã thử gửi 3 lần)'), { notSent: true });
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
  async readUsage({ checkOnly = false, diagnostics } = {}) {
    try {
      return await this.readUsagePage(checkOnly, diagnostics);
    } catch (e) {
      const page = this.page;
      if (!page || page.isClosed()) throw e;
      const navigation = /Execution context was destroyed|because of a navigation/i.test(e.message);
      if (!navigation && !e.usageMenu) throw e;
      // Không tải lại khung chat đang dùng để tạo hoặc nhận kết quả.
      if (checkOnly && !navigation) {
        try {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
        } catch (err) {
          if (err.name !== 'TimeoutError') throw err;
          throw Object.assign(new Error('Quá thời gian tải lại trang hạn mức'), { usageMenu: true });
        }
      }
      await this.waitChat(page, CHAT_WAIT, true);
      return this.readUsagePage(checkOnly, diagnostics);
    }
  }

  async waitSettings(button, diagnostics, timeout = 30000) {
    const page = this.page;
    const end = Date.now() + timeout;
    try {
      const ready = await page.waitForFunction(input => {
        const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
        const shown = selector => [...document.querySelectorAll(selector)].some(visible);
        if (!shown(input) || shown('[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open]')) return false;
        const btn = [...document.querySelectorAll('button[aria-haspopup="menu"]')].find(el =>
          /^(Cài đặt|Settings)$/.test(el.getAttribute('aria-label')) && visible(el));
        if (!btn || btn.closest('[inert],[aria-disabled=true],[aria-busy=true]') || btn.disabled) return false;
        const r = btn.getBoundingClientRect();
        if (!btn.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))) return false;
        // Một số bố cục ẩn nhãn kết nối. Khi đó kiểm tra trực tiếp khả năng tương tác.
        const labels = document.body.innerText.split('\n').map(s => s.trim());
        return labels.some(s => /^(Đã kết nối|Connected)$/i.test(s)) ||
          !labels.some(s => /^(Đang kết nối|Connecting|Reconnecting|Đang kết nối lại)[.…]*$/i.test(s));
      }, INPUT_SEL, { timeout, polling: 150 });
      await ready.dispose();
      await button.click({ trial: true, timeout: Math.max(1, end - Date.now()) });
    } catch (e) {
      if (e.name !== 'TimeoutError') throw e;
      await checkDisconnected(page);
      const info = await usageDiagnostic(page, e, 'Chờ giao diện Cài đặt', 0);
      diagnostics?.push(info);
      const reason = info.dialogs ? 'Có hộp thoại đang mở' : info.inert || info.button === 'covered'
        ? 'Giao diện Cài đặt đang bị che hoặc bị khoá' : info.button === 'missing'
        ? 'Chưa hiện nút Cài đặt' : info.button === 'disabled' ? 'Nút Cài đặt chưa bật'
        : 'Giao diện Muse chưa sẵn sàng';
      throw Object.assign(new Error(reason), { usageMenu: true });
    }
  }

  async readUsagePage(checkOnly, diagnostics) {
    await this.open(checkOnly);
    const page = this.page;
    const button = page.locator('button[aria-haspopup="menu"][aria-label="Cài đặt"]:visible, button[aria-haspopup="menu"][aria-label="Settings"]:visible').first();
    const item = page.getByRole('menuitem', { name: /Cài đặt|Settings/i }).first();
    const fail = (message) => Object.assign(new Error(message), { usageMenu: true });
    const escape = () => page.keyboard.press('Escape').catch(() => {});
    await escape();
    try {
      await this.waitSettings(button, diagnostics);
      for (let attempt = 0; attempt < 2; attempt++) {
        let reason = 'Không bấm được nút Cài đặt';
        try {
          await button.click({ timeout: 5000 });
          reason = 'Không mở được menu Cài đặt';
          await item.click({ timeout: 3000 });
          reason = 'Không thấy hộp thoại Cài đặt';
          await page.locator('[role=dialog]:visible').first().waitFor({ timeout: 3000 });
          break;
        } catch (e) {
          if (e.name !== 'TimeoutError') throw e;
          if (diagnostics) diagnostics.push(await usageDiagnostic(page, e, reason, attempt));
          if (attempt) throw fail(reason);
          await escape();
          await this.waitSettings(button, diagnostics);
        }
      }
      const result = await page.evaluate(() => new Promise(resolve => {
        let reason = 'Không thấy mục Mức sử dụng';
        const finish = result => {
          observer.disconnect();
          clearTimeout(timer);
          resolve(result);
        };
        const read = () => {
          for (const dlg of document.querySelectorAll('[role=dialog]')) {
            if (!dlg.getClientRects().length || getComputedStyle(dlg).visibility !== 'visible') continue;
            const lines = dlg.innerText.split('\n').map(s => s.trim()).filter(Boolean);
            const start = lines.findIndex(s => /^(Mức sử dụng|Usage)$/i.test(s));
            if (start < 0) continue;
            reason = 'Mức sử dụng chưa hiện phần trăm của gói';
            const part = lines.slice(start + 1);
            const end = part.findIndex(s => /^(Nâng cấp|Upgrade|Ngôn ngữ|Language|Giao diện|Appearance)(?:\s|$)/i.test(s));
            const section = end < 0 ? part : part.slice(0, end);
            const extra = section.findIndex(s => /^(Token bổ sung|(?:Additional|Extra|Bonus) tokens)/i.test(s));
            const plan = extra < 0 ? section : section.slice(0, extra);
            const used = s => /(?:Đã dùng\s*\d+\s*%|\d+\s*%\s*used|Used\s*\d+\s*%)/i.test(s);
            if (!plan.some(used)) continue;
            if (extra >= 0 && !section.slice(extra).some(used)) {
              reason = 'Token bổ sung chưa hiện phần trăm';
              continue;
            }
            return finish({ text: ['Usage', ...section.filter(s => !s.includes('%') || used(s))].join('\n') });
          }
        };
        const observer = new MutationObserver(read);
        const timer = setTimeout(() => finish({ err: reason }), 20000);
        observer.observe(document.body, { subtree: true, childList: true, characterData: true,
          attributes: true, attributeFilter: ['hidden', 'class', 'style', 'aria-hidden'] });
        read();
      }));
      if (result.err) throw fail(result.err);
      const usage = parseUsage(result.text);
      if (!(usage.planUsed >= 0 && usage.planUsed <= 100)) throw fail('Phần trăm hạn mức không hợp lệ');
      return usage;
    } finally {
      await escape();
      if (!checkOnly) await page.waitForTimeout(400);
      if (!page.isClosed()) await checkDisconnected(page);
    }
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

  // Đọc cả khung chat theo thứ tự từ trên xuống → [{ text, own }, { video: id }, { image: src }], xem matchChat.
  // sents: nguyên văn các tin nhắn đã gửi mà không có mã (ảnh, hoặc prompt gửi từ bản cũ).
  async scan(sents) {
    if (!(await this.page.locator(INPUT_SEL).first().isVisible()) &&
        (await this.page.getByText(LOGIN_TEXT).first().isVisible() ||
         await this.page.getByRole('heading', { name: LOGIN_HEADING }).first().isVisible())) {
      await this.waitChat(this.page, 6000, true);
    }
    await checkDisconnected(this.page);
    return this.page.evaluate(({ sents, OWN }) => {
      const norm = (s) => s.replace(/\s+/g, ' ').trim();
      const own = new RegExp(OWN), want = new Set(sents.map(norm)), longest = Math.max(0, ...[...want].map((x) => x.length));
      const SKIP = '[data-hatch-avatar-host],[data-testid^="hatch-status-panel"],[role="complementary"],[role="dialog"],form,textarea,script,style,noscript,tm-label';
      const BOX = '[data-testid="hatch-chat-attachment-presentation-video"]';
      const ev = [];
      let buf = '', block = null;
      const flush = () => { if (norm(buf)) { const t = buf.replace(/[^\S\n]+/g, ' ').trim(); ev.push({ text: t, own: want.has(norm(t)) || own.test(norm(t)) }); } buf = ''; };
      const mark = (el) => { if (!el.dataset.tmV) el.dataset.tmV = String((window.__tmV = (window.__tmV || 0) + 1)); return el.dataset.tmV; };
      const blockOf = (el) => { while (el.parentElement && getComputedStyle(el).display.startsWith('inline')) el = el.parentElement; return el; };
      (function walk(node) {
        for (const n of node.childNodes) {
          if (n.nodeType === 3) {
            if (!n.textContent.trim()) { if (buf) buf += ' '; continue; }
            const p = n.parentElement;
            if (p.offsetParent === null) continue;
            const b = blockOf(p);
            if (b !== block) { flush(); block = b; }
            buf += n.textContent;
          } else if (n.nodeType === 1) {
            if (n.matches(SKIP)) continue;
            if (n.tagName === 'BR') { buf += '\n'; continue; }
            if (n.matches(BOX)) { flush(); ev.push({ video: mark(n) }); continue; }
            if (n.tagName === 'VIDEO') { if ((n.currentSrc || n.src) && n.readyState >= 1 && n.duration > 0) { flush(); ev.push({ video: mark(n) }); } continue; }
            if (n.tagName === 'IMG') { // ảnh Muse tạo ra nằm trong nút "Mở hình ảnh đã tạo …"
              const btn = n.closest('button,[role="button"]');
              if (btn && n.complete && n.naturalWidth && /hình ảnh đã tạo|generated image/i.test(btn.getAttribute('aria-label') || '')) { flush(); ev.push({ image: n.currentSrc || n.src }); }
              continue;
            }
            if (want.size && n.textContent.length <= longest * 2 + 50 && want.has(norm(n.textContent)) && !n.querySelector('img,video,button,' + BOX)) { flush(); ev.push({ text: norm(n.textContent), own: true }); continue; }
            walk(n);
          }
        }
      })(document.body);
      flush();
      return ev;
    }, { sents, OWN });
  }

  // Tải một video trong khung chat. Muse chỉ hiện ảnh xem trước, rê chuột vào mới gắn thẻ <video>. Chưa tải được thì trả về null.
  async grabVideo(id, log = () => {}, halt = () => false) {
    const fast = await this.grabPreview(id).catch(e => {
      if (!this.page || this.page.isClosed()) throw e;
      return null;
    });
    if (fast && validVideo(fast.buf)) return fast;
    if (halt()) return null;
    log('Không lấy được video từ ảnh xem trước → mở video và bấm Lưu');
    return this.saveVideo(id, log, halt);
  }

  async grabPreview(id) {
    const box = this.page.locator(`[data-tm-v="${id}"]`);
    const src = () => box.evaluate((el) => { const v = el.tagName === 'VIDEO' ? el : el.querySelector('video'); return v && v.readyState >= 1 && v.duration > 0 ? v.currentSrc || v.src : null; }, null, { timeout: 3000 }).catch(() => null);
    let s = await src();
    for (let i = 0; !s && i < 8; i++) {
      if (i % 4 === 0) await box.hover({ timeout: 5000 }).catch(() => {});
      await this.page.waitForTimeout(1000);
      s = await src();
    }
    return s ? this.grab(s) : null;
  }

  async saveVideo(id, log = () => {}, halt = () => false) {
    const page = this.page;
    const box = page.locator(`[data-tm-v="${id}"]`);
    const viewer = page.locator('[role=dialog]:visible,dialog:visible');
    const more = viewer.getByRole('button', { name: /^(Lựa chọn khác|Tùy chọn khác|Tuỳ chọn khác|More options|More actions|More)$/i });
    const save = page.getByText(/^(Lưu|Save|Download|Tải xuống)$/i).filter({ visible: true });
    let step = 'mở đúng thẻ video', opened = false, download, timer;
    try {
      if (await viewer.count() || await save.count()) return null;
      await box.click({ timeout: 5000 });
      opened = true;
      step = 'chờ trình phát video';
      // Không đợi thẻ video: trình xem có thể cho Lưu trước khi phát được.
      await more.first().waitFor({ state: 'visible', timeout: 12000 });
      if (await more.count() !== 1) { log('Số nút trong trình xem: ' + await more.count()); return null; }
      if (halt()) return null;
      step = 'mở Lựa chọn khác';
      const until = Date.now() + 180000;
      while (!(await save.count())) {
        if (halt()) return null;
        if (Date.now() >= until) throw Object.assign(new Error(), { name: 'TimeoutError' });
        if (!(await more.isVisible())) throw new Error();
        if (!(await more.isEnabled({ timeout: 2000 }))) {
          if (await viewer.getByText(/Không thể hiển thị file phương tiện|Unable to display media|Couldn.t display media/i).first().isVisible()) {
            log('Muse báo không thể hiển thị file phương tiện trong trình xem');
            return null;
          }
          await page.waitForTimeout(500);
          continue;
        }
        await more.click({ timeout: 5000 });
        await save.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
      }
      step = 'bấm Lưu';
      if (halt()) return null;
      const pending = page.waitForEvent('download', { timeout: 90000 }).catch(() => null);
      await save.click({ timeout: 5000 });
      step = 'nhận file từ Muse';
      download = await pending;
      if (!download) throw new Error();
      const file = await Promise.race([download.path(), new Promise((_, reject) => {
        const deadline = Date.now() + 90000;
        timer = setInterval(() => {
          if (!halt() && Date.now() < deadline) return;
          clearInterval(timer);
          download.cancel().catch(() => {});
          reject(Object.assign(new Error(), { name: 'TimeoutError' }));
        }, 1000);
      })]);
      clearInterval(timer);
      step = 'xác thực MP4';
      const buf = await fs.promises.readFile(file);
      if (!validVideo(buf)) throw new Error();
      log(`Đã tải video bằng nút Lưu (${buf.length} byte)`);
      return { buf, type: 'video/mp4' };
    } catch (e) {
      if (page.isClosed()) throw e;
      log(`Không tải được bằng nút Lưu ở bước ${step} (${e.name === 'TimeoutError' ? 'hết thời gian chờ' : 'không khả dụng'})`);
      return null;
    } finally {
      clearInterval(timer);
      if (download) await download.delete().catch(() => {});
      if (opened && !page.isClosed()) {
        await page.keyboard.press('Escape').catch(() => {});
        if (await more.first().isVisible().catch(() => false)) await page.keyboard.press('Escape').catch(() => {});
      }
    }
  }
  async grab(src) {
    await this.page.waitForTimeout(1500); // chờ blob tải xong
    const { b64, type } = await this.page.evaluate(async (src) => {
      const blob = await (await fetch(src)).blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return { b64: btoa(bin), type: blob.type };
    }, src);
    const buf = Buffer.from(b64, 'base64');
    return buf.length < 10000 ? null : { buf, type };
  }

  // Muse dừng và hỏi có muốn thử lại: bấm nút "Thử tạo lại…" mới nhất sau tin nhắn của mình; không có nút hoặc bấm không ăn thì nhắn tin.
  // changed() = khung chat đã có chữ mới sau khi bấm.
  async retryHere(what, changed, log) {
    const page = this.page;
    await this.dismissDialogs(log);
    const has = await page.evaluate((OWN) => {
      document.querySelectorAll('[data-tm-retry]').forEach((e) => e.removeAttribute('data-tm-retry'));
      const own = new RegExp(OWN), mine = [...document.querySelectorAll('body *')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && own.test(e.textContent.replace(/\s+/g, ' ').trim())).pop();
      const b = [...document.querySelectorAll('button')].filter((x) => (!mine || mine.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING)
        && !x.disabled && /^(Thử (tạo )?lại|Try again|Retry)/i.test(x.innerText.trim())).pop();
      if (b) b.setAttribute('data-tm-retry', '1');
      return !!b;
    }, OWN);
    if (has && (await page.locator('[data-tm-retry]').click({ timeout: 5000 }).then(() => true, () => false))) {
      for (let i = 0; i < 10; i++) {
        await page.waitForTimeout(1000);
        if (await changed()) return;
      }
    }
    log('Không bấm được nút thử lại, nhắn tin cho Muse');
    await this.sendPrompt(`Thử tạo lại ${what} ngay`, log);
  }
  // Gửi 1 prompt rồi chờ tới khi có kết quả rõ ràng: có video/ảnh thì trả về { file, size, review, old }, Muse từ chối thì báo lỗi
  // "Muse không tạo …". Không có hạn giờ: Muse im lặng quá askMs thì tải lại trang, nhắn hỏi rồi chờ tiếp.
  // me = { code, sent, prompt }. resume = prompt đã gửi từ trước, chỉ quay lại khung chat để chờ.
  // halt() = null, hoặc lý do ngừng chờ: 'stop' | 'skip' | 'taken' (đã có video từ tài khoản khác) | 'quit' (tắt tool).
  // debt = các prompt cũ tài khoản còn nợ: { list(), want(d), got(d, file), drop(d), told(codes) }.
  async generate({ kind = 'video', me, resume = false, images = [], outDir, fileBase, askMs, restMs, busyRetry = 0, log, halt = () => null, debt, onEnter = () => {}, onSent = () => {}, onUnsent = () => {}, onWait = () => {}, onSteady = () => {} }) {
    const what = kind === 'image' ? 'ảnh' : 'video', isImg = kind === 'image';
    const text = withCode(me.sent, me.code);
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const noTime = (t) => norm(t.replace(/\b\d{1,2}:\d{2}\b/g, ' '));
    let entered = resume;
    // Người dùng dừng / bỏ qua: nhắn Muse huỷ rồi mới thôi, để Muse không để dành prompt này trả vào lượt sau.
    const check = async () => {
      const why = halt();
      if (!why) return;
      let told = false;
      if (entered && why !== 'quit') {
        log('Nhắn Muse huỷ yêu cầu này');
        told = await Promise.race([this.sendPrompt(cancelText(me.code ? [me.code] : [], what), log).then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 20000))]);
      }
      if (!this.context || halt() === 'quit') await this.close();
      throw Object.assign(new Error('Đã ngừng chờ'), { halt: why, told });
    };
    const write = (got, dir, base) => {
      const ext = isImg ? ({ 'image/png': '.png', 'image/jpeg': '.jpg' }[got.type] || '.webp') : '.mp4';
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${base}${ext}`);
      fs.writeFileSync(file, got.buf);
      return { file, size: got.buf.length };
    };
    const misses = new Map(); // video chưa tải được → số lần đã thử
    const fetchVideo = async (id) => {
      const got = await this.grabVideo(id, log, halt);
      if (!got) misses.set(id, (misses.get(id) || 0) + 1);
      return got;
    };
    const read = async () => matchChat(await this.scan([me.sent, ...debt.list().map((d) => d.sent)].filter(Boolean)), me, debt.list());
    // Muse trả dồn cả video của prompt cũ: đưa về đúng prompt đó. Trả về kết quả nếu video cũ chính là của prompt đang làm.
    const collect = async (r) => {
      for (const { d, id, review } of r.debts) {
        if (!debt.list().some((x) => x.code === d.code && x.id === d.id) || (misses.get(id) || 0) >= 3) continue;
        const to = debt.want(d);
        if (!to) { debt.drop(d); continue; }
        const got = await fetchVideo(id);
        if (!got) continue;
        const f = { ...write(got, to.dir, to.base), review: review ? 'Muse gửi nhiều video cùng lúc, tool ghép theo thứ tự' : null };
        debt.drop(d);
        if (to.mine) return { ...f, old: true };
        debt.got(d, f);
      }
      return null;
    };

    await this.open();
    await check();

    if (!resume) {
      if (!isImg && debt.list().length) {
        const old = await collect(await read());
        if (old) { log('Muse đã gửi video của prompt này từ lần trước'); return old; }
        const off = debt.list().filter((d) => d.cancel && !d.told && d.code).map((d) => d.code);
        if (off.length) {
          log(`Nhắn Muse huỷ ${off.length} yêu cầu cũ`);
          await this.sendPrompt(cancelText(off), log).then(() => debt.told(off), () => {});
          await this.quiet(20000);
        }
        await check();
      }
      const enter = () => { if (!entered) { entered = true; onEnter(); } };
      const attach = async () => {
        if (!images.length) return;
        log(`Đính ${images.length} ảnh tham chiếu`);
        await this.page.setInputFiles(FILE_SEL, images);
        await this.waitAttached(images.length);
      };
      // Lỗi trước khi Muse nhận prompt: tải lại trang và thử thêm đúng 1 lần.
      for (let t = 1; ; t++) {
        try {
          await attach();
          await this.sendPrompt(text, log, enter);
          break;
        } catch (e) {
          await check();
          if (entered && e.notSent) { entered = false; onUnsent(); }
          if (t >= 2 || e.proxy || !this.context) throw e;
          await checkDisconnected(this.page);
          log(`${e.message.split('\n')[0]} → tải lại trang và thử lại 1 lần`);
          await this.refresh();
          if (entered) {
            if ((await read()).anchor >= 0) break; // thật ra đã gửi được
            entered = false;
            onUnsent();
          }
        }
      }
    }
    onSent();
    log(resume ? `Quay lại khung chat, chờ tiếp ${what}…` : `Đã gửi prompt${me.code ? ` (mã TM-${me.code})` : ''}, đang chờ Muse tạo ${what}…`);

    const clean = (raw) => norm(norm(raw).split(norm(me.sent)).join(' ')).replace(/^[\s👍]+/u, '').replace(/\s*(Nhắn tin|Message)$/i, '').trim();
    // Bấm nút thử lại thì không có tin nhắn mới làm mốc: chỉ xét chữ khác với trước lúc bấm (bỏ mốc giờ vì nó tự đổi).
    let base = '', from = -1, lastReply = '', stable = 0;
    const fresh = (raw) => {
      const r = clean(raw);
      if (!base) return r;
      const t = noTime(r);
      let i = 0;
      while (i < base.length && t[i] === base[i]) i++;
      return t.slice(i).trim();
    };
    const begun = Date.now();
    let quiet = resume ? begun - Math.max(0, askMs - 30000) : begun; // lúc Muse nói câu gần nhất; mở lại tool thì hỏi sớm
    let askAt = 0, asked = 0, lost = 0, resent = 0, busyN = 0, retried = 0, nextTry = 0, looseN = 0, polls = 0, seen = false;
    for (;;) {
      await this.page.waitForTimeout(POLL);
      await check();
      const r = await read();
      if (++polls === 5) onSteady();
      if (r.anchor >= 0) seen = true;
      else if (!seen && !askAt && Date.now() - begun > 30000) quiet = 0; // không thấy tin nhắn của mình trong khung chat: tải lại và hỏi luôn
      if (isImg) {
        // Ảnh không gắn mã: lấy ảnh cuối nằm sau tin nhắn của mình.
        const src = r.anchor >= 0 && r.images[r.images.length - 1];
        const got = src && (await this.grab(src));
        if (got) return { ...write(got, outDir, fileBase), review: null };
        if (src) throw new Error('File ảnh tải về quá nhỏ, có thể lỗi');
      } else {
        const old = await collect(r);
        if (old) return old;
        let id = null, review = null;
        if (r.mine.length) {
          const m = r.mine[r.mine.length - 1];
          id = m.id;
          if (m.review) review = 'Muse gửi nhiều video cùng lúc, tool ghép theo thứ tự';
        } else if (r.loose.length && ++looseN >= 3) { // chờ thêm 2 nhịp cho Muse kịp ghi chú
          id = r.loose[r.loose.length - 1];
          if (r.loose.length > 1) review = 'Muse gửi nhiều video cùng lúc mà không ghi mã';
          else if (debt.list().length) review = 'Muse không ghi mã, mà tài khoản còn video của prompt khác';
          else if (readOthers(clean(r.reply))) review = 'Muse không ghi mã và có nhắc tới video khác';
        }
        if (id) {
          onWait({ why: 'download' });
          const got = await fetchVideo(id);
          await check();
          if (got) return { ...write(got, outDir, fileBase), review };
          if (misses.get(id) % 4 === 0) { log('Chưa tải được video, tải lại trang'); await this.refresh(); }
          continue;
        }
      }

      if (r.from !== from) { from = r.from; base = ''; resent = 0; }
      if (r.reply && noTime(r.reply) !== noTime(lastReply)) { lastReply = r.reply; this.lastReply = r.reply; stable = 0; if (!askAt) quiet = Date.now(); } else if (r.reply) stable++;
      // Muse đã trả lời xong (chữ đứng yên ~9 giây) mà là lời từ chối → báo ngay.
      const said = r.reply ? fresh(r.reply) : '';
      const over = said ? readBusy(said) : null, no = stable >= 3 && said ? readReply(said) : null;
      const hard = no && ['limit', 'region', 'content'].includes(no.kind);
      if (over && over.waiting && over.resent > resent) { resent = over.resent; onWait({ why: 'busy', n: ++busyN }); log(`Muse quá tải và đang tự thử lại (lần ${busyN}) → chờ tiếp`); }
      if (hard) { log(`Muse trả lời: ${said.slice(0, 1000)}`); throw new Error(`Muse không tạo ${what}: ${no.text}`); }
      if (over && !over.waiting && stable >= 3 && (no || over.stopped)) {
        // Muse quá tải, dừng hẳn và hỏi có thử lại không. Prompt vẫn ở lại tài khoản này: thử lại ngay vài lần, sau đó giãn ra.
        if (!nextTry && retried >= busyRetry) {
          nextTry = Date.now() + restMs;
          log(`Muse trả lời: ${said.slice(0, 1000)}`);
          log(`Muse quá tải và dừng → thử lại lúc ${new Date(nextTry).toLocaleTimeString('vi-VN')}`);
          onWait({ why: 'stopped', until: nextTry });
        }
        if (nextTry && Date.now() < nextTry) continue;
        retried++;
        log(`Muse quá tải và dừng → thử lại tại chỗ (lần ${retried})`);
        base = noTime(clean(r.reply));
        await this.retryHere(what, async () => !!fresh((await read()).reply), log);
        onWait({ why: 'retry', n: retried });
        nextTry = stable = resent = 0;
        lastReply = '';
        quiet = Date.now();
        continue;
      }
      const still = asked && STILL.test(said) && !/muốn[^.!?]{0,40}(thử|tạo) lại/i.test(said);
      if (asked && stable >= 3 && !still && LOST.test(said)) {
        log(`Muse trả lời: ${said.slice(0, 1000)}`);
        if (lost >= 2) throw new Error(`Muse không tạo ${what}: đã gửi lại 2 lần mà Muse vẫn không nhận ra yêu cầu`);
        lost++;
        log('Muse không còn nhớ yêu cầu này → gửi lại prompt ở chính tài khoản này');
        if (images.length) { await this.page.setInputFiles(FILE_SEL, images); await this.waitAttached(images.length); }
        await this.sendPrompt(text, log);
        asked = askAt = stable = 0;
        lastReply = '';
        quiet = Date.now();
        continue;
      }
      if (no && !still && !over) { log(`Muse trả lời: ${said.slice(0, 1000)}`); throw new Error(`Muse không tạo ${what}: ${no.text}`); }

      if (askAt ? Date.now() >= askAt : Date.now() - quiet >= askMs) {
        if (!askAt) { // trang mở lâu có thể đã đứng: tải lại xem có kết quả chưa rồi mới hỏi
          log(`Muse im lặng ${Math.round((Date.now() - (quiet || begun)) / 60000)} phút → tải lại trang để kiểm tra`);
          await this.refresh();
          askAt = Date.now() + 9000;
          continue;
        }
        askAt = 0;
        asked++;
        log(`Vẫn chưa có ${what} → nhắn hỏi Muse (lần ${asked})`);
        await this.sendPrompt(askText(me.code, what), log);
        onWait({ why: 'ask', n: asked });
        seen = true;
        stable = 0;
        lastReply = '';
        quiet = Date.now();
      }
    }
  }

  // Chờ khung chat đứng yên khoảng 6 giây (Muse trả lời xong), tối đa ms.
  async quiet(ms) {
    const end = Date.now() + ms;
    let last = null, same = 0;
    while (Date.now() < end && same < 2) {
      await this.page.waitForTimeout(POLL);
      const t = JSON.stringify(await this.scan([]));
      same = t === last ? same + 1 : 0;
      last = t;
    }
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
