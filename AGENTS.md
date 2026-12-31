# ToolMuse (NextTool - Muse AI): tài liệu cho agent và chuyên gia

Cập nhật 31/12/2026, v3.4.0. Cách cài và cách dùng: xem `README.md`.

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

Node.js 18+, Express, Playwright (Chromium). Không có bước build. Chạy `node --test scheduler.test.js usage.test.js download.test.js otp.test.js` để kiểm thử điều phối, đọc hạn mức, tải video và đọc mã OTP trên trang giả lập trong Chromium. Các bài kiểm thử không mở `data/` hay gọi Muse thật.

| File | Việc |
|---|---|
| `launcher.js` | Chạy `server.js`, khởi động lại sau khi cập nhật |
| `server.js` | API, hàng chờ, chia việc, phân loại lỗi, khoá/mở tài khoản, tự cập nhật |
| `muse.js` | Điều khiển trang muse.ai: gửi prompt, chờ và tải kết quả, đọc hạn mức, Đặt lại Muse |
| `match.js` | Ghép video trong khung chat với đúng prompt theo mã, các câu tool nhắn cho Muse |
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
2. `tick()` giao mỗi tài khoản tối đa 1 prompt, giới hạn tổng số luồng bằng `maxThreads` (0 là không giới hạn). Ưu tiên quay lại đúng tài khoản cho mục đã gửi (`job.at`), sau đó mới cân bằng tải cho prompt mới.
   - Đếm tài khoản trong `working`, kể cả mục vừa quay lại, theo `pool.keyOf(acc.proxy)` (địa chỉ, cổng và user). Tài khoản dùng mạng máy chung khoá rỗng. Dùng proxy hiện tại cả khi đang chờ đổi sang `nextProxy`.
   - Mỗi lần giao việc, ưu tiên nhóm ít luồng nhất có tài khoản nhận được việc. Nếu bằng tải, dùng `byReset` rồi thứ tự tài khoản. Chỉ tăng tải khi giao được prompt. Không giới hạn riêng số luồng mỗi proxy.
3. `runJob()` đọc lại hạn mức nếu số liệu cũ hơn 30 phút, rồi gọi `MuseSession.generate()`.
4. `generate()` lấy các video cũ còn nợ, đính ảnh, gửi prompt kèm mã riêng (`TM-K7Q2`). Cứ 3 giây tool đọc cả khung chat (`scan`) rồi ghép từng video với prompt (`matchChat`). Không có hạn giờ: Muse im lặng `timeoutMin` phút thì tải lại trang, nhắn hỏi rồi chờ tiếp.
5. Có kết quả thì lưu vào `output/<dự án>/`. Có lỗi thì `runJob()` phân loại theo bảng ở mục 5.

**Tải video** trong `muse.js`. Sau khi ghép đúng thẻ, `grabVideo` thử `grabPreview` trước. Nếu thiếu nguồn phát, tải lỗi hoặc MP4 không hợp lệ, `saveVideo` mở đúng thẻ đó, chờ nút Lựa chọn khác trong trình xem bật rồi bấm Lưu. Dùng sự kiện tải xuống của Playwright, kiểm tra cấu trúc MP4 trước khi ghi kết quả. Nếu Muse báo không thể hiển thị file, ghi nhật ký và trả về luồng thử tải lại. Chỉ `finishJob` sau khi ghi file mới đánh dấu hoàn thành.

**Vì sao đọc giao diện mà không gọi API:** Muse gửi chat qua WebSocket mã hoá. Vì vậy tool phụ thuộc vào chữ và cấu trúc trang Muse; Muse đổi giao diện hoặc câu chữ là có thể hỏng.

