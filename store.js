// Ghi / đọc file dữ liệu an toàn: mất điện hay treo máy giữa chừng cũng không làm hỏng file đang dùng.
const fs = require('fs');
const path = require('path');

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Ghi ra file tạm, đẩy hẳn xuống ổ đĩa rồi mới thay file cũ. File chỉ người dùng máy này đọc được (có cookie, mật khẩu).
function writeSafe(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  for (let i = 0; ; i++) {
    try { return fs.renameSync(tmp, file); } catch (e) {
      // Windows: phần mềm diệt virus có thể đang giữ file trong tích tắc.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      if (i >= 5) { fs.writeFileSync(file, text); fs.rmSync(tmp, { force: true }); return; } // vẫn bị giữ: ghi thẳng như trước
      pause(40);
    }
  }
}

const day = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const list = (dir) => { try { return fs.readdirSync(dir).filter((f) => /^accounts-\d{4}-\d\d-\d\d\.json$/.test(f)).sort().reverse(); } catch { return []; } };

// Mỗi ngày một bản sao danh sách tài khoản, giữ `keep` bản mới nhất.
function backupDaily(file, dir, keep = 7) {
  const to = path.join(dir, `accounts-${day(Date.now())}.json`);
  if (fs.existsSync(to)) return;
  const text = fs.readFileSync(file, 'utf8');
  if (!JSON.parse(text).length) return; // danh sách trống thì không sao lưu
  fs.mkdirSync(dir, { recursive: true });
  writeSafe(to, text);
  for (const f of list(dir).slice(keep)) fs.unlinkSync(path.join(dir, f));
}

// Đọc danh sách tài khoản. File hỏng thì cất file hỏng sang một bên và lấy bản sao mới nhất còn đọc được.
// Trả về { data, note } — note là câu báo cho người dùng, null nếu bình thường.
function loadAccounts(file, dir) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { data: [], note: null }; throw e; }
  try { const data = JSON.parse(text); if (Array.isArray(data)) return { data, note: null }; } catch {}
  fs.copyFileSync(file, `${file}.hong-${Date.now()}`);
  for (const f of list(dir)) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (Array.isArray(data)) return { data, note: `File tài khoản bị hỏng, tool đã lấy lại ${data.length} tài khoản từ bản sao ngày ${f.slice(9, 19).split('-').reverse().join('/')}.` };
    } catch {}
  }
  return { data: [], note: 'File tài khoản bị hỏng và không có bản sao để lấy lại. File hỏng vẫn được giữ trong thư mục data.' };
}
module.exports = { writeSafe, backupDaily, loadAccounts };
