# ToolMuse (NextTool - Muse AI): tài liệu cho agent và chuyên gia

Cập nhật 30/12/2026, v3.0.0. Cách cài và cách dùng: xem `README.md`.

## 1. Mục đích

Tool chạy trên máy người dùng (Windows, macOS), tạo **video và ảnh hàng loạt** trên muse.ai bằng nhiều tài khoản cùng lúc. Người dùng dán hàng loạt prompt (có thể kèm ảnh tham chiếu), tool chia cho các tài khoản, chờ Muse tạo xong rồi tự tải file về.

Tool cần làm tốt các việc sau:

- Prompt nào cũng ra đúng kết quả của nó, người dùng không phải ngồi canh.
- Không khoá oan tài khoản, không đổ lỗi sai cho prompt.
- Không phí hạn mức. Mỗi tài khoản có hạn mức tuần, và mức này **không cố định**, nên đừng gắn cứng số video/tuần.

## 2. Quy tắc khi làm việc với dự án

- Trả lời chủ dự án bằng tiếng Việt, ngắn gọn. **Đề xuất trước, chốt phương án rồi mới sửa code.**
- **Không đẩy lên `main` khi chưa được đồng ý.** Tool trên máy người dùng tự so `version` trong `package.json` ở `main`, nên đẩy lên kèm tăng version là phát hành.
- Không mở, chép hay gửi `data/`: trong đó có cookie, mật khẩu và link lấy OTP. Thư mục này và `output/` không nằm trong git.
- Thử với Muse thật sẽ tốn hạn mức. Hãy hỏi trước, hoặc dùng Muse giả lập.
- Đặt lại Muse **xoá vĩnh viễn** lịch sử chat và file của tài khoản trên Muse. Không chạy để thử khi chưa được đồng ý.

## 3. Cấu trúc

Node.js 18+, Express, Playwright (Chromium). Không có bước build, chưa có bộ test tự động trong repo.

| File | Việc |
|---|---|
| `launcher.js` | Chạy `server.js`, khởi động lại sau khi cập nhật |
| `server.js` | API, hàng chờ, chia việc, phân loại lỗi, khoá/mở tài khoản, tự cập nhật |
| `muse.js` | Điều khiển trang muse.ai: gửi prompt, chờ và tải kết quả, đọc hạn mức, Đặt lại Muse |
| `reply.js` | Hiểu câu trả lời bằng chữ của Muse (quá tải, hết lượt, lỗi vùng, vi phạm…) |
| `quota.js` | Đọc ngày reset hạn mức tuần |
| `autologin.js` | Tự đăng nhập bằng email, mật khẩu, link OTP; tắt được bằng `ENABLED` |
| `proxy.js` | Đọc proxy của từng tài khoản, mở trang qua proxy (`gotoVia`) |
| `pool.js` | Kho proxy: chia proxy cho tài khoản mới, đổi proxy cho cả nhóm, dò sống/chết |
| `store.js` | Ghi file an toàn, sao lưu danh sách tài khoản |
| `public/index.html` | Toàn bộ giao diện |
| `public/flags/` | Ảnh cờ các nước (từ flag-icons, giấy phép MIT); Chrome trên Windows không hiện được cờ emoji |

Dữ liệu lưu bằng file JSON trong `data/`, không có database. Nhật ký từng prompt nằm trong `data/logs/`. Server chỉ nghe ở `127.0.0.1:3456`.

## 4. Một prompt đi qua những bước nào

1. `POST /api/jobs` tạo mục, trạng thái `queued`.
2. `tick()` giao việc: mỗi tài khoản làm 1 prompt một lúc, nhiều tài khoản chạy song song (giới hạn bằng `maxThreads`). Tài khoản sắp reset hạn mức được dùng trước.
3. `runJob()` đọc lại hạn mức nếu số liệu cũ hơn 30 phút, rồi gọi `MuseSession.generate()`.
4. `generate()` đính ảnh, gõ prompt vào ô chat và đánh dấu tin nhắn vừa gửi. Cứ 3 giây tool đọc phần **nằm sau** tin nhắn đó để tìm video/ảnh hoặc lời từ chối.
5. Có kết quả thì lưu vào `output/<dự án>/`. Có lỗi thì `runJob()` phân loại theo bảng ở mục 5.

**Vì sao đọc giao diện mà không gọi API:** Muse gửi chat qua WebSocket mã hoá. Vì vậy tool phụ thuộc vào chữ và cấu trúc trang Muse; Muse đổi giao diện hoặc câu chữ là có thể hỏng.

