const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const os = require('os');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const { readReply } = require('./reply');
const { MuseSession, museReachable, parseCookies, shutdown, loginInteractive, openAccountBrowser } = require('./muse');

const PORT = process.env.PORT || 3456;
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const OUTPUT = path.join(ROOT, 'output');
fs.mkdirSync(UPLOADS, { recursive: true });
fs.mkdirSync(OUTPUT, { recursive: true });

const ACC_FILE = path.join(DATA, 'accounts.json');
const JOB_FILE = path.join(DATA, 'jobs.json');
const SET_FILE = path.join(DATA, 'settings.json');
const load = (f, d) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; }
};
const save = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

const USAGE_TTL = 30 * 60 * 1000; // kiểm tra lại hạn mức nếu số liệu cũ hơn 30 phút
const EXHAUSTED_RECHECK = 6 * 60 * 60 * 1000; // tài khoản hết hạn mức: 6 tiếng thử lại 1 lần
const MAX_STRIKES = 3; // tài khoản lỗi chừng này prompt liên tiếp (lỗi không rõ nguyên nhân, kể cả cookie) thì khoá
const MAX_GOOD_FAILS = 3; // mục lỗi ở chừng này tài khoản tốt thì kết luận lỗi do prompt
const GOOD_WINDOW = 24 * 60 * 60 * 1000; // tài khoản tốt = không bị khoá và đã tạo thành công trong 24 tiếng qua
const LIMIT_BLOCK = 24 * 60 * 60 * 1000; // tài khoản bị giới hạn hoặc bị lỗi khi tạo: khoá 24 tiếng rồi tự mở lại

const WEEK = 7 * 24 * 60 * 60 * 1000;
// Muse báo hết giới hạn tạo video hàng tuần (tính theo 7 ngày gần nhất) → khoá 7 ngày, các lỗi khác khoá 24 tiếng.
const isWeekLimit = (b) => b.reason === 'limit' && /giới hạn (tạo )?(video |ảnh |hình ảnh )?(hàng tuần|(trong )?7 ngày)|weekly (video |image )?((creation|generation) )?limit/i.test(b.msg || '');
const blockUntil = (b) => (b.reason === 'region' ? null : b.at + (isWeekLimit(b) ? WEEK : LIMIT_BLOCK));
// Số video tool đã tạo bằng tài khoản này trong 7 ngày qua.
const weekVideos = (a) => (a.videoAt || []).filter((t) => Date.now() - t < WEEK);

// Phân loại lỗi "Muse không tạo video: …" theo câu Muse trả lời; lỗi khác trả về null.
function replyKind(msg) {
  const m = /^Muse không tạo [^:]*: ([\s\S]*)/.exec(msg || '');
  return m ? (readReply(m[1]) || { kind: 'other' }).kind : null;
}
// Muse từ chối vì lý do của tài khoản (không phải do prompt) → khoá tài khoản, không giao thêm mục.
// Trả về 'region' (không hỗ trợ vùng/quốc gia), 'limit' (bị giới hạn lượt tạo) hoặc null.
function blockReason(msg) {
  const k = replyKind(msg);
  return k === 'limit' || k === 'region' ? k : null;
}
// Lỗi chắc chắn do mục này: Muse nói rõ nội dung vi phạm, hoặc thiếu / không đọc được ảnh tham chiếu.
// Từ chối chung chung ("mình chưa tạo được") không tính ở đây: có thể do tài khoản.
const isJobFault = (msg) => replyKind(msg) === 'content' || /\b(ENOENT|EACCES|EPERM)\b/.test(msg || '');
// Máy không ghi được file (đầy ổ, mất quyền ghi thư mục output): mục nào cũng sẽ lỗi → tạm dừng hàng chờ.
const isDiskFault = (msg) => /\b(ENOSPC|EDQUOT|EROFS)\b/.test(msg || '') || (/\b(EACCES|EPERM)\b/.test(msg || '') && msg.includes(OUTPUT));

// Xoá số lần lỗi (vừa mở khoá / có cookie mới): tài khoản được thử lại cả các mục từng lỗi ở nó.
function clearStrikes(acc) {
  acc.strikes = 0;
  acc.strikeJobs = [];
  if (acc.block && acc.block.reason === 'error') delete acc.block;
  for (const j of jobs) if (j.status === 'queued' && j.tried) j.tried = j.tried.filter((id) => id !== acc.id);
}
const isGood = (a) => !a.block && Date.now() - (a.lastOkAt || 0) < GOOD_WINDOW;
// Đã kết luận lỗi do prompt: bỏ lần lỗi mà mục này gây ra cho các tài khoản, mở lại tài khoản bị khoá vì nó.
function forgiveJob(job) {
  for (const a of accounts) {
    if (!(a.strikeJobs || []).includes(job.id)) continue;
    a.strikeJobs = a.strikeJobs.filter((id) => id !== job.id);
    a.strikes = a.strikeJobs.length;
    if (a.block && a.block.reason === 'error') { delete a.block; a.status = a.usage ? 'ok' : 'new'; }
    if (!a.strikes && !a.block) a.lastError = null;
  }
}
function unblock(acc) {
  clearStrikes(acc);
  delete acc.autoResetAt;
  delete acc.resetErr;
  delete acc.block;
  acc.status = acc.usage ? (acc.usage.exhausted ? 'exhausted' : 'ok') : 'new';
  acc.lastError = null;
}

let accounts = load(ACC_FILE, []);
let jobs = load(JOB_FILE, []);
let settings = Object.assign({ headless: true, timeoutMin: 10, wrapPrompt: true, notify: true, autoPrune: true, warnOutputGB: 0, paused: false, maxThreads: 0, loginParallel: 3 }, load(SET_FILE, {}));
const HIST_FILE = path.join(DATA, 'history.json');
let history = Object.assign({ video: [], image: [] }, load(HIST_FILE, {}));
// Job đang chạy dở khi tắt tool → đưa về hàng chờ.
jobs.forEach((j) => {
  if (!j.kind) j.kind = 'video';
  if (!j.batch) j.batch = `old-${j.kind}-${Math.floor(j.createdAt / 60000)}`;
  if (j.status === 'running') j.status = 'queued';
  (j.images || []).forEach((i) => { if (!i.file && i.path) i.file = path.basename(i.path); });
});
// Lần đầu có bộ đếm video 7 ngày: lấy từ các mục đã xong còn trong danh sách.
accounts.forEach((a) => {
  if (!a.videoAt) a.videoAt = jobs.filter((j) => j.status === 'done' && j.kind === 'video' && j.accountId === a.id && Date.now() - j.finishedAt < WEEK).map((j) => j.finishedAt);
});
// Nhật ký mỗi mục nằm ở file riêng data/logs/<id>.log, không nằm trong jobs.json cho nhẹ.
const LOGS = path.join(DATA, 'logs');
fs.mkdirSync(LOGS, { recursive: true });
const logFile = (id) => path.join(LOGS, id + '.log');
const dropLog = (id) => fs.unlink(logFile(id), () => {});
jobs.forEach((j) => {
  if (Array.isArray(j.logs)) {
    if (j.logs.length) fs.writeFileSync(logFile(j.id), j.logs.join('\n') + '\n');
    j.nlog = j.logs.length;
    delete j.logs;
  }
});
// Mục tạo trước khi có số thứ tự → đánh số theo thứ tự trong lượt.
{
  const cnt = {};
  jobs.forEach((j) => { if (!j.no) j.no = cnt[j.batch] = (cnt[j.batch] || 0) + 1; });
}
accounts.forEach((a) => {
  if (a.status === 'checking') a.status = a.block ? 'limited' : a.usage ? 'ok' : 'new';
  if (a.status === 'login') { a.status = 'invalid'; a.lastError = 'Đăng nhập bị ngắt giữa chừng'; a.loginMsg = null; }
});

