import { isUtf8 } from 'node:buffer';

const prefix = Buffer.from('{"result":');
const digit = b => b >= 48 && b <= 57;
const hex = b => digit(b) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);

// Claude's main helper returns JSON.stringify({result: ...}). Recognize only
// that compact, single-field format. A miss always goes to JSON.parse and the
// normal field projection, including errors, extra fields and deep nesting.
// Walk bytes in place so large transcript strings never enter the JS heap.
export function compactResultFrame(bytes) {
  if (!bytes.subarray(0, prefix.length).equals(prefix) || bytes.at(-1) !== 125 || !isUtf8(bytes)) return false;
  let i = prefix.length;
  function string() {
    if (bytes[i++] !== 34) return false;
    while (i < bytes.length) {
      const b = bytes[i++];
      if (b === 34) return true;
      if (b < 32) return false;
      if (b !== 92) continue;
      const escape = bytes[i++];
      if (escape === 117) {
        for (let j = 0; j < 4; j++) if (!hex(bytes[i++])) return false;
      } else if (escape !== 34 && escape !== 92 && escape !== 47 && escape !== 98 &&
                 escape !== 102 && escape !== 110 && escape !== 114 && escape !== 116) return false;
    }
    return false;
  }
  function digits() {
    if (!digit(bytes[i])) return false;
    do { i++; } while (digit(bytes[i]));
    return true;
  }
  function value(depth) {
    if (depth > 128) return false;
    const b = bytes[i];
    if (b === 34) return string();
    if (b === 123 || b === 91) {
      const object = b === 123, end = object ? 125 : 93;
      i++;
      if (bytes[i] === end) { i++; return true; }
      for (;;) {
        if (object && (!string() || bytes[i++] !== 58)) return false;
        if (!value(depth + 1)) return false;
        if (bytes[i] === end) { i++; return true; }
        if (bytes[i++] !== 44) return false;
      }
    }
    if (b === 110 || b === 116 || b === 102) {
      const word = b === 110 ? 'null' : b === 116 ? 'true' : 'false';
      for (let j = 0; j < word.length; j++) if (bytes[i++] !== word.charCodeAt(j)) return false;
      return true;
    }
    if (b === 45) i++;
    if (bytes[i] === 48) i++;
    else if (!digits()) return false;
    if (bytes[i] === 46) { i++; if (!digits()) return false; }
    if (bytes[i] === 69 || bytes[i] === 101) {
      i++;
      if (bytes[i] === 43 || bytes[i] === 45) i++;
      if (!digits()) return false;
    }
    return true;
  }
  return value(0) && i === bytes.length - 1;
}
