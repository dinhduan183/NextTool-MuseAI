// Proxy riêng của từng tài khoản. Lưu dạng ip:port, ip:port:user:pass hoặc kèm http:// https:// socks5://.
const HOST = String.raw`(?:[a-z0-9-]+\.)+[a-z0-9-]+|localhost`;
const RE_COLON = new RegExp(String.raw`^(?:(https?|socks5)://)?(${HOST}):(\d{1,5})(?::([^:\s]+):(\S+))?/?$`, 'i'); // ip:port[:user:pass]
const RE_AT = new RegExp(String.raw`^(?:(https?|socks5)://)?([^:\s/]+):(\S+)@(${HOST}):(\d{1,5})/?$`, 'i'); // user:pass@ip:port

// Trả về { server, username?, password? } đúng dạng Playwright cần, null nếu để trống. Sai thì báo lỗi, không kèm mật khẩu.
function parseProxy(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let scheme, host, port, user, pass, m;
  if ((m = RE_AT.exec(s))) [, scheme, user, pass, host, port] = m;
  else if ((m = RE_COLON.exec(s))) [, scheme, host, port, user, pass] = m;
  else throw new Error('Proxy sai định dạng, cần ip:port hoặc ip:port:user:pass');
  if (+port < 1 || +port > 65535) throw new Error('Cổng proxy phải từ 1 tới 65535');
  scheme = (scheme || 'http').toLowerCase();
  if (scheme === 'socks5' && user) throw new Error('Trình duyệt không hỗ trợ SOCKS5 có mật khẩu, hãy dùng proxy HTTP');
  return { server: `${scheme}://${host}:${port}`, ...(user ? { username: user, password: pass } : {}) };
}
const isProxy = (s) => RE_AT.test(s) || RE_COLON.test(s);
// Tuỳ chọn cho newContext(): rỗng nếu tài khoản dùng mạng máy.
const proxyOpt = (raw) => { const proxy = parseProxy(raw); return proxy ? { proxy } : {}; };
// Tên để hiện ra ngoài, không có user/mật khẩu.
const proxyName = (raw) => { try { const p = parseProxy(raw); return p ? p.server.replace(/^http:\/\//, '') : ''; } catch { return ''; } };
const proxyMsg = (raw) => `Lỗi proxy: không vào được muse.ai qua ${proxyName(raw)}`;
// Mở trang qua proxy (nếu có). Không kết nối được thì báo lỗi có e.proxy = true. Sai mật khẩu proxy thì Chromium
// không báo lỗi mà hiện trang trống mã 407, nên phải xem mã trước rồi mới chờ trang tải.
async function gotoVia(page, url, raw) {
  const fail = (more = '') => Object.assign(new Error(proxyMsg(raw) + more), { proxy: true });
  const r = await page.goto(url, { waitUntil: 'commit', timeout: 60000 }).catch((e) => { throw raw && /net::ERR_(?!ABORTED)/.test(e.message) ? fail() : e; });
  if (raw && r && r.status() === 407) throw fail(' (sai user hoặc mật khẩu proxy)');
  await page.waitForLoadState('domcontentloaded', { timeout: 60000 });
}

module.exports = { parseProxy, isProxy, proxyOpt, proxyName, proxyMsg, gotoVia };
