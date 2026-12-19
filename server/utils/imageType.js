const path = require('path');

// Identifies a cover image by its own bytes rather than the Content-Type a remote server claims.
// Anything else is refused: an SVG or HTML "cover" served from Codexa's own address could run
// script as the logged-in user, and other content has no business going through a cover proxy.
function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  const ascii = (from, to) => buf.toString('latin1', from, to);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (/^GIF8[79]a/.test(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) return 'image/avif';
  if (ascii(0, 2) === 'BM' && buf.readUInt32LE(6) === 0) return 'image/bmp';
  return null;
}

// Extensions a cover may be stored under. The /covers folder is served publicly, so the name must
// never come out as something a browser would run (.js, .html).
const COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.svg']);

// Extension for a cover taken out of a book: the book's own if it's an image one, otherwise
// decided by the bytes; null if it isn't an image at all.
function coverExtension(name, buf) {
  const ext = path.extname(name).toLowerCase();
  if (COVER_EXTENSIONS.has(ext)) return ext;
  const type = sniffImageType(buf);
  return type ? (type === 'image/jpeg' ? '.jpg' : `.${type.slice('image/'.length)}`) : null;
}

module.exports = { sniffImageType, coverExtension, COVER_EXTENSIONS };
