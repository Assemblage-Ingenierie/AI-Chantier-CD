import { getSupabase } from '../supabase.js';
import { getCachedUrls, setCachedUrls } from './urlCache.js';
import { clearSnapshots, getLatestSnapshot } from './backupVault.js';
import { getQueuedUploadPath, removeQueuedUpload } from './photoUploadQueue.js';
import { logEvent, logWarn } from './logger.js';
import { getPlanHd, setPlanHd, getPlanPdf, setPlanPdf, delPlanPdf, setPlanThumbs } from './planThumbCache.js';
import { getDeletedIds, addTombstone, liftTombstone, TOMBSTONE_KEYS, syncTombstones } from './tombstones.js';
import { itemMetaToRow, itemMetaFromRow } from './obsDates.js';
import { getBase, setBase, seedBase, pruneBase, flushBase, clearBase, itemRowSig, visitSig, syncDecision, mergeGroups, nextBase, ITEM_GROUPS, visitMeta, resolveTextClash, itemTextModifiedHere } from './syncBase.js';
import { merge3 } from './liveText.js';

// Observations dont le texte a été FUSIONNÉ à la sauvegarde (conflit hors ligne) → le hook
// useProjets recharge le projet pour afficher la fusion.
const _textMergedListeners = new Set();
export function onTextMerged(cb) { _textMergedListeners.add(cb); return () => _textMergedListeners.delete(cb); }
const _rescuedItemIds = new Set(); // observations déjà mises de côté (une seule copie par session)
const _ghostProjects = new Set();
function notifyTextMerged(projectId) { _textMergedListeners.forEach(cb => { try { cb(projectId); } catch { /* */ } }); }
import { addDeletedItem } from './recoveryBin.js';

// 30 jours (au lieu de 7) : à chaque expiration, l'URL signée change → le cache HTTP du
// navigateur est invalidé et TOUTES les photos sont re-téléchargées depuis Supabase.
// Allonger le TTL divise d'autant l'egress photos récurrent par appareil.
const SIGNED_URL_TTL = 2592000;

// v12 = format normalisé (tables séparées, sans placeholders __img__/__pdf__)
const SK = 'chantierai_v12';
const _mem = {};

// IDs connus depuis le dernier loadData() — seuls ces IDs peuvent être supprimés de Supabase.
// Null = loadData() pas encore terminé → on ne supprime rien (évite de détruire
// des projets ajoutés depuis un autre appareil non encore chargés localement).
let _lastRemoteIds = null;
// Colonne `meta` des observations (dates de suivi — migration 20261020) absente en base → on ne la
// redemande plus pendant la session (évite un aller-retour en échec à chaque sauvegarde).
let _noItemMetaCol = false;

// Maps remplies au chargement (loadRemote) et mises à jour après chaque save réussi.
// Permettent de distinguer "supprimé par cet utilisateur" (connu au chargement, plus en local)
// de "ajouté par un autre utilisateur après notre chargement" (jamais connu → ne pas supprimer).
// Si null/absent pour un projet (ex : offline au chargement), fallback vers l'ancien comportement.
let _knownVisitIdsByProject = new Map(); // projectId → Set<visitId>
let _knownLocIdsByProject   = new Map(); // projectId → Set<locId>
let _knownItemIdsByProject  = new Map(); // projectId → Set<itemId>
// itemId → Set<photoId> connus au CHARGEMENT. Sert à la purge des photos orphelines :
// on ne supprime QUE les photos connues au chargement et que l'utilisateur a depuis retirées.
// Une photo absente de cet ensemble (ajoutée en parallèle par un AUTRE appareil) n'est jamais
// supprimée → corrige la perte de lignes photos en édition concurrente PC + téléphone.
let _knownPhotoIdsByItem    = new Map();
// projectId → updated_at DISTANT connu au dernier chargement/écriture réussie.
// Sert à détecter dans saveRemote qu'un AUTRE appareil a écrit depuis notre chargement
// (remote.updated_at avancé au-delà de cette valeur) avant qu'on n'écrase — pour LOGGER
// le conflit au lieu de l'écraser silencieusement (last-write-wins tracé, cf. audit point 1).
let _loadedUpdatedAtByProject = new Map();
// ANTI-ÉCRASEMENT DES ANNOTATIONS DE PLAN DE ZONE (incident 13/10/2026 « toutes mes annotations
// du R+4 ont disparu »). Une zone est enregistrée en BLOC (une ligne, plan_annotations = tous ses
// plans + annotations) : un appareil au state périmé (ex. téléphone avec une modif en attente)
// renvoyait SA version et effaçait les annotations ajoutées entre-temps sur un autre appareil.
// On mémorise ici tout ce que CET appareil a VU pour chaque zone (chargé du serveur ou enregistré
// par lui). À la sauvegarde, une annotation présente en base mais JAMAIS vue ici a été ajoutée
// ailleurs → elle est CONSERVÉE. Une annotation vue puis retirée localement → supprimée (normal).
// locId → { paths:Set<`${planKey}|json`>, plans:Set<planKey> }. Absent (jamais chargé, ex.
// démarrage hors ligne) → comportement d'avant, inchangé.
let _seenLocAnnot = new Map();

function canLS() {
  try { localStorage.setItem('__probe__', '1'); localStorage.removeItem('__probe__'); return true; } catch { return false; }
}
const _hasLS = canLS();

export const stor = {
  get: async (k) => {
    if (window.storage) {
      try { const r = await window.storage.get(k); if (r?.value != null) return r.value; } catch {}
    }
    if (_hasLS) return localStorage.getItem(k) ?? null;
    return _mem[k] ?? null;
  },
  set: async (k, v) => {
    _mem[k] = v;
    if (window.storage) {
      try { await window.storage.set(k, v); return; } catch {}
    }
    if (_hasLS) try { localStorage.setItem(k, v); } catch {}
  },
};

// --- Utilitaires ---

function groupBy(arr, key) {
  return arr.reduce((acc, row) => {
    const k = row[key];
    if (!acc[k]) acc[k] = [];
    acc[k].push(row);
    return acc;
  }, {});
}

function tryParseJson(val) {
  if (!val) return null;
  if (typeof val !== 'string') return val; // déjà parsé (colonne JSONB Supabase)
  try { return JSON.parse(val); } catch { return null; }
}

// ── Anti-écrasement des annotations de zone (voir _seenLocAnnot) ──
// Plans d'une valeur plan_annotations : [{ key, planId, paths, extra }] — key = plan principal
// (`m:${planId}`) ou plan supplémentaire (`x:${planId}`).
function annotPlansOf(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const out = [{ key: `m:${obj._planId ?? ''}`, planId: obj._planId ?? null, paths: Array.isArray(obj.paths) ? obj.paths : [], extra: false }];
  for (const ep of (Array.isArray(obj._extraPlans) ? obj._extraPlans : [])) {
    if (ep?.planId) out.push({ key: `x:${ep.planId}`, planId: ep.planId, paths: Array.isArray(ep.paths) ? ep.paths : [], extra: true, ep });
  }
  return out;
}
const annotPathKey = (planKey, path) => `${planKey}|${JSON.stringify(path)}`;

function rememberLocAnnot(locId, obj) {
  if (!locId) return;
  const seen = _seenLocAnnot.get(locId) ?? { paths: new Set(), plans: new Set() };
  for (const pl of annotPlansOf(obj)) {
    if (pl.planId) seen.plans.add(pl.key);
    for (const p of pl.paths) seen.paths.add(annotPathKey(pl.key, p));
  }
  _seenLocAnnot.set(locId, seen);
}

// Ajoute à l'objet plan_annotations LOCAL d'une zone ce que la base contient et que cet appareil
// n'a JAMAIS vu (ajouté par un autre appareil). Ne retire jamais rien du local.
// Exporté pour les tests. → { obj, kept }
export function preserveUnseenLocAnnot(locId, localObj, dbRaw) {
  const seen = _seenLocAnnot.get(locId);
  const db = tryParseJson(dbRaw);
  if (!seen || !db || typeof db !== 'object') return { obj: localObj, kept: 0 };
  const out = localObj ? { ...localObj } : {};
  let kept = 0;
  const unseen = (key, paths, localPaths) => {
    const have = new Set((localPaths || []).map(p => annotPathKey(key, p)));
    return (paths || []).filter(p => { const k = annotPathKey(key, p); return !seen.paths.has(k) && !have.has(k); });
  };
  for (const pl of annotPlansOf(db)) {
    if (!pl.extra) {
      const localKey = `m:${out._planId ?? ''}`;
      if (pl.key === localKey) {
        const add = unseen(pl.key, pl.paths, out.paths);
        if (add.length) { out.paths = [...(out.paths || []), ...add]; kept += add.length; }
      } else if (!out._planId && pl.planId && !seen.plans.has(pl.key)) {
        // Plan principal affecté AILLEURS (jamais vu ici) alors que cette zone n'en a pas en local.
        out._planId = pl.planId;
        const add = unseen(pl.key, pl.paths, null);
        if (add.length) { out.paths = [...(out.paths || []), ...add]; kept += add.length; }
      }
      continue;
    }
    const eps = Array.isArray(out._extraPlans) ? out._extraPlans : [];
    const i = eps.findIndex(ep => ep.planId === pl.planId);
    if (i >= 0) {
      const add = unseen(pl.key, pl.paths, eps[i].paths);
      if (add.length) {
        out._extraPlans = eps.map((ep, j) => (j === i ? { ...ep, paths: [...(ep.paths || []), ...add] } : ep));
        kept += add.length;
      }
    } else if (!seen.plans.has(pl.key)) {
      // Plan supplémentaire ajouté AILLEURS (jamais vu ici) → conservé tel quel.
      const add = unseen(pl.key, pl.paths, null);
      out._extraPlans = [...eps, { ...pl.ep, ...(add.length ? { paths: add } : {}) }];
      kept += add.length || 1;
    }
  }
  return { obj: Object.keys(out).length ? out : null, kept };
}

// Supprime le PNG exporté des annotations (régénéré à la demande, peut faire ~15 MB)
function slimAnnot(ann) {
  if (!ann) return ann;
  // eslint-disable-next-line no-unused-vars
  const { exported, ...rest } = ann;
  return rest;
}

function slugify(nom) {
  return (nom || 'projet')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'projet';
}

