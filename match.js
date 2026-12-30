// Ghép video trong khung chat Muse với đúng prompt. Chỉ xử lý chữ, không đụng tới trình duyệt.
// Mỗi prompt video gửi đi có một mã riêng (TM-K7Q2); Muse được dặn ghi mã ngay trên video.
// Muse có thể dồn nhiều prompt rồi trả một lượt, nên phải đọc ghi chú của từng video chứ không dựa vào thứ tự.
const { stripProgress } = require('./reply');

const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ', NUM = '23456789'; // bỏ các ký tự dễ nhầm: I, L, O, 0, 1
const CODE = /\bTM[-‐‑–— ]?([A-Z0-9]{4})\b/gi;
function newCode(used = () => false) {
  for (;;) {
    const c = [...Array(4)].map((_, i) => { const s = i % 2 ? NUM : ABC; return s[Math.floor(Math.random() * s.length)]; }).join('');
    if (!used(c)) return c;
  }
}
const withCode = (text, code) => (code ? `${text} (Mã video: TM-${code}. Khi gửi video, ghi dòng "Mã TM-${code}" ngay phía trên video đó. Mã chỉ để đối chiếu, không đưa vào hình ảnh hay âm thanh. Chỉ tạo đúng 1 video cho yêu cầu này.)` : text);
const askText = (code, what) => (code
  ? `Video mã TM-${code} xong chưa? Xong rồi thì gửi lại video đó và ghi "Mã TM-${code}" ngay phía trên. Chưa xong thì cứ làm tiếp, không tạo thêm video khác.`
  : `Yêu cầu tạo ${what} gần nhất của mình xong chưa? Xong rồi thì gửi lại ${what} đó. Chưa xong thì cứ làm tiếp, không tạo thêm ${what} khác.`);
const cancelText = (codes, what = 'video') => (codes.length ? `Huỷ video mã ${codes.map((c) => 'TM-' + c).join(', ')}. Không tạo nữa và cũng không tự tạo lại sau này.` : `Huỷ yêu cầu tạo ${what} gần nhất. Không tạo nữa và cũng không tự tạo lại sau này.`);
// Nhận ra tin nhắn do tool gửi, để không đọc nhầm thành lời của Muse.
const OWN = '\\(Mã video: TM-[A-Z0-9]{4}\\. Khi gửi video|^Video mã TM-[A-Z0-9]{4} xong chưa\\?|^Yêu cầu tạo (video|ảnh) gần nhất của mình xong chưa|^Huỷ (video mã TM-|yêu cầu tạo (video|ảnh) gần nhất)|^Thử tạo lại (video|ảnh) ngay$';