// Dự án: mỗi dự án có danh sách video và thư mục output riêng.
const PROJ_FILE = path.join(DATA, 'projects.json');
let projects = load(PROJ_FILE, []);
const safeName = (s) => String(s).replace(/[\/\\:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60) || 'du-an';
function newProject(name) {
  const id = crypto.randomUUID();
  const p = { id, name, dir: `${safeName(name)}_${id.slice(0, 4)}`, createdAt: Date.now() };
  projects.push(p);
  return p;
}
if (!projects.length) newProject('Dự án 1');
// Video cũ (trước khi có dự án) → dự án đầu tiên, file vẫn ở thư mục output gốc.
jobs.forEach((j) => {
  if (!j.projectId) { j.projectId = projects[0].id; if (j.dir === undefined) j.dir = ''; }
});
// Video tạo trước khi có dự án đang nằm ở output/ gốc → chuyển vào thư mục dự án của nó.
jobs.forEach((j) => {
  if (j.file && !j.dir) {
    const p = projects.find((x) => x.id === j.projectId) || projects[0];
    const from = path.join(OUTPUT, j.file);
    if (fs.existsSync(from)) {
      fs.mkdirSync(path.join(OUTPUT, p.dir), { recursive: true });
      fs.renameSync(from, path.join(OUTPUT, p.dir, j.file));
      j.dir = p.dir;
    }
  }
});
const saveProj = () => save(PROJ_FILE, projects);
saveProj();
fs.writeFileSync(JOB_FILE, JSON.stringify(jobs));

const saveAcc = () => save(ACC_FILE, accounts);
// Lưu danh sách: gom các thay đổi trong 2 giây thành 1 lần ghi, ghi ra file tạm rồi đổi tên (không chặn tool, không hỏng file nếu tắt giữa chừng).
let jobsTimer = null, jobsWriting = false, jobsAgain = false;
async function writeJobs() {
  if (jobsWriting) { jobsAgain = true; return; }
  jobsWriting = true;
  try {
    const tmp = JOB_FILE + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(jobs));
    await fs.promises.rename(tmp, JOB_FILE);
  } catch (e) { console.error('Lỗi lưu jobs.json:', e.message); }
  jobsWriting = false;
  if (jobsAgain) { jobsAgain = false; writeJobs(); }
}
const saveJobs = () => { if (!jobsTimer) jobsTimer = setTimeout(() => { jobsTimer = null; writeJobs(); }, 2000); };
const flushJobs = () => {
  if (jobsTimer) clearTimeout(jobsTimer);
  jobsTimer = null;
  const tmp = JOB_FILE + '.flush';
  fs.writeFileSync(tmp, JSON.stringify(jobs));
  fs.renameSync(tmp, JOB_FILE);
};
// Bỏ các mục khỏi danh sách (kèm file nhật ký và ảnh tham chiếu không còn mục nào dùng).
// File video/ảnh trong output không bị đụng tới.
function dropJobs(pred) {
  const keep = [], imgs = new Set();
  for (const j of jobs) {
    if (pred(j)) { dropLog(j.id); for (const i of j.images || []) if (i.file) imgs.add(i.file); }
    else keep.push(j);
  }
  const n = jobs.length - keep.length;
  jobs = keep;
  if (imgs.size) {
    for (const j of jobs) for (const i of j.images || []) imgs.delete(i.file);
    for (const f of imgs) fs.unlink(path.join(UPLOADS, path.basename(f)), () => {});
  }
  if (n) saveJobs();
  return n;
}
// Xoá ảnh tham chiếu mồ côi (không mục nào dùng). Bỏ qua ảnh mới tải lên dưới 1 tiếng
// để không đụng ảnh của lệnh tạo đang gửi dở.
function sweepUploads() {
  const used = new Set();
  for (const j of jobs) for (const i of j.images || []) if (i.file) used.add(i.file);
  const cut = Date.now() - 60 * 60 * 1000;
  fs.readdir(UPLOADS, (e, names) => {
    if (e) return;
    for (const f of names) {
      if (used.has(f)) continue;
      const fp = path.join(UPLOADS, f);
      fs.stat(fp, (e2, st) => { if (!e2 && st.isFile() && st.mtimeMs < cut) fs.unlink(fp, () => {}); });
    }
  });
}
const sessions = new Map(); // accountId -> MuseSession
let stopping = false; // đang tắt tool
const busy = new Set(); // accountId đang chạy job hoặc đang kiểm tra

const publicAcc = (a) => ({
  id: a.id, name: a.name, group: a.group || '', enabled: a.enabled, status: a.status, lastError: a.lastError,
  resetting: resetting.get(a.id) || null, resetMsg: resetMsg.get(a.id) || null, resetErr: a.resetErr || null, resetAt: a.resetAt || null,
  strikes: a.strikes || 0, done: a.done || 0, busy: busy.has(a.id), usage: a.usage || null,
  block: a.block ? { ...a.block, until: blockUntil(a.block), week: isWeekLimit(a.block) } : null, weekVideos: weekVideos(a).length, lastOkAt: a.lastOkAt || null,
  running: jobs.find((j) => j.status === 'running' && j.accountId === a.id)?.id || null,
  email: a.email || '', hasPass: !!a.password, hasOtp: !!a.otpUrl, loginMsg: a.loginMsg || null,
});

function buildPrompt(j) {
  if (!j.wrap) return j.prompt;
  const parts = [];
  if (j.kind !== 'image' && j.duration) parts.push(`dài ${j.duration} giây`);
  if (j.ratio) parts.push(`tỉ lệ ${j.ratio}`);
  const what = j.kind === 'image' ? 'Tạo ảnh' : 'Tạo video';
  return `${what}${parts.length ? ' ' + parts.join(', ') : ''}: ${j.prompt}`;
}

function getSession(acc) {
  let s = sessions.get(acc.id);
  if (!s || s.opts.headless !== settings.headless) {
    if (s) s.close();
    s = new MuseSession(acc, { headless: settings.headless });
    sessions.set(acc.id, s);
  }
  return s;
}
async function dropSession(acc) {
  const s = sessions.get(acc.id);
  if (s) { await s.close(); sessions.delete(acc.id); }
}

// Đọc hạn mức của tài khoản. Không tự đổi trạng thái busy (người gọi lo).
// soft: không vào được Muse thì chưa kết luận cookie lỗi (để luật 3 prompt liên tiếp quyết định).
async function readUsage(acc, soft) {
  const s = getSession(acc);
  try {
    acc.usage = await s.readUsage();
    if (acc.block) { acc.status = 'limited'; return; } // đang bị khoá: giữ nguyên lỗi
    acc.status = acc.usage.exhausted ? 'exhausted' : 'ok';
    acc.lastError = acc.usage.exhausted ? 'Đã hết hạn mức sử dụng' : null;
  } catch (e) {
    if (/cookie/i.test(e.message)) {
      await dropSession(acc);
      if (!soft && (await isOnline())) acc.status = 'invalid'; // mất mạng thì chưa kết luận cookie lỗi
      acc.lastError = e.message;
    }
    else acc.lastError = 'Không đọc được hạn mức: ' + e.message;
    throw e;
  } finally {
    saveAcc();
  }
}

// ---- Đặt lại Muse (xoá vĩnh viễn dữ liệu của tài khoản trên muse.ai) ----
const RESET_PARALLEL = 3;
const resetQueue = [];
const resetting = new Map(); // accountId -> 'wait' | 'run'. Có mặt ở đây thì không nhận mục mới.
const resetMsg = new Map();
function queueReset(list) {
  const add = list.filter((a) => !resetting.has(a.id) && a.status !== 'invalid' && a.status !== 'login' && a.cookie);
  add.forEach((a) => { resetting.set(a.id, 'wait'); resetQueue.push(a); });
  pumpReset();
  return add.length;
}
function pumpReset() {
  for (let i = 0; i < resetQueue.length && !stopping; ) {
    if ([...resetting.values()].filter((v) => v === 'run').length >= RESET_PARALLEL) return;
    const acc = resetQueue[i];
    if (!accounts.includes(acc)) { resetQueue.splice(i, 1); resetting.delete(acc.id); continue; }
    if (busy.has(acc.id)) { i++; continue; } // đang kiểm tra / đang chạy: chờ xong rồi mới đặt lại
    resetQueue.splice(i, 1);
    runReset(acc);
  }
  if (resetQueue.length && !stopping) setTimeout(pumpReset, 2000);
}
async function runReset(acc) {
  busy.add(acc.id);
  resetting.set(acc.id, 'run');
  try {
    await getSession(acc).reset((m) => resetMsg.set(acc.id, m));
    acc.resetAt = Date.now();
    delete acc.resetErr;
    if (acc.block && acc.block.reason === 'region') { delete acc.block; acc.status = 'new'; acc.lastError = null; } // cho chạy thử lại
    await readUsage(acc, true).catch(() => {});
  } catch (e) {
    if (!stopping) acc.resetErr = e.message.split('\n')[0].slice(0, 300);
  } finally {
    await dropSession(acc);
    resetting.delete(acc.id);
    resetMsg.delete(acc.id);
    busy.delete(acc.id);
    saveAcc();
    pumpReset();
    tick();
  }
}
// Lỗi vùng/quốc gia thì tự đặt lại rồi chạy tiếp. Vừa đặt lại mà chưa tạo được gì đã lỗi vùng nữa thì thôi, giữ khoá.
const canAutoReset = (acc) => !acc.autoResetAt || (acc.lastOkAt || 0) > acc.autoResetAt;

