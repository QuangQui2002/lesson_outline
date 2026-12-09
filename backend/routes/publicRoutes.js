import express from 'express';
import cors from 'cors';
import {
  exportPublicSubject,
  importPublicQuestions,
  getPublicApiInfo,
  getPublicQuestions,
  getPublicSubjects
} from '../controllers/publicApiController.js';
import { rateLimit } from '../middleware/rateLimit.js';

const router = express.Router();

// Cho mọi origin gọi (web, content script của extension khác), kể cả khi CORS_ORIGINS bị giới hạn
export const publicCors = cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type'], maxAge: 86400 });

const publicLimiter = rateLimit({
  windowMs: 60000,
  max: Number(process.env.PUBLIC_API_RATE_LIMIT || 120),
  message: 'Gọi API công khai quá nhiều, vui lòng thử lại sau 1 phút.'
});
const exportLimiter = rateLimit({
  windowMs: 60000,
  max: Number(process.env.PUBLIC_API_EXPORT_RATE_LIMIT || 10),
  message: 'Tải toàn bộ môn học quá nhiều lần, vui lòng thử lại sau 1 phút.'
});

const importLimiter = rateLimit({
  windowMs: 60000,
  max: Number(process.env.PUBLIC_IMPORT_RATE_LIMIT || 20),
  message: 'Import quá nhiều lần, vui lòng thử lại sau 1 phút.'
});

router.use(publicLimiter);
router.get('/', getPublicApiInfo);
router.get('/subjects', getPublicSubjects);
router.get('/subjects/:subjectId/export', exportLimiter, exportPublicSubject);
router.get('/questions', getPublicQuestions);
// Gửi câu hỏi trang review LMS vào ngân hàng câu hỏi (giống nút import của extension)
router.post('/import', importLimiter, importPublicQuestions);

export default router;
