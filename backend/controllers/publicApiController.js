// API công khai: cho extension/app của người khác lấy câu hỏi ra và gửi câu hỏi trang review LMS vào ngân hàng câu hỏi.
import { randomUUID } from 'node:crypto';
import {
  getQuestionStatsData,
  getSubjectById,
  getSubjectByName,
  insertSubject,
  listQuestions,
  listSubjectsWithCounts,
  readAllQuestionsCached
} from '../services/dbService.js';
import { importQuestions } from './questionController.js';
import { htmlToPlainText } from '../utils/htmlText.js';
import { httpError } from '../utils/httpError.js';
import { compareQuizNames } from '../utils/quizOrder.js';

const PUBLIC_API_VERSION = 1;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_SOURCE_IDS = 200;
const MAX_QUERY_TEXT = 200;
const FORMATS = new Set(['both', 'html', 'text']);
const MAX_SUBJECT_NAME_LENGTH = 200;
const MAX_IMPORT_QUESTIONS = Math.max(1, Number(process.env.PUBLIC_IMPORT_MAX_QUESTIONS || 300));

function readQueryText(value, name) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw httpError(400, `Tham số ${name} không hợp lệ.`);
  const text = value.trim();
  if (text.length > MAX_QUERY_TEXT) throw httpError(400, `Tham số ${name} dài quá ${MAX_QUERY_TEXT} ký tự.`);
  return text;
}

function readFormat(value) {
  const format = readQueryText(value, 'format').toLowerCase() || 'both';
  if (!FORMATS.has(format)) throw httpError(400, 'Tham số format chỉ nhận: both, html, text.');
  return format;
}

function readInteger(value, name, { min, max, fallback }) {
  const text = readQueryText(value, name);
  if (!text) return fallback;
  if (!/^\d+$/.test(text)) throw httpError(400, `Tham số ${name} phải là số nguyên không âm.`);
  return Math.min(max, Math.max(min, Number(text)));
}

function setPublicCache(res, seconds = 60) {
  res.setHeader('Cache-Control', `public, max-age=${seconds}`);
}

function formatQuestion(question, subjectNames, format) {
  const item = {
    id: question.id,
    subjectId: question.subjectId,
    subjectName: subjectNames.get(question.subjectId) || '',
    quizName: question.quizName || 'Khac',
    sourceId: question.sourceId ?? null,
    sourceSlot: question.sourceSlot ?? null,
    createdAt: question.createdAt || null
  };
  if (format !== 'text') {
    item.content = question.content || '';
    item.answer = question.answer || '';
  }
  if (format !== 'html') {
    item.contentText = htmlToPlainText(question.content);
    item.answerText = htmlToPlainText(question.answer);
  }
  return item;
}

async function getSubjectNames() {
  const subjects = await listSubjectsWithCounts();
  return new Map(subjects.map(subject => [subject.id, subject.name]));
}

/** subjectId hoặc subject (tên môn, không phân biệt hoa thường). Trả null nếu không lọc theo môn. */
async function resolveSubject(query) {
  const subjectId = readQueryText(query.subjectId, 'subjectId');
  const subjectName = readQueryText(query.subject, 'subject');
  if (!subjectId && !subjectName) return null;
  const subject = subjectId ? await getSubjectById(subjectId) : await getSubjectByName(subjectName);
  if (!subject) throw httpError(404, 'Không tìm thấy môn học.');
  return subject;
}

function readSourceIds(value) {
  const text = readQueryText(value, 'sourceIds');
  if (!text) return [];
  const ids = Array.from(new Set(text.split(',').map(id => id.trim()).filter(Boolean)));
  if (ids.some(id => !/^\d{1,18}$/.test(id))) throw httpError(400, 'sourceIds phải là các số, cách nhau bằng dấu phẩy.');
  if (ids.length > MAX_SOURCE_IDS) throw httpError(400, `Chỉ lấy tối đa ${MAX_SOURCE_IDS} sourceIds mỗi lần.`);
  return ids;
}