// ---- Tạm giữ hàng chờ khi mất mạng hoặc sắp đầy ổ ----
let offlineSince = 0, probing = null, probeOk = { at: 0, ok: true };
// Nhiều tài khoản cùng lỗi một lúc thì chỉ dò mạng 1 lần.
function isOnline() {
  if (Date.now() - probeOk.at < 5000) return Promise.resolve(probeOk.ok);
  if (!probing) probing = museReachable(settings.headless).then((ok) => { probeOk = { at: Date.now(), ok }; probing = null; return ok; });
  return probing;
}
const notifyHold = (msg) => { if (settings.notify) systemNotify('NextTool - Muse AI', 'Hàng chờ đang tạm giữ', msg); };
const RETRY_ONLINE = +process.env.TM_RETRY_ONLINE || 30000;
function goOffline() {
  if (offlineSince) return;
  offlineSince = Date.now();
  notifyHold('Không vào được muse.ai, có mạng lại sẽ tự chạy tiếp');
  const again = () => setTimeout(async () => {
    if (stopping) return;
    if (await isOnline()) { offlineSince = 0; tick(); } else again();
  }, RETRY_ONLINE);
  again();
}
const MIN_FREE = +process.env.TM_MIN_FREE || 1024 ** 3; // ổ còn dưới 1 GB thì không nhận mục mới, dọn xong tự chạy tiếp
let diskLow = false;
function checkDisk() {
  let free = Infinity;
  try { const st = fs.statfsSync(OUTPUT); free = st.bavail * st.bsize; } catch {}
  const low = free < MIN_FREE;
  if (low && !diskLow) notifyHold('Ổ đĩa còn dưới 1 GB, dọn bớt sẽ tự chạy tiếp');
  diskLow = low;
  return low;
}
const holdMsg = () => (settings.paused ? settings.pauseReason || null
  : offlineSince ? 'Không vào được muse.ai — có mạng lại sẽ tự chạy tiếp'
  : diskLow ? 'Ổ đĩa còn dưới 1 GB — dọn bớt sẽ tự chạy tiếp' : null);

async function checkAccount(acc, auto) {
  if (busy.has(acc.id)) return;
  busy.add(acc.id);
  const prev = acc.status;
  acc.status = 'checking';
  try { await readUsage(acc, auto); } catch { if (acc.status === 'checking') acc.status = prev === 'checking' ? 'new' : prev; }
  finally { await dropSession(acc); busy.delete(acc.id); saveAcc(); tick(); } // kiểm tra xong thì đóng trang cho nhẹ máy
}

async function runJob(acc, job) {
  busy.add(acc.id);
  job.status = 'running';
  job.accountId = acc.id;
  job.accountName = acc.name;
  job.startedAt = Date.now();
  job.finishedAt = null;
  job.error = null;
  job.stopReq = false;
  job.stopped = false;
  job.attempts = (job.attempts || 0) + 1;
  const log = (m) => {
    job.nlog = (job.nlog || 0) + 1;
    fs.appendFile(logFile(job.id), `${new Date().toLocaleTimeString('vi-VN')} ${m}\n`, () => {});
  };
  saveJobs();
  let requeue = false, autoReset = false;
  try {
    const s = getSession(acc);
    log(`Tài khoản "${acc.name}" nhận job (lần ${job.attempts})`);
    // Kiểm tra hạn mức trước khi chạy nếu số liệu đã cũ.
    if (!acc.usage || Date.now() - acc.usage.checkedAt > USAGE_TTL) {
      log('Kiểm tra hạn mức tài khoản…');
      await readUsage(acc, true).catch((e) => { if (/cookie/i.test(e.message)) throw e; });
      if (acc.usage) log(`Hạn mức: đã dùng ${acc.usage.planUsed}%`);
    }
    if (job.stopReq) throw new Error('Đã dừng');
    if (acc.status === 'exhausted') {
      log(`Tài khoản "${acc.name}" đã hết hạn mức → chuyển sang tài khoản khác`);
      requeue = true;
      return;
    }
    const noPart = job.no ? String(job.no).padStart(3, '0') + (job.copy ? '-' + job.copy : '') + '_' : '';
    const fileBase = `${noPart}${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}_${job.id.slice(0, 6)}`;
    const proj = projects.find((p) => p.id === job.projectId) || projects[0];
    job.dir = proj.dir;
    const r = await s.generate({
      kind: job.kind || 'video',
      prompt: buildPrompt(job),
      images: (job.images || []).map((i) => path.join(UPLOADS, i.file)),
      outDir: path.join(OUTPUT, proj.dir),
      fileBase,
      timeoutMs: settings.timeoutMin * 60000,
      log,
    });
    job.status = 'done';
    job.file = path.basename(r.file);
    job.size = r.size;
    delete acc.block;
    acc.status = 'ok';
    acc.lastError = null;
    acc.done = (acc.done || 0) + 1;
    acc.lastOkAt = Date.now();
    if (job.kind !== 'image') acc.videoAt = [...weekVideos(acc), Date.now()];
    log(`Xong: ${job.file} (${(r.size / 1048576).toFixed(1)} MB)`);
    acc.strikes = 0;
    acc.strikeJobs = [];
    // Cập nhật hạn mức sau mỗi video.
    await readUsage(acc, true).catch(() => {});
  } catch (e) {
    if (stopping) {
      requeue = true; // đang tắt tool nên trình duyệt bị đóng: không phải lỗi, lần mở sau chạy lại
    } else if (job.stopReq) {
      // Người dùng bấm Dừng: không thử lại, không đổi trạng thái tài khoản.
      log('Đã dừng theo yêu cầu');
      job.status = 'error';
      job.error = 'Đã dừng';
      job.stopped = true;
      await dropSession(acc);
    } else {
    log(`Lỗi: ${e.message}`);
    if (blockReason(e.message)) {
      // Lỗi do tài khoản (bị giới hạn / không hỗ trợ vùng) → khoá tài khoản, mục này chuyển cho tài khoản khác.
      const reason = blockReason(e.message);
      acc.block = { reason, at: Date.now(), msg: e.message };
      acc.status = 'limited';
      acc.lastError = e.message;
      log(`Tài khoản "${acc.name}" ${reason === 'region' ? 'không được hỗ trợ ở vùng/quốc gia này' : isWeekLimit(acc.block) ? 'đã hết giới hạn tạo video hàng tuần' : 'bị giới hạn lượt tạo'} → khoá tài khoản${reason === 'region' ? '' : isWeekLimit(acc.block) ? ' 7 ngày' : ' 24 tiếng'}, chuyển sang tài khoản khác`);
      requeue = true;
      if (reason === 'region') {
        autoReset = canAutoReset(acc);
        log(autoReset ? `Tự đặt lại Muse của "${acc.name}" để thử lại` : `"${acc.name}" vừa đặt lại mà vẫn lỗi vùng → giữ khoá`);
        if (autoReset) acc.autoResetAt = Date.now();
      }
      await dropSession(acc); // tài khoản bị khoá thì đóng trình duyệt, không để chạy ngầm
    } else {
      // Không ra video: xem có phải do hết hạn mức không.
      if (e.timeout) await readUsage(acc, true).catch(() => {});
      if (acc.status === 'exhausted') {
        log(`Tài khoản "${acc.name}" đã hết hạn mức → chuyển sang tài khoản khác`);
        requeue = true;
      } else if (isDiskFault(e.message)) {
        requeue = true;
        settings.paused = true;
        settings.pauseReason = 'Không ghi được file vào ổ đĩa: ' + e.message.slice(0, 200);
        save(SET_FILE, settings);
        log('Không ghi được file → tạm dừng hàng chờ, mục này quay lại hàng chờ');
        notifyHold('Không ghi được file, đã tạm dừng hàng chờ');
        await dropSession(acc);
      } else if (!isJobFault(e.message) && !replyKind(e.message) && !(await isOnline())) {
        requeue = true; // mất mạng / Muse trục trặc: không phải lỗi của tài khoản hay prompt
        log('Không vào được muse.ai → chờ có mạng lại rồi chạy tiếp, không tính lỗi');
        goOffline();
        await dropSession(acc);
      } else if (isJobFault(e.message)) {
        job.status = 'error';
        job.error = e.message;
        await dropSession(acc); // trang có thể đang ở trạng thái lạ, mở lại cho lần sau
      } else {
        // Lỗi không rõ nguyên nhân: mục này xuống cuối hàng chờ, để tài khoản khác làm.
        // Tài khoản được thử tiếp với prompt khác, lỗi 3 prompt liên tiếp mới khoá.
        job.tried = [...new Set([...(job.tried || []), acc.id])];
        job.back = Date.now();
        job.lastErr = e.message;
        acc.strikeJobs = [...new Set([...(acc.strikeJobs || []), job.id])];
        acc.strikes = acc.strikeJobs.length;
        acc.lastError = e.message;
        const goodFails = accounts.filter((a) => job.tried.includes(a.id) && isGood(a)).length;
        if (goodFails >= MAX_GOOD_FAILS) {
          job.status = 'error';
          job.error = `Lỗi do prompt: đã lỗi ở ${goodFails} tài khoản đang chạy tốt. Lỗi cuối: ${e.message}`;
          log(job.error);
          forgiveJob(job);
        } else {
        requeue = true;
        log(`Tài khoản "${acc.name}" lỗi ${acc.strikes}/${MAX_STRIKES} prompt liên tiếp → mục này xuống cuối hàng chờ, chuyển tài khoản khác`);
        if (acc.strikes >= MAX_STRIKES) {
          acc.block = { reason: 'error', at: Date.now(), msg: e.message, cookie: /cookie/i.test(e.message) };
          acc.status = 'limited';
          log(`Khoá tài khoản "${acc.name}" 24 tiếng`);
          if (settings.notify) systemNotify('NextTool - Muse AI', `Cần kiểm tra tài khoản ${acc.name}`, `Lỗi ${MAX_STRIKES} prompt liên tiếp, đã khoá 24 tiếng`);
        }
        }
        await dropSession(acc);
      }
    }
    }
  } finally {
    if (acc.status === 'exhausted') await dropSession(acc); // hết hạn mức thì đóng trang cho nhẹ máy
    job.stopReq = false;
    if (requeue) {
      job.status = 'queued';
      job.accountId = null;
      job.accountName = null;
    }
    job.finishedAt = job.status === 'queued' ? null : Date.now();
    busy.delete(acc.id);
    if (autoReset) queueReset([acc]);
    if (job.status !== 'queued') notifyBatch(job.batch);
    saveJobs();
    saveAcc();
    setImmediate(tick);
  }
}