**Tool không có mã để nối video với prompt.** Tool chỉ dựa vào vị trí: video cuối cùng nằm sau tin nhắn vừa gửi được coi là kết quả của prompt đó. Khi không chắc, tool vẫn lưu nhưng gắn **Cần xem lại** (`job.review`) để người dùng quyết định.

## 5. Phân loại lỗi (đã chốt với chủ dự án)

Số phút và số lần dưới đây là mặc định. Mục có tên trong ngoặc chỉnh được trong Cài đặt.

| # | Tình huống | Xử lý |
|---|---|---|
| 1 | Mất mạng, Muse sập | Khi đang tạo, tool dò mạng mỗi phút, mất 2 lần liền thì dừng. Prompt lỗi về hàng chờ, không tính lỗi; prompt đang chờ vẫn chờ tiếp. **Tạm dừng hàng chờ**, chỉ chạy lại khi người dùng bấm Chạy tiếp; còn lỗi thì dừng tiếp |
| 2 | Ổ đĩa còn dưới 1 GB, không ghi được file | Như dòng 1 |
| 3 | Hết lượt tuần | Prompt sang tài khoản khác. Tài khoản nghỉ tới ngày reset, thấy % đã dùng giảm mới bật lại |
| 4 | Không hỗ trợ vùng | Prompt sang tài khoản khác. Tự Đặt lại Muse 1 lần; vẫn lỗi vùng thì khoá tới khi người dùng xử lý |
| 5 | Vi phạm nội dung, thiếu ảnh tham chiếu | Báo lỗi prompt, không thử lại |
| 6 | Quá tải, Muse **tự thử lại** | Mỗi lần Muse báo thì chờ thêm 10 phút (`busyWaitMin`), không giới hạn số lần. Người dùng có nút Mở xem, +10 phút, Bỏ qua. Bỏ qua hoặc hết giờ: prompt sang tài khoản khác, tài khoản cũ nghỉ 10 phút |
| 7 | Quá tải, Muse **dừng và hỏi** có thử lại không | Bấm "Thử tạo lại" tại chỗ 1 lần (`busyRetry`, 0 = tắt), nút không ăn thì nhắn tin. Vẫn quá tải thì sang tài khoản khác; 3 prompt liên tiếp thì tài khoản nghỉ 10 phút (`busyRestMin`) |
| 8 | Hết giờ chờ (`timeoutMin`, 10 phút), Muse im lặng | Prompt xuống cuối hàng chờ, tính 1 lỗi cho tài khoản, tài khoản nghỉ 10 phút |
| 9 | Mất đăng nhập, lỗi lạ | Cảnh báo người dùng ngay lần đầu. Prompt sang tài khoản khác; 3 prompt lỗi liên tiếp thì khoá tài khoản 24 tiếng |

Với dòng 8 và 9, prompt đã lỗi ở 3 tài khoản đang chạy tốt thì kết luận lỗi do prompt và xoá các lỗi nó gây ra cho tài khoản.

**Video tới trễ.** Prompt đã gửi mà tool bỏ ngang (bấm Dừng, bỏ qua, hết giờ, mất mạng, tắt tool) được nhớ trong `acc.late` 2 tiếng, và tài khoản nghỉ `busyRestMin` phút. Video bị gắn **Cần xem lại** khi Muse nhắc tới video khác (`readOthers`), khi nhiều video hiện ra cùng lúc, hoặc khi tài khoản còn video dở mà video mới tới trước 45 giây.

**Đặt lại Muse** (`reset`, `waitReady` trong `muse.js`; `runReset`, `pumpDue`, `canAutoReset` trong `server.js`). Chỉ bấm xác nhận đúng 1 lần. Người dùng tự bấm thì chạy trong cửa sổ thật (`opts.show`), dải tên ghi bước đang làm, đếm ngược 5 giây trước khi xác nhận: đóng cửa sổ trước đó là huỷ (`e.cancelled`), đóng sau đó thì tool kiểm tra tiếp ở chế độ ngầm. Xong thì cửa sổ tự đóng, lỗi thì để lại cho người dùng xem. Cửa sổ rộng tối thiểu 1200px (`placeWide`); đừng thu nhỏ trang bằng scale, sẽ bấm trượt nút. Tool tự đặt lại thì chạy ngầm. Sau đó tải lại trang, chờ Muse kết nối và đứng yên 10 giây (tối đa 3 phút) mới báo xong. Không thấy Muse xác nhận thì so lịch sử chat trước và sau để kết luận. Đặt lại xong tài khoản nghỉ 1 phút. Tài khoản lỗi vùng còn video dở thì chờ hết giờ nghỉ mới tự đặt lại (`acc.resetDue`). `acc.autoResetAt` chặn tự đặt lại lần hai khi chưa tạo được gì.