// Extrait le chemin Storage depuis une URL Supabase (formats public, authenticated, sign)
// ou retourne la valeur telle quelle si c'est déjà un chemin relatif.
function extractPhotoPath(urlOrPath) {
  if (!urlOrPath || !urlOrPath.startsWith('http')) return urlOrPath;
  const match = urlOrPath.match(/\/object\/(?:public|authenticated|sign)\/photos\/([^?]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

// Version allégée pour le cache localStorage : sans les blobs volumineux ni flags runtime
// CACHE LÉGER (retour Thomas 16/11 « ça rame ») : les fonds de plans (0,5-1 Mo de base64 chacun)
// ne vont PLUS dans localStorage. Avec un PDF de 30 pages, le cache pesait des dizaines de Mo :
// sérialisé toutes les 500 ms après chaque modification (lenteur) et au-delà du quota du
// navigateur (~5-10 Mo) → l'écriture ÉCHOUAIT, le cache local n'était plus à jour. Les fonds
// vivent dans IndexedDB (planThumbCache, quota en Go) — copiés AVANT d'être retirés du cache
// (persistPlanBgsToIdb) — et sont remis au démarrage (useProjets : getPlanThumbs). Seuls les
// fonds rattachés à un plan de bibliothèque (planId) sont retirés ; un ancien fond sans planId
// reste dans le cache (rien ne permettrait de le retrouver ailleurs).
const _idbBgSaved = new Map(); // planId → longueur du fond déjà copié dans IndexedDB (session)
export function persistPlanBgsToIdb(ps) {
  try {
    const map = {};
    for (const p of (ps || [])) for (const pl of (p?.planLibrary || [])) {
      if (!pl?.id || typeof pl.bg !== 'string' || !pl.bg.startsWith('data:')) continue;
      if (_idbBgSaved.get(pl.id) === pl.bg.length) continue;
      map[pl.id] = pl.bg;
      _idbBgSaved.set(pl.id, pl.bg.length);
    }
    if (Object.keys(map).length) Promise.resolve(setPlanThumbs(map)).catch(() => { for (const id of Object.keys(map)) _idbBgSaved.delete(id); });
  } catch { /* best-effort */ }
}

function slimLoc(l, dropPhotoBytes = false) {
  return {
    ...l,
    planData: null, // PDF brut trop lourd
    // Fond du plan de zone : retiré s'il vient de la bibliothèque (remis depuis IndexedDB).
    planBg: l.planId ? null : (l.planBg ?? null),
    planAnnotations: slimAnnot(l.planAnnotations) ?? null,
    // extraPlans : planBg/planData non stockés (trop lourd) — reconstruits depuis planLibrary au chargement
    extraPlans: (l.extraPlans || []).map(ep => ({ id: ep.id, planId: ep.planId || null, planAnnotations: slimAnnot(ep.planAnnotations) ?? null, reportHidden: ep.reportHidden ?? false })),
    // eslint-disable-next-line no-unused-vars
    items: (l.items || []).map(({ _photosHydrated, ...item }) => ({
      ...item,
      planAnnotations: slimAnnot(item.planAnnotations),
      // Plans d'observation : fond retiré s'il vient de la bibliothèque (affiché via planLibrary).
      ...(Array.isArray(item.plans) ? { plans: item.plans.map(pl => (pl?.planId ? { ...pl, planBg: null, planData: null } : pl)) } : {}),
      // eslint-disable-next-line no-unused-vars
      // _id (id de ligne DB) CONSERVÉ dans le cache : c'est lui qui rend l'upsert photo stable
      // à travers les rechargements de page. Sans lui, une sauvegarde avant ré-hydratation
      // attribuait un id aléatoire → ligne dupliquée en DB (visible depuis que la purge des
      // orphelins est conservatrice). ~36 octets par photo, négligeable.
      // Les octets substitués depuis le cache HORS-LIGNE (_offlineCached, data: base64) ne
      // sont PAS persistés ici : ils feraient déborder le quota localStorage et sont
      // re-remplissables depuis IndexedDB (offlineCache) au chargement. Les photos fraîches
      // prises sur place (base64 sans _offlineCached) restent persistées comme avant.
      // dropPhotoBytes : repli quota (iOS) — on retire AUSSI les octets des photos fraîches
      // (pas encore _offlineCached). Elles restent récupérables via la file d'upload IndexedDB
      // → Supabase Storage ; on préserve les RÉFÉRENCES (_id/_uploadId) pour la reconstruction.
      photos: (item.photos || []).map(({ _legacy, ...ph }) =>
        (dropPhotoBytes || ph._offlineCached) && typeof ph.data === 'string' && ph.data.startsWith('data:')
          ? { ...ph, data: null }
          : ph),
    })),
  };
}

function toSlim(ps, dropPhotoBytes = false) {
  return ps.map(p => ({
    ...p,
    photo: p.photo ?? null, // garder la signed URL en cache — affichage immédiat, rafraîchie en arrière-plan
    // Fonds (bg) NON gardés ici (cf. persistPlanBgsToIdb) ; data (PDF brut) et hd (image HD) non plus.
    planLibrary: (p.planLibrary || []).map(pl => ({ ...pl, bg: pl.id ? null : (pl.bg ?? null), data: null, hd: null })),
    visites: (p.visites || []).map(v => ({
      ...v,
      localisations: (v.localisations || []).map(l => slimLoc(l, dropPhotoBytes)),
    })),
  }));
}

// --- Lecture depuis les tables normalisées ---

function buildLocFromRow(loc, itemsByLoc) {
  // planId et extraPlans sont encodés dans plan_annotations (évite des colonnes dédiées)
  const parsedAnnot = tryParseJson(loc.plan_annotations);
  const planId = parsedAnnot?._planId ?? null;
  const planReportHidden = parsedAnnot?._planReportHidden ?? false;
  // Groupe de zones : id de la zone parente (« R+4 » › « M. Albert Thomas »), encodé comme
  // _planId dans plan_annotations → aucune colonne / migration. Absent = zone normale.
  const parentId = parsedAnnot?._parentId ?? null;
  // Dates de suivi de la ZONE (bouton calendrier du titre de zone), encodées comme _parentId.
  const zoneDates = itemMetaFromRow(parsedAnnot?._dates);
  const extraPlans = (parsedAnnot?._extraPlans || []).map(ep => ({
    id: crypto.randomUUID(),
    planId: ep.planId || null,
    planBg: null,
    planData: null,
    planAnnotations: ep.paths?.length ? { paths: ep.paths } : null,
    reportHidden: ep.reportHidden ?? false,
  }));
  const planAnnotations = parsedAnnot
    ? (({ _planId, _extraPlans, _planReportHidden, _parentId, _dates, ...rest }) => Object.keys(rest).length ? rest : null)(parsedAnnot)
    : null;
  return {
    id:              loc.id,
    nom:             loc.nom ?? '',
    planId,
    planBg:          null,
    planData:        null,
    planAnnotations,
    planReportHidden,
    extraPlans,
    ...(parentId ? { parentId } : {}),
    ...zoneDates,
    items: (itemsByLoc[loc.id] ?? []).map(item => {
      const parsedAnnot = tryParseJson(item.plan_annotations);
      // Plans de bibliothèque attachés à l'item — encodés dans _plans pour éviter une colonne dédiée
      const plans = (parsedAnnot?._plans || []).map(pl => ({
        id: pl.id || crypto.randomUUID(),
        planId: pl.planId,
        planBg: null,  // hydraté depuis planLibrary à l'affichage
        planAnnotations: pl.paths?.length ? { paths: pl.paths } : null,
      }));
      const planAnnotations = parsedAnnot?._plans
        ? (({ _plans, ...rest }) => Object.keys(rest).length ? rest : null)(parsedAnnot)
        : parsedAnnot;
      return {
        id:              item.id,
        titre:           item.titre ?? '',
        suivi:           item.suivi ?? 'rien',
        urgence:         item.urgence ?? 'basse',
        commentaire:     item.commentaire ?? '',
        commentaireAlign: item.commentaire_align ?? 'left',
        statut:          item.statut === 'brouillon' ? 'brouillon' : 'rapport',
        ...itemMetaFromRow(item.meta), // dates de suivi (dateOuverture / dateCloture) si présentes
        planAnnotations,
        plans,
        photos:          [],
        _photosHydrated: false,
      };
    }),
  };
}

// LECTURE PAR PAGES (incident 10/11 « SAFETY_EMPTY : état local vide alors que la DB contient des
// données ») : Supabase plafonne une réponse à un nombre de lignes (1000 par défaut). Le chargement
// lisait TOUTES les zones / observations de TOUS les projets en une requête → au-delà du plafond,
// des lignes manquaient SANS erreur (projets chargés sans zones). On lit donc page par page
// (ordre stable : tri demandé puis id) jusqu'à la page vide. Une ligne déjà reçue n'est pas doublée.
// mk() doit renvoyer une requête NEUVE à chaque appel.
export async function fetchAllPages(mk, page = 1000) {
  const out = [];
  const seen = new Set();
  for (let from = 0, guard = 0; guard < 500; guard++) {
    const r = await mk().order('id').range(from, from + page - 1);
    if (r.error) return { data: null, error: r.error };
    const rows = r.data || [];
    let added = 0;
    for (const row of rows) {
      const k = row?.id;
      if (k != null && seen.has(k)) continue;
      if (k != null) seen.add(k);
      out.push(row); added++;
    }
    if (!rows.length || !added) break;
    from += rows.length;
  }
  return { data: out, error: null };
}

// onlyId : ne charge QU'UN projet (mise à jour en direct quand un collègue enregistre — cf.
// loadRemoteProject). Sans onlyId : tous les projets (comportement d'origine, inchangé).
async function loadRemote(onlyId = null) {
  const sb = await getSupabase();
  const byProject = (q, col) => (onlyId ? q.eq(col, onlyId) : q);
  // Observations d'un seul projet : filtrées par ses zones (pas de colonne chantier_id).
  let projLocIds = null;
  if (onlyId) {
    const rl = await sb.from('aichantier_chantier_localisations').select('id').eq('chantier_id', onlyId);
    if (rl.error) throw rl.error;
    projLocIds = (rl.data || []).map(l => l.id);
  }
  const byLocs = (q) => (projLocIds ? q.in('localisation_id', projLocIds) : q);
  const [r1, r2, r3, r4] = await Promise.all([
    // photo exclu du SELECT — peut être un gros base64 qui cause HTTP 500.
    // Récupéré depuis le cache local lors du merge, ou migré vers Storage à la prochaine save.
    fetchAllPages(() => byProject(sb.from('aichantier_chantiers').select('id,nom,statut,adresse,maitre_ouvrage,date_visite,photos_par_ligne,participants,tableau_recap,visites,updated_at'), 'id')),
    // bg/data exclus — blobs volumineux (images de plans), chargés lazily à l'ouverture du projet
    fetchAllPages(() => byProject(sb.from('aichantier_chantier_plans')
      .select('id,chantier_id,nom,sort_order'), 'chantier_id')
      .order('sort_order')),
    fetchAllPages(() => byProject(sb.from('aichantier_chantier_localisations')
      .select('id,chantier_id,nom,plan_annotations,sort_order,visite_id'), 'chantier_id')
      .order('sort_order')),
    // commentaire_align / statut : colonnes récentes → tentative avec, repli sans si migration pas
    // encore appliquée (sinon tout le chargement échouerait). Sans `statut`, les observations
    // sont lues comme 'rapport' (comportement d'avant).
    (async () => {
      const isColErr = (e) => e?.code === '42703' || e?.code === 'PGRST204' || /commentaire_align|statut|meta|schema cache/i.test(e?.message || '');
      // `meta` (dates de suivi) : la plus récente → essayée en premier, repli sans si absente.
      if (!_noItemMetaCol) {
        const withMeta = await fetchAllPages(() => byLocs(sb.from('aichantier_localisation_items')
          .select('id,localisation_id,titre,suivi,urgence,commentaire,commentaire_align,statut,meta,plan_annotations,sort_order'))
          .order('sort_order'));
        if (!(withMeta.error && isColErr(withMeta.error))) return withMeta;
        _noItemMetaCol = true;
      }
      const withStatut = await fetchAllPages(() => byLocs(sb.from('aichantier_localisation_items')
        .select('id,localisation_id,titre,suivi,urgence,commentaire,commentaire_align,statut,plan_annotations,sort_order'))
        .order('sort_order'));
      if (!(withStatut.error && isColErr(withStatut.error))) return withStatut;
      const withAlign = await fetchAllPages(() => byLocs(sb.from('aichantier_localisation_items')
        .select('id,localisation_id,titre,suivi,urgence,commentaire,commentaire_align,plan_annotations,sort_order'))
        .order('sort_order'));
      if (withAlign.error && isColErr(withAlign.error)) {
        return fetchAllPages(() => byLocs(sb.from('aichantier_localisation_items')
          .select('id,localisation_id,titre,suivi,urgence,commentaire,plan_annotations,sort_order'))
          .order('sort_order'));
      }
      return withAlign;
    })(),
  ]);

  if (r1.error) throw r1.error;
  if (r2.error) throw r2.error;
  if (r3.error) throw r3.error;
  if (r4.error) throw r4.error;

  // Colonnes récentes (plan_folders — migration 20260707, ingenieurs — 20260707b).
  // Lecture DÉFENSIVE séparée : si une migration n'est pas appliquée, on retente sans la
  // colonne manquante, puis on abandonne en silence (aucun impact sur le reste du chargement).
  let _foldersById = {};
  let _ingsById = {};
  try {
    let rf = await byProject(sb.from('aichantier_chantiers').select('id,plan_folders,ingenieurs'), 'id');
    if (rf.error) rf = await byProject(sb.from('aichantier_chantiers').select('id,plan_folders'), 'id');
    if (!rf.error) for (const row of (rf.data ?? [])) {
      _foldersById[row.id] = row.plan_folders ?? [];
      if (row.ingenieurs != null) _ingsById[row.id] = row.ingenieurs;
    }
  } catch { /* colonnes absentes — ignoré */ }

  const plansByChantier = groupBy(r2.data ?? [], 'chantier_id');
  const locsByChantier  = groupBy(r3.data ?? [], 'chantier_id');

  // ⚠️ INCIDENT 2026-10-15 « j'ai archivé puis réactivé une affaire : toutes les observations
  // ont disparu » (Thomas, 2 projets). AVANT : les observations des projets ARCHIVÉS n'étaient
  // pas lues en base (« elles viennent du cache local ») → un appareil dont le cache ne les avait
  // pas (ou plus) affichait des zones VIDES, et la réactivation repartait de cet état vide.
  // DÉSORMAIS : les observations sont TOUJOURS lues en base, projet archivé ou non (texte léger ;
  // les photos restent chargées à la demande). La base fait foi, jamais un cache incomplet.
  const itemsByLoc = groupBy(r4.data ?? [], 'localisation_id');

  return (r1.data ?? []).map(c => {
    const allLocs      = locsByChantier[c.id] ?? [];
    const storedVisites = c.visites ?? [];

    let visites;
    if (storedVisites.length === 0) {
      // Ancien projet sans visites → créer une visite synthétique
      const visitId = `v1_${c.id}`;
      visites = [{
        id:              visitId,
        label:           'Visite 1',
        dateVisite:      c.date_visite ?? null,
        participants:    c.participants ?? [],
        tableauRecap:    c.tableau_recap ?? [],
        photosParLigne:  c.photos_par_ligne ?? 2,
        plansEnFin:      false,
        rapportPageBreaks: [],
        localisations:   allLocs.map(loc => buildLocFromRow(loc, itemsByLoc)),
      }];
    } else {
      // Nouveau format : visites définies en DB
      visites = storedVisites.map(rv => ({
        ...rv,
        localisations: allLocs
          .filter(loc => loc.visite_id === rv.id)
          .map(loc => buildLocFromRow(loc, itemsByLoc)),
      }));
      // Localisations orphelines (visite_id null = legacy) → première visite
      const orphans = allLocs.filter(loc => !loc.visite_id);
      if (orphans.length > 0 && visites.length > 0) {
        visites[0] = {
          ...visites[0],
          localisations: [
            ...(visites[0].localisations || []),
            ...orphans.map(loc => buildLocFromRow(loc, itemsByLoc)),
          ],
        };
      }
    }

    // Mémoriser les IDs connus à ce chargement — utilisés dans saveRemote pour ne pas supprimer
    // les locs/items/visites ajoutés par un autre utilisateur après notre chargement.
    _knownVisitIdsByProject.set(c.id, new Set(visites.map(v => v.id)));
    _knownLocIdsByProject.set(c.id, new Set(allLocs.map(l => l.id)));
    // Annotations vues par cet appareil (anti-écrasement, cf. _seenLocAnnot). Union : on n'oublie rien.
    allLocs.forEach(l => rememberLocAnnot(l.id, tryParseJson(l.plan_annotations)));
    // updated_at distant à ce chargement — référence pour détecter un conflit d'écriture concurrent.
    if (c.updated_at) _loadedUpdatedAtByProject.set(c.id, c.updated_at);
    const _allKnownItemIds = new Set();
    allLocs.forEach(l => { (itemsByLoc[l.id] ?? []).forEach(it => _allKnownItemIds.add(it.id)); });
    _knownItemIdsByProject.set(c.id, _allKnownItemIds);
    // Base de synchro (anti-écrasement, cf. syncBase.js) : premier chargement seulement — une base
    // déjà connue n'est JAMAIS remplacée ici (elle distingue « modifié ici » de « cache périmé »).
    allLocs.forEach(l => { (itemsByLoc[l.id] ?? []).forEach(it => seedBase(`i:${it.id}`, itemRowSig(it))); });
    storedVisites.forEach(rv => { if (rv?.id) seedBase(`v:${rv.id}`, visitSig(visitMeta(rv))); });

    return {
      id:            c.id,
      nom:           c.nom ?? '',
      statut:        c.statut ?? 'en_cours',
      adresse:       c.adresse ?? '',
      maitreOuvrage: c.maitre_ouvrage ?? '',
      // null (et non '') tant que la colonne n'existe pas côté DB : le merge non-dirty
      // (mergeWithLocal) retombe alors sur la valeur locale au lieu de l'effacer.
      ingenieurs:    _ingsById[c.id] ?? null,
      photo:         null, // chargé depuis le cache local (non sélectionné pour éviter HTTP 500)
      updatedAt:     c.updated_at,
      planFolders:   _foldersById[c.id] ?? [],
      planLibrary:   (plansByChantier[c.id] ?? []).map(pl => ({
        id: pl.id, nom: pl.nom ?? '', bg: null, data: null, // bg/data chargés lazily
      })),
      visites,
    };
  });
}

// Charge les photos pour un ensemble d'items — sans la colonne `data` (évite timeout 57014)
// Les photos avec storage_url ont leur URL renvoyée dans le champ `data` pour compatibilité frontend.
// Les photos legacy (data en DB, pas de storage_url) sont marquées _legacy:true pour migration background.
export async function loadProjectPhotos(itemIds) {
  if (!itemIds.length) return {};
  try {
    const sb = await getSupabase();

    // Try full query with annotation columns; fall back if migration not applied yet (42703)
    let data, hasAnnotCols = true;
    const full = await sb.from('aichantier_item_photos')
      .select('id,item_id,name,storage_url,annotated_storage_url,annotations,sort_order')
      .in('item_id', itemIds).order('sort_order');
    const isColErr = (e) => e?.code === '42703' || e?.code === 'PGRST204' || e?.message?.includes('annotated_storage_url') || e?.message?.includes('schema cache');
    if (isColErr(full.error)) {
      hasAnnotCols = false;
      const basic = await sb.from('aichantier_item_photos')
        .select('id,item_id,name,storage_url,sort_order')
        .in('item_id', itemIds).order('sort_order');
      if (basic.error) { console.warn('loadProjectPhotos error:', basic.error); return null; }
      data = basic.data;
    } else if (full.error) {
      console.warn('loadProjectPhotos error:', full.error); return null;
    } else {
      data = full.data;
    }

    const rows = (data ?? []).map(ph => ({
      ...ph,
      _path:          ph.storage_url                            ? extractPhotoPath(ph.storage_url)          : null,
      _annotatedPath: hasAnnotCols && ph.annotated_storage_url  ? extractPhotoPath(ph.annotated_storage_url) : null,
    }));

    // Batch generate signed URLs pour photos ET composites annotés
    // Memoize via urlCache : on ne demande à Supabase que les paths sans entrée valide.
    const allPaths = [...new Set([
      ...rows.filter(r => r._path).map(r => r._path),
      ...rows.filter(r => r._annotatedPath).map(r => r._annotatedPath),
    ])];
    const signedMap = {};
    if (allPaths.length > 0) {
      const { cached, missing } = getCachedUrls(allPaths);
      Object.assign(signedMap, cached);
      if (missing.length > 0) {
        const { data: signed } = await sb.storage.from('photos').createSignedUrls(missing, SIGNED_URL_TTL);
        const fresh = {};
        for (const s of (signed ?? [])) {
          if (s.signedUrl) { signedMap[s.path] = s.signedUrl; fresh[s.path] = s.signedUrl; }
        }
        setCachedUrls(fresh, SIGNED_URL_TTL);
      }
    }

    const mapped = rows.map(ph => ({
      id:          ph.id,
      item_id:     ph.item_id,
      name:        ph.name,
      storage_url: ph.storage_url ?? null,
      data:        ph._path          ? (signedMap[ph._path]          ?? null) : null,
      annotated:   ph._annotatedPath ? (signedMap[ph._annotatedPath] ?? null) : null,
      annotations: hasAnnotCols ? (ph.annotations ?? null) : null,
      sort_order:  ph.sort_order,
      _legacy:     !ph.storage_url,
    }));
    const grouped = groupBy(mapped, 'item_id');
    // Mémorise TOUS les ids bruts (AVANT dédoublonnage) → la purge conservatrice de saveRemote
    // (delete known-not-kept) pourra ainsi nettoyer en base les lignes en double héritées du
    // bug d'historique (id régénéré à chaque save → des dizaines de lignes pour la même photo).
    for (const [itemId, list] of Object.entries(grouped)) {
      _knownPhotoIdsByItem.set(itemId, new Set(list.map(ph => ph.id).filter(Boolean)));
    }
    // Dédoublonnage AFFICHAGE : une même photo (même item + storage_url) a pu être upsertée
    // des dizaines de fois (ancien bug d'id non stable, corrigé depuis). On n'en garde qu'UNE
    // par storage_url, en préférant la version annotée. Conséquence immédiate : Stas ne voit
    // plus les doublons (plus besoin de supprimer à la main) ; la base se nettoie au prochain
    // enregistrement via la purge. Les photos legacy sans storage_url sont toutes conservées.
    const deduped = {};
    for (const [itemId, list] of Object.entries(grouped)) {
      const keptByUrl = new Map(); // storage_url → photo gardée
      const out = [];
      for (const ph of list) {
        if (!ph.storage_url) { out.push(ph); continue; }
        const prev = keptByUrl.get(ph.storage_url);
        if (!prev) { keptByUrl.set(ph.storage_url, ph); out.push(ph); continue; }
        // Doublon : si la nouvelle porte des annotations et pas la gardée, on la substitue.
        const phAnnot   = !!(ph.annotated || ph.annotations?.length);
        const prevAnnot = !!(prev.annotated || prev.annotations?.length);
        if (phAnnot && !prevAnnot) {
          const i = out.indexOf(prev);
          if (i >= 0) out[i] = ph;
          keptByUrl.set(ph.storage_url, ph);
        }
        // sinon : doublon ignoré (pas affiché)
      }
      deduped[itemId] = out;
    }
    return deduped;
  } catch (e) { console.warn('loadProjectPhotos error:', e); return null; }
}

// Charge la photo de couverture pour une liste de projets — séparée du SELECT principal
// pour éviter le HTTP 500 causé par de gros base64.
// Requêtes par batch de 10 pour éviter des réponses trop volumineuses (base64 covers).
// `onRecovered(map)` (optionnel) : couvertures retrouvées APRÈS coup par l'auto-récupération.
// Retour Thomas 20/10 (« deux vignettes toujours très lentes ») : cette récupération (plusieurs
// allers-retours Storage par affaire SANS couverture, à chaque ouverture) passait AVANT la
// signature des couvertures normales → toutes les vignettes pas encore gardées sur l'appareil
// attendaient d'abord la fin de ces recherches. Désormais les couvertures existantes sont rendues
// tout de suite ; la récupération tourne ensuite, et une affaire vérifiée sans couverture n'est
// re-vérifiée qu'au bout de 3 jours (mémo par appareil).
const NO_COVER_KEY = 'chantierai_nocover_v1';
const NO_COVER_TTL = 3 * 24 * 3600 * 1000;
function loadNoCover() { try { return JSON.parse((_hasLS && localStorage.getItem(NO_COVER_KEY)) || '{}') || {}; } catch { return {}; } }
function saveNoCover(m) { try { if (_hasLS) localStorage.setItem(NO_COVER_KEY, JSON.stringify(m)); } catch { /* mode privé / quota */ } }

// Le dernier chargement des couvertures a-t-il ÉCHOUÉ (serveur / stockage injoignable) ? Dans ce
// cas on ne conclut PAS que les affaires n'ont plus de couverture : les copies gardées sur
// l'appareil restent affichées (retour Thomas 29/10 : toutes les couvertures disparues d'un coup).
let _coverLoadFailed = false;
export function coverLoadFailed() { return _coverLoadFailed; }

export async function hydrateChantierPhotos(chantierIds, onRecovered = null) {
  if (!chantierIds.length) return {};
  _coverLoadFailed = false;
  try {
    const sb = await getSupabase();
    const BATCH = 10;
    const batches = [];
    for (let i = 0; i < chantierIds.length; i += BATCH) batches.push(chantierIds.slice(i, i + BATCH));
    // Lots EN PARALLÈLE (avant : l'un après l'autre). Un lot en erreur (délai dépassé à cause
    // d'une fiche très lourde, coupure passagère…) est repris affaire par affaire : une fiche à
    // problème ne prive plus les 9 autres de leur couverture (retour Thomas 20/10).
    const selectRows = (ids) => sb.from('aichantier_chantiers').select('id,nom,photo').in('id', ids);
    const rows = (await Promise.all(batches.map(async (batch) => {
      // nom nécessaire pour reconstruire le chemin déterministe des couvertures à récupérer.
      const { data, error: dbErr } = await selectRows(batch);
      if (!dbErr) return data || [];
      console.warn('hydrateChantierPhotos DB error (lot repris une par une):', dbErr);
      const one = [];
      let lastErr = dbErr;
      for (const id of batch) {
        const { data: d1, error: e1 } = await selectRows([id]);
        if (!e1 && d1) one.push(...d1); else lastErr = e1 || lastErr;
      }
      if (!one.length) { _coverLoadFailed = true; logWarn('cover.load', { stage: 'db', code: lastErr?.code ?? null, status: lastErr?.status ?? null, error: lastErr?.message || String(lastErr) }); }
      return one;
    }))).flat();
    const data = rows;

    const paths = [];
    const pathToId = {};
    const result = {};
    for (const row of (data ?? [])) {
      if (!row.photo) continue;
      if (row.photo.startsWith('data:')) { result[row.id] = row.photo; continue; }
      const path = extractPhotoPath(row.photo) ?? row.photo;
      if (!pathToId[path]) paths.push(path);
      pathToId[path] = row.id;
    }

    // ── AUTO-RÉCUPÉRATION des couvertures dont la colonne `photo` est vide mais dont le
    //    fichier existe encore dans Storage (cas « Pavillon sous bois » : colonne écrasée à
    //    null par une sauvegarde au cache froid, fichier intact). On teste les chemins
    //    déterministes ; createSignedUrl échoue si le fichier n'existe pas → aucun faux
    //    positif. Si trouvé : on réaffiche ET on réécrit le chemin en DB (réparation durable).
    // Cherche dans Storage la couverture la plus récente d'une affaire (chemins déterministes +
    // dossier « par contenu »). createSignedUrl échoue si le fichier n'existe pas → aucun faux positif.
    const findCover = async (row, exclude = null) => {
      const slug = `${slugify(row.nom)}_${String(row.id).slice(0, 8)}`;
      const candidates = [`${slug}/cover/${row.id}.webp`, `${slug}/cover/${row.id}.jpg`, `cover_${row.id}/cover.webp`, `cover_${row.id}/cover.jpg`];
      // Couvertures par contenu (…/cover/{id}/c<empreinte>.webp) : la plus récente du dossier.
      try {
        const { data: files } = await sb.storage.from('photos').list(`${slug}/cover/${row.id}`, { sortBy: { column: 'created_at', order: 'desc' } });
        const f = (files || []).find(x => x?.name && x.metadata);
        if (f) candidates.unshift(`${slug}/cover/${row.id}/${f.name}`);
      } catch { /* dossier absent : candidats classiques */ }
      for (const cand of candidates) {
        if (cand === exclude) continue;
        const { data: sg, error: sgErr } = await sb.storage.from('photos').createSignedUrl(cand, SIGNED_URL_TTL);
        if (!sgErr && sg?.signedUrl) return { path: cand, url: sg.signedUrl };
      }
      return null;
    };
    const recover = async () => {
      const found = {};
      const noCover = loadNoCover();
      const now = Date.now();
      for (const row of (data ?? [])) {
        if (row.photo) { if (noCover[row.id]) delete noCover[row.id]; continue; }
        if (noCover[row.id] && now - noCover[row.id] < NO_COVER_TTL) continue;
        const hit = await findCover(row);
        if (hit) {
          found[row.id] = hit.url;
          sb.from('aichantier_chantiers').update({ photo: hit.path }).eq('id', row.id).then(() => {}, () => {});
          delete noCover[row.id];
        } else noCover[row.id] = now;
      }
      saveNoCover(noCover);
      return found;
    };
    // Sans rappel (ancien usage) : on attend la récupération comme avant. Avec rappel : en tâche de fond.
    if (onRecovered) {
      recover().then((found) => { if (Object.keys(found).length) onRecovered(found); }, (e) => console.warn('récupération couverture:', e));
    } else {
      try { Object.assign(result, await recover()); } catch (e) { console.warn('récupération couverture:', e); }
    }

    if (!paths.length) return result;

    // Memoize : on évite de redemander une signed URL pour un cover déjà en cache.
    const { cached, missing } = getCachedUrls(paths);
    for (const [path, url] of Object.entries(cached)) {
      const id = pathToId[path];
      if (id) result[id] = url;
    }
    if (missing.length === 0) return result;

    const { data: signed, error: storErr } = await sb.storage.from('photos').createSignedUrls(missing, SIGNED_URL_TTL);
    if (storErr) {
      console.warn('hydrateChantierPhotos storage error:', storErr);
      _coverLoadFailed = true;
      logWarn('cover.load', { stage: 'storage', status: storErr?.statusCode ?? storErr?.status ?? null, error: storErr?.message || String(storErr), n: missing.length });
      return result;
    }
    const fresh = {};
    const broken = [];
    (signed ?? []).forEach((s, idx) => {
      const path = missing[idx];
      const id = pathToId[path];
      if (s.signedUrl && id) { result[id] = s.signedUrl; fresh[path] = s.signedUrl; }
      else if (id) broken.push({ id, path });
    });
    setCachedUrls(fresh, SIGNED_URL_TTL);
    // FICHE QUI POINTE VERS UN FICHIER ABSENT (retour Thomas 26/10 : Rue de Cléry / Pouvelle « ça
    // marchait, puis plus rien », sur tous les appareils) : la couverture ne pouvait plus jamais
    // s'afficher (icône à vie). On cherche la couverture la plus récente de l'affaire dans Storage
    // et on répare la fiche — uniquement si elle pointe TOUJOURS sur le chemin cassé (pas
    // d'écrasement d'une couverture changée entre-temps). Rien n'est supprimé.
    if (broken.length) {
      await Promise.all(broken.map(async ({ id, path }) => {
        const row = (data ?? []).find(r => r.id === id);
        if (!row) return;
        console.warn('[cover] fichier de couverture introuvable', id, path);
        try {
          const hit = await findCover(row, path);
          if (!hit) { logWarn('cover.missing', { id, path }); return; }
          result[id] = hit.url;
          setCachedUrls({ [hit.path]: hit.url }, SIGNED_URL_TTL);
          sb.from('aichantier_chantiers').update({ photo: hit.path }).eq('id', id).eq('photo', row.photo).then(() => {}, () => {});
          logWarn('cover.repaired', { id, from: path, to: hit.path });
        } catch { /* on ne touche à rien */ }
      }));
    }
    return result;
  } catch (e) {
    console.warn('hydrateChantierPhotos error:', e);
    _coverLoadFailed = true;
    logWarn('cover.load', { stage: 'exception', error: String(e?.message || e) });
    return {};
  }
}

// FONDS DE PLANS PAR PETITS PAQUETS (retour Thomas 16/11, projet Voltaire : « les plans ne
// s'affichent plus en miniature »). Chaque fond pèse ~0,5-1 Mo de base64 : lire TOUS les fonds
// d'un projet (ou de tous les projets) en UNE requête (des dizaines de Mo avec un PDF de 30 pages)
// dépassait le délai de la base → erreur → AUCUNE miniature. On lit d'abord les ids (léger), puis
// les fonds par paquets de BG_CHUNK, BG_PARALLEL paquets à la fois ; un paquet en échec n'empêche
// pas les autres d'arriver.
const BG_CHUNK = 3;
const BG_PARALLEL = 3;
async function fetchPlanBgsByIds(sb, ids) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += BG_CHUNK) chunks.push(ids.slice(i, i + BG_CHUNK));
  const rows = [];
  let failed = 0, next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const c = chunks[next++];
      try {
        const { data, error } = await sb.from('aichantier_chantier_plans').select('id,chantier_id,bg').in('id', c);
        if (error) { failed++; continue; }
        for (const r of (data || [])) if (r.bg) rows.push(r);
      } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BG_PARALLEL, chunks.length) }, worker));
  return { rows, failed, total: chunks.length };
}