// Báo bằng thông báo macOS khi mọi mục của 1 lượt tạo đã xong (thành công hoặc lỗi).
function notifyBatch(batch) {
  if (!settings.notify || !batch) return;
  const js = jobs.filter((j) => j.batch === batch);
  if (!js.length || js.some((j) => j.status === 'queued' || j.status === 'running')) return;
  const ok = js.filter((j) => j.status === 'done').length, err = js.length - ok;
  const what = js[0].kind === 'image' ? 'ảnh' : 'video';
  const msg = `Xong ${ok}/${js.length} ${what}` + (err ? ` · ${err} lỗi` : '');
  const proj = projects.find((p) => p.id === js[0].projectId);
  systemNotify('NextTool - Muse AI', proj ? proj.name : '', msg);
}

// ---- Hỗ trợ cả macOS / Windows / Linux ----
// Thông báo hệ thống (macOS: Notification Center, Windows: toast, Linux: notify-send).
function systemNotify(title, subtitle, msg) {
  const clean = (t) => String(t || '').replace(/["'`\\$<>&]/g, '');
  if (IS_MAC) {
    execFile('/usr/bin/osascript', ['-e', `display notification "${clean(msg)}" with title "${clean(title)}" subtitle "${clean(subtitle)}" sound name "Glass"`], () => {});
  } else if (IS_WIN) {
    const ps = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${clean(title)}</text><text>${clean(msg)}</text><text>${clean(subtitle)}</text></binding></visual></toast>')
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true }, () => {});
  } else {
    execFile('notify-send', [clean(title) + (subtitle ? ' — ' + clean(subtitle) : ''), clean(msg)], () => {});
  }
}

// Mở thư mục / chỉ ra file trong Finder / Explorer.
function revealPath(target, isFile) {
  const opts = { detached: true, stdio: 'ignore', windowsHide: false };
  let cmd, args;
  if (IS_MAC) { cmd = 'open'; args = isFile ? ['-R', target] : [target]; }
  else if (IS_WIN) { cmd = 'explorer.exe'; args = isFile ? ['/select,', target] : [target]; }
  else { cmd = 'xdg-open'; args = [isFile ? path.dirname(target) : target]; }
  try { spawn(cmd, args, opts).on('error', () => {}).unref(); } catch {}
}

// Mở trình duyệt mặc định.
function openBrowser(url) {
  let cmd, args;
  if (IS_MAC) { cmd = 'open'; args = [url]; }
  else if (IS_WIN) { cmd = 'explorer.exe'; args = [url]; }
  else { cmd = 'xdg-open'; args = [url]; }
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch {}
}

