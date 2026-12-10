import { useState, useEffect, useRef, useCallback } from 'react';
import { optimizeHeavyCovers } from '../lib/coverOptimize.js';
import { markCoverPhotosSettled } from '../lib/coverCache.js';
import { loadData, loadLocalData, saveData, saveLocalCache, loadProjectPhotos, migratePhotosToStorage, hydratePlans as hydratePlansRemote, hydrateChantierPhotos, coverLoadFailed, relinkStoragePhotos, hydratePlanLibrary as hydratePlanLibraryRemote, getPersistedRemoteIds, getPersistedDeletedIds, getPersistedDirtyIds, setPersistedDirtyIds, deleteRemoteProjet, deleteRemotePlan, restorePlanRows, fetchStoredPlanHd, removePersistedDeletedId, loadDeletedChantierIds, removeDeletedChantierTombstone, addPersistedDeletedId, fetchPlanData, replayPendingDeletes, restrictKnownToState, loadRemoteProject, fetchPlanPdfByBase, onTextMerged } from '../lib/storage.js';
import { repairPlanBgs } from '../lib/planRepair.js';
import { relinkDeletedPlans, visitUsesPlan, detachPlanFromVisit } from '../lib/planRecovery.js';
import { syncTombstones, flushTombstones, getDeletedIds, liftTombstone } from '../lib/tombstones.js';
import { renderPdfPage } from '../lib/pdfUtils.js';
import { getPlanThumbs, setPlanThumbs } from '../lib/planThumbCache.js';
import { saveSnapshot, getLatestSnapshot, detectLoss } from '../lib/backupVault.js';
import { applyAnnotRecovery, applyLostAnnots } from '../lib/annotRecovery.js';
import { restoreItemInLocs, restoreZoneInLocs, restoreItemTextInLocs } from '../lib/trash.js';
import { addDeletedItem } from '../lib/recoveryBin.js';
import { applyBackup } from '../lib/backupDiff.js';
import { getPhotoPref } from '../lib/photoPrefs.js';
import { localOrphansToKeep } from '../lib/photoMerge.js';
import { getCachedPhotoData, getCachedPhotoIds, cachePhoto, fetchAsDataUrl } from '../lib/offlineCache.js';
import { logEvent } from '../lib/logger.js';
import { publishPendingCount } from '../lib/pendingSync.js';
import { photoShownSrc } from '../lib/photoSrc.js';
import { adoptRemoteItemText, adoptRemoteVisitMeta, alignBaseWithServer } from '../lib/syncBase.js';
import { primeVisitTextBackup, scheduleVisitTextBackup } from '../lib/driveTextBackup.js';
import { broadcastSaved, onRemoteSaved, getMyProjectId } from '../lib/presence.js';

const MAX_HISTORY = 20;

// Visites épinglées « hors-ligne » (V3) — persistées pour survivre au rechargement.
const PINNED_VISITES_KEY = '_chantierai_pinned_visites_v1';
function getPinnedVisiteIds() {
  try { const a = JSON.parse(localStorage.getItem(PINNED_VISITES_KEY) || '[]'); return Array.isArray(a) ? new Set(a) : new Set(); }
  catch { return new Set(); }
}
function writePinnedVisiteIds(set) {
  try { localStorage.setItem(PINNED_VISITES_KEY, JSON.stringify([...set])); } catch {}
}

// Shared merge helper — called both on initial load and on background polls.
// Takes remote data and current local state, returns the merged array + updates cache.
//
// previousRemoteIds : Set des IDs vus sur le remote lors de la session précédente
//   (persistés en localStorage). Permet de distinguer :
//   - localOnly + dans previousRemoteIds → projet supprimé ailleurs → drop local
//   - localOnly + jamais dans previousRemoteIds → vraiment unsynced → push back
//   Si null (1ère/legacy session) : seuls les projets déjà dans dirtyIds sont traités comme unsynced.
export function mergeWithLocal(remotePs, localPs, dirtyIds, previousRemoteIds = null, deletedIds = null, deletedItemIds = null, deletedLocIds = null) {
  const localById  = new Map(localPs.map(p => [p.id, p]));
  const remoteIds  = new Set(remotePs.map(p => p.id));
  // When previousRemoteIds is null (first/legacy session), only treat local-only projects
  // as unsynced if they are explicitly dirty — prevents stale deleted projects from being
  // re-pushed to Supabase by users who cleared localStorage or never ran the persisted-IDs code.
  // ⚠️ ANTI-RÉSURRECTION : un projet TOMBSTONÉ (supprimé, mémo durable) n'est JAMAIS considéré
  // comme « unsynced » → il ne peut plus être ré-poussé dans Supabase ni re-mis en cache, même
  // s'il traîne encore dans le cache local. C'était LA cause des projets supprimés qui revenaient.
  const unsynced   = localPs.filter(p =>
    !remoteIds.has(p.id) &&
    !(deletedIds && deletedIds.has(p.id)) &&
    (previousRemoteIds !== null ? !previousRemoteIds.has(p.id) : dirtyIds.has(p.id))
  );

  let keptLocal = false;
  const keptLocalIds = new Set(); // IDs kept local due to newer timestamp (not just dirtyIds)
  const merged = remotePs.map(rp => {
    const lp = localById.get(rp.id);

    // Keep local when: unsaved dirty changes OR local timestamp is newer
    const isDirty = dirtyIds.has(rp.id);
    if (isDirty || (lp?.updatedAt && rp.updatedAt && lp.updatedAt > rp.updatedAt)) {
      keptLocal = true;
      if (!isDirty) keptLocalIds.add(rp.id); // needs targeted save, not caught by existing dirtyIds
      if (!lp) return rp;
      // Restore blobs (planBg, planLibrary.bg) stripped by slimLoc in localStorage
      const localPlanById_d = new Map((lp.planLibrary || []).map(pl => [pl.id, pl]));
      // Dirty path : le serveur fait quand même autorité sur la MEMBERSHIP des plans
      // (même stratégie que le non-dirty path). L'ancienne union ressuscitait les plans
      // supprimés sur un autre appareil : mobile dirty → sauvegarde avec l'ancien plan →
      // résurrection permanente. Les plans réellement nouveaux (ajoutés en local non encore
      // synchros) sont déjà dans React state et seront envoyés par le prochain saveData.
      const mergedPlanLibrary = (rp.planLibrary || []).map(rpl => {
        const lpl = localPlanById_d.get(rpl.id);
        return lpl ? { ...rpl, bg: lpl.bg ?? rpl.bg, data: lpl.data ?? rpl.data } : rpl;
      });
      // Toutes les observations présentes localement (garde-fou des zones vidées, plus bas).
      const localItemIds_d = new Set((lp.visites || []).flatMap(v => (v.localisations || []).flatMap(l => (l.items || []).map(i => i?.id))).filter(Boolean));
      // Visites distantes inconnues localement (créées sur un autre appareil pendant qu'on était dirty).
      const localVisitIds = new Set((lp.visites || []).map(v => v.id));
      const newRemoteVisits = (rp.visites || []).filter(rv => !localVisitIds.has(rv.id));
      return {
        ...lp,
        // statut (archive/actif) : champ unique toujours sauvegardé immédiatement.
        // Si cet appareil n'a aucune modif en attente (isDirty faux) et n'est ici qu'à
        // cause d'un updatedAt local plus récent (décalage d'horloge entre appareils),
        // on ne doit PAS écraser la décision d'archivage de la DB avec un statut périmé.
        statut: isDirty ? lp.statut : (rp.statut ?? lp.statut),
        planLibrary: mergedPlanLibrary,
        visites: [
          ...(lp.visites || []).map(lv => {
            const rv = (rp.visites || []).find(v => v.id === lv.id);
            if (!rv) return lv;
            const remoteLocById = new Map((rv.localisations || []).map(l => [l.id, l]));
            return {
              // ANTI-TEXTE PÉRIMÉ (incident 26/10, cf. syncBase.js) : ce que cet appareil n'a PAS
              // modifié depuis sa dernière synchro reprend la version du serveur (conclusion, texte
              // des observations…). Ses propres modifications en attente restent prioritaires.
              ...adoptRemoteVisitMeta(lv, rv),
              localisations: (lv.localisations || []).map(ll => {
                const rl = remoteLocById.get(ll.id);
                if (!rl) return ll;
                const remoteItemById = new Map((rl.items || []).map(it => [it?.id, it]));
                return {
                  ...ll,
                  items: (ll.items || []).map(it => adoptRemoteItemText(it, remoteItemById.get(it?.id))),
                  // GARDE-FOU (incident 2026-10-15) : une zone locale SANS AUCUNE observation alors
                  // que la même zone en a en base = état local incomplet (cache d'un projet
                  // archivé…), jamais une suppression volontaire (celles-ci sont tombstonées et
                  // retirées plus bas). On reprend les observations du serveur : sinon la
                  // sauvegarde suivante les effacerait de la base.
                  // (seulement celles absentes de TOUT le projet local : une observation déplacée
                  // dans une autre zone n'est pas dupliquée — un id en double ferait échouer l'upsert.)
                  ...(() => {
                    if ((ll.items || []).length || !(rl.items || []).length) return {};
                    const back = rl.items.filter(it => it?.id && !localItemIds_d.has(it.id));
                    return back.length ? { items: back } : {};
                  })(),
                  planBg: rl.planBg ?? ll.planBg ?? (ll.planId ? localPlanById_d.get(ll.planId)?.bg : null) ?? null,
                  planData: rl.planData ?? ll.planData,
                  planId: ll.planId ?? rl.planId,
                  planAnnotations: ll.planAnnotations ?? rl.planAnnotations,
                  // dirty path: local is authoritative; union with remote-only extraPlans
                  // added from another device while this device had pending changes
                  extraPlans: (() => {
                    const localEPs = ll.extraPlans ?? [];
                    const remoteEPs = rl.extraPlans ?? [];
                    const localPlanIds = new Set(localEPs.filter(ep => ep.planId).map(ep => ep.planId));
                    const remoteOnly = remoteEPs.filter(ep => ep.planId && !localPlanIds.has(ep.planId));
                    return [...localEPs, ...remoteOnly];
                  })(),
                };
              }),
            };
          }),
          ...newRemoteVisits, // préserve les visites créées ailleurs pendant la session locale
        ],
      };
    }

    if (!lp) return rp;
    const photo = lp.photo ?? rp.photo ?? null;
    // Ingénieurs au niveau PROJET : même règle que v.ingenieur plus bas — le serveur fait
    // autorité (une chaîne vide distante est respectée), le local ne sert de repli que si
    // la colonne n'existe pas encore côté DB (loadRemote renvoie alors null, pas '').
    const ingenieurs = rp.ingenieurs ?? lp.ingenieurs ?? '';
    // (Projet archivé : plus de branche spéciale « visites locales ». Ses observations sont
    // désormais lues en base comme pour un projet actif → même fusion, la base fait foi. Avant,
    // un cache local sans observations remplaçait la version serveur → zones vides à la
    // réactivation — incident 2026-10-15.)

    // Non-dirty path → le serveur fait autorité sur la MEMBERSHIP de la bibliothèque de plans
    // (cet appareil n'a aucune modif en attente et n'est pas plus récent que le remote).
    // On préserve uniquement les blobs bg/data hydratés localement pour les plans qui existent
    // ENCORE sur le serveur. Les plans présents en local mais absents du remote ont été
    // supprimés sur un autre appareil → on les abandonne.
    // ⚠️ L'ancien comportement "union" les ré-ajoutait et marquait le projet dirty, ce qui
    // (1) ressuscitait les plans supprimés à la prochaine sauvegarde ET (2) bloquait le poll
    // « Actualiser » (pollRemote skip tant que dirtyIds n'est pas vide). Les plans réellement
    // nouveaux non synchronisés passent par le chemin dirty plus haut, qui garde son union.
    const localPlanById = new Map((lp.planLibrary || []).map(pl => [pl.id, pl]));

    return {
      ...rp,
      photo,
      ingenieurs,
      planLibrary: (rp.planLibrary || []).map(rpl => {
        const lpl = localPlanById.get(rpl.id);
        if (!lpl) return rpl;
        return { ...rpl, bg: lpl.bg ?? rpl.bg, data: lpl.data ?? rpl.data };
      }),
      visites: (rp.visites || []).map(rv => {
        const lv = lp.visites?.find(v => v.id === rv.id);
        if (!lv) return rv;
        // Union strategy for locs: keep local-only zones (added but not yet in DB)
        const remoteLocIds = new Set((rv.localisations || []).map(l => l.id));
        // Une observation d'une zone locale-seulement qui existe DÉJÀ côté serveur (dans une autre
        // zone) y a été déplacée ailleurs (fusion de zones, « 📍 Zone ») → on ne la garde pas en
        // double ici : un même id deux fois faisait échouer TOUTE la sauvegarde des observations
        // (upsert « cannot affect row a second time »). Elle reste, bien sûr, dans sa nouvelle zone.
        const remoteItemIds = new Set((rv.localisations || []).flatMap(l => (l.items || []).map(i => i?.id)).filter(Boolean));
        const localOnlyLocs = (lv.localisations || []).filter(ll => !remoteLocIds.has(ll.id))
          .map(ll => ((ll.items || []).some(it => remoteItemIds.has(it?.id))
            ? { ...ll, items: (ll.items || []).filter(it => !remoteItemIds.has(it?.id)) }
            : ll));
        if (localOnlyLocs.length > 0) {
          keptLocalIds.add(rp.id);
          keptLocal = true;
        }
        // Séparateurs de section (type:'separator') : items PUREMENT COSMÉTIQUES ajoutés en local
        // et pas forcément encore synchronisés. S'il en existe un côté local absent du remote, on
        // garde la liste LOCALE des participants (positions préservées) → ils ne disparaissent plus
        // au rechargement juste après ajout. Sinon, le serveur fait autorité (comportement inchangé).
        const rvPartIds = new Set((rv.participants || []).map(p => p.id));
        const hasUnsyncedSep = (lv.participants || []).some(p => p.type === 'separator' && !rvPartIds.has(p.id));
        return {
          ...rv,
          ...(hasUnsyncedSep ? { participants: lv.participants } : {}),
          // Préserver les champs locaux enrichis que le remote peut ne pas avoir encore
          // Chemin NON-DIRTY → le SERVEUR fait autorité sur l'ingénieur de la visite (?? et
          // non || : une chaîne VIDE distante est respectée). L'ancien `lv || rv` faisait
          // RESSUSCITER des initiales effacées : un appareil au cache périmé ré-affichait
          // « TCM » après suppression (bug filtre « Mes projets », signalé par Thomas).
          // Le local ne sert de repli que si le remote ne connaît pas encore le champ.
          ingenieur: rv.ingenieur ?? lv.ingenieur ?? '',
          localisations: [
            ...(rv.localisations || []).map(loc => {
              const localLoc = lv.localisations?.find(l => l.id === loc.id);
              if (!localLoc) return loc;
              // Non-dirty path : le remote fait autorité sur l'affectation du plan (cet appareil
              // n'a aucune modif en attente). On garde le planId local seulement en fallback si le
              // remote n'en a pas. On ne préserve le planBg/planData hydraté localement QUE si
              // l'affectation n'a pas changé — sinon l'image de l'ancien plan resterait collée à une
              // loc qui pointe désormais vers un autre plan (cas : plan réaffecté/annoté sur PC).
              const mergedPlanId = loc.planId ?? localLoc.planId;
              const samePlanAssign = mergedPlanId != null && mergedPlanId === localLoc.planId;
              return {
                ...loc,
                planId: mergedPlanId,
                planBg: samePlanAssign
                  ? (localLoc.planBg ?? loc.planBg ?? localPlanById.get(mergedPlanId)?.bg ?? null)
                  : (loc.planBg ?? localPlanById.get(mergedPlanId)?.bg ?? null),
                planData: samePlanAssign ? (localLoc.planData ?? loc.planData) : loc.planData,
                // non-dirty path: remote is authoritative for extraPlans membership;
                // preserve locally-hydrated planBg blobs to avoid grey thumbnails.
                // [] !== null — must check length, not use ?? which would keep stale []
                extraPlans: (() => {
                  const remoteEPs = loc.extraPlans ?? [];
                  const localEPs = localLoc.extraPlans ?? [];
                  const localByPlanId = new Map(localEPs.filter(ep => ep.planId).map(ep => [ep.planId, ep]));
                  if (remoteEPs.length) {
                    return remoteEPs.map(ep => {
                      const local = ep.planId ? localByPlanId.get(ep.planId) : null;
                      return local ? { ...ep, planBg: local.planBg ?? ep.planBg, planData: local.planData ?? ep.planData } : ep;
                    });
                  }
                  return localEPs; // remote has none: keep local (not yet saved, or remote load partial)
                })(),
                items: (loc.items || []).map(item => {
                  const localItem = localLoc.items?.find(i => i.id === item.id);
                  if (localItem?._photosHydrated) return { ...item, photos: localItem.photos, _photosHydrated: true };
                  // Preserve local photos even when _photosHydrated is false (e.g. base64 just taken,
                  // upload still in progress). Without this guard, pollRemote blanks fresh photos.
                  if (localItem?.photos?.length) return { ...item, photos: localItem.photos };
                  return item;
                }),
              };
            }),
            ...localOnlyLocs,
          ],
        };
      }),
    };
  });

  // ⚠️ ANTI-RÉSURRECTION DES OBSERVATIONS (pierres tombales) — passe UNIQUE et contenue,
  // appliquée au résultat FINAL de la fusion (tous chemins : dirty, non-dirty, unsynced).
  // Une observation supprimée (id tombstoné) est retirée du state fusionné quoi qu'il arrive,
  // même si une copie traîne encore côté serveur / cache / autre session. Choix délibéré de NE
  // PAS disperser le filtre dans les branches délicates de fusion (Règle N°2). La restauration
  // (bibliothèque de récupération) lève d'abord le tombstone → l'obs restaurée n'est pas filtrée.
  // Même passe pour les ZONES supprimées (deletedLocIds) : une zone tombstonée disparaît avec ses
  // observations, quel que soit le chemin (cache périmé, autre appareil, version serveur).
  const hasItemTomb = !!(deletedItemIds && deletedItemIds.size);
  const hasLocTomb = !!(deletedLocIds && deletedLocIds.size);
  const stripTombstonedItems = (ps) => (!hasItemTomb && !hasLocTomb) ? ps : ps.map(p => ({
    ...p,
    visites: (p.visites || []).map(v => ({
      ...v,
      localisations: (v.localisations || [])
        .filter(l => !hasLocTomb || !l?.id || !deletedLocIds.has(l.id))
        .map(l => !hasItemTomb ? l : ({
          ...l,
          items: (l.items || []).filter(it => !it?.id || !deletedItemIds.has(it.id)),
        })),
    })),
  }));

  const allMerged = stripTombstonedItems([...merged, ...unsynced])
    .sort((a, b) => (a.nom || '').localeCompare(b.nom || '', 'fr', { sensitivity: 'base' }));

  saveLocalCache(allMerged);
  return { allMerged, keptLocal, keptLocalIds, unsynced };
}

