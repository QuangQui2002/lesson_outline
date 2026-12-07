import { createHash, randomUUID } from 'node:crypto';
import { appendQuestions, readSubjectImportDb } from '../services/dbService.js';
import {
  getQuestionById,
  getQuestionStatsData,
  getSubjectById,
  insertQuestion,
  listQuestionCandidates,
  listQuestions,
  removeQuestion,
  updateQuestionById
} from '../services/dbService.js';
import {
  cleanupReplacedQuestionImages,
  deleteManagedImages,
  deleteQuestionImageFolder,
  syncQuestionImages
} from '../services/questionImageService.js';
import {
  cleanupReplacedQuestionAudio,
  deleteManagedAudio,
  deleteQuestionAudioFolder,
  syncQuestionAudio
} from '../services/questionAudioService.js';
import { similarityRatio, similarityUpperBound } from '../utils/textSimilarity.js';
import { exceedsQuestionTextLimit, MAX_QUESTION_TEXT_CHARS } from '../utils/httpError.js';
import { getQuizNameRank } from '../utils/quizOrder.js';

const TEXT_TOO_LONG_MESSAGE = `Nội dung câu hỏi hoặc đáp án quá dài (tối đa ${MAX_QUESTION_TEXT_CHARS} ký tự, không tính ảnh).`;

// Thêm hậu tố ngẫu nhiên để 2 request trong cùng 1ms không trùng id
function createId(prefix) {
  return `${prefix}_${Date.now()}_${randomUUID().slice(0, 8)}`;
}

function normalizeTags(tags) {
  const values = Array.isArray(tags)
    ? tags
    : typeof tags === 'string' ? tags.split(',') : [];
  return values
    .filter(tag => typeof tag === 'string')
    .map(tag => tag.trim().toLowerCase())
    .filter(tag => tag !== '');
}

function stripHtml(html = '') {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}


const DUPLICATE_SIMILARITY_THRESHOLD = 0.8;
const DEFAULT_QUIZ_NAME = 'Khac';

function normalizeQuizName(quizName = '') {
  const normalized = stripHtml(quizName).trim();
  return normalized || DEFAULT_QUIZ_NAME;
}