// Tự viết file .zip (kiểu "store", không nén — video/ảnh đã nén sẵn), không cần lệnh zip của hệ điều hành.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
async function fileCrc(file) {
  let c = 0xffffffff;
  for await (const chunk of fs.createReadStream(file)) for (let i = 0; i < chunk.length; i++) c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
async function writeZip(out, files) {
  const ws = fs.createWriteStream(out);
  const write = (b) => new Promise((ok, no) => ws.write(b, (e) => (e ? no(e) : ok())));
  const pipeFile = (f) => new Promise((ok, no) => { const rs = fs.createReadStream(f); rs.on('error', no); rs.on('end', ok); rs.pipe(ws, { end: false }); });
  const d = new Date(), dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const used = new Set(), central = [];
  let offset = 0;
  for (const f of files) {
    let name = path.basename(f), i = 1;
    while (used.has(name)) name = path.basename(f, path.extname(f)) + `_${i++}` + path.extname(f);
    used.add(name);
    const nameBuf = Buffer.from(name, 'utf8'), size = fs.statSync(f).size, crc = await fileCrc(f);
    if (offset + size > 0xfffffff0) throw new Error('Tổng dung lượng vượt 4 GB, hãy chọn ít file hơn');
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(dosTime, 10); h.writeUInt16LE(dosDate, 12); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(size, 18); h.writeUInt32LE(size, 22); h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
    await write(h); await write(nameBuf); await pipeFile(f);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(dosTime, 12); c.writeUInt16LE(dosDate, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(size, 20); c.writeUInt32LE(size, 24);
    c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + size;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
  await write(cd); await write(e);
  await new Promise((ok) => ws.end(ok));
}

function usable(a) {
  if (!a.enabled || busy.has(a.id) || resetting.has(a.id) || a.status === 'invalid' || a.status === 'login') return false;
  if (a.block) {
    if (a.block.reason !== 'region' && Date.now() > blockUntil(a.block)) { unblock(a); saveAcc(); }
    else return false;
  }
  if (a.status === 'exhausted') {
    // Thử kiểm tra lại định kỳ, có thể hạn mức đã được đặt lại.
    if (Date.now() - Math.max(a.usage?.checkedAt || 0, a.recheckAt || 0) > EXHAUSTED_RECHECK) {
      a.recheckAt = Date.now();
      checkAccount(a, true);
    }
    return false;
  }
  return true;
}

// Thứ tự hàng chờ: mục từng lỗi không rõ nguyên nhân nằm cuối, lỗi sau thì xếp sau.
const queueOrder = () => jobs.filter((j) => j.status === 'queued').sort((a, b) => (a.back || 0) - (b.back || 0));

// Mỗi tài khoản chạy 1 job một lúc; nhiều tài khoản chạy song song.
function tick() {
  if (stopping || settings.paused || offlineSince) return; // tạm dừng hàng chờ: không nhận mục mới, mục đang chạy vẫn chạy tiếp
  // Số luồng tối đa (0 = không giới hạn): chỉ dùng chừng ấy tài khoản cùng lúc, tài khoản nào bị khoá thì lấy tài khoản kế tiếp.
  const max = settings.maxThreads || 0;
  let running = jobs.filter((j) => j.status === 'running').length;
  let queue = queueOrder();
  if (!queue.length) return;
  if (checkDisk()) return;
  let live = 0;
  for (const acc of accounts) {
    if (max && running >= max) return;
    if (!queue.length) return;
    if (!usable(acc)) continue;
    live++;
    const job = queue.find((j) => !(j.tried || []).includes(acc.id)); // không giao lại mục đã lỗi ở chính tài khoản này
    if (!job) continue;
    queue = queue.filter((j) => j !== job);
    runJob(acc, job);
    running++;
  }
  // Không còn gì đang chạy mà mọi tài khoản dùng được đều đã thử các mục còn lại → báo lỗi.
  // Không còn tài khoản nào dùng được thì để mục nằm chờ.
  if (running || busy.size || resetting.size || !live || accounts.some((a) => a.enabled && a.status === 'login')) return;
  for (const j of queue) {
    j.status = 'error';
    j.error = `Đã thử ở ${j.tried.length} tài khoản đều lỗi. Lỗi cuối: ${j.lastErr}`;
    j.finishedAt = Date.now();
  }
  new Set(queue.map((j) => j.batch)).forEach(notifyBatch);
  saveJobs();
}
setInterval(tick, 60000);

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/output', express.static(OUTPUT));
app.use('/uploads', express.static(UPLOADS));
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS,
    filename: (req, f, cb) => cb(null, crypto.randomUUID() + (path.extname(f.originalname || '') || '.png')),
  }),
  limits: { fileSize: 30 * 1024 * 1024 },
});

// Giao diện chỉ nhận đúng phần đang xem: số đếm + một trang thẻ của dự án/loại/tab đang mở.
// Query: project, vf/if (tab lọc video/ảnh), vn/in (số thẻ cần hiện).
const FILTERS = { all: null, active: ['queued', 'running'], done: ['done'], error: ['error'] };
const isLive = (j) => j.status === 'running' || j.status === 'queued';
const matchFilter = (f, j) => !FILTERS[f] || FILTERS[f].includes(j.status);
function buildView(pid, kind, filter, limit, qpos) {
  const counts = { all: 0, active: 0, done: 0, error: 0 };
  const groups = new Map(); // batch -> { all: [...] , vis: [...] }
  for (const j of jobs) {
    if (j.projectId !== pid || (j.kind || 'video') !== kind) continue;
    counts.all++;
    if (isLive(j)) counts.active++; else if (j.status === 'done') counts.done++; else if (j.status === 'error') counts.error++;
    let g = groups.get(j.batch);
    if (!g) groups.set(j.batch, (g = { b: j.batch, n: { total: 0, done: 0, running: 0, queued: 0, error: 0 }, t0: j.createdAt, tMax: 0, live: false, vis: [] }));
    g.n.total++; g.n[j.status]++;
    if (j.createdAt < g.t0) g.t0 = j.createdAt;
    if (j.createdAt > g.tMax) g.tMax = j.createdAt;
    if (isLive(j)) g.live = true;
    if (matchFilter(filter, j)) g.vis.push(j);
  }
  // Lượt đang chạy lên trước, còn lại mới nhất trước; trong lượt giữ thứ tự tạo.
  const ordered = [...groups.values()].filter((g) => g.vis.length).sort((a, b) => (!!b.n.running - !!a.n.running) || (b.live - a.live) || (b.tMax - a.tMax));
  let total = 0, left = limit;
  const batches = [];
  for (const g of ordered) {
    total += g.vis.length;
    if (left <= 0) continue;
    if (g.n.running) g.vis.sort((a, b) => (b.status === 'running') - (a.status === 'running')); // mục đang tạo lên đầu, còn lại giữ thứ tự
    const page = g.vis.slice(0, left);
    left -= page.length;
    batches.push({ b: g.b, n: g.n, t0: g.t0, jobs: page.map((j) => (j.status === 'queued' ? { ...j, pos: qpos.get(j.id) } : j)) });
  }
  return { counts, total, batches };
}
app.get('/api/state', (req, res) => {
  const q = req.query;
  const qpos = new Map(queueOrder().map((j, i) => [j.id, i + 1]));
  const stats = { running: 0, queued: 0, error: 0, active: { video: 0, image: 0 } };
  const pc = new Map(projects.map((p) => [p.id, { video: { done: 0, live: false }, image: { done: 0, live: false } }]));
  for (const j of jobs) {
    const k = j.kind || 'video', c = pc.get(j.projectId);
    if (j.status === 'queued') stats.queued++;
    else if (j.status === 'running') stats.running++;
    else if (j.status === 'error') stats.error++;
    if (isLive(j)) { stats.active[k]++; if (c) c[k].live = true; }
    else if (j.status === 'done' && c) c[k].done++;
  }
  const pid = projects.some((p) => p.id === q.project) ? q.project : projects[projects.length - 1].id;
  const lim = (v) => Math.max(1, Math.min(5000, parseInt(v) || 60));
  const flt = (v) => (v in FILTERS ? v : 'all');
  res.json({
    accounts: accounts.map(publicAcc), projects: projects.map((p) => ({ ...p, counts: pc.get(p.id) })), project: pid,
    stats, settings, hold: holdMsg(), history, platform: process.platform, update, disk: diskInfo(), autoLogin: autoLoginOn, login: loginCtl ? loginCtl.loginState() : null,
    view: { video: buildView(pid, 'video', flt(q.vf), lim(q.vn), qpos), image: buildView(pid, 'image', flt(q.if), lim(q.in), qpos) },
  });
});
// Danh sách id theo bộ lọc (dùng cho Chọn tất cả / Chọn cả lượt / Tải cả lượt).
app.get('/api/jobs/ids', (req, res) => {
  const { project, kind, filter, batch, done } = req.query;
  const f = filter in FILTERS ? filter : 'all';
  const ids = jobs.filter((j) => j.projectId === project && (j.kind || 'video') === kind && matchFilter(f, j) && (!batch || j.batch === batch)
    && j.status !== 'running' && (!done || j.file)).map((j) => j.id);
  res.json(ids);
});
app.get('/api/jobs/:id', (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (!j) return res.status(404).json({ error: 'Không tìm thấy' });
  fs.readFile(logFile(j.id), 'utf8', (e, t) => res.json({ ...j, logs: t ? t.trimEnd().split('\n') : [] }));
});

// Tự bỏ khỏi danh sách các mục đã xong quá N ngày (file trong output vẫn giữ).
const OLD_DAYS = 7;
function pruneOld() {
  if (!settings.autoPrune) return;
  const cut = Date.now() - OLD_DAYS * 86400000;
  dropJobs((j) => j.status === 'done' && (j.finishedAt || j.createdAt) < cut);
}
pruneOld();
sweepUploads();
setInterval(pruneOld, 60 * 60 * 1000);

