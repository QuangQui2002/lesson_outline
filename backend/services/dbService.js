import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import { httpError } from '../utils/httpError.js';
import { compareQuizNames, sortQuizNames } from '../utils/quizOrder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dbPath = path.join(__dirname, '../data/db.json');
const CACHE_TTL_MS = Number(process.env.DB_CACHE_TTL_MS || 60000);
const QUESTION_COLUMNS = 'id,subjectId,content,answer,quizName,tags,createdAt,sourceId,sourceSlot';
const SUBJECT_COLUMNS = 'id,name,createdAt';
// PostgREST (Supabase) mặc định trả tối đa 1000 dòng mỗi request, nên phải đọc theo trang
const SUPABASE_PAGE_SIZE = Math.max(1, Number(process.env.SUPABASE_PAGE_SIZE || 1000));

// Bỏ khoảng trắng và dấu nháy bao quanh (Render giữ nguyên dấu nháy, không bỏ như file .env)
function cleanEnvValue(value = '') {
  return String(value || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function normalizeSupabaseUrl(url = '') {
  let normalized = cleanEnvValue(url).replace(/\/rest\/v1\/?$/, '').replace(/\/$/, '');
  if (!normalized) return '';
  if (/^[a-z0-9-]+\.supabase\.co$/i.test(normalized)) normalized = 'https://' + normalized;

  let parsed = null;
  try {
    parsed = new URL(normalized);
  } catch (error) {
    // xử lý bên dưới
  }
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    // Không in giá trị: có thể đã dán nhầm service role key vào biến này
    const hint = /^eyJ|^sb_secret_/.test(normalized) ? ' (gia tri trong giong mot API key, co the da dan nham o)' : '';
    throw new Error(
      'SUPABASE_URL khong hop le' + hint + '. Gia tri dung co dang https://<project-ref>.supabase.co '
      + '(Supabase Dashboard > Project Settings > API > Project URL).'
    );
  }
  return normalized;
}

const supabaseUrl = normalizeSupabaseUrl(process.env.SUPABASE_URL);
const supabaseKey = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
if (process.env.NODE_ENV === 'production' && (!supabaseUrl || !supabaseKey)) {
  console.warn('[db] Thieu SUPABASE_URL hoac SUPABASE_SERVICE_ROLE_KEY: dang dung db.json, du lieu se MAT khi Render redeploy/restart.');
}
const supabase = supabaseUrl && supabaseKey
  ? createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } })
  : null;

let jsonLock = Promise.resolve();
const cache = new Map();

export function isSupabaseEnabled() { return Boolean(supabase); }
export function getSupabaseClient() { return supabase; }

async function readJsonDb() {
  try {
    return JSON.parse(await fs.readFile(dbPath, 'utf8'));
  } catch (error) {
    console.error('Loi doc database JSON, khoi tao du lieu rong:', error.message);
    return { subjects: [], questions: [] };
  }
}

async function writeJsonDb(data) {
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  // Ghi ra file tạm rồi rename để request đang đọc không gặp file ghi dở
  const tempPath = dbPath + '.tmp';
  await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tempPath, dbPath);
}

// Tuần tự hóa các thao tác đọc-sửa-ghi db.json để request đồng thời không ghi đè lên nhau
function withJsonLock(task) {
  const run = jsonLock.then(task, task);
  jsonLock = run.catch(() => {});
  return run;
}

export function ensureSupabaseSuccess(result, action) {
  if (result.error) throw new Error(`${action}: ${result.error.message}`);
  return result.data;
}

async function collectPages(createQuery) {
  const rows = [];
  for (let offset = 0; ; offset += SUPABASE_PAGE_SIZE) {
    const result = await createQuery().range(offset, offset + SUPABASE_PAGE_SIZE - 1);
    if (result.error) return { data: null, error: result.error };
    const batch = result.data || [];
    rows.push(...batch);
    if (batch.length < SUPABASE_PAGE_SIZE) return { data: rows, error: null };
  }
}

async function fetchAllRows(createQuery, action) {
  return ensureSupabaseSuccess(await collectPages(createQuery), action);
}

function normalizeQuizName(quizName = '') {
  return String(quizName || '').trim() || 'Khac';
}