**Ghép video với prompt** (`match.js`). Muse hay để dành prompt chưa xong rồi trả gộp nhiều video một lượt, sai thứ tự, và ghi chú trên từng video. Vì vậy tool dặn Muse ghi mã ngay trên video, rồi đọc ghi chú đó: có mã thì theo mã, không có thì so nội dung prompt. Video mang mã lạ thì bỏ qua. Muse không ghi gì mà tài khoản không còn nợ video nào thì nhận cho prompt đang chờ; còn nợ, hoặc nhiều video cùng lúc, thì vẫn lưu nhưng gắn **Cần xem lại** (`job.review`). Ảnh không gắn mã, vẫn lấy ảnh cuối nằm sau tin nhắn.

## 5. Phân loại lỗi (đã chốt với chủ dự án)

Số phút và số lần dưới đây là mặc định. Mục có tên trong ngoặc chỉnh được trong Cài đặt.

| # | Tình huống | Xử lý |
|---|---|---|
| 1 | Mất mạng, Muse sập | Khi đang tạo, tool dò mạng mỗi phút, mất 2 lần liền thì dừng. Prompt đã gửi vẫn ở lại tài khoản đó, chưa gửi thì về hàng chờ, không tính lỗi. **Tạm dừng hàng chờ**, chỉ chạy lại khi người dùng bấm Chạy tiếp; còn lỗi thì dừng tiếp |
| 2 | Ổ đĩa còn dưới 1 GB, không ghi được file | Như dòng 1 |
| 3 | Hết lượt tuần | Prompt sang tài khoản khác. Tài khoản nghỉ tới ngày reset, thấy % đã dùng giảm mới bật lại |
| 4 | Không hỗ trợ vùng | Prompt sang tài khoản khác. Tự Đặt lại Muse 1 lần; vẫn lỗi vùng thì khoá tới khi người dùng xử lý |
| 5 | Vi phạm nội dung, thiếu ảnh tham chiếu | Báo lỗi prompt, không thử lại |
| 6 | Quá tải, Muse **tự thử lại** | Chờ tiếp tại chỗ, không giới hạn. Người dùng có nút Mở xem, Bỏ qua |
| 7 | Quá tải, Muse **dừng và hỏi** có thử lại không | Bấm "Thử tạo lại" ngay (`busyRetry` lần, mặc định 1), nút không ăn thì nhắn tin. Vẫn quá tải thì cứ `busyRestMin` phút (10) thử lại một lần. Prompt không sang tài khoản khác |
| 8 | Muse im lặng quá `timeoutMin` phút (10) | Tải lại trang xem có video chưa, chưa có thì nhắn hỏi, rồi chờ tiếp. Muse trả lời là không còn nhớ thì gửi lại prompt ở chính tài khoản đó, tối đa 2 lần |
| 9 | Lỗi trang, mất đăng nhập, lỗi lạ | **Chưa gửi:** tải lại trang và thử thêm 1 lần; vẫn lỗi thì prompt sang tài khoản khác, tài khoản nghỉ `busyRestMin` phút, 3 prompt lỗi liên tiếp thì khoá 24 tiếng. **Đã gửi:** prompt ở lại, tool mở lại trang ngay 1 lần, vẫn lỗi thì nghỉ rồi thử tiếp; mất đăng nhập thì chờ người dùng đăng nhập lại hoặc bấm Bỏ qua. Cảnh báo ghi rõ prompt và giờ, tự tắt khi tài khoản gửi được prompt mới |

Với dòng 9, prompt đã lỗi ở 3 tài khoản đang chạy tốt thì kết luận lỗi do prompt và xoá các lỗi nó gây ra cho tài khoản.

**Prompt đã gửi thì ở lại tài khoản đó** (`job.sentAt`, `job.at`, `holders`, `canResume`, `release` trong `server.js`). Giao cho tài khoản khác khi Muse còn đang vẽ là tốn hạn mức 2 lần, và prompt cũ sẽ dồn lại trong khung chat. Chỉ chuyển khi: chưa gửi được, Muse từ chối rõ ràng, hoặc người dùng bấm Bỏ qua. Tắt tool, mất mạng, lỗi trang thì mục về trạng thái chờ kèm `job.at`, sau đó quay lại đúng khung chat; trong lúc đó tài khoản không nhận prompt khác.