export function getPublicApiInfo(req, res) {
  const baseUrl = `${req.protocol}://${req.get('host')}${req.baseUrl}`;
  setPublicCache(res, 300);
  res.json({
    success: true,
    data: {
      name: 'Lesson outline question bank - public API',
      version: PUBLIC_API_VERSION,
      endpoints: {
        subjects: `GET ${baseUrl}/subjects`,
        questions: `GET ${baseUrl}/questions?subjectId=&subject=&quizName=&search=&sourceIds=&limit=${DEFAULT_LIMIT}&offset=0&format=both`,
        exportSubject: `GET ${baseUrl}/subjects/{subjectId}/export?format=both`,
        importQuestions: `POST ${baseUrl}/import  body: { course: { name }, quiz: { name }, questions: [...] }`
      },
      limits: { maxLimit: MAX_LIMIT, maxSourceIds: MAX_SOURCE_IDS, maxImportQuestions: MAX_IMPORT_QUESTIONS }
    }
  });
}

export async function getPublicSubjects(req, res, next) {
  try {
    const [subjects, stats] = await Promise.all([listSubjectsWithCounts(), getQuestionStatsData()]);
    setPublicCache(res);
    res.json({
      success: true,
      data: subjects.map(subject => ({
        id: subject.id,
        name: subject.name,
        questionCount: subject.questionCount || 0,
        quizNames: stats.quizNamesBySubject?.[subject.id] || []
      }))
    });
  } catch (error) {
    next(error);
  }
}