// Dung lượng thư mục output và ổ đĩa — đo 10 phút 1 lần (đo đệ quy nên không làm mỗi lần làm mới).
const disk = { output: 0, free: null, total: null, at: 0 };
async function dirSize(d) {
  let sum = 0, ents;
  try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) {
    const fp = path.join(d, e.name);
    if (e.isDirectory()) sum += await dirSize(fp);
    else if (e.isFile()) { try { sum += (await fs.promises.stat(fp)).size; } catch {} }
  }
  return sum;
}
let diskBusy = false;
async function measureDisk() {
  if (diskBusy) return;
  diskBusy = true;
  try {
    disk.output = await dirSize(OUTPUT);
    try { const st = await fs.promises.statfs(OUTPUT); disk.free = st.bavail * st.bsize; disk.total = st.blocks * st.bsize; } catch {}
    disk.at = Date.now();
  } finally { diskBusy = false; }
}
measureDisk();
setInterval(measureDisk, 10 * 60 * 1000);
const LOW_DISK = 10 * 1024 ** 3; // cảnh báo khi ổ còn dưới 10 GB
const diskInfo = () => {
  const lim = (settings.warnOutputGB || 0) * 1024 ** 3;
  return { ...disk, lowDisk: disk.free != null && disk.free < LOW_DISK, bigOutput: lim > 0 && disk.output > lim };
};
app.post('/api/disk/measure', async (req, res) => { await measureDisk(); res.json(diskInfo()); });

app.post('/api/accounts', (req, res) => {
  const { name, cookie, group } = req.body || {};
  try {
    if (!parseCookies(cookie).length) throw new Error('Không đọc được cookie nào');
  } catch (e) {
    return res.status(400).json({ error: 'Cookie sai định dạng: ' + e.message });
  }
  const acc = { id: crypto.randomUUID(), name: name || `Tài khoản ${accounts.length + 1}`, group: (group || '').trim(), cookie, enabled: true, status: 'new', done: 0 };
  accounts.push(acc);
  saveAcc();
  checkAccount(acc); // kiểm tra ngay cookie + hạn mức
  res.json(publicAcc(acc));
});

// Đăng nhập trên tool: mở cửa sổ muse.ai, người dùng tự đăng nhập, tool lấy cookie.
// Body: { id? (đăng nhập lại tài khoản có sẵn), name? (tên cho tài khoản mới) }
let loginBusy = false;
app.post('/api/accounts/login', async (req, res) => {
  if (loginBusy) return res.status(409).json({ error: 'Đang có 1 cửa sổ đăng nhập mở rồi' });
  const { id, name, group } = req.body || {};
  const acc = id ? accounts.find((a) => a.id === id) : null;
  if (id && !acc) return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
  if (acc && busy.has(acc.id)) return res.status(409).json({ error: 'Tài khoản đang bận, thử lại sau' });
  loginBusy = true;
  try {
    const cookie = await loginInteractive();
    if (acc) {
      if (name && name.trim()) acc.name = name.trim();
      if (group !== undefined) acc.group = String(group).trim();
      acc.cookie = cookie; acc.status = 'new'; acc.lastError = null; acc.usage = null; clearStrikes(acc);
      await dropSession(acc);
      saveAcc(); checkAccount(acc); tick();
      return res.json(publicAcc(acc));
    }
    const a = { id: crypto.randomUUID(), name: (name && name.trim()) || `Tài khoản ${accounts.length + 1}`, group: (group || '').trim(), cookie, enabled: true, status: 'new', done: 0 };
    accounts.push(a);
    saveAcc(); checkAccount(a);
    res.json(publicAcc(a));
  } catch (e) {
    res.status(400).json({ error: e.message });
  } finally {
    loginBusy = false;
  }
});

// Tự đăng nhập bằng email / mật khẩu / link OTP: toàn bộ nằm trong autologin.js.
// Tắt tạm: đặt ENABLED = false trong file đó. Bỏ hẳn hoặc thay cơ chế khác: xoá/thay file đó, phần còn lại của tool vẫn chạy.
let autoLoginOn = false;
let loginCtl = null; // { loginState, pumpLogin } khi autologin.js đang bật
try {
  const al = require('./autologin');
  if (al.ENABLED) {
    loginCtl = al.install(app, { getAccounts: () => accounts, saveAcc, busy, tick, dropSession, checkAccount, clearStrikes, getParallel: () => settings.loginParallel });
    autoLoginOn = true;
  }
} catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND') console.error('Không nạp được autologin.js:', e.message);
}

app.patch('/api/accounts/:id', async (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  const { name, cookie, enabled, group, email, password, otpUrl } = req.body || {};
  if (name !== undefined && name.trim()) acc.name = name.trim();
  if (email !== undefined) acc.email = String(email).trim();
  if (password !== undefined) acc.password = String(password);
  if (otpUrl !== undefined) acc.otpUrl = String(otpUrl).trim();
  if (group !== undefined) acc.group = String(group).trim();
  if (enabled !== undefined) acc.enabled = !!enabled;
  if (cookie) {
    if (busy.has(acc.id)) return res.status(409).json({ error: 'Tài khoản đang bận, thử lại sau' });
    try { parseCookies(cookie); } catch (e) { return res.status(400).json({ error: e.message }); }
    acc.cookie = cookie;
    acc.status = 'new';
    acc.lastError = null;
    acc.usage = null;
    clearStrikes(acc);
    await dropSession(acc);
    checkAccount(acc);
  }
  saveAcc();
  tick();
  res.json(publicAcc(acc));
});

app.post('/api/accounts/:id/check', (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  if (busy.has(acc.id)) return res.status(409).json({ error: 'Tài khoản đang bận' });
  checkAccount(acc);
  res.json({ ok: true });
});

// Mở trình duyệt của tài khoản (cửa sổ riêng, đã đăng nhập). Đóng cửa sổ → lưu cookie mới.
const browserOpen = new Set(); // accountId đang mở cửa sổ
app.post('/api/accounts/:id/browser', (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  if (browserOpen.has(acc.id)) return res.status(409).json({ error: 'Cửa sổ của tài khoản này đang mở rồi' });
  browserOpen.add(acc.id);
  res.json({ ok: true });
  openAccountBrowser(acc.cookie)
    .then((cookie) => {
      if (cookie && accounts.includes(acc)) { acc.cookie = cookie; saveAcc(); }
    })
    .catch((e) => console.error('Mở trình duyệt lỗi:', e.message))
    .finally(() => browserOpen.delete(acc.id));
});

// Bỏ khoá tài khoản bị giới hạn / không hỗ trợ vùng (người dùng tự mở lại).
app.post('/api/accounts/:id/unblock', (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  unblock(acc);
  saveAcc();
  tick();
  res.json(publicAcc(acc));
});

// Bật/tắt cả nhóm. Body: { group, enabled }. group '' = các tài khoản chưa xếp nhóm.
app.post('/api/accounts/group', (req, res) => {
  const { group = '', enabled } = req.body || {};
  const g = String(group).trim();
  const list = accounts.filter((a) => (a.group || '') === g);
  list.forEach((a) => { a.enabled = !!enabled; });
  saveAcc();
  tick();
  res.json({ ok: true, count: list.length });
});

const CHECK_PARALLEL = 5;
// Kiểm tra nhiều tài khoản: xếp hàng, mỗi lúc chỉ mở vài trang chứ không mở tất cả.
const checkQueue = [];
let checking = 0;
function pumpCheck() {
  while (!stopping && checking < CHECK_PARALLEL && checkQueue.length) {
    const a = checkQueue.shift();
    if (!accounts.includes(a) || busy.has(a.id) || a.status === 'login') continue;
    checking++;
    checkAccount(a).finally(() => { checking--; pumpCheck(); });
  }
}
function queueCheck(list) {
  const add = list.filter((a) => !busy.has(a.id) && a.status !== 'login');
  checkQueue.push(...add.filter((a) => !checkQueue.includes(a)));
  pumpCheck();
  return add.length;
}
app.post('/api/accounts/check-all', (req, res) => {
  res.json({ ok: true, count: queueCheck(accounts.filter((a) => a.enabled)) });
});

