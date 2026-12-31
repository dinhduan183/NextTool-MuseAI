const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const os = require('os');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const { readReply, readBusy } = require('./reply');
const { newCode } = require('./match');
const { resetTime } = require('./quota');
const { parseProxy, proxyName, proxyMsg } = require('./proxy');
const { createPool } = require('./pool');
const { writeSafe, backupDaily, loadAccounts } = require('./store');
const { MuseSession, museReachable, lookupGeo, pagePing, listWindows, showWindow, parseCookies, shutdown, loginInteractive, openAccountBrowser } = require('./muse');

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
const save = (f, v) => writeSafe(f, JSON.stringify(v, null, 2));
const BACKUP = path.join(DATA, 'backup');

const USAGE_TTL = 30 * 60 * 1000; // kiểm tra lại hạn mức nếu số liệu cũ hơn 30 phút
const EXHAUSTED_RECHECK = 6 * 60 * 60 * 1000; // tài khoản hết hạn mức: 6 tiếng thử lại 1 lần
const MAX_STRIKES = 3; // tài khoản lỗi chừng này prompt liên tiếp (lỗi không rõ nguyên nhân, kể cả cookie) thì khoá
const MIN = +process.env.TM_MIN || 60 * 1000; // 1 phút của các mốc chờ (bộ thử rút ngắn)
const MAX_GOOD_FAILS = 3; // mục lỗi ở chừng này tài khoản tốt thì kết luận lỗi do prompt
const GOOD_WINDOW = 24 * 60 * 60 * 1000; // tài khoản tốt = không bị khoá và đã tạo thành công trong 24 tiếng qua
const LIMIT_BLOCK = 24 * 60 * 60 * 1000; // tài khoản bị giới hạn hoặc bị lỗi khi tạo: khoá 24 tiếng rồi tự mở lại

const WEEK = 7 * 24 * 60 * 60 * 1000;
// Muse báo hết giới hạn tạo video hàng tuần (tính theo 7 ngày gần nhất) → khoá 7 ngày, các lỗi khác khoá 24 tiếng.
const isWeekLimit = (b) => b.reason === 'limit' && /giới hạn (tạo )?(video |ảnh |hình ảnh )?(hàng tuần|(trong )?7 ngày)|weekly (video |image )?((creation|generation) )?limit/i.test(b.msg || '');
const blockUntil = (b) => (b.reason === 'region' ? null : b.until || b.at + LIMIT_BLOCK);
// Hết hạn mức tuần (Muse từ chối, hoặc chạm mức % người dùng đặt): nghỉ tới ngày Muse reset. Muse chỉ ghi ngày, không ghi giờ,
// nên từ 0 giờ ngày đó tài khoản VẪN TẮT, tool đọc hạn mức mỗi 1 tiếng, thấy % tụt xuống mới bật.
// block.since = lúc bắt đầu chờ (tới ngày reset), block.until = lần kiểm tra kế tiếp.
// block.retry = % đã tụt mà Muse vẫn từ chối: đọc % không biết được, nghỉ 1 tiếng rồi cho chạy thử.
const RESET_CHECK = 60 * 60 * 1000;
const RESET_LATE = 24 * 60 * 60 * 1000; // chờ quá chừng này mà % chưa tụt thì báo Cần kiểm tra
const isWeekBlock = (b) => b.reason === 'quota' || isWeekLimit(b);
function weekWait(a) {
  const now = Date.now(), r = resetTime(a.usage), t = r || (a.lastOkAt ? a.lastOkAt + WEEK : now);
  const w = { used: a.usage?.planUsed, resetOn: r || undefined, until: Math.max(now + RESET_CHECK, t) };
  if (t <= now) w.since = t;
  return w;
}
// Mức % tự tắt. Chế độ Tự động (usageAuto): 0 = không tự tắt theo %, chạy tới khi Muse từ chối thì nghỉ.
const quotaLim = () => (settings.usageAuto ? 0 : settings.usageLimit || 0);
// Vừa đọc hạn mức xong (hoặc đổi mức % trong Cài đặt): tự tắt khi chạm mức, tự mở khi Muse đã reset.
function applyQuota(a) {
  const u = a.usage, b = a.block, lim = quotaLim();
  if (!u || u.planUsed === undefined) return;
  if (b && isWeekBlock(b)) {
    const next = b.resetOn && resetTime(u) > b.resetOn + RESET_LATE / 2 && u.planUsed < (lim || 60); // Muse đã chuyển sang ngày reset của tuần sau
    if (next || u.planUsed < (b.used === undefined ? 30 : b.used)) { delete a.block; a.resetSeenAt = Date.now(); }
  }
  if (a.block && a.block.reason === 'quota' && (!lim || u.planUsed < lim)) delete a.block;
  if (a.quotaSkip && (!lim || a.quotaSkip !== u.reset)) delete a.quotaSkip; // sang tuần mới
  if (!a.block && lim && u.planUsed >= lim && !a.quotaSkip) a.block = { reason: 'quota', at: Date.now(), ...weekWait(a) };
}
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
  delete acc.warn;
  if (acc.block && acc.block.reason === 'error') delete acc.block;
  for (const j of jobs) if (j.status === 'queued' && j.tried) j.tried = j.tried.filter((id) => id !== acc.id);
}
const isGood = (a) => (!a.block || ['quota', 'busy', 'proxy'].includes(a.block.reason)) && Date.now() - (a.lastOkAt || 0) < GOOD_WINDOW;
// Đã kết luận lỗi do prompt: bỏ lần lỗi mà mục này gây ra cho các tài khoản, mở lại tài khoản bị khoá vì nó.
function forgiveJob(job) {
  for (const a of accounts) {
    if (!(a.strikeJobs || []).includes(job.id)) continue;
    a.strikeJobs = a.strikeJobs.filter((id) => id !== job.id);
    a.strikes = a.strikeJobs.length;
    if (a.block && a.block.reason === 'error') { delete a.block; a.status = a.usage ? 'ok' : 'new'; }
    if (!a.strikes) delete a.warn;
    if (!a.strikes && !a.block) a.lastError = null;
  }
}
// Cho tài khoản nghỉ ít phút. why: { busyLate } = vừa bỏ ngang một video, { fault } = trang Muse đang lỗi.
function restBusy(acc, why) {
  acc.block = { reason: 'busy', ...why, at: Date.now(), until: Date.now() + settings.busyRestMin * MIN };
  acc.status = 'limited';
}
// ---- Prompt đã gửi thì ở lại tài khoản đó tới khi có kết quả ----
// job.sentAt = lúc gửi, job.code = mã ghép video, job.at = tài khoản đang giữ mục này trong lúc tool không chờ được
// (tắt tool, mất mạng, trang lỗi). Mục có job.at chỉ chạy tiếp ở đúng tài khoản đó, và tài khoản đó không nhận mục khác.
let holders = new Set(); // id tài khoản đang giữ một mục, tính lại mỗi lần tick
const free = (job) => { for (const k of ['at', 'sentAt', 'code', 'wait', 'slips']) delete job[k]; return job; };
// Bỏ mục đang giữ ra khỏi tài khoản (người dùng bỏ qua / xoá): ghi nợ để lần sau nhắn Muse huỷ, và nhận ra video nếu vẫn tới.
function release(job) {
  const acc = accounts.find((a) => a.id === job.at);
  if (acc) { noteLate(acc, job, { cancel: true }); job.busyAt = acc.id; saveAcc(); }
  free(job).accountId = job.accountName = null;
}
// acc.late = các prompt đã gửi mà tool bỏ ngang: video có thể tới bất kỳ lúc nào, nhớ tới khi nhận được hoặc Muse được đặt lại.
// { id: mục, code, kind, prompt, at: lúc gửi, off: lúc bỏ, cancel: cần nhắn Muse huỷ, told: đã nhắn, refused: Muse đã từ chối }
const owed = (acc) => (acc.late || []).filter((x) => x.kind !== 'image');
// Lúc hết giờ nghỉ chờ video trễ của tài khoản (ms), 0 = không còn chờ.
const lateUntil = (acc) => { const t = Math.max(0, ...owed(acc).filter((x) => !x.refused).map((x) => (x.off || x.at) + settings.busyRestMin * MIN)); return t > Date.now() ? t : 0; };
const sameDebt = (x, y) => x.id === y.id && x.code === y.code;
function noteLate(acc, job, more = {}) {
  if (!job.sentAt) return false;
  const d = { id: job.id, code: job.code, kind: job.kind, prompt: job.prompt.slice(0, 160), at: job.sentAt, off: Date.now(), ...more };
  acc.late = [...(acc.late || []).filter((x) => !sameDebt(x, d)), d].slice(-100);
  return true;
}
// ---- Proxy riêng của tài khoản ----
// Proxy chết: chỉ tài khoản đó nghỉ, không tính lỗi, không bao giờ tự chuyển về mạng máy. Cứ 10 phút dò lại, vào được thì tự chạy tiếp.
const PROXY_REST = +process.env.TM_PROXY_REST || 10 * 60 * 1000;
let proxyNoteAt = 0;
function restProxy(acc, e) {
  if (acc.block) return;
  acc.block = { reason: 'proxy', at: Date.now(), until: Date.now() + PROXY_REST, msg: e && e.proxy ? e.message : proxyMsg(acc.proxy) };
  acc.status = 'limited';
  acc.lastError = acc.block.msg;
  pool.mark(acc.proxy, false);
  if (settings.notify && Date.now() - proxyNoteAt > 60000) systemNotify('NextTool - Muse AI', `Lỗi proxy ở ${acc.name}`, 'Tài khoản tạm nghỉ, tool tự dò lại sau 10 phút'); // nhiều proxy cùng chết thì chỉ báo 1 lần
  proxyNoteAt = Date.now();
}
// Bỏ khoá nhưng vẫn giữ giờ nghỉ chờ video tới trễ, nếu còn.
function unblockKeepLate(acc) {
  const once = acc.autoResetAt;
  unblock(acc, true);
  if (once) acc.autoResetAt = once; // chưa chứng tỏ đã chạy tốt: không để tự đặt lại Muse lần hai
  const t = lateUntil(acc);
  if (t) { acc.block = { reason: 'busy', busyLate: true, at: Date.now(), until: t }; acc.status = 'limited'; }
}
// Đổi proxy (chuỗi rỗng = dùng mạng máy). Sai định dạng thì báo lỗi. Trả về false nếu tài khoản đang bận nên chưa đổi.
// check = false khi nơi gọi sắp đăng nhập hoặc tự kiểm tra tài khoản.
function setProxy(acc, raw, check = true) {
  const next = pool.resolve(raw, acc);
  if (next === (acc.proxy || '')) { delete acc.nextProxy; return true; }
  if (busy.has(acc.id) || resetting.has(acc.id)) return false;
  const old = geoOf(acc);
  acc.geo = old ? { was: old.cc || old.was } : undefined; // nhớ nước cũ để báo khi đổi sang nước khác
  acc.proxy = next;
  delete acc.nextProxy;
  findGeo(acc);
  dropSession(acc).catch(() => {});
  if (acc.block && ['proxy', 'region'].includes(acc.block.reason)) unblockKeepLate(acc); // đi đường mạng khác: cho thử lại
  if (check && acc.enabled && acc.cookie) queueCheck([acc].filter((a) => a.status !== 'invalid' && !a.block));
  return true;
}
// Mất đăng nhập hoặc lỗi lạ: báo ngay cho người dùng kiểm tra (dải cảnh báo trong tool + thông báo hệ thống), không đợi đủ 3 lần.
// job = mục gây lỗi, để cảnh báo ghi rõ lỗi của prompt nào.
function warnAcc(acc, msg, job) {
  const login = /cookie/i.test(msg);
  if (settings.notify && (!acc.warn || acc.warn.login !== login)) systemNotify('NextTool - Muse AI', `Cần kiểm tra ${acc.name}`, login ? 'Mất đăng nhập Muse' : msg.split('\n')[0].slice(0, 120));
  acc.warn = { login, msg: msg.split('\n')[0].slice(0, 300), at: Date.now(), no: job && job.no, prompt: job && job.prompt.slice(0, 80) };
}
// keep = hết giờ nghỉ: chưa chứng tỏ được gì nên giữ số lần lỗi liên tiếp.
function unblock(acc, keep) {
  if (!keep) clearStrikes(acc);
  delete acc.autoResetAt;
  delete acc.resetDue;
  delete acc.resetErr;
  delete acc.block;
  acc.status = acc.usage ? (acc.usage.exhausted ? 'exhausted' : 'ok') : 'new';
  acc.lastError = null;
}
// Meta bắt xác minh "Confirm you're human": tắt hẳn và để riêng ở tab Checkpoint, tool không đụng tới nữa.
// Chỉ ra khỏi đây khi người dùng đăng nhập lại được (nút “Đã xác minh, dùng lại”, cửa sổ đăng nhập) hoặc dán cookie mới.
function setCheckpoint(acc) {
  acc.checkpoint = acc.checkpoint || Date.now();
  acc.enabled = false;
  delete acc.warn;
  delete acc.resetDue;
}
function markDisconnected(acc, e) {
  setCheckpoint(acc);
  acc.museDisconnected = true;
  acc.status = 'limited';
  acc.lastError = e.message;
}
function leaveCheckpoint(acc) {
  if (!acc.checkpoint) return;
  delete acc.checkpoint;
  delete acc.museDisconnected;
  acc.enabled = true;
}
// Người dùng gạt công tắc BẬT: bỏ mọi lý do đang tắt và cho chạy lại. Mất đăng nhập thì làm như nút Kiểm tra. Trả về kết quả smartCheck.
function turnOn(acc) {
  if (acc.checkpoint) return null;
  acc.enabled = true;
  if (busy.has(acc.id) || acc.status === 'login') return null;
  const bad = acc.status === 'invalid', lost = !!(acc.block && acc.block.cookie), u = acc.usage;
  if (acc.block || acc.status === 'exhausted') {
    if (u && quotaLim() && u.planUsed >= quotaLim()) acc.quotaSkip = u.reset; // cố ý chạy tiếp trong tuần này
    unblock(acc);
    if (bad) { acc.status = 'invalid'; acc.lastError = 'Mất đăng nhập, cookie có thể đã hết hạn'; }
  }
  return bad || lost || (u && u.exhausted) ? smartCheck([acc]) : null;
}

