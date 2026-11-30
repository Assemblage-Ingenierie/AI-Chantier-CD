import { describe, it, expect } from 'vitest';
import { textLines, chunkItemText, flattenBlocks, splitTextSegs } from './layout.js';
import { stripMarkup } from '../../../lib/markup.jsx';
import { PIERRE_VARIANTS, PIERRE_SECTIONS } from './pierreText.js';

const flat = (t) => stripMarkup(t).replace(/\s+/g, '');
const ALL = flat(PIERRE_SECTIONS.map(([t, ps]) => t + ps.join('')).join(''));

describe('découpage des textes v2 — texte réel de Pierre, toutes structures', () => {
  for (const [name, html] of Object.entries(PIERRE_VARIANTS)) {
    it(`${name} : découpé en lignes, rien de perdu, gras conservé, plusieurs blocs`, () => {
      const lines = textLines(html);
      expect(lines.length).toBeGreaterThanOrEqual(PIERRE_SECTIONS.length * 2); // ≥ titres + paragraphes
      expect(flat(lines.join(''))).toBe(ALL);                                  // aucun texte perdu / dupliqué
      expect(lines.some(l => /<(strong|b)>Description des bâtiments<\/(strong|b)>/.test(l))).toBe(true);
      const chunks = chunkItemText('it', html);
      expect(chunks.length).toBeGreaterThan(5);                                // le texte se répartit
      expect(flat(chunks.map(c => c.text).join(''))).toBe(ALL);
      for (const c of chunks) expect(stripMarkup(c.text).length).toBeLessThan(1400); // aucun bloc géant
    });
  }
  it('saut manuel avant la ligne n → bloc qui commence exactement à cette ligne', () => {
    const lines = textLines(PIERRE_VARIANTS.nested);
    const n = lines.findIndex(l => l.includes('Fissures et sols'));
    const chunks = chunkItemText('it', PIERRE_VARIANTS.nested, new Set([`it_l${n}`]));
    const c = chunks.find(x => x.id === `it_l${n}`);
    expect(c).toBeTruthy();
    expect(c.text.startsWith(lines[n])).toBe(true);
  });
  it('ancienne coupe _pN : convertie sur la ligne qui commence au même endroit', () => {
    const html = PIERRE_VARIANTS.flat;
    const parts = splitTextSegs(html);
    const i = parts.findIndex(p => p.includes('Bois')) - 1; // coupe « avant Bois »
    const chunks = chunkItemText('it', html, new Set(), new Set([`it_p${i}`]));
    const c = chunks.find(x => x.legacyBreakId === `it_p${i}`);
    expect(c).toBeTruthy();
    expect(stripMarkup(c.text).trim().startsWith('Bois')).toBe(true);
  });
  it('flattenBlocks : blocs de texte enchaînés (1er = en-tête), ids stables par ligne', () => {
    const locs = [{ id: 'L', nom: 'Z', items: [{ id: 'it', titre: 'Constat', commentaire: PIERRE_VARIANTS.oneDivBr, photos: [] }] }];
    const blocks = flattenBlocks(locs, false, 2, new Set(), new Map(), false, [], new Set()).filter(b => b.type === 'item');
    expect(blocks[0].id).toBe('it');
    expect(blocks[0].mode).toBe('text');
    expect(blocks.slice(1).every(b => b.mode === 'cont' && /^it_l\d+$/.test(b.id))).toBe(true);
    expect(blocks.slice(0, -1).every(b => b.chunkNext)).toBe(true);
  });
  it('texte court : un seul bloc, inchangé', () => {
    const html = '<div>Rien à signaler.</div>';
    expect(chunkItemText('it', html).map(c => c.text)).toEqual(['<div>Rien à signaler.</div>']);
  });
});
