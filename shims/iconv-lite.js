// Cloudflare Workers-compatible replacement for iconv-lite.
function makeDecoder(encoding) {
  try {
    return new TextDecoder(String(encoding || 'utf-8'));
  } catch {
    throw new Error('Encoding not recognized: ' + encoding);
  }
}

module.exports = {
  encodingExists(encoding) {
    try {
      new TextDecoder(String(encoding));
      return true;
    } catch {
      return false;
    }
  },
  getDecoder(encoding) {
    const decoder = makeDecoder(encoding);
    return {
      write(buf) {
        return decoder.decode(buf, { stream: true });
      },
      end() {
        return decoder.decode();
      }
    };
  },
  decode(buf, encoding) {
    return makeDecoder(encoding).decode(buf);
  },
  encode(str) {
    return Buffer.from(String(str), 'utf8');
  }
};