const loadedAcc = loadAccounts(ACC_FILE, BACKUP);
let accounts = loadedAcc.data;
if (loadedAcc.note) console.error(loadedAcc.note);
const backupNow = () => { try { if (accounts.length) backupDaily(ACC_FILE, BACKUP); } catch (e) { if (e.code !== 'ENOENT') console.error('Không sao lưu được tài khoản:', e.message); } };
if (!loadedAcc.note) backupNow(); // file vừa hỏng thì chờ ghi lại bản lành rồi mới sao lưu
setInterval(backupNow, 60 * 60 * 1000);
let jobs = load(JOB_FILE, []);
let settings = Object.assign({ headless: true, timeoutMin: 10, wrapPrompt: true, notify: true, autoPrune: true, warnOutputGB: 0, paused: false, maxThreads: 0, checkParallel: 5, loginParallel: 3, usageLimit: 60, usageAuto: false, busyRestMin: 10, busyRetry: 1, proxyMax: 5 }, load(SET_FILE, {}));
const HIST_FILE = path.join(DATA, 'history.json');
let history = Object.assign({ video: [], image: [] }, load(HIST_FILE, {}));
// Job đang chạy dở khi tắt tool → đưa về hàng chờ.
jobs.forEach((j) => {
  if (!j.kind) j.kind = 'video';
  if (!j.batch) j.batch = `old-${j.kind}-${Math.floor(j.createdAt / 60000)}`;
  if (j.status === 'running') {
    // Tool bị tắt khi Muse đang tạo dở → quay lại đúng tài khoản đó chờ tiếp.
    if (j.sentAt && accounts.some((x) => x.id === j.accountId)) j.at = j.accountId;
    j.status = 'queued';
  }
  if (!j.at) free(j);
  delete j.wait; delete j.skipReq; delete j.stopReq; delete j.ending;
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
  // Bản cũ để checkpoint chung với mất đăng nhập → chuyển sang tab Checkpoint.
  if (a.status === 'invalid' && /Meta bắt xác minh/.test(a.lastError || '')) setCheckpoint(a);
  // Bản cũ coi Muse quá tải là lỗi tài khoản và khoá 24 tiếng → mở lại.
  if (a.block && a.block.reason === 'error' && readBusy(a.block.msg)) { unblock(a); if (a.usage && a.usage.exhausted) a.status = 'exhausted'; }
  // Bản cũ tính 7 ngày từ lúc báo lỗi → tính lại theo ngày Muse đặt lại hạn mức.
  if (a.block && !a.block.until && isWeekLimit(a.block)) a.block.until = resetTime(a.usage) || (a.lastOkAt || a.block.at) + WEEK;
  if (a.usage && (a.block || resetTime(a.usage) > Date.now())) {
    const had = !!a.block;
    applyQuota(a);
    if (had && !a.block && a.status === 'limited') a.status = a.usage.exhausted ? 'exhausted' : 'ok';
    if (!had && a.block && a.status !== 'invalid') a.status = 'limited';
  }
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
writeSafe(JOB_FILE, JSON.stringify(jobs));

const saveAcc = () => { save(ACC_FILE, accounts); pool.sync(); };
if (loadedAcc.note) save(ACC_FILE, accounts); // chưa dùng saveAcc được: kho proxy tạo ở phía dưới

// Mỗi video/ảnh tốn bao nhiêu % hạn mức tuần, đo từ các lượt đã chạy. Khoá: "video:5", "video:10", "image:".
const COST_FILE = path.join(DATA, 'costs.json');
const COST0 = { 'video:5': 3, 'video:10': 6.7 }; // số ban đầu, đo từ các tài khoản đã dùng tháng 12/2026
let costs = load(COST_FILE, {});
const costKey = (j) => `${j.kind || 'video'}:${j.duration || ''}`;
function addCost(j, before, after) {
  if (!before || !after || before.planUsed === undefined || after.planUsed === undefined || before.reset !== after.reset || after.checkedAt <= before.checkedAt) return;
  const d = after.planUsed - before.planUsed;
  if (d < 0 || d > 40) return; // vừa reset, hoặc có dùng thêm ở ngoài tool
  const k = costKey(j);
  costs[k] = [...(Array.isArray(costs[k]) ? costs[k] : []), d].slice(-15); // chỉ giữ 15 lượt gần nhất, Muse đổi cách tính thì theo kịp
  save(COST_FILE, costs);
}
// Chưa đủ 3 lượt đo thì bù bằng số ban đầu.
function costTable() {
  const t = {};
  for (const k of new Set([...Object.keys(COST0), ...Object.keys(costs)])) {
    const c = Array.isArray(costs[k]) ? costs[k] : [], w = COST0[k] ? Math.max(0, 3 - c.length) : 0;
    if (c.length + w >= 3) t[k] = { pct: Math.max(0.2, (c.reduce((x, y) => x + y, 0) + w * (COST0[k] || 0)) / (c.length + w)), n: c.length };
  }
  return t;
}
// Nhật ký tài khoản hết lượt tuần: lúc đó dùng bao nhiêu %, tuần đó làm được mấy video, Muse từ chối hay tool tự tắt.
// Hạn mức của Muse không cố định, nhờ đây mà biết Muse đang siết lại.
const LIMIT_FILE = path.join(DATA, 'limits.json');
let limits = load(LIMIT_FILE, []);
function noteLimit(a, refused) {
  const u = a.usage, now = Date.now();
  if (!u || u.planUsed === undefined || now - u.checkedAt > 5 * 60000) return; // số liệu cũ thì không ghi
  const start = Math.max(now - WEEK, (resetTime(u) || 0) - WEEK);
  limits = limits.filter((x) => now - x.at < 60 * 24 * 3600000 && !(x.acc === a.id && now - x.at < WEEK / 2)); // mỗi tài khoản 1 dòng mỗi tuần
  limits.push({ at: now, acc: a.id, pct: u.planUsed, videos: (a.videoAt || []).filter((t) => t >= start).length, refused });
  save(LIMIT_FILE, limits);
}
// Mức % mà Muse thật sự từ chối gần đây (số giữa của ít nhất 3 tài khoản khác nhau, 14 ngày), chỉ tính khi thấp hơn mức tự tắt.
// Dưới 10% thì bỏ qua: đó là Muse chưa kịp mở lại sau reset, không phải mức giới hạn.
function limitSeen() {
  const lim = quotaLim() || 100, now = Date.now();
  const last = new Map(limits.filter((x) => x.refused && x.pct >= 10 && x.pct < lim && now - x.at < 2 * WEEK).map((x) => [x.acc, x]));
  if (last.size < 3) return null;
  const v = [...last.values()].slice(-9), p = v.map((x) => x.pct).sort((x, y) => x - y);
  return { pct: p[Math.floor((p.length - 1) / 2)], n: v.length, ask: v.filter((x) => x.at > (settings.limitAskAt || 0)).length >= 3 };
}
// Trung bình số video mỗi tài khoản làm được tới lúc hết lượt: 7 ngày qua và 7 ngày trước đó.
function limitStats() {
  const now = Date.now(), avg = (from, to) => { const v = limits.filter((x) => x.videos && now - x.at >= from && now - x.at < to); return v.length ? { n: v.length, videos: Math.round((v.reduce((s, x) => s + x.videos, 0) / v.length) * 10) / 10 } : null; };
  return { now: avg(0, WEEK), prev: avg(WEEK, 2 * WEEK) };
}
// Khi tải proxy bằng nhau, ưu tiên tài khoản sắp reset để tận dụng hạn mức.
function nextReset(a) {
  let r = resetTime(a.usage);
  if (!r) return Infinity; // chưa có số liệu: chạy sau cùng
  while (r <= Date.now()) r += WEEK;
  return r;
}
const byReset = (a, b) => { const x = nextReset(a), y = nextReset(b); return x === y ? 0 : x < y ? -1 : 1; };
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
  writeSafe(tmp, JSON.stringify(jobs));
  fs.renameSync(tmp, JOB_FILE);
};
// Bỏ các mục khỏi danh sách (kèm file nhật ký và ảnh tham chiếu không còn mục nào dùng).
// File video/ảnh trong output không bị đụng tới.
function dropJobs(pred) {
  const keep = [], imgs = new Set();
  for (const j of jobs) {
    if (pred(j)) { if (j.at) release(j); dropLog(j.id); for (const i of j.images || []) if (i.file) imgs.add(i.file); }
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
  id: a.id, name: a.name, group: a.group || '', enabled: a.enabled, lastCheck: a.lastCheck || null, checkpoint: a.checkpoint || null, museDisconnected: !!a.museDisconnected, status: a.status, was: a.was || null, lastError: a.lastError,
  resetting: resetting.get(a.id) || null, resetMsg: resetMsg.get(a.id) || null, resetErr: a.resetErr || null, resetCancelled: Date.now() - (resetCancelled.get(a.id) || 0) < 60000, resetDue: a.resetDue || null, resetAt: a.resetAt || null,
  warn: a.warn || null, strikes: a.strikes || 0, done: a.done || 0, busy: busy.has(a.id), usage: a.usage || null,
  block: a.block ? { ...a.block, until: blockUntil(a.block), week: isWeekLimit(a.block), late: !!a.block.since && Date.now() - a.block.since > RESET_LATE } : null, resetSeenAt: a.resetSeenAt || null, nextReset: Number.isFinite(nextReset(a)) ? nextReset(a) : null, resetOn: resetTime(a.usage), over: !!a.quotaSkip, weekVideos: weekVideos(a).length, lastOkAt: a.lastOkAt || null,
  running: jobs.find((j) => j.status === 'running' && j.accountId === a.id)?.id || null, wait: jobs.find((j) => j.status === 'running' && j.accountId === a.id)?.wait || null,
  holding: jobs.some((j) => j.status === 'queued' && j.at === a.id),
  proxy: proxyName(a.proxy), proxyId: pool.idOf(a), nextProxy: proxyName(a.nextProxy), geo: publicGeo(a), hasCookie: !!a.cookie, email: a.email || '', hasPass: !!a.password, hasOtp: !!a.otpUrl, loginMsg: a.loginMsg || null,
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
    s = new MuseSession(acc, { headless: settings.headless, onCookie: () => { if (accounts.includes(acc)) saveAcc(); } });
    sessions.set(acc.id, s);
  }
  return s;
}
async function dropSession(acc) {
  const s = sessions.get(acc.id);
  if (s) { sessions.delete(acc.id); await s.close(); } // bỏ khỏi danh sách trước, để việc mới không dùng nhầm trang đang đóng
}

// Đọc hạn mức của tài khoản. Không tự đổi trạng thái busy (người gọi lo).
// soft: không vào được Muse thì chưa kết luận cookie lỗi (để luật 3 prompt liên tiếp quyết định).
async function readUsage(acc, soft, { checkOnly = false, manual = false, diagnostics } = {}) {
  const s = getSession(acc);
  try {
    acc.usage = await s.readUsage({ checkOnly, diagnostics });
    // Chỉ lần kiểm tra do người dùng yêu cầu mới xoá lỗi prompt cũ.
    // Giữ các khoá khác và thời gian nghỉ khi vẫn có video đang tạo.
    if (manual && !acc.checkpoint && Number.isFinite(acc.usage.planUsed)) {
      const b = acc.block;
      const pageFault = b?.reason === 'busy' && b.fault && !b.busyLate && !b.afterReset;
      if (b?.reason === 'error' || pageFault || (!b && (acc.strikes || acc.warn))) {
        clearStrikes(acc);
        if (pageFault) delete acc.block;
        acc.lastError = null;
        saveJobs();
      }
    }
    if (acc.warn && acc.warn.login) delete acc.warn; // vào lại được Muse
    if (acc.proxy) pool.mark(acc.proxy, true);
    if (acc.block && acc.block.reason === 'proxy') unblockKeepLate(acc); // proxy chạy lại
    applyQuota(acc);
    if (acc.block) { acc.status = 'limited'; return; } // đang tự tắt: giữ nguyên lý do
    acc.status = acc.usage.exhausted ? 'exhausted' : 'ok';
    acc.lastError = acc.usage.exhausted ? 'Đã hết hạn mức sử dụng' : null;
  } catch (e) {
    if (e.code === 'MUSE_DISCONNECTED') markDisconnected(acc, e);
    else if (e.code === 'LOGIN_REQUIRED') {
      acc.status = 'invalid';
      acc.lastError = e.message;
    } else if (/cookie/i.test(e.message)) {
      await dropSession(acc);
      if (!soft && !(await netFault(acc))) { acc.status = 'invalid'; warnAcc(acc, e.message); } // mất mạng thì chưa kết luận cookie lỗi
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
const resetShow = new Set(); // id người dùng tự bấm đặt lại: mở cửa sổ cho xem. Tool tự đặt lại thì chạy ngầm
const resetSlots = new Map(); // id -> vị trí cửa sổ trên màn hình
const resetCancelled = new Map(); // id -> lúc người dùng huỷ, để báo trên dòng tài khoản 1 phút
function queueReset(list, show) {
  if (show) list.forEach((a) => { if (resetting.get(a.id) !== 'run') resetShow.add(a.id); });
  const add = list.filter((a) => !a.checkpoint && !resetting.has(a.id) && a.status !== 'invalid' && a.status !== 'login' && a.cookie);
  add.forEach((a) => { resetting.set(a.id, 'wait'); resetQueue.push(a); });
  for (const id of resetShow) if (!resetting.has(id)) resetShow.delete(id);
  pumpReset();
  return add.length;
}
// Bỏ các tài khoản còn đang chờ tới lượt đặt lại (đang chạy dở thì để chạy cho xong).
function cancelResets(ids) {
  let n = 0;
  for (let i = resetQueue.length - 1; i >= 0; i--) {
    if (ids && !ids.includes(resetQueue[i].id)) continue;
    resetting.delete(resetQueue[i].id);
    resetShow.delete(resetQueue[i].id);
    resetQueue.splice(i, 1);
    n++;
  }
  tick();
  return n;
}
function pumpReset() {
  for (let i = 0; i < resetQueue.length && !stopping; ) {
    if ([...resetting.values()].filter((v) => v === 'run').length >= RESET_PARALLEL) return;
    const acc = resetQueue[i];
    if (!accounts.includes(acc)) { resetQueue.splice(i, 1); resetting.delete(acc.id); resetShow.delete(acc.id); continue; }
    if (busy.has(acc.id)) { i++; continue; } // đang kiểm tra / đang chạy: chờ xong rồi mới đặt lại
    resetQueue.splice(i, 1);
    runReset(acc);
  }
  if (resetQueue.length && !stopping) setTimeout(pumpReset, 2000);
}
async function runReset(acc) {
  busy.add(acc.id);
  resetting.set(acc.id, 'run');
  delete acc.resetDue;
  delete acc.resetErr;
  resetCancelled.delete(acc.id);
  let show = null, s = null;
  if (resetShow.has(acc.id)) {
    let slot = 0;
    while ([...resetSlots.values()].includes(slot)) slot++;
    resetSlots.set(acc.id, slot);
    show = { who: who(acc), slot, slots: Math.max(slot + 1, Math.min(RESET_PARALLEL, resetShow.size)) };
  }
  // Muse vừa nhận đặt lại: ghi ngay, kể cả sau đó chờ Muse lên lại bị lỗi hay tool bị tắt.
  const onDone = () => {
    acc.resetAt = Date.now();
    delete acc.resetErr;
    delete acc.late; // khung chat đã xoá, không còn video tới trễ
    for (const j of jobs) if (j.at === acc.id) { free(j).accountId = j.accountName = null; saveJobs(); } // prompt đang giữ phải tạo lại từ đầu
    if (acc.block && ['region', 'error', 'busy'].includes(acc.block.reason)) { // cho chạy thử lại
      if (acc.block.reason === 'region') acc.autoResetAt = Date.now();
      clearStrikes(acc);
      delete acc.block; acc.status = 'new'; acc.lastError = null;
    }
    saveAcc();
  };
  // Nghỉ một lúc cho Muse ổn định rồi mới nhận prompt.
  const rest = (min) => { if (!acc.block) { acc.block = { reason: 'busy', afterReset: true, at: Date.now(), until: Date.now() + min * 60000 }; acc.status = 'limited'; } };
  try {
    if (show) await dropSession(acc); // mở lại bằng cửa sổ thật
    s = getSession(acc);
    if (show) s.opts.show = show;
    await s.reset((m) => resetMsg.set(acc.id, m), { alive: () => !stopping, onDone });
    await readUsage(acc, true).catch(() => {});
    rest(1);
    if (show && s.win && !stopping) { await s.say('Đã đặt lại xong, cửa sổ tự đóng sau 5 giây'); await new Promise((r) => setTimeout(r, 5000)); }
  } catch (e) {
    if (e.cancelled) resetCancelled.set(acc.id, Date.now());
    if (e.done) rest(settings.busyRestMin);
    if (!stopping && !e.cancelled) {
      const nf = await netFault(acc, e);
      acc.resetErr = nf === 'proxy' ? proxyMsg(acc.proxy) : e.message.split('\n')[0].slice(0, 300);
      if (s) await s.leaveWindow(`Lỗi: ${acc.resetErr}. Xem xong thì đóng cửa sổ này`);
      if (nf === 'proxy') restProxy(acc, e);
      if (/cookie/i.test(e.message) && !nf) { acc.status = 'invalid'; acc.lastError = e.message; }
    }
  } finally {
    await dropSession(acc);
    resetting.delete(acc.id);
    resetShow.delete(acc.id);
    resetSlots.delete(acc.id);
    resetMsg.delete(acc.id);
    busy.delete(acc.id);
    saveAcc();
    pumpReset();
    tick();
  }
}
// Tới giờ thì tự đặt lại các tài khoản lỗi vùng phải chờ video trễ (xem runJob).
function pumpDue() {
  for (const a of accounts) {
    if (!a.resetDue || Date.now() < a.resetDue || !a.enabled) continue;
    delete a.resetDue;
    if (a.block && a.block.reason === 'region' && canAutoReset(a)) queueReset([a]);
  }
}
// Lỗi vùng/quốc gia thì tự đặt lại rồi chạy tiếp. Vừa đặt lại mà chưa tạo được gì đã lỗi vùng nữa thì thôi, giữ khoá.
const canAutoReset = (acc) => !acc.autoResetAt || (acc.lastOkAt || 0) > acc.autoResetAt;

// ---- Tạm dừng hàng chờ khi mất mạng hoặc sắp đầy ổ ----
const probes = new Map(); // proxy ('' = mạng máy) -> { at, p }. at = lúc dò xong, 0 = đang dò
// Vào được muse.ai qua đường này không. Nhiều tài khoản cùng lỗi một lúc thì chỉ dò 1 lần.
function reach(proxy = '') {
  const c = probes.get(proxy);
  if (c && (!c.at || Date.now() - c.at < 5000)) return c.p;
  const n = { at: 0, p: museReachable(settings.headless, proxy).then((ok) => { n.at = Date.now(); if (ok && proxy) pool.mark(proxy, true); return ok; }) };
  probes.set(proxy, n);
  return n.p;
}
const reachAgain = () => { for (const [k, c] of probes) if (c.at) probes.delete(k); }; // bỏ kết quả cũ, dò lại từ đầu
// Còn đường nào vào được muse.ai không: mạng máy, hoặc proxy của vài tài khoản (có máy chỉ vào được qua proxy).
async function isOnline() {
  if (await reach()) return true;
  const list = [...new Set(accounts.filter((a) => a.proxy && a.enabled && !a.checkpoint && !(a.block && a.block.reason === 'proxy')).map((a) => a.proxy))].slice(0, 5);
  return (await Promise.all(list.map(reach))).includes(true);
}
// ---- Quốc gia của proxy ----
// acc.geo = { cc, ip, at, was?, movedAt? }. Tài khoản không có proxy thì dùng chung homeGeo (mạng máy).
const GEO_TTL = 6 * 60 * 60 * 1000;
const GEO_WARN = 3 * 24 * 60 * 60 * 1000; // đổi nước thì cảnh báo trong 3 ngày
let homeGeo = null;
const geoRuns = new Map(); // proxy ('' = mạng máy) -> { at, p }: nhiều tài khoản chung proxy chỉ dò 1 lần
let geoLine = Promise.resolve(); // dò lần lượt từng proxy cho nhẹ máy
const geoOf = (a) => (!a.proxy ? homeGeo : a.geo && a.geo.cc ? a.geo : pool.find(a.proxy)?.geo || a.geo) || null; // tài khoản chưa dò thì lấy nước đã dò của kho
function findGeo(acc) {
  const proxy = acc.proxy || '';
  let run = geoRuns.get(proxy);
  if (!run || Date.now() - run.at > 60000) {
    run = { at: Date.now(), p: geoLine.then(() => (stopping ? null : lookupGeo(settings.headless, proxy))) };
    geoLine = run.p.catch(() => {});
    geoRuns.set(proxy, run);
  }
  return run.p.then((g) => {
    if (!g) geoRuns.delete(proxy); // lần sau dò lại ngay
    if (!g || (acc.proxy || '') !== proxy) return; // không dò được, hoặc proxy vừa bị đổi: giữ nguyên
    const old = proxy ? acc.geo : homeGeo, was = acc.geo && (acc.geo.cc || acc.geo.was);
    if (!proxy) homeGeo = { ...g, at: Date.now() };
    const moved = was && was !== g.cc;
    if (proxy) acc.geo = { ...g, at: Date.now(), ...(moved ? { was, movedAt: Date.now() } : old && old.movedAt ? { was: old.was, movedAt: old.movedAt } : {}) };
    else acc.geo = moved ? { was, movedAt: Date.now() } : acc.geo && acc.geo.movedAt ? acc.geo : undefined;
    saveAcc();
  }).catch(() => {});
}
function publicGeo(a) {
  const g = geoOf(a), m = a.geo;
  return g && g.cc ? { cc: g.cc, ip: g.ip, at: g.at, was: m && m.movedAt && Date.now() - m.movedAt < GEO_WARN ? m.was : null } : null;
}
// ---- Kho proxy ---- (pool.js)
const PROXY_FILE = path.join(DATA, 'proxies.json');
const poolItems = load(PROXY_FILE, []);
const pool = createPool({ items: poolItems, save: () => save(PROXY_FILE, poolItems), getAccounts: () => accounts, getMax: () => settings.proxyMax || 5, setProxy, saveAcc, tick: () => tick(), reach, isOnline, findGeo, stopping: () => stopping });
pool.sync(); // proxy đang gắn trên tài khoản mà chưa có trong kho
// Mở tool: dò nước của mạng máy và các proxy chưa biết nước.
setTimeout(() => {
  findGeo({}); // mạng máy
  accounts.filter((a) => a.proxy && a.enabled && !(a.geo && a.geo.cc)).forEach(findGeo);
}, 3000);

// Vì sao tài khoản không vào được Muse: 'proxy' (chỉ proxy của nó chết), 'net' (mất mạng), null (đường mạng vẫn tốt).
// e = lỗi vừa gặp: đã rõ là do proxy (e.proxy) thì không dò lại proxy, tránh proxy chập chờn bị tính thành lỗi lạ.
async function netFault(acc, e) {
  if (acc.proxy && e && e.proxy) return (await isOnline()) ? 'proxy' : 'net';
  if (await reach(acc.proxy || '')) return null;
  return acc.proxy && (await isOnline()) ? 'proxy' : 'net';
}
// Mất mạng hoặc ổ đĩa có vấn đề: tạm dừng hàng chờ, chỉ chạy lại khi người dùng bấm Chạy tiếp (lúc đó kiểm tra lại, còn lỗi thì dừng tiếp).
function holdQueue(reason) {
  if (settings.paused && settings.pauseReason) return;
  settings.paused = true;
  settings.pauseReason = reason;
  save(SET_FILE, settings);
  if (settings.notify) systemNotify('NextTool - Muse AI', 'Đã tạm dừng hàng chờ', reason);
}
const OFFLINE_MSG = 'Không vào được muse.ai. Kiểm tra mạng rồi bấm Chạy tiếp';
const MIN_FREE = +process.env.TM_MIN_FREE || 1024 ** 3; // ổ còn dưới 1 GB thì tạm dừng
// Lý do không lưu được video lúc này, hoặc null.
function diskFault(tryWrite) {
  try { const st = fs.statfsSync(OUTPUT); if (st.bavail * st.bsize < MIN_FREE) return 'Ổ đĩa còn dưới 1 GB. Dọn bớt rồi bấm Chạy tiếp'; } catch {}
  if (!tryWrite) return null;
  const t = path.join(OUTPUT, '.tm-thu-ghi');
  try { fs.writeFileSync(t, 'x'); fs.unlinkSync(t); return null; } catch (e) { return `Không ghi được file vào ổ đĩa (${e.code}). Kiểm tra ổ đĩa rồi bấm Chạy tiếp`; }
}
// Đang tạo thì mỗi phút dò mạng 1 lần, để không phải chờ hết giờ mới biết mất mạng. Mất 2 lần liền mới tạm dừng;
// mục đang chờ vẫn chờ tiếp, có mạng lại kịp thì vẫn nhận được video.
const NET_CHECK = +process.env.TM_NET_CHECK || 60 * 1000;
let netBad = 0;
async function watchNet() {
  if (stopping || settings.paused || !working.size) { netBad = 0; return; }
  const got = await Promise.all([...working].slice(0, 3).map((id) => pagePing(sessions.get(id))));
  if (got.includes(true) || !got.includes(false)) { netBad = 0; return; }
  if (++netBad < 2) return;
  reachAgain();
  if (await isOnline()) { netBad = 0; return; } // trang của tài khoản trục trặc, không phải mất mạng
  if (!settings.paused) holdQueue(OFFLINE_MSG);
}
(function loop() { setTimeout(() => watchNet().catch(() => {}).finally(loop), NET_CHECK); })();
async function resumeQueue() {
  let bad = null;
  if (settings.pauseReason) { // tool tự dừng: chỉ chạy lại khi lỗi đó đã hết
    bad = diskFault(true);
    if (!bad) { reachAgain(); if (!(await isOnline())) bad = OFFLINE_MSG; }
  }
  settings.paused = !!bad;
  if (bad) settings.pauseReason = bad; else delete settings.pauseReason;
  setImmediate(tick);
}
const holdMsg = () => (settings.paused && settings.pauseReason) || null;

const askLogin = new Set(); // id tài khoản cần tự đăng nhập lại nếu kiểm tra thấy mất đăng nhập
// Chỉ thử một lần cho tới khi Muse xác nhận phiên dùng được.
const recovering = new WeakSet();
function recoverLogin(list, manual = false) {
  if (stopping || !loginCtl) return;
  const eligible = list.filter(a => (a.status === 'invalid' || a.block?.cookie) &&
    (manual || (a.enabled && !recovering.has(a))) && !a.museDisconnected &&
    !resetting.has(a.id) && accounts.includes(a) && loginCtl.canLogin(a));
  if (!eligible.length) return;
  for (const a of eligible) recovering.add(a);
  loginCtl.startLogin(eligible);
}
// Chỉ thử lại một lần cho đúng lượt lỗi đọc giao diện, qua hàng đợi kiểm tra.
const usageRetries = new WeakMap();
function retryAllowed(a, failed) {
  return accounts.includes(a) && a.lastCheck === failed && a.enabled && a.cookie &&
    !a.block && !a.checkpoint && !busy.has(a.id) && !resetting.has(a.id) && !holders.has(a.id) &&
    !['login', 'invalid', 'checking'].includes(a.status) && !(a.usage?.checkedAt > failed.at) &&
    !(a.lastOkAt > failed.at) && !stopping;
}
function retryUsage(a) {
  const failed = a.lastCheck;
  setTimeout(() => {
    if (!retryAllowed(a, failed) || checkQueue.includes(a)) return;
    usageRetries.set(a, failed);
    queueCheck([a]);
  }, 5 * MIN).unref();
}
async function checkAccount(acc, auto, retry = false) {
  if (busy.has(acc.id)) return;
  busy.add(acc.id);
  const started = Date.now();
  const prev = acc.status;
  acc.was = prev;
  acc.status = 'checking';
  const asked = askLogin.delete(acc.id); // người dùng bấm Kiểm tra: mất đăng nhập thì đăng nhập lại luôn
  const diagnostics = [];
  const seenGeo = geoOf(acc);
  if (asked || !seenGeo || !seenGeo.cc || Date.now() - seenGeo.at > GEO_TTL) findGeo(acc);
  try {
    await readUsage(acc, auto, { checkOnly: true, manual: asked, diagnostics });
    recovering.delete(acc);
    acc.lastCheck = { at: Date.now(), ms: Date.now() - started, result: 'ok' };
    if (diagnostics.length) acc.lastCheck.diagnostics = diagnostics;
  } catch (e) {
    const disconnected = e.code === 'MUSE_DISCONNECTED';
    const reason = disconnected ? 'Muse đã ngắt kết nối' : acc.status === 'invalid' ? 'Cần đăng nhập'
      : /chưa thấy ô chat/.test(e.message) ? 'Chưa thấy ô chat'
      : e.usageMenu ? e.message : /Timeout|timeout/.test(e.message) ? 'Quá thời gian chờ' : 'Không đọc được hạn mức';
    acc.lastCheck = { at: Date.now(), ms: Date.now() - started, result: 'failed', reason };
    if (diagnostics.length) acc.lastCheck.diagnostics = diagnostics;
    if (disconnected || e.code === 'LOGIN_REQUIRED') return;
    if (acc.status === 'checking') acc.status = prev === 'checking' ? 'new' : prev;
    if (acc.proxy && acc.status !== 'invalid' && !/cookie/i.test(e.message) && (await netFault(acc, e)) === 'proxy') {
      if (acc.block && acc.block.reason === 'proxy') acc.block.until = Date.now() + PROXY_REST;
      restProxy(acc, e);
      acc.lastCheck.reason = 'Lỗi proxy';
      acc.lastError = e.proxy ? e.message : proxyMsg(acc.proxy);
    } else if (e.usageMenu && !retry && !acc.block && acc.enabled) retryUsage(acc);
  }
  finally {
    await dropSession(acc);
    busy.delete(acc.id);
    if (acc.status === 'invalid') recoverLogin([acc], asked);
    saveAcc();
    tick();
  }
}

const working = new Set(); // tài khoản đang chiếm 1 luồng: từ lúc nhận mục tới khi đọc lại hạn mức xong và đóng việc
const runs = new Map(); // id mục -> số lượt chạy hiện tại; khác đi = mục đã có video từ nơi khác, lượt này không còn giữ nó nữa
let runNo = 0;
const jobLog = (job) => (m) => {
  job.nlog = (job.nlog || 0) + 1;
  fs.appendFile(logFile(job.id), `${new Date().toLocaleTimeString('vi-VN')} ${m}\n`, () => {});
};
// Thư mục và tên file cho kết quả của một mục.
function outOf(job) {
  const noPart = job.no ? String(job.no).padStart(3, '0') + (job.copy ? '-' + job.copy : '') + '_' : '';
  const proj = projects.find((p) => p.id === job.projectId) || projects[0];
  return { proj: proj.dir, dir: path.join(OUTPUT, proj.dir), base: `${noPart}${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}_${job.id.slice(0, 6)}` };
}
function finishJob(acc, job, r, proj) {
  free(job);
  Object.assign(job, { status: 'done', error: null, file: path.basename(r.file), size: r.size, dir: proj, accountId: acc.id, accountName: acc.name, finishedAt: Date.now() });
  if (r.review) job.review = { why: r.review, maybe: owed(acc).filter((x) => x.id !== job.id && !x.refused).map((x) => x.prompt) }; else delete job.review;
  acc.done = (acc.done || 0) + 1;
  acc.lastOkAt = Date.now();
  if (job.kind !== 'image') acc.videoAt = [...weekVideos(acc), Date.now()];
  jobLog(job)(`Xong: ${job.file} (${(r.size / 1048576).toFixed(1)} MB)${r.review ? `. Cần xem lại: ${r.review}` : ''}`);
}
// Các prompt cũ mà tài khoản còn nợ video, và cách xử lý khi video của chúng tới (xem generate trong muse.js).
function debtsOf(acc, job) {
  const jobOf = (d) => { const j = jobs.find((x) => x.id === d.id); return j && j.status !== 'done' && !j.stopped && j.prompt.slice(0, 160) === d.prompt ? j : null; };
  const paths = new Map();
  return {
    list: () => owed(acc).map((d) => { const j = !d.code && jobOf(d); return { ...d, sent: j ? buildPrompt(j) : null }; }), // bản cũ chưa có mã: nhận ra bằng nguyên văn tin nhắn
    want: (d) => { const j = jobOf(d); if (!j) return null; const o = outOf(j); paths.set(d.id, o.proj); return { dir: o.dir, base: o.base, mine: j === job }; },
    drop: (d) => { acc.late = (acc.late || []).filter((x) => !sameDebt(x, d)); saveAcc(); },
    told: (codes) => { for (const x of acc.late || []) if (codes.includes(x.code)) x.told = true; saveAcc(); },
    got: (d, r) => {
      const j = jobOf(d);
      if (!j) return fs.unlink(r.file, () => {}); // vừa xong ở nơi khác trong lúc tải
      if (j.at && j.at !== acc.id) release(j);
      const other = j.status === 'running' && accounts.find((a) => a.id === j.accountId);
      if (other) noteLate(other, j, { cancel: true }); // tài khoản kia đang tạo lại: thôi chờ, video của nó tới thì bỏ
      runs.delete(j.id);
      finishJob(acc, j, r, paths.get(d.id));
      jobLog(j)(`Nhận từ video tới trễ ở "${acc.name}"`);
      notifyBatch(j.batch);
      saveJobs();
      saveAcc();
    },
  };
}
async function runJob(acc, job) {
  const back = job.at === acc.id; // prompt đã gửi ở chính tài khoản này: chỉ quay lại chờ, không gửi mới
  const run = ++runNo, own = () => runs.get(job.id) === run;
  runs.set(job.id, run);
  busy.add(acc.id);
  working.add(acc.id);
  if (!back) {
    free(job);
    job.startedAt = Date.now();
    job.attempts = (job.attempts || 0) + 1;
    if (job.kind !== 'image') job.code = newCode((c) => jobs.some((j) => j.code === c) || accounts.some((a) => (a.late || []).some((d) => d.code === c)));
  }
  delete job.at;
  for (const k of ['wait', 'review', 'ending']) delete job[k];
  Object.assign(job, { status: 'running', accountId: acc.id, accountName: acc.name, finishedAt: null, error: null, stopReq: false, skipReq: false, stopped: false });
  const log = jobLog(job), code = job.code;
  saveJobs();
  let requeue = false, held = false, autoReset = false;
  try {
    const s = getSession(acc);
    log(back ? `Quay lại tài khoản "${acc.name}" để chờ tiếp` : `Tài khoản "${acc.name}" nhận job (lần ${job.attempts})`);
    // Kiểm tra hạn mức trước khi chạy nếu số liệu đã cũ.
    if (!back && (!acc.usage || Date.now() - acc.usage.checkedAt > USAGE_TTL)) {
      log('Kiểm tra hạn mức tài khoản…');
      await readUsage(acc, true).catch((e) => { if (e.code === 'MUSE_DISCONNECTED' || e.code === 'LOGIN_REQUIRED' || /cookie/i.test(e.message)) throw e; });
      if (acc.usage) log(`Hạn mức: đã dùng ${acc.usage.planUsed}%`);
    }
    if (job.stopReq) throw Object.assign(new Error('Đã dừng'), { halt: 'stop' });
    if (!back && (acc.status === 'exhausted' || acc.block)) {
      log(`Tài khoản "${acc.name}" đã chạm hạn mức tuần → chuyển sang tài khoản khác`);
      requeue = true;
      return;
    }
    const to = outOf(job), before = acc.usage;
    const r = await s.generate({
      kind: job.kind || 'video',
      me: { code, sent: buildPrompt(job), prompt: job.prompt },
      resume: back,
      images: (job.images || []).map((i) => path.join(UPLOADS, i.file)),
      outDir: to.dir,
      fileBase: to.base,
      askMs: settings.timeoutMin * MIN,
      restMs: settings.busyRestMin * MIN,
      busyRetry: settings.busyRetry,
      log,
      halt: () => (stopping ? 'quit' : !own() ? 'taken' : job.stopReq ? 'stop' : job.skipReq ? 'skip' : null),
      debt: debtsOf(acc, job),
      onEnter: () => { if (own()) { job.sentAt = Date.now(); saveJobs(); } },
      onUnsent: () => { if (own()) { delete job.sentAt; saveJobs(); } },
      onSent: () => { recovering.delete(acc); if (own() && !job.sentAt) job.sentAt = Date.now(); if (acc.warn) { delete acc.warn; saveAcc(); } }, // gửi được rồi: lỗi trước đó đã qua
      onWait: (w) => { if (own()) job.wait = w; },
      onSteady: () => { if (own()) delete job.slips; },
    });
    if (!own()) { fs.unlink(r.file, () => {}); return; } // đã có video từ tài khoản khác: bỏ bản vừa tải
    if (r.old && job.sentAt) noteLate(acc, job, { cancel: true }); // nhận được video của lần gửi trước, lần gửi này không cần nữa
    finishJob(acc, job, r, to.proj);
    runs.delete(job.id);
    recovering.delete(acc);
    if (!acc.block || !isWeekBlock(acc.block)) { delete acc.block; acc.status = 'ok'; }
    acc.lastError = null;
    acc.strikes = 0;
    acc.strikeJobs = [];
    delete acc.warn;
    // Cập nhật hạn mức sau mỗi video.
    await readUsage(acc, true).then(() => { if (!back && !r.old) addCost(job, before, acc.usage); if (acc.block && acc.block.reason === 'quota') noteLimit(acc, false); }).catch(() => {});
  } catch (e) {
    const msg = e.message.split('\n')[0];
    if (e.code === 'MUSE_DISCONNECTED') markDisconnected(acc, e);
    if (!own()) { // đã có video từ tài khoản khác
      if (e.told) debtsOf(acc, job).told([code]);
      await dropSession(acc);
      return;
    }
    job.ending = msg; // thẻ thôi đếm giờ ngay, kể cả khi bên dưới còn phải dò mạng
    if (stopping) {
      if (job.sentAt) held = true; else requeue = true; // đang tắt tool nên trình duyệt bị đóng: không phải lỗi, lần mở sau chạy tiếp
    } else if (job.stopReq) {
      // Người dùng bấm Dừng: không thử lại, không đổi trạng thái tài khoản.
      log('Đã dừng theo yêu cầu');
      job.status = 'error';
      job.error = 'Đã dừng';
      job.stopped = true;
      if (noteLate(acc, job, { cancel: true, told: !!e.told }) && !acc.block) { restBusy(acc, { busyLate: true }); log(`"${acc.name}" nghỉ ${settings.busyRestMin} phút`); }
      await dropSession(acc);
    } else if (job.skipReq) {
      log(`Bỏ qua theo yêu cầu → prompt chuyển cho tài khoản khác, "${acc.name}" nghỉ ${settings.busyRestMin} phút`);
      requeue = true;
      job.busyAt = acc.id;
      noteLate(acc, job, { cancel: true, told: !!e.told });
      if (!acc.block) restBusy(acc, { busyLate: true });
      await dropSession(acc);
    } else if (e.code === 'MUSE_DISCONNECTED' || e.code === 'LOGIN_REQUIRED' || /Mất đăng nhập Muse, cookie đã hết hạn/i.test(e.message)) {
      if (e.code !== 'MUSE_DISCONNECTED') { acc.status = 'invalid'; acc.lastError = msg; }
      held = !!job.sentAt;
      requeue = !held;
      log(msg + (held ? ' Giữ prompt đã gửi, bấm Bỏ qua để chuyển tài khoản.' : ' Chuyển prompt chưa gửi sang tài khoản khác.'));
      await dropSession(acc);
    } else if (job.sentAt && !replyKind(e.message)) {
      // Đã gửi mà tool không chờ tiếp được: giữ nguyên ở tài khoản này rồi quay lại, không giao cho ai khác để khỏi tạo trùng.
      held = true;
      log(`Lỗi khi đang chờ: ${msg} → prompt vẫn ở lại "${acc.name}"`);
      const nf = isDiskFault(e.message) ? null : await netFault(acc, e);
      if (isDiskFault(e.message)) holdQueue(`Không ghi được file vào ổ đĩa (${(/\bE[A-Z]+\b/.exec(e.message) || [''])[0]}). Kiểm tra ổ đĩa rồi bấm Chạy tiếp`);
      else if (nf === 'proxy') restProxy(acc, e);
      else if (nf === 'net') holdQueue(OFFLINE_MSG);
      else if (/cookie/i.test(e.message)) { acc.status = 'invalid'; acc.lastError = e.message; warnAcc(acc, e.message, job); }
      else if ((job.slips = (job.slips || 0) + 1) > 1) { // mở lại ngay 1 lần, vẫn lỗi thì nghỉ rồi mới thử tiếp
        acc.lastError = e.message;
        warnAcc(acc, e.message, job);
        if (!acc.block) restBusy(acc, { fault: true });
      }
      await dropSession(acc);
    } else {
    log(`Lỗi: ${e.message}`);
    // Muse từ chối nhưng có khi vẫn để dành prompt rồi tự tạo sau: lần dùng tới sẽ nhắn huỷ.
    if (job.sentAt && replyKind(e.message) !== 'content') noteLate(acc, job, { cancel: true, refused: true });
    if (blockReason(e.message)) {
      // Lỗi do tài khoản (bị giới hạn / không hỗ trợ vùng) → khoá tài khoản, mục này chuyển cho tài khoản khác.
      const reason = blockReason(e.message);
      if (reason === 'limit') await readUsage(acc, true).catch(() => {}); // lấy ngày đặt lại mới nhất
      acc.block = { reason, at: Date.now(), msg: e.message };
      if (isWeekLimit(acc.block)) {
        Object.assign(acc.block, weekWait(acc));
        if (Date.now() - (acc.resetSeenAt || 0) >= RESET_LATE) noteLimit(acc, true);
        if (Date.now() - (acc.resetSeenAt || 0) < RESET_LATE) Object.assign(acc.block, { retry: true, since: undefined, until: Date.now() + RESET_CHECK }); // vừa reset mà vẫn từ chối
      }
      acc.status = 'limited';
      acc.lastError = e.message;
      log(`Tài khoản "${acc.name}" ${reason === 'region' ? 'không được hỗ trợ ở vùng/quốc gia này' : isWeekLimit(acc.block) ? 'đã hết giới hạn tạo video hàng tuần' : 'bị giới hạn lượt tạo'} → khoá tài khoản${reason === 'region' ? '' : isWeekLimit(acc.block) ? ` tới ${new Date(acc.block.until).toLocaleString('vi-VN')}` : ' 24 tiếng'}, chuyển sang tài khoản khác`);
      requeue = true;
      if (reason === 'region') {
        autoReset = canAutoReset(acc);
        const due = autoReset && lateUntil(acc);
        if (due) { acc.resetDue = due; autoReset = false; } // đặt lại sẽ xoá mất video còn tạo dở
        log(due ? `"${acc.name}" còn video tạo dở, tới ${new Date(due).toLocaleTimeString('vi-VN')} mới tự đặt lại Muse` : autoReset ? `Tự đặt lại Muse của "${acc.name}" để thử lại` : `"${acc.name}" vừa đặt lại mà vẫn lỗi vùng → giữ khoá`);
      }
      await dropSession(acc); // tài khoản bị khoá thì đóng trình duyệt, không để chạy ngầm
    } else {
      const nf = isDiskFault(e.message) || isJobFault(e.message) || replyKind(e.message) ? null : await netFault(acc, e);
      if (acc.status === 'exhausted' || acc.block) {
        log(`Tài khoản "${acc.name}" đã chạm hạn mức tuần → chuyển sang tài khoản khác`);
        requeue = true;
      } else if (isDiskFault(e.message)) {
        requeue = true;
        log('Không ghi được file → tạm dừng hàng chờ, mục này quay lại hàng chờ');
        holdQueue(`Không ghi được file vào ổ đĩa (${(/\bE[A-Z]+\b/.exec(e.message) || [''])[0]}). Kiểm tra ổ đĩa rồi bấm Chạy tiếp`);
        await dropSession(acc);
      } else if (nf === 'proxy') {
        requeue = true; // chỉ proxy của tài khoản này chết: không tính lỗi, hàng chờ vẫn chạy
        log(`${proxyMsg(acc.proxy)} → prompt chuyển cho tài khoản khác, "${acc.name}" tạm nghỉ`);
        restProxy(acc, e);
        await dropSession(acc);
      } else if (nf === 'net') {
        requeue = true; // mất mạng / Muse trục trặc: không phải lỗi của tài khoản hay prompt
        log('Không vào được muse.ai → tạm dừng hàng chờ, không tính lỗi');
        holdQueue(OFFLINE_MSG);
        await dropSession(acc);
      } else if (isJobFault(e.message)) {
        job.status = 'error';
        job.error = e.message;
        await dropSession(acc); // trang có thể đang ở trạng thái lạ, mở lại cho lần sau
      } else {
        // Lỗi không rõ nguyên nhân, Muse chưa nhận prompt hoặc đã từ chối: mục này xuống cuối hàng chờ, để tài khoản khác làm.
        // Tài khoản lỗi 3 prompt liên tiếp thì khoá.
        job.tried = [...new Set([...(job.tried || []), acc.id])];
        job.back = Date.now();
        job.lastErr = e.message;
        acc.strikeJobs = [...new Set([...(acc.strikeJobs || []), job.id])];
        acc.strikes = acc.strikeJobs.length;
        acc.lastError = e.message;
        warnAcc(acc, e.message, job);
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
        if (!replyKind(e.message) && !acc.block) { // trang Muse của tài khoản này đang lỗi: không nhận ngay prompt khác
          restBusy(acc, { fault: true });
          log(`"${acc.name}" nghỉ ${settings.busyRestMin} phút`);
        }
        await dropSession(acc);
      }
    }
    }
  } finally {
    if (own() || job.status === 'done') for (const k of ['stopReq', 'skipReq', 'wait', 'ending']) delete job[k];
    if (own()) {
      if (held) Object.assign(job, { status: 'queued', at: acc.id }); // giữ sentAt, code, tên tài khoản
      else {
        free(job);
        if (requeue) Object.assign(job, { status: 'queued', accountId: null, accountName: null });
      }
      job.finishedAt = job.status === 'queued' ? null : Date.now();
      runs.delete(job.id);
      if (job.status !== 'queued') notifyBatch(job.batch);
    } else if (job.status === 'done' && job.accountId === acc.id) notifyBatch(job.batch);
    if (acc.status === 'exhausted' || acc.block) await dropSession(acc); // không chạy tiếp thì đóng trang cho nhẹ máy
    busy.delete(acc.id);
    working.delete(acc.id);
    if (autoReset) queueReset([acc]);
    saveJobs();
    recoverLogin([acc]);
    saveAcc();
    sessions.get(acc.id)?.keepCookies?.(); // trang có thể còn mở để làm mục tiếp
    // Có mục tiếp thì chạy luôn trên trang đang mở; không thì đóng trang, không để trang rảnh chiếm máy.
    setImmediate(() => { tick(); if (!busy.has(acc.id)) dropSession(acc).catch(() => {}); });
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

// Tới giờ thì tự mở lại, kể cả khi hàng chờ đang tạm dừng hoặc cookie đã hỏng; mở xong kiểm tra ngay cho số liệu mới.
function reopen() {
  const now = Date.now();
  pumpDue();
  const due = accounts.filter((a) => !a.checkpoint && a.block && blockUntil(a.block) && now > blockUntil(a.block) && !busy.has(a.id));
  if (!due.length) return;
  const probe = [], open = [];
  for (const a of due) {
    const b = a.block;
    if (a.status === 'invalid' || a.status === 'login') { delete a.block; clearStrikes(a); }
    else if (b.reason === 'proxy' && a.enabled && a.proxy) { // dò trước, vào được mới bật
      b.until = now + PROXY_REST;
      reach(a.proxy).then((ok) => { if (!ok || a.block !== b || busy.has(a.id)) return; unblockKeepLate(a); saveAcc(); if (!a.block) queueCheck([a]); tick(); });
    }
    else if (isWeekBlock(b) && !b.retry && a.enabled) { b.since = b.since || blockUntil(b); b.until = now + RESET_CHECK; probe.push(a); } // kiểm tra trước, bật sau
    else { const once = a.autoResetAt; unblock(a, b.reason === 'busy'); if (once) a.autoResetAt = once; // hết giờ nghỉ không phải là đã chạy tốt: giữ dấu để không tự đặt lại lần hai
      if (a.enabled) open.push(a); }
  }
  saveAcc();
  queueCheck(open);
  if (probe.length) isOnline().then((ok) => {
    if (ok) return queueCheck(probe.filter((a) => a.block));
    probe.forEach((a) => { if (a.block) a.block.until = Date.now() + 60000; }); // mất mạng: có mạng lại thì kiểm tra ngay, không chờ 1 tiếng
  });
}
// Tài khoản quay lại chờ tiếp mục nó đang giữ được chưa. Nghỉ vì hết hạn mức thì vẫn quay lại lấy video được.
const canResume = (a) => a.enabled && !a.checkpoint && !busy.has(a.id) && !resetting.has(a.id) && !['invalid', 'login', 'checking'].includes(a.status) && !(a.block && ['proxy', 'error', 'busy'].includes(a.block.reason));
function usable(a) {
  if (!a.enabled || holders.has(a.id) || a.checkpoint || busy.has(a.id) || resetting.has(a.id) || a.status === 'invalid' || a.status === 'login') return false;
  if (a.block) return false; // tới giờ thì reopen() mở lại
  if (a.status === 'exhausted') {
    // Thử kiểm tra lại định kỳ, có thể hạn mức đã được đặt lại.
    if (Date.now() - Math.max(a.usage?.checkedAt || 0, a.recheckAt || 0) > (resetTime(a.usage) && resetTime(a.usage) <= Date.now() ? RESET_CHECK : EXHAUSTED_RECHECK)) {
      a.recheckAt = Date.now();
      queueCheck([a]); // xếp hàng, không mở cùng lúc hàng loạt
    }
    return false;
  }
  return true;
}

// Thứ tự hàng chờ: mục từng lỗi không rõ nguyên nhân nằm cuối, lỗi sau thì xếp sau.
const queueOrder = () => jobs.filter((j) => j.status === 'queued').sort((a, b) => (a.back || 0) - (b.back || 0));

// Mỗi tài khoản chạy 1 job một lúc; nhiều tài khoản chạy song song.
function tick() {
  if (!stopping) pool.applyNext();
  if (stopping || settings.paused) return; // tạm dừng hàng chờ: không nhận mục mới, mục đang chạy vẫn chạy tiếp
  // Số luồng tối đa (0 = không giới hạn): chỉ dùng chừng ấy tài khoản cùng lúc, tài khoản nào bị khoá thì lấy tài khoản kế tiếp.
  const max = settings.maxThreads || 0;
  let running = working.size;
  let queue = queueOrder();
  holders = new Set(queue.map((j) => j.at).filter(Boolean));
  if (!queue.length) return;
  const full = diskFault();
  if (full) return holdQueue(full);
  // Trước hết quay lại các prompt đã gửi mà chưa có kết quả.
  for (const j of queue.filter((x) => x.at)) {
    const a = accounts.find((x) => x.id === j.at);
    if (!a) { free(j).accountId = j.accountName = null; continue; } // tài khoản đã bị xoá
    if (!canResume(a) || (max && running >= max)) continue;
    runJob(a, j);
    running++;
  }
  queue = queue.filter((j) => j.status === 'queued' && !j.at);
  let live = 0;
  if (!queue.length || (max && running >= max)) return;
  // Tính cả luồng từ trước và mục vừa quay lại. Mạng máy dùng chung khoá rỗng.
  const groups = new Map();
  for (const [rank, acc] of [...accounts].sort(byReset).entries()) {
    const key = pool.keyOf(acc.proxy);
    if (!groups.has(key)) groups.set(key, { load: 0, pending: [], index: 0 });
    const group = groups.get(key);
    if (working.has(acc.id)) group.load++;
    else if (!busy.has(acc.id)) group.pending.push({ acc, rank });
  }
  while (queue.length && (!max || running < max)) {
    let best;
    for (const group of groups.values()) {
      const head = group.pending[group.index];
      if (!head) continue;
      if (!best || group.load < best.load ||
          (group.load === best.load && head.rank < best.pending[best.index].rank)) best = group;
    }
    if (!best) break;
    const { acc } = best.pending[best.index++];
    if (!usable(acc)) continue;
    live++;
    const can = queue.filter((j) => !(j.tried || []).includes(acc.id)); // không giao lại mục đã lỗi ở chính tài khoản này
    // Vừa quá tải ở đây thì để tài khoản khác đang rảnh làm; không còn ai rảnh mới làm lại ở tài khoản này.
    const job = can.find((j) => j.busyAt !== acc.id || !accounts.some((o) => o !== acc && !(j.tried || []).includes(o.id) && usable(o)));
    if (!job) continue;
    queue = queue.filter((j) => j !== job);
    runJob(acc, job);
    best.load++;
    running++;
  }
  // Không còn gì đang chạy mà mọi tài khoản dùng được đều đã thử các mục còn lại → báo lỗi.
  // Không còn tài khoản nào dùng được thì để mục nằm chờ.
  if (running || busy.size || resetting.size || holders.size || !live || accounts.some((a) => a.enabled && a.status === 'login')) return;
  const resting = accounts.filter((a) => a.enabled && a.block && a.block.reason === 'busy').map((a) => a.id);
  queue = queue.filter((j) => (j.tried || []).length && !resting.some((id) => !j.tried.includes(id))); // còn tài khoản đang nghỉ ít phút mà chưa thử thì chờ
  for (const j of queue) {
    j.status = 'error';
    j.error = `Đã thử ở ${j.tried.length} tài khoản đều lỗi. Lỗi cuối: ${j.lastErr}`;
    j.finishedAt = Date.now();
  }
  new Set(queue.map((j) => j.batch)).forEach(notifyBatch);
  saveJobs();
}
setInterval(() => { reopen(); tick(); }, 60000);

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
const FILTERS = { all: null, active: ['queued', 'running'], done: ['done'], error: ['error'], review: null };
const isReview = (j) => j.status === 'done' && !!j.review; // video có thể của prompt khác, chờ người dùng xem lại
const isLive = (j) => j.status === 'running' || j.status === 'queued';
const matchFilter = (f, j) => f === 'review' ? isReview(j) : !FILTERS[f] || FILTERS[f].includes(j.status);
function buildView(pid, kind, filter, limit, qpos) {
  const counts = { all: 0, active: 0, done: 0, error: 0, review: 0 };
  const groups = new Map(); // batch -> { all: [...] , vis: [...] }
  for (const j of jobs) {
    if (j.projectId !== pid || (j.kind || 'video') !== kind) continue;
    counts.all++;
    if (isReview(j)) counts.review++;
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
  const stats = { running: 0, queued: 0, error: 0, active: { video: 0, image: 0 }, need: {} };
  const pc = new Map(projects.map((p) => [p.id, { video: { done: 0, live: false }, image: { done: 0, live: false } }]));
  for (const j of jobs) {
    const k = j.kind || 'video', c = pc.get(j.projectId);
    if (j.status === 'queued') stats.queued++;
    else if (j.status === 'running') stats.running++;
    else if (j.status === 'error') stats.error++;
    if (isLive(j)) { stats.need[costKey(j)] = (stats.need[costKey(j)] || 0) + 1; stats.active[k]++; if (c) c[k].live = true; }
    else if (j.status === 'done' && c) c[k].done++;
  }
  const pid = projects.some((p) => p.id === q.project) ? q.project : projects[projects.length - 1].id;
  const lim = (v) => Math.max(1, Math.min(5000, parseInt(v) || 60));
  const flt = (v) => (v in FILTERS ? v : 'all');
  res.json({
    checks: { total: checkTotal, running: checking, waiting: checkQueue.length, skipped: checkSkipped },
    accounts: accounts.map(publicAcc), proxies: pool.view(), projects: projects.map((p) => ({ ...p, counts: pc.get(p.id) })), project: pid,
    stats, settings, costs: costTable(), limitSeen: limitSeen(), limitStats: limitStats(), dataNote: loadedAcc.note, hold: holdMsg(), history, platform: process.platform, update, disk: diskInfo(), autoLogin: autoLoginOn, login: loginCtl ? loginCtl.loginState() : null, windows: listWindows(),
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
  let proxy;
  try { proxy = pool.resolve(req.body?.proxy); } catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    if (!parseCookies(cookie).length) throw new Error('Không đọc được cookie nào');
  } catch (e) {
    return res.status(400).json({ error: 'Cookie sai định dạng: ' + e.message });
  }
  const acc = { id: crypto.randomUUID(), name: name || `Tài khoản ${accounts.length + 1}`, group: (group || '').trim(), cookie, proxy, enabled: true, status: 'new', done: 0 };
  accounts.push(acc);
  saveAcc();
  checkAccount(acc); // kiểm tra ngay cookie + hạn mức
  res.json(publicAcc(acc));
});

// Đăng nhập trên tool: mở cửa sổ muse.ai, người dùng tự đăng nhập, tool lấy cookie.
// Body: { id? (đăng nhập lại tài khoản có sẵn), name? (tên cho tài khoản mới) }
let loginBusy = false;
const who = (acc) => ({ id: acc.id, no: accounts.indexOf(acc) + 1, name: acc.email || acc.name }); // tên gắn lên cửa sổ
app.post('/api/windows/:key/show', async (req, res) => {
  const ok = await showWindow(req.params.key).catch(() => false);
  ok ? res.json({ ok }) : res.status(404).json({ error: 'Cửa sổ này đã đóng' });
});
app.post('/api/accounts/login', async (req, res) => {
  if (loginBusy) return res.status(409).json({ error: 'Đang có 1 cửa sổ đăng nhập mở rồi' });
  const { id, name, group } = req.body || {};
  const acc = id ? accounts.find((a) => a.id === id) : null;
  if (id && !acc) return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
  if (acc && busy.has(acc.id)) return res.status(409).json({ error: 'Tài khoản đang bận, thử lại sau' });
  let proxy = req.body?.proxy;
  try { if (!acc || proxy !== undefined) proxy = pool.resolve(proxy, acc); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (acc && proxy !== undefined && !setProxy(acc, proxy, false)) return res.status(409).json({ error: 'Tài khoản đang bận, thử lại sau' });
  loginBusy = true;
  try {
    const cookie = await loginInteractive({ who: acc ? who(acc) : { name: `Tài khoản mới${name && name.trim() ? ': ' + name.trim() : ''}` }, proxy: acc ? acc.proxy : proxy });
    if (acc) {
      if (name && name.trim()) acc.name = name.trim();
      if (group !== undefined) acc.group = String(group).trim();
      acc.cookie = cookie; acc.status = 'new'; acc.lastError = null; acc.usage = null; clearStrikes(acc); leaveCheckpoint(acc);
      await dropSession(acc);
      saveAcc(); checkAccount(acc); tick();
      return res.json(publicAcc(acc));
    }
    const a = { id: crypto.randomUUID(), name: (name && name.trim()) || `Tài khoản ${accounts.length + 1}`, group: (group || '').trim(), cookie, proxy, enabled: true, status: 'new', done: 0 };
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
    loginCtl = al.install(app, { getAccounts: () => accounts, who, saveAcc, busy, tick, dropSession, checkAccount: (a) => { queueCheck([a]); tick(); }, clearStrikes, setCheckpoint, leaveCheckpoint, setProxy, pool, netFault, getParallel: () => settings.loginParallel });
    autoLoginOn = true;
  }
} catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND') console.error('Không nạp được autologin.js:', e.message);
}

app.patch('/api/accounts/:id', async (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  const { name, cookie, enabled, group, email, password, otpUrl, proxy } = req.body || {};
  if (proxy !== undefined) {
    try { if (!setProxy(acc, proxy, !cookie)) return res.status(409).json({ error: 'Tài khoản đang bận, chưa đổi được proxy. Thử lại sau' }); } catch (e) { return res.status(400).json({ error: e.message }); }
  }
  if (name !== undefined && name.trim()) acc.name = name.trim();
  if (email !== undefined) acc.email = String(email).trim();
  if (password !== undefined) acc.password = String(password);
  if (otpUrl !== undefined) acc.otpUrl = String(otpUrl).trim();
  if (group !== undefined) acc.group = String(group).trim();
  if (enabled !== undefined) { if (enabled) turnOn(acc); else acc.enabled = false; }
  if (cookie) {
    if (busy.has(acc.id)) return res.status(409).json({ error: 'Tài khoản đang bận, thử lại sau' });
    try { parseCookies(cookie); } catch (e) { return res.status(400).json({ error: e.message }); }
    acc.cookie = cookie;
    acc.status = 'new';
    acc.lastError = null;
    acc.usage = null;
    clearStrikes(acc);
    leaveCheckpoint(acc);
    await dropSession(acc);
    checkAccount(acc);
  }
  saveAcc();
  tick();
  res.json(publicAcc(acc));
});

// Thông tin bị che trong danh sách (mật khẩu, link OTP, cookie, proxy): chỉ trả về từng mục khi người dùng bấm hiện, chép hoặc sửa.
const SECRETS = ['password', 'otpUrl', 'cookie', 'proxy'];
app.get('/api/accounts/:id/secret/:field', (req, res) => {
  // Chỉ nhận khi mở bằng địa chỉ của máy này, để trang web lạ không mượn tên miền của nó mà đọc được.
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return res.status(403).json({ error: 'Không được phép' });
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc || !SECRETS.includes(req.params.field)) return res.status(404).json({ error: 'Không tìm thấy' });
  res.set('Cache-Control', 'no-store').json({ value: acc[req.params.field] || '' });
});
pool.install(app);
// Gán proxy hàng loạt theo số thứ tự tài khoản, mỗi dòng một proxy. Body: { ids, text }. text trống = bỏ proxy.
// Body { ids, mode: 'pool' }: tự chia từ kho cho tài khoản chưa có proxy hoặc proxy đang chết; proxy còn tốt thì giữ nguyên.
app.post('/api/accounts/proxy-bulk', (req, res) => {
  const { ids, text = '', mode } = req.body || {};
  const want = new Set(ids || []), list = accounts.filter((a) => want.has(a.id));
  if (mode === 'pool') {
    const need = list.filter((a) => !a.nextProxy && (!a.proxy || pool.isDead(a.proxy))), free = need.filter((a) => !busy.has(a.id) && !resetting.has(a.id));
    const { out } = pool.assign(free.length), got = free.filter((a, i) => out[i] && setProxy(a, out[i]));
    saveAcc();
    tick();
    return res.json({ count: got.length, kept: list.length - need.length, skipped: need.filter((a) => !free.includes(a)).map((a) => a.name), left: out.filter((x) => !x).length, extra: 0 });
  }
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Một dòng sai là không gán gì cả, để các dòng sau không bị lệch sang tài khoản khác.
  for (let i = 0; i < lines.length; i++) { try { parseProxy(lines[i]); } catch (e) { return res.status(400).json({ error: `Dòng ${i + 1}: ${e.message}` }); } }
  const todo = lines.length ? list.slice(0, lines.length) : list;
  const skipped = todo.filter((a, i) => !setProxy(a, lines[i] || '')).map((a) => a.name);
  saveAcc();
  tick();
  res.json({ count: todo.length - skipped.length, skipped, left: list.length - todo.length, extra: Math.max(0, lines.length - list.length) });
});

const CP_MSG = 'Tài khoản đang bị checkpoint. Xác minh xong thì bấm “Đã xác minh, dùng lại”';
app.post('/api/accounts/:id/check', (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  if (busy.has(acc.id) || acc.status === 'login') return res.status(409).json({ error: 'Tài khoản đang bận' });
  if (acc.checkpoint) return res.status(409).json({ error: CP_MSG });
  res.json(smartCheck([acc]));
});

// Mở trình duyệt của tài khoản (cửa sổ riêng, đã đăng nhập). Đóng cửa sổ → lưu cookie mới.
const browserOpen = new Set(); // accountId đang mở cửa sổ
app.post('/api/accounts/:id/browser', (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  if (browserOpen.has(acc.id)) return res.status(409).json({ error: 'Cửa sổ của tài khoản này đang mở rồi' });
  browserOpen.add(acc.id);
  res.json({ ok: true });
  openAccountBrowser(acc.cookie, who(acc), acc.proxy)
    .then((cookie) => {
      if (cookie && accounts.includes(acc)) { acc.cookie = cookie; saveAcc(); }
    })
    .catch((e) => console.error('Mở trình duyệt lỗi:', e.message))
    .finally(() => browserOpen.delete(acc.id));
});

// Bỏ khoá tài khoản bị giới hạn / không hỗ trợ vùng (người dùng tự mở lại).
// Người dùng đã xem cảnh báo.
app.post('/api/accounts/warn-seen', (req, res) => { accounts.forEach((a) => { delete a.warn; }); saveAcc(); res.json({ ok: true }); });

app.post('/api/accounts/:id/unblock', (req, res) => {
  const acc = accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).end();
  if (acc.checkpoint) return res.status(409).json({ error: CP_MSG });
  unblock(acc);
  saveAcc();
  tick();
  res.json(publicAcc(acc));
});

// Bật/tắt cả nhóm. Body: { group, enabled }. group '' = các tài khoản chưa xếp nhóm.
app.post('/api/accounts/group', (req, res) => {
  const { group = '', enabled } = req.body || {};
  const g = String(group).trim();
  const list = accounts.filter((a) => (a.group || '') === g && !a.checkpoint);
  list.forEach((a) => { a.enabled = !!enabled; });
  saveAcc();
  tick();
  res.json({ ok: true, count: list.length });
});

const CHECK_PARALLEL_BUSY = 2; // đang tạo video/ảnh: nhường máy cho việc chính
// Số trang kiểm tra được mở lúc này, trừ phần đang dùng để đặt lại Muse. Luôn còn ít nhất 1 để tài khoản chờ reset vẫn được mở lại.
const checkSlots = () => Math.max(1, Math.min(settings.checkParallel, working.size ? CHECK_PARALLEL_BUSY : Infinity) - [...resetting.values()].filter((v) => v === 'run').length);
// Kiểm tra nhiều tài khoản: xếp hàng, mỗi lúc chỉ mở vài trang chứ không mở tất cả.
const checkQueue = [];
let checking = 0, checkTotal = 0, checkSkipped = 0;
function pumpCheck() {
  while (!stopping && checking < checkSlots() && checkQueue.length) {
    const a = checkQueue.shift();
    const failed = usageRetries.get(a);
    usageRetries.delete(a);
    const retry = !!failed && !askLogin.has(a.id);
    if (retry && !retryAllowed(a, failed)) { checkSkipped++; continue; }
    if (!accounts.includes(a) || a.checkpoint || busy.has(a.id) || a.status === 'login') { checkSkipped++; askLogin.delete(a.id); continue; }
    checking++;
    checkAccount(a, retry, retry).finally(() => { checking--; pumpCheck(); });
  }
}
setTimeout(reopen, 1500); // vừa mở tool
function queueCheck(list) {
  const add = list.filter((a) => !a.checkpoint && !busy.has(a.id) && a.status !== 'login');
  const fresh = add.filter((a) => !checkQueue.includes(a));
  if (!checking && !checkQueue.length) { checkTotal = 0; checkSkipped = 0; }
  checkTotal += fresh.length;
  checkQueue.push(...fresh);
  pumpCheck();
  return fresh.length;
}
// Nút Kiểm tra: còn đăng nhập thì đọc hạn mức; mất đăng nhập mà có lưu mật khẩu / link OTP thì tự đăng nhập rồi đọc hạn mức.
// manual = tên các tài khoản phải tự đăng nhập bằng tay.
function smartCheck(list) {
  list = list.filter((a) => !a.checkpoint);
  const free = list.filter((a) => !busy.has(a.id) && a.status !== 'login');
  const lost = free.filter((a) => a.status === 'invalid'), read = free.filter((a) => a.status !== 'invalid');
  const login = lost.filter((a) => loginCtl && loginCtl.canLogin(a));
  read.forEach((a) => askLogin.add(a.id));
  const count = queueCheck(read);
  if (login.length) loginCtl.startLogin(login);
  return { count, login: login.length, manual: lost.filter((a) => !login.includes(a)).map((a) => a.name), skipped: list.length - free.length + read.length - count };
}
app.post('/api/accounts/reset-cancel', (req, res) => res.json({ count: cancelResets((req.body || {}).ids) }));
app.post('/api/accounts/check-all', (req, res) => {
  const list = accounts.filter((a) => a.enabled);
  res.json({ ...smartCheck(list), off: accounts.filter((a) => !a.enabled && !a.checkpoint).length });
});

// Thao tác với nhiều tài khoản đã chọn. Body: { ids, action: check | unblock | reset | enable | disable | group, group? }
app.post('/api/accounts/bulk-act', (req, res) => {
  const { ids, action, group = '' } = req.body || {};
  const want = new Set(ids || []);
  const list = accounts.filter((a) => want.has(a.id));
  const manual = [];
  let n = list.length;
  if (action === 'check' && req.body.checkOnly === true) {
    // Chỉ chẩn đoán, không yêu cầu đăng nhập lại hay mở khoá lỗi cũ.
    const count = queueCheck(list.filter((a) => a.enabled && !a.checkpoint && a.status !== 'invalid' &&
      !askLogin.has(a.id) && !checkQueue.includes(a) && !resetting.has(a.id)));
    return res.json({ count, skipped: list.length - count });
  }
  if (action === 'check') return res.json(smartCheck(list));
  else if (action === 'verified') { // người dùng đã tự xác minh: đăng nhập lại, được thì mới ra khỏi tab Checkpoint
    const cp = list.filter((a) => a.checkpoint && !a.museDisconnected && !busy.has(a.id) && a.status !== 'login'), login = cp.filter((a) => loginCtl && loginCtl.hasLogin(a));
    if (login.length) loginCtl.startLogin(login);
    return res.json({ count: login.length, skipped: list.length - cp.length, manual: cp.filter((a) => !login.includes(a)).map((a) => a.name) });
  }
  else if (action === 'unblock') { const b = list.filter((a) => a.block && !a.checkpoint && !busy.has(a.id) && a.status !== 'login'); b.forEach((a) => unblock(a)); n = b.length; }
  else if (action === 'reset') n = queueReset(list.filter((a) => !busy.has(a.id)), true);
  else if (action === 'enable') { const go = list.filter((a) => !a.checkpoint); n = go.length; go.forEach((a) => { const r = turnOn(a); if (r) manual.push(...r.manual); }); }
  else if (action === 'disable') list.forEach((a) => { a.enabled = false; });
  else if (action === 'group') list.forEach((a) => { a.group = String(group).trim(); });
  else return res.status(400).json({ error: 'Thao tác không hợp lệ' });
  saveAcc();
  tick();
  res.json({ count: n, skipped: list.length - n, manual });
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

const resetJob = (j) => (j.at && release(j), free(j), dropLog(j.id), Object.assign(j, { status: 'queued', error: null, stopped: false, stopReq: false, nlog: 0, attempts: 0, tried: [], busyAt: null, back: 0, lastErr: null, accountId: null, accountName: null, finishedAt: null }));

// Dừng / bỏ qua một mục đang chạy. Chưa gửi thì đóng trang để ngắt ngay; đã gửi thì để generate() nhắn Muse huỷ trước,
// quá 40 giây mà chưa xong (trang treo) thì đóng trang luôn.
async function haltJob(j) {
  const acc = accounts.find((a) => a.id === j.accountId), run = runs.get(j.id);
  if (!acc) return;
  if (!j.sentAt) return dropSession(acc);
  setTimeout(() => { if (runs.get(j.id) === run && run) dropSession(acc).catch(() => {}); }, 40000);
}
app.post('/api/jobs/:id/stop', async (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (!j || j.status !== 'running') return res.status(400).json({ error: 'Mục này không còn đang chạy' });
  j.stopReq = true;
  j.ending = 'Đang dừng';
  await haltJob(j);
  res.json({ ok: true });
});
// Bỏ qua lượt đã gửi: prompt chuyển cho tài khoản khác. Dùng được cả khi mục đang được giữ chờ tài khoản vào lại.
app.post('/api/jobs/:id/skip', async (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (j && j.status === 'queued' && j.at) {
    jobLog(j)('Bỏ qua theo yêu cầu → prompt chuyển cho tài khoản khác');
    release(j);
    saveJobs();
    setImmediate(tick);
    return res.json({ ok: true });
  }
  if (!j || j.status !== 'running' || !j.sentAt) return res.status(400).json({ error: 'Mục này không còn đang chờ Muse' });
  j.skipReq = true;
  j.ending = 'Đang bỏ qua';
  await haltJob(j);
  res.json({ ok: true });
});

app.post('/api/jobs/:id/reviewed', (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (!j) return res.status(404).end();
  delete j.review;
  saveJobs();
  res.json({ ok: true });
});

app.post('/api/jobs/:id/retry', (req, res) => {
  const j = jobs.find((x) => x.id === req.params.id);
  if (!j || j.status === 'running') return res.status(400).end();
  if (j.status === 'done') {
    // Tạo lại = thêm 1 job mới cùng thông số, giữ video cũ.
    jobs.push(resetJob({ ...j, id: crypto.randomUUID(), review: undefined, file: null, dir: null, size: null, startedAt: null, createdAt: Date.now() }));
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

app.post('/api/settings', async (req, res) => {
  const { headless, timeoutMin, wrapPrompt, notify, autoPrune, warnOutputGB, paused, maxThreads, checkParallel, loginParallel, usageLimit, usageAuto, keepLimit, busyRestMin, busyRetry, proxyMax } = req.body || {};
  if (proxyMax !== undefined) settings.proxyMax = Math.max(1, Math.min(1000, Math.round(+proxyMax) || 5));
  if (busyRetry !== undefined) settings.busyRetry = Math.max(0, Math.min(5, Math.round(+busyRetry) || 0));
  if (busyRestMin !== undefined) settings.busyRestMin = Math.max(1, Math.min(240, Math.round(+busyRestMin) || 10));
  if (paused) { settings.paused = true; delete settings.pauseReason; }
  else if (paused !== undefined) await resumeQueue();
  if (headless !== undefined) settings.headless = !!headless;
  if (wrapPrompt !== undefined) settings.wrapPrompt = !!wrapPrompt;
  if (notify !== undefined) settings.notify = !!notify;
  if (autoPrune !== undefined) { settings.autoPrune = !!autoPrune; pruneOld(); }
  if (warnOutputGB !== undefined) settings.warnOutputGB = Math.max(0, Math.min(100000, Math.round(+warnOutputGB) || 0));
  if (maxThreads !== undefined) { settings.maxThreads = Math.max(0, Math.min(100, Math.round(+maxThreads) || 0)); setImmediate(tick); }
  if (checkParallel !== undefined) {
    settings.checkParallel = Math.max(1, Math.min(10, Math.round(+checkParallel) || 5));
    setImmediate(pumpCheck);
  }
  if (loginParallel !== undefined) { settings.loginParallel = Math.max(1, Math.min(5, Math.round(+loginParallel) || 3)); if (loginCtl) setImmediate(loginCtl.pumpLogin); }
  if (keepLimit) settings.limitAskAt = Date.now(); // người dùng chọn giữ mức cũ: có thêm 3 tài khoản bị từ chối nữa mới hỏi lại
  if (usageLimit !== undefined || usageAuto !== undefined) {
    if (usageLimit !== undefined) settings.usageLimit = Math.max(0, Math.min(100, Math.round(+usageLimit) || 0));
    if (usageAuto !== undefined) settings.usageAuto = !!usageAuto;
    for (const a of accounts) {
      if (busy.has(a.id) || !a.usage) continue;
      const had = !!a.block;
      if (resetTime(a.usage) > Date.now() || (a.block && a.block.reason === 'quota')) applyQuota(a); // số liệu đã qua ngày đặt lại thì không dùng để tắt
      if (a.block && !had && a.status !== 'invalid' && a.status !== 'login') a.status = 'limited';
      if (!a.block && had && a.status === 'limited') a.status = a.usage.exhausted ? 'exhausted' : 'ok';
    }
    saveAcc();
    setImmediate(tick);
  }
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
  recoverLogin(accounts);
  tick();
});

const stop = async () => { stopping = true; flushJobs(); await shutdown(); flushJobs(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