// Muse nói video này CHƯA có (còn chờ, đang tạo, đã huỷ…) → mã trong câu đó không phải ghi chú của video.
const PENDING = /(còn|đang|vẫn)( phải)? chờ|chưa (có|xong|tạo|làm|gửi)|(vẫn|còn) đang|còn (lại|nợ|dở)|sẽ (tạo|làm|gửi)|đã (huỷ|hủy)|still|pending|waiting|remaining|not (yet|ready|done)|cancel/i;
const PENDING_NEAR = /^["”*)\].]*\s*[—–:-]?\s*(video )?(này )?(vẫn|còn|đang|chưa|sắp|sẽ|đã (huỷ|hủy)|still|not |pending|waiting|in progress|cancel)/i;
const LABEL = /^[\s•*\-–—·"“(\[#\d.:]*((đây là|here is|here's)\s+)?((video|clip)\s*)?((có |with )?(mã|code)\s*(video)?\s*[:#]?\s*)?["“*]*$/i;

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const codesOf = (s) => [...String(s).matchAll(CODE)].map((m) => ({ code: m[1].toUpperCase(), at: m.index, end: m.index + m[0].length }));
const uniq = (l) => [...new Set(l)];
const sentences = (line) => stripProgress(line).split(/(?<=[.!?…])\s+/).filter((s) => !PENDING.test(s));
// Mã trong ghi chú của một video: mã đứng đầu dòng là chắc nhất, không có mới xét mã nằm giữa câu.
function labels(lines) {
  const strong = [], loose = [];
  for (const line of lines) {
    const all = codesOf(line);
    if (all.length === 1 && LABEL.test(line.slice(0, all[0].at)) && !PENDING_NEAR.test(line.slice(all[0].end))) strong.push(all[0].code);
    else for (const s of sentences(line)) loose.push(...codesOf(s).map((c) => c.code));
  }
  return uniq(strong.length ? strong : loose);
}
// Ghi chú có nhắc lại nội dung prompt này không ("33 — A panoramic view of…").
const plain = (s) => norm(s).toLowerCase().replace(/^[\s\d.):#—–-]+/, '');
function quotes(lines, prompt) {
  const p = plain(prompt), key = p.slice(0, 60);
  if (key.length < 12) return false;
  return lines.some((l) => { const t = sentences(l).join(' '); return norm(t).toLowerCase().includes(key) || t.split(/[—–:]\s/).some((x) => { const q = plain(x).replace(/[.…\s]+$/, ''); return q.length >= 25 && p.includes(q); }); });
}

// ev: khung chat theo thứ tự từ trên xuống: { text, own? } (own = tin nhắn tool gửi) hoặc { video: id }.
// me: { code, sent, prompt } của prompt đang chờ. debts: các prompt cũ tài khoản còn nợ, cùng dạng.
// → { anchor, reply, mine: [{ id, review }], debts: [{ d, id, review }], loose: [id] }
//   anchor = vị trí tin nhắn đang chờ (-1: không thấy); loose = video nằm sau tin nhắn đó mà không rõ của prompt nào.
function matchChat(ev, me, debts = []) {
  const where = (t) => {
    let at = -1, ask = -1;
    ev.forEach((e, i) => {
      if (!e.own) return;
      if ((t.code && e.text.includes(`(Mã video: TM-${t.code}.`)) || (t.sent && norm(e.text) === norm(t.sent))) at = i;
      else if (t.code ? e.text.startsWith(`Video mã TM-${t.code} xong chưa`) : t === me && /^Yêu cầu tạo/.test(e.text)) ask = i;
    });
    return at >= 0 ? at : ask;
  };
  const targets = [me, ...debts].map((t) => ({ t, at: where(t) }));
  const anchor = targets[0].at;
  const vids = [];
  let cap = [];
  ev.forEach((e, i) => {
    if (e.own) cap = [];
    else if (e.video !== undefined) { vids.push({ id: e.video, at: i, cap }); cap = []; }
    else if (e.text) cap.push(...e.text.split('\n').filter((x) => x.trim() && !/^\s*\d{1,2}:\d{2}\s*$/.test(x)));
  });
  const last = vids[vids.length - 1];
  for (const v of vids) {
    v.codes = labels(v.cap);
    if (v === last && !v.codes.length) { // ghi chú có thể nằm ngay dưới video cuối
      const tail = [];
      for (let i = v.at + 1; i < ev.length && !ev[i].own; i++) if (ev[i].text) tail.push(...ev[i].text.split('\n'));
      const c = labels(tail);
      if (c.length === 1) v.codes = c;
    }
    if (v.codes.length === 1) v.code = v.codes[0];
  }
  vids.forEach((v, i) => { // một danh sách mã rồi tới đúng chừng ấy video không ghi chú: ghép theo thứ tự nhưng để người dùng xem lại
    const n = v.codes.length;
    if (n < 2) return;
    const row = vids.slice(i, i + n);
    const lone = row.length === n && row.slice(1).every((x) => !x.cap.length && !x.codes.length) && !(vids[i + n] && !vids[i + n].cap.length);
    if (lone) { const list = v.codes; return row.forEach((x, k) => { x.code = list[k]; x.review = true; x.codes = []; }); }
    const left = v.codes.filter((c) => !vids.some((x) => x !== v && x.code === c));
    if (left.length === 1) v.code = left[0];
  });
  const out = { anchor, mine: [], debts: [], loose: [] };
  const put = (t, v) => (t === me ? out.mine : out.debts).push({ ...(t === me ? {} : { d: t }), id: v.id, review: !!v.review });
  for (const v of vids) {
    if (v.code) { const x = targets.find(({ t }) => t.code === v.code); if (x) put(x.t, v); continue; } // mã lạ: video của prompt đã xong hoặc của máy khác
    if (v.codes.length > 1) { if (anchor >= 0 && v.at > anchor && v.codes.includes(me.code)) out.loose.push(v.id); continue; }
    // Không có mã: so nội dung, chỉ với prompt đã gửi trước video này (video cũ của prompt giống hệt thì không tính).
    const hit = targets.filter(({ t, at }) => at >= 0 && at < v.at && quotes(v.cap, t.prompt));
    if (hit.length && uniq(hit.map(({ t }) => plain(t.prompt))).length === 1) put(hit[0].t, v);
    else if (anchor >= 0 && v.at > anchor) out.loose.push(v.id);
  }
  // Chữ Muse trả lời sau tin nhắn gần nhất của tool.
  let from = anchor;
  ev.forEach((e, i) => { if (e.own && i > from) from = i; });
  out.from = from;
  out.images = anchor < 0 ? [] : ev.slice(anchor + 1).filter((e) => e.image).map((e) => e.image);
  out.reply = anchor < 0 ? '' : ev.slice(from + 1).filter((e) => e.text).map((e) => e.text).join(' ').slice(-20000);
  return out;
}

// Muse trả lời tin nhắn hỏi thăm: còn đang làm, hoặc không còn nhớ yêu cầu đó.
const STILL = /(vẫn|còn)( đang)? (tạo|làm|xử lý|chạy|render|chờ)|đang (được )?(tạo|làm|xử lý|chạy|render|chờ)|chưa (tạo |làm |render )?xong|still (generating|working|processing|rendering|in progress)|in progress|not (finished|done|ready) yet/i;
const LOST = /(không|chưa) (thấy|tìm thấy|có|nhận được|nhớ)[^.!?]{0,30}(video|ảnh|yêu cầu|mã|prompt)[^.!?]{0,30}(nào|này|đó|TM-)|(can'?t|couldn'?t|don'?t|unable to) (find|see|have)[^.!?]{0,40}(video|image|request|code)/i;

module.exports = { newCode, withCode, askText, cancelText, OWN, matchChat, STILL, LOST };
