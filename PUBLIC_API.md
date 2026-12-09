# API công khai – Ngân hàng đề cương câu hỏi

Không cần key. Có 2 việc:

- **Gửi câu hỏi vào ngân hàng** (`POST /import`): gửi dữ liệu trang review bài làm trên LMS, server tự lưu vào ngân hàng câu hỏi. Đây là việc extension gốc làm khi bấm import. Xem mục 0.
- **Lấy câu hỏi ra** (các API `GET`): xem mục 1–3.

**Base URL:** `https://lesson-outline-us.onrender.com/api/public`

- Server chạy gói miễn phí của Render, có thể "ngủ" khi lâu không ai gọi. Request đầu tiên sau lúc đó có thể mất 30–60 giây, nên đặt timeout ≥ 90 giây.
- Giới hạn: 120 request/phút mỗi IP, riêng tải cả môn là 10 lần/phút, gửi câu hỏi là 20 lần/phút. Vượt giới hạn thì nhận mã `429`, đợi theo header `Retry-After` rồi thử lại.
- Gọi được từ mọi origin (CORS `*`), kể cả content script của extension.
- Kết quả được cache 60 giây. Đừng gọi liên tục, hãy lưu lại phía bạn.

## 0. Gửi câu hỏi vào ngân hàng câu hỏi

`POST /import`, header `Content-Type: application/json`. Body là dữ liệu bài review lấy từ LMS (Moodle):

```json
{
  "course": { "name": "Tiếng Anh 1" },
  "quiz": { "name": "Luyện tập trắc nghiệm 1" },
  "questions": [
    {
      "id": 12345,
      "slot": 1,
      "type": "multichoice",
      "questiontext": "<p>Choose the correct answer: She ___ a student.</p>",
      "rightanswer": "is",
      "answertext": [
        { "id": 1, "answer": "is", "fraction": 1, "iscorrect": true },
        { "id": 2, "answer": "are", "fraction": 0, "iscorrect": false }
      ],
      "generalfeedback": ""
    }
  ]
}
```

| Trường | Bắt buộc | Ý nghĩa |
|---|---|---|
| `course.name` | có (hoặc `subjectId`) | Tên khóa học. Chưa có môn trùng tên (không phân biệt hoa thường) thì server tạo môn mới |
| `subjectId` | không | Gửi mã môn có sẵn thay cho tên |
| `quiz.name` | nên có | Tên bài, được lưu làm dạng bài (vd. `Luyện tập trắc nghiệm 1`). Thiếu thì lưu vào "Khác" |
| `questions` | có | Danh sách câu hỏi của trang review, tối đa 300 câu mỗi lần |
| `questions[].id` | nên có | Mã câu hỏi trên LMS |
| `questions[].slot` | nên có | Số thứ tự câu trong bài |
| `questions[].questiontext` | có | Nội dung câu hỏi (HTML) |
| `questions[].answertext` | có | Các phương án. Phương án đúng có `iscorrect: true` hoặc `fraction > 0` |
| `questions[].rightanswer` / `generalfeedback` | không | Đáp án hoặc giải thích, nếu LMS có trả |
| `images` | không | Bảng `{ "link ảnh": "data:image/...;base64,..." }` cho ảnh cần đăng nhập LMS mới xem được |

Có thể gửi nguyên phản hồi API review của LMS dạng `{ "data": { "course": ..., "quiz": ..., "questions": [...] } }`.

Server xử lý giống extension gốc:

- Câu đã có trong ngân hàng thì bỏ qua.
- Câu đã có nhưng đang nằm ở dạng bài cấp cao hơn thì được chuyển sang dạng bài của lượt gửi này. Thứ tự từ thấp đến cao: Luyện tập trắc nghiệm 1–4, Bài tập giữa kỳ 1–2, Luyện tập trước thi.
- Ảnh và audio được lưu lại.

Kết quả trả về:

```json
{
  "success": true,
  "message": "Đã import 1 câu hỏi thành công.",
  "subject": { "id": "sub_...", "name": "Tiếng Anh 1", "created": false },
  "data": {
    "importedCount": 1,
    "quizUpdatedCount": 0,
    "skippedCount": 0,
    "results": [{ "index": 0, "slot": 1, "status": "imported" }]
  }
}
```

`results[].status` của từng câu có thể là:

- `imported`: đã thêm mới;
- `duplicate`: đã có, bỏ qua;
- `quiz_updated`: đã có, được chuyển dạng bài;
- `missing_required`: thiếu nội dung hoặc đáp án;
- `too_large`: nội dung quá dài.

Nếu cả lượt đều là câu trùng thì server trả mã `400` nhưng vẫn kèm `results`.

## 1. Danh sách môn học

`GET /subjects`