export async function getPublicQuestions(req, res, next) {
  try {
    const format = readFormat(req.query.format);
    const subject = await resolveSubject(req.query);
    const quizName = readQueryText(req.query.quizName, 'quizName');
    const search = readQueryText(req.query.search, 'search');
    const sourceIds = readSourceIds(req.query.sourceIds);
    const limit = readInteger(req.query.limit, 'limit', { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT });
    const offset = readInteger(req.query.offset, 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    const subjectNames = await getSubjectNames();

    let items;
    let total;
    if (sourceIds.length > 0) {
      // Tra theo mã câu hỏi LMS: extension khác dùng để khớp câu đang làm với ngân hàng câu hỏi
      const wanted = new Set(sourceIds);
      const matched = (await readAllQuestionsCached())
        .filter(question => question.sourceId !== null && question.sourceId !== undefined && wanted.has(String(question.sourceId)))
        .filter(question => !subject || question.subjectId === subject.id)
        .filter(question => !quizName || question.quizName === quizName)
        .sort((first, second) => compareQuizNames(first.quizName, second.quizName));
      total = matched.length;
      items = matched.slice(offset, offset + limit);
    } else {
      const result = await listQuestions({ subjectId: subject?.id || '', quizName, search, limit, offset });
      items = result.items;
      total = result.total;
    }

    setPublicCache(res);
    res.json({
      success: true,
      data: items.map(question => formatQuestion(question, subjectNames, format)),
      pagination: { total, limit, offset, hasMore: offset + items.length < total }
    });
  } catch (error) {
    next(error);
  }
}

export async function exportPublicSubject(req, res, next) {
  try {
    const format = readFormat(req.query.format);
    const subject = await getSubjectById(String(req.params.subjectId || ''));
    if (!subject) throw httpError(404, 'Không tìm thấy môn học.');
    const questions = await listQuestions({ subjectId: subject.id });
    const subjectNames = new Map([[subject.id, subject.name]]);
    const safeName = String(subject.name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd')
      .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || subject.id;

    setPublicCache(res, 300);
    res.setHeader('Content-Disposition', `attachment; filename="questions-${safeName}.json"`);
    res.json({
      success: true,
      format: 'lesson-outline-public-export-v1',
      exportedAt: new Date().toISOString(),
      subject: { id: subject.id, name: subject.name },
      totalQuestions: questions.length,
      quizNames: Array.from(new Set(questions.map(question => question.quizName || 'Khac'))),
      data: questions.map(question => formatQuestion(question, subjectNames, format))
    });
  } catch (error) {
    next(error);
  }
}

function readSubjectName(body) {
  const value = body.course?.name ?? body.course?.fullname ?? body.courseName ?? body.subjectName ?? body.subject;
  if (value !== undefined && value !== null && typeof value !== 'string') throw httpError(400, 'Tên môn học (course.name) phải là chuỗi.');
  const name = String(value || '').replace(/s+/g, ' ').trim();
  if (name.length > MAX_SUBJECT_NAME_LENGTH) throw httpError(400, `Tên môn học tối đa ${MAX_SUBJECT_NAME_LENGTH} ký tự.`);
  return name;
}

/** Tìm môn theo subjectId hoặc tên khóa học; chưa có thì tạo mới (giống extension LMS). */
async function findOrCreateImportSubject(body) {
  if (body.subjectId !== undefined && body.subjectId !== null && body.subjectId !== '') {
    const subject = await getSubjectById(String(body.subjectId));
    if (!subject) throw httpError(404, 'Không tìm thấy môn học theo subjectId.');
    return { subject, created: false };
  }
  const name = readSubjectName(body);
  if (!name) throw httpError(400, 'Thiếu tên môn học: gửi course.name (tên khóa học trên LMS) hoặc subjectId.');
  const existing = await getSubjectByName(name);
  if (existing) return { subject: existing, created: false };
  try {
    const subject = await insertSubject({ id: `sub_${Date.now()}_${randomUUID().slice(0, 8)}`, name, createdAt: new Date().toISOString() });
    return { subject, created: true };
  } catch (error) {
    // Hai lượt import cùng lúc tạo cùng một môn: lấy môn vừa được tạo
    const raced = await getSubjectByName(name);
    if (raced) return { subject: raced, created: false };
    throw error;
  }
}

/**
 * Nhận dữ liệu bài review LMS (Moodle) như extension đang gửi và đưa vào ngân hàng câu hỏi:
 * tự tìm/tạo môn theo tên khóa học, bỏ câu trùng, chuyển câu đã có sang dạng bài cấp thấp hơn, lưu ảnh/audio.
 */
export async function importPublicQuestions(req, res, next) {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw httpError(400, 'Body phải là JSON object: { course: { name }, quiz: { name }, questions: [...] }.');
    }
    // Cho phép gửi nguyên phản hồi API review của LMS dạng { data: { course, quiz, questions } }
    const body = !Array.isArray(req.body.questions) && req.body.data && typeof req.body.data === 'object'
      ? { ...req.body.data, images: req.body.images ?? req.body.data.images }
      : req.body;
    const questions = Array.isArray(body.questions) ? body.questions : [];
    if (questions.length === 0) throw httpError(400, 'Thiếu mảng questions (danh sách câu hỏi trang review).');
    if (questions.length > MAX_IMPORT_QUESTIONS) {
      throw httpError(400, `Mỗi lần chỉ import tối đa ${MAX_IMPORT_QUESTIONS} câu, hãy chia nhỏ.`);
    }
    const quizName = body.quiz?.name ?? body.quizName;
    if (quizName !== undefined && quizName !== null && typeof quizName !== 'string') throw httpError(400, 'quiz.name phải là chuỗi.');

    const { subject, created } = await findOrCreateImportSubject(body);
    req.body = {
      subjectId: subject.id,
      quiz: { name: quizName || '' },
      quizName: quizName || '',
      questions,
      images: body.images
    };
    // Trả thêm thông tin môn học trong kết quả import
    const sendJson = res.json.bind(res);
    res.json = payload => sendJson(payload && typeof payload === 'object'
      ? { ...payload, subject: { id: subject.id, name: subject.name, created } }
      : payload);
    return importQuestions(req, res, next);
  } catch (error) {
    next(error);
  }
}
