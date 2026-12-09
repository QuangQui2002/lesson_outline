const HTML_ENTITIES = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'"
};

function getAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? (match[2] ?? match[3] ?? match[4] ?? '') : '';
}

function decodeEntities(text) {
  return text
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, entity => HTML_ENTITIES[entity] ?? entity)
    .replace(/&#(\d{1,6});/g, (entity, code) => {
      const value = Number(code);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
    });
}

/**
 * HTML câu hỏi/đáp án -> chữ thường. Ảnh thành "[Hình: url]", audio thành "[Audio: url]"
 * để bên dùng API vẫn biết câu có ảnh/âm thanh (ảnh base64 thì chỉ ghi [Hình]).
 */
export function htmlToPlainText(html = '') {
  return decodeEntities(String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<audio\b[\s\S]*?<\/audio>/gi, tag => {
      // Ưu tiên src (link đã lưu, tải công khai được) rồi mới tới link LMS gốc trong data-audio-key
      const sourceTag = tag.match(/<source\b[^>]*>/i)?.[0] || '';
      let url = getAttribute(tag.match(/^<audio\b[^>]*>/i)?.[0] || '', 'src') || getAttribute(sourceTag, 'src');
      if (!url) {
        url = getAttribute(tag, 'data-audio-key');
        try { url = decodeURIComponent(url); } catch { /* giữ nguyên */ }
      }
      return url ? `\n[Audio: ${url}]\n` : '\n[Audio]\n';
    })
    .replace(/<img\b[^>]*>/gi, tag => {
      const source = getAttribute(tag, 'src');
      return source && !/^data:/i.test(source) ? ` [Hình: ${source}] ` : ' [Hình] ';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
