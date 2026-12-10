import { describe, it, expect } from 'vitest';
import { photoShownSrc, hasComposite } from './photoSrc.js';

describe('image affichée d\'une photo (incident 10/12, vignettes toutes identiques)', () => {
  it('image annotée SANS annotation → photo d\'origine (répare les photos déjà touchées)', () => {
    const ph = { data: 'orig-B', annotated: 'capture-de-A', annotations: [] };
    expect(hasComposite(ph)).toBe(false);
    expect(photoShownSrc(ph)).toBe('orig-B');
    expect(photoShownSrc({ data: 'orig', annotated: 'x' })).toBe('orig');
  });
  it('image annotée AVEC annotations → image annotée (inchangé)', () => {
    const ph = { data: 'orig', annotated: 'annot', annotations: [{ type: 'pen' }] };
    expect(hasComposite(ph)).toBe(true);
    expect(photoShownSrc(ph)).toBe('annot');
  });
  it('pas d\'original → image annotée en dernier recours ; rien → null', () => {
    expect(photoShownSrc({ annotated: 'annot' })).toBe('annot');
    expect(photoShownSrc({})).toBe(null);
    expect(photoShownSrc(null)).toBe(null);
  });
});
