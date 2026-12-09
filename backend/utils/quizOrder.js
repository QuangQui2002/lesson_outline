// Thứ tự mặc định của dạng bài tập (quizName):
// Luyện tập trắc nghiệm 1 -> 4, Bài tập giữa kỳ số 1 -> 2, Luyện tập trước thi, cuối cùng là các dạng khác.
// Giữ giống frontend/src/utils/quizOrder.js và hàm SQL public.quiz_name_rank trong supabase/schema.sql.

export const DEFAULT_QUIZ_NAMES = [
  'Luyện tập trắc nghiệm 1',
  'Luyện tập trắc nghiệm 2',
  'Luyện tập trắc nghiệm 3',
  'Luyện tập trắc nghiệm 4',
  'Bài tập giữa kỳ số 1',
  'Bài tập giữa kỳ số 2',
  'Luyện tập trước thi'
];

const OTHER_QUIZ_RANK = 900;

function normalizeQuizNameForRank(name = '') {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function getQuizNumber(name) {
  const match = name.match(/\d{1,2}/);
  return match ? Number(match[0]) : 0;
}

/** Số càng nhỏ thì dạng bài càng đứng trước (cấp bậc thấp hơn). */
export function getQuizNameRank(quizName = '') {
  const name = normalizeQuizNameForRank(quizName);
  if (/trac nghiem/.test(name)) return 100 + getQuizNumber(name);
  if (/giua k[yi]/.test(name)) return 200 + getQuizNumber(name);
  if (/truoc (khi )?thi/.test(name)) return 300;
  return OTHER_QUIZ_RANK;
}

export function compareQuizNames(first = '', second = '') {
  return getQuizNameRank(first) - getQuizNameRank(second)
    || String(first || '').localeCompare(String(second || ''), 'vi');
}

export function sortQuizNames(names = []) {
  return [...names].sort(compareQuizNames);
}