**Link lấy OTP** (`autologin.js`) có 2 loại: trang phải mở bằng trình duyệt để dò mã (`readOtp`), và hộp thư kiểu Mailluna `https://<tên miền>/<email>_read_mailbox_otp` đọc thẳng JSON ở `/public/messages` (`mailboxApi`, `readMailbox`, `pickOtp`: lấy thư mới nhất, ưu tiên thư của Meta/Muse). Cả hai trả về `{ code, stamp }`; `stamp` để không dùng lại mã cũ.

**Mất đăng nhập** chỉ được kết luận khi thấy màn hình đăng nhập của Muse (`waitChat`). Trang chậm thì mở lại 1 lần rồi báo lỗi thường.

**Tự lưu cookie** (`keepCookies` trong `muse.js`). Muse có lúc đổi cookie đăng nhập trong khi dùng. Khi mở trang, xong prompt và đóng trang, tool lưu lại cookie nếu cookie `hatch_*` đã đổi hoặc được gia hạn. Không lưu khi trang không ở ô chat, hoặc khi cookie của tài khoản vừa được thay từ nơi khác.

**Nhóm tài khoản trên giao diện** (`accGroupOf`): Hoạt động, Đang nghỉ, Cần bạn xử lý, Đã tắt, Checkpoint. Kiểm tra hay đăng nhập không làm đổi nhóm, chỉ kết quả mới đổi. Trang Tài khoản là một bảng (`renderAccs`, `accRow`), mỗi tài khoản một dòng, mặc định xếp theo số thứ tự. Lọc theo trạng thái, nhóm, quốc gia (`accView`, nhớ trong trình duyệt). Bấm tên hoặc trạng thái để mở bảng chi tiết (`renderDrawer`), bấm ô để xem/sửa (`openCell`). Mật khẩu, link OTP, cookie, proxy đầy đủ không nằm trong `/api/state`, chỉ lấy từng mục qua `/api/accounts/:id/secret/:field` khi người dùng bấm.

**Checkpoint** (`acc.checkpoint`; `setCheckpoint`, `leaveCheckpoint` trong `server.js`). Khi tự đăng nhập mà Meta bắt xác minh "Confirm you're human", tài khoản bị tắt hẳn, xếp vào tab Checkpoint (tab Tất cả cũng hiện). Kiểm tra, đăng nhập và bật hàng loạt đều bỏ qua. Chỉ ra khỏi tab khi người dùng bấm "Đã xác minh, dùng lại" và đăng nhập được, tự đăng nhập bằng cửa sổ, hoặc dán cookie mới. Tool không tự vượt checkpoint.

**Proxy riêng** (`acc.proxy`; `proxy.js`, `setProxy`, `restProxy`, `netFault` trong `server.js`). Mỗi tài khoản có thể có một proxy, dùng cho mọi lần mở trình duyệt: chạy prompt, kiểm tra, đăng nhập, Mở muse.ai. Để trống là dùng mạng máy. `netFault` phân biệt proxy chết với mất mạng. Proxy chết thì chỉ tài khoản đó nghỉ (`block.reason = 'proxy'`), không tính lỗi, prompt sang tài khoản khác, cứ 10 phút dò lại. Tool không bao giờ tự chuyển về mạng máy. Mất mạng chỉ được kết luận khi mạng máy và proxy của các tài khoản khác đều không vào được Muse. Sai mật khẩu proxy thì Chromium trả trang mã 407 chứ không báo lỗi. `/api/state` chỉ trả về `ip:port`, không trả user và mật khẩu. Không hỗ trợ SOCKS5 có mật khẩu (giới hạn của Chromium). Quốc gia (`findGeo`, `acc.geo`, `lookupGeo`) lấy từ `cloudflare.com/cdn-cgi/trace` mở qua chính proxy đó, là nước của IP đi ra; dò khi đổi proxy, khi bấm Kiểm tra và khi số liệu cũ hơn 6 tiếng. Đổi sang nước khác thì cảnh báo 3 ngày.

**Kho proxy** (`pool.js`, lưu ở `data/proxies.json`). Tài khoản vẫn giữ chuỗi proxy của riêng nó; kho nối với tài khoản bằng `ip:port` + user (`keyOf`), khác mật khẩu vẫn là một proxy. Proxy gắn trên tài khoản mà chưa có trong kho thì tự được đưa vào (`sync`, gọi trong `saveAcc`). Mỗi proxy nhận tối đa `proxyMax` tài khoản (mặc định 5), chỉ áp dụng khi tool tự chia; gán tay hoặc ghi proxy trong dòng thì chỉ cảnh báo.