```json
{
  "success": true,
  "data": [
    {
      "id": "sub_1795692247170_c8fd8b30",
      "name": "Tiếng Anh 1",
      "questionCount": 120,
      "quizNames": ["Luyện tập trắc nghiệm 1", "Luyện tập trắc nghiệm 2", "Bài tập giữa kỳ số 1"]
    }
  ]
}
```

`quizNames` là các dạng bài của môn, đã xếp theo thứ tự: Luyện tập trắc nghiệm 1–4, Bài tập giữa kỳ số 1–2, Luyện tập trước thi, rồi các dạng khác.

## 2. Lấy câu hỏi

`GET /questions`

| Tham số | Ý nghĩa |
|---|---|
| `subjectId` | Mã môn, lấy từ `/subjects` |
| `subject` | Hoặc tên môn, không phân biệt hoa thường (vd. `Tiếng Anh 1`) |
| `quizName` | Chỉ lấy một dạng bài (vd. `Luyện tập trắc nghiệm 1`) |
| `search` | Tìm theo nội dung câu hỏi hoặc đáp án, gõ không dấu cũng được |
| `sourceIds` | Mã câu hỏi trên LMS, cách nhau bằng dấu phẩy, tối đa 200 (vd. `12345,12346`) |
| `limit` | Số câu mỗi trang: mặc định 100, tối đa 500 |
| `offset` | Bỏ qua bao nhiêu câu, dùng để lấy trang tiếp theo |
| `format` | `both` (mặc định), `html` hoặc `text` |

Không truyền môn thì lấy câu của tất cả các môn. Câu hỏi được trả về theo thứ tự dạng bài, rồi theo thứ tự câu trong bài.

```json
{
  "success": true,
  "data": [
    {
      "id": "q_1795692247170_0_ab12cd34",
      "subjectId": "sub_1795692247170_c8fd8b30",
      "subjectName": "Tiếng Anh 1",
      "quizName": "Luyện tập trắc nghiệm 1",
      "sourceId": 12345,
      "sourceSlot": 1,
      "createdAt": "2026-11-20T08:00:00.000Z",
      "content": "<p>Choose the correct answer ...</p>",
      "answer": "Đáp án đúng là: A. is",
      "contentText": "Choose the correct answer ...",
      "answerText": "Đáp án đúng là: A. is"
    }
  ],
  "pagination": { "total": 120, "limit": 100, "offset": 0, "hasMore": true }
}
```

- `content` và `answer` là HTML. Ảnh và audio là link công khai, dùng thẳng được.
- `contentText` và `answerText` là chữ thường. Ảnh được ghi thành `[Hình: link]`, audio thành `[Audio: link]`.
- `sourceId` là mã câu hỏi trên LMS (`question.id` trong dữ liệu bài làm). Gọi `?sourceIds=` với các mã câu của bài đang làm để lấy đáp án đúng các câu đó.

## 3. Tải cả môn học một lần

`GET /subjects/{subjectId}/export?format=both`

Trả về toàn bộ câu hỏi của môn dưới dạng file JSON để tải xuống: `{ subject, totalQuestions, quizNames, data: [...] }`. Mỗi phần tử trong `data` có cùng cấu trúc như ở mục 2.

## Lỗi

Mọi lỗi đều trả về `{ "success": false, "message": "..." }`:

- `400`: tham số sai.
- `404`: không tìm thấy môn học.
- `429`: gọi quá nhiều.

## Ví dụ cho extension Chrome (Manifest V3)

`manifest.json`:

```json
{
  "host_permissions": ["https://lesson-outline-us.onrender.com/*"]
}
```

`background.js`: tải tất cả câu của một môn, mỗi lần một trang:

```js
const API = 'https://lesson-outline-us.onrender.com/api/public';

async function fetchAllQuestions(subjectName) {
  const questions = [];
  let offset = 0;
  while (true) {
    const url = `${API}/questions?subject=${encodeURIComponent(subjectName)}&limit=500&offset=${offset}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
    const result = await response.json();
    if (!result.success) throw new Error(result.message);
    questions.push(...result.data);
    if (!result.pagination.hasMore) return questions;
    offset += result.data.length;
  }
}

// Gửi câu hỏi trang review LMS vào ngân hàng câu hỏi
async function importReview(reviewData) {
  const response = await fetch(`${API}/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ course: reviewData.course, quiz: reviewData.quiz, questions: reviewData.questions }),
    signal: AbortSignal.timeout(180000)
  });
  return response.json(); // { subject, data: { importedCount, results, ... } }
}

// Lấy đáp án theo mã câu hỏi LMS của bài đang làm
async function fetchBySourceIds(ids) {
  const response = await fetch(`${API}/questions?sourceIds=${ids.join(',')}&format=text`);
  return (await response.json()).data;
}
```