// Thao tác với nhiều tài khoản đã chọn. Body: { ids, action: check | unblock | reset | enable | disable | group, group? }
app.post('/api/accounts/bulk-act', (req, res) => {
  const { ids, action, group = '' } = req.body || {};
  const want = new Set(ids || []);
  const list = accounts.filter((a) => want.has(a.id));
  let n = list.length;
  if (action === 'check') n = queueCheck(list);
  else if (action === 'unblock') { const b = list.filter((a) => a.block && !busy.has(a.id) && a.status !== 'login'); b.forEach(unblock); n = b.length; }
  else if (action === 'reset') n = queueReset(list.filter((a) => !busy.has(a.id)));
  else if (action === 'enable' || action === 'disable') list.forEach((a) => { a.enabled = action === 'enable'; });
  else if (action === 'group') list.forEach((a) => { a.group = String(group).trim(); });
  else return res.status(400).json({ error: 'Thao tác không hợp lệ' });
  saveAcc();
  tick();
  res.json({ count: n, skipped: list.length - n });
});

// Xoá nhiều tài khoản một lúc. Tài khoản đang bận thì bỏ qua.
app.post('/api/accounts/delete', async (req, res) => {
  const ids = new Set((req.body && req.body.ids) || []);
  const del = accounts.filter((a) => ids.has(a.id) && !busy.has(a.id));
  for (const a of del) await dropSession(a);
  const gone = new Set(del.map((a) => a.id));
  accounts = accounts.filter((a) => !gone.has(a.id));
  saveAcc();
  res.json({ deleted: del.length, skipped: ids.size - del.length });
});

app.delete('/api/accounts/:id', async (req, res) => {
  if (busy.has(req.params.id)) return res.status(409).json({ error: 'Tài khoản đang bận' });
  const acc = accounts.find((a) => a.id === req.params.id);
  if (acc) await dropSession(acc);
  accounts = accounts.filter((a) => a.id !== req.params.id);
  saveAcc();
  res.json({ ok: true });
});

// Tạo job. items = [{ prompt, images: [chỉ số file upload] }], mỗi item × count = số video.
const MAX_IMAGES = 500; // số ảnh tối đa mỗi lần bấm Tạo
// Bọc multer để lỗi upload (quá nhiều ảnh, ảnh quá nặng) trả về thông báo dễ hiểu thay vì văng lỗi.
const uploadImages = (req, res, next) =>
  upload.array('images', MAX_IMAGES)(req, res, (err) => {
    if (!err) return next();
    const msg =
      err.code === 'LIMIT_UNEXPECTED_FILE' ? `Tối đa ${MAX_IMAGES} ảnh mỗi lần tạo — hãy chia thành nhiều lượt`
      : err.code === 'LIMIT_FILE_SIZE' ? 'Có ảnh nặng quá 30 MB'
      : 'Upload ảnh lỗi: ' + err.message;
    for (const f of req.files || []) fs.unlink(f.path, () => {});
    res.status(400).json({ error: msg });
  });
app.post('/api/jobs', uploadImages, (req, res) => {
  // Lệnh bị từ chối thì xoá ảnh vừa upload, tránh rác trong data/uploads.
  const json0 = res.json.bind(res);
  res.json = (body) => { if (res.statusCode >= 400) for (const f of req.files || []) fs.unlink(f.path, () => {}); return json0(body); };
  let items;
  try { items = JSON.parse(req.body.items || '[]'); } catch { return res.status(400).json({ error: 'Dữ liệu sai' }); }
  const files = (req.files || []).map((f) => ({ file: path.basename(f.path), name: f.originalname }));
  items = items.filter((it) => String(it.prompt || '').trim());
  if (!items.length) return res.status(400).json({ error: 'Chưa có prompt nào' });
  const count = Math.max(1, Math.min(20, parseInt(req.body.count) || 1));
  const proj = projects.find((p) => p.id === req.body.projectId);
  if (!proj) return res.status(400).json({ error: 'Chưa chọn dự án' });
  const batch = crypto.randomUUID().slice(0, 8);
  let n = 0;
  items.forEach((it, idx) => {
    for (let i = 0; i < count; i++) {
      jobs.push({
        id: crypto.randomUUID(), batch, projectId: proj.id, kind: req.body.kind === 'image' ? 'image' : 'video',
        no: +it.no || idx + 1, // số thứ tự prompt / ảnh trong lượt tạo (khớp số trong ô nhập)
        copy: count > 1 ? i + 1 : 0, // bản thứ mấy khi tạo nhiều bản
        prompt: String(it.prompt).trim(),
        images: (it.images || []).map((k) => files[k]).filter(Boolean),
        ratio: req.body.ratio || '', duration: req.body.kind === 'image' ? '' : req.body.duration || '',
        wrap: settings.wrapPrompt !== false,
        status: 'queued', createdAt: Date.now(), attempts: 0, nlog: 0,
      });
      n++;
    }
  });
  // Lịch sử prompt (mới nhất lên đầu, không trùng, tối đa 300).
  const kind = req.body.kind === 'image' ? 'image' : 'video';
  for (const it of items.slice().reverse()) {
    const pr = String(it.prompt).trim();
    history[kind] = [pr, ...history[kind].filter((x) => x !== pr)].slice(0, 300);
  }
  save(HIST_FILE, history);
  saveJobs();
  tick();
  res.json({ created: n });
});

const resetJob = (j) => (dropLog(j.id), Object.assign(j, { status: 'queued', error: null, stopped: false, stopReq: false, nlog: 0, attempts: 0, tried: [], back: 0, lastErr: null, accountId: null, accountName: null, finishedAt: null }));

// Dừng 1 mục đang chạy: đóng trang Muse của tài khoản đó để ngắt lượt chờ ngay.
app.post('/api/jobs/:id/stop', async (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (!j || j.status !== 'running') return res.status(400).json({ error: 'Mục này không còn đang chạy' });
  j.stopReq = true;
  const acc = accounts.find((a) => a.id === j.accountId);
  if (acc) await dropSession(acc);
  res.json({ ok: true });
});

app.post('/api/jobs/:id/retry', (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (!j || j.status === 'running') return res.status(400).end();
  if (j.status === 'done') {
    // Tạo lại = thêm 1 job mới cùng thông số, giữ video cũ.
    jobs.push(resetJob({ ...j, id: crypto.randomUUID(), file: null, dir: null, size: null, startedAt: null, createdAt: Date.now() }));
  } else {
    const pr = String((req.body && req.body.prompt) || '').trim(); // "Sửa & thử lại"
    if (pr && pr !== j.prompt) {
      j.prompt = pr;
      const k = j.kind === 'image' ? 'image' : 'video';
      history[k] = [pr, ...history[k].filter((x) => x !== pr)].slice(0, 300);
      save(HIST_FILE, history);
    }
    resetJob(j);
  }
  saveJobs();
  tick();
  res.json({ ok: true });
});

app.post('/api/jobs/retry-errors', (req, res) => {
  const { projectId: pid, kind } = req.body || {};
  const errs = jobs.filter((j) => j.status === 'error' && (!pid || j.projectId === pid) && (!kind || (j.kind || 'video') === kind));
  // Mục người dùng tự dừng và mục Muse từ chối vì nội dung thì không chạy lại hàng loạt (chạy lại y nguyên cũng vô ích).
  const again = errs.filter((j) => !j.stopped && replyKind(j.error || '') !== 'content');
  again.forEach(resetJob);
  saveJobs();
  tick();
  res.json({ count: again.length, skipped: errs.length - again.length });
});

app.delete('/api/jobs/:id', (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (j && j.status === 'running') return res.status(409).json({ error: 'Job đang chạy' });
  dropJobs((x) => x.id === req.params.id);
  saveJobs();
  res.json({ ok: true });
});

app.post('/api/jobs/clear', (req, res) => {
  const which = (req.body && req.body.which) || 'finished';
  const pid = req.body && req.body.projectId, kind = req.body && req.body.kind;
  const drop = { finished: ['done', 'error'], done: ['done'], error: ['error'], queued: ['queued'] }[which] || [];
  const n = dropJobs((j) => drop.includes(j.status) && (!pid || j.projectId === pid) && (!kind || (j.kind || 'video') === kind));
  res.json({ ok: true, removed: n });
});

// Xoá nhiều mục khỏi danh sách (file vẫn giữ).
app.post('/api/jobs/delete', (req, res) => {
  const ids = new Set((req.body && req.body.ids) || []);
  dropJobs((j) => ids.has(j.id) && j.status !== 'running');
  saveJobs();
  res.json({ ok: true });
});

