// CONFLIT DE TEXTE HORS LIGNE — diagnostic 30/11 : la MÊME observation modifiée sur le téléphone
// (hors ligne) et sur le PC (en ligne). Avant : au retour du réseau, le texte du téléphone écrasait
// celui du PC sans prévenir. Maintenant : le texte de départ est retrouvé dans l'historique serveur
// et les deux modifications sont FUSIONNÉES (merge3). Sans historique → comportement d'avant.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeSupabase } from '../test/fakeSupabase.js';
import { resolveTextClash, itemRowSig } from './syncBase.js';
import { merge3 } from './liveText.js';

vi.mock('../supabase.js', () => ({ getSupabase: async () => globalThis.__fakeSb }));
vi.mock('./logger.js', () => ({ logEvent: () => {}, logWarn: () => {}, logError: () => {} }));
vi.mock('./pdfUtils.js', () => ({ renderPdfPage: vi.fn() }));

let db;
const lsByDevice = new Map();
let currentDevice = null;
function switchDevice(name) {
  if (currentDevice) lsByDevice.set(currentDevice, { ...localStorage });
  localStorage.clear();
  for (const [k, v] of Object.entries(lsByDevice.get(name) || {})) localStorage.setItem(k, v);
  currentDevice = name;
}
async function device(name) {
  switchDevice(name);
  vi.resetModules();
  const storage = await import('./storage.js');
  return { name, storage };
}
function seed(history) {
  db = createFakeSupabase({ history });
  globalThis.__fakeSb = db.client;
  db.T.aichantier_chantiers = [{ id: 'P', nom: 'Tilleuls', statut: 'en_cours', visites: [{ id: 'V', label: 'Visite 1' }], updated_at: '2026-11-30T08:00:00.000Z' }];
  db.T.aichantier_chantier_plans = [];
  db.T.aichantier_chantier_localisations = [{ id: 'rdc', chantier_id: 'P', visite_id: 'V', nom: 'RDC', sort_order: 0, plan_annotations: null }];
  db.T.aichantier_localisation_items = [
    { id: 'a', localisation_id: 'rdc', titre: 'Fissure poutre', commentaire: 'Fissure traversante en sous-face.', sort_order: 0 },
  ];
  db.T.aichantier_item_photos = [];
}
const locsOf = (ps) => ps[0].visites[0].localisations;
const editItem = (ps, id, patch) => [{ ...ps[0], visites: [{ ...ps[0].visites[0], localisations: locsOf(ps).map(l => ({ ...l, items: l.items.map(i => i.id === id ? { ...i, ...patch } : i) })) }] }];
const DIRTY = () => new Set(['P']);
const row = (id) => db.rows('aichantier_localisation_items').find(r => r.id === id);

async function scenario() {
  const TEL = await device('TEL');
  const telState = await TEL.storage.loadData();          // le téléphone a la visite… puis passe hors ligne
  const PC = await device('PC');
  const pcState = await PC.storage.loadData();
  expect(await PC.storage.saveData(editItem(pcState, 'a', { commentaire: 'Fissure traversante en sous-face. Témoins posés par le PC.' }), null, DIRTY())).toBe(true);
  switchDevice('TEL');                                     // retour du réseau sur le téléphone
  const merged = [];
  const off = TEL.storage.onTextMerged(id => merged.push(id));
  const ok = await TEL.storage.saveData(editItem(telState, 'a', { commentaire: 'Ouverture 0,3 mm. Fissure traversante en sous-face.' }), null, DIRTY());
  await new Promise(r => setTimeout(r, 5));
  off();
  return { ok, merged };
}

beforeEach(() => { lsByDevice.clear(); currentDevice = null; });

describe('conflit de texte hors ligne — fusion au lieu d\'écrasement', () => {
  it('les deux modifications sont gardées (historique serveur disponible) et l\'écran est rechargé', async () => {
    seed(true);
    const { ok, merged } = await scenario();
    expect(ok).toBe(true);
    expect(row('a').commentaire).toBe('Ouverture 0,3 mm. Fissure traversante en sous-face. Témoins posés par le PC.');
    expect(merged).toEqual(['P']);
  });

  it('sans historique : comportement d\'avant (version du téléphone), sans erreur', async () => {
    seed(false);
    const { ok, merged } = await scenario();
    expect(ok).toBe(true);
    expect(row('a').commentaire).toBe('Ouverture 0,3 mm. Fissure traversante en sous-face.');
    expect(merged).toEqual([]);
  });
});

