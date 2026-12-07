import { getSubjectByName, readAllQuestionsCached } from './dbService.js';
import { similarityRatio, similarityUpperBound } from '../utils/textSimilarity.js';
import { exceedsQuestionTextLimit, httpError, MAX_QUESTION_TEXT_CHARS } from '../utils/httpError.js';
import { safeFetchBuffer } from '../utils/safeFetch.js';
import { createHash } from 'node:crypto';

const MAX_SOLVE_QUESTIONS = Math.max(1, Number(process.env.MAX_SOLVE_QUESTIONS || 300));
// Đề bài sau chuẩn hóa ngắn hơn ngưỡng này bị coi là chung chung, cần đối chiếu thêm lựa chọn
const GENERIC_STEM_MAX_CHARS = 60;
// Câu nhiều phần so cả đoạn văn/mệnh đề: cùng bài đọc nhưng khác mệnh đề vẫn giống tới ~80%, nên cần ngưỡng chặt
const MULTI_PART_SIMILARITY_THRESHOLD = 0.9;
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
// Alias của Google luôn trỏ tới bản Gemini Flash mới nhất
const DEFAULT_GEMINI_MODEL = 'gemini-flash-latest';
// Mặc định: Flash-Lite trước (nhanh, ít quá tải; đủ tốt cho trắc nghiệm), Flash làm dự phòng
const DEFAULT_GEMINI_MODELS = 'gemini-flash-lite-latest,gemini-flash-latest';

