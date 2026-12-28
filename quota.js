// Đọc ngày đặt lại hạn mức tuần từ câu Muse hiện trong Cài đặt, VD "Giới hạn hàng tuần sẽ đặt lại vào 2 tháng 1".
const DAY = 24 * 60 * 60 * 1000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// usage = { reset, checkedAt } → thời điểm đặt lại (ms), hoặc null nếu không đọc được. Muse không ghi giờ thì tính từ 0 giờ ngày đó.
function resetTime(usage) {
  const s = (usage && usage.reset) || '';
  const from = new Date((usage && usage.checkedAt) || Date.now());
  let d, m;
  let x;
  if ((x = s.match(/(\d{1,2})\s*(?:tháng|thg)\s*(\d{1,2})/i))) { d = +x[1]; m = +x[2]; }
  else if ((x = s.match(/\b(\d{1,2})\/(\d{1,2})\b/))) { d = +x[1]; m = +x[2]; }
  else if ((x = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i))) { d = +x[2]; m = MONTHS.indexOf(x[1].toLowerCase()) + 1; }
  else if (/ngày mai|tomorrow/i.test(s)) { const t = new Date(+from + DAY); d = t.getDate(); m = t.getMonth() + 1; }
  else if (/hôm nay|today/i.test(s)) { d = from.getDate(); m = from.getMonth() + 1; }
  if (!d || !m || d > 31 || m > 12) return null;
  const h = s.match(/\b(\d{1,2}):(\d{2})\b/);
  // Câu không có năm: chọn năm gần lúc đọc nhất (đọc cuối tháng 12, đặt lại đầu tháng 1 là năm sau).
  const near = [-1, 0, 1].map((k) => new Date(from.getFullYear() + k, m - 1, d, h ? +h[1] : 0, h ? +h[2] : 0).getTime());
  return near.sort((a, b) => Math.abs(a - from) - Math.abs(b - from))[0];
}
module.exports = { resetTime };