function normalizeQuestionForCompare(content = '') {
  return String(content)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/<audio\b[\s\S]*?<\/audio>/gi, ' ')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=\r\n]+/gi, ' ')
    .replace(/https:\/\/[^\s<>'"]{1,2048}?\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^\s<>'"]{0,2048})?/gi, ' ')
    .replace(/https:\/\/[^\s<>'"]{1,2048}?\.(?:mp3|m4a|aac|ogg|oga|wav|webm)(?:\?[^\s<>'"]{0,2048})?/gi, ' ')
    .replace(/<sup\b[^>]*>/gi, '^(')
    .replace(/<sub\b[^>]*>/gi, '_(')
    .replace(/<\/(?:sup|sub)\s*>/gi, ')')
    .replace(/<\/?(?:a|abbr|b|blockquote|br|code|div|em|font|h[1-6]|hr|i|li|ol|p|pre|s|small|span|strong|table|tbody|td|th|thead|tr|u|ul)\b(?=[\s/>])[^>]*>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, code) => {
      const point = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : parseInt(code, 10);
      return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    })
    .replace(/&amp;/gi, '&')
    .normalize('NFC')
    .replace(/^\s*c(?:â|a)u\s*\d+\s*[:.\-)]?/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function createTrigrams(value) {
  const trigrams = new Set();
  for (let index = 0; index <= value.length - 3; index += 1) {
    trigrams.add(value.slice(index, index + 3));
  }
  return trigrams;
}

function prepareQuestionCandidate(question = {}) {
  const normalizedContent = question.normalizedContent || normalizeQuestionForCompare(question.content || '');
  return {
    ...question,
    normalizedContent,
    imageKeys: question.imageKeys || extractQuestionImageKeys(question.content || ''),
    audioKeys: question.audioKeys || extractQuestionAudioKeys(question.content || ''),
    trigrams: question.trigrams || createTrigrams(normalizedContent)
  };
}

function hasSameQuestionMedia(first, second) {
  if (first.imageKeys.length !== second.imageKeys.length) return false;
  if (!first.imageKeys.every((key, index) => key === second.imageKeys[index])) return false;
  if (first.audioKeys.length !== second.audioKeys.length) return false;
  return first.audioKeys.every((key, index) => key === second.audioKeys[index]);
}

function hasPotentialSimilarity(first, second) {
  if (!first || !second) return false;
  if (!hasSameQuestionMedia(first, second)) return false;
  const maxLength = Math.max(first.normalizedContent.length, second.normalizedContent.length);
  const minLength = Math.min(first.normalizedContent.length, second.normalizedContent.length);
  if (minLength / maxLength < DUPLICATE_SIMILARITY_THRESHOLD) return false;
  if (first.trigrams.size === 0 || second.trigrams.size === 0) return true;

  let overlap = 0;
  const smallerSet = first.trigrams.size <= second.trigrams.size ? first.trigrams : second.trigrams;
  const largerSet = smallerSet === first.trigrams ? second.trigrams : first.trigrams;
  for (const trigram of smallerSet) {
    if (largerSet.has(trigram)) overlap += 1;
  }
  return (2 * overlap) / (first.trigrams.size + second.trigrams.size) >= 0.5;
}

function calculateQuestionSimilarity(normalizedA, normalizedB) {
  return similarityRatio(normalizedA, normalizedB);
}

function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

async function findSimilarQuestion(content, questions, excludeId = null, similarityThreshold = DUPLICATE_SIMILARITY_THRESHOLD) {
  let bestMatch = null;
  const target = prepareQuestionCandidate({ content });

  for (let index = 0; index < questions.length; index += 1) {
    const question = prepareQuestionCandidate(questions[index]);
    if (excludeId && question.id === excludeId) continue;
    if (!hasPotentialSimilarity(target, question)) continue;
    const similarity = calculateQuestionSimilarity(target.normalizedContent, question.normalizedContent);
    if (similarity >= similarityThreshold && (!bestMatch || similarity > bestMatch.similarity)) {
      bestMatch = {
        id: question.id,
        content: question.content,
        similarity
      };
    }
    if (index > 0 && index % 200 === 0) await yieldToEventLoop();
  }

  return bestMatch;
}

async function findExactQuestion(content, questions, excludeId = null) {
  const target = prepareQuestionCandidate({ content });

  for (let index = 0; index < questions.length; index += 1) {
    const question = prepareQuestionCandidate(questions[index]);
    const isExcluded = excludeId && question.id === excludeId;
    const isExactMatch = target.normalizedContent === question.normalizedContent
      && hasSameQuestionMedia(target, question);
    if (!isExcluded && isExactMatch) {
      return {
        id: question.id,
        content: question.content,
        similarity: 1
      };
    }
    if (index > 0 && index % 200 === 0) await yieldToEventLoop();
  }

  return null;
}
function getQuestionArray(importPayload, subjectId = '', subjectName = '') {
  if (Array.isArray(importPayload)) return importPayload;
  if (Array.isArray(importPayload?.subjects)) {
    const matchedSubject = importPayload.subjects.find(subject =>
      subject.id === subjectId ||
      (subjectName && String(subject.name || '').trim().toLowerCase() === subjectName.trim().toLowerCase())
    );
    if (Array.isArray(matchedSubject?.questions)) return matchedSubject.questions;
  }
  if (Array.isArray(importPayload?.questions)) return importPayload.questions;
  if (Array.isArray(importPayload?.data?.questions)) return importPayload.data.questions;
  return [];
}

function replaceImportedImageTokens(value, images) {
  if (typeof value !== 'string') return value;
  return value.replace(/__QUESTION_IMAGE_\d+__/g, token => images[token] || token);
}

function hydrateImportedQuestionImages(question, images) {
  if (!question || typeof question !== 'object') return question;
  return {
    ...question,
    questiontext: replaceImportedImageTokens(question.questiontext, images),
    questionText: replaceImportedImageTokens(question.questionText, images),
    content: replaceImportedImageTokens(question.content, images),
    generalfeedback: replaceImportedImageTokens(question.generalfeedback, images),
    generalFeedback: replaceImportedImageTokens(question.generalFeedback, images),
    answer: replaceImportedImageTokens(question.answer, images),
    rightanswer: replaceImportedImageTokens(question.rightanswer, images),
    rightAnswer: replaceImportedImageTokens(question.rightAnswer, images),
    answertext: Array.isArray(question.answertext) ? question.answertext.map(answer => ({
      ...answer,
      question: replaceImportedImageTokens(answer.question, images),
      answer: replaceImportedImageTokens(answer.answer, images),
      text: replaceImportedImageTokens(answer.text, images)
    })) : question.answertext
  };
}

function getImportedImageMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([token, source]) => (
    /^__QUESTION_IMAGE_\d+__$/.test(token)
    && typeof source === 'string'
    && source.startsWith('data:image/')
  )));
}

function stripQuestionNumberPrefix(content = '') {
  return String(content)
    .replace(/^\s*c(?:a|\u00e2)u\s*\d+\s*[:.\-)\u2013\u2014]?\s*/i, '')
    .replace(/^\s*\d+\s*\/\s*\d+\s*(?:\u0111i\u1ec3m|diem|point|points)\s*/i, '')
    .trim();
}

function decodeImageAttribute(value = '') {
  const decodedEntities = String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  try {
    return decodeURIComponent(decodedEntities);
  } catch (error) {
    return decodedEntities;
  }
}

function getImageTagAttribute(tag, attributeName) {
  const pattern = new RegExp("\\s" + attributeName + "=[\"']([^\"']*)[\"']", 'i');
  const match = String(tag || '').match(pattern);
  return match ? decodeImageAttribute(match[1]).trim() : '';
}

function normalizeImageKey(value = '') {
  const normalized = String(value || '').trim();
  if (!normalized) return '';
  if (normalized.startsWith('data:image/')) {
    const base64 = normalized.slice(normalized.indexOf(',') + 1).replace(/\s+/g, '');
    return 'sha256:' + createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex').slice(0, 24);
  }
  try {
    const fileName = new URL(normalized).pathname.split('/').pop() || '';
    const hashMatch = fileName.match(/^([a-f0-9]{24})\.[a-z0-9]+$/i);
    if (hashMatch) return 'sha256:' + hashMatch[1].toLowerCase();
  } catch (error) {
  }
  return normalized;
}