**Nợ video** (`acc.late`, `debtsOf`). Khi người dùng Dừng, Bỏ qua, hoặc Muse từ chối, tool nhắn Muse huỷ và nhớ mã đó tới khi nhận được video hoặc tài khoản được Đặt lại Muse (tối đa 100 mục). Video của mã đó tới sau: prompt chưa xong thì nhận luôn, kể cả khi đang chạy ở tài khoản khác (`runs` làm tài khoản kia thôi chờ); đã xong rồi thì bỏ.

**Đặt lại Muse** (`reset`, `waitReady` trong `muse.js`; `runReset`, `pumpDue`, `canAutoReset` trong `server.js`). Chỉ bấm xác nhận đúng 1 lần. Người dùng tự bấm thì chạy trong cửa sổ thật (`opts.show`), dải tên ghi bước đang làm, đếm ngược 5 giây trước khi xác nhận: đóng cửa sổ trước đó là huỷ (`e.cancelled`), đóng sau đó thì tool kiểm tra tiếp ở chế độ ngầm. Xong thì cửa sổ tự đóng, lỗi thì để lại cho người dùng xem. Cửa sổ rộng tối thiểu 1200px (`placeWide`); đừng thu nhỏ trang bằng scale, sẽ bấm trượt nút. Tool tự đặt lại thì chạy ngầm. Sau đó tải lại trang, chờ Muse kết nối và đứng yên 10 giây (tối đa 3 phút) mới báo xong. Không thấy Muse xác nhận thì so lịch sử chat trước và sau để kết luận. Đặt lại xong tài khoản nghỉ 1 phút. Tài khoản lỗi vùng còn video dở thì chờ hết giờ nghỉ mới tự đặt lại (`acc.resetDue`). `acc.autoResetAt` chặn tự đặt lại lần hai khi chưa tạo được gì.

**Link lấy OTP** (`autologin.js`) có 3 loại: trang phải mở bằng trình duyệt để dò mã (`readOtp`), và hộp thư kiểu Mailluna `https://<tên miền>/<email>_read_mailbox_otp` đọc thẳng JSON ở `/public/messages` (`mailboxApi`, `readMailbox`, `pickOtp`: lấy thư mới nhất, ưu tiên thư của Meta/Muse), và `https://tempmail.plus/en/?<email>` đọc JSON ở `/api/mails` cũng qua các hàm đó (mã nằm trong tiêu đề thư; hộp thư đặt mã PIN thì không đọc được). Tất cả trả về `{ code, stamp }`; `stamp` để không dùng lại mã cũ.

**Kiểm tra hạn mức** (`waitSettings`, `readUsagePage`, `readUsage` trong `muse.js`). Trước mỗi lần mở menu, chờ tối đa 30 giây cho ô chat và nút Cài đặt sẵn sàng. Kiểm tra hộp thoại, lớp phủ, vùng bị vô hiệu, trạng thái đang kết nối và dùng Playwright `trial` để kiểm tra nút có bấm được không. Nhãn Đã kết nối có thể ẩn. Khi đủ điều kiện thì bấm ngay. Thử mở lại một lần nếu chưa thấy hộp thoại. Đọc ngay khi có số liệu trong mục Mức sử dụng, chờ tối đa 20 giây mỗi lần. Chỉ lượt kiểm tra riêng mới tải lại trang khi lỗi giao diện. Khi đang xử lý prompt, thử lại ngay trên trang hiện tại.

Khi thao tác hết giờ, `usageDiagnostic` ghi trạng thái kỹ thuật vào `lastCheck.diagnostics` kể cả khi lần thử tiếp theo thành công. Không lưu nội dung trang hoặc log thô của Playwright.

Nếu vẫn lỗi giao diện, `checkAccount` trong `server.js` ghi bước lỗi vào `lastCheck.reason`. Sau 5 phút, `retryUsage` xếp hàng kiểm tra thêm một lần nếu tài khoản còn rảnh, đủ điều kiện và chưa có kết quả mới. Bộ hẹn giờ không lưu qua lần khởi động lại.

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