export async function hydratePlanLibrary(projectId) {
  try {
    const sb = await getSupabase();
    const { data: idRows, error } = await sb.from('aichantier_chantier_plans')
      .select('id').eq('chantier_id', projectId).not('bg', 'is', null);
    if (error) { console.warn('hydratePlanLibrary error:', error); return null; }
    const ids = (idRows || []).map(r => r.id);
    if (!ids.length) return {};
    const { rows, failed, total } = await fetchPlanBgsByIds(sb, ids);
    if (failed && failed === total) return null; // tout a échoué → même signal qu'avant
    if (failed) logWarn('hydratePlanLibrary.partial', { projet: projectId, failed, total });
    const map = {};
    for (const row of rows) map[row.id] = { bg: row.bg, data: null };
    return map; // { planId: { bg, data } }
  } catch (e) { console.warn('hydratePlanLibrary error:', e); return null; }
}

// Récupère les bg de plans (par paquets) — utilisé pour préchauffer le cache au démarrage.
// { projectId: { planId: bg } }
// `ids` (optionnel) : limite aux seuls plans manquants — sans ce filtre, une seule vignette
// absente du cache déclenchait le téléchargement de TOUS les bg de TOUS les projets.
export async function loadAllPlanBgs(ids = null) {
  try {
    const sb = await getSupabase();
    let want = ids;
    if (!want?.length) {
      const { data, error } = await sb.from('aichantier_chantier_plans').select('id').not('bg', 'is', null);
      if (error || !data) return {};
      want = data.map(r => r.id);
    }
    const { rows } = await fetchPlanBgsByIds(sb, want);
    const byProject = {};
    for (const row of rows) {
      if (!byProject[row.chantier_id]) byProject[row.chantier_id] = {};
      byProject[row.chantier_id][row.id] = row.bg;
    }
    return byProject;
  } catch { return {}; }
}

// Charge bg + data d'un seul plan — fallback quand la miniature n'est pas encore hydratée
const _planDataCache = new Map(); // planId → { bg, data }

const _missingPlans = new Map(); // planId → mémorisé « introuvable » jusqu'à (ms)
export async function fetchPlanData(planId) {
  if (_planDataCache.has(planId)) return _planDataCache.get(planId);
  // Plan introuvable en base (supprimé, mais encore référencé par une zone) : mémorisé 10 min →
  // plus de requête répétée à chaque affichage (406 en rouge dans la console, retour Thomas 26/10).
  if ((_missingPlans.get(planId) || 0) > Date.now()) return null;
  try {
    const sb = await getSupabase();
    // maybeSingle : 0 ligne = null sans erreur (single() renvoyait une erreur 406).
    const { data, error } = await sb.from('aichantier_chantier_plans')
      .select('id,bg,data').eq('id', planId).maybeSingle();
    if (!error && !data) _missingPlans.set(planId, Date.now() + 600000);
    if (error || !data) return null;
    const result = { bg: data.bg ?? null, data: data.data ?? null };
    _planDataCache.set(planId, result);
    return result;
  } catch (e) { console.warn('fetchPlanData error:', e); return null; }
}

// hydratePlans : plan_bg n'est plus stocké dans les locs (timeout 57014).
// planId est désormais dans plan_annotations._planId, lu par buildLocFromRow/loadRemote.
// Cette fonction est conservée pour compatibilité mais retourne toujours un map vide.
export async function hydratePlans(_projectId) {
  return {};
}

// Supprime immédiatement un projet de Supabase (contourne la garde anti-mass-delete).
// Appelé au moment où l'utilisateur confirme la suppression, en complément du filtre local.
export async function deleteRemoteProjet(id) {
  addPersistedDeletedId(id); // persisté immédiatement — survit à un rechargement avant confirmation
  addPendingDelete(id);      // file de rejeu : retirée SEULEMENT quand le serveur répond (cf. replayPendingDeletes)
  insertDeletedChantierTombstone(id); // tombstone SERVEUR (Phase 2) — partagé entre appareils
  try {
    const sb = await getSupabase();
    // .select('id') retourne les lignes supprimées — permet de détecter un silence RLS
    // (0 rows retournées sans erreur = RLS a bloqué la suppression silencieusement).
    const { data, error } = await sb.from('aichantier_chantiers').delete().eq('id', id).select('id');
    if (error) { console.warn('deleteRemoteProjet error:', error); return false; } // serveur/réseau KO → reste en file de rejeu
    // La requête a ABOUTI (0 ou 1 ligne) → le serveur a bien été atteint : plus besoin de rejouer,
    // que la ligne ait été supprimée maintenant ou qu'elle soit déjà absente (déjà supprimée ailleurs).
    removePendingDelete(id);
    if (_lastRemoteIds) _lastRemoteIds.delete(id);
    // Vérifier que la ligne a bien été supprimée (pas de silence RLS)
    const deleted = Array.isArray(data) && data.length > 0;
    if (!deleted) {
      // Ligne introuvable (déjà supprimée) ou RLS — tombstone conservé pour sécurité
      console.warn('deleteRemoteProjet: row not found or RLS prevented deletion for', id);
      return false;
    }
    // Tombstone DURABLE : on NE l'efface PLUS après confirmation. Il continue de bloquer toute
    // résurrection (filtrage du remote ET du cache local non encore purgé qui serait sinon
    // ré-poussé via la logique « unsynced »). Le tombstone n'est levé QUE si l'utilisateur
    // restaure explicitement le projet (undo / restauration boîte noire).
    return true;
  } catch (e) { console.warn('deleteRemoteProjet error:', e); return false; }
}

// ── Tombstones SERVEUR (table aichantier_deleted_chantiers) — Phase 2 ──
// Partagés entre tous les appareils d'un utilisateur → un appareil avec un cache périmé ne peut
// plus ressusciter un projet supprimé ailleurs. TOUT est DÉFENSIF : si la migration n'est pas
// encore appliquée (table absente), les erreurs sont avalées et l'app continue avec le seul
// tombstone LOCAL (Phase 1). Aucun risque à déployer ce code avant la migration.
export async function insertDeletedChantierTombstone(id) {
  if (!id) return;
  try {
    const sb = await getSupabase();
    await sb.from('aichantier_deleted_chantiers').upsert({ id }, { onConflict: 'id' });
  } catch { /* table absente / réseau — ignoré */ }
}

export async function loadDeletedChantierIds() {
  try {
    const sb = await getSupabase();
    const { data, error } = await sb.from('aichantier_deleted_chantiers').select('id');
    if (error || !Array.isArray(data)) return new Set();
    return new Set(data.map(r => r.id));
  } catch { return new Set(); }
}

export async function removeDeletedChantierTombstone(id) {
  if (!id) return;
  try {
    const sb = await getSupabase();
    await sb.from('aichantier_deleted_chantiers').delete().eq('id', id);
  } catch { /* ignoré */ }
}

// Suppression immédiate d'un plan depuis Supabase — contourne la sauvegarde différée (debounce 2s).
// Utilisé quand l'utilisateur supprime un plan de la bibliothèque : garantit la suppression même
// si l'app est fermée avant que la sauvegarde générale ne s'exécute.
export async function deleteRemotePlan(chantierId, planId) {
  try {
    const sb = await getSupabase();
    const { error } = await sb.from('aichantier_chantier_plans').delete().eq('id', planId).eq('chantier_id', chantierId);
    if (error) console.warn('deleteRemotePlan error:', error);
  } catch (e) { console.warn('deleteRemotePlan error:', e); }
}

// Migre les photos legacy (base64 en DB) vers Supabase Storage — une à la fois pour éviter les timeouts.
// Retourne un objet { [photoId]: storageUrl } pour les photos migrées avec succès.
export async function migratePhotosToStorage(legacyPhotoIds) {
  if (!legacyPhotoIds.length) return {};
  const sb = await getSupabase();
  const result = {};  // photoId → storage_url
  for (const id of legacyPhotoIds) {
    try {
      // Fetch one photo's data (by PK = fast even with large TOAST)
      const { data: row, error } = await sb.from('aichantier_item_photos')
        .select('id,item_id,name,data').eq('id', id).maybeSingle();
      if (error || !row?.data) continue;
      // Upload to Storage
      const resp = await fetch(row.data);
      const blob = await resp.blob();
      const ext = (row.name || 'photo').replace(/.*\./, '') || 'jpg';
      const path = `${row.item_id}/${id}.${ext}`;
      const { error: upErr } = await sb.storage.from('photos').upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: true, cacheControl: '31536000' });
      if (upErr) { console.warn('Storage upload error:', upErr); continue; }
      // Store path (not public URL) + retourner signed URL pour affichage immédiat
      await sb.from('aichantier_item_photos').update({ storage_url: path, data: null }).eq('id', id);
      const { data: signed } = await sb.storage.from('photos').createSignedUrl(path, SIGNED_URL_TTL);
      if (signed?.signedUrl) {
        result[id] = signed.signedUrl;
        setCachedUrls({ [path]: signed.signedUrl }, SIGNED_URL_TTL);
      } else {
        result[id] = null;
      }
    } catch (e) { console.warn('migratePhotosToStorage error for', id, e); }
  }
  return result;
}

// --- Écriture dans les tables normalisées ---