function extractQuestionImageKeys(content = '') {
  const keys = [];
  let remaining = String(content || '').replace(/<!--\s*question-image-key:([\s\S]*?)-->/gi, (marker, encodedKey) => {
    const normalizedKey = normalizeImageKey(decodeImageAttribute(encodedKey));
    if (normalizedKey) keys.push(normalizedKey);
    return ' ';
  });
  const markerKeys = keys.splice(0);
  const taggedSources = new Set();
  remaining = remaining.replace(/<img\b[^>]*>/gi, tag => {
    const key = getImageTagAttribute(tag, 'data-image-key') || getImageTagAttribute(tag, 'src');
    const normalizedKey = normalizeImageKey(key);
    if (normalizedKey) keys.push(normalizedKey);
    const source = getImageTagAttribute(tag, 'src');
    taggedSources.add(source);
    taggedSources.add(normalizeImageKey(source));
    return ' ';
  });
  const originalKeys = markerKeys.filter(key => !taggedSources.has(key) && !keys.includes(key));
  keys.push(...originalKeys);
  const imageUrlPattern = /https:\/\/[^\s<>'"]{1,2048}?\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^\s<>'"]{0,2048})?/gi;
  remaining.match(imageUrlPattern)?.forEach(source => {
    if (taggedSources.has(decodeImageAttribute(source))) return;
    if (originalKeys.length > 0 && /\/storage\/v1\/object\/public\//.test(source)) return;
    const normalizedKey = normalizeImageKey(decodeImageAttribute(source));
    if (normalizedKey) keys.push(normalizedKey);
  });
  return [...new Set(keys)];
}

function isAudioUrl(value = '') {
  return /^https:\/\/[^\s<>'"]{1,2048}?\.(?:mp3|m4a|aac|ogg|oga|wav|webm)(?:\?[^\s<>'"]{0,2048})?$/i.test(String(value || '').trim());
}

function normalizeAudioKey(value = '') {
  let normalized = decodeImageAttribute(value).trim();
  if (!normalized) return '';
  try {
    normalized = decodeURIComponent(normalized);
  } catch (error) {}
  return normalized;
}

function extractQuestionAudioKeys(content = '') {
  const keys = [];
  String(content || '').replace(/<audio\b[^>]*>/gi, tag => {
    const key = getImageTagAttribute(tag, 'data-audio-key') || getImageTagAttribute(tag, 'src');
    const normalizedKey = normalizeAudioKey(key);
    if (normalizedKey) keys.push(normalizedKey);
    return tag;
  });
  String(content || '').replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi, (tag, href) => {
    const normalizedKey = normalizeAudioKey(href);
    if (isAudioUrl(normalizedKey)) keys.push(normalizedKey);
    return tag;
  });
  return [...new Set(keys)];
}

function escapeHtmlAttribute(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createAudioPlayer(source = '') {
  const normalizedSource = normalizeAudioKey(source);
  const escapedSource = escapeHtmlAttribute(normalizedSource);
  const audioKey = escapeHtmlAttribute(encodeURIComponent(normalizedSource));
  return `<audio controls preload="metadata" src="${escapedSource}" data-audio-key="${audioKey}"></audio>`;
}

const PLAIN_AUDIO_URL_PATTERN = /https:\/\/[^\s<>'"]{1,2048}?\.(?:mp3|m4a|aac|ogg|oga|wav|webm)(?:\?[^\s<>'"]{0,2048})?/gi;

/**
 * Đưa mọi audio về dạng <audio data-audio-key="link gốc">: link <a> và cả link audio viết dạng chữ
 * (vd. "Intro: https://.../intro.mp3"). Khi lưu, link được thay bằng link Supabase; data-audio-key giữ
 * link gốc của LMS để lúc làm bài so khớp được. Link nằm trong thuộc tính của thẻ HTML thì giữ nguyên.
 */
function normalizeQuestionAudioHtml(content = '') {
  const withLinkPlayers = String(content || '').replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi, (link, href) => {
    const source = normalizeAudioKey(href);
    return isAudioUrl(source) ? createAudioPlayer(source) : link;
  });
  return withLinkPlayers.replace(/(<[^>]*>)|([^<]+)/g, (part, tag, text) => (
    tag ? tag : text.replace(PLAIN_AUDIO_URL_PATTERN, url => createAudioPlayer(url))
  ));
}

function stripHtmlPreservingImages(html = '') {
  const media = [];
  const textWithTokens = String(html || '').replace(/<img\b[^>]*>|<audio\b[\s\S]*?<\/audio>/gi, item => {
    const token = `QUESTIONMEDIATOKEN${media.length}END`;
    media.push(item);
    return '\n' + token + '\n';
  });
  let text = stripHtml(textWithTokens);
  media.forEach((item, index) => {
    text = text.replace(`QUESTIONMEDIATOKEN${index}END`, item);
  });
  return text.trim();
}

function removeAnswerOptionLinesFromQuestionHtml(content = '') {
  const parts = String(content || '')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .split(/\r?\n/)
    .map(part => part.trim())
    .filter(Boolean)
    .filter(part => !/^[A-Z]\s*[.)]\s+/i.test(stripHtml(part)));
  return parts.join('<br>').trim();
}

// Câu con: dạng { question, answer } hoặc dạng ghép mệnh đề của LMS ({ type: 'stem', answer })
function getCompositeQuestionParts(answers = []) {
  return answers
    .map(answer => String(answer?.question || (answer?.type === 'stem' ? answer.answer || answer.text : '') || '').trim())
    .filter(Boolean);
}

function buildCompositeQuestionContent(questionText, parts) {
  const sections = parts.map(part => `<div><hr>${part}</div>`);
  return [questionText, ...sections].filter(Boolean).join('\n').trim();
}

function buildCompositeQuestionAnswer(sourceQuestion, answers) {
  const generalFeedback = String(sourceQuestion.generalfeedback || sourceQuestion.generalFeedback || '').trim();
  if (generalFeedback) return generalFeedback;

  const rightAnswer = String(sourceQuestion.rightanswer || sourceQuestion.rightAnswer || '').trim();
  if (rightAnswer) return rightAnswer;

  // Dạng ghép mệnh đề (stem/choice) không cho biết mệnh đề nào ghép với lựa chọn nào:
  // không đoán, để trống thì câu sẽ được báo thiếu đáp án khi import
  if (answers.some(answer => answer?.type === 'stem' || answer?.type === 'choice')) return '';

  const answerItems = answers
    .map((answer, index) => {
      const value = stripHtmlPreservingImages(answer.answer || answer.text || '');
      return value ? `${index + 1}. ${value}` : '';
    })
    .filter(Boolean);
  return answerItems.join('<br>').trim();
}

function normalizeImportedQuestion(sourceQuestion, quizName = DEFAULT_QUIZ_NAME) {
  const rawQuestionContent = normalizeQuestionAudioHtml(
    String(sourceQuestion.questiontext || sourceQuestion.questionText || sourceQuestion.content || '').trim()
  );
  const answers = Array.isArray(sourceQuestion.answertext) ? sourceQuestion.answertext : [];
  const compositeParts = getCompositeQuestionParts(answers);
  const isCompositeQuestion = compositeParts.length > 0;
  const baseQuestionText = stripQuestionNumberPrefix(rawQuestionContent);
  const questionText = normalizeQuestionAudioHtml(isCompositeQuestion
    ? buildCompositeQuestionContent(baseQuestionText, compositeParts)
    : removeAnswerOptionLinesFromQuestionHtml(baseQuestionText));

  const correctAnswers = answers
    .filter(answer => answer.iscorrect === true || Number(answer.fraction) > 0)
    .map(answer => stripHtmlPreservingImages(answer.answer || answer.text || ''))
    .filter(Boolean);

  const generalFeedback = stripHtmlPreservingImages(sourceQuestion.generalfeedback || sourceQuestion.generalFeedback || sourceQuestion.answer || '');
  const rightAnswer = stripHtmlPreservingImages(sourceQuestion.rightanswer || sourceQuestion.rightAnswer || '');
  const answerParts = [];

  if (isCompositeQuestion) {
    answerParts.push(buildCompositeQuestionAnswer(sourceQuestion, answers));
  } else if (generalFeedback) {
    answerParts.push(generalFeedback);
  } else if (rightAnswer) {
    answerParts.push(`Đáp án đúng là: ${rightAnswer}`);
  } else if (correctAnswers.length > 0) {
    answerParts.push(`Đáp án đúng là: ${correctAnswers.join('; ')}`);
  }

  return {
    content: questionText.trim(),
    answer: answerParts.filter(Boolean).join('\n\n').trim(),
    quizName: normalizeQuizName(sourceQuestion.quizName || sourceQuestion.quiz?.name || quizName),
    tags: ['json', 'import', sourceQuestion.type || 'question'].filter(Boolean)
  };
}

async function buildImportAnalysis(sourceQuestions, existingQuestions, subjectId, quizName = DEFAULT_QUIZ_NAME, now = Date.now()) {
  const importableQuestions = [];
  const skipped = [];
  const results = [];
  // Câu đã có nhưng thuộc dạng bài cấp cao hơn: chuyển về dạng bài cấp thấp hơn (vd. Giữa kỳ -> Luyện tập 1)
  const quizUpdates = new Map();
  const candidates = existingQuestions.map(prepareQuestionCandidate);
  const existingIds = new Set(existingQuestions.map(question => question.id));
  const idSuffix = randomUUID().slice(0, 8);

  for (let index = 0; index < sourceQuestions.length; index += 1) {
    const sourceQuestion = sourceQuestions[index];
    if (!sourceQuestion || typeof sourceQuestion !== 'object') {
      results.push({ index, slot: null, status: 'missing_required', similarity: null, mediaMatch: null });
      skipped.push({ index, slot: null, reason: 'Câu hỏi không đúng định dạng.', type: 'missing_required' });
      continue;
    }
    const sourceAnswers = Array.isArray(sourceQuestion.answertext) ? sourceQuestion.answertext : [];
    if (exceedsQuestionTextLimit(
      sourceQuestion.questiontext, sourceQuestion.questionText, sourceQuestion.content,
      sourceQuestion.generalfeedback, sourceQuestion.generalFeedback, sourceQuestion.answer,
      sourceQuestion.rightanswer, sourceQuestion.rightAnswer,
      ...sourceAnswers.flatMap(answer => [answer?.answer, answer?.text, answer?.question])
    )) {
      results.push({ index, slot: sourceQuestion.slot, status: 'too_large', similarity: null, mediaMatch: null });
      skipped.push({ index, slot: sourceQuestion.slot, reason: TEXT_TOO_LONG_MESSAGE, type: 'too_large' });
      continue;
    }
    const normalized = normalizeImportedQuestion(sourceQuestion, quizName);
    if (!normalized.content || !normalized.answer) {
      results.push({ index, slot: sourceQuestion.slot, status: 'missing_required', similarity: null, mediaMatch: null });
      skipped.push({ index, slot: sourceQuestion.slot, reason: 'Thiếu nội dung câu hỏi hoặc đáp án.', type: 'missing_required' });
      continue;
    }

    const target = prepareQuestionCandidate(normalized);
    // Cùng mã câu hỏi LMS và cùng nội dung chữ: là câu đã có, kể cả khi link ảnh/audio đã lưu khác link gốc
    // (câu import trước đây bị thay link audio dạng chữ bằng link Supabase)
    const sameSourceCandidate = sourceQuestion.id !== undefined && sourceQuestion.id !== null
      ? candidates.find(candidate => candidate.sourceId !== undefined && candidate.sourceId !== null
        && String(candidate.sourceId) === String(sourceQuestion.id)
        && candidate.normalizedContent === target.normalizedContent)
      : null;
    const duplicateQuestion = sameSourceCandidate
      ? { id: sameSourceCandidate.id, content: sameSourceCandidate.content, similarity: 1 }
      : await findExactQuestion(normalized.content, candidates);
    let closest = duplicateQuestion ? { similarity: 1, mediaMatch: true, matchedId: duplicateQuestion.id } : null;
    if (!closest) {
      for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
        if (candidateIndex > 0 && candidateIndex % 100 === 0) await yieldToEventLoop();
        const candidate = candidates[candidateIndex];
        if (closest && (closest.similarity === 1 && closest.mediaMatch)) break;
        if (closest && similarityUpperBound(target.normalizedContent, candidate.normalizedContent) < closest.similarity) continue;
        const similarity = calculateQuestionSimilarity(target.normalizedContent, candidate.normalizedContent);
        const mediaMatch = hasSameQuestionMedia(target, candidate);
        if (!closest || similarity > closest.similarity || (similarity === closest.similarity && mediaMatch && !closest.mediaMatch)) {
          closest = { similarity, mediaMatch, matchedId: candidate.id };
        }
      }
    }
    const existingCandidate = duplicateQuestion && existingIds.has(duplicateQuestion.id)
      ? candidates.find(candidate => candidate.id === duplicateQuestion.id)
      : null;
    const shouldMoveQuiz = Boolean(existingCandidate)
      && getQuizNameRank(normalized.quizName) < getQuizNameRank(existingCandidate.quizName);
    if (shouldMoveQuiz) {
      const previous = quizUpdates.get(existingCandidate.id);
      const changes = { quizName: normalized.quizName, sourceSlot: sourceQuestion.slot || null };
      if ((existingCandidate.sourceId === undefined || existingCandidate.sourceId === null) && sourceQuestion.id) {
        changes.sourceId = sourceQuestion.id;
      }
      quizUpdates.set(existingCandidate.id, {
        id: existingCandidate.id,
        fromQuizName: previous?.fromQuizName ?? existingCandidate.quizName ?? DEFAULT_QUIZ_NAME,
        toQuizName: normalized.quizName,
        changes
      });
      // Các câu sau trong cùng lượt so với dạng bài mới
      existingCandidate.quizName = normalized.quizName;
      results.push({ index, slot: sourceQuestion.slot, status: 'quiz_updated', similarity: 1, mediaMatch: true, matchedId: existingCandidate.id, fromQuizName: quizUpdates.get(existingCandidate.id).fromQuizName, toQuizName: normalized.quizName });
      continue;
    }

    results.push({ index, slot: sourceQuestion.slot, status: duplicateQuestion ? 'duplicate' : 'importable', similarity: closest?.similarity ?? 0, mediaMatch: closest?.mediaMatch ?? null, matchedId: closest?.matchedId ?? null });
    if (duplicateQuestion) {
      skipped.push({
        index,
        slot: sourceQuestion.slot,
        reason: 'Câu hỏi này đã có trong hệ thống.',
        type: 'duplicate',
        similarity: Number(duplicateQuestion.similarity.toFixed(2)),
        duplicateId: duplicateQuestion.id
      });
      continue;
    }

    const importableQuestion = {
      // Hậu tố ngẫu nhiên: import upsert theo id, trùng id giữa 2 lần import sẽ ghi đè câu cũ
      id: `q_${now}_${index}_${idSuffix}`,
      subjectId,
      content: normalized.content,
      answer: normalized.answer,
      quizName: normalized.quizName,
      tags: normalized.tags,
      createdAt: new Date(now + index).toISOString(),
      sourceId: sourceQuestion.id || null,
      sourceSlot: sourceQuestion.slot || null
    };
    importableQuestions.push(importableQuestion);
    candidates.push(prepareQuestionCandidate(importableQuestion));
    if (index > 0 && index % 10 === 0) await yieldToEventLoop();
  }

  return {
    totalCount: sourceQuestions.length,
    importableCount: importableQuestions.length,
    skippedCount: skipped.length,
    missingRequiredCount: skipped.filter(item => item.type === 'missing_required').length,
    duplicateCount: skipped.filter(item => item.type === 'duplicate').length,
    quizUpdatedCount: quizUpdates.size,
    quizUpdates: Array.from(quizUpdates.values()),
    importableQuestions,
    results,
    skipped
  };
}

async function syncImportedQuestionMedia(questions, importedImages, concurrency = 3) {
  const syncedQuestions = [];
  const uploadedImagePaths = [];
  const uploadedAudioPaths = [];
  const imageWarnings = [];
  const audioWarnings = [];

  for (let index = 0; index < questions.length; index += concurrency) {
    const batch = questions.slice(index, index + concurrency);
    const hydratedBatch = batch.map(question => hydrateImportedQuestionImages(question, importedImages));
    const results = await Promise.allSettled(hydratedBatch.map(async question => {
      const imageSync = await syncQuestionImages(question);
      try {
        const audioSync = await syncQuestionAudio(imageSync.question);
        return { question: audioSync.question, imageSync, audioSync };
      } catch (error) {
        await deleteManagedImages(imageSync.uploadedPaths);
        throw error;
      }
    }));
    const batchImagePaths = results.flatMap(result => result.status === 'fulfilled' ? result.value.imageSync.uploadedPaths : []);
    const batchAudioPaths = results.flatMap(result => result.status === 'fulfilled' ? result.value.audioSync.uploadedPaths : []);
    const rejectedResult = results.find(result => result.status === 'rejected');
    if (rejectedResult) {
      await Promise.all([
        deleteManagedImages([...uploadedImagePaths, ...batchImagePaths]),
        deleteManagedAudio([...uploadedAudioPaths, ...batchAudioPaths])
      ]);
      throw rejectedResult.reason;
    }

    for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
      const result = results[resultIndex];
      const question = batch[resultIndex];
      syncedQuestions.push(result.value.question);
      uploadedImagePaths.push(...result.value.imageSync.uploadedPaths);
      uploadedAudioPaths.push(...result.value.audioSync.uploadedPaths);
      imageWarnings.push(...result.value.imageSync.failures.map(failure => ({ questionId: question.id, ...failure })));
      audioWarnings.push(...result.value.audioSync.failures.map(failure => ({ questionId: question.id, ...failure })));
    }

    await yieldToEventLoop();
  }

  return { syncedQuestions, uploadedImagePaths, uploadedAudioPaths, imageWarnings, audioWarnings };
}

