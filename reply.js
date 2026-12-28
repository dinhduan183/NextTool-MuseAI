// Hiểu câu trả lời bằng chữ của Muse: đang tạo, hết giới hạn, không hỗ trợ vùng, từ chối nội dung…
// Muse hay kể lại nội dung prompt trong câu "Mình đang tạo video…", nên phải bỏ câu đó trước khi dò,
// và chỉ dò theo cụm từ (không dò từ lẻ như "limit", "vùng" vì prompt cũng có thể chứa).

// Bỏ các câu "(Mình) đang/sẽ tạo video… ." — dừng ở dấu chấm hoặc chỗ Muse chèn thông báo "Muse:".
const stripProgress = (t) =>
  String(t || '')
    .replace(/\s+/g, ' ')
    .replace(/(^|[.!?…]\s+|Muse:\s*)(?:(?:ok|được rồi|vâng|sure|okay)[,!.]?\s*)?(?:mình |tôi |em |i'?m |i am |i'?ll |i will )?(?:đang |sẽ |bắt đầu |now )*(?:tạo|dựng|generating|creating|making|generate|create|make)\b(?:(?!Muse:).)*?(?=[.!?…](?:\s|$)|Muse:|$)/giu, '$1')
    .replace(/^[\s.!?…]+/, '')
    .trim();

const LIMIT = /(đã |vừa )?(đạt|chạm|vượt)( đến| tới| quá)? (giới hạn|hạn mức)|(đã |vừa )?hết (giới hạn|hạn mức|lượt|quota)|giới hạn (tạo|sử dụng|hàng tuần|hàng ngày)|(giới hạn|hạn mức)[^.]{0,60}đã hết|(reached|hit|exceeded)[^.]{0,40}limit|limit (reached|exceeded)|(weekly|daily|usage|generation|creation) limit|out of (credits|generations)|quota (reached|exceeded)/i;
const REGION = /(không|chưa)( được)? (khả dụng|hỗ trợ|cung cấp|có mặt|có sẵn|dùng được)[^.]{0,60}(khu vực|vùng|quốc gia)|(khu vực|vùng|quốc gia)( của bạn| này| bạn)[^.]{0,30}(không|chưa)( được)? (khả dụng|hỗ trợ)|(not|isn'?t|unavailable)[^.]{0,60}(your|this) (region|country|location)/i;
const CONTENT = /vi phạm|chính sách|nguyên tắc cộng đồng|không phù hợp với|nội dung (nhạy cảm|bị cấm|không được phép)|violat|(content|usage|community) (policy|policies|guidelines)/i;
const REFUSE = /(chưa|không) tạo được|(không|chưa) thể (tạo|dựng)|(không|chưa)( được)? khả dụng|thử lại sau|(can'?t|cannot|can not|couldn'?t|could not|unable to) (create|generate|make)|(not|isn'?t) available|unavailable|try again later/i;

// → { kind: 'limit' | 'region' | 'content' | 'other', text } hoặc null nếu Muse không từ chối (đang tạo, nói chuyện…).
function readReply(raw) {
  const t = stripProgress(raw);
  for (const [kind, re] of [['limit', LIMIT], ['region', REGION], ['content', CONTENT], ['other', REFUSE]]) {
    const at = t.search(re);
    if (at < 0) continue;
    // Lấy đoạn quanh chỗ nhận ra, để câu mở đầu dài không đẩy mất lý do.
    const from = at > 150 ? at - 60 : 0;
    return { kind, text: (from ? '…' : '') + t.slice(from, from + 300) };
  }
  return null;
}
module.exports = { readReply, stripProgress };
