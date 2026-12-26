import zlib from 'node:zlib';

const DEFAULT_THRESHOLD_BYTES = 256;
const COMPRESSIBLE_RE = /^(?:application\/json|application\/javascript|text\/|image\/svg\+xml)/i;

function pickEncoding(acceptEncodingHeader) {
  if (!acceptEncodingHeader || typeof acceptEncodingHeader !== 'string') return null;
  const header = acceptEncodingHeader.toLowerCase();
  if (header.includes('gzip')) return 'gzip';
  if (header.includes('deflate')) return 'deflate';
  return null;
}

/**
 * Lightweight gzip/deflate compression middleware for REST responses using Node's built-in zlib.
 * Keeps free-tier bandwidth low during history paging without extra npm dependencies.
 */
export function compressionMiddleware({ thresholdBytes = DEFAULT_THRESHOLD_BYTES } = {}) {
  return function compress(req, res, next) {
    const encoding = pickEncoding(req.headers['accept-encoding']);
    if (!encoding) return next();

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    function appendVary() {
      const existing = res.getHeader('Vary');
      if (!existing) {
        res.setHeader('Vary', 'Accept-Encoding');
      } else if (!String(existing).toLowerCase().includes('accept-encoding')) {
        res.setHeader('Vary', `${existing}, Accept-Encoding`);
      }
    }

    function sendCompressedBuffer(buf, contentType) {
      if (
        res.headersSent ||
        res.getHeader('Content-Encoding') ||
        !COMPRESSIBLE_RE.test(String(contentType || '')) ||
        buf.length < thresholdBytes
      ) {
        return originalSend(buf);
      }

      const compressed =
        encoding === 'gzip' ? zlib.gzipSync(buf) : zlib.deflateSync(buf);

      // Only use compression when it actually shrinks the response.
      if (compressed.length >= buf.length) {
        return originalSend(buf);
      }

      appendVary();
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Content-Length', compressed.length);
      if (contentType) {
        res.setHeader('Content-Type', contentType);
      }
      return res.end(compressed);
    }

    res.json = function compressedJson(body) {
      if (res.headersSent || res.getHeader('Content-Encoding')) {
        return originalJson(body);
      }
      const jsonStr = JSON.stringify(body);
      const buf = Buffer.from(jsonStr, 'utf8');
      if (buf.length < thresholdBytes) {
        return originalJson(body);
      }
      return sendCompressedBuffer(buf, 'application/json; charset=utf-8');
    };

    res.send = function compressedSend(body) {
      if (res.headersSent || res.getHeader('Content-Encoding')) {
        return originalSend(body);
      }
      if (typeof body === 'string') {
        const contentType = res.getHeader('Content-Type') || 'text/html; charset=utf-8';
        return sendCompressedBuffer(Buffer.from(body, 'utf8'), contentType);
      }
      if (Buffer.isBuffer(body)) {
        const contentType = res.getHeader('Content-Type') || '';
        return sendCompressedBuffer(body, contentType);
      }
      return originalSend(body);
    };

    return next();
  };
}