// Gói nhiều file thành 1 file zip để tải về.
app.post('/api/jobs/zip', (req, res) => {
  const ids = new Set((req.body && req.body.ids) || []);
  const files = jobs.filter((j) => ids.has(j.id) && j.file).map((j) => path.join(OUTPUT, j.dir || '', j.file)).filter((f) => fs.existsSync(f));
  if (!files.length) return res.status(400).json({ error: 'Không có file nào để tải' });
  const tmp = path.join(os.tmpdir(), `toolmuse-${Date.now()}.zip`);
  writeZip(tmp, files)
    .then(() => res.download(tmp, `NextTool-${files.length}-file.zip`, () => fs.unlink(tmp, () => {})))
    .catch((e) => { fs.unlink(tmp, () => {}); res.status(500).json({ error: 'Không tạo được file zip: ' + e.message }); });
});

// ---- Dự án ----
app.post('/api/projects', (req, res) => {
  const name = String((req.body && req.body.name) || '').trim() || `Dự án ${projects.length + 1}`;
  const p = newProject(name);
  saveProj();
  res.json(p);
});

app.patch('/api/projects/:id', (req, res) => {
  const p = projects.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).end();
  const name = String((req.body && req.body.name) || '').trim();
  if (name) p.name = name; // thư mục giữ nguyên để không làm mất đường dẫn video cũ
  saveProj();
  res.json(p);
});

// Xoá dự án: chỉ bỏ khỏi tool, file video vẫn nằm trong thư mục output.
app.delete('/api/projects/:id', (req, res) => {
  if (projects.length <= 1) return res.status(400).json({ error: 'Phải còn ít nhất 1 dự án' });
  if (jobs.some((j) => j.projectId === req.params.id && ['queued', 'running'].includes(j.status)))
    return res.status(409).json({ error: 'Dự án còn video đang chờ hoặc đang tạo' });
  projects = projects.filter((p) => p.id !== req.params.id);
  dropJobs((j) => j.projectId === req.params.id);
  saveProj();
  saveJobs();
  res.json({ ok: true });
});

app.post('/api/settings', (req, res) => {
  const { headless, timeoutMin, wrapPrompt, notify, autoPrune, warnOutputGB, paused, maxThreads, loginParallel } = req.body || {};
  if (paused !== undefined) { settings.paused = !!paused; delete settings.pauseReason; setImmediate(tick); }
  if (headless !== undefined) settings.headless = !!headless;
  if (wrapPrompt !== undefined) settings.wrapPrompt = !!wrapPrompt;
  if (notify !== undefined) settings.notify = !!notify;
  if (autoPrune !== undefined) { settings.autoPrune = !!autoPrune; pruneOld(); }
  if (warnOutputGB !== undefined) settings.warnOutputGB = Math.max(0, Math.min(100000, Math.round(+warnOutputGB) || 0));
  if (maxThreads !== undefined) { settings.maxThreads = Math.max(0, Math.min(100, Math.round(+maxThreads) || 0)); setImmediate(tick); }
  if (loginParallel !== undefined) { settings.loginParallel = Math.max(1, Math.min(5, Math.round(+loginParallel) || 3)); if (loginCtl) setImmediate(loginCtl.pumpLogin); }
  if (timeoutMin) settings.timeoutMin = Math.max(1, Math.min(60, +timeoutMin));
  save(SET_FILE, settings);
  res.json(settings);
});

app.post('/api/open-output', (req, res) => {
  const { jobId, projectId } = req.body || {};
  const j = jobId && jobs.find((x) => x.id === jobId && x.file);
  const p = projectId && projects.find((x) => x.id === projectId);
  let target = OUTPUT, reveal = false;
  if (j) { target = path.join(OUTPUT, j.dir || '', j.file); reveal = true; }
  else if (p) { target = path.join(OUTPUT, p.dir); fs.mkdirSync(target, { recursive: true }); }
  if (!path.resolve(target).startsWith(path.resolve(OUTPUT))) return res.status(400).end();
  revealPath(target, reveal);
  res.json({ ok: true });
});

// ---- Cập nhật phiên bản mới từ GitHub ----
const UPDATE_REPO = 'dinhduan183/NextTool-MuseAI';
const UPDATE_BRANCH = 'main';
const UPDATE_EVERY = 6 * 60 * 60 * 1000; // 6 tiếng kiểm tra 1 lần
const PKG = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const KEEP = new Set(['data', 'output', 'node_modules', '.git', '.claude']); // không bao giờ ghi đè
let update = { current: PKG().version, latest: null, available: false, checkedAt: 0, error: null, busy: false, canRestart: !!process.env.TM_LAUNCHER };

const verNum = (v) => String(v || '0').split('.').map((x) => parseInt(x, 10) || 0);
function newer(a, b) {
  const x = verNum(a), y = verNum(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}
async function checkUpdate() {
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${UPDATE_REPO}/${UPDATE_BRANCH}/package.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error('GitHub trả về ' + r.status);
    const remote = await r.json();
    update.latest = remote.version;
    update.notes = remote.changelog || '';
    update.available = newer(remote.version, update.current);
    update.error = null;
  } catch (e) {
    update.error = 'Không kiểm tra được bản mới: ' + e.message;
  }
  update.checkedAt = Date.now();
  return update;
}
function copyTree(src, dst, top = true) {
  for (const name of fs.readdirSync(src)) {
    if (top && KEEP.has(name)) continue;
    const a = path.join(src, name), b = path.join(dst, name);
    if (fs.statSync(a).isDirectory()) { fs.mkdirSync(b, { recursive: true }); copyTree(a, b, false); }
    else fs.copyFileSync(a, b);
  }
}
const run = (cmd, args, opts = {}) => new Promise((ok, no) =>
  execFile(cmd, args, { maxBuffer: 1 << 24, ...opts }, (e, so, se) => (e ? no(new Error((se || e.message).toString().trim().split('\n').pop())) : ok(so))));
async function applyUpdate() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexttool-'));
  try {
    const r = await fetch(`https://codeload.github.com/${UPDATE_REPO}/tar.gz/refs/heads/${UPDATE_BRANCH}`);
    if (!r.ok) throw new Error('Tải bản mới thất bại (' + r.status + ')');
    const tgz = path.join(tmp, 'src.tar.gz');
    fs.writeFileSync(tgz, Buffer.from(await r.arrayBuffer()));
    const dir = path.join(tmp, 'src');
    fs.mkdirSync(dir);
    // Windows 10+ có sẵn tar.exe; gọi đúng bản của Windows để tránh nhầm tar của Git Bash.
    const winTar = IS_WIN && path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await run(winTar && fs.existsSync(winTar) ? winTar : 'tar', ['-xzf', tgz, '-C', dir, '--strip-components=1']);
    const next = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const before = JSON.stringify(PKG().dependencies || {});
    copyTree(dir, ROOT);
    if (JSON.stringify(next.dependencies || {}) !== before) {
      await run(IS_WIN ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], { cwd: ROOT, shell: IS_WIN });
    }
    return next.version;
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
}
checkUpdate();
setInterval(checkUpdate, UPDATE_EVERY);

app.get('/api/update', async (req, res) => {
  if (req.query.force) await checkUpdate();
  res.json(update);
});
app.post('/api/update/apply', async (req, res) => {
  if (update.busy) return res.status(409).json({ error: 'Đang cập nhật' });
  if (resetting.size) return res.status(409).json({ error: 'Đang đặt lại Muse — chờ xong rồi cập nhật' });
  if (jobs.some((j) => j.status === 'running')) return res.status(409).json({ error: 'Đang có video/ảnh đang tạo — chờ xong rồi cập nhật' });
  update.busy = true;
  try {
    const v = await applyUpdate();
    update.current = v; update.available = false;
    res.json({ ok: true, version: v, restarting: update.canRestart });
    if (update.canRestart) setTimeout(async () => { await shutdown().catch(() => {}); flushJobs(); process.exit(42); }, 500);
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    update.busy = false;
  }
});

app.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`NextTool - Muse AI đang chạy: ${url}`);
  if (!process.env.NO_OPEN) openBrowser(url);
  tick();
});

const stop = async () => { stopping = true; flushJobs(); await shutdown(); flushJobs(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
