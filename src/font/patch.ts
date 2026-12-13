import type { Settings } from '../shared/types.ts';
import { parseCmap } from './cmap.ts';
import { buildGsub, parseGsub } from './gsub.ts';
import { planFont } from './rules.ts';
import { buildSfnt } from './sfnt.ts';
import { toSfnt } from './woff.ts';

export interface PatchResult {
  /** Patched font as plain TTF/OTF, or null if no rule applies to this font. */
  bytes: Uint8Array | null;
  format: 'truetype' | 'opentype';
  applied: number;
  /** Forms the font can't draw (missing characters); the DOM fallback must cover them. */
  missing: string[];
}

export async function patchFont(input: Uint8Array, settings: Settings): Promise<PatchResult> {
  const font = await toSfnt(input);
  const format = font.flavor === 0x4f54544f ? 'opentype' : 'truetype';
  const cmapTable = font.tables.get('cmap');
  if (!cmapTable) throw new Error('font has no cmap');
  const plan = planFont(settings, parseCmap(cmapTable));
  if (!plan.applied) return { bytes: null, format, applied: 0, missing: plan.missing };

  const oldGsub = font.tables.get('GSUB');
  font.tables.set('GSUB', buildGsub(oldGsub ? parseGsub(oldGsub) : null, plan.additions));
  font.tables.delete('DSIG'); // signature no longer matches
  return { bytes: buildSfnt(font), format, applied: plan.applied, missing: plan.missing };
}