function normalizeQuestion(question) {
  return { ...question, quizName: normalizeQuizName(question.quizName) };
}

// Thứ tự hiển thị mặc định: theo dạng bài (trắc nghiệm 1-4, giữa kỳ 1-2, trước thi, khác),
// trong cùng dạng bài theo thứ tự câu trong bài (sourceSlot), rồi thời gian thêm.
// Giữ giống ORDER BY của public.search_questions_v2 trong supabase/schema.sql.
function compareQuestionsByQuizOrder(first, second) {
  const quizCompare = compareQuizNames(normalizeQuizName(first.quizName), normalizeQuizName(second.quizName));
  if (quizCompare !== 0) return quizCompare;
  const firstSlot = Number(first.sourceSlot) || Infinity;
  const secondSlot = Number(second.sourceSlot) || Infinity;
  if (firstSlot !== secondSlot) return firstSlot < secondSlot ? -1 : 1;
  const timeCompare = new Date(first.createdAt || 0) - new Date(second.createdAt || 0);
  if (timeCompare) return timeCompare;
  return String(first.id || '').localeCompare(String(second.id || ''));
}

function sortQuestionsByQuizOrder(questions) {
  return questions.sort(compareQuestionsByQuizOrder);
}

export function normalizeQuestionSearchText(value = '') {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/gi, entity => ({
      '&nbsp;': ' ',
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&#39;': "'"
    })[entity.toLowerCase()] || ' ')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, code) => {
      const numericCode = code[0].toLowerCase() === 'x'
        ? Number.parseInt(code.slice(1), 16)
        : Number.parseInt(code, 10);
      return Number.isInteger(numericCode) && numericCode >= 0 && numericCode <= 0x10ffff
        ? String.fromCodePoint(numericCode)
        : ' ';
    })
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function questionMatchesSearch(question = {}, search = '') {
  const normalizedSearch = normalizeQuestionSearchText(search);
  if (!normalizedSearch) return true;
  const normalizedContent = normalizeQuestionSearchText(question.content);
  const normalizedAnswer = normalizeQuestionSearchText(question.answer);
  return normalizedContent.includes(normalizedSearch) || normalizedAnswer.includes(normalizedSearch);
}

