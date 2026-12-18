// Version this shaping independently of legacy exportValue: an admitted
// chat reference must regenerate the same input fingerprint on every resume.
export function chatDocumentParagraphsV1(text: string): string[] {
  if (text.length > 450_000 || !text.trim()) throw Error("EXPORT_LIMIT");
  const normalized = text.replace(/\r\n?/g, "\n");
  const blocks: string[] = [];
  let start = 0;
  // Break only at existing paragraph boundaries, not mid-word or mid-line.
  // Longer inputs with >256 paragraphs retain their remaining text in
  // the final block so the native codec/production plan's cap still applies.
  for (const separator of normalized.matchAll(/\n\n(?=[^\S\n]*\S)/g)) {
    const end = separator.index;
    if (blocks.length === 255) break;
    const block = normalized.slice(start, end);
    if (!block.trim()) continue;
    blocks.push(block);
    start = end + 2;
  }
  blocks.push(normalized.slice(start));
  return blocks;
}