- Thêm hàng loạt (`planBulk` trong `autologin.js`): chia đều, proxy ít tài khoản nhất trước, bỏ qua proxy chết. Thiếu chỗ thì các tài khoản phía dưới bị thiếu; người dùng phải đồng ý cho dùng mạng máy (`direct`) hoặc xoá các dòng đó, server cũng chặn chứ không chỉ giao diện.
- Đổi proxy A thành B (`replace`): B phải là proxy mới, chưa có trong kho, và dò vào được Muse. Mọi tài khoản của A đổi theo, kể cả đang tắt hay checkpoint; tài khoản đang bận thì ghi `acc.nextProxy`, rảnh mới chuyển (`applyNext`, gọi trong `tick`).
- Proxy chết thì tool không tự lấy proxy khác trong kho, để tài khoản không nhảy sang nước khác.
- `/api/state` không trả user và mật khẩu proxy. Hai proxy trùng `ip:port` thì hiện thêm 4 ký tự cuối của user để phân biệt.

**Cửa sổ đăng nhập và Mở muse.ai** có dải tên tài khoản (`labelWindow` trong `muse.js`).

Các hàm chính trong `server.js`: `runJob`, `tick`, `reopen` (mở lại tài khoản hết giờ nghỉ), `restBusy`, `noteLate`, `watchNet`, `holdQueue`, `resumeQueue`, `warnAcc`. Trong `reply.js`: `readBusy` tách dòng 6 với 7, `readReply` nhận ra dòng 3, 4, 5.

**Số liệu thật tối 29–30/12/2026** (trước khi có logic này): 39 lượt quá tải, gồm 33 lượt Muse dừng hẳn và 6 lượt Muse tự thử lại. Bình thường video xong sau 1–4 phút, còn thông báo quá tải thường tới sau 5–6 phút. Mọi prompt bị quá tải cuối cùng đều ra video.

## 6. Tình trạng và vấn đề còn mở

Dòng 1, 2, 6, 7, 8, 9 vừa được sửa hoặc viết mới. Đã thử bằng Muse giả lập, **chưa chạy với Muse thật**.

1. **Có thể lưu nhầm video.** Đã có 2 video bị lưu vào sai prompt: video của prompt trước tới trễ, đúng lúc tài khoản đang làm prompt sau. Giờ tool cho tài khoản nghỉ và gắn Cần xem lại, nhưng đây là phỏng đoán theo câu chữ và thời gian: vẫn có thể sót hoặc báo thừa.
2. **Video tới sau khi tool đã bỏ qua thì không được tải về.** Prompt được làm lại ở tài khoản khác, có thể tốn hạn mức 2 lần. Mất mạng giữa chừng cũng vậy.
3. **Chưa biết** nút "Thử tạo lại" thành công bao nhiêu phần trăm và Muse có trừ thêm hạn mức không.
4. **Đặt lại Muse** đã chạy thật thành công 1 lần (30/12/2026, khoảng 32 giây). Chưa biết prompt đầu tiên sau đặt lại có chạy ổn không (Muse mở đầu bằng câu hỏi tên), và chưa có dữ liệu cho thấy đặt lại chữa được lỗi vùng.
5. **Đăng nhập tay nhầm tài khoản.** Tool không đối chiếu email, nên cookie có thể lưu vào sai thẻ; hiện chỉ có dải tên trên cửa sổ để tránh nhầm.
6. **Nhận diện lỗi bằng cụm từ** (regex trong `reply.js`), Muse đổi cách nói là có thể phân loại sai.

## 7. Câu hỏi cần góp ý

1. Làm sao nối chắc chắn một video với đúng prompt khi chỉ đọc được giao diện? Ví dụ mở đoạn chat mới cho mỗi prompt, gắn mã vào prompt, hay so nội dung video.
2. Có nên quay lại đoạn chat cũ để lấy video tới trễ trước khi làm lại prompt ở tài khoản khác không?
3. Bảng 9 dòng còn thiếu tình huống nào, hoặc xử lý dòng nào chưa hợp lý?
4. Các con số mặc định (chờ 10 phút, nghỉ 10 phút, 3 lần liên tiếp) có hợp với số liệu ở mục 5 không?
5. Có cách nào nhận diện trạng thái của Muse chắc hơn dò cụm từ không?
6. Đặt lại Muse nên làm thế nào cho ổn định, và có nên để tool tự chạy không, khi thao tác này xoá dữ liệu vĩnh viễn?

Khi góp ý, hãy ghi rõ: vấn đề, file và hàm liên quan, cách sửa đề xuất, rủi ro.