function toQuestionPayload(question) {
  return {
    id: question.id,
    subjectId: question.subjectId,
    content: question.content,
    answer: question.answer,
    quizName: normalizeQuizName(question.quizName),
    tags: Array.isArray(question.tags) ? question.tags : [],
    createdAt: question.createdAt || new Date().toISOString(),
    sourceId: question.sourceId ?? null,
    sourceSlot: question.sourceSlot ?? null
  };
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

export function invalidateDbCache() { cache.clear(); }

export async function listSubjectsWithCounts() {
  const cached = getCached('subjects-with-counts');
  if (cached) return cached;
  if (!isSupabaseEnabled()) {
    const db = await readJsonDb();
    const counts = db.questions.reduce((result, question) => {
      result[question.subjectId] = (result[question.subjectId] || 0) + 1;
      return result;
    }, {});
    return setCached('subjects-with-counts', db.subjects.map(subject => ({
      ...subject,
      questionCount: counts[subject.id] || 0
    })));
  }

  const rpcResult = await supabase.rpc('get_subjects_with_question_counts');
  if (!rpcResult.error) {
    return setCached('subjects-with-counts', rpcResult.data.map(row => ({
      id: row.id,
      name: row.name,
      createdAt: row.createdAt,
      questionCount: Number(row.questionCount) || 0
    })));
  }

  const [subjects, countRows] = await Promise.all([
    fetchAllRows(() => supabase.from('subjects').select(SUBJECT_COLUMNS).order('createdAt', { ascending: true }).order('id'), 'Loi doc subjects tu Supabase'),
    fetchAllRows(() => supabase.from('questions').select('subjectId').order('id'), 'Loi dem questions tu Supabase')
  ]);
  const counts = countRows.reduce((value, row) => {
    value[row.subjectId] = (value[row.subjectId] || 0) + 1;
    return value;
  }, {});
  return setCached('subjects-with-counts', subjects.map(subject => ({
    ...subject,
    questionCount: counts[subject.id] || 0
  })));
}

export async function getSubjectById(id) {
  if (!isSupabaseEnabled()) {
    const db = await readJsonDb();
    return db.subjects.find(subject => subject.id === id) || null;
  }
  return ensureSupabaseSuccess(
    await supabase.from('subjects').select(SUBJECT_COLUMNS).eq('id', id).maybeSingle(),
    'Loi doc subject tu Supabase'
  );
}

export async function getSubjectByName(name) {
  // So sánh trong JS thay vì ilike: ilike coi % và _ trong tên môn là wildcard
  const normalizedName = String(name || '').trim().toLowerCase();
  const subjects = isSupabaseEnabled()
    ? await fetchAllRows(() => supabase.from('subjects').select(SUBJECT_COLUMNS).order('id'), 'Loi kiem tra subject trung ten')
    : (await readJsonDb()).subjects;
  return subjects.find(subject => String(subject.name || '').trim().toLowerCase() === normalizedName) || null;
}

export async function insertSubject(subject) {
  if (!isSupabaseEnabled()) {
    return withJsonLock(async () => {
      const db = await readJsonDb();
      db.subjects.push(subject);
      await writeJsonDb(db);
      invalidateDbCache();
      return subject;
    });
  }
  const result = await supabase.from('subjects').insert(subject).select(SUBJECT_COLUMNS).single();
  if (result.error?.code === '23505') throw httpError(400, 'Môn học này đã tồn tại!');
  const inserted = ensureSupabaseSuccess(result, 'Loi tao subject tren Supabase');
  invalidateDbCache();
  return inserted;
}

export async function removeSubject(id) {
  if (!isSupabaseEnabled()) {
    return withJsonLock(async () => {
      const db = await readJsonDb();
      if (!db.subjects.some(subject => subject.id === id)) return false;
      db.subjects = db.subjects.filter(subject => subject.id !== id);
      db.questions = db.questions.filter(question => question.subjectId !== id);
      await writeJsonDb(db);
      invalidateDbCache();
      return true;
    });
  }
  const deleted = ensureSupabaseSuccess(
    await supabase.from('subjects').delete().eq('id', id).select('id').maybeSingle(),
    'Loi xoa subject tren Supabase'
  );
  invalidateDbCache();
  return Boolean(deleted);
}

export async function listQuestions({ subjectId = '', quizName = '', search = '', limit = 0, offset = 0 } = {}) {
  const pageLimit = Math.max(0, Number(limit) || 0);
  const pageOffset = Math.max(0, Number(offset) || 0);
  search = String(search || '');

  if (!isSupabaseEnabled()) {
    const db = await readJsonDb();
    const questions = db.questions
      .filter(question => !subjectId || question.subjectId === subjectId)
      .filter(question => !quizName || normalizeQuizName(question.quizName) === normalizeQuizName(quizName))
      .filter(question => questionMatchesSearch(question, search))
      .sort(compareQuestionsByQuizOrder);

    if (!pageLimit) return questions;
    return {
      items: questions.slice(pageOffset, pageOffset + pageLimit),
      total: questions.length
    };
  }

  const createRpcQuery = options => supabase.rpc('search_questions_v2', {
    p_subject_id: subjectId || null,
    p_quiz_name: quizName ? normalizeQuizName(quizName) : null,
    p_search: search.trim() || null
  }, options);
  const rpcResult = pageLimit
    ? await createRpcQuery({ count: 'exact' }).range(pageOffset, pageOffset + pageLimit - 1)
    : await collectPages(() => createRpcQuery());
  if (!rpcResult.error) {
    const items = rpcResult.data.map(normalizeQuestion);
    return pageLimit ? { items, total: rpcResult.count ?? items.length } : items;
  }

  const createTableQuery = () => {
    let tableQuery = supabase.from('questions').select(QUESTION_COLUMNS);
    if (subjectId) tableQuery = tableQuery.eq('subjectId', subjectId);
    if (quizName) tableQuery = tableQuery.eq('quizName', normalizeQuizName(quizName));
    return tableQuery.order('createdAt', { ascending: false }).order('id', { ascending: false });
  };

  if (search.trim()) {
    const rows = (await fetchAllRows(createTableQuery, 'Loi doc questions de tim kiem tu Supabase')).map(normalizeQuestion);
    const matchedRows = sortQuestionsByQuizOrder(rows.filter(question => questionMatchesSearch(question, search)));
    if (!pageLimit) return matchedRows;
    return {
      items: matchedRows.slice(pageOffset, pageOffset + pageLimit),
      total: matchedRows.length
    };
  }

  if (!pageLimit) {
    return sortQuestionsByQuizOrder((await fetchAllRows(createTableQuery, 'Loi doc questions tu Supabase')).map(normalizeQuestion));
  }
  let query = supabase.from('questions').select(QUESTION_COLUMNS, { count: 'exact' });
  if (subjectId) query = query.eq('subjectId', subjectId);
  if (quizName) query = query.eq('quizName', normalizeQuizName(quizName));
  query = query
    .order('createdAt', { ascending: false })
    .order('id', { ascending: false })
    .range(pageOffset, pageOffset + pageLimit - 1);
  const result = await query;
  const items = ensureSupabaseSuccess(result, 'Loi doc questions tu Supabase').map(normalizeQuestion);
  return { items, total: result.count ?? items.length };
}

export async function listQuestionCandidates(excludeId = '') {
  if (!isSupabaseEnabled()) {
    const db = await readJsonDb();
    return db.questions.filter(question => question.id !== excludeId).map(({ id, content }) => ({ id, content }));
  }
  return fetchAllRows(() => {
    let query = supabase.from('questions').select('id,content').order('id');
    if (excludeId) query = query.neq('id', excludeId);
    return query;
  }, 'Loi doc noi dung questions tu Supabase');
}

export async function getQuestionById(id) {
  if (!isSupabaseEnabled()) {
    const db = await readJsonDb();
    return db.questions.find(question => question.id === id) || null;
  }
  const question = ensureSupabaseSuccess(
    await supabase.from('questions').select(QUESTION_COLUMNS).eq('id', id).maybeSingle(),
    'Loi doc question tu Supabase'
  );
  return question ? normalizeQuestion(question) : null;
}

export async function insertQuestion(question) {
  const payload = toQuestionPayload(question);
  if (!isSupabaseEnabled()) {
    return withJsonLock(async () => {
      const db = await readJsonDb();
      db.questions.push(payload);
      await writeJsonDb(db);
      invalidateDbCache();
      return payload;
    });
  }
  const inserted = ensureSupabaseSuccess(
    await supabase.from('questions').insert(payload).select(QUESTION_COLUMNS).single(),
    'Loi tao question tren Supabase'
  );
  invalidateDbCache();
  return normalizeQuestion(inserted);
}

export async function updateQuestionById(id, changes) {
  if (!isSupabaseEnabled()) {
    return withJsonLock(async () => {
      const db = await readJsonDb();
      const index = db.questions.findIndex(question => question.id === id);
      if (index === -1) return null;
      db.questions[index] = { ...db.questions[index], ...changes };
      await writeJsonDb(db);
      invalidateDbCache();
      return db.questions[index];
    });
  }
  const updated = ensureSupabaseSuccess(
    await supabase.from('questions').update(changes).eq('id', id).select(QUESTION_COLUMNS).maybeSingle(),
    'Loi cap nhat question tren Supabase'
  );
  invalidateDbCache();
  return updated ? normalizeQuestion(updated) : null;
}

export async function removeQuestion(id) {
  if (!isSupabaseEnabled()) {
    return withJsonLock(async () => {
      const db = await readJsonDb();
      if (!db.questions.some(question => question.id === id)) return false;
      db.questions = db.questions.filter(question => question.id !== id);
      await writeJsonDb(db);
      invalidateDbCache();
      return true;
    });
  }
  const deleted = ensureSupabaseSuccess(
    await supabase.from('questions').delete().eq('id', id).select('id').maybeSingle(),
    'Loi xoa question tren Supabase'
  );
  invalidateDbCache();
  return Boolean(deleted);
}

function sortStatsQuizNames(stats) {
  const quizNamesBySubject = stats?.quizNamesBySubject || {};
  return {
    ...stats,
    quizNamesBySubject: Object.fromEntries(Object.entries(quizNamesBySubject).map(([subjectId, names]) => [
      subjectId,
      sortQuizNames(Array.isArray(names) ? names : [])
    ]))
  };
}

function buildQuestionStats(questions) {
  const countsBySubject = {};
  const quizSets = {};
  for (const question of questions) {
    countsBySubject[question.subjectId] = (countsBySubject[question.subjectId] || 0) + 1;
    if (!quizSets[question.subjectId]) quizSets[question.subjectId] = new Set();
    quizSets[question.subjectId].add(normalizeQuizName(question.quizName));
  }
  return {
    total: questions.length,
    countsBySubject,
    quizNamesBySubject: Object.fromEntries(Object.entries(quizSets).map(([subjectId, names]) => [
      subjectId,
      sortQuizNames(Array.from(names))
    ]))
  };
}

export async function getQuestionStatsData() {
  const cached = getCached('question-stats');
  if (cached) return cached;
  if (isSupabaseEnabled()) {
    const rpcResult = await supabase.rpc('get_question_stats');
    if (!rpcResult.error && rpcResult.data) return setCached('question-stats', sortStatsQuizNames(rpcResult.data));
    const rows = await fetchAllRows(
      () => supabase.from('questions').select('subjectId,quizName').order('id'),
      'Loi thong ke questions tu Supabase'
    );
    return setCached('question-stats', buildQuestionStats(rows));
  }
  const db = await readJsonDb();
  return setCached('question-stats', buildQuestionStats(db.questions));
}

export async function readDb() {
  if (!isSupabaseEnabled()) return readJsonDb();
  const [subjects, questions] = await Promise.all([
    fetchAllRows(
      () => supabase.from('subjects').select(SUBJECT_COLUMNS).order('createdAt', { ascending: true }).order('id'),
      'Loi doc subjects tu Supabase'
    ),
    fetchAllRows(
      () => supabase.from('questions').select(QUESTION_COLUMNS).order('createdAt', { ascending: true }).order('id'),
      'Loi doc questions tu Supabase'
    )
  ]);
  return { subjects, questions: questions.map(normalizeQuestion) };
}

/**
 * Toàn bộ câu hỏi, có cache (bị xóa khi có thao tác ghi). Kết quả dùng chung giữa các request,
 * không được sửa trực tiếp mảng/đối tượng trả về.
 */
export async function readAllQuestionsCached() {
  const cached = getCached('all-questions');
  if (cached) return cached;
  const { questions } = await readDb();
  return setCached('all-questions', Array.isArray(questions) ? questions : []);
}

export async function readSubjectImportDb(subjectId) {
  const [subject, questions] = await Promise.all([getSubjectById(subjectId), listQuestions({ subjectId })]);
  return { subjects: subject ? [subject] : [], questions };
}

export async function appendQuestions(questions = []) {
  const payload = Array.isArray(questions) ? questions.map(toQuestionPayload) : [];
  if (payload.length === 0) return [];
  if (!isSupabaseEnabled()) {
    return withJsonLock(async () => {
      const db = await readJsonDb();
      db.questions = [...db.questions, ...payload];
      await writeJsonDb(db);
      invalidateDbCache();
      return payload;
    });
  }
  const inserted = ensureSupabaseSuccess(
    await supabase.from('questions').upsert(payload, { onConflict: 'id' }).select(QUESTION_COLUMNS),
    'Loi import questions len Supabase'
  ).map(normalizeQuestion);
  invalidateDbCache();
  return inserted;
}

export async function writeDb(data) {
  return withJsonLock(async () => {
    await writeJsonDb(data);
    invalidateDbCache();
  });
}

export async function getDbHealth() {
  if (!isSupabaseEnabled()) return {
    storage: 'json', connected: false,
    message: 'SUPABASE_URL hoac SUPABASE_SERVICE_ROLE_KEY chua duoc cau hinh, dang dung db.json.'
  };
  const result = await supabase.from('subjects').select('id', { count: 'exact', head: true });
  return result.error
    ? { storage: 'supabase', connected: false, message: result.error.message }
    : { storage: 'supabase', connected: true, message: 'Da ket noi Supabase thanh cong.' };
}
