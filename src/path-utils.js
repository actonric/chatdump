function sanitizeAccountKey(value) {
  return String(value || '').replace(/[/\\:*?"<>|]/g, '_');
}

// Characters macOS refuses in a file name (EILSEQ): control characters, Unicode noncharacters such as
// U+5FFFF, and half of a surrogate pair.
const UNWRITABLE = /[\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}]/gu;

// Keep at most `max` characters without cutting an emoji or other two-unit character in half.
function cutAt(text, max) {
  return Array.from(text).slice(0, max).join('');
}

function sanitizeFilenameTitle(value) {
  return cutAt(
    String(value || 'untitled')
      .replace(/[/\\:*?"<>|]/g, '_')
      .replace(/\s+/g, '_')
      .replace(UNWRITABLE, ''),
    80,
  );
}

module.exports = { UNWRITABLE, cutAt, sanitizeAccountKey, sanitizeFilenameTitle };