const STORED_QUESTION_SIMILARITY_THRESHOLD = 0.5;
const IMAGE_URL_PATTERN = /https:\/\/[^\s<>'"]{1,2048}?\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^\s<>'"]{0,2048})?/gi;
const AUDIO_URL_PATTERN = /https:\/\/[^\s<>'"]{1,2048}?\.(?:mp3|m4a|aac|ogg|oga|wav|webm)(?:\?[^\s<>'"]{0,2048})?/gi;

function decodeEntities(value = '') {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtml(value = '') {
  return decodeEntities(value)
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeAudioKey(value = '') {
  const decoded = decodeEntities(value).trim();
  try {
    return decodeURIComponent(decoded);
  } catch (error) {
    return decoded;
  }
}

function isAudioUrl(value = '') {
  AUDIO_URL_PATTERN.lastIndex = 0;
  const matched = AUDIO_URL_PATTERN.test(String(value || '').trim());
  AUDIO_URL_PATTERN.lastIndex = 0;
  return matched;
}

function getTagAttribute(tag = '', name = '') {
  const match = String(tag || '').match(new RegExp(`\\s${name}=["']([^"']*)["']`, 'i'));
  return match ? decodeAudioKey(match[1]) : '';
}

function getLiteralTagAttribute(tag = '', name = '') {
  const match = String(tag || '').match(new RegExp(`\\s${name}=["']([^"']*)["']`, 'i'));
  return match ? decodeEntities(match[1]).trim() : '';
}

function isImageUrl(value = '') {
  IMAGE_URL_PATTERN.lastIndex = 0;
  const matched = IMAGE_URL_PATTERN.test(String(value || '').trim());
  IMAGE_URL_PATTERN.lastIndex = 0;
  return matched;
}

function extractImageKeys(value = '') {
  const html = String(value || '');
  const keys = [];
  let remaining = html.replace(/<!--\s*question-image-key:([\s\S]*?)-->/gi, (marker, encodedKey) => {
    const storedKey = decodeEntities(encodedKey).trim();
    try {
      keys.push(decodeURIComponent(storedKey));
    } catch (error) {
      keys.push(storedKey);
    }
    return ' ';
  });
  const markerKeys = keys.splice(0);
  const taggedSources = new Set();
  remaining = remaining.replace(/<img\b[^>]*>/gi, imageTag => {
    const source = getLiteralTagAttribute(imageTag, 'src');
    taggedSources.add(source);
    const hash = source.match(/\/([a-f0-9]{24})\.[a-z0-9]+(?:[?#]|$)/i)?.[1];
    if (hash) taggedSources.add('sha256:' + hash.toLowerCase());
    const storedKey = getLiteralTagAttribute(imageTag, 'data-image-key');
    if (storedKey) {
      try {
        keys.push(decodeURIComponent(storedKey));
      } catch (error) {
        keys.push(storedKey);
      }
      return ' ';
    }
    if (source) keys.push(source);
    return ' ';
  });
  const originalKeys = markerKeys.filter(key => key && !taggedSources.has(key) && !keys.includes(key));
  keys.push(...originalKeys);
  remaining = remaining.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi, (link, href) => {
    const source = decodeEntities(href).trim();
    if (taggedSources.has(source)) return ' ';
    if (originalKeys.length > 0 && /\/storage\/v1\/object\/public\//.test(source)) return ' ';
    if (isImageUrl(source)) keys.push(source);
    return ' ';
  });
  remaining.match(IMAGE_URL_PATTERN)?.forEach(source => {
    if (taggedSources.has(decodeEntities(source).trim())) return;
    if (originalKeys.length > 0 && /\/storage\/v1\/object\/public\//.test(source)) return;
    keys.push(decodeEntities(source).trim());
  });
  return [...new Set(keys.filter(Boolean))];
}

function removeImageUrls(value = '') {
  return String(value || '').replace(IMAGE_URL_PATTERN, ' ');
}

function removeImageMarkup(value = '') {
  return removeImageUrls(String(value || '')
    .replace(/<!--\s*question-image-key:[\s\S]*?-->/gi, ' ')
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/<a\b[^>]*href=["'][^"']+\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^"']*)?["'][^>]*>[\s\S]*?<\/a>/gi, ' '));
}

function extractAudioKeys(value = '') {
  const html = String(value || '');
  const keys = [];
  let remaining = html.replace(/<audio\b[\s\S]*?<\/audio>/gi, audioHtml => {
    const openingTag = audioHtml.match(/<audio\b[^>]*>/i)?.[0] || '';
    const storedKey = getTagAttribute(openingTag, 'data-audio-key');
    if (storedKey) {
      keys.push(storedKey);
      return ' ';
    }
    const audioSource = getTagAttribute(openingTag, 'src');
    if (audioSource) keys.push(audioSource);
    audioHtml.replace(/<source\b[^>]*>/gi, sourceTag => {
      const source = getTagAttribute(sourceTag, 'src');
      if (source) keys.push(source);
      return sourceTag;
    });
    return ' ';
  });
  remaining = remaining.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi, (link, href) => {
    const source = decodeAudioKey(href);
    if (isAudioUrl(source)) keys.push(source);
    return ' ';
  });
  remaining.match(AUDIO_URL_PATTERN)?.forEach(source => keys.push(decodeAudioKey(source)));
  return [...new Set(keys.filter(Boolean))];
}

function removeAudioUrls(value = '') {
  return String(value || '').replace(AUDIO_URL_PATTERN, ' ');
}

function hasSameAudioKeys(firstValue = '', secondValue = '') {
  const firstKeys = extractAudioKeys(firstValue);
  const secondKeys = extractAudioKeys(secondValue);
  if (firstKeys.length !== secondKeys.length) return false;
  return firstKeys.every((key, index) => key === secondKeys[index]);
}

function hasSameMediaKeyLists(firstKeys = [], secondKeys = []) {
  if (firstKeys.length !== secondKeys.length) return false;
  return firstKeys.every((key, index) => key === secondKeys[index]);
}

function removeAudioMarkup(value = '') {
  return removeAudioUrls(String(value || '')
    .replace(/<audio\b[\s\S]*?<\/audio>/gi, ' ')
    .replace(/<a\b[^>]*href=["'][^"']+\.(?:mp3|m4a|aac|ogg|oga|wav|webm)(?:\?[^"']*)?["'][^>]*>[\s\S]*?<\/a>/gi, ' '));
}

function extractQuestionStem(value = '') {
  const mediaFreeValue = removeImageMarkup(removeAudioMarkup(value));
  const lines = htmlToLines(mediaFreeValue);
  const stemLines = [];
  for (const line of lines) {
    if (/^\d+\s*[.)]\s+/i.test(line)) break;
    if (/^[A-Z]\s*[.)]\s+/i.test(line)) break;
    stemLines.push(line);
  }
  return (stemLines.join(' ') || stripHtml(mediaFreeValue)).replace(/\s+/g, ' ').trim();
}

function htmlToLines(value = '') {
  return decodeEntities(value)
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n')
    .replace(/<\/div\s*>/gi, '\n')
    .replace(/<\/li\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

// Kiểu câu điền vào chỗ trống [[n]] của Moodle: kéo thả chữ (ddwtos) và chọn từ danh sách (gapselect)
const GAP_QUESTION_TYPES = new Set(['ddwtos', 'gapselect']);

// Toàn bộ nội dung chữ (giữ xuống dòng), không cắt ở dòng "1. ..." như extractQuestionStem
function htmlToFullText(value = '') {
  return htmlToLines(value).join('\n').trim();
}

function uniqueTexts(values = []) {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))];
}

/**
 * Chuẩn hóa câu hỏi từ attempt LMS. kind:
 * - single: trắc nghiệm chọn một đáp án (answertext là các lựa chọn)
 * - composite: nhiều câu con dạng { question, answer } (định dạng review)
 * - match: các mệnh đề (type "stem") ghép với một trong các lựa chọn (type "choice")
 * - gaps: điền/kéo thả vào các ô [[n]] trong đề (ddwtos, gapselect)
 */
function normalizeQuestion(question = {}, index = 0) {
  const answers = Array.isArray(question.answertext) ? question.answertext : [];
  const questionHtml = String(question.questiontext || question.content || '').trim();
  const serializedQuestion = JSON.stringify(question);
  const imageKeys = extractImageKeys(questionHtml);
  const audioKeys = extractAudioKeys(questionHtml + ' ' + serializedQuestion);
  const type = String(question.type || '');
  const base = {
    id: question.id || null,
    slot: question.slot || index + 1,
    type,
    questionHtml,
    imageKeys,
    audioKeys
  };

  const isMatch = answers.some(answer => answer?.type === 'stem');
  if (isMatch) {
    const stemsHtml = answers.filter(answer => answer.type === 'stem').map(answer => String(answer.answer || answer.text || ''));
    const parts = stemsHtml.map(htmlToFullText);
    const choices = uniqueTexts(answers.filter(answer => answer.type === 'choice').map(answer => stripHtml(answer.answer || answer.text || '')));
    return {
      ...base,
      // Ảnh/âm thanh của câu ghép thường nằm trong từng mệnh đề, không nằm trong đề chính
      imageKeys: extractImageKeys([questionHtml, ...stemsHtml].join('\n')),
      audioKeys: extractAudioKeys([questionHtml, ...stemsHtml].join('\n')),
      kind: 'match',
      questiontext: htmlToFullText(questionHtml),
      parts,
      choices,
      answers: choices.map(text => ({ id: null, label: '', text, questionText: '' })),
      isComposite: true
    };
  }

  const gapLabels = Array.isArray(question.gaps) && question.gaps.length > 0
    ? question.gaps.map(gap => ({ label: String(gap.label), group: gap.group ?? null }))
    : [...questionHtml.matchAll(/\[\[(\d+)\]\]/g)].map(match => ({ label: match[1], group: null }));
  if (GAP_QUESTION_TYPES.has(type) || (gapLabels.length > 0 && /\[\[\d+\]\]/.test(questionHtml))) {
    const options = answers.map(answer => ({
      id: answer.id || null,
      label: '',
      text: stripHtml(answer.answer || answer.text || ''),
      group: answer.group ?? null,
      questionText: ''
    })).filter(option => option.text);
    return {
      ...base,
      kind: 'gaps',
      questiontext: htmlToFullText(questionHtml),
      gaps: gapLabels,
      // Mỗi lựa chọn chỉ dùng được một lần, trừ khi LMS đánh dấu infinite
      reusableOptions: answers.some(answer => answer.infinite === true),
      answers: options,
      isComposite: true
    };
  }

  const normalizedAnswers = answers.map((answer, answerIndex) => ({
    id: answer.id || null,
    label: String.fromCharCode(65 + answerIndex),
    text: stripHtml(answer.answer || answer.text || ''),
    questionText: stripHtml(answer.question || '')
  })).filter(answer => answer.text || answer.questionText);
  const isComposite = normalizedAnswers.some(answer => answer.questionText);
  return {
    ...base,
    kind: isComposite ? 'composite' : 'single',
    questiontext: extractQuestionStem(questionHtml),
    answers: normalizedAnswers,
    isComposite
  };
}

function formatGapGroups(question) {
  const groups = new Set([...question.gaps.map(gap => gap.group), ...question.answers.map(option => option.group)].filter(group => group !== null));
  return groups.size > 1;
}

function buildQuestionPrompt(question) {
  const header = `Cau ${question.slot} (id: ${question.id || 'N/A'})`;
  if (question.kind === 'gaps') {
    const showGroups = formatGapGroups(question);
    const text = question.questiontext.replace(/\[\[(\d+)\]\]/g, '[O TRONG $1]');
    const gaps = question.gaps.map(gap => `O trong ${gap.label}` + (showGroups && gap.group !== null ? ` (nhom ${gap.group})` : '')).join(', ');
    const options = question.answers.map(option => `- ${option.text}` + (showGroups && option.group !== null ? ` (nhom ${option.group})` : '')).join('\n');
    return `${header} - cau keo tha/dien vao o trong:\n${text}\n` +
      `Can dien: ${gaps}.\n` +
      (showGroups ? 'Moi o trong chi nhan lua chon cung nhom.\n' : '') +
      (question.reusableOptions ? '' : 'Moi lua chon chi duoc dung toi da mot lan.\n') +
      `Cac lua chon (chep dung nguyen van khi tra loi):\n${options}`;
  }
  if (question.kind === 'match') {
    const parts = question.parts.map((part, partIndex) => (/^\d+\s*[.)]/.test(part) ? part : `${partIndex + 1}. ${part}`)).join('\n');
    return `${header} - cau ghep: moi menh de chon dung mot lua chon:\n${question.questiontext}\n` +
      `Cac menh de:\n${parts}\n` +
      `Lua chon cho moi menh de (chep dung nguyen van): ${question.choices.join(' | ')}`;
  }
  if (question.kind === 'composite') {
    const parts = question.answers
      .filter(answer => answer.questionText)
      .map(answer => answer.questionText)
      .join('\n');
    return `${header} - cau nhieu phan:\n${question.questiontext}\nCac cau con va lua chon:\n${parts}`;
  }
  const answers = question.answers.map(answer => `${answer.label}. ${answer.text}`).join('\n');
  return `${header}: ${question.questiontext}\n${answers}`;
}

function buildPrompt(questions = []) {
  const questionText = questions.map(buildQuestionPrompt).join('\n\n');

  return `Ban la tro ly hoc tap. Hay tra loi cac cau hoi trac nghiem sau bang tieng Viet.\n` +
    `Chi tra ve JSON hop le, khong markdown, khong chu ngoai JSON.\n` +
    `Khong dung dau phay cuoi mang/object.\n` +
    `Cau truc bat buoc: {"answers":[{"slot":1,"questionId":123,"answerLabel":"A","answerText":"noi dung dap an","confidence":0.8,"explanation":"giai thich"}]}\n` +
    `Giu nguyen slot va questionId dung nhu de bai da gui, khong danh so lai tu 1.\n` +
    `Voi cau thong thuong: tra answerLabel va answerText cua mot dap an dung.\n` +
    `Voi cau nhieu phan, cau ghep va cau keo tha/dien o trong: de answerLabel rong; answerText liet ke day du dap an ` +
    `cho tung cau con/menh de/o trong theo thu tu, dang "1. <lua chon chep nguyen van>\\n2. ..."; explanation giai thich ngan gon tung muc.\n` +
    `Khong can tra answerId. Neu khong chac, van chon dap an hop ly nhat.\n\n${questionText}`;
}

function normalizeStoredQuestionForCompare(content = '') {
  return String(content || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/^\s*cau\s*\d+\s*[:.\-\)]?/i, '')
    .replace(/\b\d+\s*\/\s*\d+\s*(diem|point|points)\b/gi, '')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function isMultiPartQuestion(question = {}) {
  return Boolean(question.kind) && question.kind !== 'single';
}

function getQuestionCompareText(question = {}) {
  if (question.kind === 'match') return [question.questiontext, ...question.parts].join(' ');
  if (question.kind === 'gaps') return question.questiontext;
  if (question.kind === 'composite') {
    return [extractQuestionStem(question.questionHtml || ''), ...question.answers.map(answer => answer.questionText)].join(' ');
  }
  return extractQuestionStem(question.questionHtml || question.questiontext || '');
}

// Toàn bộ chữ của câu đã lưu (cả các câu con sau <hr>), bỏ ảnh/âm thanh: dùng để so câu nhiều phần
function extractStoredFullText(content = '') {
  return removeImageUrls(removeAudioUrls(htmlToLines(removeImageMarkup(removeAudioMarkup(content))).join(' ')))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractStoredQuestionText(content = '') {
  const baseContent = String(content || '').split(/<div>\s*<hr\b[^>]*>/i)[0];
  const lines = htmlToLines(baseContent);
  const questionLines = [];
  for (const line of lines) {
    if (/^[A-Z]\s*[\.)]\s+/i.test(line)) break;
    if (/^(Đáp án đúng là|Dap an dung la)\s*:/i.test(line)) break;
    if (/^Vì\s*:/i.test(line)) break;
    if (/^Vi\s*:/i.test(line)) break;
    if (/^Tham khảo\s*:/i.test(line)) break;
    if (/^Tham khao\s*:/i.test(line)) break;
    questionLines.push(line);
  }
  return removeImageUrls(removeAudioUrls(questionLines.join(' ') || stripHtml(content))).replace(/\s+/g, ' ').trim();
}

function extractStoredCorrectAnswer(answerText = '') {
  const cleanAnswer = stripHtml(answerText || '');
  const match = cleanAnswer.match(/(?:Đáp án đúng là|Dap an dung la)\s*:\s*([^\n]+)/i);
  return (match?.[1] || cleanAnswer.split('\n')[0] || '').trim();
}

function formatStoredAnswer(answerText = '') {
  return htmlToLines(answerText).join('\n') || stripHtml(answerText);
}

function findMatchingOption(question = {}, correctAnswerText = '') {
  const cleanCorrect = stripHtml(correctAnswerText || '').trim();
  if (!cleanCorrect) return null;
  const normalizedCorrect = normalizeStoredQuestionForCompare(cleanCorrect);
  return question.answers?.find(option => {
    const normalizedOption = normalizeStoredQuestionForCompare(option.text);
    return normalizedOption && (
      normalizedOption === normalizedCorrect ||
      normalizedCorrect.includes(normalizedOption) ||
      normalizedOption.includes(normalizedCorrect)
    );
  }) || null;
}

// Dữ liệu so sánh của câu hỏi trong DB được tính một lần cho mỗi bản cache của danh sách câu hỏi
const preparedStoredQuestionsCache = new WeakMap();

function prepareStoredQuestions(storedQuestions = []) {
  let prepared = preparedStoredQuestionsCache.get(storedQuestions);
  if (!prepared) {
    prepared = storedQuestions.map(storedQuestion => ({
      storedQuestion,
      imageKeys: extractImageKeys(storedQuestion.content || ''),
      audioKeys: extractAudioKeys(storedQuestion.content || ''),
      compareText: normalizeStoredQuestionForCompare(extractStoredQuestionText(storedQuestion.content || '')),
      fullCompareText: normalizeStoredQuestionForCompare(extractStoredFullText(storedQuestion.content || ''))
    }));
    preparedStoredQuestionsCache.set(storedQuestions, prepared);
  }
  return prepared;
}

function findStoredAnswer(question = {}, preparedStoredQuestions = []) {
  // Câu nhiều phần (ghép, kéo thả, nhiều câu con): so toàn bộ nội dung, vì câu hướng dẫn
  // ("Look at the text in each question...") thường giống hệt nhau giữa các câu khác nhau
  const isMultiPart = isMultiPartQuestion(question);
  const questionCompareText = normalizeStoredQuestionForCompare(
    isMultiPart ? removeImageUrls(removeAudioUrls(getQuestionCompareText(question))) : getQuestionCompareText(question)
  );
  if (!questionCompareText) return null;
  const similarityThreshold = question.audioKeys.length > 0
    ? 0.85
    : isMultiPart ? MULTI_PART_SIMILARITY_THRESHOLD : STORED_QUESTION_SIMILARITY_THRESHOLD;
  const needsOptionCheck = questionCompareText.length < GENERIC_STEM_MAX_CHARS
    && !isMultiPart
    && question.answers.length > 0;
  let bestMatch = null;

  for (const { storedQuestion, imageKeys, audioKeys, compareText: stemCompareText, fullCompareText } of preparedStoredQuestions) {
    const sameSourceId = question.id !== null && question.id !== undefined
      && storedQuestion.sourceId !== null && storedQuestion.sourceId !== undefined
      && String(question.id) === String(storedQuestion.sourceId);
    // Cùng mã câu hỏi LMS thì không cần so link ảnh/audio: câu import trước đây có thể đã mất link gốc
    // (link dạng chữ bị thay bằng link Supabase), nhưng vẫn phải giống nội dung ở bước dưới
    if (!sameSourceId) {
      if (!hasSameMediaKeyLists(question.imageKeys, imageKeys)) continue;
      if (!hasSameMediaKeyLists(question.audioKeys, audioKeys)) continue;
    }
    const compareText = isMultiPart ? fullCompareText : stemCompareText;
    // Bỏ qua sớm khi cận trên của độ giống không thể vượt ngưỡng hoặc kết quả tốt nhất hiện có
    const upperBound = similarityUpperBound(questionCompareText, compareText);
    if (upperBound < similarityThreshold) continue;
    if (bestMatch && upperBound + 0.02 <= bestMatch.score) continue;
    const similarity = similarityRatio(questionCompareText, compareText);
    if (similarity < similarityThreshold) continue;
    // Đề ngắn/chung chung ("Phát biểu nào sau đây là ĐÚNG?") trùng ở rất nhiều câu khác nhau:
    // chỉ nhận khi đáp án đã lưu khớp một lựa chọn của câu hiện tại
    if (needsOptionCheck && !sameSourceId
      && !findMatchingOption(question, extractStoredCorrectAnswer(storedQuestion.answer || ''))) continue;
    const score = similarity + (sameSourceId ? 0.02 : 0);
    if (!bestMatch || score > bestMatch.score) {
      bestMatch = { storedQuestion, similarity, score };
    }
  }
  if (!bestMatch) return null;

  const correctAnswerText = extractStoredCorrectAnswer(bestMatch.storedQuestion.answer || '');
  // Câu nhiều phần không có "một lựa chọn đúng" để gắn nhãn A/B/C
  const matchedOption = isMultiPart ? null : findMatchingOption(question, correctAnswerText);
  return {
    slot: question.slot,
    questionId: question.id,
    questionText: question.questiontext,
    questionHtml: question.questionHtml || '',
    source: 'database',
    answerLabel: matchedOption?.label || '',
    answerId: matchedOption?.id || null,
    answerText: matchedOption?.text || correctAnswerText,
    fullAnswerHtml: String(bestMatch.storedQuestion.answer || ''),
    fullAnswerText: formatStoredAnswer(bestMatch.storedQuestion.answer || ''),
    confidence: Number(bestMatch.similarity.toFixed(2)),
    explanation: question.audioKeys?.length > 0
      ? 'Tìm thấy câu hỏi trong Lesson Outline theo nội dung và URL âm thanh.'
      : question.imageKeys?.length > 0
        ? 'Tìm thấy câu hỏi trong Lesson Outline theo nội dung và URL hình ảnh.'
      : 'Tìm thấy câu hỏi trùng trong ngân hàng câu hỏi theo nội dung câu hỏi.'
  };
}

function getCourseSubjectName(payload = {}) {
  if (typeof payload.subjectName === 'string' && payload.subjectName.trim()) return payload.subjectName.trim();
  const course = payload.course && typeof payload.course === 'object' ? payload.course : {};
  const courseName = String(course.name || course.fullname || '').trim();
  if (courseName) return courseName;
  // Cùng cách đặt tên môn như lúc extension import câu hỏi review
  return course.id ? `Môn học ${course.id}` : '';
}

/**
 * Xác định phạm vi tìm câu hỏi theo tên môn (course.name trong dữ liệu attempt của LMS):
 * - subject: môn đã có trong hệ thống, chỉ tìm câu hỏi thuộc môn đó
 * - new_subject: môn chưa có, không tìm trong hệ thống (toàn bộ dùng AI)
 * - all: dữ liệu không có thông tin môn, tìm trên toàn bộ ngân hàng câu hỏi
 */
async function resolveSubjectScope(payload = {}) {
  const subjectName = getCourseSubjectName(payload);
  if (!subjectName) return { type: 'all', subjectId: null, subjectName: '' };
  const subject = await getSubjectByName(subjectName);
  return subject
    ? { type: 'subject', subjectId: subject.id, subjectName: subject.name }
    : { type: 'new_subject', subjectId: null, subjectName };
}

async function findStoredAnswers(questions = [], scope = { type: 'all' }) {
  if (scope.type === 'new_subject') return { matchedAnswers: [], unansweredQuestions: questions };
  const allPrepared = prepareStoredQuestions(await readAllQuestionsCached());
  const preparedStoredQuestions = scope.type === 'subject'
    ? allPrepared.filter(item => item.storedQuestion.subjectId === scope.subjectId)
    : allPrepared;
  const matchedAnswers = [];
  const unansweredQuestions = [];
  for (const question of questions) {
    const storedAnswer = findStoredAnswer(question, preparedStoredQuestions);
    if (storedAnswer) matchedAnswers.push(storedAnswer);
    else unansweredQuestions.push(question);
  }
  return { matchedAnswers, unansweredQuestions };
}

function createUnavailableAudioAnswer(question = {}, reason = '') {
  return {
    slot: question.slot,
    questionId: question.id,
    questionText: question.questiontext,
    questionHtml: question.questionHtml || '',
    source: 'unavailable',
    answerLabel: '',
    answerId: null,
    answerText: 'Chưa có thông tin trong Lesson Outline.',
    confidence: null,
    explanation: reason
  };
}

// ---------------- Câu nghe: cho AI nghe audio ----------------
// Câu nghe chưa có trong ngân hàng: tải file audio trong đề, gửi kèm cho Gemini để nó chép lại lời
// bài nghe (transcript) và trả lời. Mỗi câu nghe là một lần gọi (một request chỉ chứa được ~20 MB).
const AUDIO_AI_ENABLED = String(process.env.AUDIO_AI_ENABLED || 'true').trim().toLowerCase() !== 'false';
// Dữ liệu base64 to hơn ~33%, nên tổng audio thô của một câu giữ dưới ~14 MB
const AUDIO_AI_MAX_BYTES = Math.max(1024 * 1024, readNonNegativeIntEnv('AUDIO_AI_MAX_BYTES', 14 * 1024 * 1024));
const AUDIO_AI_CONCURRENCY = Math.max(1, readNonNegativeIntEnv('AUDIO_AI_CONCURRENCY', 2));
const AUDIO_AI_MAX_OUTPUT_TOKENS = Math.max(1024, readNonNegativeIntEnv('AUDIO_AI_MAX_OUTPUT_TOKENS', 8192));
// Kết quả nghe audio được nhớ tạm để bấm lại không tốn thêm quota
const AUDIO_ANSWER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AUDIO_ANSWER_CACHE_MAX = 200;
const audioAnswerCache = new Map();

const AUDIO_MIME_BY_EXTENSION = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm' };

function getAudioMimeType(contentType = '', url = '') {
  if (contentType.startsWith('audio/')) return contentType;
  let extension = '';
  try {
    extension = new URL(url).pathname.split('.').pop().toLowerCase();
  } catch (error) {
    extension = '';
  }
  return AUDIO_MIME_BY_EXTENSION[extension] || 'audio/mpeg';
}

async function downloadQuestionAudio(question) {
  const files = [];
  let totalBytes = 0;
  for (const url of question.audioKeys) {
    if (!/^https:\/\//i.test(url)) throw new Error('link audio không phải HTTPS');
    const remainingBytes = AUDIO_AI_MAX_BYTES - totalBytes;
    if (remainingBytes <= 0) throw new Error(`tổng audio vượt ${Math.round(AUDIO_AI_MAX_BYTES / 1024 / 1024)} MB`);
    const { data, contentType } = await safeFetchBuffer(url, {
      maxBytes: remainingBytes,
      timeoutMs: 30000,
      userAgent: 'lesson-outline-audio-ai/1.0',
      isAllowedContentType: type => !type || type.startsWith('audio/') || type === 'application/octet-stream' || type === 'video/mp4' || type === 'video/webm'
    });
    totalBytes += data.length;
    files.push({ inline_data: { mime_type: getAudioMimeType(contentType, url), data: data.toString('base64') } });
  }
  return files;
}

function buildAudioPrompt(question, fileCount) {
  return `Ban la tro ly hoc tap. Day la cau NGHE: hay nghe ${fileCount} file am thanh dinh kem ` +
    `(dung thu tu xuat hien trong de, vd. Intro roi Content) roi tra loi.\n` +
    `Chi tra ve JSON hop le, khong markdown, khong chu ngoai JSON.\n` +
    `Cau truc bat buoc: {"transcript":"chep lai day du loi trong bai nghe, giu nguyen ngon ngu goc",` +
    `"answers":[{"slot":1,"questionId":123,"answerLabel":"A","answerText":"noi dung dap an","confidence":0.8,` +
    `"explanation":"trich nguyen van cau trong bai nghe lam bang chung, kem giai thich ngan bang tieng Viet"}]}\n` +
    `Giu nguyen slot va questionId nhu de bai.\n` +
    `Voi cau thong thuong: tra answerLabel va answerText cua mot dap an dung.\n` +
    `Voi cau nhieu phan/cau ghep/keo tha: de answerLabel rong; answerText liet ke dap an tung muc theo thu tu, ` +
    `dang "1. <lua chon chep nguyen van>\\n2. ..."; explanation trich bang chung cho tung muc.\n` +
    `Neu khong nghe ro, van chon dap an hop ly nhat va ha confidence.\n\n${buildQuestionPrompt(question)}`;
}

function getAudioCacheKey(question) {
  return createHash('sha256')
    .update(JSON.stringify([question.audioKeys, question.questiontext, question.answers.map(answer => answer.text), question.parts || []]))
    .digest('hex');
}

function readAudioAnswerCache(key) {
  const entry = audioAnswerCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    audioAnswerCache.delete(key);
    return null;
  }
  return entry.value;
}

function writeAudioAnswerCache(key, value) {
  if (audioAnswerCache.size >= AUDIO_ANSWER_CACHE_MAX) audioAnswerCache.delete(audioAnswerCache.keys().next().value);
  audioAnswerCache.set(key, { value, expiresAt: Date.now() + AUDIO_ANSWER_CACHE_TTL_MS });
}

/**
 * Trả lời một câu nghe bằng cách cho Gemini nghe audio. Trả về { answers, provider } hoặc { error }.
 */
async function solveAudioQuestion(question, deadline) {
  const cacheKey = getAudioCacheKey(question);
  const cached = readAudioAnswerCache(cacheKey);
  if (cached) return cached;

  let mediaParts;
  try {
    mediaParts = await downloadQuestionAudio(question);
  } catch (error) {
    return { error: `Không tải được audio của câu ${question.slot}: ${error.message}` };
  }

  const result = await askGemini(buildAudioPrompt(question, mediaParts.length), deadline, {
    mediaParts,
    maxOutputTokens: AUDIO_AI_MAX_OUTPUT_TOKENS
  });
  const rawAnswers = Array.isArray(result.parsed?.answers) ? result.parsed.answers : [];
  if (rawAnswers.length === 0) {
    return { error: `AI không nghe được câu ${question.slot}. ${result.errors.join(' | ')}`.trim() };
  }
  const transcript = String(result.parsed.transcript || '').trim().slice(0, 20000);
  const value = {
    provider: result.provider,
    answers: normalizeAiAnswers(rawAnswers.slice(0, 1), [question]).map(answer => ({ ...answer, fromAudio: true, transcript }))
  };
  writeAudioAnswerCache(cacheKey, value);
  return value;
}

async function solveAudioQuestions(questions = []) {
  const deadline = Date.now() + GEMINI_TOTAL_TIMEOUT_MS;
  const results = await runWithConcurrency(questions, AUDIO_AI_CONCURRENCY, async question => ({
    question,
    ...(await solveAudioQuestion(question, deadline))
  }));
  return {
    answers: results.flatMap(result => result.answers || []),
    unavailable: results.filter(result => result.error).map(result => createUnavailableAudioAnswer(result.question, result.error)),
    errors: results.filter(result => result.error).map(result => result.error),
    provider: results.find(result => result.provider)?.provider || null
  };
}

function getGeminiModels() {
  const models = process.env.GEMINI_MODELS || process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODELS;
  return models.split(',').map(model => model.trim()).filter(Boolean);
}

function getGeminiApiKey() {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
}

// Model đã bị Google gỡ (404) thì bỏ qua ở các request sau, khỏi tốn một lần gọi lỗi
const unavailableGeminiModels = new Set();
// Lỗi tạm thời phía Google (quá tải, hết quota theo phút, timeout): thử lại / đổi model sẽ có thể thành công
const TRANSIENT_GEMINI_STATUSES = new Set([429, 500, 502, 503, 504]);
// Biến môi trường để trống hoặc không phải số thì dùng mặc định (Number('') = 0 sẽ âm thầm tắt tính năng)
function readNonNegativeIntEnv(name, defaultValue) {
  const raw = String(process.env[name] ?? '').trim();
  const value = Number(raw);
  return raw !== '' && Number.isInteger(value) && value >= 0 ? value : defaultValue;
}

// Số vòng thử lại (mỗi vòng thử lần lượt mọi model một lần) và số model dự phòng lấy thêm từ Google
const GEMINI_RETRIES = readNonNegativeIntEnv('GEMINI_RETRIES', 2);
const GEMINI_MAX_FALLBACK_MODELS = readNonNegativeIntEnv('GEMINI_MAX_FALLBACK_MODELS', 3);
// Mỗi lần gọi AI tối đa "6 điểm" câu hỏi (câu thường 1, câu nhiều phần 3), chạy song song tối đa 3 lần gọi.
// Không để quá nhiều lần gọi cùng lúc vì gói miễn phí của Gemini giới hạn số request mỗi phút.
const GEMINI_BATCH_WEIGHT = Math.max(1, readNonNegativeIntEnv('GEMINI_BATCH_WEIGHT', 6));
const GEMINI_CONCURRENCY = Math.max(1, readNonNegativeIntEnv('GEMINI_CONCURRENCY', 3));
// Extension chờ tối đa 180s, nên toàn bộ lượt hỏi AI phải xong trước đó
const GEMINI_TOTAL_TIMEOUT_MS = Math.max(10000, Number(process.env.AI_TOTAL_TIMEOUT_MS || process.env.GEMINI_TOTAL_TIMEOUT_MS || 150000));
const MODEL_LIST_CACHE_MS = 60 * 60 * 1000;
let modelListCache = null;

function compareVersionsDesc(first, second) {
  const firstParts = first.split('.').map(Number);
  const secondParts = second.split('.').map(Number);
  for (let index = 0; index < Math.max(firstParts.length, secondParts.length); index += 1) {
    const difference = (secondParts[index] || 0) - (firstParts[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function sortByVersion(modelNames, pattern) {
  return modelNames
    .map(name => ({ name, version: name.match(pattern)?.[1] }))
    .filter(item => item.version)
    .sort((first, second) => compareVersionsDesc(first.version, second.version))
    .map(item => item.name);
}

/**
 * Thứ tự model dự phòng: xen kẽ Flash và Flash-Lite từ bản mới nhất, rồi tới các alias.
 * Khi Google quá tải, Flash-Lite (nhẹ, nhanh) thường vẫn còn chỗ nên cần được thử sớm.
 */
function rankFallbackModels(modelNames = []) {
  const usable = modelNames.filter(name => !unavailableGeminiModels.has(name));
  const flash = sortByVersion(usable, /^gemini-(\d+(?:\.\d+)*)-flash$/);
  const flashLite = sortByVersion(usable, /^gemini-(\d+(?:\.\d+)*)-flash-lite$/);
  const interleaved = [];
  for (let index = 0; index < Math.max(flash.length, flashLite.length); index += 1) {
    if (flash[index]) interleaved.push(flash[index]);
    if (flashLite[index]) interleaved.push(flashLite[index]);
  }
  const aliases = [DEFAULT_GEMINI_MODEL, 'gemini-flash-lite-latest'].filter(name => usable.includes(name));
  return [...new Set([...interleaved, ...aliases])];
}

/**
 * Hỏi Google danh sách model còn dùng được (cache 1 giờ).
 */
async function listGeminiModels(apiKey) {
  if (modelListCache && modelListCache.expiresAt > Date.now()) return modelListCache.promise;
  const promise = (async () => {
    const response = await fetch(`${GEMINI_API_BASE_URL}/models?pageSize=1000`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`Gemini ListModels lỗi ${response.status}`);
    return (data?.models || [])
      .filter(model => (model.supportedGenerationMethods || []).includes('generateContent'))
      .map(model => String(model.name || '').replace(/^models\//, ''));
  })();
  modelListCache = { promise, expiresAt: Date.now() + MODEL_LIST_CACHE_MS };
  promise.catch(() => { modelListCache = null; });
  return promise;
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransientGeminiError(error) {
  return error.transient === true || TRANSIENT_GEMINI_STATUSES.has(error.status);
}

// Model hết quota lâu (vd. gói miễn phí Gemini: 20 request/ngày) thì tạm bỏ qua tới lúc quota reset,
// không thử lại: thử lại chỉ đốt thêm quota và thời gian. Lưu theo "nhà cung cấp:model".
const modelCooldowns = new Map();
const MIN_QUOTA_COOLDOWN_MS = 15000;

function isModelCoolingDown(name, model) {
  const key = `${name}:${model}`;
  const until = modelCooldowns.get(key);
  if (!until) return false;
  if (until <= Date.now()) {
    modelCooldowns.delete(key);
    return false;
  }
  return true;
}

// "Please retry in 3h53m52.44s"
function parseRetryDelayMs(text = '') {
  const match = String(text).match(/(?:retry|try again) in\s+((?:\d+(?:\.\d+)?[hms]\s*)+)/i);
  if (!match) return null;
  let totalMs = 0;
  for (const [, value, unit] of match[1].matchAll(/(\d+(?:\.\d+)?)([hms])/gi)) {
    totalMs += Number(value) * { h: 3600000, m: 60000, s: 1000 }[unit.toLowerCase()];
  }
  return totalMs > 0 ? Math.round(totalMs) : null;
}

function formatDuration(ms) {
  const minutes = Math.ceil(ms / 60000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}` : `${minutes} phút`;
}

// Trả về thời gian cần tạm khóa model nếu lỗi là "hết quota" lâu; null nếu không phải
function getQuotaCooldownMs(error) {
  if (error.status !== 429 || !/quota|exceeded/i.test(error.message || '')) return null;
  const retryDelayMs = parseRetryDelayMs(error.message);
  if (retryDelayMs !== null) return retryDelayMs >= MIN_QUOTA_COOLDOWN_MS ? retryDelayMs : null;
  // Không ghi thời gian: hết quota theo ngày thì khóa 1 giờ, còn lại coi là lỗi tạm thời
  return /per day|perday|daily/i.test(error.message) ? 60 * 60 * 1000 : null;
}

/**
 * Thử lần lượt các model của một nhà cung cấp AI theo từng vòng: mỗi vòng thử mỗi model một lần
 * (gặp quá tải/timeout thì chuyển ngay sang model khác), hết vòng mới chờ rồi thử lại. Dừng ở deadline.
 */
async function askWithModels({ name, apiKey, models, unavailableModels, loadMoreModels, call, retries, deadline, prompt }) {
  const errors = [];
  const failed = (message) => {
    if (message) errors.push(message);
    return { parsed: null, provider: null, errors };
  };
  // Model trả lỗi không phải tạm thời (vd. JSON hỏng) thì bỏ qua trong request này
  const skippedModels = new Set();
  let candidates = models.filter(model => !unavailableModels.has(model) && !isModelCoolingDown(name, model));
  let moreModelsLoaded = !loadMoreModels;

  const addMoreModels = async () => {
    if (moreModelsLoaded) return;
    moreModelsLoaded = true;
    try {
      const extraModels = (await loadMoreModels()).filter(model => !candidates.includes(model));
      if (extraModels.length > 0) console.warn(`[${name}] Thêm model dự phòng: ${extraModels.join(', ')}`);
      candidates = [...candidates, ...extraModels];
    } catch (error) {
      errors.push(`Tự tìm model ${name} dự phòng: ${error.message}`);
    }
  };

  if (candidates.length === 0) await addMoreModels();

  for (let round = 0; round <= retries; round += 1) {
    if (round > 0) {
      const delayMs = Math.min(2000 * 2 ** (round - 1), 8000) + Math.floor(Math.random() * 500);
      if (deadline - Date.now() - delayMs < 5000) break;
      console.warn(`[${name}] Mọi model đều lỗi tạm thời, thử lại vòng ${round + 1} sau ${delayMs}ms`);
      await wait(delayMs);
    }

    let attempted = false;
    // candidates có thể được nối thêm model dự phòng ngay trong vòng lặp
    for (let index = 0; index < candidates.length; index += 1) {
      const model = candidates[index];
      if (unavailableModels.has(model) || skippedModels.has(model) || isModelCoolingDown(name, model)) continue;
      const remainingMs = deadline - Date.now();
      if (remainingMs < 5000) return failed(`${name}: hết thời gian chờ AI.`);

      attempted = true;
      const provider = { name, model, apiKey };
      try {
        const parsed = extractJsonObject(await call(provider, prompt, remainingMs - 2000));
        return { parsed, provider, errors };
      } catch (error) {
        const label = `${name} (${model})${round > 0 ? ` vòng ${round + 1}` : ''}`;
        const cooldownMs = getQuotaCooldownMs(error);
        if (cooldownMs !== null) {
          modelCooldowns.set(`${name}:${model}`, Date.now() + cooldownMs);
          console.warn(`[${name}] ${model} hết quota, tạm bỏ qua ${formatDuration(cooldownMs)}.`);
          errors.push(`${label}: hết quota miễn phí, tạm bỏ qua model này khoảng ${formatDuration(cooldownMs)}.`);
          await addMoreModels();
          continue;
        }
        errors.push(`${label}: ${error.message}`);
        if (error.status === 404) {
          unavailableModels.add(model);
        } else if (error.fatal || [400, 401, 403].includes(error.status)) {
          // Sai key, thiếu quyền, bị chặn theo vị trí, request không hợp lệ: đổi model hay thử lại cũng không giúp được
          return failed();
        } else if (!isTransientGeminiError(error)) {
          skippedModels.add(model);
        }
        await addMoreModels();
      }
    }
    if (!attempted) break;
  }

  return failed();
}

async function askGemini(prompt, deadline, callOptions = {}) {
  const apiKey = getGeminiApiKey();
  return askWithModels({
    name: 'Gemini',
    apiKey,
    models: getGeminiModels(),
    unavailableModels: unavailableGeminiModels,
    loadMoreModels: GEMINI_MAX_FALLBACK_MODELS > 0
      ? async () => rankFallbackModels(await listGeminiModels(apiKey)).slice(0, GEMINI_MAX_FALLBACK_MODELS)
      : null,
    call: (provider, text, maxTimeoutMs) => callAiProvider(provider, text, maxTimeoutMs, callOptions),
    retries: GEMINI_RETRIES,
    deadline,
    prompt
  });
}

function hasAnyAiProvider() {
  return Boolean(getGeminiApiKey());
}

async function askAi(prompt) {
  return askGemini(prompt, Date.now() + GEMINI_TOTAL_TIMEOUT_MS);
}


function getGeminiTimeoutMs() {
  const timeout = Number(process.env.GEMINI_TIMEOUT_MS || 60000);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : 60000;
}

function getGeminiMaxOutputTokens() {
  const maxTokens = Number(process.env.GEMINI_MAX_OUTPUT_TOKENS || 4096);
  return Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 4096;
}

function removeTrailingCommas(value = '') {
  return String(value || '').replace(/,\s*([}\]])/g, '$1');
}

function extractJsonObject(text = '') {
  const cleanText = String(text || '').replace(/```json|```/gi, '').trim();
  const firstBrace = cleanText.indexOf('{');
  const lastBrace = cleanText.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error('AI không trả về JSON hợp lệ. Nội dung nhận được: ' + cleanText.slice(0, 500));
  }
  const candidate = cleanText.slice(firstBrace, lastBrace + 1);
  try {
    return JSON.parse(candidate);
  } catch (error) {
    try {
      return JSON.parse(removeTrailingCommas(candidate));
    } catch (repairError) {
      throw new Error('AI không trả về JSON hợp lệ. Nội dung nhận được: ' + cleanText.slice(0, 500));
    }
  }
}

function normalizeAiAnswers(rawAnswers = [], questions = []) {
  const bySlot = new Map(questions.map(question => [Number(question.slot), question]));
  const byId = new Map(questions.filter(question => question.id !== null).map(question => [String(question.id), question]));

  return rawAnswers.map((answer, index) => {
    const answerSlot = Number(answer.slot || 0);
    const questionById = answer.questionId !== undefined && answer.questionId !== null ? byId.get(String(answer.questionId)) : null;
    const questionBySlot = answerSlot ? bySlot.get(answerSlot) : null;
    const question = questionById || questionBySlot || questions[index] || {};
    // Câu nhiều phần: đáp án là danh sách theo từng mục trong answerText, không có nhãn/id lựa chọn duy nhất
    const isMultiPart = isMultiPartQuestion(question);
    const matchedAnswer = isMultiPart ? null : question.answers?.find(option =>
      String(option.id) === String(answer.answerId || '') ||
      String(option.label).toLowerCase() === String(answer.answerLabel || '').toLowerCase() ||
      option.text === answer.answerText
    );

    return {
      slot: question.slot || answerSlot || index + 1,
      questionId: question.id || answer.questionId || null,
      questionText: question.questiontext || '',
      questionHtml: question.questionHtml || '',
      source: 'ai',
      answerLabel: isMultiPart ? '' : answer.answerLabel || matchedAnswer?.label || '',
      answerId: isMultiPart ? null : answer.answerId || matchedAnswer?.id || null,
      answerText: answer.answerText || matchedAnswer?.text || '',
      confidence: Number(answer.confidence) || null,
      explanation: String(answer.explanation || '').trim()
    };
  });
}

// Model 3.x mặc định "suy nghĩ" rất lâu trước khi trả lời; trắc nghiệm không cần mức đó.
// GEMINI_THINKING_LEVEL=off để không gửi cấu hình này.
const GEMINI_THINKING_LEVEL = String(process.env.GEMINI_THINKING_LEVEL || 'low').trim().toLowerCase();
// Model từ chối thinkingConfig (400) thì các lần sau gửi không kèm
const modelsWithoutThinkingConfig = new Set();

function getThinkingConfig(model = '') {
  if (!GEMINI_THINKING_LEVEL || GEMINI_THINKING_LEVEL === 'off') return null;
  if (modelsWithoutThinkingConfig.has(model)) return null;
  if (/^gemini-1\.|^gemini-2\.0/.test(model)) return null;
  // Gemini 2.5 dùng thinkingBudget (0 = tắt suy nghĩ), từ Gemini 3 dùng thinkingLevel
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
  return { thinkingLevel: GEMINI_THINKING_LEVEL };
}

// options.mediaParts: phần dữ liệu gửi kèm trước câu hỏi (vd. file audio dạng inline_data)
async function callGemini(provider, prompt, maxTimeoutMs = Infinity, options = {}) {
  const mediaParts = Array.isArray(options.mediaParts) ? options.mediaParts : [];
  const maxOutputTokens = options.maxOutputTokens || getGeminiMaxOutputTokens();
  const startedAt = Date.now();
  const timeoutMs = Math.max(1000, Math.min(getGeminiTimeoutMs(), maxTimeoutMs));

  for (;;) {
    const thinkingConfig = getThinkingConfig(provider.model);
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort('Gemini quá thời gian phản hồi'), Math.max(1000, remainingMs));
    let response;
    try {
      // API key gửi qua header thay vì query string để không lọt vào log của proxy
      response = await fetch(`${GEMINI_API_BASE_URL}/models/${encodeURIComponent(provider.model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': provider.apiKey },
        body: JSON.stringify({
          contents: [{ parts: [...mediaParts, { text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
            maxOutputTokens,
            ...(thinkingConfig ? { thinkingConfig } : {})
          }
        }),
        signal: controller.signal
      });
    } catch (error) {
      throw Object.assign(
        new Error('không phản hồi sau ' + timeoutMs + 'ms: ' + (error.message || 'timeout')),
        { transient: true }
      );
    } finally {
      clearTimeout(timeoutId);
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = data?.error?.message || JSON.stringify(data);
      if (response.status === 400 && thinkingConfig && /thinking/i.test(detail)) {
        console.warn(`[gemini] ${provider.model} không nhận thinkingConfig, gửi lại không kèm.`);
        modelsWithoutThinkingConfig.add(provider.model);
        continue;
      }
      if (/user location is not supported/i.test(detail)) {
        // Google chặn theo vị trí IP của server (không phải của người dùng extension): đổi model/thử lại vô ích
        throw Object.assign(new Error(
          `API lỗi ${response.status}: Google chặn Gemini theo vị trí IP của server (${detail}). ` +
          'Server đang gọi ra Internet từ vùng Gemini không hỗ trợ; kiểm tra /api/health/egress và đổi region server.'
        ), { status: response.status });
      }
      throw Object.assign(new Error(`API lỗi ${response.status}: ${detail}`), { status: response.status });
    }
    return data?.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('\n') || '';
  }
}

async function callAiProvider(provider, prompt, maxTimeoutMs, options) {
  return callGemini(provider, prompt, maxTimeoutMs, options);
}

export async function solveAttemptQuestions(payload = {}) {
  const rawQuestions = Array.isArray(payload.questions)
    ? payload.questions.filter(question => question && typeof question === 'object')
    : [];
  if (rawQuestions.length > MAX_SOLVE_QUESTIONS) {
    throw httpError(400, `Mỗi lần chỉ giải tối đa ${MAX_SOLVE_QUESTIONS} câu hỏi.`);
  }
  const hasOversizedQuestion = rawQuestions.some(question => exceedsQuestionTextLimit(
    question.questiontext,
    question.content,
    ...(Array.isArray(question.answertext) ? question.answertext.flatMap(answer => [answer?.answer, answer?.text, answer?.question]) : [])
  ));
  if (hasOversizedQuestion) {
    throw httpError(400, `Nội dung câu hỏi quá dài (tối đa ${MAX_QUESTION_TEXT_CHARS} ký tự, không tính ảnh).`);
  }
  const questions = rawQuestions.map(normalizeQuestion).filter(question => question.questiontext && question.answers.length > 0);
  if (questions.length === 0) throw httpError(400, 'Không có câu hỏi trắc nghiệm hợp lệ để AI trả lời.');

  const subjectScope = await resolveSubjectScope(payload);
  const { matchedAnswers, unansweredQuestions } = await findStoredAnswers(questions, subjectScope);
  const audioQuestions = unansweredQuestions.filter(question => question.audioKeys.length > 0);
  const aiQuestions = unansweredQuestions.filter(question => question.audioKeys.length === 0);
  const unavailableAnswers = [];
  let aiAnswers = [];
  let usedProvider = null;
  const audioErrors = [];

  // Câu nghe chưa có trong ngân hàng: cho AI nghe audio (chạy song song với các câu chữ bên dưới)
  const audioPromise = audioQuestions.length === 0
    ? Promise.resolve(null)
    : !AUDIO_AI_ENABLED || !hasAnyAiProvider()
      ? Promise.resolve({ answers: [], unavailable: audioQuestions.map(question => createUnavailableAudioAnswer(question)), errors: [], provider: null })
      // Bắt lỗi ngay: promise này chỉ được await sau phần câu chữ, lỗi chưa bắt có thể làm sập tiến trình Node
      : solveAudioQuestions(audioQuestions).catch(error => ({
        answers: [],
        unavailable: audioQuestions.map(question => createUnavailableAudioAnswer(question, error.message)),
        errors: [error.message],
        provider: null
      }));
  const applyAudioOutcome = async () => {
    const outcome = await audioPromise;
    if (!outcome) return;
    aiAnswers.push(...outcome.answers);
    unavailableAnswers.push(...outcome.unavailable);
    audioErrors.push(...outcome.errors);
    usedProvider = usedProvider || outcome.provider;
  };
  const buildResult = (extra = {}) => ({
    totalQuestions: questions.length,
    databaseCount: matchedAnswers.length,
    aiCount: aiAnswers.length,
    unavailableCount: unavailableAnswers.length,
    provider: usedProvider?.name || '',
    model: usedProvider?.model || '',
    subjectScope: { type: subjectScope.type, subjectName: subjectScope.subjectName },
    answers: [...matchedAnswers, ...unavailableAnswers, ...aiAnswers].sort((a, b) => Number(a.slot) - Number(b.slot)),
    ...extra
  });
  const hasAnyAnswer = () => matchedAnswers.length + unavailableAnswers.length + aiAnswers.length > 0;

  if (aiQuestions.length > 0 && !hasAnyAiProvider()) {
    await applyAudioOutcome();
    if (hasAnyAnswer()) return buildResult();
    throw httpError(503, 'Backend chưa cấu hình GEMINI_API_KEY. Hãy thêm Gemini API key vào biến môi trường.');
  }

  let failedCount = 0;
  let textErrors = [];
  if (aiQuestions.length > 0) {
    // Gọi song song theo từng nhóm nhỏ: prompt ngắn thì AI trả lời nhanh hơn nhiều,
    // và một nhóm chậm/lỗi không làm mất đáp án của các nhóm khác
    const batchResults = await runWithConcurrency(
      splitIntoAiBatches(aiQuestions),
      GEMINI_CONCURRENCY,
      async batch => ({ batch, ...(await askAi(buildPrompt(batch))) })
    );
    const failedBatches = batchResults.filter(result => !result.parsed);
    failedCount = failedBatches.reduce((total, result) => total + result.batch.length, 0);
    textErrors = [...new Set(failedBatches.flatMap(result => result.errors))];
    for (const result of batchResults) {
      if (!result.parsed) continue;
      usedProvider = usedProvider || result.provider;
      aiAnswers.push(...normalizeAiAnswers(Array.isArray(result.parsed.answers) ? result.parsed.answers : [], result.batch));
    }
  }

  await applyAudioOutcome();
  if (failedCount > 0 && !hasAnyAnswer()) {
    throw httpError(502, `Tất cả model AI đều lỗi. ${textErrors.join(' | ')}`);
  }
  const warnings = [];
  if (failedCount > 0) {
    warnings.push(`AI lỗi với ${failedCount}/${aiQuestions.length} câu chưa có trong hệ thống. ${textErrors.join(' | ')}`);
  }
  if (audioErrors.length > 0) {
    warnings.push(`Không nghe được ${audioErrors.length}/${audioQuestions.length} câu nghe. ${[...new Set(audioErrors)].join(' | ')}`);
  }
  return buildResult(warnings.length > 0 ? { aiError: warnings.join(' ') } : {});
}

// Câu nhiều phần (đoạn văn + nhiều mệnh đề/ô trống) tốn công trả lời hơn câu chọn một đáp án
function getQuestionAiWeight(question) {
  return isMultiPartQuestion(question) ? 3 : 1;
}

function splitIntoAiBatches(questions = []) {
  const batches = [];
  let current = [];
  let currentWeight = 0;
  for (const question of questions) {
    const weight = getQuestionAiWeight(question);
    if (current.length > 0 && currentWeight + weight > GEMINI_BATCH_WEIGHT) {
      batches.push(current);
      current = [];
      currentWeight = 0;
    }
    current.push(question);
    currentWeight += weight;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function runWithConcurrency(items = [], concurrency = 1, task) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, worker));
  return results;
}



