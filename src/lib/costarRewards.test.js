import { describe, it, expect } from 'vitest';
import { canUseGameMode, applyReview, emptyState, normalizeState, toggleEquip, unlockedIds, MISSIONS, COSMETICS, SLOTS, isFanParticipant, fanPunchline } from './costarRewards.js';

const day = new Date(2026, 3, 15, 15, 0); // mercredi d'avril, 15 h : aucune mission de jour / saison / heure
const night = new Date(2026, 3, 15, 22, 30);

describe('Vestiaire de Costar — missions et cosmétiques', () => {
  it('catalogue cohérent : chaque mission débloque un cosmétique existant, un seul par mission', () => {
    const rewards = MISSIONS.map(m => m.reward);
    expect(new Set(rewards).size).toBe(rewards.length);
    rewards.forEach(r => expect(COSMETICS[r]).toBeTruthy());
    Object.values(COSMETICS).forEach(c => expect(SLOTS).toContain(c.slot));
  });

  it('première relecture → lunettes de soleil, portées tout de suite', () => {
    const { state, completed } = applyReview(emptyState(), { note: 6, observations: 4, projectId: 'p1' }, day);
    expect(completed.map(m => m.id)).toEqual(['premiere', 'milieu']); // 6/10 → corne de licorne aussi
    expect(state.equipped.eyes).toBe('lunettes');
    expect(state.unseen).toEqual(['lunettes', 'licorne']);
  });

  it('corbeille qui déborde (5 éléments supprimés ou plus) → odeur de poubelle', () => {
    expect(applyReview(emptyState(), { note: 6, observations: 4, projectId: 'p1', trashed: 4 }, day).completed.map(m => m.reward)).not.toContain('poubelle');
    const r = applyReview(emptyState(), { note: 6, observations: 4, projectId: 'p1', trashed: 5 }, day);
    expect(r.completed.map(m => m.reward)).toContain('poubelle');
    expect(r.state.equipped.aura).toBe('poubelle');
    expect(normalizeState(JSON.parse(JSON.stringify(r.state))).stats.trashy).toBe(true);
  });
  it('voyages + fan-club : tea time, grand cru, larmes de crocodile, été, visite avec Thomas', () => {
    const at = (m, h) => new Date(2026, m, 10, h, 30);
    expect(applyReview(emptyState(), { note: 6, observations: 2 }, at(2, 16)).completed.map(m => m.reward)).toContain('londres');
    expect(applyReview(emptyState(), { note: 6, observations: 2 }, at(2, 17)).completed.map(m => m.reward)).not.toContain('londres');
    // Dégustation (Dijon) : 3 relectures DE SUITE du même rapport le même jour.
    let d = applyReview(emptyState(), { note: 6, observations: 2, projectId: 'p', reportId: 'p|v' }, at(2, 10)).state;
    d = applyReview(d, { note: 6, observations: 2, projectId: 'p', reportId: 'p|v' }, at(2, 11)).state;
    expect(unlockedIds(d.stats)).not.toContain('dijon');
    expect(applyReview(d, { note: 6, observations: 2, projectId: 'p', reportId: 'p|v' }, at(2, 12)).completed.map(m => m.reward)).toContain('dijon');
    let e = applyReview(emptyState(), { note: 6, observations: 2, projectId: 'p', reportId: 'p|v' }, at(2, 10)).state;
    e = applyReview(e, { note: 6, observations: 2, projectId: 'q', reportId: 'q|v' }, at(2, 11)).state;
    expect(applyReview(e, { note: 6, observations: 2, projectId: 'p', reportId: 'p|v' }, at(2, 12)).completed.map(m => m.reward)).not.toContain('dijon');
    let st = applyReview(emptyState(), { note: 3, observations: 2 }, at(2, 10)).state;
    expect(unlockedIds(st.stats)).not.toContain('nimes');
    expect(applyReview(st, { note: 4, observations: 2 }, at(2, 11)).completed.map(m => m.reward)).toContain('nimes');
    expect(applyReview(emptyState(), { note: 6, observations: 2 }, at(6, 10)).completed.map(m => m.reward)).toContain('bale');
    // Portrait « Sous ses yeux » : relecture pendant que Thomas est connecté.
    expect(applyReview(emptyState(), { note: 6, observations: 2, text: 'Flèche excessive', fanOnline: false }, at(2, 10)).completed.map(m => m.reward)).not.toContain('fan');
    expect(applyReview(emptyState(), { note: 6, observations: 2, fanOnline: true }, at(2, 10)).completed.map(m => m.reward)).toContain('fan');
    expect(fanPunchline()).toContain('Thomas était connecté');
    const r = applyReview(emptyState(), { note: 6, observations: 2, fanOnline: true }, at(2, 10));
    expect(r.completed.map(m => m.reward)).toContain('fan');
    expect(r.state.equipped.cadre).toBe('fan');
    expect(isFanParticipant({ email: 'Thomas@assemblage.net' })).toBe(true);
    expect(isFanParticipant({ nom: 'Thomas Cassetari-Moureaux' })).toBe(true);
    expect(isFanParticipant({ nom: 'Thibaud Cravatte', email: 'thibaud@assemblage.net' })).toBe(false);
  });
  it('rapport vide ou note invalide : rien ne bouge', () => {
    expect(applyReview(emptyState(), { note: 0, observations: 0 }, day).completed).toEqual([]);
    expect(applyReview(emptyState(), { note: NaN, observations: 4 }, day).state.stats.reviews).toBe(0);
  });

  it('7/10 → nœud papillon ; 4/10 → pansement ; après 20 h → lampe frontale', () => {
    let st = applyReview(emptyState(), { note: 7, observations: 2, projectId: 'a' }, day).state;
    expect(unlockedIds(st.stats)).toEqual(expect.arrayContaining(['lunettes', 'noeud']));
    const r = applyReview(st, { note: 4, observations: 2, projectId: 'b' }, night);
    expect(r.completed.map(m => m.reward)).toEqual(expect.arrayContaining(['pansement', 'lampe']));
  });

  it('remontada : +2 points sur le MÊME rapport, pas sur deux rapports différents', () => {
    let st = applyReview(emptyState(), { note: 5, observations: 2, projectId: 'a' }, day).state;
    st = applyReview(st, { note: 8, observations: 2, projectId: 'b' }, day).state;
    expect(st.stats.remontada).toBe(false);
    const r = applyReview(st, { note: 7, observations: 2, projectId: 'a' }, day);
    expect(r.completed.map(m => m.id)).toContain('remontada');
  });

  it('tournée : 5 AFFAIRES différentes (plusieurs visites d\'une même affaire = une seule)', () => {
    let st = emptyState();
    for (let i = 0; i < 5; i++) st = applyReview(st, { note: 6, observations: 2, projectId: 'a', reportId: 'a|v' + i }, day).state;
    expect(unlockedIds(st.stats)).not.toContain('echarpe');
    for (const id of ['b', 'c', 'd', 'e']) st = applyReview(st, { note: 6, observations: 2, projectId: id }, day).state;
    expect(unlockedIds(st.stats)).toContain('echarpe');
  });

  it('shérif : 3 relectures le même jour → chapeau de cowboy (pas sur 3 jours différents)', () => {
    let st = emptyState();
    for (let d = 1; d <= 3; d++) st = applyReview(st, { note: 6, observations: 2 }, new Date(2026, 9, d, 10)).state;
    expect(unlockedIds(st.stats)).not.toContain('cowboy');
    st = applyReview(st, { note: 6, observations: 2 }, new Date(2026, 9, 3, 15)).state;
    const r = applyReview(st, { note: 6, observations: 2 }, new Date(2026, 9, 3, 17));
    expect(r.completed.map(m => m.reward)).toContain('cowboy');
  });

  it('inventaire par catégorie : chapeau de cowboy + gilet jaune + lunettes ensemble, un seul chapeau', () => {
    let st = emptyState();
    st = applyReview(st, { note: 5, observations: 2, projectId: 'a' }, new Date(2026, 9, 5, 9)).state;  // lunettes
    st = applyReview(st, { note: 10, observations: 2, projectId: 'a' }, new Date(2026, 9, 5, 10)).state; // remontada (gilet) + casque or
    st = applyReview(st, { note: 6, observations: 2, projectId: 'b' }, new Date(2026, 9, 5, 11)).state;  // cowboy
    // porté dès le déblocage : la 3e relecture débloque aussi la chemise de bûcheron (3 relectures)
    expect(st.equipped).toMatchObject({ head: 'cowboy', body: 'bucheron', eyes: 'lunettes' });
    st = toggleEquip(st, 'gilet');
    st = toggleEquip(st, 'casque_or'); // autre chapeau → remplace le cowboy, le reste ne bouge pas
    expect(st.equipped).toMatchObject({ head: 'casque_or', body: 'gilet', eyes: 'lunettes' });
  });

  it('nouvelle fournée : clope (midi), citrouille (octobre), Noël (décembre), santiags (5 jours)', () => {
    const got = (dates) => { let st = emptyState(); dates.forEach(d => { st = applyReview(st, { note: 6, observations: 2 }, d).state; }); return unlockedIds(st.stats); };
    expect(got([new Date(2026, 9, 20, 12, 30)])).toEqual(expect.arrayContaining(['clope', 'citrouille']));
    expect(got([new Date(2026, 10, 3, 15)])).not.toEqual(expect.arrayContaining(['clope']));
    expect(got([new Date(2026, 11, 15, 10)])).toContain('noel');
    expect(got([1, 2, 3, 4].map(d => new Date(2026, 10, d + 1, 10)))).not.toContain('santiags');
    expect(got([1, 2, 3, 4, 5].map(d => new Date(2026, 10, d + 1, 10)))).toContain('santiags');
    const pull = MISSIONS.find(m => m.reward === 'pull');
    expect(pull.desc).toMatch(/femme de ménage/);
    expect(pull.desc).toMatch(/rétréci/);
  });

  it('missions à compteur : 3 × 10/10 → couronne, une seule fois', () => {
    let st = emptyState();
    const got = [];
    for (let i = 0; i < 4; i++) {
      const r = applyReview(st, { note: 10, observations: 25, projectId: 'p' + i }, day);
      st = r.state; got.push(...r.completed.map(m => m.reward));
    }
    expect(got.filter(x => x === 'couronne')).toHaveLength(1);
    expect(got).toEqual(expect.arrayContaining(['casque_or', 'cafe', 'monocle']));
    expect(st.equipped.head).toBe('couronne'); // dernier débloqué de l'emplacement
  });

  it('porter / enlever : uniquement un cosmétique débloqué, un par emplacement', () => {
    let st = applyReview(emptyState(), { note: 8, observations: 3 }, day).state;
    expect(toggleEquip(st, 'couronne').equipped.head).toBeUndefined(); // verrouillé
    st = toggleEquip(st, 'lunettes');
    expect(st.equipped.eyes).toBeUndefined();
    st = toggleEquip(st, 'lunettes');
    expect(st.equipped.eyes).toBe('lunettes');
  });

  it('game mode : tenue d\'essai avec TOUS les objets, sans toucher la vraie tenue ni la progression', () => {
    let st = applyReview(emptyState(), { note: 6, observations: 3 }, day).state; // lunettes (vraies)
    const before = JSON.stringify({ stats: st.stats, equipped: st.equipped });
    st = toggleEquip(st, 'couronne', { sandbox: true });
    st = toggleEquip(st, 'santiags', { sandbox: true });
    st = toggleEquip(st, 'tuque', { sandbox: true }); // remplace la couronne (même catégorie)
    expect(st.sandbox).toEqual({ head: 'tuque', feet: 'santiags' });
    expect(JSON.stringify({ stats: st.stats, equipped: st.equipped })).toBe(before);
    st = applyReview(st, { note: 7, observations: 3 }, day).state; // une vraie relecture garde la tenue d'essai
    expect(st.sandbox).toEqual({ head: 'tuque', feet: 'santiags' });
    expect(st.equipped.neck).toBe('noeud');
  });

  it('pull : rapport « rétréci » (moins d\'observations à la relecture du MÊME rapport)', () => {
    let st = applyReview(emptyState(), { note: 6, observations: 8, projectId: 'a', reportId: 'a|v1' }, day).state;
    st = applyReview(st, { note: 6, observations: 8, projectId: 'b' }, day).state;      // autre rapport
    st = applyReview(st, { note: 6, observations: 9, projectId: 'a', reportId: 'a|v1' }, day).state; // a grossi
    expect(unlockedIds(st.stats)).not.toContain('pull');
    const r = applyReview(st, { note: 7, observations: 6, projectId: 'a', reportId: 'a|v1' }, day);
    expect(r.completed.map(m => m.reward)).toContain('pull');
  });

  it('costard trois pièces : 5 notes de 9/10 ou plus', () => {
    let st = emptyState();
    for (let i = 0; i < 4; i++) st = applyReview(st, { note: 9, observations: 2 }, day).state;
    expect(unlockedIds(st.stats)).not.toContain('costard');
    const r = applyReview(st, { note: 10, observations: 2 }, day);
    expect(r.completed.map(m => m.reward)).toContain('costard');
    expect(r.state.equipped.body).toBe('costard');
  });

  it('game mode réservé au compte de Thomas', () => {
    expect(canUseGameMode('thomas@assemblage.net')).toBe(true);
    expect(canUseGameMode(' Thomas@Assemblage.net ')).toBe(true);
    expect(canUseGameMode('margot@assemblage.net')).toBe(false);
    expect(canUseGameMode('')).toBe(false);
    expect(canUseGameMode(null)).toBe(false);
  });

  it('slip (rapport ≤ 3 obs), sécurité (≥ 10 obs), uppercut (+3), ceinture noire (10/10 sur ≥ 10 obs)', () => {
    let r = applyReview(emptyState(), { note: 6, observations: 2, projectId: 'a' }, day);
    expect(r.completed.map(m => m.reward)).toContain('slip');
    r = applyReview(r.state, { note: 9, observations: 12, projectId: 'a' }, day); // +3 sur le même rapport
    expect(r.completed.map(m => m.reward)).toEqual(expect.arrayContaining(['securite', 'gants']));
    expect(unlockedIds(r.state.stats)).not.toContain('karate');
    r = applyReview(r.state, { note: 10, observations: 12, projectId: 'b' }, day);
    expect(r.completed.map(m => m.reward)).toContain('karate');
    expect(r.state.equipped).toMatchObject({ waist: 'karate', hand: 'gants', feet: 'securite' }); // tenue : le gilet (remontada) a remplacé le slip
  });

  it('fournée « facile » du 29/10 : vendredi, lundi, matin, afterwork, hiver, relire 2×, d\'affilée', () => {
    const got = (reviews) => { let st = emptyState(); reviews.forEach(([note, obs, d, rep]) => { st = applyReview(st, { note, observations: obs, projectId: rep || 'x', reportId: rep || 'x' }, d).state; }); return unlockedIds(st.stats); };
    expect(got([[8, 2, new Date(2026, 3, 17, 15)]])).toContain('peace');           // vendredi
    expect(got([[8, 2, new Date(2026, 3, 13, 15)]])).toContain('claquettes');      // lundi
    expect(got([[8, 2, new Date(2026, 3, 15, 8)]])).toContain('masque');           // avant 9 h
    expect(got([[8, 2, new Date(2026, 3, 15, 18)]])).toContain('hawai');           // après 17 h
    expect(got([[8, 2, new Date(2026, 10, 4, 15)]])).toContain('skis');            // novembre
    expect(got([[8, 2, day]])).not.toEqual(expect.arrayContaining(['peace', 'claquettes', 'masque', 'hawai', 'skis', 'bouee']));
    expect(got([[8, 2, day, 'r'], [8, 2, day, 'r']])).toEqual(expect.arrayContaining(['bouee', 'rose', 'guitare', 'chaine']));
    expect(got([[8, 2, day, 'r'], [3, 2, day, 's'], [8, 2, day, 't']])).not.toContain('rose'); // pas d'affilée
    expect(got([[8, 8, day]])).toContain('hautforme');
    expect(got([[8, 2, day, 'a'], [8, 2, day, 'b']])).toContain('ninja');
  });

  it('montée des marches (18/12) : 3 relectures d\'affilée avec une note qui monte → escalier du spectacle', () => {
    let st = emptyState();
    const run = (notes) => notes.map(n => { const r = applyReview(st, { note: n, observations: 4, projectId: 'p1' }, day); st = r.state; return r.completed.map(m => m.id); });
    run([5, 6, 6, 7]); // 6 → 6 : pas une montée, la série repart
    expect(unlockedIds(st.stats)).not.toContain('escalier');
    const got = run([8]); // 6 → 7 → 8 : trois marches
    expect(got[0]).toContain('escalier');
    expect(st.equipped.decor).toBe('escalier');
    expect(normalizeState(JSON.parse(JSON.stringify(st))).stats.bestRise).toBe(3);
    st = emptyState(); run([7, 5, 6]); // une baisse remet le compteur à zéro
    expect(unlockedIds(st.stats)).not.toContain('escalier');
  });

  it('état corrompu → progression vierge, sans plantage', () => {
    expect(normalizeState('n\'importe quoi')).toEqual(emptyState());
    expect(normalizeState({ equipped: { front: 'lampe', extra: 'pansement' } }).equipped).toEqual({ extra: 'lampe', face: 'pansement' }); // anciennes catégories
    const st = normalizeState({ stats: { reviews: 'x' }, equipped: { eyes: 'zzz', head: 'tuque' }, unseen: ['zzz'] });
    expect(st.stats.reviews).toBe(0);
    expect(st.equipped).toEqual({ head: 'tuque' });
    expect(st.unseen).toEqual([]);
  });
});
