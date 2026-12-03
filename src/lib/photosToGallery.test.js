import { describe, it, expect } from 'vitest';
import { galleryNames } from './photosToGallery.js';

describe('galleryNames', () => {
  it('noms lisibles, uniques, en .jpg', () => {
    const n = galleryNames([
      { locNom: 'RDC', itemTitre: 'Fissure poutre' },
      { locNom: 'RDC', itemTitre: 'Fissure poutre' },
      { locNom: 'Façade Nord', itemTitre: 'Humidité / pied de mur' },
    ], 'Résidence Les Tilleuls');
    expect(n).toEqual([
      'AIChantier_Residence-Les-Tilleuls_RDC_Fissure-poutre_01.jpg',
      'AIChantier_Residence-Les-Tilleuls_RDC_Fissure-poutre_02.jpg',
      'AIChantier_Residence-Les-Tilleuls_Facade-Nord_Humidite-pied-de-mur_01.jpg',
    ]);
    expect(new Set(n).size).toBe(n.length);
  });
});