// Chuyển câu đã có sang dạng bài cấp thấp hơn. Lỗi từng câu không làm hỏng cả lượt import.
async function applyQuizUpdates(quizUpdates = [], concurrency = 5) {
  const updated = [];
  for (let index = 0; index < quizUpdates.length; index += concurrency) {
    const batch = quizUpdates.slice(index, index + concurrency);
    const results = await Promise.allSettled(batch.map(update => updateQuestionById(update.id, update.changes)));
    results.forEach((result, resultIndex) => {
      const { changes, ...update } = batch[resultIndex];
      if (result.status === 'fulfilled' && result.value) {
        updated.push(update);
      } else {
        console.error('[import] Không chuyển được dạng bài của câu', update.id, result.reason?.message || 'không tìm thấy câu');
      }
    });
  }
  return updated;
}

async function validateImportRequest(req) {
  const { subjectId, questions: directQuestions } = req.body;
  const quizName = normalizeQuizName(req.body?.quizName || req.body?.quiz?.name);
  const rawSourceQuestions = Array.isArray(directQuestions) ? directQuestions : getQuestionArray(req.body);
  const importedImages = getImportedImageMap(req.body?.images);
  const sourceQuestions = rawSourceQuestions.map(question => hydrateImportedQuestionImages(question, importedImages));

  if (!subjectId) {
    return { error: { status: 400, message: 'Vui l\u00f2ng ch\u1ecdn m\u00f4n h\u1ecdc tr\u01b0\u1edbc khi import.' } };
  }
  if (!Array.isArray(sourceQuestions) || sourceQuestions.length === 0) {
    return { error: { status: 400, message: 'File JSON kh\u00f4ng c\u00f3 m\u1ea3ng questions h\u1ee3p l\u1ec7.' } };
  }

  const db = await readSubjectImportDb(subjectId);
  const subjectExists = db.subjects.some(s => s.id === subjectId);
  if (!subjectExists) {
    return { error: { status: 400, message: 'M\u00f4n h\u1ecdc kh\u00f4ng t\u1ed3n t\u1ea1i trong h\u1ec7 th\u1ed1ng.' } };
  }

  return { subjectId, sourceQuestions, importedImages, quizName, db };
}

