function makeDecoder(encoding) {
  try {
    return new TextDecoder(String(encoding || 'utf-8'));
  } catch (e) {
    throw new Error('Encoding not recognized: ' + encoding);
  }
}

module.exports = {
  encodingExists(encoding) {
    try { new TextDecoder(String(encoding)); return true; } catch (e) { return false; }
  },
  getDecoder(encoding) {
    const d = makeDecoder(encoding);
    return {
      write(buf) { return d.decode(buf, { stream: true }); },
      end() { return d.decode(); }
    };
  },
  decode(buf, encoding) {
    return makeDecoder(encoding).decode(buf);
  },
  encode(str) {
    return Buffer.from(String(str), 'utf8');
  }
};
