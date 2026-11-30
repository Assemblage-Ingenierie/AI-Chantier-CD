import { describe, it, expect } from 'vitest';
import { textUnits, chunkItemText, flattenBlocks } from './layout.js';

const para = (n, len = 200) => `<div>${`Phrase ${n}. `.repeat(Math.ceil(len / 10)).trim()}</div>`;

describe('découpage des textes en pages (30/11)', () => {
  it('HTML : une unité par paragraphe, HTML d\'origine conservé (mise en forme intacte)', () => {
    const html = '<div><b>Titre</b></div><div><br></div><div>Texte <i>ital</i>.</div>';
    const { units, html: isHtml } = textUnits(html);
    expect(isHtml).toBe(true);
    expect(units.join('')).toBe(html);
    expect(units).toHaveLength(3);
  });
  it('paragraphe géant : coupé en fin de phrase, jamais dans une balise', () => {
    const big = `<div>${'Une phrase assez longue pour remplir. '.repeat(40)}<b>Gras. Encore gras. </b>${'Fin de texte ici. '.repeat(20)}</div>`;
    const { units } = textUnits(big);
    expect(units.length).toBeGreaterThan(1);
    for (const u of units) {
      expect(u.startsWith('<div>')).toBe(true);
      expect(u.endsWith('</div>')).toBe(true);
      expect((u.match(/<b>/g) || []).length).toBe((u.match(/<\/b>/g) || []).length);
    }
  });
  it('texte long → petits blocs (la page se remplit jusqu\'en bas), ids stables par unité', () => {
    const html = Array.from({ length: 12 }, (_, i) => para(i)).join('');
    const chunks = chunkItemText('it', html);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0].id).toBe('it');
    expect(chunks.slice(1).every(c => /^it_u\d+$/.test(c.id))).toBe(true);
    expect(chunks.map(c => c.text).join('')).toBe(html); // rien ne change dans le texte
  });
  it('coupe manuelle avant l\'unité n → nouveau bloc qui commence exactement là', () => {
    const html = Array.from({ length: 4 }, (_, i) => para(i, 50)).join('');
    const chunks = chunkItemText('it', html, (n) => n === 2);
    expect(chunks.map(c => c.start)).toEqual([0, 2]);
    expect(chunks[1].id).toBe('it_u2');
  });
  it('flattenBlocks : ancienne coupe _p1 = saut avant l\'unité 2 ; nouvelle _u3 aussi', () => {
    const html = Array.from({ length: 5 }, (_, i) => para(i, 50)).join('');
    const locs = [{ id: 'L', nom: 'Z', items: [{ id: 'it', titre: 'T', commentaire: html, photos: [] }] }];
    const ids = (pb, br) => flattenBlocks(locs, false, 2, new Set(pb), new Map(), false, [], new Set(br)).filter(b => b.type === 'item').map(b => b.id);
    expect(ids(['it_p1'], [])).toEqual(['it', 'it_u2']);
    expect(ids([], ['it_u3'])).toEqual(['it', 'it_u3']);
  });
  it('texte brut : paragraphes conservés', () => {
    const t = 'Premier paragraphe.\n\nDeuxième paragraphe.';
    const { units, sep } = textUnits(t);
    expect(units).toEqual(['Premier paragraphe.', 'Deuxième paragraphe.']);
    expect(sep).toBe('\n\n');
  });
});