Các hàm chính trong `server.js`: `runJob`, `finishJob`, `debtsOf`, `tick`, `reopen` (mở lại tài khoản hết giờ nghỉ), `restBusy`, `noteLate`, `release`, `watchNet`, `holdQueue`, `resumeQueue`, `warnAcc`. Trong `reply.js`: `readBusy` tách dòng 6 với 7, `readReply` nhận ra dòng 3, 4, 5.

**Số liệu thật tối 29–30/12/2026** (trước khi có logic này): 39 lượt quá tải, gồm 33 lượt Muse dừng hẳn và 6 lượt Muse tự thử lại. Bình thường video xong sau 1–4 phút, còn thông báo quá tải thường tới sau 5–6 phút. Mọi prompt bị quá tải cuối cùng đều ra video.

## 6. Tình trạng và vấn đề còn mở

Cách chờ và ghép video theo mã (v3.1.0) đã chạy thật 3 prompt trên 1 tài khoản (30/12/2026): cả 3 video đúng prompt, cả 3 lần Muse báo quá tải sau gần 6 phút rồi ra video khoảng 1 phút rưỡi sau khi tool nhắn thử lại. Trả dồn nhiều video, nhắn hỏi khi Muse im lặng và lỗi không bấm được ô chat **mới thử bằng Muse giả lập**.

1. **Chưa biết Muse có ghi mã đều đặn không.** Trong 3 prompt thử thật, đã xem khung chat của 1 prompt và Muse có ghi; không video nào bị vẽ mã vào hình. Đã thấy trên Muse thật là video trả gộp có ghi chú số và nội dung prompt. Không có mã thì tool dựa vào nội dung, vẫn có thể phải nhờ người dùng xem lại.
2. **Tài khoản có thể đứng chờ rất lâu** nếu Muse không bao giờ trả video. Tool chỉ nhắn hỏi, người dùng phải tự bấm Bỏ qua. Bỏ qua khi Muse vẽ gần xong thì vẫn tốn hạn mức 2 lần. Tài khoản đang chờ vẫn chiếm 1 luồng của `maxThreads`. Chưa rõ khung chat Muse sau khi tải lại giữ được bao nhiêu tin cũ.
3. **Chưa biết** nút "Thử tạo lại" thành công bao nhiêu phần trăm và Muse có trừ thêm hạn mức không.
4. **Đặt lại Muse** đã chạy thật thành công 1 lần (30/12/2026, khoảng 32 giây). Chưa biết prompt đầu tiên sau đặt lại có chạy ổn không (Muse mở đầu bằng câu hỏi tên), và chưa có dữ liệu cho thấy đặt lại chữa được lỗi vùng.
5. **Đăng nhập tay nhầm tài khoản.** Tool không đối chiếu email, nên cookie có thể lưu vào sai thẻ; hiện chỉ có dải tên trên cửa sổ để tránh nhầm.
6. **Nhận diện lỗi bằng cụm từ** (regex trong `reply.js`), Muse đổi cách nói là có thể phân loại sai.

## 7. Câu hỏi cần góp ý

1. Muse không ghi mã thì còn cách nào nối chắc chắn video với prompt? Ví dụ so nội dung video với prompt.
2. Nhắn hỏi khi Muse im lặng có làm chậm hoặc ngắt lượt đang vẽ không?
3. Bảng 9 dòng còn thiếu tình huống nào, hoặc xử lý dòng nào chưa hợp lý?
4. Các con số mặc định (im lặng 10 phút thì hỏi, nghỉ 10 phút, 3 lần liên tiếp) có hợp với số liệu ở mục 5 không?
5. Có cách nào nhận diện trạng thái của Muse chắc hơn dò cụm từ không?
6. Đặt lại Muse nên làm thế nào cho ổn định, và có nên để tool tự chạy không, khi thao tác này xoá dữ liệu vĩnh viễn?

Khi góp ý, hãy ghi rõ: vấn đề, file và hàm liên quan, cách sửa đề xuất, rủi ro.
