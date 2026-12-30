export const HEIGHT_HELP = 'Type the height in metres (1.80) or centimetres (180).';

/** A typed height in metres: `undefined` when left blank, `null` when it cannot be read. */
export function parseHeight(text: string): number | null | undefined {
  const t = text.trim().replace(',', '.');
  if (!t) return undefined;
  const m = /^(\d+(?:\.\d*)?|\.\d+)\s*(cm|m)?$/i.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]?.toLowerCase();
  const metres = unit === 'cm' || (!unit && n >= 100) ? n / 100 : n;
  return metres >= 1 && metres <= 2.3 ? metres : null;
}