describe('resolveTextClash', () => {
  const base = { titre: 'T', commentaire: 'abc def', suivi: 'rien', urgence: 'basse' };
  const sig = (r) => itemRowSig(r);
  it('fusionne le commentaire à partir de la version de départ retrouvée', () => {
    const mine = { ...base, commentaire: 'X abc def' }, theirs = { ...base, commentaire: 'abc def Y' };
    const r = resolveTextClash({ row: mine, srv: theirs, localSig: sig(mine), serverSig: sig(theirs), base: sig(base), pastRows: [theirs, base], merge: merge3 });
    expect(r).toEqual({ texts: { commentaire: 'X abc def Y' }, unresolved: false });
  });
  it('version de départ introuvable → non résolu', () => {
    const mine = { ...base, commentaire: 'X abc def' }, theirs = { ...base, commentaire: 'abc def Y' };
    const r = resolveTextClash({ row: mine, srv: theirs, localSig: sig(mine), serverSig: sig(theirs), base: sig(base), pastRows: [theirs], merge: merge3 });
    expect(r.unresolved).toBe(true);
  });
  it('conflit sur le suivi (pas du texte) → non résolu (version locale + corbeille, comme avant)', () => {
    const mine = { ...base, suivi: 'fait' }, theirs = { ...base, suivi: 'en_cours' };
    const r = resolveTextClash({ row: mine, srv: theirs, localSig: sig(mine), serverSig: sig(theirs), base: sig(base), pastRows: [base], merge: merge3 });
    expect(r.unresolved).toBe(true);
  });
});

describe('adoptRemoteItemText — la version reprise devient la base (fusions en chaîne)', () => {
  it('après reprise du texte serveur, la base pointe sur ce texte', async () => {
    vi.resetModules();
    localStorage.clear();
    const sb = await import('./syncBase.js');
    const st = (c) => ({ id: 'a', titre: 'T', commentaire: c, suivi: 'rien', urgence: 'basse', commentaireAlign: 'left', statut: 'rapport' });
    const rowSig = (c) => sb.itemRowSig({ titre: 'T', commentaire: c, suivi: 'rien', urgence: 'basse', commentaire_align: 'left', statut: 'rapport' });
    sb.setBase('i:a', rowSig('départ'));
    const out = sb.adoptRemoteItemText(st('départ'), st('fusionné'));
    expect(out.commentaire).toBe('fusionné');
    expect(sb.getBase('i:a').split('.')[1]).toBe(rowSig('fusionné').split('.')[1]);
  });
});

describe('alignBaseWithServer', () => {
  it('état affiché = serveur → la base suit ; état modifié ici → base inchangée', async () => {
    vi.resetModules(); localStorage.clear();
    const sb = await import('./syncBase.js');
    const it = (id, c) => ({ id, titre: 'T', commentaire: c, suivi: 'rien', urgence: 'basse', commentaireAlign: 'left', statut: 'rapport' });
    const rowSig = (c) => sb.itemRowSig({ titre: 'T', commentaire: c, suivi: 'rien', urgence: 'basse', commentaire_align: 'left', statut: 'rapport' });
    const proj = (items) => [{ id: 'P', visites: [{ id: 'V', localisations: [{ id: 'l', items }] }] }];
    sb.setBase('i:a', rowSig('vieux')); sb.setBase('i:b', rowSig('vieux'));
    sb.alignBaseWithServer(proj([it('a', 'serveur'), it('b', 'serveur')]), proj([it('a', 'serveur'), it('b', 'modifié ici')]));
    expect(sb.getBase('i:a').split('.')[1]).toBe(rowSig('serveur').split('.')[1]);
    expect(sb.getBase('i:b').split('.')[1]).toBe(rowSig('vieux').split('.')[1]);
  });
});