// Convertit un base64 data URL en blob et l'upload dans le bucket Storage `photos`.
// Retourne le chemin relatif ou null en cas d'erreur.
// Convertit un base64 data URL en blob et l'upload dans le bucket Storage `photos`.
// `key` = identifiant STABLE de la photo (id de ligne) → le chemin est DÉTERMINISTE
// (`{slug}/{itemId}/{key}.{ext}`), donc ré-uploader la même photo écrase le même fichier
// (upsert) au lieu de créer un nouveau chemin à chaque save (ancien `Date.now()` → fichiers
// orphelins + storage_url différents indétectables par le dédoublonnage). Retourne le chemin.
// Empreinte courte (FNV-1a 32 bits + longueur) d'une data URL : nom de fichier stable par contenu.
export function contentKey(str) {
  const s = String(str || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${(h >>> 0).toString(36)}${s.length.toString(36)}`;
}

async function uploadPhotoToStorage(sb, projectSlug, itemId, key, name, base64) {
  try {
    const resp = await fetch(base64);
    const blob = await resp.blob();
    const rawExt = (name || 'photo').replace(/.*\./, '') || 'webp';
    const ext = rawExt === 'webp' ? 'webp' : rawExt === 'jpg' || rawExt === 'jpeg' ? 'jpg' : rawExt;
    const contentType = blob.type || (ext === 'webp' ? 'image/webp' : 'image/jpeg');
    const safeKey = String(key).replace(/[^\w-]/g, '');
    const path = `${projectSlug}/${itemId}/${safeKey}.${ext}`;
    const { error } = await sb.storage.from('photos').upload(path, blob, { contentType, upsert: true, cacheControl: '31536000' });
    if (error) { console.warn('Storage upload error:', error); return null; }
    return path;
  } catch (e) { console.warn('Storage upload error:', e); return null; }
}

// Compresse une image data URL via canvas (borne la plus grande dimension, sort en WebP).
// Retourne une data URL WebP, ou null si échec (image illisible, canvas indisponible…) →
// l'appelant retombe alors sur l'original, garantissant zéro perte de fonctionnalité.
function compressImageDataUrl(dataUrl, maxDim = 1600, quality = 0.82) {
  return new Promise((resolve) => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const longest = Math.max(img.width, img.height) || 1;
          const scale = Math.min(1, maxDim / longest);
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          const out = canvas.toDataURL('image/webp', quality);
          resolve(out?.startsWith('data:image/webp') ? out : null);
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    } catch { resolve(null); }
  });
}

// ── Images COLLÉES dans les commentaires (feature « comme Word ») ───────────────────────────
// Stockées dans le bucket photos sous comments/<itemId>/<uuid>.<ext> (pas de base64 en base).
// Le HTML du commentaire garde l'URL signée (src) + le chemin stable (data-cimg) pour re-signer.
export async function uploadCommentImage(dataUrl, itemId) {
  try {
    if (!dataUrl?.startsWith('data:')) return null;
    const sb = await getSupabase();
    // Compression avant upload : une capture d'écran collée (PNG plein écran) pèse plusieurs Mo.
    // On la réduit (≤1600px, WebP 0.82) comme les photos d'items. SVG ou échec → original conservé.
    let uploadUrl = dataUrl;
    let ext;
    if (!/^data:image\/svg/i.test(dataUrl)) {
      const compressed = await compressImageDataUrl(dataUrl);
      if (compressed) { uploadUrl = compressed; ext = 'webp'; }
    }
    if (!ext) {
      const m = /^data:image\/([a-z0-9.+-]+)/i.exec(uploadUrl);
      ext = m ? (m[1] === 'jpeg' ? 'jpg' : m[1].replace(/[^a-z0-9]/gi, '') || 'png') : 'png';
    }
    const resp = await fetch(uploadUrl);
    const blob = await resp.blob();
    const path = `comments/${itemId || 'misc'}/${crypto.randomUUID()}.${ext}`;
    const { error } = await sb.storage.from('photos').upload(path, blob, { contentType: blob.type || `image/${ext}`, upsert: true, cacheControl: '31536000' });
    if (error) { console.warn('uploadCommentImage error:', error); return null; }
    return path;
  } catch (e) { console.warn('uploadCommentImage error:', e); return null; }
}

// Signe un lot de chemins d'images de commentaire (réutilise le cache d'URL signées).
export async function signCommentPaths(paths) {
  const uniq = [...new Set((paths || []).filter(Boolean))];
  if (!uniq.length) return {};
  const out = {};
  try {
    const { cached, missing } = getCachedUrls(uniq);
    Object.assign(out, cached);
    if (missing.length) {
      const sb = await getSupabase();
      const { data: signed } = await sb.storage.from('photos').createSignedUrls(missing, SIGNED_URL_TTL);
      const fresh = {};
      for (const s of (signed ?? [])) if (s.signedUrl) { out[s.path] = s.signedUrl; fresh[s.path] = s.signedUrl; }
      setCachedUrls(fresh, SIGNED_URL_TTL);
    }
  } catch (e) { console.warn('signCommentPaths error:', e); }
  return out;
}

// Re-signe les <img data-cimg> d'un HTML de commentaire (src à jour). Affichage uniquement.
// Sert à garder l'éditeur fonctionnel même si l'URL signée stockée a expiré.
export async function resolveCommentHtml(html) {
  if (!html || !html.includes('data-cimg')) return html;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const imgs = Array.from(doc.querySelectorAll('img[data-cimg]'));
    if (!imgs.length) return html;
    const map = await signCommentPaths(imgs.map(i => i.getAttribute('data-cimg')));
    let changed = false;
    for (const img of imgs) {
      const p = img.getAttribute('data-cimg');
      if (map[p] && img.getAttribute('src') !== map[p]) { img.setAttribute('src', map[p]); changed = true; }
    }
    return changed ? doc.body.innerHTML : html;
  } catch { return html; }
}

// Upload de l'image HD d'un plan (WebP haute résolution) dans le bucket `photos`.
// Retourne le chemin relatif (stocké dans la colonne `data` du plan) ou null.
// Nom de fichier sûr pour un nom de base de PDF (chemin Storage déterministe → pas de
// colonne DB nécessaire : on retrouve le PDF par (chantierId, base)).
function slugPlanBase(base) {
  return String(base || 'doc').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'doc';
}

// Stocke le PDF SOURCE d'un plan dans Storage (chemin déterministe). C'est LUI qui permet
// la loupe vectorielle « telle que le PDF » sur TOUS les appareils/sessions — l'image HD
// seule pixelise au zoom fort (retour Thomas). Upsert idempotent → un seul PDF par base.
export async function uploadPlanPdf(chantierId, base, pdfDataUrl) {
  if (!chantierId || typeof pdfDataUrl !== 'string' || !pdfDataUrl.startsWith('data:application/pdf')) return false;
  try {
    const sb = await getSupabase();
    const path = `plans/${chantierId}/pdf/${slugPlanBase(base)}.pdf`;
    const resp = await fetch(pdfDataUrl);
    const blob = await resp.blob();
    const { error } = await sb.storage.from('photos').upload(path, blob, { contentType: 'application/pdf', upsert: true, cacheControl: '31536000' });
    if (!error) {
      // Cache local IMMÉDIAT (IndexedDB) : la visionneuse vectorielle est nette instantanément
      // et HORS LIGNE dès l'import, sans re-télécharger le gros PDF. Best-effort.
      try { const key = `${chantierId}|${base}`; setPlanPdf(key, pdfDataUrl); _planPdfCache.set(key, pdfDataUrl); } catch { /* ignore */ }
    }
    return !error;
  } catch { return false; }
}

const _planPdfCache = new Map(); // `${chantierId}|${base}` → dataURL | null | Promise
// Récupère le PDF source (data URL) par (chantierId, base). Cache session + IndexedDB
// (offlineCache-like via planThumbCache HD store réutilisé ? non : simple cache mémoire ;
// le navigateur cache le blob 1 an). Renvoie null si aucun PDF stocké (plans legacy).
export async function fetchPlanPdfByBase(chantierId, base) {
  if (!chantierId || !base) return null;
  const key = `${chantierId}|${base}`;
  const cached = _planPdfCache.get(key);
  if (typeof cached === 'string') return cached; // succès mémorisé (session)
  const promise = (async () => {
    // 1) Cache local IndexedDB : INSTANTANÉ + HORS LIGNE (le gros PDF n'est téléchargé qu'une fois).
    try {
      const local = await getPlanPdf(key);
      if (typeof local === 'string' && local.startsWith('data:application/pdf')) { _planPdfCache.set(key, local); return local; }
    } catch { /* pas de cache local */ }
    // 2) Réseau (Supabase Storage) — puis on persiste en local pour les prochaines fois.
    try {
      const sb = await getSupabase();
      const path = `plans/${chantierId}/pdf/${slugPlanBase(base)}.pdf`;
      const { data: signed } = await sb.storage.from('photos').createSignedUrl(path, SIGNED_URL_TTL);
      if (!signed?.signedUrl) return null;
      const resp = await fetch(signed.signedUrl);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const dataUrl = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(null); r.readAsDataURL(blob); });
      if (typeof dataUrl === 'string') {
        _planPdfCache.set(key, dataUrl);         // ne mémorise QUE les succès
        try { setPlanPdf(key, dataUrl); } catch { /* best-effort */ } // instantané + hors ligne ensuite
      }
      return dataUrl;
    } catch { return null; }
  })();
  // On NE mémorise PAS un échec (null) : un plan dont le PDF arrive juste après
  // (upload en cours) doit pouvoir réussir au prochain essai (fin du « PDF indisponible »
  // qui restait collé toute la session — retour Thomas).
  return promise;
}

// URL SIGNÉE https du PDF source (sans le télécharger) — pour l'ouvrir dans le lecteur PDF
// NATIF du téléphone (Android/iOS affichent une URL PDF https en plein écran, 100% fluide et
// vectoriel, comme un fichier téléchargé). Renvoie null si aucun PDF stocké pour cette base.
//
// STABILITÉ = FLUIDITÉ : on mémorise l'URL par (chantierId|base) et on renvoie TOUJOURS la même
// pendant la session. Avant, chaque ouverture générait une URL à jeton différent → le navigateur
// re-téléchargeait tout le PDF à chaque fois (lourd, saccadé). Avec une URL stable, le cache HTTP
// du navigateur ressert le PDF instantanément dès la 2e ouverture → navigation fluide sur site.
const _signedUrlCache = new Map(); // `${chantierId}|${base}` → signedUrl
export async function fetchPlanPdfSignedUrl(chantierId, base) {
  if (!chantierId || !base) return null;
  const key = `${chantierId}|${base}`;
  const hit = _signedUrlCache.get(key);
  if (typeof hit === 'string') return hit; // même URL → cache navigateur réutilisé
  try {
    const sb = await getSupabase();
    const path = `plans/${chantierId}/pdf/${slugPlanBase(base)}.pdf`;
    const { data: signed } = await sb.storage.from('photos').createSignedUrl(path, SIGNED_URL_TTL);
    const url = signed?.signedUrl || null;
    if (url) _signedUrlCache.set(key, url);
    return url;
  } catch { return null; }
}

// MODE HORS LIGNE (demande Thomas, façon Deezer) : télécharge tous les PDF source du projet
// dans IndexedDB → consultables sans réseau. fetchPlanPdfByBase persiste déjà en IndexedDB à
// chaque succès réseau, donc « télécharger » = simplement le forcer une fois par plan.
export async function downloadPlansOffline(chantierId, bases, onProgress) {
  let done = 0, ok = 0;
  for (const base of (bases || [])) {
    try {
      const pdf = await fetchPlanPdfByBase(chantierId, base); // → IndexedDB
      if (typeof pdf === 'string') { ok++; await ensurePlanPdfServed(chantierId, base); } // → cache SW (lecteur natif hors ligne)
    } catch { /* réseau */ }
    onProgress?.(++done, bases.length);
  }
  return ok;
}

// Combien de plans du projet sont déjà dispo hors ligne (PDF présent dans IndexedDB).
export async function countOfflinePlans(chantierId, bases) {
  let n = 0;
  for (const base of (bases || [])) {
    try { const v = await getPlanPdf(`${chantierId}|${base}`); if (typeof v === 'string') n++; } catch { /* ignore */ }
  }
  return n;
}

// ── PDF servi par le SERVICE WORKER (URL interne /planpdf/…) → lecteur PDF NATIF même HORS
//    LIGNE (fluide + net). Le SW sert le contenu du cache 'plan-pdfs' ; ces fonctions le
//    remplissent depuis IndexedDB (hors ligne) ou le réseau (URL signée). ─────────────────
const PLAN_PDF_CACHE = 'plan-pdfs';
function planPdfPath(chantierId, base) {
  return `/planpdf/${encodeURIComponent(chantierId)}/${encodeURIComponent(base)}.pdf`;
}
// URL interne SI le PDF est déjà dans le cache SW (sans rien télécharger), sinon null.
export async function planPdfCachedUrl(chantierId, base) {
  if (typeof caches === 'undefined' || !chantierId || !base) return null;
  try {
    const path = planPdfPath(chantierId, base);
    const c = await caches.open(PLAN_PDF_CACHE);
    return (await c.match(path)) ? path : null;
  } catch { return null; }
}
// Garantit que le PDF est dans le cache SW et renvoie son URL interne (ou null). Octets :
// IndexedDB (hors ligne) → réseau (URL signée). Sert le lecteur natif hors ligne.
export async function ensurePlanPdfServed(chantierId, base) {
  if (typeof caches === 'undefined' || !chantierId || !base) return null;
  const path = planPdfPath(chantierId, base);
  try {
    const cache = await caches.open(PLAN_PDF_CACHE);
    if (await cache.match(path)) return path;
    let blob = null;
    const local = await getPlanPdf(`${chantierId}|${base}`); // IndexedDB (data URL) → hors ligne
    if (typeof local === 'string' && local.startsWith('data:application/pdf')) {
      blob = await (await fetch(local)).blob(); // data URL = local, pas de réseau
    } else {
      const su = await fetchPlanPdfSignedUrl(chantierId, base); // réseau
      if (su) { const r = await fetch(su); if (r.ok) blob = await r.blob(); }
    }
    if (!blob) return null;
    await cache.put(path, new Response(blob, { headers: { 'Content-Type': 'application/pdf' } }));
    return path;
  } catch { return null; }
}

// ── ANNEXES PDF (documents joints au rapport) ────────────────────────────────────────────
// Comme les PDF de plans : les OCTETS vivent dans Storage (bucket photos) — jamais dans le
// JSON du projet (localStorage/Supabase resteraient légers). Seules les MÉTADONNÉES
// (id, nom, pageCount, size) sont stockées sur la visite. Cache IndexedDB + session pour un
// affichage instantané dans l'aperçu et un ré-export sans re-téléchargement.
const _annexPdfCache = new Map(); // `${chantierId}|${annexId}` → dataURL | null | Promise
function annexPath(chantierId, annexId) { return `annexes/${chantierId}/${annexId}.pdf`; }
function annexCacheKey(chantierId, annexId) { return `annex:${chantierId}|${annexId}`; }

// Upload d'un PDF d'annexe (data URL) → Storage. Cache local IMMÉDIAT (aperçu net + hors ligne).
export async function uploadAnnexPdf(chantierId, annexId, pdfDataUrl) {
  if (!chantierId || !annexId || typeof pdfDataUrl !== 'string' || !pdfDataUrl.startsWith('data:application/pdf')) return false;
  try {
    const sb = await getSupabase();
    const path = annexPath(chantierId, annexId);
    const resp = await fetch(pdfDataUrl);
    const blob = await resp.blob();
    const { error } = await sb.storage.from('photos').upload(path, blob, { contentType: 'application/pdf', upsert: true, cacheControl: '31536000' });
    if (!error) {
      const key = `${chantierId}|${annexId}`;
      _annexPdfCache.set(key, pdfDataUrl);
      try { setPlanPdf(annexCacheKey(chantierId, annexId), pdfDataUrl); } catch { /* best-effort */ }
    }
    return !error;
  } catch { return false; }
}

// Récupère le PDF d'une annexe (data URL). Cache session → IndexedDB → Storage (URL signée).
// Ne mémorise QUE les succès (un upload encore en cours doit pouvoir réussir au prochain essai).
export async function fetchAnnexPdf(chantierId, annexId) {
  if (!chantierId || !annexId) return null;
  const key = `${chantierId}|${annexId}`;
  const cached = _annexPdfCache.get(key);
  if (typeof cached === 'string') return cached;
  const promise = (async () => {
    try {
      const local = await getPlanPdf(annexCacheKey(chantierId, annexId));
      if (typeof local === 'string' && local.startsWith('data:application/pdf')) { _annexPdfCache.set(key, local); return local; }
    } catch { /* pas de cache local */ }
    try {
      const sb = await getSupabase();
      const { data: signed } = await sb.storage.from('photos').createSignedUrl(annexPath(chantierId, annexId), SIGNED_URL_TTL);
      if (!signed?.signedUrl) return null;
      const resp = await fetch(signed.signedUrl);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const dataUrl = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(null); r.readAsDataURL(blob); });
      if (typeof dataUrl === 'string') {
        _annexPdfCache.set(key, dataUrl);
        try { setPlanPdf(annexCacheKey(chantierId, annexId), dataUrl); } catch { /* best-effort */ }
      }
      return dataUrl;
    } catch { return null; }
  })();
  return promise;
}

// Supprime définitivement une annexe : Storage + caches (session + IndexedDB).
export async function deleteAnnexPdf(chantierId, annexId) {
  if (!chantierId || !annexId) return;
  const key = `${chantierId}|${annexId}`;
  _annexPdfCache.delete(key);
  try { await delPlanPdf(annexCacheKey(chantierId, annexId)); } catch { /* ignore */ }
  try {
    const sb = await getSupabase();
    await sb.storage.from('photos').remove([annexPath(chantierId, annexId)]);
  } catch { /* best-effort — la métadonnée est déjà retirée côté projet */ }
}

async function uploadPlanHd(sb, chantierId, planId, base64) {
  const path = `plans/${chantierId}/${planId}.webp`;
  // Une tentative + un retry : l'upload HD est la source de qualité du rapport ; un échec
  // silencieux (réseau lent, blob volumineux) condamnait le plan à rester en 2500px pixelisé.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await fetch(base64);
      const blob = await resp.blob();
      const { error } = await sb.storage.from('photos').upload(path, blob, { contentType: 'image/webp', upsert: true, cacheControl: '31536000' });
      if (!error) return path;
      console.warn(`uploadPlanHd error (try ${attempt + 1}):`, error);
    } catch (e) {
      console.warn(`uploadPlanHd error (try ${attempt + 1}):`, e);
    }
  }
  return null;
}

// Cache mémoire session pour les images HD — évite de re-télécharger à chaque ouverture
// du rapport (les HD font 2-5 MB chacune, source principale d'egress Storage non caché).
const _hdCache = new Map(); // planId → dataUrl | Promise<dataUrl|null>

// Récupère l'image HD d'un plan sous forme de data URL (évite le canvas "tainted" à l'export).
// Lit le chemin Storage dans la colonne `data`, génère une signed URL, puis la convertit.
// Cache à deux niveaux (audit point 2 — egress) : mémoire session, puis IndexedDB persistant
// → une HD déjà téléchargée n'est plus re-fetchée à la session suivante (2-5 Mo économisés/plan).
export async function fetchPlanHdDataUrl(planId) {
  if (_hdCache.has(planId)) return _hdCache.get(planId);
  const promise = (async () => {
    try {
      // 1) IndexedDB : HD déjà téléchargée lors d'une session précédente → zéro egress.
      const cached = await getPlanHd(planId);
      if (cached) return cached;

      const sb = await getSupabase();
      const { data: row, error } = await sb.from('aichantier_chantier_plans')
        .select('data').eq('id', planId).single();
      if (error || !row?.data) return null;
      const path = row.data;
      // Rejeter les PDF stockés dans data (ancienne pratique) — ils ne sont pas des images
      if (path.startsWith('data:application/pdf') || path.startsWith('data:application/octet')) return null;
      if (path.startsWith('data:image/')) return path; // image déjà encodée (rare)
      const { data: signed } = await sb.storage.from('photos').createSignedUrl(path, SIGNED_URL_TTL);
      if (!signed?.signedUrl) return null;
      const resp = await fetch(signed.signedUrl);
      const blob = await resp.blob();
      const dataUrl = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = rej;
        r.readAsDataURL(blob);
      });
      // 2) Persister pour les prochaines sessions (best-effort, ne bloque pas le retour).
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) setPlanHd(planId, dataUrl);
      return dataUrl;
    } catch (e) { console.warn('fetchPlanHdDataUrl error:', e); return null; }
  })();
  _hdCache.set(planId, promise);
  return promise;
}

async function processPhotosForItem(sb, item, itemId, fetchedPhotosByItem, projectSlug) {
  const hasLocalPhotos = (item.photos || []).some(ph => ph.data || ph.storage_url);
  const rawPhotos = (!item._photosHydrated && !hasLocalPhotos)
    ? (fetchedPhotosByItem[item.id] ?? [])
    : (item.photos || []);

  const result = [];
  // incomplete = au moins une photo n'a pas pu être traitée (upload réseau KO, legacy
  // illisible…). Dans ce cas l'appelant SAUTE la purge des orphelins pour cet item → on ne
  // supprime jamais une photo existante à cause d'un échec transitoire (perte silencieuse).
  let incomplete = false;
  for (let pi = 0; pi < rawPhotos.length; pi++) {
    const ph = rawPhotos[pi];
    // ID de ligne STABLE pour la photo. Ordre des fallbacks : _id (assigné à la création depuis
    // dd24b00) → id → _uploadId (handle de la file d'upload, stable, présent sur les clients de
    // l'ère "upload queue" mais sans _id) → dernier recours random. CRUCIAL : sans token stable,
    // chaque save régénérait un UUID → une nouvelle ligne à chaque cycle → doublons à l'infini.
    const rowId = ph._id ?? ph.id ?? ph._uploadId ?? crypto.randomUUID();
    let storageUrl = ph.storage_url
      ? (extractPhotoPath(ph.storage_url) ?? ph.storage_url)
      : null;
    // Upload anticipé : la photo a pu être poussée vers Storage dès sa prise (file
    // photoUploadQueue) — on réutilise ce chemin au lieu de re-uploader les octets.
    if (!storageUrl && ph._uploadId) {
      storageUrl = await getQueuedUploadPath(ph._uploadId);
    }
    if (storageUrl) {
      // path normalisé — réutiliser
    } else if (ph.data?.startsWith('data:')) {
      // Chemin déterministe (clé = rowId) → ré-upload écrase le même fichier, pas de doublon.
      storageUrl = await uploadPhotoToStorage(sb, projectSlug, itemId, rowId, ph.name, ph.data);
      if (!storageUrl) { incomplete = true; continue; }
      // La file n'a pas encore traité cette photo mais saveRemote vient de l'uploader →
      // retirer l'entrée pour éviter un second upload concurrent vers un autre chemin.
      if (ph._uploadId) removeQueuedUpload(ph._uploadId);
    } else if (ph.data?.startsWith('http')) {
      storageUrl = extractPhotoPath(ph.data) ?? ph.data;
    } else {
      const legacyId = ph._id || ph.id;
      if (!legacyId) { incomplete = true; continue; }
      const { data: legRow } = await sb.from('aichantier_item_photos').select('data').eq('id', legacyId).maybeSingle();
      if (!legRow?.data) { incomplete = true; continue; }
      storageUrl = await uploadPhotoToStorage(sb, projectSlug, itemId, rowId, ph.name, legRow.data);
      if (!storageUrl) { incomplete = true; continue; }
      await sb.from('aichantier_item_photos').update({ storage_url: storageUrl, data: null }).eq('id', legacyId);
    }
    // Sauvegarder le composite annoté dans Storage si présent
    let annotatedUrl = ph.annotated_storage_url
      ? (extractPhotoPath(ph.annotated_storage_url) ?? ph.annotated_storage_url)
      : null;
    if (!annotatedUrl && ph.annotated?.startsWith('data:')) {
      // Chemin DÉPENDANT DU CONTENU (incident 23/11, « la photo pivotée revient non tournée ») :
      // avant, toujours `${rowId}_annot` → la nouvelle image (pivotée, ré-annotée) écrasait l'ancienne
      // au MÊME chemin, servi depuis le cache (1 an) → l'ancienne image revenait partout. Même
      // contenu → même chemin (ré-envoi idempotent) ; contenu différent → nouveau fichier.
      annotatedUrl = await uploadPhotoToStorage(sb, projectSlug, itemId, `${rowId}_annot_${contentKey(ph.annotated)}`, ph.name, ph.annotated);
    } else if (!annotatedUrl && ph.annotated?.startsWith('http')) {
      annotatedUrl = extractPhotoPath(ph.annotated) ?? null;
    }

    const photoRow = {
      id: rowId, // ID stable → upsert idempotent, jamais de ligne dupliquée
      item_id: itemId,
      name: ph.name ?? '',
      storage_url: storageUrl,
      data: null,
      sort_order: pi,
    };
    // Only include annotation columns if they exist in DB (migration may not be applied yet).
    // _annotReset (photo pivotée sans image annotée connue ici) : on EFFACE l'ancienne image annotée
    // en base, sinon elle (non tournée) revenait au rechargement à la place de la photo pivotée.
    if (ph.annotations?.length || annotatedUrl || (ph._annotReset && !ph.annotations?.length)) {
      photoRow.annotations = ph.annotations?.length ? ph.annotations : null;
      photoRow.annotated_storage_url = annotatedUrl ?? null;
    }
    result.push(photoRow);
  }
  return { rows: result, incomplete };
}

// Upsert ligne par ligne (lignes lourdes : fonds de plans en base64). Toutes les lignes sont
// tentées ; renvoie la PREMIÈRE erreur (ou null).
const _bgFailAt = new Map(); // planId → horodatage du dernier envoi de fond refusé
const BG_RETRY_MS = 10 * 60 * 1000;
async function upsertOneByOne(sb, tableName, rows) {
  let firstErr = null;
  for (const row of rows) {
    const { error } = await sb.from(tableName).upsert([row], { onConflict: 'id' });
    if (error && !firstErr) firstErr = error;
  }
  return firstErr;
}

async function saveRemote(ps, dirtyIds = null) {
  const sb = await getSupabase();
  const now = new Date().toISOString();
  const { data: { user } } = await sb.auth.getUser();
  const uid = user?.id ?? null;
  // Après une coupure : suppressions faites ailleurs relues AVANT de calculer l'envoi (cf. _tombsStale).
  // Ici et non dans saveData : une sauvegarde lancée hors ligne reste bloquée sur getUser puis
  // repart d'elle-même au retour du réseau.
  if (_tombsStale && !_offline()) {
    const r = await syncTombstones().catch(() => null);
    if (r) _tombsStale = false;
  }
  const errors = [];
  // Projets dont au moins une photo n'a pas pu être envoyée/reliée (réseau de chantier…) →
  // signalés à saveData pour rester « à synchroniser » (retour Thomas 10/11, Grasse : 10-20 %
  // des photos jamais arrivées sur le PC — le fichier finissait par partir via la file d'envoi,
  // mais plus aucune sauvegarde ne venait écrire sa ligne : le projet était déjà « synchronisé »).
  errors.incompletePhotoProjects = new Set();

  // Détecter les projets orphelins (sans id) — corruption cache locale.
  // On les ignore proprement plutôt que de planter avec 23502 ou de déclencher
  // un faux toDelete sur les vrais projets remote correspondants.
  const orphans = ps.filter(p => !p.id);
  if (orphans.length > 0) {
    console.warn('saveRemote: ignoring', orphans.length, 'orphan projet(s) without id:', orphans.map(p => ({ nom: p.nom, visites: p.visites?.length })));
  }

  const memIds = new Set(ps.map(p => p.id).filter(Boolean));
  // Skip TOTAL du delete step si des orphelins existent : impossible de savoir
  // si l'orphelin correspond à un projet remote dont l'id a été perdu localement.
  // Mieux vaut ne rien supprimer que risquer une suppression incorrecte.
  if (_lastRemoteIds !== null && orphans.length === 0) {
    const toDelete = [..._lastRemoteIds].filter(id => !memIds.has(id));
    // Garde anti-catastrophe : refuser un mass-delete (>50% du remote connu).
    // Évite que des incohérences cache local / DB ne déclenchent une suppression
    // massive accidentelle (cf. incident 2026-05-13).
    const safeCap = Math.max(1, Math.floor(_lastRemoteIds.size * 0.5));
    if (toDelete.length > safeCap) {
      // Garde anti-catastrophe : on SAUTE uniquement l'étape de suppression (les projets
      // « supprimés » seront simplement re-résolus au prochain chargement), mais on NE bloque
      // PAS le reste du save — les upserts (éditions de texte, photos, etc.) doivent passer.
      // Avant, un `return errors` ici interrompait toute la sauvegarde et coinçait les éditions.
      // Les suppressions explicites utilisateur passent de toute façon par deleteRemoteProjet().
      console.error('saveRemote: skipping suspicious mass-delete of', toDelete.length, 'projets (cap=', safeCap, ') — upserts continue');
      // Remontée serveur : cette garde était totalement silencieuse. Si elle se déclenche chez
      // un utilisateur (corruption cache), on veut le savoir sans attendre un signalement.
      logWarn('saveRemote.massDeleteBlocked', { attempted: toDelete.length, cap: safeCap, knownRemote: _lastRemoteIds.size });
    } else if (toDelete.length > 0) {
      const { error } = await sb.from('aichantier_chantiers').delete().in('id', toDelete);
      if (error) errors.push(error);
    }
  }
  _lastRemoteIds = new Set(ps.map(p => p.id).filter(Boolean));

  // Sauvegarder uniquement les projets modifiés (évite timeout sur gros volumes)
  // Filtre aussi les orphelins (id null/undefined) → évite 23502 sur upsert.
  // ⚠️ ANTI-RÉSURRECTION : ne JAMAIS upserter un projet tombstoné (supprimé). Ceinture +
  // bretelles : même si un projet supprimé traîne encore dans `ps`, il n'est pas ré-inséré.
  const _deletedIds = getPersistedDeletedIds();
  const toSave = (dirtyIds && dirtyIds.size > 0 ? ps.filter(p => dirtyIds.has(p.id)) : ps)
    .filter(p => p.id && !_deletedIds.has(p.id));

  for (const p of toSave) {
    const visitesMetadata = (p.visites || []).map(visitMeta);

    const firstVisit = p.visites?.[0];
    // ⚠️ ANTI-RÉSURRECTION : une zone / observation SUPPRIMÉE (pierre tombale locale ou partagée
    // par un autre appareil) n'est JAMAIS renvoyée au serveur, même si un état local périmé la
    // contient encore. Ces ids ne visent que des éléments explicitement supprimés par un utilisateur.
    const _tombLocs = getDeletedIds('loc');
    const _tombItems = getDeletedIds('item');
    // SUPPRIMÉE AILLEURS mais MODIFIÉE ICI (diag 30/11 : texte tapé hors ligne sur une observation
    // qu'un collègue supprimait → perdu sans trace) : la suppression reste effective (rien n'est
    // renvoyé), mais le texte de cet appareil est mis de côté dans la corbeille (restaurable), puis
    // l'écran est rechargé (l'observation fantôme disparaît).
    for (const v of (p.visites || [])) for (const l of (v.localisations || [])) {
      for (const it of (l.items || [])) {
        if (!it?.id || !_tombItems.has(it.id)) continue;
        _ghostProjects.add(p.id); // encore affichée ici alors que supprimée → recharger l'écran
        if (_rescuedItemIds.has(it.id) || !itemTextModifiedHere(it)) continue;
        _rescuedItemIds.add(it.id);
        logWarn('saveRemote.editedButDeleted', { projet: p.id, item: it.id });
        addDeletedItem({
          id: crypto.randomUUID(), titre: it.titre ?? '', suivi: it.suivi ?? 'rien', urgence: it.urgence ?? 'basse',
          commentaire: it.commentaire ?? '', commentaireAlign: it.commentaireAlign ?? 'left',
          statut: it.statut === 'brouillon' ? 'brouillon' : 'rapport', photos: [],
        }, { projectId: p.id, projectNom: p.nom ?? '', visiteId: v.id, locId: l.id, locNom: l.nom ?? '' }).catch(() => {});
      }
    }
    if (_ghostProjects.delete(p.id)) setTimeout(() => notifyTextMerged(p.id), 0);
    const allLocsFlat = (p.visites || []).flatMap(v =>
      (v.localisations || [])
        .filter(l => !(l?.id && _tombLocs.has(l.id)))
        .map(l => ({ ...l, items: (l.items || []).filter(it => !(it?.id && _tombItems.has(it.id))), _visiteId: v.id }))
    );
    // Observations ENCORE PRÉSENTES localement (toutes zones confondues). Garde anti-perte : une
    // observation DÉPLACÉE d'une zone à une autre (fusion de zones) apparaît « retirée » de sa zone
    // d'origine en base → elle ne doit JAMAIS être supprimée pour autant (incident 2026-10-12 :
    // suppression concurrente de l'upsert → « violates foreign key constraint item_photos_item_id_fkey »).
    const _localItemIds = new Set(allLocsFlat.flatMap(l => (l.items || []).map(it => it?.id).filter(Boolean)));

    const slug = `${slugify(p.nom)}_${String(p.id).slice(0, 8)}`;
    const newCoverPath = `${slug}/cover/${p.id}.webp`;

    // Migrer la photo couverture si c'est encore un base64 → Storage.
    // ⚠️ INCIDENT 2026-10-15 « j'ai pris une photo pour la page de garde, elle a disparu » :
    // le fichier était TOUJOURS écrit au même chemin (…/cover/{id}/0.webp, cache 1 an) → la
    // nouvelle photo écrasait l'ancienne en base, mais l'URL (identique) servait l'ANCIENNE image
    // depuis les caches. Désormais : un chemin PAR PHOTO (empreinte du contenu) → une nouvelle
    // photo a une nouvelle adresse, l'ancienne n'est jamais écrasée (rien n'est perdu), et la
    // même photo ré-envoyée retombe sur le même fichier (pas de doublons à chaque sauvegarde).
    let coverPhotoUrl = p.photo ?? null;
    let coverChangedHere = false; // couverture réellement choisie / migrée par CET appareil
    if (coverPhotoUrl?.startsWith('data:')) {
      coverChangedHere = true;
      const uploaded = await uploadPhotoToStorage(sb, slug, `cover/${p.id}`, `c${contentKey(coverPhotoUrl)}`, 'cover.webp', coverPhotoUrl);
      if (uploaded) coverPhotoUrl = uploaded;
    }

    // Toujours normaliser vers un chemin relatif (pas une signed URL) avant de sauvegarder en DB
    if (coverPhotoUrl && !coverPhotoUrl.startsWith('data:')) {
      const relPath = extractPhotoPath(coverPhotoUrl);
      if (relPath) coverPhotoUrl = relPath;
    }

    // Migrer ancien dossier cover_{id}/ → {slug}/cover/{id}.jpg via storage.move()
    if (coverPhotoUrl && !coverPhotoUrl.startsWith('data:')) {
      const oldPath = coverPhotoUrl;
      if (oldPath && /^cover_[^/]+\//.test(oldPath) && oldPath !== newCoverPath) {
        const { error: mvErr } = await sb.storage.from('photos').move(oldPath, newCoverPath);
        if (!mvErr) {
          await sb.from('aichantier_chantiers').update({ photo: newCoverPath }).eq('id', p.id);
          coverPhotoUrl = newCoverPath;
        }
      }
    }

    // ── Lecture des locs DB actuelles (pour détection des locs orphelines à supprimer) ──
    const dbLocsRes = await sb.from('aichantier_chantier_localisations').select('id,visite_id,plan_annotations').eq('chantier_id', p.id);
    const dbAnnotByLoc = new Map((dbLocsRes.data || []).map(l => [l.id, l.plan_annotations]));

    // Visites : base = état local (l'utilisateur fait autorité sur SES visites).
    // On fusionne en plus les visites créées par un autre utilisateur après notre chargement :
    //   - visite absente du local ET absente de _knownVisitIdsByProject → créée par quelqu'un d'autre → on la conserve
    //   - visite absente du local ET dans _knownVisitIdsByProject → supprimée par cet utilisateur → on ne la ré-injecte pas
    // (évite le bug précédent : "merger ici ramenait les visites supprimées")
    let mergedVisitesMetadata = visitesMetadata;
    const keptServerVisitIds = new Set(); // visites inchangées ici mais modifiées ailleurs (cf. syncBase)
    const visitBaseAfterSave = new Map(); // visites fusionnées champ par champ → base à retenir
    try {
      const { data: dbMeta } = await sb.from('aichantier_chantiers').select('visites,updated_at').eq('id', p.id).single();
      if (dbMeta?.visites?.length) {
        // ANTI-ÉCRASEMENT (incident 26/10) : une visite que cet appareil n'a PAS modifiée depuis
        // sa dernière synchro garde la version du serveur (conclusion, participants… écrits ailleurs).
        const srvVisitById = new Map(dbMeta.visites.filter(v => v?.id).map(v => [v.id, v]));
        mergedVisitesMetadata = visitesMetadata.map(vm => {
          const sv = srvVisitById.get(vm.id);
          const base = getBase(`v:${vm.id}`);
          const lSig = visitSig(vm);
          const sSig = sv ? visitSig(visitMeta(sv)) : null;
          const d = syncDecision(lSig, sSig, base);
          if (d === 'keepServer') { keptServerVisitIds.add(vm.id); return sv; }
          if (d !== 'conflict') return vm;
          // Modifiée ici ET ailleurs : champ par champ, ce qui a changé ici + le reste du serveur.
          const m = mergeGroups(lSig, sSig, base);
          if (!m) return vm;
          const svm = visitMeta(sv);
          const keys = Object.keys(vm).sort();
          const merged = { ...vm };
          keys.forEach((k, i) => { if (m.pick[i] === 'S') merged[k] = svm[k]; });
          if (m.clash) logWarn('saveRemote.visitConflict', { projet: p.id, visite: vm.id });
          visitBaseAfterSave.set(vm.id, nextBase(lSig, base, m.pick));
          return merged;
        });
        if (keptServerVisitIds.size) logWarn('saveRemote.visitKeptServer', { projet: p.id, n: keptServerVisitIds.size });
        const localVisitIdSet = new Set(visitesMetadata.map(v => v.id));
        const knownVisitIds   = _knownVisitIdsByProject.get(p.id);
        const dbOnlyVisits    = dbMeta.visites.filter(v =>
          !localVisitIdSet.has(v.id) && knownVisitIds != null && !knownVisitIds.has(v.id)
        );
        if (dbOnlyVisits.length > 0) mergedVisitesMetadata = [...mergedVisitesMetadata, ...dbOnlyVisits];
      }
      // ── Détection de conflit de version (audit point 1) ──────────────────────────
      // Si le remote a AVANCÉ depuis notre dernier chargement/écriture, un AUTRE appareil a
      // écrit entre-temps. On ne PEUT PAS résoudre automatiquement sans risque (horloges
      // désynchronisées entre appareils → cf. commentaire statut) et on ne veut PAS perdre
      // l'édition active de l'utilisateur. On LOGGUE donc le conflit (last-write-wins tracé)
      // au lieu de l'écraser en silence — c'est la donnée qui manquait pour diagnostiquer
      // les pertes signalées. La restauration reste possible via la boîte noire.
      const loadedAt = _loadedUpdatedAtByProject.get(p.id);
      if (loadedAt && dbMeta?.updated_at && dbMeta.updated_at > loadedAt) {
        logEvent('saveRemote.conflict', {
          projet: p.id, nom: p.nom,
          loadedAt, remoteAt: dbMeta.updated_at, localAt: p.updatedAt ?? null,
          note: 'remote avancé depuis le chargement — écrasement LWW tracé',
        });
      }
    } catch {}
    // Mettre à jour les IDs de visites connus après l'écriture (pour pouvoir supprimer une visite créée en session)
    const _knownVisitSet = _knownVisitIdsByProject.get(p.id) ?? new Set();
    mergedVisitesMetadata.forEach(v => _knownVisitSet.add(v.id));
    _knownVisitIdsByProject.set(p.id, _knownVisitSet);

    // ── Upsert chantier avec visites fusionnées ────────────────────────────────
    // ⚠️ GARDE ANTI-PERTE DE COUVERTURE : `photo` n'est PAS chargé par loadRemote (il vaut
    // null) et n'est restauré qu'à partir du cache local. Sur un appareil au cache froid,
    // p.photo était donc null → cette sauvegarde ÉCRASAIT la couverture en DB (disparition
    // sur TOUS les appareils — cas « Pavillon sous bois »). On n'inclut désormais `photo`
    // dans l'upsert QUE si on a réellement une valeur ; sinon on préserve celle en DB.
    const chantierRow = {
      id: p.id, nom: p.nom ?? '', statut: p.statut ?? 'en_cours',
      adresse: p.adresse ?? '', maitre_ouvrage: p.maitreOuvrage ?? '',
      date_visite: firstVisit?.dateVisite ?? null,
      photos_par_ligne: firstVisit?.photosParLigne ?? 2,
      participants: firstVisit?.participants ?? [], tableau_recap: firstVisit?.tableauRecap ?? [],
      visites: mergedVisitesMetadata, updated_at: now,
    };
    // ⚠️ GARDE ANTI-COUVERTURE PÉRIMÉE (incident 26/10, Rue de Cléry / Pouvelle : couverture cassée
    // sur tous les appareils) : un appareil au cache périmé renvoyait l'ANCIEN chemin de couverture
    // (fichier depuis déplacé / remplacé par la version allégée) → la fiche pointait vers un fichier
    // absent. Un vrai changement de couverture passe TOUJOURS par une nouvelle image (data:) ; un
    // simple chemin non choisi ici n'est donc écrit que si la fiche n'a AUCUNE couverture
    // (réparation d'une colonne vidée). Sinon la valeur en base est conservée (rien n'est perdu).
    if (coverPhotoUrl && !coverChangedHere) {
      const { data: emptyRow, error: emptyErr } = await sb.from('aichantier_chantiers').select('id').eq('id', p.id).is('photo', null).maybeSingle();
      if (emptyErr || !emptyRow) coverPhotoUrl = null; // couverture déjà en base (ou doute) → on n'y touche pas
    }
    if (coverPhotoUrl) chantierRow.photo = coverPhotoUrl;
    const chantierRes = await sb.from('aichantier_chantiers').upsert(chantierRow, { onConflict: 'id' });
    if (chantierRes.error) {
      // Si le projet n'existe plus en DB (FK ou 404), ne pas essayer de sauvegarder ses locs
      if (chantierRes.error.code === '23503' || chantierRes.error.code === 'PGRST116') {
        console.warn('saveRemote: projet introuvable, skip locs pour', p.id);
        continue;
      }
      errors.push(chantierRes.error); continue;
    }
    // Colonnes récentes (plan_folders + ingenieurs) — écriture DÉFENSIVE séparée : un échec
    // (migration non appliquée) n'affecte JAMAIS la sauvegarde. Si la colonne ingenieurs
    // manque, on retente avec plan_folders seul.
    try {
      const upd = await sb.from('aichantier_chantiers')
        .update({ plan_folders: p.planFolders ?? [], ingenieurs: p.ingenieurs ?? '' }).eq('id', p.id);
      if (upd.error) await sb.from('aichantier_chantiers')
        .update({ plan_folders: p.planFolders ?? [] }).eq('id', p.id);
    } catch { /* ignoré */ }

    // Notre écriture fait désormais foi : la référence de version devient `now` pour ne pas
    // détecter un faux conflit à la prochaine sauvegarde de CE même appareil.
    _loadedUpdatedAtByProject.set(p.id, now);
    // Base de synchro des visites ENVOYÉES par cet appareil (pas celles gardées du serveur : leur
    // version locale reste périmée tant que la fusion ne l'a pas remplacée).
    for (const vm of visitesMetadata) if (!keptServerVisitIds.has(vm.id)) setBase(`v:${vm.id}`, visitBaseAfterSave.get(vm.id) ?? visitSig(vm));

    const dbLocIds  = new Set((dbLocsRes.data || []).map(l => l.id));
    const currLocIds = new Set(allLocsFlat.map(l => l.id).filter(Boolean));

    // Garde de sécurité : jamais effacer si l'état local est vide. Calculée sur les zones AVANT
    // filtrage des pierres tombales → sens inchangé (un état local réellement vide), et un projet
    // dont toutes les zones ont été supprimées ailleurs ne bloque pas la synchro.
    const _rawLocCount = (p.visites || []).reduce((n, v) => n + (v.localisations || []).length, 0);
    if (_rawLocCount === 0 && dbLocIds.size > 0) {
      errors.push({ message: 'Sync interrompu : état local vide alors que la DB contient des données. Rechargez la page.', code: 'SAFETY_EMPTY' });
      continue;
    }

    // Version LOCALE (sans les annotations conservées d'ailleurs) de chaque zone envoyée → devient
    // « vue » après une écriture réussie. Les annotations conservées ne le deviennent PAS : sinon,
    // absentes du state local, elles seraient prises pour une suppression à la sauvegarde suivante.
    const savedLocalAnnot = new Map();
    // Loc rows — plan_bg/plan_data jamais envoyés dans les locs (timeout 57014).
    // planId est encodé dans plan_annotations._planId pour éviter une colonne dédiée.
    const locRows = allLocsFlat.map((l, i) => {
      // Construire l'objet plan_annotations : paths existants + _planId + _extraPlans si définis
      const extraPlansToStore = (l.extraPlans || [])
        .map(ep => ({ ...(ep.planId ? { planId: ep.planId } : {}), ...(ep.planAnnotations?.paths?.length ? { paths: ep.planAnnotations.paths } : {}), ...(ep.reportHidden ? { reportHidden: true } : {}) }))
        .filter(ep => ep.planId);
      let annotObj = null;
      const zoneDates = itemMetaToRow(l); // dates de suivi de la zone (ou null)
      if (l.planId || l.planAnnotations?.paths?.length || extraPlansToStore.length || l.planReportHidden || l.parentId || zoneDates) {
        annotObj = {};
        if (l.planId) annotObj._planId = l.planId;
        if (l.parentId) annotObj._parentId = l.parentId;
        if (zoneDates) annotObj._dates = zoneDates;
        if (l.planReportHidden) annotObj._planReportHidden = true;
        if (l.planAnnotations?.paths?.length) annotObj.paths = l.planAnnotations.paths;
        if (extraPlansToStore.length) annotObj._extraPlans = extraPlansToStore;
      }
      // Anti-écrasement : annotations ajoutées sur un AUTRE appareil (jamais vues ici) conservées.
      if (l.id && dbAnnotByLoc.has(l.id)) {
        const localObj = annotObj;
        const r = preserveUnseenLocAnnot(l.id, annotObj, dbAnnotByLoc.get(l.id));
        if (r.kept) {
          annotObj = r.obj;
          logWarn('saveRemote.annotPreserved', { projet: p.id, loc: l.id, kept: r.kept });
        }
        savedLocalAnnot.set(l.id, localObj);
      } else if (l.id) savedLocalAnnot.set(l.id, annotObj);
      return {
        id: l.id || crypto.randomUUID(), chantier_id: p.id, nom: l.nom ?? '',
        plan_annotations: annotObj ? JSON.stringify(annotObj) : null,
        sort_order: i, visite_id: l._visiteId,
      };
    });

    // Supprimer uniquement les locs que cet utilisateur connaissait au chargement ET qui ont disparu
    // de son état local (= il les a explicitement supprimées).
    // Jamais supprimer une loc inconnue au chargement (ajoutée par un autre utilisateur entre-temps).
    // Fallback : si les known IDs ne sont pas disponibles (offline au démarrage), on retombe sur
    // l'ancien garde par visite (comportement pré-fix).
    const localVisitIds = new Set((p.visites || []).map(v => v.id));
    const knownLocIds   = _knownLocIdsByProject.get(p.id);
    const removedLocIds = (dbLocsRes.data || [])
      // + nettoyage des zones SUPPRIMÉES (pierre tombale) renvoyées par un autre appareil.
      .filter(l => !currLocIds.has(l.id) && (_tombLocs.has(l.id) || (knownLocIds != null ? knownLocIds.has(l.id) : localVisitIds.has(l.visite_id))))
      .map(l => l.id);
    const locIdsToFetch  = locRows.map(l => l.id).filter(Boolean);

    // ── Parallèle : suppr locs retirées + lecture items existants ────────────
    const [, dbItemsRes] = await Promise.all([
      removedLocIds.length > 0
        ? (async () => {
            // Une zone retirée dont une observation existe ENCORE localement (déplacée ailleurs, pas
            // encore ré-enregistrée sous sa nouvelle zone) n'est PAS supprimée maintenant : la
            // suppression de zone (et la FK ON DELETE CASCADE) emporterait l'observation et ses
            // photos. Elle sera supprimée à la sauvegarde suivante, une fois l'observation déplacée.
            const r0 = await sb.from('aichantier_localisation_items').select('id,localisation_id').in('localisation_id', removedLocIds);
            if (r0?.error) { logWarn('saveRemote.deleteLocs', { projet: p.id, n: removedLocIds.length, error: r0.error.message, skipped: true }); return; }
            const blocked = new Set((r0.data || []).filter(it => _localItemIds.has(it.id)).map(it => it.localisation_id));
            const locsToDelete = removedLocIds.filter(id => !blocked.has(id));
            if (blocked.size) logWarn('saveRemote.deleteLocsDeferred', { projet: p.id, n: blocked.size });
            if (!locsToDelete.length) return;
            const r1 = await sb.from('aichantier_localisation_items').delete().in('localisation_id', locsToDelete);
            const r2 = await sb.from('aichantier_chantier_localisations').delete().in('id', locsToDelete);
            // Échec de suppression serveur : n'était jamais signalé → tracé (diagnostic des « zones qui reviennent »).
            if (r1?.error || r2?.error) logWarn('saveRemote.deleteLocs', { projet: p.id, n: locsToDelete.length, error: (r1?.error || r2?.error)?.message });
          })()
        : Promise.resolve(),
      locIdsToFetch.length > 0
        ? (async () => {
            // Contenu actuel en base (anti-écrasement, cf. syncBase). Repli sur id/zone seuls si une
            // colonne récente manque → `_withContent` faux → toutes les observations envoyées (avant).
            const cols = `id,localisation_id,sort_order,titre,suivi,urgence,commentaire,commentaire_align,statut,plan_annotations${_noItemMetaCol ? '' : ',meta'}`;
            const full = await sb.from('aichantier_localisation_items').select(cols).in('localisation_id', locIdsToFetch);
            if (!full.error) return { ...full, _withContent: true };
            return sb.from('aichantier_localisation_items').select('id,localisation_id').in('localisation_id', locIdsToFetch);
          })()
        : Promise.resolve({ data: [] }),
    ]);

    const locUpsertRes = locRows.length
      ? await sb.from('aichantier_chantier_localisations').upsert(locRows, { onConflict: 'id' })
      : { error: null };
    if (locUpsertRes.error) {
      // FK violation : le projet a été supprimé entre temps (race condition) — pas critique
      if (locUpsertRes.error.code === '23503') { console.warn('saveRemote: FK loc skip', p.id); continue; }
      errors.push(locUpsertRes.error); continue;
    }
    // Mettre à jour les IDs de locs connus (pour qu'une loc créée en session soit supprimable plus tard)
    { const _s = _knownLocIdsByProject.get(p.id) ?? new Set(); locRows.forEach(l => { if (l.id) _s.add(l.id); }); _knownLocIdsByProject.set(p.id, _s); }
    savedLocalAnnot.forEach((obj, locId) => rememberLocAnnot(locId, obj));

    // Plans (fire-and-forget) — UPSERT + DELETE ciblé (évite perte si insert échoue)
    const plansPromise = (async () => {
      // Two parallel tiny queries (id only — never select bg here, it's a large blob)
      const [dbPlansRes, dbPlansNoBgRes, dbPlansNoDataRes] = await Promise.all([
        sb.from('aichantier_chantier_plans').select('id').eq('chantier_id', p.id),
        sb.from('aichantier_chantier_plans').select('id').eq('chantier_id', p.id).is('bg', null),
        sb.from('aichantier_chantier_plans').select('id').eq('chantier_id', p.id).is('data', null),
      ]);
      // INCIDENT 10/11 (erreurs 500 / 57014 en rafale sur les plans) : si une de ces lectures
      // échoue (base surchargée), on ne sait PAS quels plans existent déjà. Avant, une lecture en
      // échec valait « aucun plan en base » → TOUS les fonds (base64 lourds) étaient renvoyés à
      // chaque sauvegarde → base encore plus chargée → nouveaux échecs (cercle vicieux). Désormais
      // on n'écrit rien sur les plans ce tour-ci ; le projet reste « à synchroniser » (sans bandeau
      // d'erreur) et sera repris au prochain cycle.
      if (dbPlansRes.error || dbPlansNoBgRes.error || dbPlansNoDataRes.error) {
        logWarn('saveRemote.planReadFailed', { projet: p.id, code: (dbPlansRes.error || dbPlansNoBgRes.error || dbPlansNoDataRes.error)?.code });
        errors.incompletePhotoProjects.add(p.id);
        return;
      }
      const dbPlanIds  = new Set((dbPlansRes.data || []).map(pl => pl.id));
      const dbPlansNoBg = new Set((dbPlansNoBgRes.data || []).map(pl => pl.id));
      const dbPlansNoData = new Set((dbPlansNoDataRes.data || []).map(pl => pl.id));
      const currPlanIds = new Set((p.planLibrary || []).map(pl => pl.id).filter(Boolean));
      const removedPlanIds = [...dbPlanIds].filter(id => !currPlanIds.has(id));
      // CRITIQUE — deux upserts séparés et HOMOGÈNES (mêmes clés sur toutes les lignes).
      // PostgREST normalise un upsert batch sur l'UNION des clés : mélanger des lignes
      // avec et sans `bg` écrase bg=NULL sur celles qui ne le portent pas → plans fantômes
      // (cartes "Plan" vides) car toute sauvegarde effaçait le bg des autres plans.
      // 1) Métadonnées de TOUS les plans, sans jamais inclure `bg` → bg jamais touché.
      const metaRows = (p.planLibrary || []).map((pl, i) => ({
        id: pl.id || crypto.randomUUID(),
        chantier_id: p.id, nom: pl.nom ?? '', sort_order: i,
      }));
      // 2) bg uniquement pour les nouveaux plans ou ceux dont le bg manque en base
      //    (réparation après timeout). Batch homogène : toutes les lignes portent bg.
      const bgRows = (p.planLibrary || [])
        .filter(pl => pl.bg != null && (!dbPlanIds.has(pl.id) || dbPlansNoBg.has(pl.id)))
        .map(pl => ({ id: pl.id, chantier_id: p.id, bg: pl.bg }));
      // Safety guard: if local plan list is empty but DB has plans, skip deletion.
      // Local can be empty because plans weren't hydrated yet (bg/data loaded lazily).
      if (metaRows.length === 0 && dbPlanIds.size > 0) return;
      // ⚠️ INCIDENT 2026-07-28 « les plans ont disparu » : la purge AUTOMATIQUE des plans lors
      // d'une sauvegarde est DÉSACTIVÉE. Un état local partiellement chargé (sauvegarde forcée
      // avant hydratation complète de la bibliothèque) pouvait supprimer en base des plans encore
      // valides → perte. Les suppressions VOLONTAIRES de l'utilisateur passent déjà par
      // deleteRemotePlan() (immédiat, ciblé). On ne supprime donc plus JAMAIS un plan via une
      // sauvegarde de fond → zéro perte possible. (removedPlanIds conservé pour diagnostic.)
      if (removedPlanIds.length) logWarn('saveRemote.planPurgeSkipped', { projet: p.id, wouldDelete: removedPlanIds.length, dbTotal: dbPlanIds.size });
      await Promise.all([
        metaRows.length       ? sb.from('aichantier_chantier_plans').upsert(metaRows, { onConflict: 'id' }).then(r => { if (r.error) errors.push(r.error); }) : Promise.resolve(),
      ]);
      // bg en second (les lignes méta existent désormais) — n'écrase aucun bg existant.
      // UN PLAN PAR REQUÊTE (incident 10/11 « Sync échoué (57014) statement timeout ») : chaque bg
      // pèse ~0,5-1 Mo ; après une restauration de plans (Corbeille) ou un gros import, TOUS les
      // fonds partaient dans une seule requête → délai de la base dépassé → échec, re-tenté à
      // chaque sauvegarde (toast permanent, aucun fond enregistré). Un par un : chaque requête
      // reste légère, et un plan en échec n'empêche plus les autres de passer.
      // Un fond refusé (500 / délai dépassé) n'est PAS renvoyé à chaque sauvegarde (toutes les
      // ~5 s, plusieurs Mo) : pause de BG_RETRY_MS pour ce plan → la base n'est plus martelée.
      // Le projet reste « à synchroniser » (sans bandeau) : le fond repartira après la pause.
      const nowTs = Date.now();
      const bgToSend = bgRows.filter(r => !(nowTs - (_bgFailAt.get(r.id) || 0) < BG_RETRY_MS));
      if (bgToSend.length < bgRows.length) errors.incompletePhotoProjects.add(p.id);
      for (const row of bgToSend) {
        const { error } = await sb.from('aichantier_chantier_plans').upsert([row], { onConflict: 'id' });
        if (error) {
          _bgFailAt.set(row.id, Date.now());
          errors.incompletePhotoProjects.add(p.id);
          logWarn('saveRemote.planBgFailed', { projet: p.id, plan: row.id, code: error.code, kb: Math.round((row.bg?.length || 0) / 1024) });
        } else _bgFailAt.delete(row.id);
      }
      // Image HD (colonne `data` = chemin Storage) : SECONDE CHANCE de persistance.
      // savePlanBgNow l'upload à l'import en fire-and-forget — s'il échoue (réseau, onglet fermé),
      // le plan restait bloqué en bg 2500px (pixelisé). Tant que `pl.hd` est en mémoire (session
      // d'import), on (ré)uploade pour les plans dont la colonne data est absente en base.
      // Batch homogène {id, data} → n'écrase ni bg ni nom (cf. gotcha PostgREST ci-dessus).
      const hdCandidates = (p.planLibrary || [])
        .filter(pl => typeof pl.hd === 'string' && pl.hd.startsWith('data:')
                   && (!dbPlanIds.has(pl.id) || dbPlansNoData.has(pl.id)));
      if (hdCandidates.length) {
        const dataRows = (await Promise.all(hdCandidates.map(async pl => {
          const path = await uploadPlanHd(sb, p.id, pl.id, pl.hd);
          return path ? { id: pl.id, data: path } : null;
        }))).filter(Boolean);
        if (dataRows.length) {
          await sb.from('aichantier_chantier_plans').upsert(dataRows, { onConflict: 'id' }).then(r => { if (r.error) errors.push(r.error); });
        }
      }
      // PDF SOURCE → Storage (chemin déterministe par base) : permet la loupe vectorielle
      // « telle que le PDF » sur tous les appareils. Un seul upload par base (dédupliqué).
      const PDF_RE = /\s*—\s*Page\s*\d+\s*$/i;
      const pdfByBase = new Map();
      for (const pl of (p.planLibrary || [])) {
        if (typeof pl.data === 'string' && pl.data.startsWith('data:application/pdf')) {
          const base = String(pl.nom || '').replace(PDF_RE, '').trim() || (pl.nom || 'doc');
          if (!pdfByBase.has(base)) pdfByBase.set(base, pl.data);
        }
      }
      for (const [base, pdf] of pdfByBase) {
        try { await uploadPlanPdf(p.id, base, pdf); } catch { /* best-effort */ }
      }
    })();

    const dbItemsByLoc = groupBy(dbItemsRes?.data || [], 'localisation_id');

    // Construire items + collecter tous les IDs supprimés en une passe
    const allItems = [];
    const itemRecords = [];
    const itemsWithLocalPhotos = new Set();
    const allRemovedItemIds = [];
    const unloadedItemIds = [];

    for (let li = 0; li < allLocsFlat.length; li++) {
      const l = allLocsFlat[li];
      const locId = locRows[li]?.id;
      if (!locId) continue;

      const dbLocItemIds  = new Set((dbItemsByLoc[locId] || []).map(i => i.id));
      const currItemIds   = new Set((l.items || []).map(i => i.id).filter(Boolean));
      const knownItemIds  = _knownItemIdsByProject.get(p.id);
      // Ne supprimer que les items connus au chargement (et plus en local = supprimés par l'utilisateur).
      // Les items inconnus au chargement ont été ajoutés par un autre utilisateur → ne pas les supprimer.
      // + nettoyage des observations SUPPRIMÉES (pierre tombale) renvoyées par un autre appareil.
      const removedItemIds = [...dbLocItemIds].filter(id => !currItemIds.has(id) && !_localItemIds.has(id) && (_tombItems.has(id) || (knownItemIds != null ? knownItemIds.has(id) : true)));
      allRemovedItemIds.push(...removedItemIds);

      for (let ii = 0; ii < (l.items || []).length; ii++) {
        const item = l.items[ii];
        const itemId = item.id || crypto.randomUUID();
        allItems.push({
          id: itemId, localisation_id: locId,
          titre: item.titre ?? '', suivi: item.suivi ?? 'rien',
          urgence: item.urgence ?? 'basse', commentaire: item.commentaire ?? '',
          commentaire_align: item.commentaireAlign ?? 'left',
          statut: item.statut === 'brouillon' ? 'brouillon' : 'rapport',
          ...(_noItemMetaCol ? {} : { meta: itemMetaToRow(item) }), // dates de suivi
          plan_annotations: (() => {
            const ann = item.planAnnotations ? { ...slimAnnot(item.planAnnotations) } : {};
            // Plans bibliothèque de l'item encodés dans _plans (même colonne, pas de colonne dédiée)
            if (item.plans?.length) {
              const slimPlans = item.plans
                .filter(pl => pl.planId)
                .map(pl => ({
                  id: pl.id,
                  planId: pl.planId,
                  ...(pl.planAnnotations?.paths?.length ? { paths: pl.planAnnotations.paths } : {}),
                }));
              if (slimPlans.length) ann._plans = slimPlans;
            }
            return Object.keys(ann).length ? JSON.stringify(ann) : null;
          })(),
          sort_order: ii,
        });
        const hasLocal = (item.photos || []).some(ph => ph.data || ph.storage_url);
        if (item._photosHydrated || hasLocal) itemsWithLocalPhotos.add(itemId);
        else if (item.id) unloadedItemIds.push(item.id);
        itemRecords.push({ itemId, item });
      }
    }

    // ── ANTI-ÉCRASEMENT DU TEXTE (incident 26/10 « le texte est revenu à celui de l'ancienne
    // visite », cf. syncBase.js) : n'envoyer QUE les observations modifiées sur CET appareil.
    // Une observation inchangée ici mais modifiée ailleurs garde la version du serveur. Seule sa
    // position (zone / ordre), si elle a changé ici, est mise à jour — sans toucher à son texte.
    const srvItemById = dbItemsRes?._withContent ? new Map((dbItemsRes.data || []).map(r => [r.id, r])) : null;
    const locOfRow = new Map(allLocsFlat.map((l, i) => [locRows[i]?.id, l]));
    const itemsToSend = [];
    const sentItemSigs = [];
    const posUpdates = [];
    let keptServerItems = 0;
    const textMergedProjects = new Set();
    for (const row of allItems) {
      const srv = srvItemById?.get(row.id);
      const lSig = itemRowSig(row);
      const sSig = srv ? itemRowSig(srv) : null;
      const base = getBase(`i:${row.id}`);
      const d = srv ? syncDecision(lSig, sSig, base) : 'send';
      if (d === 'send') { itemsToSend.push(row); sentItemSigs.push([row.id, lSig]); continue; }
      if (d === 'conflict') {
        // Modifiée ici ET ailleurs : champ par champ (ex. titre changé ici, commentaire au PC → les
        // deux sont gardés). Seul un même champ modifié des deux côtés fait gagner la version locale.
        const m = mergeGroups(lSig, sSig, base);
        const merged = { ...row };
        if (m) ITEM_GROUPS.forEach((cols, gi) => {
          if (m.pick[gi] !== 'S') return;
          for (const c of cols) {
            if (c === 'meta' && !('meta' in row)) continue;
            merged[c] = c === 'titre' || c === 'commentaire' ? (srv[c] ?? '')
              : c === 'suivi' ? (srv.suivi ?? 'rien') : c === 'urgence' ? (srv.urgence ?? 'basse')
              : c === 'commentaire_align' ? (srv.commentaire_align ?? 'left')
              : c === 'statut' ? (srv.statut === 'brouillon' ? 'brouillon' : 'rapport')
              : (srv[c] ?? null);
          }
        });
        // Même texte modifié des deux côtés : fusion à trois à partir du texte de départ retrouvé
        // dans l'historique serveur (cf. resolveTextClash). Échec → comportement d'avant ci-dessous.
        let textMerged = false;
        if (m && m.clash) {
          try {
            const { data: hist } = await sb.from('aichantier_history').select('old_row')
              .eq('table_name', 'aichantier_localisation_items').eq('row_id', String(row.id)).eq('op', 'UPDATE')
              .order('changed_at', { ascending: false }).limit(50);
            const r = resolveTextClash({ row, srv, localSig: lSig, serverSig: sSig, base, pastRows: (hist || []).map(h => h.old_row), merge: merge3 });
            if (!r.unresolved && Object.keys(r.texts).length) {
              Object.assign(merged, r.texts);
              textMerged = true;
              logWarn('saveRemote.itemTextMerged', { projet: p.id, item: row.id });
            }
          } catch { /* historique indisponible → comportement d'avant */ }
        }
        // Base = version LOCALE des groupes envoyés (nextBase) : après une fusion, le serveur porte
        // le texte fusionné ≠ local → le rechargement (notifyTextMerged) le reprend dans l'écran.
        itemsToSend.push(merged); sentItemSigs.push([row.id, m ? nextBase(lSig, base, m.pick) : lSig]);
        if (textMerged) { textMergedProjects.add(p.id); continue; }
        if (!m || m.clash) {
          // Modifiée ici ET ailleurs : la version locale (édition en cours) part, l'autre est
          // copiée dans la corbeille de récupération de cet appareil (restaurable à côté).
          const l = locOfRow.get(row.localisation_id);
          logWarn('saveRemote.itemConflict', { projet: p.id, item: row.id });
          addDeletedItem({
            id: crypto.randomUUID(), titre: srv.titre ?? '', suivi: srv.suivi ?? 'rien', urgence: srv.urgence ?? 'basse',
            commentaire: srv.commentaire ?? '', commentaireAlign: srv.commentaire_align ?? 'left',
            statut: srv.statut === 'brouillon' ? 'brouillon' : 'rapport', photos: [],
          }, { projectId: p.id, projectNom: p.nom ?? '', visiteId: l?._visiteId ?? null, locId: row.localisation_id, locNom: l?.nom ?? '' }).catch(() => {});
        }
        continue;
      }
      if (d === 'same') setBase(`i:${row.id}`, lSig); else keptServerItems++;
      if (srv.localisation_id !== row.localisation_id || (srv.sort_order ?? 0) !== row.sort_order) {
        posUpdates.push({ id: row.id, localisation_id: row.localisation_id, sort_order: row.sort_order });
      }
    }
    if (keptServerItems) logWarn('saveRemote.itemKeptServer', { projet: p.id, n: keptServerItems });
    // L'écran de cet appareil affiche encore SA version : on le recharge (après l'envoi) pour qu'il
    // montre le texte fusionné — sinon une nouvelle frappe renverrait l'ancien texte local.
    if (textMergedProjects.size) setTimeout(() => textMergedProjects.forEach(notifyTextMerged), 0);

    // Sauvegarde lancée HORS LIGNE puis débloquée par le retour du réseau (requêtes en attente) :
    // les suppressions faites ailleurs entre-temps n'ont pas pu être relues au début → on les relit
    // ICI, juste avant l'envoi, et une observation supprimée ailleurs n'est pas renvoyée (sinon elle
    // RESSUSCITAIT sur tous les appareils — diag 30/11). Son texte modifié ici part en corbeille.
    const droppedNow = new Set();
    if (_tombsStale && !_offline() && itemsToSend.length) {
      const r = await syncTombstones().catch(() => null);
      if (r) {
        _tombsStale = false;
        const fresh = getDeletedIds('item');
        const itemById = new Map(itemRecords.map(x => [x.itemId, x.item]));
        for (const row of itemsToSend) {
          if (!fresh.has(row.id)) continue;
          droppedNow.add(row.id);
          const it = itemById.get(row.id);
          const l = locOfRow.get(row.localisation_id);
          if (it && !_rescuedItemIds.has(row.id) && itemTextModifiedHere(it)) {
            _rescuedItemIds.add(row.id);
            logWarn('saveRemote.editedButDeleted', { projet: p.id, item: row.id });
            addDeletedItem({
              id: crypto.randomUUID(), titre: it.titre ?? '', suivi: it.suivi ?? 'rien', urgence: it.urgence ?? 'basse',
              commentaire: it.commentaire ?? '', commentaireAlign: it.commentaireAlign ?? 'left',
              statut: it.statut === 'brouillon' ? 'brouillon' : 'rapport', photos: [],
            }, { projectId: p.id, projectNom: p.nom ?? '', visiteId: l?._visiteId ?? null, locId: row.localisation_id, locNom: l?.nom ?? '' }).catch(() => {});
          }
        }
        if (droppedNow.size) {
          for (let i = itemsToSend.length - 1; i >= 0; i--) if (droppedNow.has(itemsToSend[i].id)) { itemsToSend.splice(i, 1); sentItemSigs.splice(i, 1); }
          setTimeout(() => notifyTextMerged(p.id), 0);
        }
      }
    }

    // ── Parallèle : suppr items retirés (batch) + upsert items + prefetch photos
    const deleteRemovedItemsPromise = allRemovedItemIds.length > 0
      ? (async () => {
          const r1 = await sb.from('aichantier_item_photos').delete().in('item_id', allRemovedItemIds);
          const r2 = await sb.from('aichantier_localisation_items').delete().in('id', allRemovedItemIds);
          if (r1?.error || r2?.error) logWarn('saveRemote.deleteItems', { projet: p.id, n: allRemovedItemIds.length, error: (r1?.error || r2?.error)?.message });
        })()
      : Promise.resolve();

    const [, upsertItemsRes, photosRes] = await Promise.all([
      deleteRemovedItemsPromise,
      itemsToSend.length > 0
        ? sb.from('aichantier_localisation_items').upsert(itemsToSend, { onConflict: 'id' })
        : Promise.resolve({ error: null }),
      unloadedItemIds.length > 0
        ? sb.from('aichantier_item_photos').select('id,item_id,name,storage_url,sort_order')
            .in('item_id', unloadedItemIds).order('sort_order')
        : Promise.resolve({ data: [] }),
    ]);
    // statut / commentaire_align : si une colonne n'existe pas encore (migration non appliquée),
    // on rejoue l'upsert SANS `statut`, puis sans `commentaire_align` → la sauvegarde n'échoue
    // jamais (zéro perte de données).
    const isAlignColErr = (e) => e?.code === '42703' || e?.code === 'PGRST204' || /commentaire_align|statut|meta|schema cache/i.test(e?.message || '');
    if (upsertItemsRes?.error && isAlignColErr(upsertItemsRes.error) && itemsToSend.length > 0) {
      // 1er repli : sans `meta` (dates de suivi, migration 20261020 pas encore appliquée).
      let stripped = itemsToSend.map(({ meta, ...row }) => row); // eslint-disable-line no-unused-vars
      let retry = await sb.from('aichantier_localisation_items').upsert(stripped, { onConflict: 'id' });
      if (!retry.error) _noItemMetaCol = true;
      if (retry.error && isAlignColErr(retry.error)) {
        stripped = stripped.map(({ statut, ...row }) => row); // eslint-disable-line no-unused-vars
        retry = await sb.from('aichantier_localisation_items').upsert(stripped, { onConflict: 'id' });
      }
      if (retry.error && isAlignColErr(retry.error)) {
        stripped = stripped.map(({ commentaire_align, ...row }) => row); // eslint-disable-line no-unused-vars
        retry = await sb.from('aichantier_localisation_items').upsert(stripped, { onConflict: 'id' });
      }
      upsertItemsRes.error = retry.error ?? null;
    }
    if (upsertItemsRes?.error) errors.push(upsertItemsRes.error);
    else sentItemSigs.forEach(([id, sig]) => setBase(`i:${id}`, sig));
    // Position seule (réordonnée / déplacée ici) des observations dont le texte n'est pas renvoyé.
    if (!upsertItemsRes?.error && posUpdates.length) {
      const posRes = await Promise.all(posUpdates.map(u => sb.from('aichantier_localisation_items')
        .update({ localisation_id: u.localisation_id, sort_order: u.sort_order }).eq('id', u.id)));
      const posErr = posRes.find(r => r?.error)?.error;
      if (posErr) errors.push(posErr);
    }
    // Mettre à jour les IDs d'items connus (pour qu'un item créé en session soit supprimable plus tard)
    if (!upsertItemsRes?.error) {
      const _si = _knownItemIdsByProject.get(p.id) ?? new Set();
      allItems.forEach(it => { if (it.id) _si.add(it.id); });
      _knownItemIdsByProject.set(p.id, _si);
    }

    const fetchedPhotosByItem = groupBy(photosRes?.data || [], 'item_id');

    // Photos : UPSERT par ID stable puis delete-orphans (jamais de perte si l'upsert échoue)
    const allPhotoRows = [];
    const incompleteItems = new Set(); // items dont une photo n'a pas pu être traitée → pas de purge
    for (const { itemId, item } of itemRecords) {
      if (!itemsWithLocalPhotos.has(itemId)) continue;
      const { rows, incomplete } = await processPhotosForItem(sb, item, itemId, fetchedPhotosByItem, slug);
      allPhotoRows.push(...rows);
      if (incomplete) incompleteItems.add(itemId);
    }
    if (incompleteItems.size) errors.incompletePhotoProjects.add(p.id);
    // DOUBLONS D'ID dans le lot (incident 23/11, A743 : « ON CONFLICT DO UPDATE command cannot affect
    // row a second time », code 21000, à chaque sauvegarde) : une même photo (même id stable) présente
    // DEUX fois dans l'état local (même observation ou deux observations) → Postgres refuse TOUT le
    // lot. On n'envoie qu'UNE ligne par id (la première). `allPhotoRows` (toutes les références) reste
    // utilisé pour la purge plus bas → une photo référencée par une observation n'y est jamais purgée.
    const photoRowsToSend = [];
    {
      const firstItemById = new Map();
      const dups = [];
      for (const row of allPhotoRows) {
        if (droppedNow.has(row.item_id)) continue; // observation supprimée ailleurs (ci-dessus)
        if (firstItemById.has(row.id)) { dups.push({ id: row.id, a: firstItemById.get(row.id), b: row.item_id }); continue; }
        firstItemById.set(row.id, row.item_id);
        photoRowsToSend.push(row);
      }
      if (dups.length) logWarn('saveRemote.photoDupIds', { projet: p.id, n: dups.length, sample: dups.slice(0, 5) });
    }
    const isAnnotColErr = (e) => e?.code === '42703' || e?.code === 'PGRST204' || e?.message?.includes('annotated_storage_url') || e?.message?.includes('schema cache');
    let photoUpsertOk = false;
    if (photoRowsToSend.length > 0) {
      const { error } = await sb.from('aichantier_item_photos').upsert(photoRowsToSend, { onConflict: 'id' });
      if (isAnnotColErr(error)) {
        const stripped = photoRowsToSend.map(({ annotations, annotated_storage_url, ...row }) => row); // eslint-disable-line no-unused-vars
        const { error: e2 } = await sb.from('aichantier_item_photos').upsert(stripped, { onConflict: 'id' });
        if (e2) errors.push(e2); else photoUpsertOk = true;
      } else if (error) {
        // Une seule ligne en défaut (ex. doublon item + fichier) faisait échouer TOUT le lot →
        // aucune photo du projet n'était plus reliée, à chaque sauvegarde. Repli observation par
        // observation : les autres passent ; l'erreur reste remontée (pas de purge, re-tentative).
        errors.push(error);
        logWarn('saveRemote.photoBatchFailed', { projet: p.id, rows: photoRowsToSend.length, code: error.code, msg: error.message });
        const byItem = groupBy(photoRowsToSend, 'item_id');
        for (const rowsOfItem of Object.values(byItem)) {
          const { error: e3 } = await sb.from('aichantier_item_photos').upsert(rowsOfItem, { onConflict: 'id' });
          if (e3) incompleteItems.add(rowsOfItem[0].item_id);
        }
      }
      else { photoUpsertOk = true; }
    } else { photoUpsertOk = true; }

    // Purge des photos orphelines — UNIQUEMENT si l'upsert a réussi, et de façon CONSERVATRICE :
    // on ne supprime QUE les photos connues au chargement (_knownPhotoIdsByItem) que l'utilisateur
    // a depuis retirées. Une photo ajoutée en parallèle par un AUTRE appareil (absente de
    // l'ensemble connu) n'est JAMAIS supprimée → fini la perte de lignes photos en édition
    // concurrente PC + téléphone. Les items dont une photo a échoué sont entièrement épargnés.
    if (photoUpsertOk) {
      const keptIdsByItem = new Map();
      for (const row of allPhotoRows) {
        if (!keptIdsByItem.has(row.item_id)) keptIdsByItem.set(row.item_id, new Set());
        keptIdsByItem.get(row.item_id).add(row.id);
      }
      await Promise.all([...itemsWithLocalPhotos].map(itemId => {
        if (incompleteItems.has(itemId)) return Promise.resolve(); // échec transitoire → on ne supprime rien
        const known = _knownPhotoIdsByItem.get(itemId);
        if (!known) return Promise.resolve(); // état chargé inconnu → on ne supprime rien (prudence)
        const keptSet = keptIdsByItem.get(itemId) ?? new Set();
        // À supprimer = photos connues au chargement que l'utilisateur a retirées (plus dans kept).
        const toDelete = [...known].filter(id => !keptSet.has(id) && typeof id === 'string' && /^[\w-]+$/.test(id));
        // DIAGNOSTIC (retour Thomas : « au reload, des photos disparaissent ») — on trace toute
        // suppression de photo avec son contexte. Permet de repérer en prod une purge anormale
        // (ex : item marqué comme ayant des photos locales alors que l'état était vide/non hydraté).
        if (toDelete.length > 0) {
          logWarn('saveRemote.photoPurge', {
            itemId, known: known.size, kept: keptSet.size, deleting: toDelete.length,
          });
        }
        const p = toDelete.length
          ? sb.from('aichantier_item_photos').delete().eq('item_id', itemId).in('id', toDelete)
          : Promise.resolve();
        // L'état connu de référence devient l'état sauvegardé (les ajouts concurrents seront
        // découverts au prochain chargement) → cohérence pour les sauvegardes suivantes.
        _knownPhotoIdsByItem.set(itemId, new Set(keptSet));
        return p;
      }));
    }

    await plansPromise;
  }

  flushBase();
  if (errors.length > 0) {
    const summary = errors.map(e => ({ msg: e.message, code: e.code, details: e.details, hint: e.hint }));
    console.warn('saveRemote errors:', summary);
    logWarn('saveRemote.errors', { count: errors.length, errors: summary });
  }
  return errors;
}

// --- API publique (inchangée) ---

// Persistance des IDs remote connus à travers les sessions navigateur.
// Permet à mergeWithLocal() de distinguer :
//   - localOnly + dans persistedIds → projet supprimé ailleurs → drop local
// IDs supprimés localement — persistés pour survivre aux rechargements de page.
// Empêche mergeWithLocal de restaurer un projet supprimé si la suppression Supabase est encore en cours.
const PERSISTED_DELETED_IDS_KEY = '_chantierai_deleted_ids_v1';

export function getPersistedDeletedIds() {
  try {
    const raw = localStorage.getItem(PERSISTED_DELETED_IDS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr) : new Set();
  } catch { return new Set(); }
}

export function addPersistedDeletedId(id) {
  try {
    const ids = getPersistedDeletedIds();
    ids.add(id);
    localStorage.setItem(PERSISTED_DELETED_IDS_KEY, JSON.stringify([...ids]));
  } catch {}
}

// Exporté : lève le tombstone d'un projet quand l'utilisateur le RESTAURE explicitement
// (undo d'une suppression, restauration boîte noire) → il pourra de nouveau être chargé/sauvé.
export function removePersistedDeletedId(id) {
  try {
    const ids = getPersistedDeletedIds();
    ids.delete(id);
    localStorage.setItem(PERSISTED_DELETED_IDS_KEY, JSON.stringify([...ids]));
  } catch {}
}

// ── Pierres tombales d'OBSERVATIONS (items) — anti-résurrection ──────────────────
// Implémentées dans tombstones.js (mémo LOCAL + partage SERVEUR entre appareils). Ces fonctions
// gardent l'API d'origine (même clé localStorage `_chantierai_deleted_items_v1`) pour ne rien
// casser chez les appelants existants.
export function getPersistedDeletedItemIds() { return getDeletedIds('item'); }
export function addPersistedDeletedItemId(id) { addTombstone('item', id); }
export function removePersistedDeletedItemId(id) { liftTombstone(id); }

// ── File de SUPPRESSIONS EN ATTENTE (rejeu à la reconnexion) ─────────────────────
// Une suppression de projet faite HORS LIGNE échoue côté serveur (deleteRemoteProjet)
// et n'était jamais retentée → le projet réapparaissait sur les autres appareils (ligne
// serveur jamais supprimée, tombstone serveur jamais posé). On mémorise donc l'id ici
// jusqu'à ce que le serveur CONFIRME la suppression ; replayPendingDeletes() rejoue au
// retour du réseau. Distinct des tombstones (durables, jamais retirés) : cette file est
// une file de RETRY, vidée dès confirmation serveur.
const PENDING_DELETES_KEY = '_chantierai_pending_deletes_v1';

export function getPendingDeletes() {
  try {
    const raw = localStorage.getItem(PENDING_DELETES_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr) : new Set();
  } catch { return new Set(); }
}
function addPendingDelete(id) {
  try { const s = getPendingDeletes(); s.add(id); localStorage.setItem(PENDING_DELETES_KEY, JSON.stringify([...s])); } catch {}
}
function removePendingDelete(id) {
  try { const s = getPendingDeletes(); s.delete(id); localStorage.setItem(PENDING_DELETES_KEY, JSON.stringify([...s])); } catch {}
}

// Rejoue les suppressions serveur en attente (retour réseau / démarrage en ligne). Chaque
// deleteRemoteProjet retire l'id de la file si le serveur confirme (ligne supprimée ou déjà
// absente) ; sinon il y reste pour la prochaine tentative. Best-effort, ne rejette jamais.
export async function replayPendingDeletes() {
  const pending = getPendingDeletes();
  if (!pending.size) return;
  for (const id of pending) {
    try { await deleteRemoteProjet(id); } catch { /* réseau KO → reste en file */ }
  }
}

// IDs des projets avec des modifications locales NON synchronisées vers Supabase.
// Persistés pour survivre à un rechargement/fermeture : sans ça, dirtyIds repart vide
// au démarrage et mergeWithLocal peut écraser le travail local non sauvé avec le remote
// (cause de l'incident "travail PC disparu à la réouverture").
const PERSISTED_DIRTY_IDS_KEY = '_chantierai_dirty_ids_v1';

export function getPersistedDirtyIds() {
  try {
    const raw = localStorage.getItem(PERSISTED_DIRTY_IDS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr) : new Set();
  } catch { return new Set(); }
}

export function setPersistedDirtyIds(ids) {
  try {
    localStorage.setItem(PERSISTED_DIRTY_IDS_KEY, JSON.stringify([...(ids || [])]));
  } catch {}
}

//   - localOnly + jamais dans persistedIds → vraiment unsynced → push back
// Sans ça, un appareil offline ré-pousse les projets supprimés ailleurs.
const PERSISTED_REMOTE_IDS_KEY = '_chantierai_remote_ids_v1';

export function getPersistedRemoteIds() {
  try {
    const raw = localStorage.getItem(PERSISTED_REMOTE_IDS_KEY);
    if (!raw) return null;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr) : null;
  } catch { return null; }
}

function writePersistedRemoteIds(ids) {
  try {
    localStorage.setItem(PERSISTED_REMOTE_IDS_KEY, JSON.stringify([...ids]));
  } catch {}
}

// ÉDITION À PLUSIEURS (incident 26/10, Amaury + Malo sur la même visite → observations et photos
// disparues) : loadRemote marque « connues » TOUTES les zones/observations du serveur, y compris
// celles qu'un collègue vient d'ajouter. Si la fusion garde ensuite la version LOCALE (modifs en
// attente, ou horloge locale en avance), ces ajouts n'entrent pas dans l'état de cet appareil →
// à la sauvegarde suivante, « connue mais absente » était lu comme « supprimée par l'utilisateur »
// → suppression en base (observation + photos, ou zone entière).
// Après CHAQUE fusion, on ne garde donc comme « connues » que les zones/observations réellement
// présentes dans l'état de cet appareil. Purement soustractif : ne peut qu'empêcher une
// suppression, jamais en provoquer. Les suppressions volontaires passent par les pierres
// tombales (inchangées) ; une suppression faite plus tard dans la session reste détectée (l'élément
// était bien présent au moment de la fusion).
export function restrictKnownToState(projets) {
  for (const p of (projets || [])) {
    if (!p?.id) continue;
    const locs = (p.visites || []).flatMap(v => v.localisations || []);
    const locIds = new Set(locs.map(l => l?.id).filter(Boolean));
    const itemIds = new Set(locs.flatMap(l => [...(l?.items || []), ...((l?.sections || []).flatMap(s => s.items || []))]).map(i => i?.id).filter(Boolean));
    let droppedLocs = 0, droppedItems = 0;
    const kl = _knownLocIdsByProject.get(p.id);
    if (kl) for (const id of [...kl]) if (!locIds.has(id)) { kl.delete(id); droppedLocs++; }
    const ki = _knownItemIdsByProject.get(p.id);
    if (ki) for (const id of [...ki]) if (!itemIds.has(id)) { ki.delete(id); droppedItems++; }
    // Trace : ces éléments auraient été SUPPRIMÉS à la prochaine sauvegarde avant ce correctif.
    if (droppedLocs || droppedItems) logWarn('load.knownRestricted', { projet: p.id, nom: p.nom, droppedLocs, droppedItems });
  }
}

// Efface le cache local des projets — appelé à la déconnexion pour éviter qu'un autre
// utilisateur sur le même appareil ne voie (ou ne re-uploade) les données du précédent.
export function clearLocalData() {
  try {
    if (_hasLS) {
      localStorage.removeItem(SK);
      localStorage.removeItem(PERSISTED_REMOTE_IDS_KEY);
      localStorage.removeItem(PERSISTED_DELETED_IDS_KEY);
      TOMBSTONE_KEYS.forEach(k => localStorage.removeItem(k)); // pierres tombales zones/observations + files
      localStorage.removeItem(PERSISTED_DIRTY_IDS_KEY);
    }
    delete _mem[SK];
    clearSnapshots(); // purge la boîte noire (évite de proposer les données d'un autre utilisateur)
    clearBase(); // base de synchro (anti-écrasement) de l'utilisateur précédent
  } catch {}
  _lastRemoteIds = null;
  _knownVisitIdsByProject = new Map();
  _knownLocIdsByProject   = new Map();
  _knownItemIdsByProject  = new Map();
  _loadedUpdatedAtByProject = new Map();
  _seenLocAnnot = new Map();
}

// Récupère uniquement id + updated_at depuis Supabase — poll léger pour détecter les MàJ distantes
export async function fetchRemoteTimestamps() {
  const sb = await getSupabase();
  if (!sb) return [];
  const { data, error } = await sb.from('aichantier_chantiers').select('id,updated_at');
  if (error || !data) return [];
  return data; // [{ id, updated_at }]
}

// Charge uniquement depuis le cache local (sans réseau ni blobs)
// Utilisé pour l'affichage instantané des cartes projet au démarrage
export async function loadLocalData() {
  // 1) Source rapide et normale : cache localStorage (chantierai_v12). PRÉSENT (même une
  // liste VIDE) = source de vérité : on respecte son contenu EXACT. Crucial : un utilisateur
  // qui a supprimé tous ses projets a un cache « [] » légitime — il ne faut SURTOUT PAS
  // ressusciter d'anciens projets via le snapshot dans ce cas. Le repli ne s'active donc que
  // si le cache est ABSENT (évincé) ou CORROMPU, jamais s'il est simplement vide.
  try {
    const raw = _hasLS ? localStorage.getItem(SK) : (_mem[SK] ?? null);
    if (raw != null) {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch { /* raw corrompu (parse KO) → on tente le repli durable ci-dessous */ }

  // 2) REPLI DURABLE (double copie) : cache localStorage ABSENT (évincé — quota iOS ~5 Mo
  // dépassé, stockage nettoyé par le navigateur) ou corrompu. On récupère le dernier snapshot
  // de la « boîte noire » IndexedDB (quota en Go), qui contient TOUT le texte/structure des
  // projets (blobs exclus). L'app s'ouvre donc hors ligne même si localStorage a disparu ;
  // les photos/plans sont ré-hydratés ensuite (cache offline IndexedDB / Supabase au retour
  // du réseau). 100 % additif : si aucun snapshot, on renvoie []. La boîte noire est purgée
  // à la déconnexion (clearLocalData → clearSnapshots) → aucune fuite entre utilisateurs.
  try {
    const snap = await getLatestSnapshot();
    if (snap?.data && Array.isArray(snap.data) && snap.data.length) {
      try { logWarn('loadLocalData_snapshotFallback', { count: snap.data.length, savedAt: snap.savedAt }); } catch {}
      return snap.data;
    }
  } catch { /* pas de snapshot → tableau vide */ }

  return [];
}

// UN projet depuis le serveur (texte + structure, sans blobs) — mise à jour en direct quand un
// collègue enregistre. Même format que loadData ; null si introuvable / erreur réseau.
export async function loadRemoteProject(projectId) {
  if (!projectId) return null;
  try { return (await loadRemote(projectId))[0] ?? null; } catch { return null; }
}

export async function loadData() {
  try {
    const ps = await loadRemote();
    // Mémoriser les IDs Supabase pour que saveRemote() sache quoi supprimer
    _lastRemoteIds = new Set(ps.map(p => p.id));
    // Persister AUSSI ces IDs pour que la prochaine session sache ce qui était sur remote.
    // Critique pour le scénario multi-device : un projet supprimé sur PC ne doit pas
    // être ré-uploadé par le tel qui chargerait son cache stale.
    writePersistedRemoteIds(_lastRemoteIds);
    // Base de synchro : on oublie ce qui n'existe plus en base, puis on persiste.
    const syncKeys = new Set();
    for (const p of ps) for (const v of (p.visites || [])) {
      syncKeys.add(`v:${v.id}`);
      for (const l of (v.localisations || [])) for (const it of (l.items || [])) syncKeys.add(`i:${it.id}`);
    }
    pruneBase(syncKeys);
    flushBase();
    pruneHistoryDaily(); // historique serveur : amincissement quotidien (fire-and-forget)
    // NE PAS mettre à jour le cache local ici : seul saveData() écrit dans
    // localStorage. Cela évite que loadData() n'écrase des modifications
    // locales non encore synchronisées (race condition beforeunload vs microtask).
    return ps;
  } catch (e) {
    console.warn('Supabase load error:', e);
    // Fallback sur le cache local (version allégée, sans blobs)
    try {
      const raw = await stor.get(SK);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached.length) return cached; // Cache disponible — pas d'erreur affichée
      }
    } catch {}
    // Ni Supabase ni cache — on propage l'erreur pour que l'UI puisse réagir
    throw e;
  }
}

// Mise à jour du cache local UNIQUEMENT (sans écriture Supabase).
// Utilisé quand on accepte des données fraîches de Supabase sans modification utilisateur.
export function saveLocalCache(ps) {
  persistPlanBgsToIdb(ps); // fonds de plans → IndexedDB AVANT de les retirer du cache
  const write = (obj) => {
    const s = JSON.stringify(obj);
    if (_hasLS) localStorage.setItem(SK, s);
    _mem[SK] = s;
  };
  try {
    write(toSlim(ps));
  } catch (e) {
    // QUOTA DÉPASSÉ (iOS Safari ~5 Mo, beaucoup de photos fraîches en base64). AVANT : le cache
    // n'était PAS écrit → au redémarrage on repartait de l'ancien état → PERTE des photos (et de
    // TOUT le reste du projet). MAINTENANT : on réessaie sans AUCUN octet photo — les octets sont
    // saufs dans la file d'upload IndexedDB (→ Supabase Storage), et on garde les RÉFÉRENCES
    // (_id/_uploadId/chemin) qui permettent de tout reconstruire au chargement.
    try {
      write(toSlim(ps, true));
      try { logWarn('saveLocalCache_quota', { msg: 'quota dépassé → cache sauvé SANS octets photo (références conservées)', err: String(e?.name || e) }); } catch { /* log optionnel */ }
    } catch { /* même le squelette sans photos ne passe pas : rien de mieux à faire ici */ }
  }
}

// Sauvegarde immédiate du bg d'un plan en DB — appelée dès l'import ou la réparation,
// sans attendre le cycle de sauvegarde différée (2 s). Prévient la perte si rechargement rapide.
export async function savePlanBgNow(chantierId, plans) {
  if (!chantierId || !plans?.length) return;
  try {
    const sb = await getSupabase();
    const rows = await Promise.all(plans
      .filter(pl => pl.id && pl.bg)
      .map(async (pl, i) => {
        const row = { id: pl.id, chantier_id: chantierId, nom: pl.nom ?? '', bg: pl.bg, sort_order: i };
        // Image HD → Supabase Storage (bucket photos), chemin stocké dans la colonne `data`
        if (typeof pl.hd === 'string' && pl.hd.startsWith('data:')) {
          const path = await uploadPlanHd(sb, chantierId, pl.id, pl.hd);
          if (path) row.data = path;
        }
        return row;
      }));
    // PDF source → Storage dès l'import (une fois par base) : la loupe vectorielle est
    // disponible immédiatement sur tous les appareils, sans attendre la sauvegarde différée.
    const PDF_RE = /\s*—\s*Page\s*\d+\s*$/i;
    const pdfByBase = new Map();
    for (const pl of plans) {
      if (typeof pl.data === 'string' && pl.data.startsWith('data:application/pdf')) {
        const base = String(pl.nom || '').replace(PDF_RE, '').trim() || (pl.nom || 'doc');
        if (!pdfByBase.has(base)) pdfByBase.set(base, pl.data);
      }
    }
    for (const [base, pdf] of pdfByBase) { try { await uploadPlanPdf(chantierId, base, pdf); } catch { /* best-effort */ } }
    if (!rows.length) return;
    await sb.from('aichantier_chantier_plans').upsert(rows, { onConflict: 'id' });
  } catch (e) { console.warn('savePlanBgNow:', e); }
}

// Envoi IMMÉDIAT de l'image HD (6500 px) d'UNE page dès qu'elle est rendue — sans attendre
// la sauvegarde différée qui pouvait être interrompue (session fermée) → laissait le plan
// flou sur les autres appareils (retour Thomas). Uploade la HD dans Storage + écrit le
// chemin dans la colonne `data` du plan. Best-effort, ne rejette jamais.
export async function savePlanHdNow(chantierId, planId, hdDataUrl) {
  if (!chantierId || !planId || typeof hdDataUrl !== 'string' || !hdDataUrl.startsWith('data:')) return;
  try {
    const sb = await getSupabase();
    const path = await uploadPlanHd(sb, chantierId, planId, hdDataUrl);
    if (path) await sb.from('aichantier_chantier_plans').update({ data: path }).eq('id', planId);
  } catch (e) { console.warn('savePlanHdNow:', e); }
}


// Hors-ligne, un échec de sync est ATTENDU : statut 'offline' (silencieux, le bandeau
// hors-ligne global informe déjà) au lieu de 'error' + toast rouge anxiogène.
const _offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

// ANTI-RÉSURRECTION AU RETOUR DU RÉSEAU (diag 30/11) : un appareil resté hors ligne pendant qu'un
// collègue supprimait une observation la RENVOYAIT au serveur (elle réapparaissait partout) quand
// sa sauvegarde partait avant la mise à jour des suppressions (course entre « online », la
// re-tentative 15 s et syncTombstones). Après un échec / une coupure, on récupère d'abord les
// suppressions du serveur ; saveRemote les exclut ensuite (filtre _tombItems / _tombLocs).
let _tombsStale = false;
if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => { _tombsStale = true; });
  window.addEventListener('online', () => { _tombsStale = true; }); // retour du réseau = on était coupé
}

export async function saveData(ps, onStatus, dirtyIds = null) {
  try {
    // Sauvegarder localement en premier (résilience hors-ligne)
    persistPlanBgsToIdb(ps);
    await stor.set(SK, JSON.stringify(toSlim(ps)));
    if (_offline()) _tombsStale = true;
    const errors = await saveRemote(ps, dirtyIds);
    if (errors.length) _tombsStale = true;
    // Photos pas encore envoyées / reliées : PAS une erreur (pas de bandeau rouge), mais la
    // sauvegarde n'est pas complète → false = le projet reste « à synchroniser » et sera repris
    // (re-tentative 15 s, fin de la file d'envoi des photos, retour réseau, redémarrage).
    const photosPending = (errors.incompletePhotoProjects?.size || 0) > 0;
    const ok = errors.length === 0 && !photosPending;
    onStatus?.(ok ? 'ok' : _offline() ? 'offline' : errors.length ? 'error' : 'saving');
    if (errors.length && !_offline()) showSyncWarning(errors[0]);
    return ok;
  } catch (e) {
    console.warn('Save error:', e);
    _tombsStale = true;
    onStatus?.(_offline() ? 'offline' : 'error');
    return false;
  }
}

function showSyncWarning(firstError) {
  const id = '__sync_warn__';
  const existing = document.getElementById(id);
  if (existing) existing.remove(); // refresh message si nouvelle erreur
  const el = document.createElement('div');
  el.id = id;
  el.style.cssText = 'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:99999;background:#7f1d1d;color:#fff;padding:12px 18px;border-radius:10px;font-size:12px;font-family:inherit;box-shadow:0 4px 16px rgba(0,0,0,.4);max-width:92vw;text-align:center;display:flex;flex-direction:column;gap:6px;align-items:center;';

  const code = firstError?.code ?? '';
  const msg  = firstError?.message ?? 'erreur inconnue';

  let hint = '';
  if (code === '42501' || msg.includes('row-level security') || msg.includes('violates row-level')) {
    hint = 'Vérifier les politiques RLS Supabase (table aichantier_item_photos ou storage.objects).';
  } else if (code === '23503') {
    hint = 'Erreur de clé étrangère — rechargez la page.';
  } else if (msg.includes('timeout') || msg.includes('57014')) {
    hint = 'Timeout Supabase — connexion lente ou table trop volumineuse.';
  }

  const line1 = document.createElement('div');
  line1.style.cssText = 'font-weight:700;font-size:13px;';
  line1.textContent = `⚠ Sync échoué${code ? ` (${code})` : ''}`;

  const line2 = document.createElement('div');
  line2.style.cssText = 'opacity:0.8;font-size:11px;max-width:400px;';
  line2.textContent = msg.slice(0, 120);

  el.appendChild(line1);
  el.appendChild(line2);

  if (hint) {
    const line3 = document.createElement('div');
    line3.style.cssText = 'opacity:0.7;font-size:10px;font-style:italic;max-width:400px;';
    line3.textContent = hint;
    el.appendChild(line3);
  }

  const btns = document.createElement('div');
  btns.style.cssText = 'display:flex;gap:8px;margin-top:2px;';

  const closeBtn = document.createElement('button');
  closeBtn.textContent = '×  Fermer';
  closeBtn.style.cssText = 'background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.3);color:#fff;font-size:11px;padding:4px 10px;border-radius:6px;cursor:pointer;';
  closeBtn.onclick = () => el.remove();

  const consoleBtn = document.createElement('button');
  consoleBtn.textContent = 'Détails console';
  consoleBtn.style.cssText = 'background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:#fff;font-size:11px;padding:4px 10px;border-radius:6px;cursor:pointer;';
  consoleBtn.onclick = () => { console.error('Sync error details:', firstError); el.remove(); };

  btns.appendChild(closeBtn);
  btns.appendChild(consoleBtn);
  el.appendChild(btns);
  document.body.appendChild(el);

  // Auto-dismiss après 15s
  setTimeout(() => { if (document.getElementById(id)) el.remove(); }, 15000);
}

// Supprime les doublons de photos (même item_id + storage_url) — garde le plus ancien.
// Retourne le nombre de doublons supprimés.
export async function cleanupDuplicatePhotos() {
  const sb = await getSupabase();
  let deleted = 0;
  try {
    // Charger tous les ids + clés de déduplication
    const { data: rows, error } = await sb.from('aichantier_item_photos')
      .select('id,item_id,storage_url,sort_order').order('sort_order');
    if (error) throw error;
    const seen = new Map(); // "item_id|storage_url" → premier id vu
    const toDelete = [];
    for (const row of (rows ?? [])) {
      if (!row.storage_url) continue;
      const key = `${row.item_id}|${row.storage_url}`;
      if (seen.has(key)) { toDelete.push(row.id); }
      else { seen.set(key, row.id); }
    }
    if (toDelete.length > 0) {
      // Supprimer par batch de 100
      for (let i = 0; i < toDelete.length; i += 100) {
        const batch = toDelete.slice(i, i + 100);
        await sb.from('aichantier_item_photos').delete().in('id', batch);
        deleted += batch.length;
      }
    }
  } catch (e) { console.warn('cleanupDuplicatePhotos error:', e); }
  return deleted;
}

// Récupère les photos perdues : liste les fichiers existants dans Storage et recrée
// les enregistrements DB manquants. Retourne { recovered, errors }.
export async function recoverPhotosFromStorage() {
  const sb = await getSupabase();
  let recovered = 0;
  const errs = [];
  try {
    const { data: chantiers, error: cErr } = await sb.from('aichantier_chantiers').select('id,nom');
    if (cErr) throw cErr;
    const { data: allItems } = await sb.from('aichantier_localisation_items').select('id');
    const validItemIds = new Set((allItems ?? []).map(i => i.id));
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    for (const chantier of (chantiers ?? [])) {
      const slug = `${slugify(chantier.nom)}_${String(chantier.id).slice(0, 8)}`;
      const { data: topLevel, error: listErr } = await sb.storage.from('photos').list(slug);
      if (listErr) { errs.push(`list ${slug}: ${listErr.message}`); continue; }

      for (const entry of (topLevel ?? [])) {
        const isFolder = !entry.metadata;
        if (!isFolder) continue;
        if (entry.name === 'cover') continue;
        const itemId = entry.name;
        if (!UUID_RE.test(itemId)) continue;
        if (!validItemIds.has(itemId)) continue;

        const { data: files, error: fErr } = await sb.storage.from('photos').list(`${slug}/${itemId}`);
        if (fErr) { errs.push(`list ${slug}/${itemId}: ${fErr.message}`); continue; }

        // Vérification par item pour éviter la limite PostgREST 1000 lignes du set global
        const { data: itemPhotos } = await sb.from('aichantier_item_photos')
          .select('storage_url').eq('item_id', itemId);
        const itemPaths = new Set((itemPhotos ?? []).map(p => p.storage_url));
        let si = itemPhotos?.length ?? 0;

        for (const file of (files ?? [])) {
          if (!file.name || !file.metadata) continue;
          if (file.name.includes('_annot')) continue;
          const storagePath = `${slug}/${itemId}/${file.name}`;
          if (itemPaths.has(storagePath)) { si++; continue; }
          const { error: iErr } = await sb.from('aichantier_item_photos').insert({
            item_id: itemId, name: file.name, storage_url: storagePath, sort_order: si++,
          });
          if (iErr) errs.push(`${storagePath}: ${iErr.message}`);
          else { recovered++; itemPaths.add(storagePath); }
        }
      }
    }
  } catch (e) { errs.push(e.message); }
  return { recovered, errors: errs };
}

// ── HISTORIQUE SERVEUR & PHOTOS RETROUVÉES (incident 26/10, Pavillons « Visite DET n°5 ») ─────────
// Lecture seule de aichantier_history (migration 20261026000000_history_versions.sql). Tant que la
// migration n'est pas appliquée (table absente) → [] : la section correspondante reste masquée.
export async function listItemHistory(chantierId, limit = 400) {
  if (!chantierId) return [];
  try {
    const sb = await getSupabase();
    const { data, error } = await sb.from('aichantier_history')
      .select('id,row_id,op,old_row,changed_at,changed_by')
      .eq('chantier_id', String(chantierId)).eq('table_name', 'aichantier_localisation_items')
      .order('changed_at', { ascending: false }).limit(limit);
    return error ? [] : (data || []);
  } catch { return []; }
}

// Historique serveur des ZONES d'un projet (plan principal, plans additionnels, annotations — tout
// est dans plan_annotations). Sert à retrouver les plans retirés de la bibliothèque (incident
// 06/11/2026, lib/planRecovery.js). Lecture seule ; [] si la migration n'est pas appliquée.
export async function listZoneHistory(chantierId, limit = 2000) {
  if (!chantierId) return [];
  try {
    const sb = await getSupabase();
    const { data, error } = await sb.from('aichantier_history')
      .select('id,row_id,op,old_row,changed_at')
      .eq('chantier_id', String(chantierId)).eq('table_name', 'aichantier_chantier_localisations')
      .order('changed_at', { ascending: false }).limit(limit);
    return error ? [] : (data || []);
  } catch { return []; }
}

// Image HD d'un plan (même supprimé de la bibliothèque : le fichier Storage n'est jamais effacé)
// → data URL, ou null si le plan n'a jamais eu d'image HD (import JPG/PNG, upload échoué).
export async function fetchStoredPlanHd(chantierId, planId) {
  if (!chantierId || !planId) return null;
  try {
    const cached = await getPlanHd(planId);
    if (cached) return cached;
    const sb = await getSupabase();
    const { data: signed } = await sb.storage.from('photos').createSignedUrl(`plans/${chantierId}/${planId}.webp`, 600);
    if (!signed?.signedUrl) return null;
    const resp = await fetch(signed.signedUrl);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (!blob.type.startsWith('image/')) return null;
    return await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(null); r.readAsDataURL(blob); });
  } catch { return null; }
}

// Recrée les lignes de plans retirés de la bibliothèque, avec leur id d'ORIGINE (les zones et
// observations qui y pointent se ré-affichent d'elles-mêmes). `data` = chemin Storage de l'image
// HD existante (pas de ré-upload). Upsert : n'écrase rien d'autre que ces lignes.
export async function restorePlanRows(chantierId, rows) {
  if (!chantierId || !rows?.length) return false;
  try {
    const sb = await getSupabase();
    const full = rows.map(r => ({ id: r.id, chantier_id: chantierId, nom: r.nom ?? '', bg: r.bg, data: r.data ?? null, sort_order: r.sort_order ?? 0 }));
    // Un plan par requête (fonds lourds → délai de la base dépassé en un seul envoi, cf. saveRemote).
    const error = await upsertOneByOne(sb, 'aichantier_chantier_plans', full);
    if (error) { console.warn('restorePlanRows:', error); return false; }
    rows.forEach(r => { _missingPlans.delete(r.id); _planDataCache.delete(r.id); });
    logEvent('plans.restored', { projet: chantierId, n: rows.length });
    return true;
  } catch (e) { console.warn('restorePlanRows:', e); return false; }
}

// Amincit les vieilles versions (fonction serveur) — au plus une fois par jour et par appareil.
const HISTORY_PRUNE_KEY = '_chantierai_history_prune_at';
export async function pruneHistoryDaily() {
  try {
    const last = Number((_hasLS && localStorage.getItem(HISTORY_PRUNE_KEY)) || 0);
    if (Date.now() - last < 86400000) return;
    if (_hasLS) localStorage.setItem(HISTORY_PRUNE_KEY, String(Date.now()));
    const sb = await getSupabase();
    if (typeof sb?.rpc === 'function') await sb.rpc('aichantier_prune_history');
  } catch { /* migration absente / hors ligne : rien à faire */ }
}

// Photos présentes dans Storage pour les observations d'un projet mais plus reliées à aucune
// observation (lien effacé en base ; le FICHIER n'est jamais supprimé). Cherche dans TOUS les
// dossiers du projet (`*_{8 premiers caractères de l'id}`), y compris ceux d'un ancien nom.
// → [{ itemId, path, name, url }] (url signée pour l'aperçu). Ne modifie rien.
export async function findOrphanStoragePhotos(projet) {
  const out = [];
  try {
    const itemIds = new Set();
    for (const v of (projet?.visites || [])) for (const l of (v.localisations || [])) for (const it of (l.items || [])) if (it?.id) itemIds.add(String(it.id));
    if (!projet?.id || !itemIds.size) return out;
    const sb = await getSupabase();
    const id8 = String(projet.id).slice(0, 8);
    const slugs = [];
    for (let offset = 0; offset < 20000; offset += 1000) {
      const { data, error } = await sb.storage.from('photos').list('', { limit: 1000, offset });
      if (error || !data?.length) break;
      data.forEach(e => { if (!e.metadata && e.name?.endsWith(`_${id8}`)) slugs.push(e.name); });
      if (data.length < 1000) break;
    }
    const files = [];
    for (const slug of slugs) {
      const { data: folders } = await sb.storage.from('photos').list(slug, { limit: 1000 });
      for (const f of (folders || [])) {
        if (f.metadata || !itemIds.has(f.name)) continue;
        const { data: fl } = await sb.storage.from('photos').list(`${slug}/${f.name}`, { limit: 1000 });
        for (const file of (fl || [])) {
          if (!file?.metadata || !file.name || file.name.includes('_annot')) continue;
          files.push({ itemId: f.name, path: `${slug}/${f.name}/${file.name}`, name: file.name });
        }
      }
    }
    if (!files.length) return out;
    const linked = new Set();
    const ids = [...new Set(files.map(f => f.itemId))];
    for (let i = 0; i < ids.length; i += 100) {
      const { data } = await sb.from('aichantier_item_photos').select('storage_url,annotated_storage_url').in('item_id', ids.slice(i, i + 100));
      (data || []).forEach(r => {
        if (r.storage_url) linked.add(extractPhotoPath(r.storage_url) ?? r.storage_url);
        if (r.annotated_storage_url) linked.add(extractPhotoPath(r.annotated_storage_url) ?? r.annotated_storage_url);
      });
    }
    const orphans = files.filter(f => !linked.has(f.path));
    const urls = await signCommentPaths(orphans.map(f => f.path));
    orphans.forEach(f => out.push({ ...f, url: urls[f.path] || null }));
  } catch (e) { console.warn('findOrphanStoragePhotos:', e); }
  return out;
}

// Re-relie des fichiers Storage à une observation (insère les lignes photo). Additif uniquement.
// → [{ id, name, storage_url, url }] des photos effectivement reliées.
export async function relinkStoragePhotos(itemId, files) {
  const done = [];
  try {
    const sb = await getSupabase();
    const { data: cur } = await sb.from('aichantier_item_photos').select('storage_url,sort_order').eq('item_id', itemId);
    const have = new Set((cur || []).map(r => extractPhotoPath(r.storage_url) ?? r.storage_url));
    let order = (cur || []).reduce((m, r) => Math.max(m, (r.sort_order ?? 0) + 1), 0);
    for (const f of (files || [])) {
      if (!f?.path || have.has(f.path)) continue;
      const row = { id: crypto.randomUUID(), item_id: itemId, name: f.name || '', storage_url: f.path, sort_order: order++ };
      const { error } = await sb.from('aichantier_item_photos').insert(row);
      if (!error) { have.add(f.path); done.push({ id: row.id, name: row.name, storage_url: f.path, url: f.url || null }); }
    }
  } catch (e) { console.warn('relinkStoragePhotos:', e); }
  return done;
}

// Observations supprimées / photos détachées enregistrées par l'historique serveur depuis une date
// (alerte de la corbeille, cf. trashBadge.js). Migration absente / hors ligne → [].
export async function listServerDeletionsSince(chantierId, sinceIso) {
  if (!chantierId) return [];
  try {
    const sb = await getSupabase();
    const { data, error } = await sb.from('aichantier_history')
      .select('row_id,table_name')
      .eq('chantier_id', String(chantierId)).eq('op', 'DELETE')
      .in('table_name', ['aichantier_localisation_items', 'aichantier_item_photos'])
      .gt('changed_at', sinceIso).limit(500);
    return error ? [] : (data || []);
  } catch { return []; }
}
