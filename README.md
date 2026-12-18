# zalobot — Hệ thống tiếp nhận hồ sơ & thanh toán VietQR cho Chi Đoàn

Mã nguồn đầy đủ của hệ thống **zalobot** (Google Apps Script + giao diện HTML).
GitHub lưu trữ và quản lý phiên bản mã nguồn; **toàn bộ xử lý runtime vẫn chạy trên Google Apps Script** (Google Sheets, Google Drive, Zalo Bot API, VietQR).

## Kiến trúc

| Thành phần | Vai trò |
|---|---|
| `Code.gs` | Backend chính: `doGet`/`doPost`, webhook Zalo, quản lý hồ sơ, tài khoản, cấu hình Bot, gửi tin Zalo, log TraoDoi |
| `QrScanner.gs` | Xử lý ảnh/tệp Zalo, quét QR, lưu tài liệu vào Drive, nhận diện biên lai thanh toán |
| `SepayPayment.gs` | Thanh toán VietQR thủ công: tạo ảnh QR, gửi Zalo, ghi nhận biên lai, cán bộ xác nhận thanh toán (không cần API token/webhook) |
| `SignatureService.gs` | Ký điện tử / chữ ký tay, xuất Giấy tiếp nhận PDF |
| `Index.html` | Trang quản trị (SPA) — được Apps Script render qua `HtmlService` |
| `Login.html`, `Sign.html`, `Upload.html`, `Viewer.html` | Các trang công khai/tiện ích cũng do Apps Script render |
| `appsscript.json` | Manifest Apps Script (timezone, quyền OAuth, cấu hình web app) |
| `secrets.gs` | **File cục bộ, KHÔNG đưa lên GitHub** — chứa token/bí mật thật để `clasp push` đưa lên Apps Script |
| `secrets.gs.example` | Mẫu để tạo `secrets.gs` |
| `deploy.bat`, `setup_clasp.bat` | Script Windows hỗ trợ đẩy code & cập nhật bản triển khai `/exec` |

> **Lưu ý quan trọng:** Các file HTML dùng `google.script.run` và cú pháp template của Apps Script (`<?= ... ?>`, `<?!= ... ?>`), chỉ hoạt động khi được Google Apps Script phục vụ. Vì vậy **không thể host trực tiếp các trang này bằng GitHub Pages**; GitHub chỉ dùng để lưu mã nguồn, theo dõi thay đổi và (tùy chọn) tự động hoá triển khai.

## Cài đặt & triển khai

### 1. Cài công cụ

- Cài Node.js và Clasp: `npm install -g @google/clasp`
- Bật Google Apps Script API: <https://script.google.com/home/usersettings>
- Đăng nhập: `clasp login` (hoặc chạy `setup_clasp.bat` trên Windows)
- Kiểm tra `.clasp.json` đã trỏ đúng Script ID của dự án.

### 2. Cấu hình bí mật (bắt buộc)

Các giá trị nhạy cảm **không được hard-code** trong mã nguồn. Chọn 1 trong 2 cách:

**Cách A — file cục bộ `secrets.gs` (nhanh, dùng cho máy cá nhân):**

```powershell
Copy-Item secrets.gs.example secrets.gs
# Mở secrets.gs và điền giá trị thật
```

**Cách B — Script Properties (khuyến nghị cho CI/CD):**

Vào Google Apps Script → **Project Settings → Script properties**, thêm các khóa:

| Khóa | Ý nghĩa |
|---|---|
| `ZALO_BOT_TOKEN` | Token bot Zalo (dạng `123456:ABC...`) |
| `SIGNATURE_SECRET` | Chuỗi bí mật ký link ký tên / xem tài liệu |
| `AUTH_HASH_SALT` | Salt băm mật khẩu tài khoản |
| `DEFAULT_ADMIN_USER` | Tài khoản admin mặc định (chỉ dùng khi sheet `TaiKhoan` trống) |
| `DEFAULT_ADMIN_PASS` | Mật khẩu admin mặc định (chỉ dùng khi sheet `TaiKhoan` trống) |

Script Properties được ưu tiên hơn `secrets.gs`.

> **Khi nâng cấp dự án đang chạy:** giữ nguyên `AUTH_HASH_SALT` và `SIGNATURE_SECRET` cũ để mật khẩu tài khoản hiện có và các link ký tên/xem tài liệu đã phát không bị hỏng.

### 3. Đẩy code lên Google Apps Script

Trên Windows: chỉ cần chạy `deploy.bat` (sẽ `clasp push -f` rồi cập nhật bản triển khai `/exec` cố định).

Hoặc thủ công:

```powershell
clasp push -f
clasp deploy -i <DEPLOYMENT_ID> -d "Mo ta phien ban"
```

Link Web App `/exec` không đổi sau mỗi lần deploy, nên link dùng cho Zalo giữ nguyên.

### 4. Đẩy mã nguồn lên GitHub

Repo GitHub: <https://github.com/quynch2k3/zalobot>

Trên máy đã giải nén PortableGit tại `%LOCALAPPDATA%\zalobot-tools\PortableGit`, chỉ cần chạy `push_github.bat` (có thể truyền mô tả thay đổi hoặc nhấn Enter để dùng mô tả mặc định) để tự động `git add -A`, commit và push lên nhánh `main`.

Hoặc thủ công:

```powershell
git add -A
git commit -m "Mo ta thay doi"
git push
```

## Quy trình thanh toán VietQR (thủ công)

1. Cán bộ cấu hình Ngân hàng / Số tài khoản / Tên chủ tài khoản / Kiểu ảnh QR tại mục **Thanh toán QR**.
2. Tạo mã QR cho hồ sơ và bấm **Gửi QR qua Zalo** (trạng thái `Đã gửi QR`).
3. Người dân chuyển khoản, sau đó gửi lại ảnh biên lai hoặc nhắn tin xác nhận trong Zalo.
4. Hệ thống tự chuyển trạng thái `Đã nhận biên lai - chờ kiểm tra`, ghi log hồ sơ và nhắn người dân chờ.
5. Cán bộ đối chiếu tài khoản ngân hàng rồi bấm **Xác nhận đã thanh toán** → trạng thái `Đã thanh toán`, ghi log và gửi Zalo xác nhận cho người dân.

Không cần API token, webhook hay kết nối SePay.

## Bảo mật

- **Tuyệt đối không commit** `secrets.gs`, `.clasprc.json`, token bot Zalo hay mật khẩu thật lên GitHub (repo đang ở chế độ công khai).
- Nếu nghi ngờ token bị lộ, hãy thu hồi/tạo token mới cho bot Zalo và cập nhật lại `ZALO_BOT_TOKEN` (Script Properties hoặc `secrets.gs`).
- `secrets.gs` đã nằm trong `.gitignore`; `.claspignore` vẫn cho phép `clasp push` gửi file này lên Apps Script.

## Cấu trúc thư mục

```text
.
├─ Code.gs                  # Backend chính
├─ QrScanner.gs             # Media & QR pipeline
├─ SepayPayment.gs          # Thanh toán VietQR thủ công
├─ SignatureService.gs      # Chữ ký điện tử / PDF
├─ Index.html               # Trang quản trị
├─ Login.html
├─ Sign.html
├─ Upload.html
├─ Viewer.html
├─ appsscript.json
├─ .clasp.json              # Script ID (không phải bí mật)
├─ .claspignore
├─ deploy.bat
├─ push_github.bat
├─ setup_clasp.bat
├─ secrets.gs.example
├─ .gitignore
└─ README.md
```
