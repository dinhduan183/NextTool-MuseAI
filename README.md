# NextTool - Muse AI

Tool chạy trên máy tính để tạo **video** và **ảnh** hàng loạt trên [muse.ai](https://muse.ai) bằng nhiều tài khoản cùng lúc. Kết quả tự tải về máy.

- Tạo video / ảnh từ prompt hoặc từ ảnh tham chiếu
- Nhiều tài khoản chạy song song, tự chuyển tài khoản khi hết hạn mức hoặc cookie lỗi
- Sắp xếp theo dự án, tải nhiều file thành .zip
- Chạy trên **Windows** và **macOS**, tự cập nhật bản mới từ GitHub

---

## 1. Yêu cầu

- **Node.js 18 trở lên** (khuyên dùng bản LTS) — tải tại <https://nodejs.org>. **Windows dùng bản đóng gói sẵn (xem mục 2) thì không cần cài Node.js.**
- Kết nối mạng (lần cài đầu tiên tải khoảng 150 MB trình duyệt Chromium)
- Windows 10 trở lên, hoặc macOS

Kiểm tra đã có Node.js chưa: mở Terminal (macOS) hoặc Command Prompt (Windows) và gõ

```bash
node -v
```

Hiện ra số phiên bản (ví dụ `v22.11.0`) là được.

## 2. Tải tool về

Chỉ tải tool ở mục **[Releases](https://github.com/dinhduan183/NextTool-MuseAI/releases/latest)** → chọn bản mới nhất → mục **Assets**:

- **Windows:** tải file `NextTool-MuseAI-Windows-v….zip` (đã kèm sẵn Node.js, không cần cài) → giải nén ra một thư mục, ví dụ `D:\NextTool-MuseAI`.
- **macOS:** tải **Source code (zip)** → giải nén ra một thư mục, ví dụ `~/NextTool-MuseAI`.

> Không tải bằng nút **Code → Download ZIP** — bản đó không kèm Node.js cho Windows.

## 3. Cài đặt và chạy

### Windows

Bấm đúp file **`ToolMuse-Windows.bat`** trong thư mục tool.

- Lần đầu: tự cài thư viện và Chromium (vài phút), sau đó tự mở tool.
- Những lần sau: bấm đúp là chạy ngay.
- Tool mở trong trình duyệt ở địa chỉ <http://localhost:3456>.
- **Giữ cửa sổ đen (Command Prompt) mở** trong lúc dùng. Đóng cửa sổ đó = tắt tool.

> Nếu Windows hiện cảnh báo "Windows protected your PC": bấm **More info** → **Run anyway**.

### macOS

Mở Terminal, vào thư mục tool rồi chạy:

```bash
cd ~/NextTool-MuseAI
```

```bash
npm install
```

```bash
npm start
```

`npm install` chỉ cần chạy lần đầu (tự cài cả Chromium). Những lần sau chỉ cần `npm start`. Tool tự mở trình duyệt ở <http://localhost:3456>. Muốn tắt tool: bấm `Ctrl + C` trong Terminal.

## 4. Thêm tài khoản muse.ai

Vào mục **Tài khoản** → **+ Thêm tài khoản**. Có 2 cách:

**Cách 1 — Đăng nhập trên tool (khuyên dùng)**

1. Nhập tên gợi nhớ (không bắt buộc).
2. Bấm **🔑 Đăng nhập muse.ai** → một cửa sổ muse.ai hiện ra.
3. Đăng nhập bình thường bằng email / số điện thoại.
4. Khi vào được trang chat của Muse, tool tự lấy cookie, lưu tài khoản và đóng cửa sổ.

Mật khẩu chỉ gõ trên trang muse.ai, tool không đọc và không lưu mật khẩu.

**Cách 2 — Dán cookie**

1. Cài tiện ích **Cookie-Editor** cho Chrome.
2. Mở muse.ai (đã đăng nhập) → bấm biểu tượng Cookie-Editor → **Export** → **JSON**.
3. Dán vào ô cookie trong tool → **Lưu & kiểm tra**.

Sau khi thêm, tool tự kiểm tra cookie và hạn mức. Trạng thái hiện **Sẵn sàng** là dùng được.

Nếu hiện **Kiểm tra thất bại**, xem dòng bên dưới để biết bước nào gặp lỗi. Khi không mở được Cài đặt hoặc chưa đọc được phần trăm hạn mức, tool thử lại sau 5 phút một lần nếu vẫn đang mở và tài khoản còn bật, rảnh, không bị khoá và chưa có kết quả mới. Bạn cũng có thể bấm **Kiểm tra** để thử ngay.

**Thêm nhiều tài khoản, tool tự đăng nhập**

- Mỗi dòng một tài khoản: `email | mật khẩu | link lấy OTP`. Không có mật khẩu thì dán `email | link lấy OTP`.
- Hộp thư tempmail.plus dùng link dạng `https://tempmail.plus/en/?email`. Hộp thư đặt mã PIN thì tool không đọc được.
- Hộp thư tempmail.plus không có mật khẩu: ai biết địa chỉ email cũng đọc được mã, nên đừng để lộ danh sách tài khoản.

**Proxy riêng cho từng tài khoản (không bắt buộc)**

- **Kho proxy** (nút trên trang Tài khoản): dán sẵn proxy, mỗi dòng một cái dạng `ip:port:user:pass`, và đặt mỗi proxy gắn tối đa bao nhiêu tài khoản (mặc định 5).
- Thêm nhiều tài khoản: tool tự chia proxy trong kho. Không đủ proxy thì tool cảnh báo ngay, bạn đồng ý cho các tài khoản thiếu dùng mạng máy, hoặc xoá các dòng đó, hoặc thêm proxy vào kho.
- **Đổi proxy** trong kho: thay bằng một proxy mới chưa có trong kho, mọi tài khoản đang dùng proxy cũ đổi theo. Tài khoản đang chạy thì làm xong mới chuyển.
- Một tài khoản: bấm ô **Proxy** trên dòng của tài khoản, chọn trong kho hoặc nhập proxy khác.
- Nhiều tài khoản: tick chọn → **Proxy** → tự chia từ kho, hoặc dán danh sách proxy.
- Muốn chỉ định proxy khi thêm hàng loạt: `email | mật khẩu | link lấy OTP | proxy`.
- Proxy lỗi thì chỉ tài khoản đó tạm nghỉ, tool dò lại mỗi 10 phút và không tự chuyển về mạng máy.
- Lá cờ là nước của IP mà Muse nhìn thấy. Tool dò bằng trang cloudflare.com, mở qua chính proxy đó.
- Dùng proxy HTTP. SOCKS5 có mật khẩu không dùng được.

**Tool chia luồng chạy như thế nào?**

Chỉ thêm proxy vào kho thì tài khoản cũ vẫn dùng mạng như trước. Muốn gán proxy cho các tài khoản cũ, chọn các tài khoản đó → **Proxy** → **Tự chia từ kho**.

Khi có luồng trống, tool tự ưu tiên giao prompt mới cho tài khoản dùng proxy có ít luồng đang chạy nhất. Nếu tải bằng nhau, tài khoản sắp reset hạn mức được ưu tiên. Các tài khoản dùng mạng máy được tính chung một nhóm.

Ví dụ, nếu mỗi proxy có 5 tài khoản sẵn sàng, 8 luồng trên 3 proxy sẽ chia thành **3, 3 và 2**. Tool vẫn có thể chạy nhiều tài khoản cùng proxy khi cần. Mức 5 mặc định trong kho chỉ áp dụng khi tự gán tài khoản cho proxy. Prompt đã gửi luôn được ưu tiên quay lại đúng tài khoản, nên số luồng giữa các nhóm có thể tạm thời lệch nhau.

Khi cookie hết hạn, tài khoản báo **Cần đăng nhập** và mục Tài khoản ở sidebar có số đỏ — bấm **Đăng nhập lại** trên dòng đó.

## 5. Tạo video / ảnh

1. Chọn **Tạo video** hoặc **Tạo ảnh** ở sidebar, chọn hoặc tạo **dự án**.
2. Chọn **Từ Prompt** hoặc **Từ ảnh**.
3. Viết prompt — mỗi prompt tạo 1 video/ảnh, cách nhau bằng **1 dòng trống** hoặc **xuống dòng** (chọn ngay trên ô nhập).
4. Chọn tỉ lệ, thời lượng (video), số bản → bấm **Tạo**.

Video/ảnh tạo xong tự lưu vào thư mục `output/<tên dự án>/`. Bấm **📁 Thư mục output** ở sidebar để mở.

Khi thấy **Video đã có – Đang tải xuống**, tool đã tìm thấy video trong chat và đang lưu về máy. Nếu cách tải nhanh thất bại, tool tự mở video trong trình duyệt ngầm và bấm **Lưu**. Đồng hồ vẫn chạy đến khi lưu xong. Bạn có thể xem nhật ký ở phần chi tiết prompt. Tránh bấm **Bỏ qua** lúc này vì có thể tốn thêm lượt tạo.

## 6. Cập nhật bản mới

Tool tự kiểm tra bản mới trên GitHub (lúc mở và 6 tiếng một lần). Khi có bản mới, sidebar hiện ô **Có bản mới** → bấm **Cập nhật ngay**. Tool tự tải, cài và khởi động lại.

Có thể kiểm tra thủ công ở **Cài đặt → Phiên bản → Kiểm tra bản mới**.

Tài khoản, cookie, dự án và video/ảnh đã tạo được giữ nguyên khi cập nhật.

## 7. Dữ liệu và bảo mật

| Thư mục | Chứa gì |
|---|---|
| `data/` | Cookie, mật khẩu và proxy của tài khoản, danh sách việc, dự án, lịch sử prompt, ảnh đã upload |
| `output/` | Video và ảnh đã tạo |

- Tất cả chỉ lưu trên máy bạn, không gửi đi đâu ngoài muse.ai. Riêng để biết proxy thuộc nước nào, tool mở một trang của cloudflare.com, không kèm thông tin tài khoản.
- **Không chia sẻ thư mục `data/`** — trong đó có cookie đăng nhập tài khoản.
- Chuyển sang máy khác: chép cả thư mục tool (có thể bỏ `node_modules/`), giữ `data/` nếu muốn giữ tài khoản.

## 8. Lỗi thường gặp

| Hiện tượng | Cách xử lý |
|---|---|
| `node` không được nhận diện | Chưa cài Node.js, hoặc cần tắt mở lại Command Prompt / Terminal sau khi cài |
| Cài đặt bị lỗi giữa chừng | Kiểm tra mạng rồi chạy lại `npm install` (hoặc bấm lại file `.bat`) |
| Báo cổng 3456 đang bận | Tool đang chạy ở cửa sổ khác — đóng cửa sổ đó, hoặc mở thẳng <http://localhost:3456> |
| Tài khoản báo **Cần đăng nhập** | Bấm **Đăng nhập lại** trên dòng đó |
| Video chờ mãi không chạy | Xem dải cảnh báo đỏ — có thể không còn tài khoản khả dụng |
| Video đang tạo rất lâu | Tool chờ tới khi Muse trả video, không giới hạn giờ. Muốn chuyển sang tài khoản khác thì bấm **Bỏ qua** trên thẻ video |
| Thẻ ghi *Cần xem lại* | Muse không ghi rõ video là của prompt nào. Xem video rồi bấm **Đúng rồi** hoặc **Tạo lại** |
| Không thấy thông báo khi xong | Bật quyền thông báo trong cài đặt hệ thống, và bật **Cài đặt → Thông báo khi xong** |

---

## Dành cho người phát triển: phát hành bản mới

1. Sửa code.
2. Tăng `"version"` trong `package.json` (ví dụ `1.0.0` → `1.1.0`). Có thể thêm `"changelog": "Mô tả ngắn"` để hiện trong ô thông báo bản mới.
3. Đẩy lên nhánh `main`.

Các máy đang dùng tool sẽ thấy thông báo cập nhật.

### Đóng gói bản Windows kèm Node.js

Trên máy Mac (đã commit code), chạy:

```bash
bash scripts/build-windows.sh
```

Script tải Node.js LTS bản portable cho Windows (có kiểm tra SHA256), ghép với code đã commit, rồi tạo file `dist/NextTool-MuseAI-Windows-v<version>.zip`. Muốn chọn bản Node cụ thể: `bash scripts/build-windows.sh v22.11.0`.

Tải file zip đó lên **GitHub → Releases**. Thư mục `node\` đi kèm không bị bản cập nhật tự động ghi đè hay xoá, và `ToolMuse-Windows.bat` tự ưu tiên dùng nó.