export function useProjets(onSyncStatus) {
  const [projets, setProjets] = useState([]);
  const [hydrated, setHydrated] = useState(false);
  const [remoteLoaded, setRemoteLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);
  // Filet de sécurité : proposition de restauration si la boîte noire détecte une perte.
  const [backupRecovery, setBackupRecovery] = useState(null); // null | { snapshot, lost }
  const debounceRef = useRef(null);
  const retryRef = useRef(null);
  const projetsRef = useRef(projets);
  const userModified = useRef(false);
  const savingRef = useRef(false);
  const historyRef = useRef([]);
  const deletedIdsRef = useRef(getPersistedDeletedIds()); // IDs supprimés — survivent aux rechargements
  // dirtyIds persistés : survivent au rechargement/fermeture pour que mergeWithLocal sache
  // que ces projets ont des modifs locales non sauvées → garde le local plutôt que le remote.
  const dirtyIds = useRef(getPersistedDirtyIds());
  const cacheSaveRef = useRef(null); // debounce pour la sauvegarde localStorage rapide
  const snapshotRef = useRef(null);  // debounce pour la boîte noire IndexedDB

  // ── Indicateurs de sync exposés à l'UI (V1/V2/V3) ──────────────────────────────
  // Miroir RÉACTIF de dirtyIds (ref non observable) → permet aux badges par projet de
  // savoir quels projets ont des modifs locales en attente.
  const [dirtyProjectIds, setDirtyProjectIds] = useState(new Set());
  const syncDirtyMirror = () => {
    setDirtyProjectIds(new Set(dirtyIds.current));
    // Publie le nombre de projets non synchronisés au bandeau global (informatif, aucune écriture).
    publishPendingCount(dirtyIds.current.size);
  };
  // Mode « visite hors-ligne » (V3) : suspend VOLONTAIREMENT la sync distante (le cache local
  // et la boîte noire continuent). Non persisté → un rechargement rétablit la sync normale
  // (filet de sécurité : on ne reste jamais bloqué en mode visite après un reload).
  const [syncPaused, setSyncPausedState] = useState(false);
  const syncPausedRef = useRef(false);
  // Visites épinglées hors-ligne (V3) — pré-hydratées et marquées comme telles.
  const [pinnedVisites, setPinnedVisites] = useState(() => getPinnedVisiteIds());
  const pinnedVisitesRef = useRef(pinnedVisites);

  useEffect(() => {
    projetsRef.current = projets;
    syncDirtyMirror(); // garder le miroir réactif des projets « non synchronisés » à jour pour les badges
    // Sauvegarde localStorage accélérée (500 ms) dès que l'utilisateur a modifié quelque chose.
    // Réduit la fenêtre de perte de données en cas de crash navigateur (vs. 2 s pour Supabase).
    if (!userModified.current) return;
    clearTimeout(cacheSaveRef.current);
    cacheSaveRef.current = setTimeout(() => saveLocalCache(projetsRef.current), 500);
    // Boîte noire indépendante (IndexedDB) : instantané complet horodaté, jamais écrasé
    // par le pipeline de sync. Debounce 3 s pour limiter les écritures.
    clearTimeout(snapshotRef.current);
    snapshotRef.current = setTimeout(() => saveSnapshot(projetsRef.current), 3000);
    // Persister la liste des modifs non synchronisées (survit au rechargement).
    setPersistedDirtyIds(dirtyIds.current);
  }, [projets]);

  // FLUSH au passage en arrière-plan / fermeture — CRITIQUE iOS (correctif perte de photos, Margaux).
  // iOS Safari tue les PWA en arrière-plan en quelques secondes → les sauvegardes DIFFÉRÉES (cache
  // 500 ms, boîte noire 3 s, Supabase ~2 s) seraient perdues si l'utilisateur quitte juste après
  // avoir pris des photos. On écrit donc le cache SYNCHRONE (localStorage) dès que la page devient
  // cachée, avant que le système ne tue l'onglet. saveLocalCache a un repli anti-quota (cf. storage.js).
  useEffect(() => {
    const flush = () => {
      if (!userModified.current) return;
      try { clearTimeout(cacheSaveRef.current); } catch { /* ignore */ }
      try { saveLocalCache(projetsRef.current); } catch { /* ignore */ }        // SYNCHRONE = filet principal
      try { setPersistedDirtyIds(dirtyIds.current); } catch { /* ignore */ }
      try { saveSnapshot(projetsRef.current); } catch { /* ignore */ }          // boîte noire : best-effort
    };
    const onVis = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVis);
    return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  useEffect(() => {
    // Snapshot des IDs remote connus AVANT que loadData() ne les mette à jour.
    // Critique pour distinguer "supprimé ailleurs" de "vraiment unsynced".
    const previousRemoteIds = getPersistedRemoteIds();
    // Phase 2 : tombstones SERVEUR (partagés entre appareils). Récupérés en parallèle et fusionnés
    // dans deletedIdsRef AVANT le filtrage → un projet supprimé sur un autre appareil est bloqué
    // ici aussi. Défensif : Set vide si la table n'existe pas encore (migration non appliquée).
    const tombstonePromise = loadDeletedChantierIds().catch(() => new Set());
    // Pierres tombales ZONES / OBSERVATIONS partagées entre appareils : envoi de la file locale puis
    // alignement sur le serveur. Borné à 4 s pour ne jamais retarder l'ouverture ; en cas d'échec
    // (hors ligne, table absente), le mémo local fait foi — comportement d'avant.
    const entityTombPromise = Promise.race([
      syncTombstones().catch(() => null),
      new Promise(r => setTimeout(() => r(null), 4000)),
    ]);
    // Lire la dernière sauvegarde « boîte noire » AVANT tout merge — sert à détecter
    // si le chargement aboutit à MOINS de contenu que ce qui était sauvegardé localement
    // (scénario : modif PC non synchronisée écrasée par le remote au rechargement).
    const preloadSnapshotPromise = getLatestSnapshot().catch(() => null);

    loadLocalData()
      .then((d) => { if (d.length) setProjets(d); })
      .catch(() => {})
      .finally(() => setHydrated(true));

    Promise.all([loadData(), tombstonePromise, entityTombPromise])
      .then(([remotePs, serverDeleted]) => {
        setLoadError(null);
        // Fusionner les tombstones serveur (Phase 2) dans le mémo local AVANT tout filtrage.
        if (serverDeleted && serverDeleted.size) {
          serverDeleted.forEach(id => { deletedIdsRef.current.add(id); addPersistedDeletedId(id); });
        }
        if (!remotePs.length) return;
        if (userModified.current) return;

        const filteredRemote = remotePs.filter(p => !deletedIdsRef.current.has(p.id));

        // ── Péremption des dirtyIds périmés (audit point 1, scénario 2) ──────────────
        // Un appareil resté hors-ligne longtemps garde des dirtyIds persistés SANS limite d'âge.
        // Au retour, le chemin « dirty » de mergeWithLocal fait gagner ce local périmé et écrase
        // en base des données plus récentes écrites ailleurs entre-temps. On neutralise ce cas :
        // pour un projet dirty dont le remote est STRICTEMENT plus récent que notre édition locale,
        //   - si notre édition locale est très ancienne (> 7 j) → cache périmé : on laisse gagner le
        //     remote (retire le dirty AVANT le merge). La boîte noire garde une copie restaurable.
        //   - sinon (conflit récent) → on GARDE le local (édition active), mais on TRACE le conflit.
        const STALE_DIRTY_MS = 7 * 24 * 3600 * 1000;
        const remoteById = new Map(filteredRemote.map(r => [r.id, r]));
        for (const id of [...dirtyIds.current]) {
          const lp = projetsRef.current.find(p => p.id === id);
          const rp = remoteById.get(id);
          if (!lp || !rp || !rp.updatedAt || !lp.updatedAt) continue;
          if (rp.updatedAt > lp.updatedAt) {
            const age = Date.now() - Date.parse(lp.updatedAt);
            if (age > STALE_DIRTY_MS) {
              dirtyIds.current.delete(id);
              setPersistedDirtyIds(dirtyIds.current);
              logEvent('load.staleDirtyDropped', { projet: id, nom: lp.nom, localAt: lp.updatedAt, remoteAt: rp.updatedAt, ageDays: Math.round(age / 86400000) });
            } else {
              logEvent('load.versionConflict', { projet: id, nom: lp.nom, localAt: lp.updatedAt, remoteAt: rp.updatedAt });
            }
          }
        }

        const { allMerged, keptLocal, keptLocalIds, unsynced } = mergeWithLocal(filteredRemote, projetsRef.current, dirtyIds.current, previousRemoteIds, deletedIdsRef.current, getDeletedIds('item'), getDeletedIds('loc'));
        alignBaseWithServer(filteredRemote, allMerged); // base = version serveur affichée (cf. syncBase)
        // Édition à plusieurs : seul ce qui est dans l'état fusionné compte comme « connu » (cf. storage.js).
        restrictKnownToState(allMerged);
        // Mark locally-newer and unsynced projects dirty so saves are targeted.
        // Prevents the "save ALL when dirtyIds={}" path from re-inserting projects
        // that were deleted by another user between our loadData() and our save.
        keptLocalIds.forEach(id => dirtyIds.current.add(id));
        unsynced.forEach(p => dirtyIds.current.add(p.id));
        setProjets(allMerged);

        if (keptLocal || unsynced.length > 0) userModified.current = true;

        // Filet boîte noire : si la dernière sauvegarde locale contenait nettement plus
        // de contenu que ce qu'on vient de charger, c'est une perte probable → on propose
        // une restauration (non destructive : l'utilisateur décide). Aucune restauration auto.
        preloadSnapshotPromise.then(snap => {
          if (!snap?.data) return;
          // Ignorer les instantanés trop anciens (> 14 j) pour limiter les faux positifs.
          if (Date.now() - snap.ts > 14 * 24 * 3600 * 1000) return;
          const lost = detectLoss(snap.data, allMerged);
          if (lost.length > 0) setBackupRecovery({ snapshot: snap, lost });
        }).catch(() => {});

        // Tout photo non-base64 a besoin d'une signed URL (chemin relatif ou URL expirée)
        const needsSignedUrl = p => !p.photo || !p.photo.startsWith('data:');
        const missingPhotoIds = allMerged.filter(needsSignedUrl).map(p => p.id);
        // Couvertures retrouvées APRÈS coup (auto-récupération, en tâche de fond) : même application.
        const applyRecoveredCovers = (found) => setProjets(ps => ps.map(p => found[p.id] && !p.photo ? { ...p, photo: found[p.id] } : p));
        if (!missingPhotoIds.length) markCoverPhotosSettled();
        if (missingPhotoIds.length) {
          hydrateChantierPhotos(missingPhotoIds, applyRecoveredCovers).then(photoMap => {
            // Échec du serveur / stockage : on NE conclut PAS « plus de couverture » → les copies
            // gardées sur l'appareil restent affichées (lib/coverCache.js).
            if (!coverLoadFailed()) markCoverPhotosSettled();
            if (!Object.keys(photoMap).length) return;
            setProjets(ps => ps.map(p => photoMap[p.id] ? { ...p, photo: photoMap[p.id] } : p));
            // Couvertures trop lourdes (PNG iPhone) : version allégée en arrière-plan, une fois.
            optimizeHeavyCovers(Object.entries(photoMap).map(([id, photo]) => ({ id, photo }))).then(light => {
              if (!Object.keys(light).length) return;
              setProjets(ps => ps.map(p => light[p.id] ? { ...p, photo: light[p.id] } : p));
            }).catch(() => {});
          });
        }

        // Préchauffage cache plans. Les vignettes (bg) sont volumineuses et débordent
        // silencieusement de localStorage pour les gros projets (ex: OGEC) → on s'appuie
        // sur IndexedDB (quota en Go) : lecture cache d'abord (instantané, zéro réseau),
        // puis fetch réseau UNIQUEMENT pour les vignettes encore absentes, qu'on persiste
        // ensuite dans IndexedDB pour les sessions suivantes.
        const missingPlanIds = [...new Set(allMerged.flatMap(p =>
          (p.planLibrary || []).filter(pl => !pl.bg).map(pl => pl.id)
        ))];
        // Applique un map plat { planId: bg } à l'état en mémoire (planLibrary + loc.planBg)
        // Utilise la forme fonctionnelle de setProjets pour garantir qu'on opère toujours
        // sur l'état le plus récent — évite d'écraser les modifications texte de l'utilisateur
        // si applyPlanBgs se déclenche pendant qu'un rendu React est en cours.
        const applyPlanBgs = (bgById) => {
          if (!bgById || !Object.keys(bgById).length) return;
          setProjets(curr => {
            const warmed = curr.map(p => {
              const updatedPlanLib = (p.planLibrary || []).map(pl => ({ ...pl, bg: pl.bg ?? bgById[pl.id] ?? null }));
              const planBgById = new Map(updatedPlanLib.filter(pl => pl.bg).map(pl => [pl.id, pl.bg]));
              return {
                ...p,
                planLibrary: updatedPlanLib,
                visites: (p.visites || []).map(v => ({
                  ...v,
                  localisations: (v.localisations || []).map(loc => {
                    if (!loc.planId || loc.planBg) return loc;
                    const bg = planBgById.get(loc.planId);
                    return bg ? { ...loc, planBg: bg } : loc;
                  }),
                })),
              };
            });
            saveLocalCache(warmed);
            return warmed;
          });
        };
        // Démarrage : UNIQUEMENT le cache de l'appareil (IndexedDB, instantané, zéro réseau).
        // Plus de téléchargement des fonds de TOUS les plans de TOUS les projets (retour Thomas
        // 16/11 « ça rame ») : des dizaines de Mo à chaque ouverture de l'app. Les fonds d'un
        // projet sont chargés quand on OUVRE ce projet (hydratePlanLibrary, par paquets), puis
        // gardés dans IndexedDB pour les sessions suivantes.
        if (missingPlanIds.length) {
          getPlanThumbs(missingPlanIds).then(applyPlanBgs).catch(() => {});
        }
      })
      .catch((e) => {
        console.error('Erreur chargement projets:', e);
        setLoadError(e?.message || 'Erreur de connexion à Supabase');
      })
      .finally(() => setRemoteLoaded(true));
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    if (!userModified.current) return;
    // Mode visite (V3) : la sync distante est volontairement suspendue. Le cache local (500 ms)
    // et la boîte noire continuent → aucune donnée en péril, mais aucun aller-retour réseau sur
    // une connexion de chantier instable. La sync se fera en fin de visite (setVisitMode(false)).
    if (syncPausedRef.current) { onSyncStatus?.('paused'); return; }
    onSyncStatus?.('saving');
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      if (savingRef.current) return;
      if (!dirtyIds.current.size) { onSyncStatus?.('ok'); return; } // nothing to save — reset spinner
      savingRef.current = true;
      const ids = new Set(dirtyIds.current);
      dirtyIds.current.clear();
      syncDirtyMirror();
      const ok = await saveData(projets, onSyncStatus, ids);
      // Copie du texte des visites modifiées sur le Drive (à côté des photos), même si la synchro a échoué.
      scheduleVisitTextBackup(() => projetsRef.current, ids);
      if (ok) broadcastSaved(ids); // travail à plusieurs : les autres appareils rechargent ce projet
      if (!ok) {
        dirtyIds.current = new Set([...ids, ...dirtyIds.current]); // restore on failure
        syncDirtyMirror();
        // Auto-retry after 15s — covers brief mobile network drops without user action
        clearTimeout(retryRef.current);
        retryRef.current = setTimeout(async () => {
          if (savingRef.current || !dirtyIds.current.size) return;
          savingRef.current = true;
          const retryIds = new Set(dirtyIds.current);
          dirtyIds.current.clear();
          const retryOk = await saveData(projetsRef.current, onSyncStatus, retryIds);
          if (retryOk) broadcastSaved(retryIds);
          if (!retryOk) dirtyIds.current = new Set([...retryIds, ...dirtyIds.current]);
          setPersistedDirtyIds(dirtyIds.current); // refléter l'état après (re)tentative
          syncDirtyMirror();
          savingRef.current = false;
        }, 15000);
      }
      // Persister l'état réel des dirtyIds après la sauvegarde (vidé si succès, restauré sinon).
      setPersistedDirtyIds(dirtyIds.current);
      syncDirtyMirror();
      savingRef.current = false;
    }, 2000);
    return () => clearTimeout(debounceRef.current);
  }, [hydrated, projets]);

  // Background refresh — called by the poll interval and on tab focus restore.
  // Silently merges remote changes when there are no pending local changes.
  const pollRemote = useCallback(async () => {
    if (savingRef.current || dirtyIds.current.size > 0) return;
    if (syncPausedRef.current) return; // mode visite : pas de merge distant pendant la visite
    try {
      const previousRemoteIds = getPersistedRemoteIds();
      // Pierres tombales rafraîchies EN MÊME TEMPS que les projets : une suppression ou une
      // restauration faite sur un autre appareil est prise en compte sans attendre un rechargement.
      const [remotePs] = await Promise.all([loadData(), syncTombstones().catch(() => null)]);
      if (!remotePs.length) return;
      const filteredRemote = remotePs.filter(p => !deletedIdsRef.current.has(p.id));
      const { allMerged, keptLocalIds } = mergeWithLocal(filteredRemote, projetsRef.current, dirtyIds.current, previousRemoteIds, deletedIdsRef.current, getDeletedIds('item'), getDeletedIds('loc'));
      alignBaseWithServer(filteredRemote, allMerged);
      // If local-only plans/locs were found, mark dirty and trigger a save
      if (keptLocalIds.size > 0) {
        keptLocalIds.forEach(id => dirtyIds.current.add(id));
        userModified.current = true;
      }
      // Only re-render if something actually changed — comparé par ID (et non par index :
      // allMerged est trié par nom, l'état local peut être dans un autre ordre, un renommage
      // ou un ajout décalait les index et masquait un vrai changement / forçait un faux re-render).
      const localById = new Map(projetsRef.current.map(p => [p.id, p]));
      const changed = allMerged.length !== projetsRef.current.length
        || allMerged.some(rp => { const lp = localById.get(rp.id); return !lp || lp.updatedAt !== rp.updatedAt; });
      if (changed) setProjets(allMerged);
      // loadData vient de marquer « connu » tout le serveur : on restreint à l'état réellement gardé.
      restrictKnownToState(changed ? allMerged : projetsRef.current);
    } catch (e) {
      // Ignore background refresh errors — no banner shown
    }
  }, []);

  // Plus de poll périodique (économie egress Supabase ~90%). La synchro distante
  // se fait : au chargement de l'app, au retour sur l'app (visibilitychange ≥15s),
  // et à la demande via le bouton "Actualiser" (refreshNow). La sauvegarde locale
  // reste automatique — aucune donnée n'est mise en péril.

  useEffect(() => {
    const flush = () => {
      if (!userModified.current) return;
      if (!dirtyIds.current.size) return; // nothing unsaved — skip to avoid "save ALL" with stale state
      // Boîte noire immédiate avant fermeture (filet ultime indépendant de la sync réseau).
      clearTimeout(snapshotRef.current);
      saveSnapshot(projetsRef.current);
      // Mode visite (V3) : on NE synchronise PAS vers le remote à la fermeture — la boîte noire
      // et le cache local ont déjà sauvegardé. La sync se fera à la fin de visite ou, au pire, au
      // prochain démarrage (le mode visite ne survit pas au reload → sync normale reprend).
      if (syncPausedRef.current) return;
      // Si une sauvegarde tourne déjà, on la laisse finir : ne PAS annuler le debounce ni vider
      // dirtyIds (sinon on ne refléterait pas l'état réel → la boîte « non sauvegardé » se
      // rouvrirait à tort après un reload annulé, cf. bug signalé).
      if (savingRef.current) return;
      clearTimeout(debounceRef.current);
      // Même protocole que le debounce : on vide dirtyIds de façon optimiste et on PERSISTE cet
      // état (synchrone, localStorage) → après un reload annulé OU un vrai reload, la boîte ne se
      // rouvre plus à tort et l'état persisté est cohérent. En cas d'échec réseau on RESTAURE
      // dirtyIds + l'état persisté : la donnée n'est jamais perdue (saveSnapshot + cache local la
      // conservent, et la prochaine sauvegarde la renverra).
      savingRef.current = true;
      const ids = new Set(dirtyIds.current);
      dirtyIds.current.clear();
      setPersistedDirtyIds(dirtyIds.current);
      const restore = () => {
        dirtyIds.current = new Set([...ids, ...dirtyIds.current]);
        setPersistedDirtyIds(dirtyIds.current);
      };
      Promise.resolve(saveData(projetsRef.current, onSyncStatus, ids))
        .then((ok) => { if (!ok) restore(); savingRef.current = false; })
        .catch(() => { restore(); savingRef.current = false; });
    };
    // Avertir avant de quitter S'IL RESTE des modifs non synchronisées (fenêtre debounce 2 s
    // ou sync en échec) — empêche la fermeture qui faisait perdre le travail PC non sauvé.
    const warnUnsaved = (e) => {
      if (dirtyIds.current.size > 0) { e.preventDefault(); e.returnValue = ''; return ''; }
    };
    let hiddenAt = null;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        flush(); // save before backgrounding (iOS reliability)
      } else if (document.visibilityState === 'visible') {
        // Refresh from server when coming back after ≥15s away (cross-device sync)
        if (hiddenAt && Date.now() - hiddenAt >= 15000) pollRemote();
        hiddenAt = null;
      }
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('beforeunload', warnUnsaved);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('beforeunload', warnUnsaved);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pollRemote]);

  const pushHistory = () => {
    historyRef.current = [...historyRef.current.slice(-(MAX_HISTORY - 1)), projetsRef.current];
  };

  // upd peut être un objet OU une fonction (prev) => patch. La forme fonctionnelle recalcule
  // le patch à partir de l'état LE PLUS RÉCENT → deux mises à jour rapprochées de champs
  // différents (ex : participants + tableauRecap auto-généré sur la page de garde) ne
  // s'écrasent plus mutuellement (le participant qui « disparaît puis réapparaît »).
  const updateProjet = (id, upd) => {
    pushHistory();
    dirtyIds.current.add(id);
    userModified.current = true;
    setProjets((ps) => ps.map((p) => p.id === id
      ? { ...p, ...(typeof upd === 'function' ? upd(p) : upd), updatedAt: new Date().toISOString() }
      : p));
  };

  // Restaure une observation depuis la bibliothèque « Récupération » (filet demandé par Thomas).
  // Ré-insère l'item dans sa zone d'origine SI le projet / la visite / la zone existent encore.
  // Passe par updateProjet → marque dirty + sauvegarde normale (aucune logique de sync dupliquée).
  // Applique une restauration (corbeille / récupération) aux zones d'UNE visite. `fn(locs)` est
  // une fonction PURE (lib/trash.js, lib/annotRecovery.js) → { locs, ok, liftIds }. Les pierres
  // tombales sont levées AVANT la ré-insertion, sinon la prochaine fusion re-supprimerait aussitôt
  // l'élément restauré. Passe par updateProjet → sauvegarde normale (aucune logique dupliquée).
  const applyVisitRecovery = (projectId, visiteId, fn) => {
    const proj = projetsRef.current.find(p => p.id === projectId);
    if (!proj) return { ok: false, reason: 'project' };
    const visite = (proj.visites || []).find(v => v.id === visiteId);
    if (!visite) return { ok: false, reason: 'visite' };
    const res = fn(visite.localisations || []);
    if (!res.ok) return res;
    (res.liftIds || []).forEach(id => liftTombstone(id)); // local + serveur (partagé entre appareils)
    if (res.locs !== visite.localisations) {
      updateProjet(projectId, (p) => ({
        visites: (p.visites || []).map(v => v.id !== visiteId ? v : { ...v, localisations: fn(v.localisations || []).locs }),
      }));
    }
    return res;
  };

  // Zone d'origine disparue → l'observation est remise dans une zone recréée du même nom.
  const restoreObservation = (entry) => {
    if (!entry?.item || !entry.projectId) return { ok: false, reason: 'invalid' };
    return applyVisitRecovery(entry.projectId, entry.visiteId, locs => restoreItemInLocs(locs, entry));
  };

  // Historique serveur : rétablit le TEXTE d'une version précédente d'une observation. Le texte
  // remplacé reste dans l'historique serveur ET est copié dans la corbeille de l'appareil.
  const restoreItemText = (entry) => {
    if (!entry?.item || !entry.projectId) return { ok: false, reason: 'invalid' };
    const res = applyVisitRecovery(entry.projectId, entry.visiteId, locs => restoreItemTextInLocs(locs, entry));
    if (res?.replaced && res.previous) {
      const proj = projetsRef.current.find(p => p.id === entry.projectId);
      addDeletedItem({ ...res.previous, id: crypto.randomUUID(), photos: [] }, {
        projectId: entry.projectId, projectNom: proj?.nom ?? '', visiteId: entry.visiteId, locId: res.zone?.id, locNom: res.zone?.nom ?? '',
      }).catch(() => {});
    }
    return res;
  };

  // Photos retrouvées dans Storage (lien effacé, fichier intact) : re-reliées en base, puis ajoutées
  // à l'écran si les photos de l'observation sont déjà chargées (sinon elles arrivent au chargement).
  const restoreStoragePhotos = async (projectId, itemId, files) => {
    const rows = await relinkStoragePhotos(itemId, files);
    if (!rows.length) return { ok: false, added: 0 };
    setProjets(ps => ps.map(p => p.id !== projectId ? p : {
      ...p,
      visites: (p.visites || []).map(v => ({
        ...v,
        localisations: (v.localisations || []).map(l => ({
          ...l,
          items: (l.items || []).map(it => {
            if (it.id !== itemId || !it._photosHydrated) return it;
            const have = new Set((it.photos || []).map(ph => ph.storage_url).filter(Boolean));
            const add = rows.filter(r => !have.has(r.storage_url))
              .map(r => ({ _id: r.id, id: r.id, name: r.name, storage_url: r.storage_url, data: r.url }));
            return add.length ? { ...it, photos: [...(it.photos || []), ...add] } : it;
          }),
        })),
      })),
    }));
    return { ok: true, added: rows.length };
  };

  // Corbeille : zone supprimée ou fusionnée (« annuler la fusion »), avec plans et observations.
  const restoreZone = (entry) => {
    if (!entry?.loc || !entry.projectId) return { ok: false, reason: 'invalid' };
    return applyVisitRecovery(entry.projectId, entry.visiteId, locs => restoreZoneInLocs(locs, entry));
  };

  // Corbeille : annotations disparues du plan d'une zone (retrouvées dans la boîte noire).
  const restoreLostAnnots = (entry) => {
    if (!entry?.projectId) return { ok: false, reason: 'invalid' };
    return applyVisitRecovery(entry.projectId, entry.visiteId, locs => {
      const r = applyLostAnnots(locs, entry);
      return { ...r, ok: true, already: !r.added };
    });
  };

  // Remet les annotations de plan perdues lors d'une fusion de zones (lib/annotRecovery.js,
  // trouvées dans la boîte noire). ADDITIF uniquement ; passe par updateProjet → sauvegarde normale.
  const restoreZoneAnnotations = (entries) => {
    if (!entries?.length) return { added: 0 };
    const { added } = applyAnnotRecovery(projetsRef.current, entries);
    if (!added) return { added: 0 };
    for (const pid of new Set(entries.map(e => e.projectId))) {
      updateProjet(pid, (prev) => ({ visites: applyAnnotRecovery([prev], entries).projets[0].visites }));
    }
    return { added };
  };

  const deleteProjet = (id) => {
    pushHistory();
    userModified.current = true;
    deletedIdsRef.current.add(id); // empêche pollRemote de le restaurer avant que saveRemote supprime en DB
    setProjets((ps) => ps.filter((p) => p.id !== id));
    // Suppression immédiate sur Supabase — contourne la garde anti-mass-delete
    // qui bloquerait la suppression de plusieurs projets d'affilée.
    deleteRemoteProjet(id);
  };

  // Suppression d'un plan de la bibliothèque.
  // ⚠️ INCIDENT 06/11/2026 (Grasse) : la bibliothèque est COMMUNE à toutes les visites ; supprimer
  // les anciens plans depuis la DET 6 les retirait aussi des DET précédentes. Désormais, depuis une
  // visite (`visiteId`) : si une AUTRE visite utilise encore le plan, il est seulement retiré de
  // CETTE visite (zones détachées + masqué de sa bibliothèque via `hiddenPlans`) et reste intact
  // pour les autres. Il n'est réellement supprimé (base comprise) que si plus aucune autre visite
  // ne s'en sert. Sans `visiteId` (appel historique) : suppression réelle, comme avant.
  // `planIdOrIds` : un id ou une LISTE (« Tout supprimer », PDF entier) → une seule mise à jour
  // d'état et une seule sauvegarde au lieu d'une par plan (retour Thomas 06/11 : « temps de
  // réaction un peu long », suppression une par une).
  const deletePlanFromLibrary = (projectId, planIdOrIds, visiteId = null) => {
    const ids = [...new Set([].concat(planIdOrIds || []).filter(Boolean))];
    if (!ids.length) return null;
    const proj = projetsRef.current.find(p => p.id === projectId);
    const usedElsewhere = (id) => !!visiteId && !!proj && (proj.visites || []).some(v => v.id !== visiteId && visitUsesPlan(v, id));
    const hideIds = new Set(ids.filter(usedElsewhere));
    const delIds = new Set(ids.filter(id => !hideIds.has(id)));
    pushHistory();
    dirtyIds.current.add(projectId);
    userModified.current = true;
    // Purge la référence dans toutes les zones (plan principal + extraPlans) pour éviter
    // des onglets « Plan » fantômes qui réapparaissent à chaque rechargement.
    const scrubLoc = (l) => {
      const next = { ...l, extraPlans: (l.extraPlans || []).filter(ep => !delIds.has(ep.planId)) };
      if (delIds.has(l.planId)) { next.planId = null; next.planBg = null; next.planData = null; next.planAnnotations = null; }
      return next;
    };
    setProjets(ps => ps.map(p => p.id !== projectId ? p : {
      ...p,
      updatedAt: new Date().toISOString(),
      planLibrary: delIds.size ? (p.planLibrary || []).filter(pl => !delIds.has(pl.id)) : p.planLibrary,
      visites: (p.visites || []).map(v => {
        let nv = delIds.size ? { ...v, localisations: (v.localisations || []).map(scrubLoc) } : v;
        // Encore utilisés par une autre visite : seulement retirés de CELLE-CI.
        if (v.id === visiteId && hideIds.size) {
          for (const id of hideIds) nv = detachPlanFromVisit(nv, id);
          nv = { ...nv, hiddenPlans: [...new Set([...(v.hiddenPlans || []), ...hideIds])] };
        }
        return nv;
      }),
    }));
    for (const id of delIds) deleteRemotePlan(projectId, id);
    return delIds.size ? (hideIds.size ? 'mixed' : 'deleted') : 'hidden';
  };

  // Corbeille : remet dans une visite des plans qui en avaient été retirés (hiddenPlans).
  const unhidePlansInVisit = (projectId, visiteId, planIds) => {
    const ids = new Set(planIds || []);
    if (!ids.size) return { ok: false };
    updateProjet(projectId, (p) => ({
      visites: (p.visites || []).map(v => v.id !== visiteId ? v : { ...v, hiddenPlans: (v.hiddenPlans || []).filter(id => !ids.has(id)) }),
    }));
    return { ok: true, added: ids.size };
  };

  // Corbeille : remet des plans SUPPRIMÉS de la bibliothèque (incident 06/11/2026, lib/planRecovery).
  //   • image : vignette d'origine (cache de l'appareil, taille EXACTE → annotations au pixel près),
  //     sinon reconstruite depuis l'image HD conservée dans le stockage ;
  //   • ligne du plan recréée en base avec son id d'ORIGINE (les observations qui y pointent se
  //     ré-affichent seules) ;
  //   • zones des visites `visiteIds` re-reliées (additif, cf. relinkDeletedPlans) ;
  //   • visites `hideInVisiteIds` (ex. la DET où les nouveaux plans ont remplacé les anciens) :
  //     plans masqués de leur bibliothèque.
  // → { ok, restored, relinked, missing: [noms sans image retrouvable] }
  const restoreDeletedPlans = async (projectId, { plans, planIds, visiteIds = [], hideInVisiteIds = [] }) => {
    const proj = projetsRef.current.find(p => p.id === projectId);
    if (!proj) return { ok: false };
    const want = (plans || []).filter(p => (planIds || []).includes(p.id) && !(proj.planLibrary || []).some(pl => pl.id === p.id));
    if (!want.length) return { ok: true, restored: 0, relinked: 0, missing: [] };
    const thumbs = await getPlanThumbs(want.map(p => p.id)).catch(() => ({}));
    const rows = [], missing = [];
    let n = (proj.planLibrary || []).length;
    for (const p of want) {
      const nom = p.nom || 'Plan restauré';
      const hd = await fetchStoredPlanHd(projectId, p.id);
      let bg = typeof thumbs[p.id] === 'string' && thumbs[p.id].startsWith('data:') ? thumbs[p.id] : null;
      if (!bg && hd) bg = await downscaleDataUrl(hd, 2400);
      if (!bg) { missing.push(nom); continue; }
      rows.push({ id: p.id, nom, bg, data: hd ? `plans/${projectId}/${p.id}.webp` : null, sort_order: n++ });
    }
    if (!rows.length) return { ok: false, restored: 0, relinked: 0, missing };
    if (!(await restorePlanRows(projectId, rows))) return { ok: false, restored: 0, relinked: 0, missing };
    const ids = rows.map(r => r.id);
    // Compte calculé sur l'état actuel (le patch fonctionnel ci-dessous s'applique plus tard).
    const { relinked } = relinkDeletedPlans(proj.visites || [], plans, ids, visiteIds);
    updateProjet(projectId, (prev) => {
      const r = relinkDeletedPlans(prev.visites || [], plans, ids, visiteIds);
      const hide = new Set(hideInVisiteIds);
      return {
        planLibrary: [...(prev.planLibrary || []), ...rows.filter(x => !(prev.planLibrary || []).some(pl => pl.id === x.id)).map(x => ({ id: x.id, nom: x.nom, bg: x.bg, data: null }))],
        visites: r.visites.map(v => hide.has(v.id) ? { ...v, hiddenPlans: [...new Set([...(v.hiddenPlans || []), ...ids])] } : v),
      };
    });
    return { ok: true, restored: rows.length, relinked, missing };
  };

  const addProjet = (data) => {
    pushHistory();
    userModified.current = true;
    const visitId = crypto.randomUUID();
    const projet = {
      id: crypto.randomUUID(),
      nom: data.nom,
      adresse: data.adresse ?? '',
      maitreOuvrage: data.maitreOuvrage ?? '',
      // Ingénieurs au niveau projet (initiales « SV, TCM ») : le projet arrive directement
      // dans « Mes projets » dès la création, indépendamment des ingénieurs de visite.
      ingenieurs: data.ingenieurs ?? '',
      photo: data.photo ?? null,
      statut: 'en_cours',
      planLibrary: [],
      updatedAt: new Date().toISOString(),
      visites: [{
        id: visitId,
        label: 'Visite 1',
        dateVisite: null,
        participants: [],
        tableauRecap: [],
        photosParLigne: 2,
        plansEnFin: false,
        rapportPageBreaks: [],
        localisations: [],
      }],
    };
    dirtyIds.current.add(projet.id);
    setProjets((ps) => [...ps, projet]);
    return projet;
  };

  // REPLI HORS-LIGNE : réinjecte les octets photos depuis le cache IndexedDB (offlineCache)
  // dans l'état React. Une photo substituée est marquée _offlineCached (slimLoc ne persiste
  // pas son base64 en localStorage — re-remplissable d'ici). Un item n'est marqué
  // _photosHydrated que si TOUTES ses photos ont des octets utilisables → sinon une
  // hydratation réseau ultérieure pourra compléter.
  const applyOfflineCacheToProject = async (projectId, visiteId = null) => {
    const projet = projetsRef.current.find(p => p.id === projectId);
    if (!projet) return;
    const needsBytes = (ph) => !(typeof ph.data === 'string' && ph.data.startsWith('data:'));
    const wantedIds = (projet.visites || [])
      .filter(v => !visiteId || v.id === visiteId)
      .flatMap(v => (v.localisations || []).flatMap(l => (l.items || []).flatMap(i =>
        (i.photos || []).filter(ph => ph._id && needsBytes(ph)).map(ph => ph._id))));
    if (!wantedIds.length) return;
    const cached = await getCachedPhotoData(wantedIds);
    if (!Object.keys(cached).length) return;
    setProjets(ps => ps.map(p => {
      if (p.id !== projectId) return p;
      return {
        ...p,
        visites: (p.visites || []).map(v => {
          if (visiteId && v.id !== visiteId) return v;
          return {
            ...v,
            localisations: (v.localisations || []).map(loc => ({
              ...loc,
              items: (loc.items || []).map(item => {
                const photos = (item.photos || []).map(ph =>
                  ph._id && needsBytes(ph) && cached[ph._id]
                    ? { ...ph, data: cached[ph._id], _offlineCached: true }
                    : ph);
                const allUsable = photos.length > 0 && photos.every(ph => typeof ph.data === 'string' && ph.data.startsWith('data:'));
                return { ...item, photos, ...(allUsable ? { _photosHydrated: true } : {}) };
              }),
            })),
          };
        }),
      };
    }));
  };

  // PRÉ-TÉLÉCHARGEMENT HORS-LIGNE d'un projet (« Mes projets ») : hydrate les métadonnées et
  // les plans (persistés en IndexedDB par les flux existants), puis télécharge les octets de
  // chaque photo pas encore en cache (par petits lots — ne bloque pas l'UI). Best-effort :
  // toute erreur réseau est ignorée, le prochain passage reprendra où on en était.
  const precacheProjectOffline = async (projectId) => {
    let freshMap = null;
    try {
      freshMap = await hydratePhotos(projectId);
      const lm = await hydratePlanLibrary(projectId);
      await hydratePlans(projectId, lm);
    } catch { /* hydratation best-effort */ }
    // Photos à télécharger = UNION de la carte fraîche renvoyée par hydratePhotos (l'état
    // React n'est pas encore committé à cet instant) et des photos déjà dans l'état
    // (items hydratés lors d'une session/navigation précédente).
    const byId = new Map();
    if (freshMap) {
      for (const photos of Object.values(freshMap)) {
        for (const ph of photos) if (ph.id && ph.data) byId.set(ph.id, ph.data);
      }
    }
    const projet = projetsRef.current.find(p => p.id === projectId);
    for (const v of (projet?.visites || [])) {
      for (const l of (v.localisations || [])) {
        for (const i of (l.items || [])) {
          for (const ph of (i.photos || [])) {
            if (ph._id && ph.data && !byId.has(ph._id)) byId.set(ph._id, ph.data);
          }
        }
      }
    }
    const all = [...byId.entries()];
    if (!all.length) return;
    const alreadyCached = await getCachedPhotoIds(all.map(([id]) => id));
    const todo = all.filter(([id]) => !alreadyCached.has(id));
    const CHUNK = 3;
    for (let i = 0; i < todo.length; i += CHUNK) {
      await Promise.all(todo.slice(i, i + CHUNK).map(async ([id, data]) => {
        const dataUrl = data.startsWith('data:') ? data : await fetchAsDataUrl(data);
        if (dataUrl) await cachePhoto(id, projectId, dataUrl);
      }));
    }
  };

  // Charge les photos d'un projet. Si visiteId fourni, charge uniquement cette visite
  // et skip les items déjà hydratés — permet le lazy loading par visite.
  const hydratePhotos = async (projectId, visiteId = null) => {
    const projet = projetsRef.current.find(p => p.id === projectId);
    if (!projet) return;

    const targetVisites = visiteId
      ? (projet.visites || []).filter(v => v.id === visiteId)
      : (projet.visites || []);

    const itemIds = targetVisites.flatMap(v =>
      (v.localisations || []).flatMap(l =>
        (l.items || []).filter(i => !i._photosHydrated).map(i => i.id)
      )
    );
    if (!itemIds.length) return; // Tout déjà hydraté

    let photosMap = null;
    try { photosMap = await loadProjectPhotos(itemIds); } catch { photosMap = null; }
    if (photosMap === null) {
      // Réseau absent (mode hors-ligne) → REPLI : réinjecter les octets depuis le cache
      // IndexedDB (offlineCache), rempli par le pré-téléchargement des projets de l'ingénieur.
      // Les photos y sont indexées par _id (conservé dans le cache localStorage par slimLoc).
      await applyOfflineCacheToProject(projectId, visiteId);
      return;
    }

    // Ids de TOUTES les photos lues en base (toutes observations confondues).
    const dbPhotoIds = new Set(Object.values(photosMap).flat().map(x => x?.id).filter(Boolean));
    setProjets(ps => ps.map(p => {
      if (p.id !== projectId) return p;
      return {
        ...p,
        visites: (p.visites || []).map(v => {
          if (visiteId && v.id !== visiteId) return v; // Skip les autres visites
          return {
            ...v,
            localisations: (v.localisations || []).map(loc => ({
              ...loc,
              items: (loc.items || []).map(item => {
                if (item._photosHydrated) return item; // Déjà hydraté
                // Preserve annotated data URL and annotSizeScale from local cache — Supabase
                // only stores annotated_storage_url (signed URL) which may be null if the
                // upload failed or if the photo predates the annotation feature. Without this,
                // a page reload before the upload completes permanently loses ph.annotated.
                // Correspondance avec la photo locale : par id de ligne DB (_id, fiable) puis
                // par nom en repli. Sert à préserver les champs LOCAUX non stockés en DB.
                const existingById = new Map(
                  (item.photos || []).filter(p => p._id).map(p => [p._id, p])
                );
                const existingByName = new Map(
                  (item.photos || []).filter(p => p.name).map(p => [p.name, p])
                );
                return {
                  ...item,
                  _photosHydrated: true,
                  photos: photosMap[item.id]
                    ? [...photosMap[item.id].map(ph => {
                        const existing = existingById.get(ph.id) ?? existingByName.get(ph.name);
                        // Réglages d'affichage rapport (recadrage + orientation portrait) ET
                        // métadonnées d'échelle des annotations (annotW/H + annotSizeScale) :
                        // source DURABLE = magasin photoPrefs indexé par id de ligne (survit au
                        // reload quoi qu'il arrive) ; repli sur la photo locale en mémoire.
                        const pref = getPhotoPref(ph.id) || {};
                        return {
                          name:           ph.name ?? '',
                          data:           ph.data ?? null,
                          storage_url:    ph.storage_url ?? null,
                          annotated:      ph.annotated ?? existing?.annotated ?? null,
                          // annotations : repli sur la valeur locale si la lecture DB n'en
                          // renvoie pas (chargement partiel, écriture en cours) — sinon les
                          // annotations « disparaissaient » jusqu'au prochain rechargement propre.
                          annotations:    ph.annotations ?? existing?.annotations ?? null,
                          // annotW/H + annotSizeScale ne sont PAS en base : on les relit du
                          // magasin durable (photoPrefs) puis de la mémoire locale. Sans ça,
                          // annotSizeScale repassait à null → annotations rendues ÉNORMES.
                          annotW:         pref.annotW ?? existing?.annotW ?? null,
                          annotH:         pref.annotH ?? existing?.annotH ?? null,
                          annotSizeScale: pref.annotSizeScale ?? existing?.annotSizeScale ?? null,
                          cropX:          pref.cropX    ?? existing?.cropX,
                          cropY:          pref.cropY    ?? existing?.cropY,
                          cropZoom:       pref.cropZoom ?? existing?.cropZoom,
                          cropFit:        pref.cropFit  ?? existing?.cropFit,
                          orient:         pref.orient   ?? existing?.orient,
                          _id:            ph.id,
                          _legacy:        ph._legacy ?? false,
                        };
                      }),
                      // ANTI-ORPHELIN (audit #3, Règle N°2) : conserver les photos LOCALES FRAÎCHES
                      // (prises mais dont la LIGNE item_photos n'existe pas encore en base — leur _id
                      // local n'est pas dans le résultat DB). Sans ça, hydratePhotos les JETAIT de
                      // l'état React → saveRemote n'écrivait jamais leur ligne → octets orphelins dans
                      // Storage, invisibles partout. On les garde (celles qui ont des octets : data
                      // ou composite annoté) → saveRemote écrira leur ligne au prochain cycle.
                      // Photo DÉPLACÉE : son id est en base sous l'AUTRE observation → pas gardée ici
                      // (sinon doublon au rechargement — incident 27/11, voir localOrphansToKeep).
                      ...localOrphansToKeep(item.photos, dbPhotoIds)]
                    // La lecture DB ne renvoie rien pour cet item (chargement partiel/timing) :
                    // NE PAS écraser par [] des photos locales déjà présentes (cache hydraté),
                    // sinon les photos annotées « disparaissent » jusqu'au prochain reload propre.
                    // Priorité absolue : zéro perte (Règle N°2).
                    : (item.photos?.length ? item.photos : []),
                };
              }),
            })),
          };
        }),
      };
    }));

    // Préchauffe le cache navigateur pour un affichage instantané des vignettes — MAIS borné.
    // Avant : on décodait en RAM data ET annotated de TOUTES les photos de la visite → pic
    // mémoire (risque d'éviction / onglet tué sur iOS). Désormais : uniquement la variante
    // AFFICHÉE (annotated || data) et plafonné aux premières ; le reste se charge en `lazy`.
    const PREHEAT_MAX = 24;
    const toPreheat = [];
    for (const photos of Object.values(photosMap)) {
      for (const ph of photos) {
        const src = photoShownSrc(ph);
        if (src) toPreheat.push(src);
        if (toPreheat.length >= PREHEAT_MAX) break;
      }
      if (toPreheat.length >= PREHEAT_MAX) break;
    }
    toPreheat.forEach(src => { const i = new Image(); i.src = src; });

    // Migration background : legacy base64 → Storage
    const legacyPhotoIds = [];
    Object.values(photosMap).forEach(photos => {
      photos.forEach(ph => { if (ph._legacy && ph.id) legacyPhotoIds.push(ph.id); });
    });
    if (legacyPhotoIds.length > 0) {
      migratePhotosToStorage(legacyPhotoIds).then(migrated => {
        if (!Object.keys(migrated).length) return;
        setProjets(ps => ps.map(p => {
          if (p.id !== projectId) return p;
          return {
            ...p,
            visites: (p.visites || []).map(v => ({
              ...v,
              localisations: (v.localisations || []).map(loc => ({
                ...loc,
                items: (loc.items || []).map(item => ({
                  ...item,
                  photos: (item.photos || []).map(ph => ({
                    ...ph,
                    data: (ph._id && migrated[ph._id]) ? migrated[ph._id] : ph.data,
                    _legacy: (ph._id && migrated[ph._id]) ? false : ph._legacy,
                  })),
                })),
              })),
            })),
          };
        }));
      }).catch(e => console.warn('Background migration error:', e));
    }

    // Renvoie la carte { itemId: photos } fraîchement chargée : le pré-téléchargement
    // hors-ligne s'en sert DIRECTEMENT (l'état React n'est pas encore committé ici —
    // le lire tout de suite après renverrait les anciennes photos sans data).
    return photosMap;
  };

  const hydratePlans = async (projectId, libraryMap, { force = false } = {}) => {
    const plansMap = await hydratePlansRemote(projectId);

    // First pass: apply what we have from DB and library map.
    // En mode force (bouton Actualiser) : on réapplique le bg de la bibliothèque même
    // si la loc a déjà un planBg, pour corriger les fonds de plan périmés/manquants.
    const locsNeedingPdfRender = new Map(); // planId → Set<locId>
    const resolveBg = (p, planId) =>
      libraryMap?.[planId]?.bg || (p.planLibrary || []).find(pl => pl.id === planId)?.bg || null;
    const resolveData = (p, planId) =>
      libraryMap?.[planId]?.data || (p.planLibrary || []).find(pl => pl.id === planId)?.data || null;
    const firstPass = projetsRef.current.map(p => {
      if (p.id !== projectId) return p;
      return {
        ...p,
        visites: (p.visites || []).map(v => ({
          ...v,
          localisations: (v.localisations || []).map(loc => {
            // Rafraîchir aussi les plans additionnels (extraPlans) dont le bg est dérivé du planId
            const newEPs = (loc.extraPlans || []).map(ep => {
              if (!ep.planId || (!force && ep.planBg)) return ep;
              const epBg = resolveBg(p, ep.planId);
              return epBg ? { ...ep, planBg: epBg, planData: resolveData(p, ep.planId) } : ep;
            });
            const epsChanged = newEPs.some((ep, i) => ep !== (loc.extraPlans || [])[i]);
            const withEPs = epsChanged ? { ...loc, extraPlans: newEPs } : loc;

            const fromDb = plansMap?.[loc.id];
            if (fromDb) return { ...withEPs, planBg: fromDb.planBg ?? withEPs.planBg, planData: fromDb.planData ?? withEPs.planData };
            if (loc.planId && (force || !loc.planBg)) {
              const libBg = resolveBg(p, loc.planId);
              if (libBg) {
                // _planDirty seulement quand on remplit un bg manquant (évite un ré-upload
                // inutile lors d'un simple rafraîchissement forcé d'une loc déjà hydratée)
                return loc.planBg
                  ? { ...withEPs, planBg: libBg, planData: resolveData(p, loc.planId) }
                  : { ...withEPs, planBg: libBg, planData: resolveData(p, loc.planId), _planDirty: true };
              }
              // Queue for PDF rendering fallback
              if (!locsNeedingPdfRender.has(loc.planId)) locsNeedingPdfRender.set(loc.planId, new Set());
              locsNeedingPdfRender.get(loc.planId).add(loc.id);
            }
            return withEPs;
          }),
        })),
      };
    });
    setProjets(firstPass);
    saveLocalCache(firstPass);

    // Second pass: for plans with no bg anywhere, try fetching PDF data and rendering
    if (locsNeedingPdfRender.size === 0) return;
    const renderedBgs = new Map(); // planId → { bg, data }
    for (const planId of locsNeedingPdfRender.keys()) {
      try {
        const fetched = await fetchPlanData(planId);
        if (!fetched) continue;
        const bg = fetched.bg || (fetched.data ? await renderPdfPage(fetched.data, 1) : null);
        if (bg) renderedBgs.set(planId, { bg, data: fetched.data ?? null });
      } catch {}
    }
    if (renderedBgs.size === 0) return;

    // Compute inline so we can call saveLocalCache in the same pass — critical to persist
    // the rendered thumbnail to localStorage. Without this, the PDF re-renders from scratch
    // on every session reload (10s+ delay each time).
    const withRendered = projetsRef.current.map(p => {
      if (p.id !== projectId) return p;
      return {
        ...p,
        planLibrary: (p.planLibrary || []).map(pl => {
          const r = renderedBgs.get(pl.id);
          return r ? { ...pl, bg: r.bg ?? pl.bg, data: r.data ?? pl.data } : pl;
        }),
        visites: (p.visites || []).map(v => ({
          ...v,
          localisations: (v.localisations || []).map(loc => {
            if (!loc.planId || loc.planBg) return loc;
            const r = renderedBgs.get(loc.planId);
            if (!r) return loc;
            return { ...loc, planBg: r.bg, planData: r.data, _planDirty: true };
          }),
        })),
      };
    });
    setProjets(withRendered);
    saveLocalCache(withRendered);
    // Persiste les vignettes re-rendues dans IndexedDB (évite un re-rendu PDF coûteux
    // à chaque session — le re-rendu pouvait prendre 10s+).
    setPlanThumbs(Object.fromEntries([...renderedBgs].map(([id, v]) => [id, v.bg])));
  };

  // RÉPARATION DES FONDS MANQUANTS (lib/planRepair.js — Voltaire 16/11 : miniatures grises) :
  // plans de la bibliothèque toujours SANS fond après le chargement → reconstruits depuis le cache
  // de l'appareil, l'image HD du stockage ou la page du PDF source. Le projet est marqué « à
  // synchroniser » : la sauvegarde normale renvoie ces fonds en base (saveRemote envoie le bg des
  // plans qui n'en ont pas en base) → réparé pour tous. Une fois par projet et par session, en
  // arrière-plan (n'attend pas : l'affichage du reste n'est pas retardé).
  const bgRepairTried = useRef(new Set());
  const repairMissingPlanBgs = async (projectId, justLoaded = null) => {
    if (bgRepairTried.current.has(projectId)) return;
    const proj = projetsRef.current.find(p => p.id === projectId);
    // justLoaded : fonds que le chargement vient d'apporter (l'état n'est peut-être pas encore à jour).
    const missing = (proj?.planLibrary || []).filter(pl => pl?.id && !pl.bg && !justLoaded?.[pl.id]?.bg).map(pl => ({ id: pl.id, nom: pl.nom }));
    if (!missing.length) return;
    bgRepairTried.current.add(projectId);
    const bgs = await repairPlanBgs(missing, {
      fromCache: (ids) => getPlanThumbs(ids),
      fromHd: (id) => fetchStoredPlanHd(projectId, id),
      downscale: (d) => downscaleDataUrl(d, 2400),
      pdfOf: (base) => fetchPlanPdfByBase(projectId, base),
      renderPage: (pdf, n) => renderPdfPage(pdf, n),
    });
    const ids = Object.keys(bgs);
    logEvent('plans.bgRepair', { projet: projectId, missing: missing.length, repaired: ids.length });
    if (!ids.length) return;
    try { setPlanThumbs(bgs); } catch { /* best-effort */ }
    dirtyIds.current.add(projectId);
    userModified.current = true;
    setProjets(ps => ps.map(p => {
      if (p.id !== projectId) return p;
      return {
        ...p,
        updatedAt: new Date().toISOString(),
        planLibrary: (p.planLibrary || []).map(pl => (!pl.bg && bgs[pl.id] ? { ...pl, bg: bgs[pl.id] } : pl)),
        visites: (p.visites || []).map(v => ({
          ...v,
          localisations: (v.localisations || []).map(loc => (loc.planId && !loc.planBg && bgs[loc.planId] ? { ...loc, planBg: bgs[loc.planId] } : loc)),
        })),
      };
    }));
  };

  const hydratePlanLibraryInner = async (projectId, { force = false } = {}) => {
    // Skip remote fetch if every plan already has bg in memory (from localStorage or previous fetch)
    // — sauf en mode force (bouton Actualiser) : on veut alors rafraîchir depuis le serveur,
    // car projetsRef.current peut être périmé juste après un poll (mise à jour via useEffect).
    const proj = projetsRef.current.find(p => p.id === projectId);
    const plans = proj?.planLibrary || [];
    if (!force && plans.length > 0 && plans.every(pl => pl.bg != null)) {
      return Object.fromEntries(plans.map(pl => [pl.id, { bg: pl.bg, data: pl.data ?? null }]));
    }

    const plansMap = await hydratePlanLibraryRemote(projectId);
    if (!plansMap || !Object.keys(plansMap).length) return plansMap || {};
    // Build updated list inline and also fill loc.planBg in the same pass so both
    // planLibrary[].bg and loc.planBg are persisted to localStorage together.
    // Without this, loc.planBg is only set by hydratePlans (in-memory) and never reaches
    // localStorage, causing a blank thumbnail on every session open until hydratePlans fires.
    const updatedPs = projetsRef.current.map(p => {
      if (p.id !== projectId) return p;
      const updatedPlanLib = (p.planLibrary || []).map(pl => {
        const fetched = plansMap[pl.id];
        if (!fetched) return pl;
        return { ...pl, bg: fetched.bg ?? pl.bg, data: fetched.data ?? pl.data };
      });
      const planBgById = new Map(updatedPlanLib.filter(pl => pl.bg).map(pl => [pl.id, pl.bg]));
      return {
        ...p,
        planLibrary: updatedPlanLib,
        visites: (p.visites || []).map(v => ({
          ...v,
          localisations: (v.localisations || []).map(loc => {
            if (!loc.planId || (!force && loc.planBg)) return loc;
            const bg = planBgById.get(loc.planId);
            return bg ? { ...loc, planBg: bg } : loc;
          }),
        })),
      };
    });
    setProjets(updatedPs);
    saveLocalCache(updatedPs);
    // Persiste les vignettes dans IndexedDB (durable, contrairement à localStorage qui
    // déborde) → chargement instantané dès la session suivante.
    setPlanThumbs(Object.fromEntries(
      Object.entries(plansMap).filter(([, v]) => v?.bg).map(([id, v]) => [id, v.bg])
    ));
    return plansMap; // { planId: { bg, data } }
  };

  const hydratePlanLibrary = async (projectId, { force = false } = {}) => {
    const out = await hydratePlanLibraryInner(projectId, { force });
    // Après le chargement : fonds toujours manquants → réparation en arrière-plan.
    repairMissingPlanBgs(projectId, out).catch(() => {});
    return out;
  };

  const undo = useCallback(() => {
    if (!historyRef.current.length) return false;
    const prev = historyRef.current[historyRef.current.length - 1];
    historyRef.current = historyRef.current.slice(0, -1);
    userModified.current = true;
    // Marquer dirty les projets qui diffèrent entre l'état actuel et l'état restauré
    const currMap = new Map(projetsRef.current.map(p => [p.id, p]));
    for (const p of prev) {
      const curr = currMap.get(p.id);
      if (!curr || curr.updatedAt !== p.updatedAt) dirtyIds.current.add(p.id);
      // Undo d'une suppression : on LÈVE le tombstone (local ET serveur) du projet restauré,
      // sinon il serait re-filtré / non re-poussé (et donc « re-supprimé ») au prochain chargement.
      if (deletedIdsRef.current.has(p.id)) {
        deletedIdsRef.current.delete(p.id);
        removePersistedDeletedId(p.id);
        removeDeletedChantierTombstone(p.id);
      }
    }
    setProjets(prev);
    return true;
  }, []);

  const canUndo = () => historyRef.current.length > 0;

  // Synchro distante à la demande (bouton "Actualiser"). Renvoie une promesse
  // pour permettre l'affichage d'un spinner. Sans effet si une sauvegarde est
  // en cours ou si des modifs locales sont en attente (pollRemote s'auto-protège).
  const refreshNow = useCallback(() => pollRemote(), [pollRemote]);

  // Restauration depuis la boîte noire — déclenchée UNIQUEMENT par l'utilisateur (bandeau).
  // Restaure le texte/structure des projets détectés comme perdus, remet les items en
  // "photos non hydratées" (les photos se rechargent depuis Storage via storage_url), et
  // marque les projets dirty pour qu'ils soient re-poussés vers Supabase.
  // Restauration depuis la boîte noire — ADDITIVE (retour Thomas 06/11 : « à chaque fois j'ai peur
  // que ça m'écrase des trucs »). Avant, le projet entier était REMPLACÉ par la sauvegarde (tout ce
  // qui avait été écrit depuis, ici ou ailleurs, était perdu). Désormais l'utilisateur voit la liste
  // des différences (lib/backupDiff.js) et seuls les éléments COCHÉS sont ajoutés :
  //   selection = [{ projectId, entries }] (entrées de diffBackup).
  //   • projet disparu : remis tel que dans la sauvegarde (comme avant) ;
  //   • visites / zones / observations absentes : remises avec leurs identifiants d'origine ;
  //   • texte repris : remplace le texte actuel, qui part dans la corbeille de l'appareil.
  const restoreFromBackup = useCallback((selection = []) => {
    const rec = backupRecovery;
    if (!rec?.snapshot?.data?.length) { setBackupRecovery(null); return { ok: false }; }
    const snapById = new Map(rec.snapshot.data.filter(p => p?.id).map(p => [p.id, p]));
    const tomb = { item: getDeletedIds('item') || new Set(), loc: getDeletedIds('loc') || new Set() };
    const resetPhotos = (p) => ({
      ...p,
      visites: (p.visites || []).map(v => ({
        ...v,
        localisations: (v.localisations || []).map(loc => ({
          ...loc,
          items: (loc.items || []).map(it => ({ ...it, _photosHydrated: false })),
        })),
      })),
    });
    let added = 0;
    for (const { projectId, entries } of (selection || [])) {
      const picked = (entries || []).filter(e => !e.info);
      if (!picked.length) continue;
      const cur = projetsRef.current.find(p => p.id === projectId);
      if (!cur) {
        // Projet entier absent : remis tel que dans la sauvegarde (choix explicite).
        if (!picked.some(e => e.kind === 'project') || !snapById.has(projectId)) continue;
        pushHistory();
        userModified.current = true;
        setProjets(curr => curr.some(p => p.id === projectId) ? curr
          : [...curr, { ...resetPhotos(snapById.get(projectId)), updatedAt: new Date().toISOString() }]);
        dirtyIds.current.add(projectId);
        if (deletedIdsRef.current.has(projectId)) { deletedIdsRef.current.delete(projectId); removePersistedDeletedId(projectId); }
        removeDeletedChantierTombstone(projectId);
        added += 1;
        continue;
      }
      const { previousTexts, liftIds } = applyBackup(cur, picked, tomb);
      liftIds.forEach(id => liftTombstone(id));
      updateProjet(projectId, (prev) => applyBackup(prev, picked, tomb).patch);
      previousTexts.forEach(t => addDeletedItem({ ...t.item, id: crypto.randomUUID(), photos: [] }, {
        projectId, projectNom: cur.nom ?? '', visiteId: t.visiteId, locId: t.locId, locNom: t.locNom,
      }).catch(() => {}));
      added += picked.length;
    }
    setBackupRecovery(null);
    return { ok: true, added };
  }, [backupRecovery]);

  const dismissBackupRecovery = useCallback(() => setBackupRecovery(null), []);

  // ── Re-synchronisation au retour du réseau ─────────────────────────────────────
  // Sans ceci, les modifs faites hors-ligne restaient en attente jusqu'à la prochaine
  // édition (debounce) ou au prochain rechargement — le badge « Erreur/Non sync »
  // persistait après reconnexion. Même protocole que le flush de setVisitMode :
  // vidage optimiste de dirtyIds + restauration complète en cas d'échec.
  useEffect(() => {
    let retryTimer = null;
    const flushOnline = () => {
      if (syncPausedRef.current) return; // mode visite : la sync reprend à la fin de visite
      if (savingRef.current) {
        // Une sauvegarde (vouée à l'échec hors-ligne) est en vol : réessayer une fois après.
        clearTimeout(retryTimer);
        retryTimer = setTimeout(flushOnline, 3000);
        return;
      }
      if (!dirtyIds.current.size) { onSyncStatus?.('ok'); return; }
      const ids = new Set(dirtyIds.current);
      dirtyIds.current.clear();
      setPersistedDirtyIds(dirtyIds.current);
      syncDirtyMirror();
      onSyncStatus?.('saving');
      Promise.resolve(saveData(projetsRef.current, onSyncStatus, ids)).then(ok => {
        if (!ok) {
          dirtyIds.current = new Set([...ids, ...dirtyIds.current]);
          setPersistedDirtyIds(dirtyIds.current);
          syncDirtyMirror();
        }
      });
    };
    window.addEventListener('online', flushOnline);
    return () => { clearTimeout(retryTimer); window.removeEventListener('online', flushOnline); };
  }, [onSyncStatus]);

  // ── Rejeu des suppressions de projets faites HORS LIGNE ────────────────────────
  // Une suppression sans réseau n'atteint pas le serveur (deleteRemoteProjet échoue) →
  // sans ce rejeu, le projet réapparaissait sur les AUTRES appareils (ligne serveur jamais
  // supprimée, tombstone serveur jamais posé). On rejoue la file au retour du réseau ET au
  // démarrage (si en ligne). Best-effort : chaque suppression confirmée se retire de la file.
  useEffect(() => {
    const replay = () => { try { replayPendingDeletes(); } catch {} flushTombstones().catch(() => {}); };
    if (navigator.onLine) replay();
    window.addEventListener('online', replay);
    return () => window.removeEventListener('online', replay);
  }, []);

  // ── Mode visite hors-ligne (V3) ────────────────────────────────────────────────
  // Active/désactive la suspension VOLONTAIRE de la sync distante. À la désactivation
  // (fin de visite), on force une sauvegarde immédiate des modifs accumulées.
  const setVisitMode = useCallback((on) => {
    syncPausedRef.current = on;
    setSyncPausedState(on);
    if (!on && dirtyIds.current.size) {
      const ids = new Set(dirtyIds.current);
      dirtyIds.current.clear();
      setPersistedDirtyIds(dirtyIds.current);
      syncDirtyMirror();
      onSyncStatus?.('saving');
      Promise.resolve(saveData(projetsRef.current, onSyncStatus, ids)).then(ok => {
        if (!ok) {
          dirtyIds.current = new Set([...ids, ...dirtyIds.current]);
          setPersistedDirtyIds(dirtyIds.current);
          syncDirtyMirror();
        }
      });
    }
  }, [onSyncStatus]);

  // Force une sauvegarde distante IMMÉDIATE des projets modifiés non synchronisés (dirtyIds).
  // Filet hors-ligne (retour Thomas) : la file d'upload photos ne pousse que les FICHIERS vers
  // Storage — les LIGNES en base (item_photos + items) ne sont écrites que par saveRemote. Si le
  // téléphone est mis en poche / tué avant la sauvegarde débouncée, la référence n'existe jamais
  // → les photos n'apparaissent pas sur le PC. On rejoue donc une sauvegarde complète :
  //   • au démarrage si des dirtyIds persistés restent d'une session précédente (offline) ;
  //   • dès que la file d'upload se vide (connexion revenue) — appelé depuis ChantierAI.
  // Même protocole que le flush de fermeture (optimiste + restauration en cas d'échec) → aucun
  // risque de perte, aucune modification de saveRemote/mergeWithLocal.
  const syncPendingNow = useCallback(() => {
    if (!dirtyIds.current.size) return;
    if (syncPausedRef.current) return;
    if (savingRef.current) return;
    userModified.current = true;
    savingRef.current = true;
    const ids = new Set(dirtyIds.current);
    dirtyIds.current.clear();
    setPersistedDirtyIds(dirtyIds.current);
    syncDirtyMirror();
    onSyncStatus?.('saving');
    Promise.resolve(saveData(projetsRef.current, onSyncStatus, ids))
      .then((ok) => {
        if (!ok) { dirtyIds.current = new Set([...ids, ...dirtyIds.current]); setPersistedDirtyIds(dirtyIds.current); syncDirtyMirror(); }
        savingRef.current = false;
      })
      .catch(() => { dirtyIds.current = new Set([...ids, ...dirtyIds.current]); setPersistedDirtyIds(dirtyIds.current); syncDirtyMirror(); savingRef.current = false; });
  }, [onSyncStatus]);

  // ── TRAVAIL À PLUSIEURS (cf. lib/presence.js) ─────────────────────────────────────────────
  // Un autre appareil a enregistré un projet → si ce projet est OUVERT ici, on recharge CE projet
  // seulement (léger) et on le fusionne comme « Actualiser » (mergeWithLocal). Jamais pendant une
  // sauvegarde ni avec des modifs locales en attente sur ce projet : on réessaie juste après (la
  // sauvegarde, elle, fusionne déjà champ par champ — syncBase). Projet fermé → marqué « à
  // recharger » et rechargé à son ouverture (syncOpenProject).
  const staleRemoteRef = useRef(new Set());
  const remoteTimersRef = useRef(new Map());
  const lastRemoteRefreshRef = useRef(new Map());
  const refreshProject = useCallback(async (projectId) => {
    if (!projectId || syncPausedRef.current || deletedIdsRef.current.has(projectId)) return 'skip';
    if (savingRef.current || dirtyIds.current.has(projectId)) return 'busy';
    if (!projetsRef.current.some(p => p.id === projectId)) return 'skip';
    const remote = await loadRemoteProject(projectId);
    if (!remote) return 'skip';
    if (savingRef.current || dirtyIds.current.has(projectId)) return 'busy'; // modifié pendant le chargement
    const local = projetsRef.current.find(p => p.id === projectId);
    if (!local) return 'skip';
    const { allMerged } = mergeWithLocal([remote], [local], dirtyIds.current, null, deletedIdsRef.current, getDeletedIds('item'), getDeletedIds('loc'));
    const merged = allMerged.find(p => p.id === projectId);
    if (!merged) return 'skip';
    alignBaseWithServer([remote], [merged]);
    setProjets(ps => ps.map(p => (p.id === projectId ? merged : p)));
    restrictKnownToState([merged]);
    return 'ok';
  }, []);
  const scheduleRemoteRefresh = useCallback((projectId, delay = 1200) => {
    if (remoteTimersRef.current.has(projectId)) return;
    // Au plus un rechargement toutes les 5 s par projet (économie de bande passante Supabase).
    const wait = Math.max(delay, (lastRemoteRefreshRef.current.get(projectId) || 0) + 5000 - Date.now());
    remoteTimersRef.current.set(projectId, setTimeout(async () => {
      remoteTimersRef.current.delete(projectId);
      if (getMyProjectId() !== projectId) return; // fermé entre-temps → au prochain ouverture
      lastRemoteRefreshRef.current.set(projectId, Date.now());
      const r = await refreshProject(projectId);
      if (r === 'ok' || r === 'skip') staleRemoteRef.current.delete(projectId);
      else scheduleRemoteRefresh(projectId, 3000); // occupé (sauvegarde / modif en cours) → plus tard
    }, wait));
  }, [refreshProject]);
  useEffect(() => onRemoteSaved(({ projectIds }) => {
    for (const id of (projectIds || [])) {
      staleRemoteRef.current.add(id);
      if (getMyProjectId() === id) scheduleRemoteRefresh(id);
    }
  }), [scheduleRemoteRefresh]);
  // Conflit de texte FUSIONNÉ à la sauvegarde (storage.js > resolveTextClash) : recharger le projet
  // pour afficher le texte fusionné (sinon l'écran garde la version locale d'avant la fusion).
  useEffect(() => onTextMerged((id) => {
    staleRemoteRef.current.add(id);
    if (getMyProjectId() === id) scheduleRemoteRefresh(id, 300);
  }), [scheduleRemoteRefresh]);
  useEffect(() => () => { remoteTimersRef.current.forEach(t => clearTimeout(t)); remoteTimersRef.current.clear(); }, []);
  // À l'ouverture d'un projet modifié ailleurs pendant qu'il était fermé ici.
  const syncOpenProject = useCallback((projectId) => {
    if (projectId && staleRemoteRef.current.has(projectId)) scheduleRemoteRefresh(projectId, 300);
  }, [scheduleRemoteRefresh]);

  // Copie Drive du texte : l'état chargé sert de référence (seules les modifs faites ENSUITE ici
  // sont copiées — un appareil au cache ancien ne réécrit pas le fichier au démarrage).
  useEffect(() => {
    if (remoteLoaded) primeVisitTextBackup(projets);
  }, [remoteLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Démarrage : si des dirtyIds persistés subsistent (session offline précédente), on pousse dès
  // que le chargement distant est terminé (petit délai pour laisser la fusion s'installer).
  useEffect(() => {
    if (!remoteLoaded) return;
    if (!dirtyIds.current.size) return;
    const t = setTimeout(() => syncPendingNow(), 1500);
    return () => clearTimeout(t);
  }, [remoteLoaded, syncPendingNow]);

  // Épingle une visite « hors-ligne » : pré-hydrate ses photos + les plans du projet, puis la
  // marque comme prête. But : garantir que tout est en cache local AVANT une visite sans réseau.
  const pinVisite = useCallback(async (projectId, visiteId) => {
    const next = new Set(pinnedVisitesRef.current); next.add(visiteId);
    pinnedVisitesRef.current = next; setPinnedVisites(next); writePinnedVisiteIds(next);
    try {
      await hydratePhotos(projectId, visiteId);
      const lm = await hydratePlanLibrary(projectId);
      await hydratePlans(projectId, lm);
    } catch (e) { console.warn('pinVisite hydratation:', e); }
  }, []);

  const unpinVisite = useCallback((visiteId) => {
    const next = new Set(pinnedVisitesRef.current); next.delete(visiteId);
    pinnedVisitesRef.current = next; setPinnedVisites(next); writePinnedVisiteIds(next);
  }, []);

  return { projets, setProjets, updateProjet, deleteProjet, deletePlanFromLibrary, addProjet, hydrated, remoteLoaded, loadError, hydratePhotos, hydratePlans, hydratePlanLibrary, undo, canUndo, refreshNow, backupRecovery, restoreFromBackup, dismissBackupRecovery,
    dirtyProjectIds, syncPaused, setVisitMode, pinnedVisites, pinVisite, unpinVisite, precacheProjectOffline, syncPendingNow, restoreObservation, restoreZoneAnnotations, restoreZone, restoreLostAnnots, restoreItemText, restoreStoragePhotos, syncOpenProject, restoreDeletedPlans, unhidePlansInVisit };
}

// Réduit une image (data URL) à `maxW` px de large (proportions gardées) → data URL WebP.
// Sert à refaire la vignette d'un plan restauré depuis son image HD (même largeur que les
// vignettes d'import : 2400 px, cf. pdfUtils.renderPdfPage) → annotations au bon endroit.
function downscaleDataUrl(src, maxW) {
  return new Promise((resolve) => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const k = Math.min(1, maxW / (img.naturalWidth || maxW));
          const cv = document.createElement('canvas');
          cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
          const ctx = cv.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
          ctx.drawImage(img, 0, 0, cv.width, cv.height);
          resolve(cv.toDataURL('image/webp', 0.9));
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = src;
    } catch { resolve(null); }
  });
}