/**
 * Lấy danh sách câu hỏi (hỗ trợ lọc theo subjectId và tìm kiếm thời gian thực)
 */
export async function getQuestions(req, res, next) {
  try {
    const { subjectId, search, quizName } = req.query;
    const limit = Math.min(200, Math.max(0, Number.parseInt(req.query.limit, 10) || 0));
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    const result = await listQuestions({ subjectId, search, quizName, limit, offset });
    res.json({
      success: true,
      data: limit ? result.items : result,
      pagination: limit ? {
        total: result.total,
        limit,
        offset,
        hasMore: offset + result.items.length < result.total
      } : undefined
    });
  } catch (error) {
    next(error);
  }
}

export async function getQuestionStats(req, res, next) {
  try {
    res.json({
      success: true,
      data: await getQuestionStatsData()
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Thêm câu hỏi mới vào môn học
 */
export async function createQuestion(req, res, next) {
  try {
    const { subjectId, content, answer, tags, quizName } = req.body;

    if (!subjectId || typeof subjectId !== 'string') {
      return res.status(400).json({ success: false, message: 'ID môn học là bắt buộc' });
    }
    if (typeof content !== 'string' || content.trim() === '') {
      return res.status(400).json({ success: false, message: 'Nội dung câu hỏi không được để trống' });
    }
    if (typeof answer !== 'string' || answer.trim() === '') {
      return res.status(400).json({ success: false, message: 'Đáp án câu hỏi không được để trống' });
    }
    if (exceedsQuestionTextLimit(content, answer)) {
      return res.status(400).json({ success: false, message: TEXT_TOO_LONG_MESSAGE });
    }
    const normalizedContent = normalizeQuestionAudioHtml(content);

    if (!await getSubjectById(subjectId)) {
      return res.status(400).json({ success: false, message: 'Môn học không tồn tại trong hệ thống' });
    }

    const duplicateQuestion = await findSimilarQuestion(normalizedContent, await listQuestionCandidates());
    if (duplicateQuestion) {
      const percent = Math.round(duplicateQuestion.similarity * 100);
      return res.status(409).json({
        success: false,
        message: `Câu hỏi này đã có trong hệ thống (${percent}% giống câu hỏi hiện có).`,
        data: { duplicate: duplicateQuestion }
      });
    }

    const newQuestion = {
      id: createId('q'),
      subjectId: subjectId,
      content: normalizedContent.trim(),
      answer: answer.trim(),
      quizName: normalizeQuizName(quizName),
      // Tags: mảng các từ viết thường, đã cắt khoảng trắng
      tags: normalizeTags(tags),
      createdAt: new Date().toISOString()
    };

    const imageSync = await syncQuestionImages(newQuestion);
    let audioSync;
    try {
      audioSync = await syncQuestionAudio(imageSync.question);
    } catch (error) {
      await deleteManagedImages(imageSync.uploadedPaths);
      throw error;
    }
    let createdQuestion;
    try {
      createdQuestion = await insertQuestion(audioSync.question);
    } catch (error) {
      await Promise.all([
        deleteManagedImages(imageSync.uploadedPaths),
        deleteManagedAudio(audioSync.uploadedPaths)
      ]);
      throw error;
    }

    res.status(201).json({
      success: true,
      message: 'Thêm câu hỏi thành công',
      data: createdQuestion,
      imageWarnings: imageSync.failures,
      audioWarnings: audioSync.failures
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Cập nhật nội dung câu hỏi
 */
export async function updateQuestion(req, res, next) {
  try {
    const { id } = req.params;
    const { subjectId, content, answer, tags, quizName } = req.body;

    const existingQuestion = await getQuestionById(id);
    if (!existingQuestion) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy câu hỏi để cập nhật' });
    }
    const changes = {};

    if ((content !== undefined && typeof content !== 'string') || (answer !== undefined && typeof answer !== 'string')) {
      return res.status(400).json({ success: false, message: 'Nội dung câu hỏi và đáp án phải là chuỗi.' });
    }
    if (exceedsQuestionTextLimit(content, answer)) {
      return res.status(400).json({ success: false, message: TEXT_TOO_LONG_MESSAGE });
    }

    // Nếu thay đổi môn học, kiểm tra tính hợp lệ
    if (subjectId) {
      if (!await getSubjectById(subjectId)) {
        return res.status(400).json({ success: false, message: 'Môn học mới không tồn tại trong hệ thống' });
      }
      changes.subjectId = subjectId;
    }

    if (content !== undefined) {
      if (content.trim() === '') {
        return res.status(400).json({ success: false, message: 'Nội dung câu hỏi không được để trống' });
      }

      const normalizedContent = normalizeQuestionAudioHtml(content);
      const duplicateQuestion = await findSimilarQuestion(normalizedContent, await listQuestionCandidates(id));
      if (duplicateQuestion) {
        const percent = Math.round(duplicateQuestion.similarity * 100);
        return res.status(409).json({
          success: false,
          message: `Câu hỏi này đã có trong hệ thống (${percent}% giống câu hỏi hiện có).`,
          data: { duplicate: duplicateQuestion }
        });
      }

      changes.content = normalizedContent.trim();
    }

    if (answer !== undefined) {
      if (answer.trim() === '') {
        return res.status(400).json({ success: false, message: 'Đáp án không được để trống' });
      }
      changes.answer = answer.trim();
    }

    if (quizName !== undefined) {
      changes.quizName = normalizeQuizName(quizName);
    } else if (!existingQuestion.quizName) {
      changes.quizName = DEFAULT_QUIZ_NAME;
    }

    if (tags !== undefined) {
      changes.tags = normalizeTags(tags);
    }

    const imageSync = await syncQuestionImages({
      ...existingQuestion,
      ...changes,
      id,
      subjectId: changes.subjectId || existingQuestion.subjectId,
      content: changes.content ?? existingQuestion.content,
      answer: changes.answer ?? existingQuestion.answer
    });
    let audioSync;
    try {
      audioSync = await syncQuestionAudio(imageSync.question);
    } catch (error) {
      await deleteManagedImages(imageSync.uploadedPaths);
      throw error;
    }
    changes.content = audioSync.question.content;
    changes.answer = audioSync.question.answer;

    let updatedQuestion;
    try {
      updatedQuestion = await updateQuestionById(id, changes);
    } catch (error) {
      await Promise.all([
        deleteManagedImages(imageSync.uploadedPaths),
        deleteManagedAudio(audioSync.uploadedPaths)
      ]);
      throw error;
    }
    const [imageCleanup, audioCleanup] = await Promise.all([
      cleanupReplacedQuestionImages(existingQuestion, updatedQuestion),
      cleanupReplacedQuestionAudio(existingQuestion, updatedQuestion)
    ]);
    if (imageCleanup.error) {
      console.error('[question-images] Failed to remove replaced images:', imageCleanup.error.message);
    }
    if (audioCleanup.error) {
      console.error('[question-audio] Failed to remove replaced audio:', audioCleanup.error.message);
    }

    res.json({
      success: true,
      message: 'Cập nhật câu hỏi thành công',
      data: updatedQuestion,
      imageWarnings: imageSync.failures,
      audioWarnings: audioSync.failures
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Xóa câu hỏi khỏi ngân hàng đề
 */
export async function deleteQuestion(req, res, next) {
  try {
    const existingQuestion = await getQuestionById(req.params.id);
    if (!existingQuestion) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy câu hỏi' });
    }
    if (!await removeQuestion(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy câu hỏi' });
    }
    const [imageCleanup, audioCleanup] = await Promise.all([
      deleteQuestionImageFolder(existingQuestion),
      deleteQuestionAudioFolder(existingQuestion)
    ]);
    if (imageCleanup.error) {
      console.error('[question-images] Failed to remove deleted question images:', imageCleanup.error.message);
    }
    if (audioCleanup.error) {
      console.error('[question-audio] Failed to remove deleted question audio:', audioCleanup.error.message);
    }

    res.json({
      success: true,
      message: 'Xóa câu hỏi thành công!',
      imageCleanup: {
        deletedCount: imageCleanup.deletedCount,
        success: !imageCleanup.error
      },
      audioCleanup: {
        deletedCount: audioCleanup.deletedCount,
        success: !audioCleanup.error
      }
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Preview câu hỏi từ JSON trước khi import thật
 */
export async function previewImportQuestions(req, res, next) {
  try {
    const validation = await validateImportRequest(req);
    if (validation.error) {
      return res.status(validation.error.status).json({ success: false, message: validation.error.message });
    }

    const analysis = await buildImportAnalysis(validation.sourceQuestions, validation.db.questions, validation.subjectId, validation.quizName);

    res.json({
      success: true,
      message: 'Đã phân tích file JSON import.',
      data: {
        totalCount: analysis.totalCount,
        importableCount: analysis.importableCount,
        skippedCount: analysis.skippedCount,
        missingRequiredCount: analysis.missingRequiredCount,
        duplicateCount: analysis.duplicateCount,
        quizUpdatedCount: analysis.quizUpdatedCount,
        quizUpdates: analysis.quizUpdates.map(({ changes, ...item }) => item),
        skipped: analysis.skipped,
        results: analysis.results,
        previewQuestions: analysis.importableQuestions.slice(0, 5)
      }
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Import câu hỏi từ JSON dạng Moodle/API: { questions: [...] }
 */
export async function importQuestions(req, res, next) {
  try {
    const validation = await validateImportRequest(req);
    if (validation.error) {
      return res.status(validation.error.status).json({ success: false, message: validation.error.message });
    }

    const analysis = await buildImportAnalysis(validation.sourceQuestions, validation.db.questions, validation.subjectId, validation.quizName);
    const importedQuestions = analysis.importableQuestions.map(question => ({
      ...question,
      quizName: normalizeQuizName(question.quizName || validation.quizName || req.body?.quiz?.name)
    }));
    const skipped = analysis.skipped;

    if (importedQuestions.length === 0 && analysis.quizUpdates.length === 0) {
      return res.status(400).json({
        success: false,
        message: skipped.some(item => item.type === 'duplicate') ? 'Các câu hỏi trong file đã có trong hệ thống.' : 'Không có câu hỏi hợp lệ để import.',
        skipped,
        results: analysis.results
      });
    }

    const {
      syncedQuestions,
      uploadedImagePaths,
      uploadedAudioPaths,
      imageWarnings,
      audioWarnings
    } = importedQuestions.length > 0
      ? await syncImportedQuestionMedia(importedQuestions, validation.importedImages)
      : { syncedQuestions: [], uploadedImagePaths: [], uploadedAudioPaths: [], imageWarnings: [], audioWarnings: [] };

    if (syncedQuestions.length > 0) {
      try {
        await appendQuestions(syncedQuestions);
      } catch (error) {
        await Promise.all([
          deleteManagedImages(uploadedImagePaths),
          deleteManagedAudio(uploadedAudioPaths)
        ]);
        throw error;
      }
    }

    const quizUpdated = await applyQuizUpdates(analysis.quizUpdates);
    const quizUpdatedIds = new Set(quizUpdated.map(item => item.id));
    const results = analysis.results.map(item => {
      if (item.status === 'importable') return { ...item, status: 'imported' };
      // Không cập nhật được dạng bài: báo như câu trùng bình thường
      if (item.status === 'quiz_updated' && !quizUpdatedIds.has(item.matchedId)) return { ...item, status: 'duplicate' };
      return item;
    });
    const messageParts = [];
    if (importedQuestions.length > 0) messageParts.push(`Đã import ${importedQuestions.length} câu hỏi thành công.`);
    if (quizUpdated.length > 0) messageParts.push(`Đã chuyển ${quizUpdated.length} câu đã có sang dạng bài cấp thấp hơn.`);
    if (messageParts.length === 0) messageParts.push('Các câu hỏi trong file đã có trong hệ thống.');

    res.status(201).json({
      success: true,
      message: messageParts.join(' '),
      data: {
        importedCount: importedQuestions.length,
        quizUpdatedCount: quizUpdated.length,
        quizUpdates: quizUpdated,
        results,
        skippedCount: skipped.length,
        skipped,
        questions: syncedQuestions,
        imageWarnings,
        audioWarnings
      }
    });
  } catch (error) {
    next(error);
  }
}
