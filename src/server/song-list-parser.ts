import path from 'node:path';

const AUDIO_EXT_RE = /\.(mp3|flac|m4a|aac|ogg|opus|wav|webm)$/i;

const JUNK_RES: RegExp[] = [
  /@[a-zA-Z0-9_]{3,}/g,
  /https?:\/\/\S+/gi,
  /t\.me\/\S+/gi,
  /\((?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video)|lyrics?|hd|hq|320\s*kbps|128\s*kbps)\)/gi,
  /\[(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video)|lyrics?|hd|hq|320\s*kbps|128\s*kbps|flac)\]/gi
];

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x0*27;/gi, "'");
}

function cleanSongEntry(raw: string): string {
  let text = decodeHtmlEntities(raw).replace(/\r/g, '').trim();
  if (!text) return '';
  // Strip leading list numbering / bullets: "1. ", "02 - ", "- ", "• "
  text = text.replace(/^(?:[-•*–—]\s+|\d{1,4}\s*[.)]\s+)/, '');
  // If path-like, take basename
  if (text.includes('/') || text.includes('\\')) {
    const looksLikeFile = AUDIO_EXT_RE.test(text);
    if (looksLikeFile) {
      text = path.basename(text.replace(/\\/g, '/'));
    }
  }
  if (AUDIO_EXT_RE.test(text)) {
    text = text.replace(AUDIO_EXT_RE, '');
  }
  text = text.replace(/_/g, ' ');
  for (const re of JUNK_RES) {
    text = text.replace(re, '');
  }
  // Remove trailing duplicate counter like " (2)"
  text = text.replace(/\s+\(\d+\)$/, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length < 2) return '';
  // Ignore common placeholder lines
  if (/^(unknown|track|audio|file not included|voice message|sticker|photo|video)$/i.test(text)) {
    return '';
  }
  return text;
}

function flattenTgText(textField: unknown): string {
  if (typeof textField === 'string') return textField;
  if (Array.isArray(textField)) {
    return textField
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function extractFromTelegramJson(raw: string): string[] {
  const parsed = JSON.parse(raw) as {
    messages?: Array<{
      media_type?: string;
      file?: string;
      file_name?: string;
      title?: string;
      performer?: string;
      text?: unknown;
    }>;
  };
  if (!Array.isArray(parsed?.messages)) return [];

  const out: string[] = [];
  for (const msg of parsed.messages) {
    if (!msg || typeof msg !== 'object') continue;
    const isAudio =
      msg.media_type === 'audio_file' ||
      (typeof msg.file === 'string' && AUDIO_EXT_RE.test(msg.file)) ||
      (typeof msg.file_name === 'string' && AUDIO_EXT_RE.test(msg.file_name));

    if (isAudio) {
      if (msg.performer && msg.title) {
        out.push(`${msg.performer} - ${msg.title}`);
      } else if (msg.title) {
        out.push(msg.title);
      } else if (msg.file_name) {
        out.push(msg.file_name);
      } else if (msg.file) {
        out.push(path.basename(msg.file));
      }
      continue;
    }

    const txt = flattenTgText(msg.text);
    if (txt && txt.includes(' - ') && txt.length < 180) {
      for (const line of txt.split('\n')) {
        if (line.trim() && line.trim().includes(' - ')) out.push(line.trim());
      }
    }
  }
  return out;
}

function extractFromTelegramHtml(raw: string): string[] {
  const out: string[] = [];

  // 1. Pull audio file paths from href="files/..." or href="music/..."
  const hrefRe = /href=["']([^"']+\.(?:mp3|flac|m4a|aac|ogg|opus|wav|webm))["']/gi;
  for (const m of raw.matchAll(hrefRe)) {
    const file = decodeHtmlEntities(m[1]);
    out.push(path.basename(file.replace(/\\/g, '/')));
  }

  // 2. Pull Telegram HTML export media blocks: <div class="title bold">...</div> followed closely by <div class="status details">...</div>
  const blockRe =
    /<div class="title[^"]*">([\s\S]*?)<\/div>([\s\S]{0,240}?)(?:<div class="status[^"]*">([\s\S]*?)<\/div>)?/gi;
  for (const m of raw.matchAll(blockRe)) {
    const titleRaw = m[1].replace(/<[^>]+>/g, ' ').trim();
    const statusRaw = (m[3] || '').replace(/<[^>]+>/g, ' ').trim();
    if (!titleRaw) continue;
    // Skip duration/file-size-only status rows; keep artist/performer when formatted nicely
    const cleanedTitle = decodeHtmlEntities(titleRaw);
    if (/^\d{1,2}:\d{2}$/.test(cleanedTitle) || /^File not included/i.test(cleanedTitle)) continue;
    if (statusRaw && !/\b(KB|MB|GB|bytes?|not included)\b/i.test(statusRaw) && !/^\d{1,2}:\d{2}/.test(statusRaw)) {
      const artistPart = statusRaw.split(',')[0].trim();
      if (artistPart && artistPart.length < 80 && !cleanedTitle.includes(' - ')) {
        out.push(`${artistPart} - ${cleanedTitle}`);
        continue;
      }
    }
    if (AUDIO_EXT_RE.test(cleanedTitle) || cleanedTitle.includes(' - ')) {
      out.push(cleanedTitle);
    }
  }

  return out;
}

function extractFromM3u(raw: string): string[] {
  const out: string[] = [];
  let pendingExtInf: string | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      pendingExtInf = comma >= 0 ? line.slice(comma + 1).trim() : null;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingExtInf) {
      out.push(pendingExtInf);
      pendingExtInf = null;
    } else {
      out.push(line);
    }
  }
  return out;
}

/**
 * Extracts and deduplicates clean `Artist - Title` song names from:
 * - Telegram Desktop JSON export (`result.json`)
 * - Telegram Desktop HTML export (`messages.html`)
 * - M3U / M3U8 playlists
 * - Plain text song lists (one per line)
 */
export function extractSongNames(content: string, filename?: string): string[] {
  if (!content || !content.trim()) return [];
  const lowerName = (filename || '').toLowerCase();
  const trimmed = content.trim();

  let rawEntries: string[] = [];

  if (lowerName.endsWith('.json') || (trimmed.startsWith('{') && trimmed.includes('"messages"'))) {
    try {
      rawEntries = extractFromTelegramJson(trimmed);
    } catch {
      rawEntries = trimmed.split(/\r?\n/);
    }
  } else if (
    lowerName.endsWith('.html') ||
    lowerName.endsWith('.htm') ||
    (trimmed.includes('<div class="') && (trimmed.includes('media_audio') || trimmed.includes('class="title')))
  ) {
    rawEntries = extractFromTelegramHtml(trimmed);
  } else if (lowerName.endsWith('.m3u') || lowerName.endsWith('.m3u8') || trimmed.startsWith('#EXTM3U')) {
    rawEntries = extractFromM3u(trimmed);
  } else {
    rawEntries = trimmed.split(/\r?\n/);
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawEntries) {
    const cleaned = cleanSongEntry(raw);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}
